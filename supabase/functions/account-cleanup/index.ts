// Edge Function: account-cleanup
// Scheduled automatic deletion of Auth accounts inactive for 12 months (admins excluded)
// and empty Auth accounts without a profile older than 24h.
// Auth: x-cleanup-secret header ONLY. NEVER accepts user or admin JWT.
import { getAdminClient } from '../_shared/auth.ts';
import { jsonError } from '../_shared/cors.ts';
import { verifyServiceSecret } from '../_shared/secrets.ts';

interface DueDeletion {
  userId: string;
  reason: 'inactivity_12m' | 'empty_auth_24h';
}

Deno.serve(async (req: Request) => {
  if (req.method !== 'POST') {
    return jsonError(req, 405, 'INVALID_STATE');
  }

  const requestId = crypto.randomUUID();
  const secretCheck = verifyServiceSecret(
    req,
    'x-cleanup-secret',
    'CLEANUP_SECRET',
    'CLEANUP_SECRET_PREVIOUS',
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

  try {
    const admin = getAdminClient();
    const { data, error } = await admin.rpc('service_due_account_deletions', {
      p_include_empty_auth: true,
    });
    if (error) {
      return jsonError(req, 500, 'INTERNAL', undefined, requestId);
    }

    const due = (Array.isArray(data) ? data : []) as DueDeletion[];
    let deletedCount = 0;
    let failedCount = 0;

    for (const item of due) {
      // Double-check the user is not an active admin before calling deleteUser.
      const { data: profile } = await admin
        .from('profiles')
        .select('role')
        .eq('user_id', item.userId)
        .maybeSingle();

      if (profile?.role === 'admin') {
        continue;
      }
      if (item.reason === 'empty_auth_24h' && profile) {
        continue;
      }

      const { error: delErr } = await admin.auth.admin.deleteUser(item.userId);
      if (delErr) {
        failedCount++;
        continue;
      }

      deletedCount++;
      await admin.from('audit_log').insert({
        actor_id: null,
        actor_role: 'system',
        action: item.reason === 'inactivity_12m' ? 'account.auto_delete' : 'account.empty_auth_cleanup',
        target_user_id: item.userId,
        meta: { reason: item.reason },
      });
    }

    return new Response(
      JSON.stringify({
        ok: true,
        requestId,
        candidates: due.length,
        deleted: deletedCount,
        failed: failedCount,
      }),
      { status: 200, headers: { 'Content-Type': 'application/json; charset=utf-8' } },
    );
  } catch {
    return jsonError(req, 500, 'INTERNAL', undefined, requestId);
  }
});
