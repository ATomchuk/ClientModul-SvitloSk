// Edge Function: decline-consent
// First sign-in (no profile in svitlosk2.profiles): deletes empty Auth account immediately.
// Existing profile: leaves account and data untouched; SDK ends local session.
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
    const { data: profile, error: profileErr } = await admin
      .from('profiles')
      .select('user_id')
      .eq('user_id', user.id)
      .maybeSingle();

    if (profileErr) {
      return jsonError(req, 500, 'INTERNAL', undefined, requestId);
    }

    if (profile) {
      return jsonOk(req, { accountDeleted: false });
    }

    const { error: deleteErr } = await admin.auth.admin.deleteUser(user.id);
    if (deleteErr) {
      return jsonError(req, 500, 'INTERNAL', undefined, requestId);
    }

    return jsonOk(req, { accountDeleted: true });
  } catch {
    return jsonError(req, 500, 'INTERNAL', undefined, requestId);
  }
});
