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
      p_limit: 50,
    });
    if (error) {
      return jsonError(req, 500, 'INTERNAL', undefined, requestId);
    }

    const due = (Array.isArray(data) ? data : []) as DueDeletion[];
    let deletedCount = 0;
    let skippedCount = 0;
    let failedCount = 0;

    for (const item of due) {
      // Fresh atomic DB recheck immediately before irreversible Auth deletion (CODE-02).
      const { data: canDelete, error: recheckErr } = await admin.rpc('service_can_delete_account', {
        p_user_id: item.userId,
        p_reason: item.reason,
      });
      if (recheckErr || canDelete !== true) {
        skippedCount++;
        continue;
      }

      const { error: delErr } = await admin.auth.admin.deleteUser(item.userId);
      if (delErr) {
        failedCount++;
        continue;
      }

      deletedCount++;
      const { error: auditErr } = await admin.from('audit_log').insert({
        actor_id: null,
        actor_role: 'system',
        action: item.reason === 'inactivity_12m' ? 'account.auto_delete' : 'account.empty_auth_cleanup',
        target_user_id: item.userId,
        meta: { reason: item.reason },
      });
      if (auditErr) {
        console.warn('account_cleanup_audit_failed', { requestId, code: auditErr.code ?? 'db_error' });
      }
    }

    return new Response(
      JSON.stringify({
        ok: true,
        requestId,
        candidates: due.length,
        deleted: deletedCount,
        skipped: skippedCount,
        failed: failedCount,
      }),
      { status: 200, headers: { 'Content-Type': 'application/json; charset=utf-8' } },
    );
  } catch {
    return jsonError(req, 500, 'INTERNAL', undefined, requestId);
  }
});
