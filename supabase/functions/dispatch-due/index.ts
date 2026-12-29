// Edge Function: dispatch-due
// Claims due notifications, re-checks live guardrails (paused/quiet/deadline/window/hash),
// sends RFC 8291 Web Push messages with bounded concurrency, and records delivery outcomes.
// Auth: x-dispatch-secret header ONLY. Never accepts user JWT.
import { getAdminClient } from '../_shared/auth.ts';
import { jsonError } from '../_shared/cors.ts';
import { getKyivDateString, isQuietAtKyiv } from '../_shared/schedule.ts';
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

const MAX_ATTEMPTS = 3;
const CONCURRENCY = 6;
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

  let batchSize = 100;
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
          dryRun,
        }),
        { status: 200, headers: { 'Content-Type': 'application/json; charset=utf-8' } },
      );
    }

    const toleranceMs = (claim.toleranceMinutes ?? 3) * 60_000;
    const counters = { sent: 0, skipped: 0, retried: 0, failed: 0 };

    const processItem = async (item: ClaimedItem): Promise<void> => {
      const now = new Date();
      const nowMs = now.getTime();
      const isLoc = item.kind === 'off_warning' || item.kind === 'on_warning';
      const isTmr = item.kind === 'tomorrow_ready' || item.kind === 'tomorrow_changed';

      // Re-check sending_paused just before dispatching each item.
      const { data: settingsRow } = await admin
        .from('app_settings')
        .select('sending_paused')
        .eq('id', true)
        .maybeSingle();

      if (settingsRow?.sending_paused) {
        const deadlineMs = new Date(item.plannedSendAt).getTime() + toleranceMs;
        if (isLoc && nowMs > deadlineMs) {
          await admin.rpc('record_dispatch_result', {
            p_queue_id: item.id,
            p_claim_token: claim.claimToken,
            p_final_status: 'skipped',
            p_skip_reason: 'paused',
          });
          counters.skipped++;
        } else {
          await admin.rpc('record_dispatch_result', {
            p_queue_id: item.id,
            p_claim_token: claim.claimToken,
            p_final_status: 'pending',
          });
          counters.retried++;
        }
        return;
      }

      if (item.profileStatus !== 'active' || item.subscriptions.length === 0) {
        await admin.rpc('record_dispatch_result', {
          p_queue_id: item.id,
          p_claim_token: claim.claimToken,
          p_final_status: 'skipped',
          p_skip_reason: 'ineligible',
        });
        counters.skipped++;
        return;
      }

      if (isLoc) {
        if (!item.locationActive) {
          await admin.rpc('record_dispatch_result', {
            p_queue_id: item.id,
            p_claim_token: claim.claimToken,
            p_final_status: 'skipped',
            p_skip_reason: 'ineligible',
          });
          counters.skipped++;
          return;
        }
        const plannedMs = new Date(item.plannedSendAt).getTime();
        const eventMs = item.eventAt ? new Date(item.eventAt).getTime() : plannedMs;
        if (nowMs > plannedMs + toleranceMs || nowMs >= eventMs) {
          await admin.rpc('record_dispatch_result', {
            p_queue_id: item.id,
            p_claim_token: claim.claimToken,
            p_final_status: 'skipped',
            p_skip_reason: 'late',
          });
          counters.skipped++;
          return;
        }
        if (isQuietAtKyiv(now, item.quietFrom, item.quietTo)) {
          await admin.rpc('record_dispatch_result', {
            p_queue_id: item.id,
            p_claim_token: claim.claimToken,
            p_final_status: 'skipped',
            p_skip_reason: 'quiet',
          });
          counters.skipped++;
          return;
        }
      }

      if (isTmr) {
        if (!item.tomorrowNotify) {
          await admin.rpc('record_dispatch_result', {
            p_queue_id: item.id,
            p_claim_token: claim.claimToken,
            p_final_status: 'skipped',
            p_skip_reason: 'ineligible',
          });
          counters.skipped++;
          return;
        }
        if (item.targetDate && getKyivDateString(now) >= item.targetDate) {
          await admin.rpc('record_dispatch_result', {
            p_queue_id: item.id,
            p_claim_token: claim.claimToken,
            p_final_status: 'skipped',
            p_skip_reason: 'window_closed',
          });
          counters.skipped++;
          return;
        }
        if (!item.currentTomorrowHash || item.currentTomorrowHash !== item.contentHash) {
          await admin.rpc('record_dispatch_result', {
            p_queue_id: item.id,
            p_claim_token: claim.claimToken,
            p_final_status: 'skipped',
            p_skip_reason: 'schedule_changed',
          });
          counters.skipped++;
          return;
        }
      }

      if (dryRun) {
        await admin.rpc('record_dispatch_result', {
          p_queue_id: item.id,
          p_claim_token: claim.claimToken,
          p_final_status: 'pending',
        });
        counters.retried++;
        return;
      }

      const payload: Record<string, unknown> = {
        ...item.payload,
        v: 1,
        id: item.id,
        kind: item.kind,
        ts: now.toISOString(),
      };

      const ttlSeconds =
        item.kind === 'inactivity_warning'
          ? 24 * 3600
          : isTmr
            ? 3600
            : 180;
      const urgency = isLoc ? 'high' : 'normal';
      const topic = `${item.kind.slice(0, 8)}_${item.id.slice(0, 8)}`;

      const deliveries: PushDeliveryResult[] = await Promise.all(
        item.subscriptions.map((sub) =>
          sendWebPush(sub, payload, { ttlSeconds, urgency, topic }),
        ),
      );

      const anySuccess = deliveries.some((d) => d.ok);
      const anyRetryable = deliveries.some((d) => d.errorCode === 'retryable' || d.errorCode === 'timeout' || d.errorCode === 'network');
      const nextAttemptNo = item.attempts + 1;

      if (anySuccess) {
        await admin.rpc('record_dispatch_result', {
          p_queue_id: item.id,
          p_claim_token: claim.claimToken,
          p_final_status: 'sent',
          p_attempts: nextAttemptNo,
          p_deliveries: deliveries,
        });
        counters.sent++;
      } else if (anyRetryable && nextAttemptNo < MAX_ATTEMPTS) {
        const backoffSec = RETRY_BACKOFF_SECONDS[Math.min(item.attempts, RETRY_BACKOFF_SECONDS.length - 1)] ?? 30;
        const nextAttemptAt = new Date(nowMs + backoffSec * 1000);
        const deadlineMs = new Date(item.plannedSendAt).getTime() + toleranceMs;

        if (isLoc && nextAttemptAt.getTime() > deadlineMs) {
          await admin.rpc('record_dispatch_result', {
            p_queue_id: item.id,
            p_claim_token: claim.claimToken,
            p_final_status: 'skipped',
            p_skip_reason: 'late',
            p_attempts: nextAttemptNo,
            p_deliveries: deliveries,
          });
          counters.skipped++;
        } else {
          await admin.rpc('record_dispatch_result', {
            p_queue_id: item.id,
            p_claim_token: claim.claimToken,
            p_final_status: 'pending',
            p_next_attempt_at: nextAttemptAt.toISOString(),
            p_attempts: nextAttemptNo,
            p_deliveries: deliveries,
          });
          counters.retried++;
        }
      } else {
        await admin.rpc('record_dispatch_result', {
          p_queue_id: item.id,
          p_claim_token: claim.claimToken,
          p_final_status: 'failed',
          p_attempts: nextAttemptNo,
          p_deliveries: deliveries,
        });
        counters.failed++;
      }
    };

    // Bounded worker pool to stay within Edge Function memory/CPU limits.
    let idx = 0;
    const workers = Array.from({ length: Math.min(CONCURRENCY, claim.items.length) }, async () => {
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
