// Edge Function: admin-unblock
// Unblocks a previously blocked user (lifts Auth ban, restores status='active').
// Push subscriptions stay detached; the user re-enables push on next login.
// Auth: active admin JWT only.
import { requireAdminFromRequest } from '../_shared/auth.ts';
import { getCorsHeaders, jsonError, jsonOk } from '../_shared/cors.ts';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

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

  let targetUserId = '';
  try {
    const body = (await req.json()) as { userId?: unknown };
    if (typeof body.userId === 'string') targetUserId = body.userId.trim();
  } catch {
    return jsonError(req, 400, 'VALIDATION_ERROR', { field: 'body' }, requestId);
  }

  if (!UUID_RE.test(targetUserId)) {
    return jsonError(req, 400, 'VALIDATION_ERROR', { field: 'userId' }, requestId);
  }

  try {
    const { data: target, error: targetErr } = await admin
      .from('profiles')
      .select('user_id, status')
      .eq('user_id', targetUserId)
      .maybeSingle();

    if (targetErr) return jsonError(req, 500, 'INTERNAL', undefined, requestId);
    if (!target) return jsonError(req, 404, 'NOT_FOUND', undefined, requestId);

    const { error: unbanErr } = await admin.auth.admin.updateUserById(targetUserId, {
      ban_duration: 'none',
    });
    if (unbanErr) return jsonError(req, 500, 'INTERNAL', undefined, requestId);

    const { error: updErr } = await admin
      .from('profiles')
      .update({ status: 'active' })
      .eq('user_id', targetUserId);
    if (updErr) return jsonError(req, 500, 'INTERNAL', undefined, requestId);

    await admin.from('audit_log').insert({
      actor_id: actor.id,
      actor_role: 'admin',
      action: 'admin.unblock',
      target_user_id: targetUserId,
      meta: {},
    });

    return jsonOk(req, { unblocked: true });
  } catch {
    return jsonError(req, 500, 'INTERNAL', undefined, requestId);
  }
});
