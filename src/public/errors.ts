import type { ApiError, ErrorCode, Result } from './types.js';

const KNOWN_ERROR_CODES = new Set<ErrorCode>([
  'NOT_INITIALIZED',
  'NOT_AUTHENTICATED',
  'FORBIDDEN',
  'ACCOUNT_BLOCKED',
  'CONSENT_REQUIRED',
  'CONSENT_VERSION_MISMATCH',
  'INVALID_STATE',
  'VALIDATION_ERROR',
  'NOT_FOUND',
  'LOCATION_LIMIT_REACHED',
  'SUBQUEUE_TAKEN',
  'SUBQUEUE_UNKNOWN',
  'LEAD_OPTION_INVALID',
  'QUIET_RANGE_INVALID',
  'FEEDBACK_LIMIT_REACHED',
  'RATE_LIMITED',
  'TEST_PUSH_COOLDOWN',
  'PUSH_UNSUPPORTED',
  'PUSH_IOS_INSTALL_REQUIRED',
  'PUSH_PERMISSION_DENIED',
  'PUSH_SUBSCRIPTION_MISSING',
  'PUSH_SUBSCRIPTION_MISMATCH',
  'SCHEMA_INCOMPATIBLE',
  'NETWORK_ERROR',
  'TIMEOUT',
  'INTERNAL',
]);

export function ok<T>(data: T): Result<T> {
  return { ok: true, data };
}

export function err<T = never>(error: ApiError): Result<T> {
  return { ok: false, error };
}

export function isKnownErrorCode(value: string): value is ErrorCode {
  return KNOWN_ERROR_CODES.has(value as ErrorCode);
}

function parseDetails(raw?: string | null): Record<string, unknown> | undefined {
  if (!raw) return undefined;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // Do not expose unparsed SQL details to clients.
  }
  return undefined;
}

export interface RawPostgrestError {
  code?: string;
  message?: string;
  details?: string | null;
  status?: number;
}

export function normalizeRpcError(raw: RawPostgrestError | unknown): ApiError {
  if (raw && typeof raw === 'object') {
    const e = raw as RawPostgrestError & { name?: string };

    if (e.name === 'AbortError') {
      return { code: 'TIMEOUT', retryable: true };
    }

    if (e instanceof TypeError) {
      return { code: 'NETWORK_ERROR', retryable: true };
    }

    const message = typeof e.message === 'string' ? e.message.trim() : '';
    if (isKnownErrorCode(message)) {
      const details = parseDetails(e.details);
      const retryAfterSeconds =
        typeof details?.retryAfterSeconds === 'number' ? details.retryAfterSeconds : undefined;
      return {
        code: message,
        ...(details ? { details } : {}),
        ...(retryAfterSeconds !== undefined ? { retryAfterSeconds } : {}),
        retryable:
          message === 'RATE_LIMITED' || message === 'NETWORK_ERROR' || message === 'TIMEOUT',
      };
    }

    if (e.code === '42501') {
      return { code: 'FORBIDDEN' };
    }

    if (e.status === 401) {
      return { code: 'NOT_AUTHENTICATED' };
    }

    if (e.status === 403) {
      return { code: 'FORBIDDEN' };
    }

    if (e.status === 404) {
      return { code: 'NOT_FOUND' };
    }

    if (e.status === 409) {
      return { code: 'INVALID_STATE' };
    }

    if (e.status === 429) {
      return { code: 'RATE_LIMITED', retryable: true };
    }

    if (typeof e.status === 'number' && e.status >= 500) {
      return { code: 'INTERNAL', retryable: true };
    }

    if (/failed to fetch|networkerror|fetch failed|load failed/i.test(message)) {
      return { code: 'NETWORK_ERROR', retryable: true };
    }
  }

  return { code: 'INTERNAL' };
}
