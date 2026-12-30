// Edge Function: dispatch-due
// Claims due notifications, re-checks live guardrails (paused/claim/profile/location/event/lead/
// quiet/deadline/window/hash) via service_recheck_dispatch_item(), sends RFC 8291 Web Push messages
// with bounded concurrency inside deadlineMs, and verifies every record_dispatch_result() call.
// Auth: x-dispatch-secret header ONLY. Never accepts user JWT.
import { getAdminClient } from '../_shared/auth.ts';
import { jsonError } from '../_shared/cors.ts';
import { getKyivDateString, isQuietAtKyiv, kyivWallClockToUtc } from '../_shared/schedule.ts';
import { verifyServiceSecret } from '../_shared/secrets.ts';
import { sendWebPush, type PushDeliveryResult, type PushTarget } from '../_shared/webpush.ts';

interface ClaimedItem {
  id: string;
  userId: string;
  kind:
    | 'off_warning'
    | 'on_warning'
    | 'tomorrow_ready'
    | 'tomorrow_changed'
    | 'inactivity_warning';
  locationId: string | null;
  eventAt: string | null;
  targetDate: string | null;
  contentHash: string | null;
  plannedSendAt: string;
  attempts: number;
  payload: Record<string, unknown>;
  profileStatus: string;
  tomorrowNotify: boolean;
  locationActive: boolean | null;
  quietFrom: string | null;
  quietTo: string | null;
  currentTomorrowHash: string | null;
  subscriptions: PushTarget[];
}

interface RecheckResult {
  ok: boolean;
  reason?: 'paused' | 'stale_claim' | 'ineligible' | 'schedule_changed';
  quietFrom?: string | null;
  quietTo?: string | null;
  subscriptions?: PushTarget[];
}

const MAX_ATTEMPTS = 3;
const DEFAULT_BATCH_SIZE = 50;
const DEFAULT_DEADLINE_MS = 90_000;
const MAX_DEADLINE_MS = 120_000;
const RETRY_BACKOFF_SECONDS = [20, 45];

