import type {
  ApiError,
  FeedbackInput,
  LocationInput,
  QuietHours,
  Result,
} from '../public/types.js';
import { err, ok } from '../public/errors.js';

const HHMM_RE = /^([01]\d|2[0-3]):[0-5]\d$/;
// eslint-disable-next-line no-control-regex
const CONTROL_CHARS_RE = /[\x00-\x1F\x7F]/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function normalizeLocationName(name: string): string {
  return name.normalize('NFC').trim();
}

export function validateLocationName(name: string, maxLength = 30): Result<string> {
  if (typeof name !== 'string') {
    return err({ code: 'VALIDATION_ERROR', details: { field: 'name', reason: 'must_be_string' } });
  }
  const normalized = normalizeLocationName(name);
  const length = Array.from(normalized).length;
  if (length < 1 || length > maxLength) {
    return err({ code: 'VALIDATION_ERROR', details: { field: 'name', reason: 'length' } });
  }
  if (CONTROL_CHARS_RE.test(normalized)) {
    return err({ code: 'VALIDATION_ERROR', details: { field: 'name', reason: 'control_chars' } });
  }
  return ok(normalized);
}

export function validateQuietHours(quietHours: QuietHours | null): Result<QuietHours | null> {
  if (quietHours === null) {
    return ok(null);
  }
  if (
    typeof quietHours !== 'object' ||
    typeof quietHours.from !== 'string' ||
    typeof quietHours.to !== 'string' ||
    !HHMM_RE.test(quietHours.from) ||
    !HHMM_RE.test(quietHours.to) ||
    quietHours.from === quietHours.to
  ) {
    return err({ code: 'QUIET_RANGE_INVALID', details: { field: 'quietHours' } });
  }
  return ok({ from: quietHours.from, to: quietHours.to });
}

function toMinutesOfDay(hhmm: string): number {
  const [h = 0, m = 0] = hhmm.split(':').map(Number);
  return h * 60 + m;
}

/**
 * Checks if a Kyiv local wall-clock time ("HH:MM") falls inside half-open [from, to).
 * Supports overnight ranges where from > to (e.g. 23:00–07:00).
 */
export function isTimeInQuietHours(quietHours: QuietHours | null, hhmm: string): boolean {
  if (!quietHours) return false;
  const t = toMinutesOfDay(hhmm);
  const from = toMinutesOfDay(quietHours.from);
  const to = toMinutesOfDay(quietHours.to);
  if (from < to) {
    return t >= from && t < to;
  }
  // Overnight crossing midnight
  return t >= from || t < to;
}

export function validateLocationInput(
  input: LocationInput,
  options: { maxNameLength?: number; allowedLeads?: number[] } = {},
): Result<LocationInput> {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    return err({ code: 'VALIDATION_ERROR', details: { field: 'input', reason: 'invalid' } });
  }
  const nameRes = validateLocationName(input.name, options.maxNameLength ?? 30);
  if (!nameRes.ok) return nameRes;

  if (typeof input.subqueue !== 'string' || !/^\d+\.\d+$/.test(input.subqueue)) {
    return err({ code: 'SUBQUEUE_UNKNOWN', details: { subqueue: input.subqueue } });
  }

  const allowedLeads = options.allowedLeads ?? [10, 15, 20];
  if (!allowedLeads.includes(input.leadMinutes)) {
    return err({ code: 'LEAD_OPTION_INVALID', details: { allowed: allowedLeads } });
  }

  const quietRes = validateQuietHours(input.quietHours);
  if (!quietRes.ok) return quietRes;

  if (input.isActive !== undefined && typeof input.isActive !== 'boolean') {
    return err({
      code: 'VALIDATION_ERROR',
      details: { field: 'isActive', reason: 'must_be_boolean' },
    });
  }

  if (input.clientRequestId !== undefined && !UUID_RE.test(input.clientRequestId)) {
    return err({
      code: 'VALIDATION_ERROR',
      details: { field: 'clientRequestId', reason: 'invalid_uuid' },
    });
  }

  return ok({
    name: nameRes.data,
    subqueue: input.subqueue,
    leadMinutes: input.leadMinutes,
    quietHours: quietRes.data,
    isActive: input.isActive ?? true,
    ...(input.clientRequestId !== undefined ? { clientRequestId: input.clientRequestId } : {}),
  });
}

export function validateFeedbackInput(
  input: FeedbackInput,
  maxLength = 2000,
): Result<FeedbackInput> {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    return err({ code: 'VALIDATION_ERROR', details: { field: 'input', reason: 'invalid' } });
  }
  if (!['bug', 'idea', 'other'].includes(input.category)) {
    return err({ code: 'VALIDATION_ERROR', details: { field: 'category', reason: 'invalid' } });
  }
  if (typeof input.text !== 'string') {
    return err({ code: 'VALIDATION_ERROR', details: { field: 'text', reason: 'must_be_string' } });
  }
  const text = input.text.trim();
  const len = Array.from(text).length;
  if (len < 1 || len > maxLength) {
    return err({ code: 'VALIDATION_ERROR', details: { field: 'text', reason: 'length' } });
  }
  return ok({ category: input.category, text });
}

export function validateRedirectTo(
  redirectTo: string | undefined,
  appOrigin: string | undefined,
): Result<string | undefined> {
  if (!redirectTo) return ok(undefined);
  if (!appOrigin) {
    return err({
      code: 'VALIDATION_ERROR',
      details: { field: 'redirectTo', reason: 'app_origin_required' },
    });
  }
  try {
    const resolved = new URL(redirectTo, appOrigin);
    const expected = new URL(appOrigin);
    if (resolved.origin !== expected.origin) {
      return err({
        code: 'VALIDATION_ERROR',
        details: { field: 'redirectTo', reason: 'cross_origin' },
      });
    }
    return ok(resolved.toString());
  } catch {
    const error: ApiError = {
      code: 'VALIDATION_ERROR',
      details: { field: 'redirectTo', reason: 'invalid_url' },
    };
    return err(error);
  }
}
