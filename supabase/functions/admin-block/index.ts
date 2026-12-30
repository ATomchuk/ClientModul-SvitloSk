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

    const alreadyBlocked = target.status === 'blocked';

    if (!alreadyBlocked && target.role === 'admin' && target.status === 'active') {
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

    // Ban in Supabase Auth FIRST so a partial failure can be cleanly retried (CODE-09).
    const { error: banErr } = await admin.auth.admin.updateUserById(targetUserId, {
      ban_duration: '876000h',
    });
    if (banErr) {
      return jsonError(req, 500, 'INTERNAL', undefined, requestId);
    }

    if (!alreadyBlocked) {
      const { error: updErr } = await admin
        .from('profiles')
        .update({ status: 'blocked' })
        .eq('user_id', targetUserId);

      if (updErr) {
        if (updErr.message?.includes('INVALID_STATE')) {
          // Roll back Auth ban if DB last-admin trigger rejected the status change.
          await admin.auth.admin.updateUserById(targetUserId, { ban_duration: 'none' });
          return jsonError(req, 409, 'INVALID_STATE', { reason: 'LAST_ADMIN_PROTECTED' }, requestId);
        }
        return jsonError(req, 500, 'INTERNAL', undefined, requestId);
      }
    }

    const nowIso = new Date().toISOString();
    const { error: detachErr } = await admin
      .from('push_subscriptions')
      .update({ user_id: null, detached_at: nowIso, revoked_at: nowIso, revoked_reason: 'blocked' })
      .eq('user_id', targetUserId);
    if (detachErr) {
      return jsonError(req, 500, 'INTERNAL', undefined, requestId);
    }

    const { error: cancelErr } = await admin
      .from('notification_queue')
      .update({ status: 'skipped', skip_reason: 'ineligible', claimed_at: null, claim_token: null })
      .eq('user_id', targetUserId)
      .in('status', ['pending', 'claimed']);
    if (cancelErr) {
      return jsonError(req, 500, 'INTERNAL', undefined, requestId);
    }

    if (!alreadyBlocked) {
      const { error: auditErr } = await admin.from('audit_log').insert({
        actor_id: actor.id,
        actor_role: 'admin',
        action: 'admin.block',
        target_user_id: targetUserId,
        meta: reason ? { reason } : {},
      });
      if (auditErr) {
        console.warn('admin_block_audit_failed', { requestId, code: auditErr.code ?? 'db_error' });
      }
      return jsonOk(req, { blocked: true });
    }

    return jsonOk(req, { blocked: true, alreadyBlocked: true });
  } catch {
    return jsonError(req, 500, 'INTERNAL', undefined, requestId);
  }
});