Deno.serve(async (req: Request) => {
  if (req.method !== 'POST') {
    return jsonError(req, 405, 'INVALID_STATE');
  }

  const requestId = crypto.randomUUID();
  const secretCheck = verifyServiceSecret(
    req,
    'x-dispatch-secret',
    'DISPATCH_SECRET',
    'DISPATCH_SECRET_PREVIOUS',
  );
  if (secretCheck === 'misconfigured') {
    return jsonError(req, 503, 'INTERNAL', { reason: 'secret_not_configured' }, requestId);
  }
  if (secretCheck !== 'ok') {
    return new Response(
      JSON.stringify({ ok: false, error: { code: 'FORBIDDEN', retryable: false } }),
      { status: 401, headers: { 'Content-Type': 'application/json; charset=utf-8' } },
    );
  }

  let batchSize = DEFAULT_BATCH_SIZE;
  let dryRun = false;
  try {
    const text = await req.text();
    if (text.trim()) {
      const body = JSON.parse(text) as { batchSize?: unknown; dryRun?: unknown };
      if (typeof body.batchSize === 'number' && Number.isFinite(body.batchSize)) {
        batchSize = Math.min(500, Math.max(1, Math.floor(body.batchSize)));
      }
      if (body.dryRun === true) {
        dryRun = true;
      }
    }
  } catch {
    // Default options if empty/non-JSON body from cron.
  }

  const startedAtMs = Date.now();

  try {
    const admin = getAdminClient();
    const { data: claimData, error: claimErr } = await admin.rpc('claim_due', {
      p_batch: batchSize,
    });
    if (claimErr) {
      return jsonError(req, 500, 'INTERNAL', undefined, requestId);
    }

    const claim = claimData as {
      paused: boolean;
      claimToken: string;
      toleranceMinutes?: number;
      deadlineMs?: number;
      maxParallel?: number;
      items: ClaimedItem[];
    };

    if (claim.paused || !claim.items || claim.items.length === 0) {
      return new Response(
        JSON.stringify({
          ok: true,
          requestId,
          paused: claim.paused,
          claimed: 0,
          sent: 0,
          skipped: 0,
          retried: 0,
          failed: 0,
          deferred: 0,
          dryRun,
        }),
        { status: 200, headers: { 'Content-Type': 'application/json; charset=utf-8' } },
      );
    }

    const toleranceMs = (claim.toleranceMinutes ?? 3) * 60_000;
    const deadlineMs = Math.max(5_000, Math.min(claim.deadlineMs ?? DEFAULT_DEADLINE_MS, MAX_DEADLINE_MS));
    const concurrency = Math.max(1, Math.min(claim.maxParallel ?? 4, 10));
    const counters = { sent: 0, skipped: 0, retried: 0, failed: 0, deferred: 0 };

    const recordResult = async (params: Record<string, unknown>): Promise<boolean> => {
      const { data, error } = await admin.rpc('record_dispatch_result', {
        p_claim_token: claim.claimToken,
        ...params,
      });
      if (error) {
        console.warn('dispatch_record_error', {
          requestId,
          queueId: params.p_queue_id,
          code: error.code ?? 'rpc_error',
        });
        return false;
      }
      const res = data as { updated?: boolean; reason?: string } | null;
      if (!res?.updated) {
        console.warn('dispatch_record_rejected', {
          requestId,
          queueId: params.p_queue_id,
          reason: res?.reason ?? 'unknown',
        });
        return false;
      }
      return true;
    };

    const processItem = async (item: ClaimedItem): Promise<void> => {
      const now = new Date();
      const nowMs = now.getTime();
      const isLoc = item.kind === 'off_warning' || item.kind === 'on_warning';
      const isTmr = item.kind === 'tomorrow_ready' || item.kind === 'tomorrow_changed';

      // Respect deadline well before the 2-minute claim lease expires.
      if (nowMs - startedAtMs >= deadlineMs) {
        const ok = await recordResult({
          p_queue_id: item.id,
          p_final_status: 'pending',
        });
        if (ok) counters.deferred++;
        return;
      }

      // Single fresh DB recheck covering paused, claim_token, profile status, location,
      // event existence/leadMinutes, tomorrow hash, and live subscriptions.
      const { data: recheckData, error: recheckErr } = await admin.rpc(
        'service_recheck_dispatch_item',
        {
          p_queue_id: item.id,
          p_claim_token: claim.claimToken,
        },
      );
      if (recheckErr || !recheckData) {
        console.warn('dispatch_recheck_error', { requestId, queueId: item.id });
        return;
      }

      const recheck = recheckData as RecheckResult;
      if (!recheck.ok) {
        if (recheck.reason === 'stale_claim') {
          return;
        }
        if (recheck.reason === 'paused') {
          const itemDeadlineMs = new Date(item.plannedSendAt).getTime() + toleranceMs;
          if (isLoc && nowMs > itemDeadlineMs) {
            if (
              await recordResult({
                p_queue_id: item.id,
                p_final_status: 'skipped',
                p_skip_reason: 'paused',
              })
            ) {
              counters.skipped++;
            }
          } else if (
            await recordResult({
              p_queue_id: item.id,
              p_final_status: 'pending',
            })
          ) {
            counters.retried++;
          }
          return;
        }

        const skipReason = recheck.reason === 'schedule_changed' ? 'schedule_changed' : 'ineligible';
        if (
          await recordResult({
            p_queue_id: item.id,
            p_final_status: 'skipped',
            p_skip_reason: skipReason,
          })
        ) {
          counters.skipped++;
        }
        return;
      }

      const freshSubs = recheck.subscriptions ?? [];
      if (freshSubs.length === 0) {
        if (
          await recordResult({
            p_queue_id: item.id,
            p_final_status: 'skipped',
            p_skip_reason: 'ineligible',
          })
        ) {
          counters.skipped++;
        }
        return;
      }

      if (isLoc) {
        const plannedMs = new Date(item.plannedSendAt).getTime();
        const eventMs = item.eventAt ? new Date(item.eventAt).getTime() : plannedMs;
        if (nowMs > plannedMs + toleranceMs || nowMs >= eventMs) {
          if (
            await recordResult({
              p_queue_id: item.id,
              p_final_status: 'skipped',
              p_skip_reason: 'late',
            })
          ) {
            counters.skipped++;
          }
          return;
        }
        if (isQuietAtKyiv(now, recheck.quietFrom, recheck.quietTo)) {
          if (
            await recordResult({
              p_queue_id: item.id,
              p_final_status: 'skipped',
              p_skip_reason: 'quiet',
            })
          ) {
            counters.skipped++;
          }
          return;
        }
      }

      if (isTmr && item.targetDate && getKyivDateString(now) >= item.targetDate) {
        if (
          await recordResult({
            p_queue_id: item.id,
            p_final_status: 'skipped',
            p_skip_reason: 'window_closed',
          })
        ) {
          counters.skipped++;
        }
        return;
      }

      if (dryRun) {
        if (
          await recordResult({
            p_queue_id: item.id,
            p_final_status: 'pending',
          })
        ) {
          counters.retried++;
        }
        return;
      }

      const payload: Record<string, unknown> = {
        ...item.payload,
        v: 1,
        id: item.id,
        kind: item.kind,
        ts: now.toISOString(),
      };

      // TTL, Urgency, and stable Topic per contract (docs/04 §7.3).
      let ttlSeconds = 180;
      if (item.kind === 'inactivity_warning') {
        ttlSeconds = 24 * 3600;
      } else if (isTmr) {
        if (item.targetDate) {
          const endMs = new Date(kyivWallClockToUtc(item.targetDate, '00:00')).getTime();
          ttlSeconds = Math.max(60, Math.min(6 * 3600, Math.floor((endMs - nowMs) / 1000)));
        } else {
          ttlSeconds = 3600;
        }
      } else if (item.eventAt) {
        const eventMs = new Date(item.eventAt).getTime();
        ttlSeconds = Math.max(0, Math.min(180, Math.floor((eventMs - nowMs) / 1000)));
      }

      const urgency = isLoc || isTmr ? 'high' : 'normal';
      const topic = isLoc
        ? `${item.kind === 'off_warning' ? 'off' : 'on'}_${(item.locationId ?? item.id).replace(/-/g, '').slice(0, 20)}`
        : isTmr
          ? `tmr_${(item.targetDate ?? '').replace(/-/g, '')}`
          : `inact_${item.userId.replace(/-/g, '').slice(0, 16)}`;

      const deliveries: PushDeliveryResult[] = await Promise.all(
        freshSubs.map((sub) => sendWebPush(sub, payload, { ttlSeconds, urgency, topic })),
      );

      const anySuccess = deliveries.some((d) => d.ok);
      const anyRetryable = deliveries.some(
        (d) =>
          d.errorCode === 'retryable' || d.errorCode === 'timeout' || d.errorCode === 'network',
      );
      const nextAttemptNo = item.attempts + 1;

      if (anySuccess) {
        if (
          await recordResult({
            p_queue_id: item.id,
            p_final_status: 'sent',
            p_attempts: nextAttemptNo,
            p_deliveries: deliveries,
          })
        ) {
          counters.sent++;
        }
      } else if (anyRetryable && nextAttemptNo < MAX_ATTEMPTS) {
        const defaultBackoff =
          RETRY_BACKOFF_SECONDS[Math.min(item.attempts, RETRY_BACKOFF_SECONDS.length - 1)] ?? 30;
        const maxRetryAfter = deliveries.reduce(
          (max, d) => (typeof d.retryAfterSeconds === 'number' && d.retryAfterSeconds > max ? d.retryAfterSeconds : max),
          0,
        );
        const backoffSec = maxRetryAfter > 0 ? maxRetryAfter : defaultBackoff;
        const nextAttemptAt = new Date(nowMs + backoffSec * 1000);
        const itemDeadlineMs = new Date(item.plannedSendAt).getTime() + toleranceMs;

        if (isLoc && nextAttemptAt.getTime() > itemDeadlineMs) {
          if (
            await recordResult({
              p_queue_id: item.id,
              p_final_status: 'skipped',
              p_skip_reason: 'late',
              p_attempts: nextAttemptNo,
              p_deliveries: deliveries,
            })
          ) {
            counters.skipped++;
          }
        } else if (
          await recordResult({
            p_queue_id: item.id,
            p_final_status: 'pending',
            p_next_attempt_at: nextAttemptAt.toISOString(),
            p_attempts: nextAttemptNo,
            p_deliveries: deliveries,
          })
        ) {
          counters.retried++;
        }
      } else {
        if (
          await recordResult({
            p_queue_id: item.id,
            p_final_status: 'failed',
            p_attempts: nextAttemptNo,
            p_deliveries: deliveries,
          })
        ) {
          counters.failed++;
        }
      }
    };

    // Bounded worker pool respecting app_settings.dispatch_max_parallel.
    let idx = 0;
    const workers = Array.from({ length: Math.min(concurrency, claim.items.length) }, async () => {
      while (idx < claim.items.length) {
        const current = claim.items[idx++];
        if (current) {
          await processItem(current);
        }
      }
    });
    await Promise.all(workers);

    return new Response(
      JSON.stringify({
        ok: true,
        requestId,
        paused: false,
        claimed: claim.items.length,
        ...counters,
        dryRun,
      }),
      { status: 200, headers: { 'Content-Type': 'application/json; charset=utf-8' } },
    );
  } catch {
    return jsonError(req, 500, 'INTERNAL', undefined, requestId);
  }
});
