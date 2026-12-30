// Edge Function: delete-account
// Instant irreversible self-deletion for authenticated user (JWT).
// Protects the last active admin; cascades all user tables via auth.users FK.
import { getAdminClient, verifyUserFromRequest } from '../_shared/auth.ts';
import { getCorsHeaders, jsonError, jsonOk } from '../_shared/cors.ts';

Deno.serve(async (req: Request) => {
  if (req.method === 'OPTIONS') {
    return new Response(null, { status: 204, headers: getCorsHeaders(req) });
  }
  if (req.method !== 'POST') {
    return jsonError(req, 405, 'INVALID_STATE');
  }

  const requestId = crypto.randomUUID();
  const { user, status: authStatus, errorCode } = await verifyUserFromRequest(req);
  if (!user || errorCode) {
    return jsonError(req, authStatus, errorCode ?? 'NOT_AUTHENTICATED', undefined, requestId);
  }

  try {
    const admin = getAdminClient();

    // Check profile status (Decision 3A: blocked users cannot self-delete) & last-admin guard.
    const { data: profile, error: profileErr } = await admin
      .from('profiles')
      .select('role, status')
      .eq('user_id', user.id)
      .maybeSingle();

    if (profileErr) {
      return jsonError(req, 500, 'INTERNAL', undefined, requestId);
    }

    if (profile?.status === 'blocked') {
      return jsonError(req, 403, 'ACCOUNT_BLOCKED', undefined, requestId);
    }

    if (profile?.role === 'admin' && profile?.status === 'active') {
      const { count, error: countErr } = await admin
        .from('profiles')
        .select('user_id', { count: 'exact', head: true })
        .eq('role', 'admin')
        .eq('status', 'active')
        .neq('user_id', user.id);

      if (countErr) {
        return jsonError(req, 500, 'INTERNAL', undefined, requestId);
      }

      if ((count ?? 0) === 0) {
        return jsonError(
          req,
          409,
          'INVALID_STATE',
          { reason: 'LAST_ADMIN_PROTECTED' },
          requestId,
        );
      }
    }

    const { error: deleteErr } = await admin.auth.admin.deleteUser(user.id);
    if (deleteErr) {
      return jsonError(req, 500, 'INTERNAL', undefined, requestId);
    }

    // Anonymized audit record (UUID only, no email/name/secrets).
    const { error: auditErr } = await admin.from('audit_log').insert({
      actor_id: user.id,
      actor_role: 'user',
      action: 'account.self_delete',
      target_user_id: user.id,
      meta: {},
    });
    if (auditErr) {
      console.warn('delete_account_audit_failed', { requestId, code: auditErr.code ?? 'db_error' });
    }

    return jsonOk(req, { deleted: true });
  } catch {
    return jsonError(req, 500, 'INTERNAL', undefined, requestId);
  }
});
