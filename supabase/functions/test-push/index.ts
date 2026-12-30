// Edge Function: test-push
// Sends a single test Web Push notification to the authenticated user's own device subscription.
// Enforces 5-min cooldown (TEST_PUSH_COOLDOWN) and 10/hour limit (RATE_LIMITED).
import { getAdminClient, verifyUserFromRequest } from '../_shared/auth.ts';
import { getCorsHeaders, jsonError, jsonOk } from '../_shared/cors.ts';
import { sendWebPush } from '../_shared/webpush.ts';

async function hashEndpoint(endpoint: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(endpoint));
  const hex = Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
  return `sha256:${hex}`;
}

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

  let endpoint = '';
  try {
    const body = (await req.json()) as { endpoint?: unknown };
    if (typeof body.endpoint === 'string') {
      endpoint = body.endpoint.trim();
    }
  } catch {
    return jsonError(req, 400, 'VALIDATION_ERROR', { field: 'endpoint' }, requestId);
  }

  if (!endpoint || !endpoint.startsWith('https://')) {
    return jsonError(req, 400, 'VALIDATION_ERROR', { field: 'endpoint' }, requestId);
  }

  try {
    const admin = getAdminClient();

    const { data: profile, error: profErr } = await admin
      .from('profiles')
      .select('status')
      .eq('user_id', user.id)
      .maybeSingle();

    if (profErr) return jsonError(req, 500, 'INTERNAL', undefined, requestId);
    if (!profile) return jsonError(req, 403, 'CONSENT_REQUIRED', undefined, requestId);
    if (profile.status === 'blocked') {
      return jsonError(req, 403, 'ACCOUNT_BLOCKED', undefined, requestId);
    }

    const { data: sub, error: subErr } = await admin
      .from('push_subscriptions')
      .select('id, user_id, endpoint, p256dh, auth, revoked_at')
      .eq('endpoint', endpoint)
      .maybeSingle();

    if (subErr) return jsonError(req, 500, 'INTERNAL', undefined, requestId);
    if (!sub || sub.user_id !== user.id || sub.revoked_at !== null) {
      return jsonError(req, 404, 'PUSH_SUBSCRIPTION_MISSING', undefined, requestId);
    }

    // Load rate limit settings from app_settings.
    const { data: settings } = await admin
      .from('app_settings')
      .select('rate_limits')
      .eq('id', true)
      .maybeSingle();

    const rl = (settings?.rate_limits ?? {}) as Record<
      string,
      { limit?: number; windowSeconds?: number }
    >;
    const cooldownSec = rl.test_push_cooldown?.windowSeconds ?? 300;
    const hourlyLimit = rl.test_push_hourly?.limit ?? 10;
    const hourlySec = rl.test_push_hourly?.windowSeconds ?? 3600;
    const nowMs = Date.now();

    const endpointHash = await hashEndpoint(endpoint);

    // Check 5-min cooldown per user + hashed endpoint.
    const { data: recentEndpoint } = await admin
      .from('rate_limit_events')
      .select('occurred_at')
      .eq('user_id', user.id)
      .eq('scope', 'test_push')
      .eq('endpoint', endpointHash)
      .gt('occurred_at', new Date(nowMs - cooldownSec * 1000).toISOString())
      .order('occurred_at', { ascending: true })
      .limit(1);

    if (recentEndpoint && recentEndpoint.length > 0) {
      const oldestMs = new Date(recentEndpoint[0]!.occurred_at).getTime();
      const retryAfterSeconds = Math.max(1, Math.ceil((oldestMs + cooldownSec * 1000 - nowMs) / 1000));
      return jsonError(
        req,
        429,
        'TEST_PUSH_COOLDOWN',
        { retryAfterSeconds },
        requestId,
      );
    }

    // Check hourly limit per user.
    const { data: recentUser } = await admin
      .from('rate_limit_events')
      .select('occurred_at')
      .eq('user_id', user.id)
      .eq('scope', 'test_push')
      .gt('occurred_at', new Date(nowMs - hourlySec * 1000).toISOString())
      .order('occurred_at', { ascending: true });

    if ((recentUser?.length ?? 0) >= hourlyLimit) {
      const oldestMs = new Date(recentUser![0]!.occurred_at).getTime();
      const retryAfterSeconds = Math.max(1, Math.ceil((oldestMs + hourlySec * 1000 - nowMs) / 1000));
      return jsonError(
        req,
        429,
        'RATE_LIMITED',
        { scope: 'test_push', limit: hourlyLimit, retryAfterSeconds },
        requestId,
      );
    }

    const result = await sendWebPush(
      { id: sub.id, endpoint: sub.endpoint, p256dh: sub.p256dh, auth: sub.auth },
      {
        v: 1,
        id: crypto.randomUUID(),
        kind: 'test',
        title: 'Тестове сповіщення',
        body: 'Сповіщення на цьому пристрої працюють',
        url: '/?view=account',
        tag: 'svitlosk:test',
        ts: new Date().toISOString(),
      },
      { ttlSeconds: 60, urgency: 'high', topic: 'svitlosk_test' },
    );

    if (result.httpStatus === 404 || result.httpStatus === 410 || result.errorCode === 'gone') {
      await admin
        .from('push_subscriptions')
        .update({ revoked_at: new Date().toISOString(), revoked_reason: 'gone' })
        .eq('id', sub.id);
      return jsonError(req, 410, 'PUSH_SUBSCRIPTION_MISSING', undefined, requestId);
    }

    if (!result.ok) {
      return jsonError(
        req,
        502,
        'INTERNAL',
        { deliveryError: result.errorCode ?? 'other' },
        requestId,
      );
    }

    // Record hashed endpoint rate-limit event after accepted delivery so transient push errors
    // do not lock the user into a 5-minute cooldown.
    const { error: rlErr } = await admin.from('rate_limit_events').insert({
      user_id: user.id,
      scope: 'test_push',
      endpoint: endpointHash,
    });
    if (rlErr) {
      console.warn('test_push_rl_insert_failed', { requestId, code: rlErr.code ?? 'db_error' });
    }

    await admin
      .from('push_subscriptions')
      .update({ failed_count: 0, last_success_at: new Date().toISOString() })
      .eq('id', sub.id);

    return jsonOk(req, { accepted: true, cooldownSeconds: cooldownSec });
  } catch {
    return jsonError(req, 500, 'INTERNAL', undefined, requestId);
  }
});
