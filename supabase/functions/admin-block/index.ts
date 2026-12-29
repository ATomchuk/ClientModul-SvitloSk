// Edge Function: admin-block
// Blocks a user account (bans in Auth, sets status='blocked', detaches push subs, cancels pending).
// Auth: active admin JWT only. Protects the last active admin.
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
    if (!target) return jsonError(req, 404, 'NOT_FOUND', undefined, requestId);

    // Idempotent if already blocked.
    if (target.status === 'blocked') {
      return jsonOk(req, { blocked: true, alreadyBlocked: true });
    }

    if (target.role === 'admin' && target.status === 'active') {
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

    const { error: updErr } = await admin
      .from('profiles')
      .update({ status: 'blocked' })
      .eq('user_id', targetUserId);

    if (updErr) {
      if (updErr.message?.includes('INVALID_STATE')) {
        return jsonError(req, 409, 'INVALID_STATE', { reason: 'LAST_ADMIN_PROTECTED' }, requestId);
      }
      return jsonError(req, 500, 'INTERNAL', undefined, requestId);
    }

    // Ban in Supabase Auth (~100 years).
    const { error: banErr } = await admin.auth.admin.updateUserById(targetUserId, {
      ban_duration: '876000h',
    });
    if (banErr) {
      return jsonError(req, 500, 'INTERNAL', undefined, requestId);
    }

    const nowIso = new Date().toISOString();
    await admin
      .from('push_subscriptions')
      .update({ user_id: null, detached_at: nowIso, revoked_at: nowIso, revoked_reason: 'blocked' })
      .eq('user_id', targetUserId);

    await admin
      .from('notification_queue')
      .update({ status: 'skipped', skip_reason: 'ineligible', claimed_at: null, claim_token: null })
      .eq('user_id', targetUserId)
      .in('status', ['pending', 'claimed']);

    await admin.from('audit_log').insert({
      actor_id: actor.id,
      actor_role: 'admin',
      action: 'admin.block',
      target_user_id: targetUserId,
      meta: reason ? { reason } : {},
    });

    return jsonOk(req, { blocked: true });
  } catch {
    return jsonError(req, 500, 'INTERNAL', undefined, requestId);
  }
});
