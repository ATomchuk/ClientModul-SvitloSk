// Edge Function: ingest-schedule
// Receives updated gpv/today and/or gpv/tomorrow slices from Parser-SvitloSk-2.
// Auth: x-ingest-secret header (timing-safe, supports rotation). Never accepts user JWT.
import { getAdminClient } from '../_shared/auth.ts';
import { jsonError, jsonOk } from '../_shared/cors.ts';
import {
  addCalendarDays,
  buildOutageBlockRows,
  computeContentHash,
  getKyivDateString,
  normalizeParserSlice,
  type NormalizedSchedule,
} from '../_shared/schedule.ts';
import { verifyServiceSecret } from '../_shared/secrets.ts';

const MAX_BODY_BYTES = 1024 * 1024; // 1 MB
const ALLOWED_KEYS = new Set(['gpv/today', 'gpv/tomorrow']);

interface RawDatasetEntry {
  key?: unknown;
  manifest?: Record<string, unknown>;
  content?: Record<string, unknown>;
}

Deno.serve(async (req: Request) => {
  if (req.method !== 'POST') {
    return jsonError(req, 405, 'INVALID_STATE');
  }

  const requestId = crypto.randomUUID();
  const secretCheck = verifyServiceSecret(
    req,
    'x-ingest-secret',
    'INGEST_SECRET',
    'INGEST_SECRET_PREVIOUS',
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

  const contentType = req.headers.get('content-type') ?? '';
  if (!contentType.toLowerCase().includes('application/json')) {
    return jsonError(req, 400, 'VALIDATION_ERROR', { field: 'content-type' }, requestId);
  }

  const contentLengthHeader = req.headers.get('content-length');
  if (contentLengthHeader !== null && /^\d+$/.test(contentLengthHeader.trim())) {
    if (Number(contentLengthHeader.trim()) > MAX_BODY_BYTES) {
      return jsonError(req, 413, 'VALIDATION_ERROR', { reason: 'payload_too_large' }, requestId);
    }
  }

  const rawText = await req.text();
  if (new TextEncoder().encode(rawText).length > MAX_BODY_BYTES) {
    return jsonError(req, 413, 'VALIDATION_ERROR', { reason: 'payload_too_large' }, requestId);
  }

  let body: Record<string, unknown>;
  try {
    const parsed: unknown = JSON.parse(rawText);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return jsonError(req, 400, 'VALIDATION_ERROR', { field: 'body' }, requestId);
    }
    body = parsed as Record<string, unknown>;
  } catch {
    return jsonError(req, 400, 'VALIDATION_ERROR', { reason: 'invalid_json' }, requestId);
  }

  const runId = typeof body.run_id === 'string' ? body.run_id.slice(0, 128) : null;
  const datasetsRaw = body.datasets;
  if (!Array.isArray(datasetsRaw) || datasetsRaw.length < 1 || datasetsRaw.length > 2) {
    return jsonError(req, 400, 'VALIDATION_ERROR', { field: 'datasets' }, requestId);
  }

  try {
    const admin = getAdminClient();

    // Load allowed subqueues from DB dictionary.
    const { data: sqRows, error: sqErr } = await admin
      .from('subqueues')
      .select('code')
      .eq('is_active', true);
    if (sqErr) {
      return jsonError(req, 500, 'INTERNAL', undefined, requestId);
    }
    const allowedSubqueues = new Set<string>(
      (sqRows ?? []).map((r: { code: string }) => r.code),
    );

    const seenKeys = new Set<string>();
    const todayKyiv = getKyivDateString();
    const tomorrowKyiv = addCalendarDays(todayKyiv, 1);

    const prepared: Array<{
      key: string;
      date: string;
      revision: number;
      status: string;
      contentHash: string;
      normalized: NormalizedSchedule;
      sourceMeta: Record<string, unknown>;
    }> = [];

    for (const rawEntry of datasetsRaw) {
      if (!rawEntry || typeof rawEntry !== 'object' || Array.isArray(rawEntry)) {
        return jsonError(req, 400, 'VALIDATION_ERROR', { field: 'dataset_entry' }, requestId);
      }
      const entry = rawEntry as RawDatasetEntry;
      const key = typeof entry.key === 'string' ? entry.key : '';
      if (!ALLOWED_KEYS.has(key)) {
        return jsonError(req, 400, 'unsupported_dataset', { key }, requestId);
      }
      if (seenKeys.has(key)) {
        return jsonError(req, 400, 'VALIDATION_ERROR', { reason: 'duplicate_key', key }, requestId);
      }
      seenKeys.add(key);

      if (!entry.content || typeof entry.content !== 'object' || Array.isArray(entry.content)) {
        return jsonError(req, 400, 'VALIDATION_ERROR', { field: 'content', key }, requestId);
      }

      let normalized: NormalizedSchedule;
      try {
        normalized = normalizeParserSlice(entry.content, allowedSubqueues);
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'invalid_slice';
        return jsonError(req, 422, 'VALIDATION_ERROR', { key, reason: msg }, requestId);
      }

      const manifestDate =
        entry.manifest && typeof entry.manifest.date === 'string' ? entry.manifest.date : null;
      if (manifestDate && manifestDate !== normalized.date) {
        return jsonError(
          req,
          400,
          'date_key_mismatch',
          { key, manifestDate, contentDate: normalized.date },
          requestId,
        );
      }

      // Allow today or tomorrow date to avoid false rejects around midnight rollover.
      if (normalized.date !== todayKyiv && normalized.date !== tomorrowKyiv) {
        return jsonError(
          req,
          400,
          'date_key_mismatch',
          { key, date: normalized.date, expected: [todayKyiv, tomorrowKyiv] },
          requestId,
        );
      }

      const revision = Number((entry.content as { revision: number }).revision);
      const contentHash = await computeContentHash(normalized);

      prepared.push({
        key,
        date: normalized.date,
        revision,
        status: normalized.status,
        contentHash,
        normalized,
        sourceMeta: {
          schema_version: entry.content.schema_version ?? null,
          generated_at: entry.content.generated_at ?? null,
          manifest_sha256: entry.manifest?.sha256 ?? null,
          source_url: entry.content.source_url ?? null,
        },
      });
    }

    const { data: ingestRes, error: ingestErr } = await admin.rpc('ingest_schedule', {
      p_request_id: requestId,
      p_run_id: runId,
      p_datasets: prepared,
    });

    if (ingestErr) {
      if (ingestErr.message?.includes('REVISION_CONFLICT')) {
        let details: Record<string, unknown> | undefined;
        try {
          details = ingestErr.details ? JSON.parse(ingestErr.details) : undefined;
        } catch {
          details = undefined;
        }
        // Log rejected conflict separately since RPC transaction rolled back.
        await admin.from('ingest_log').insert(
          prepared.map((p) => ({
            request_id: requestId,
            run_id: runId,
            key: p.key,
            date: p.date,
            revision: p.revision,
            content_hash: p.contentHash,
            result: 'rejected',
            http_status: 409,
            message: 'revision_conflict',
          })),
        );
        return jsonError(req, 409, 'revision_conflict', details, requestId);
      }
      return jsonError(req, 500, 'INTERNAL', undefined, requestId);
    }

    const changed = Boolean((ingestRes as { changed?: boolean } | null)?.changed);
    if (changed) {
      // Rebuild derived outage_blocks for yesterday (cross-midnight stitching) + today + tomorrow.
      const yesterdayKyiv = addCalendarDays(todayKyiv, -1);
      const { data: curSnaps, error: snapErr } = await admin
        .from('schedule_datasets')
        .select('date, status, normalized')
        .eq('is_current', true)
        .in('date', [yesterdayKyiv, todayKyiv, tomorrowKyiv]);

      if (snapErr) {
        return jsonError(req, 500, 'INTERNAL', { step: 'load_snapshots' }, requestId);
      }

      const byDate = new Map<string, NormalizedSchedule>();
      for (const row of curSnaps ?? []) {
        const r = row as { date: string; normalized: NormalizedSchedule };
        byDate.set(r.date, r.normalized);
      }

      const blocks = buildOutageBlockRows(
        byDate.get(todayKyiv) ?? null,
        byDate.get(tomorrowKyiv) ?? null,
        byDate.get(yesterdayKyiv) ?? null,
      );

      const { error: blocksErr } = await admin.rpc('replace_outage_blocks', {
        p_dates: [todayKyiv, tomorrowKyiv],
        p_blocks: blocks,
      });
      if (blocksErr) {
        return jsonError(req, 500, 'INTERNAL', { step: 'replace_outage_blocks' }, requestId);
      }

      const { error: recErr } = await admin.rpc('reconcile_notifications', {
        p_now: new Date().toISOString(),
        p_reason: 'ingest',
      });
      if (recErr) {
        return jsonError(req, 500, 'INTERNAL', { step: 'reconcile_notifications' }, requestId);
      }
    }

    return new Response(
      JSON.stringify({
        ok: true,
        requestId,
        results: (ingestRes as { results?: unknown[] } | null)?.results ?? [],
      }),
      { status: 200, headers: { 'Content-Type': 'application/json; charset=utf-8' } },
    );
  } catch {
    return jsonError(req, 500, 'INTERNAL', undefined, requestId);
  }
});
