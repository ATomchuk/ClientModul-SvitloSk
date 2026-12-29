import { describe, expect, it } from 'vitest';
import {
  buildContinuousOutageBlocks,
  canonicalizeSchedulePayload,
  intervalsToGrid48,
  kyivWallClockToUtc,
  normalizeIntervals,
  normalizeParserSlice,
  type ParserGpvSlice,
} from '../../src/schedule/normalize.js';

function makeSlice(
  date: string,
  status: ParserGpvSlice['status'],
  revision: number,
  intervalsBySubqueue: Record<string, Array<{ from: string; to: string }>>,
): ParserGpvSlice {
  const subqueues: ParserGpvSlice['subqueues'] = {};
  for (const [code, intervals] of Object.entries(intervalsBySubqueue)) {
    subqueues[code] = { intervals, grid_48: intervalsToGrid48(intervals) };
  }
  return {
    schema_version: '1.0',
    dataset: 'gpv',
    date,
    status,
    revision,
    generated_at: '2026-12-29T21:23:27+02:00',
    subqueues,
  };
}

describe('normalizeIntervals & Parser-SvitloSk-2 format', () => {
  it('merges adjacent intervals and preserves 30-min gaps', () => {
    expect(
      normalizeIntervals([
        { from: '12:00', to: '14:00' },
        { from: '10:00', to: '12:00' },
      ]),
    ).toEqual([{ from: '10:00', to: '14:00' }]);

    expect(
      normalizeIntervals([
        { from: '10:00', to: '12:00' },
        { from: '12:30', to: '14:00' },
      ]),
    ).toEqual([
      { from: '10:00', to: '12:00' },
      { from: '12:30', to: '14:00' },
    ]);
  });

  it('rejects overlapping intervals and grid_48 mismatch', () => {
    expect(() =>
      normalizeIntervals([
        { from: '10:00', to: '12:30' },
        { from: '12:00', to: '14:00' },
      ]),
    ).toThrow(/OVERLAPPING_INTERVAL/);

    const bad = makeSlice('2026-12-29', 'initial', 1, {
      '1.1': [{ from: '10:00', to: '12:00' }],
    });
    bad.subqueues['1.1']!.grid_48 = '1'.repeat(48);
    expect(() => normalizeParserSlice(bad)).toThrow(/GRID_48_MISMATCH/);
  });

  it('canonical JSON ignores revision, generated_at, and key order', () => {
    const a = normalizeParserSlice(
      makeSlice('2026-12-29', 'initial', 1, {
        '2.1': [{ from: '08:00', to: '11:00' }],
        '1.1': [{ from: '19:00', to: '22:00' }],
      }),
    );
    const bSlice = makeSlice('2026-12-29', 'initial', 5, {
      '1.1': [{ from: '19:00', to: '22:00' }],
      '2.1': [{ from: '08:00', to: '11:00' }],
    });
    bSlice.generated_at = '2026-12-29T23:59:59+02:00';
    const b = normalizeParserSlice(bSlice);
    expect(canonicalizeSchedulePayload(a)).toBe(canonicalizeSchedulePayload(b));
  });
});

