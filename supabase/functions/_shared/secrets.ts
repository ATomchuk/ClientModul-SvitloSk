// Timing-safe shared secret verification with optional rotation (`*_PREVIOUS`) support.

const encoder = new TextEncoder();

export function timingSafeEqualStr(a: string, b: string): boolean {
  const ab = encoder.encode(a);
  const bb = encoder.encode(b);
  const maxLen = Math.max(ab.length, bb.length);
  let diff = ab.length ^ bb.length;
  for (let i = 0; i < maxLen; i++) {
    diff |= (ab[i] ?? 0) ^ (bb[i] ?? 0);
  }
  return diff === 0;
}

export type SecretCheckResult = 'ok' | 'unauthorized' | 'misconfigured';

export function verifyServiceSecret(
  req: Request,
  headerName: string,
  primaryEnvName: string,
  previousEnvName?: string,
): SecretCheckResult {
  const primary = (Deno.env.get(primaryEnvName) ?? '').trim();
  const previous = previousEnvName ? (Deno.env.get(previousEnvName) ?? '').trim() : '';

  if (!primary && !previous) {
    return 'misconfigured';
  }

  const provided = (req.headers.get(headerName) ?? '').trim();
  if (!provided) {
    return 'unauthorized';
  }

  if (primary && timingSafeEqualStr(provided, primary)) {
    return 'ok';
  }
  if (previous && timingSafeEqualStr(provided, previous)) {
    return 'ok';
  }
  return 'unauthorized';
}
