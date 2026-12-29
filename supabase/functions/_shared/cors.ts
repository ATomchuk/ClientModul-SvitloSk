// Shared CORS & safe JSON response helpers for Supabase Edge Functions.

export function getCorsHeaders(req: Request): Record<string, string> {
  const origin = req.headers.get('origin') ?? '';
  const allowedRaw = Deno.env.get('PUSH_ALLOWED_ORIGINS') ?? '';
  const allowed = allowedRaw
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);

  const isLocalhost = /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin);
  const allowOrigin = origin && (isLocalhost || allowed.includes(origin)) ? origin : '';

  const headers: Record<string, string> = {
    'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
    Vary: 'Origin',
  };

  if (allowOrigin) {
    headers['Access-Control-Allow-Origin'] = allowOrigin;
  }

  return headers;
}

export function jsonOk<T>(req: Request, data: T, status = 200): Response {
  return new Response(JSON.stringify({ ok: true, data }), {
    status,
    headers: {
      ...getCorsHeaders(req),
      'Content-Type': 'application/json; charset=utf-8',
    },
  });
}

export function jsonError(
  req: Request,
  status: number,
  code: string,
  details?: Record<string, unknown>,
  requestId?: string,
): Response {
  return new Response(
    JSON.stringify({
      ok: false,
      error: {
        code,
        ...(details ? { details } : {}),
        ...(requestId ? { requestId } : {}),
        retryable: status >= 500 || status === 429,
      },
    }),
    {
      status,
      headers: {
        ...getCorsHeaders(req),
        'Content-Type': 'application/json; charset=utf-8',
      },
    },
  );
}
