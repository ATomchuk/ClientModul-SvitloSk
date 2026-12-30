import { describe, expect, it } from 'vitest';
import {
  isTimeInQuietHours,
  normalizeLocationName,
  validateFeedbackInput,
  validateLocationInput,
  validateLocationName,
  validateQuietHours,
  validateRedirectTo,
} from '../../src/validation/index.js';

describe('validateLocationName', () => {
  it('accepts valid trimmed NFC name', () => {
    const res = validateLocationName('  Дім  ');
    expect(res).toEqual({ ok: true, data: 'Дім' });
  });

  it('normalizes decomposed Unicode to NFC', () => {
    const decomposed = 'і\u0308'.normalize('NFD'); // ї decomposed
    expect(normalizeLocationName(decomposed)).toBe('ї');
  });

  it('rejects empty name and 31-char name', () => {
    expect(validateLocationName('   ').ok).toBe(false);
    expect(validateLocationName('a'.repeat(30)).ok).toBe(true);
    expect(validateLocationName('a'.repeat(31)).ok).toBe(false);
  });

  it('rejects control characters', () => {
    const res = validateLocationName('Дім\nКвартира');
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error.code).toBe('VALIDATION_ERROR');
  });
});

describe('quietHours', () => {
  it('accepts null (24/7 mode)', () => {
    expect(validateQuietHours(null)).toEqual({ ok: true, data: null });
    expect(isTimeInQuietHours(null, '03:00')).toBe(false);
  });

  it('rejects from == to and malformed HH:MM', () => {
    expect(validateQuietHours({ from: '00:00', to: '00:00' })).toMatchObject({
      ok: false,
      error: { code: 'QUIET_RANGE_INVALID' },
    });
    expect(validateQuietHours({ from: '24:00', to: '06:00' }).ok).toBe(false);
    expect(validateQuietHours({ from: '23:00', to: '7:00' }).ok).toBe(false);
  });

  it('handles half-open same-day range [13:00, 15:00)', () => {
    const q = { from: '13:00', to: '15:00' };
    expect(isTimeInQuietHours(q, '12:59')).toBe(false);
    expect(isTimeInQuietHours(q, '13:00')).toBe(true);
    expect(isTimeInQuietHours(q, '14:59')).toBe(true);
    expect(isTimeInQuietHours(q, '15:00')).toBe(false);
  });

  it('handles overnight range crossing midnight 23:00–07:00', () => {
    const q = { from: '23:00', to: '07:00' };
    expect(isTimeInQuietHours(q, '22:50')).toBe(false);
    expect(isTimeInQuietHours(q, '23:00')).toBe(true);
    expect(isTimeInQuietHours(q, '02:00')).toBe(true);
    expect(isTimeInQuietHours(q, '06:59')).toBe(true);
    expect(isTimeInQuietHours(q, '07:00')).toBe(false);
  });
});

describe('validateLocationInput', () => {
  it('accepts valid location with optional clientRequestId', () => {
    const res = validateLocationInput({
      name: 'Офіс',
      subqueue: '3.1',
      leadMinutes: 15,
      quietHours: { from: '23:00', to: '07:00' },
      clientRequestId: '11111111-2222-3333-4444-555555555555',
    });
    expect(res.ok).toBe(true);
  });

  it('rejects invalid leadMinutes and clientRequestId', () => {
    expect(
      validateLocationInput({
        name: 'Дім',
        subqueue: '1.1',
        leadMinutes: 25,
        quietHours: null,
      }),
    ).toMatchObject({ ok: false, error: { code: 'LEAD_OPTION_INVALID' } });

    expect(
      validateLocationInput({
        name: 'Дім',
        subqueue: '1.1',
        leadMinutes: 10,
        quietHours: null,
        clientRequestId: 'not-a-uuid',
      }),
    ).toMatchObject({ ok: false, error: { code: 'VALIDATION_ERROR' } });
  });

  it('rejects null input and non-boolean isActive safely', () => {
    expect(
      validateLocationInput(null as unknown as Parameters<typeof validateLocationInput>[0]),
    ).toMatchObject({
      ok: false,
      error: { code: 'VALIDATION_ERROR' },
    });
    expect(
      validateLocationInput({
        name: 'Дім',
        subqueue: '1.1',
        leadMinutes: 10,
        quietHours: null,
        isActive: 'yes' as unknown as boolean,
      }),
    ).toMatchObject({ ok: false, error: { code: 'VALIDATION_ERROR' } });
  });
});

describe('validateFeedbackInput', () => {
  it('accepts 2000 chars and rejects 0, 2001 chars, or null input', () => {
    expect(validateFeedbackInput({ category: 'bug', text: 'a'.repeat(2000) }).ok).toBe(true);
    expect(validateFeedbackInput({ category: 'idea', text: '   ' }).ok).toBe(false);
    expect(validateFeedbackInput({ category: 'other', text: 'a'.repeat(2001) }).ok).toBe(false);
    expect(
      validateFeedbackInput(null as unknown as Parameters<typeof validateFeedbackInput>[0]),
    ).toMatchObject({ ok: false, error: { code: 'VALIDATION_ERROR' } });
  });
});

describe('validateRedirectTo', () => {
  it('allows same-origin and rejects cross-origin', () => {
    expect(validateRedirectTo('/account', 'https://svitlosk.pages.dev')).toEqual({
      ok: true,
      data: 'https://svitlosk.pages.dev/account',
    });
    expect(validateRedirectTo('https://evil.example/cb', 'https://svitlosk.pages.dev').ok).toBe(
      false,
    );
  });
});
