// Edge Function: admin-set-paused
// Sets global sending_paused kill-switch with a mandatory audit reason (<= 200 chars).
// Auth: active admin JWT only.
import { requireAdminFromRequest } from '../_shared/auth.ts';
import { getCorsHeaders, jsonError, jsonOk } from '../_shared/cors.ts';

Deno.serve(async (req: Request) => {
  if (req.method === 'OPTIONS') {
    return new Response(null, { status: 204, headers: getCorsHeaders(req) });
  }
  if (req.method !== 'POST') {
    return jsonError(req, 405, 'INVALID_STATE');
  }

  const requestId = crypto.randomUUID();
  const { user: actor, admin, status, errorCode } = await requireAdminFromRequest(req);
  if (!actor || !admin || errorCode) {
    return jsonError(req, status, errorCode ?? 'FORBIDDEN', undefined, requestId);
  }

  let paused: boolean | null = null;
  let reason = '';
  try {
    const body = (await req.json()) as { paused?: unknown; reason?: unknown };
    if (typeof body.paused === 'boolean') paused = body.paused;
    if (typeof body.reason === 'string') reason = body.reason.trim();
  } catch {
    return jsonError(req, 400, 'VALIDATION_ERROR', { field: 'body' }, requestId);
  }

  if (paused === null) {
    return jsonError(req, 400, 'VALIDATION_ERROR', { field: 'paused' }, requestId);
  }
  if (reason.length < 1 || reason.length > 200) {
    return jsonError(req, 400, 'VALIDATION_ERROR', { field: 'reason', reason: 'length_1_to_200' }, requestId);
  }

  try {
    const nowIso = new Date().toISOString();
    const { error: updErr } = await admin
      .from('app_settings')
      .update({
        sending_paused: paused,
        paused_at: paused ? nowIso : null,
        paused_reason: reason,
        paused_by: actor.id,
      })
      .eq('id', true);

    if (updErr) return jsonError(req, 500, 'INTERNAL', undefined, requestId);

    await admin.from('audit_log').insert({
      actor_id: actor.id,
      actor_role: 'admin',
      action: paused ? 'sending.paused' : 'sending.resumed',
      target_user_id: null,
      meta: { reason },
    });

    return jsonOk(req, { sendingPaused: paused, reason, updatedAt: nowIso });
  } catch {
    return jsonError(req, 500, 'INTERNAL', undefined, requestId);
  }
});