describe('buildContinuousOutageBlocks — Option 5-B smooth midnight transition', () => {
  it('Case 1: merges 22:00–24:00 + 00:00–03:00 into one block with NO midnight event', () => {
    const today = normalizeParserSlice(
      makeSlice('2026-12-29', 'initial', 1, { '4.1': [{ from: '22:00', to: '24:00' }] }),
    );
    const tomorrow = normalizeParserSlice(
      makeSlice('2026-12-30', 'initial', 1, { '4.1': [{ from: '00:00', to: '03:00' }] }),
    );

    const { blocks, events } = buildContinuousOutageBlocks(today, tomorrow);
    expect(blocks).toHaveLength(1);
    expect(blocks[0]).toMatchObject({
      subqueue: '4.1',
      startsAtUtc: '2026-12-29T20:00:00.000Z',
      endsAtUtc: '2026-12-30T01:00:00.000Z',
      mergedAcrossMidnight: true,
      provisionalEnd: false,
    });
    expect(events).toEqual([
      { subqueue: '4.1', kind: 'off', eventAtUtc: '2026-12-29T20:00:00.000Z' },
      { subqueue: '4.1', kind: 'on', eventAtUtc: '2026-12-30T01:00:00.000Z' },
    ]);
  });

  it('Case 2: emits real ON at 00:00 when D ends 24:00 and D+1 is ready with power at 00:00', () => {
    const today = normalizeParserSlice(
      makeSlice('2026-12-29', 'initial', 1, { '4.1': [{ from: '22:00', to: '24:00' }] }),
    );
    const tomorrow = normalizeParserSlice(
      makeSlice('2026-12-30', 'initial', 1, { '4.1': [{ from: '01:00', to: '03:00' }] }),
    );

    const { blocks, events } = buildContinuousOutageBlocks(today, tomorrow);
    expect(blocks).toHaveLength(2);
    expect(blocks[0]?.provisionalEnd).toBe(false);
    expect(events).toEqual([
      { subqueue: '4.1', kind: 'off', eventAtUtc: '2026-12-29T20:00:00.000Z' },
      { subqueue: '4.1', kind: 'on', eventAtUtc: '2026-12-29T22:00:00.000Z' },
      { subqueue: '4.1', kind: 'off', eventAtUtc: '2026-12-29T23:00:00.000Z' },
      { subqueue: '4.1', kind: 'on', eventAtUtc: '2026-12-30T01:00:00.000Z' },
    ]);
  });

  it('Case 3: emits real OFF at 00:00 when D has power and D+1 starts outage at 00:00', () => {
    const today = normalizeParserSlice(
      makeSlice('2026-12-29', 'initial', 1, { '4.1': [{ from: '11:00', to: '14:00' }] }),
    );
    const tomorrow = normalizeParserSlice(
      makeSlice('2026-12-30', 'initial', 1, { '4.1': [{ from: '00:00', to: '03:00' }] }),
    );

    const { events } = buildContinuousOutageBlocks(today, tomorrow);
    expect(events).toContainEqual({
      subqueue: '4.1',
      kind: 'off',
      eventAtUtc: '2026-12-29T22:00:00.000Z',
    });
  });

  it('Case 4 (Option 5-B): suppresses ON warning at 24:00 when D+1 is waiting', () => {
    const today = normalizeParserSlice(
      makeSlice('2026-12-29', 'initial', 1, { '4.1': [{ from: '22:00', to: '24:00' }] }),
    );
    const tomorrow = normalizeParserSlice(
      makeSlice('2026-12-30', 'waiting', 0, { '4.1': [] }),
    );

    const { blocks, events } = buildContinuousOutageBlocks(today, tomorrow);
    expect(blocks).toHaveLength(1);
    expect(blocks[0]?.provisionalEnd).toBe(true);
    expect(events).toEqual([
      { subqueue: '4.1', kind: 'off', eventAtUtc: '2026-12-29T20:00:00.000Z' },
    ]);
  });
});

describe('kyivWallClockToUtc & DST (Q-04)', () => {
  it('converts standard winter time (UTC+2) and summer time (UTC+3)', () => {
    expect(kyivWallClockToUtc('2026-12-29', '22:00')).toBe('2026-12-29T20:00:00.000Z');
    expect(kyivWallClockToUtc('2026-12-29', '24:00')).toBe('2026-12-29T22:00:00.000Z');
    expect(kyivWallClockToUtc('2027-07-01', '12:00')).toBe('2027-07-01T09:00:00.000Z');
  });

  it('handles spring DST forward jump (2027-03-28 03:00 nonexistent -> shifted +1h)', () => {
    // At 2027-03-28 01:00 UTC, Kyiv jumps 03:00 EET -> 04:00 EEST.
    expect(kyivWallClockToUtc('2027-03-28', '02:30')).toBe('2027-03-28T00:30:00.000Z');
    expect(kyivWallClockToUtc('2027-03-28', '03:00')).toBe('2027-03-28T01:00:00.000Z'); // 04:00 EEST
    expect(kyivWallClockToUtc('2027-03-28', '03:30')).toBe('2027-03-28T01:30:00.000Z'); // 04:30 EEST
    expect(kyivWallClockToUtc('2027-03-28', '04:00')).toBe('2027-03-28T01:00:00.000Z');
  });

  it('handles autumn DST fallback (2027-10-31 03:00 ambiguous -> picks first occurrence)', () => {
    // At 2027-10-31 01:00 UTC, Kyiv falls back 04:00 EEST -> 03:00 EET.
    // First 03:30 is 00:30 UTC (EEST, +03:00); second 03:30 is 01:30 UTC (EET, +02:00).
    expect(kyivWallClockToUtc('2027-10-31', '03:30')).toBe('2027-10-31T00:30:00.000Z');
    expect(kyivWallClockToUtc('2027-10-31', '04:00')).toBe('2027-10-31T02:00:00.000Z');
  });
});
