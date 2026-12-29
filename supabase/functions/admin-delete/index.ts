// Edge Function: admin-delete
// Deletes a user account via Supabase Auth Admin API (cascades all user tables).
// Idempotent when user no longer exists. Protects the last active admin.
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
  let reason: string | null = null;
  try {
    const body = (await req.json()) as { userId?: unknown; reason?: unknown };
    if (typeof body.userId === 'string') targetUserId = body.userId.trim();
    if (typeof body.reason === 'string') reason = body.reason.trim().slice(0, 200) || null;
  } catch {
    return jsonError(req, 400, 'VALIDATION_ERROR', { field: 'body' }, requestId);
  }

  if (!UUID_RE.test(targetUserId)) {
    return jsonError(req, 400, 'VALIDATION_ERROR', { field: 'userId' }, requestId);
  }

  try {
    const { data: target, error: targetErr } = await admin
      .from('profiles')
      .select('user_id, role, status')
      .eq('user_id', targetUserId)
      .maybeSingle();

    if (targetErr) return jsonError(req, 500, 'INTERNAL', undefined, requestId);

    if (target?.role === 'admin' && target?.status === 'active') {
      const { count, error: countErr } = await admin
        .from('profiles')
        .select('user_id', { count: 'exact', head: true })
        .eq('role', 'admin')
        .eq('status', 'active')
        .neq('user_id', targetUserId);
      if (countErr) return jsonError(req, 500, 'INTERNAL', undefined, requestId);
      if ((count ?? 0) === 0) {
        return jsonError(req, 409, 'INVALID_STATE', { reason: 'LAST_ADMIN_PROTECTED' }, requestId);
      }
    }

    const { error: delErr } = await admin.auth.admin.deleteUser(targetUserId);
    if (delErr) {
      if (/not found/i.test(delErr.message ?? '')) {
        return jsonOk(req, { deleted: true, alreadyDeleted: true });
      }
      return jsonError(req, 500, 'INTERNAL', undefined, requestId);
    }

    // Anonymized audit record (UUID only, no email/name).
    await admin.from('audit_log').insert({
      actor_id: actor.id,
      actor_role: 'admin',
      action: 'admin.delete',
      target_user_id: targetUserId,
      meta: reason ? { reason } : {},
    });

    return jsonOk(req, { deleted: true });
  } catch {
    return jsonError(req, 500, 'INTERNAL', undefined, requestId);
  }
});
