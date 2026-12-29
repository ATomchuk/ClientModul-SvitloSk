// Pure schedule normalization, Europe/Kyiv DST conversion, and smooth midnight transition (Option 5-B).
// Matches the real ATomchuk/Parser-SvitloSk-2 format (data_contract 1.4, schemas/gpv-slice.schema.json).

export type DatasetStatus = 'waiting' | 'initial' | 'updated' | 'canceled' | 'expired';

export interface TimeInterval {
  from: string; // "HH:MM", 00:00..23:30 (or 00:00..23:59)
  to: string; // "HH:MM" or "24:00"
}

export interface ParserSubqueueEntry {
  intervals: TimeInterval[];
  grid_48: string;
}

export interface ParserGpvSlice {
  schema_version?: string;
  dataset?: 'gpv';
  slice?: 'today' | 'tomorrow';
  date: string; // "YYYY-MM-DD"
  status: DatasetStatus;
  revision: number;
  generated_at?: string;
  source_url?: string;
  subqueues: Record<string, ParserSubqueueEntry>;
  changed_subqueues?: string[];
  revisions_summary?: unknown[];
}

export interface NormalizedSchedule {
  date: string;
  status: DatasetStatus;
  subqueues: Record<string, TimeInterval[]>;
}

export interface OutageBlock {
  subqueue: string;
  startsAtUtc: string;
  endsAtUtc: string;
  mergedAcrossMidnight: boolean;
  /** True when block ends at D+1 00:00 and D+1 schedule is still waiting/missing (rule 5-B). */
  provisionalEnd: boolean;
}

export interface ScheduleEvent {
  subqueue: string;
  kind: 'off' | 'on';
  eventAtUtc: string;
}

const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const CLOCK_RE = /^(([01]\d|2[0-3]):([0-5]\d)|24:00)$/;
const KYIV_TZ = 'Europe/Kyiv';

function clockToMinutes(clock: string): number {
  if (clock === '24:00') return 1440;
  const match = CLOCK_RE.exec(clock);
  if (!match) throw new Error(`INVALID_CLOCK:${clock}`);
  return Number(match[2]) * 60 + Number(match[3]);
}

function minutesToClock(minutes: number): string {
  if (minutes === 1440) return '24:00';
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
}

export function addCalendarDays(date: string, days: number): string {
  const match = DATE_RE.exec(date);
  if (!match) throw new Error(`INVALID_DATE:${date}`);
  const utc = Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]) + days);
  const d = new Date(utc);
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}-${String(
    d.getUTCDate(),
  ).padStart(2, '0')}`;
}

function getTimeZoneOffsetMinutes(utcMs: number, timeZone: string): number {
  const dtf = new Intl.DateTimeFormat('en-US', {
    timeZone,
    hour12: false,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });
  const parts = dtf.formatToParts(new Date(utcMs));
  const map: Record<string, number> = {};
  for (const part of parts) {
    if (part.type !== 'literal') {
      map[part.type] = Number(part.value);
    }
  }
  const hour = map.hour === 24 ? 0 : (map.hour ?? 0);
  const asUtc = Date.UTC(
    map.year ?? 0,
    (map.month ?? 1) - 1,
    map.day ?? 1,
    hour,
    map.minute ?? 0,
    map.second ?? 0,
  );
  return Math.round((asUtc - utcMs) / 60000);
}

function getLocalWallClockParts(utcMs: number, timeZone: string) {
  const dtf = new Intl.DateTimeFormat('en-US', {
    timeZone,
    hour12: false,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  });
  const parts = dtf.formatToParts(new Date(utcMs));
  const map: Record<string, number> = {};
  for (const part of parts) {
    if (part.type !== 'literal') {
      map[part.type] = Number(part.value);
    }
  }
  return {
    year: map.year ?? 0,
    month: map.month ?? 1,
    day: map.day ?? 1,
    hour: map.hour === 24 ? 0 : (map.hour ?? 0),
    minute: map.minute ?? 0,
  };
}

/**
 * Converts a Europe/Kyiv wall-clock date + "HH:MM" (or "24:00") into a UTC ISO string.
 * DST rules (Q-04 decision, 29.12.2026):
 * - Spring nonexistent hour (e.g. 2027-03-28 03:00 skipped from 03:00->04:00): shifts forward 1h.
 * - Autumn ambiguous hour (e.g. 2027-10-31 03:00 repeated 04:00->03:00): picks the FIRST occurrence.
 */
export function kyivWallClockToUtc(date: string, clock: string): string {
  const match = DATE_RE.exec(date);
  if (!match) throw new Error(`INVALID_DATE:${date}`);
  if (!CLOCK_RE.test(clock)) throw new Error(`INVALID_CLOCK:${clock}`);

  if (clock === '24:00') {
    return kyivWallClockToUtc(addCalendarDays(date, 1), '00:00');
  }

  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const [hour = 0, minute = 0] = clock.split(':').map(Number);

  const naiveUtcMs = Date.UTC(year, month - 1, day, hour, minute, 0);

  // Check both EET (+120) and EEST (+180) offsets to handle DST transitions deterministically.
  const offsetAtBefore = getTimeZoneOffsetMinutes(naiveUtcMs - 3 * 3600_000, KYIV_TZ);
  const offsetAtAfter = getTimeZoneOffsetMinutes(naiveUtcMs + 3 * 3600_000, KYIV_TZ);

  const candidates = [naiveUtcMs - offsetAtBefore * 60_000, naiveUtcMs - offsetAtAfter * 60_000];
  const uniqueCandidates = Array.from(new Set(candidates)).sort((a, b) => a - b);

  for (const candidate of uniqueCandidates) {
    const p = getLocalWallClockParts(candidate, KYIV_TZ);
    if (
      p.year === year &&
      p.month === month &&
      p.day === day &&
      p.hour === hour &&
      p.minute === minute
    ) {
      // Sorted ascending: returns FIRST occurrence for ambiguous autumn DST times.
      return new Date(candidate).toISOString();
    }
  }

  // Spring gap (nonexistent local time): use the pre-transition offset, shifting forward 1 hour.
  const preTransitionOffset = Math.min(offsetAtBefore, offsetAtAfter);
  return new Date(naiveUtcMs - preTransitionOffset * 60_000).toISOString();
}

export function normalizeIntervals(intervals: TimeInterval[]): TimeInterval[] {
  const parsed = intervals.map((it) => {
    const from = clockToMinutes(it.from);
    const to = clockToMinutes(it.to);
    if (from < 0 || to > 1440 || from >= to) {
      throw new Error(`INVALID_INTERVAL:${it.from}-${it.to}`);
    }
    return { from, to };
  });

  parsed.sort((a, b) => a.from - b.from || a.to - b.to);

  const merged: Array<{ from: number; to: number }> = [];
  for (const cur of parsed) {
    const prev = merged[merged.length - 1];
    if (!prev) {
      merged.push({ ...cur });
    } else if (cur.from < prev.to) {
      throw new Error(`OVERLAPPING_INTERVAL:${minutesToClock(cur.from)}-${minutesToClock(cur.to)}`);
    } else if (cur.from === prev.to) {
      // Adjacent intervals merge into one continuous outage block.
      prev.to = cur.to;
    } else {
      // Positive gap (even 30 min) is preserved as separate blocks.
      merged.push({ ...cur });
    }
  }

  return merged.map((m) => ({ from: minutesToClock(m.from), to: minutesToClock(m.to) }));
}

export function intervalsToGrid48(intervals: TimeInterval[]): string {
  const slots = new Array<string>(48).fill('1');
  for (const it of intervals) {
    const from = clockToMinutes(it.from);
    const to = clockToMinutes(it.to);
    if (from % 30 !== 0 || to % 30 !== 0) {
      throw new Error(`NON_HALF_HOUR_INTERVAL:${it.from}-${it.to}`);
    }
    const startIdx = from / 30;
    const endIdx = to / 30;
    for (let i = startIdx; i < endIdx; i++) {
      slots[i] = '0';
    }
  }
  return slots.join('');
}

export function normalizeParserSlice(slice: ParserGpvSlice): NormalizedSchedule {
  if (!DATE_RE.test(slice.date)) {
    throw new Error(`INVALID_DATE:${slice.date}`);
  }
  if (!['waiting', 'initial', 'updated', 'canceled', 'expired'].includes(slice.status)) {
    throw new Error(`INVALID_STATUS:${slice.status}`);
  }
  if (!Number.isInteger(slice.revision) || slice.revision < 0) {
    throw new Error(`INVALID_REVISION:${slice.revision}`);
  }

  const sortedCodes = Object.keys(slice.subqueues).sort();
  const normalizedSubqueues: Record<string, TimeInterval[]> = {};

  for (const code of sortedCodes) {
    const entry = slice.subqueues[code];
    if (!entry || !Array.isArray(entry.intervals) || typeof entry.grid_48 !== 'string') {
      throw new Error(`INVALID_SUBQUEUE_ENTRY:${code}`);
    }
    if (!/^[01]{48}$/.test(entry.grid_48)) {
      throw new Error(`INVALID_GRID_48:${code}`);
    }
    const merged = normalizeIntervals(entry.intervals);
    const expectedGrid = intervalsToGrid48(merged);
    if (expectedGrid !== entry.grid_48) {
      throw new Error(`GRID_48_MISMATCH:${code}`);
    }
    normalizedSubqueues[code] = merged;
  }

  return {
    date: slice.date,
    status: slice.status,
    subqueues: normalizedSubqueues,
  };
}

/**
 * Deterministic canonical JSON used to compute our own content_hash (ADR-0002).
 * Excludes revision, generated_at, schema_version, grid_48, changed_subqueues, and manifest hashes.
 */
export function canonicalizeSchedulePayload(normalized: NormalizedSchedule): string {
  const sortedSubqueues: Record<string, TimeInterval[]> = {};
  for (const code of Object.keys(normalized.subqueues).sort()) {
    sortedSubqueues[code] = (normalized.subqueues[code] ?? []).map((it) => ({
      from: it.from,
      to: it.to,
    }));
  }
  return JSON.stringify({
    date: normalized.date,
    status: normalized.status,
    subqueues: sortedSubqueues,
  });
}

function isReadyWithSchedule(schedule: NormalizedSchedule | null): schedule is NormalizedSchedule {
  return schedule !== null && (schedule.status === 'initial' || schedule.status === 'updated');
}

function isReadyKnownTomorrow(schedule: NormalizedSchedule | null): boolean {
  return (
    schedule !== null &&
    (schedule.status === 'initial' ||
      schedule.status === 'updated' ||
      schedule.status === 'canceled')
  );
}

/**
 * Builds continuous outage blocks and real off/on events across midnight (Option 5-B).
 *
 * All 4 midnight scenarios:
 * 1. D ends 24:00 + D+1 (ready) starts 00:00 -> merged block across midnight, NO events at 00:00.
 * 2. D ends 24:00 + D+1 (ready/canceled) has power at 00:00 -> real `on` event at D+1 00:00.
 * 3. D has power at 24:00 + D+1 (ready) starts 00:00 -> real `off` event at D+1 00:00.
 * 4. D ends 24:00 + D+1 is `waiting`/missing -> block has `provisionalEnd = true`, NO `on` event emitted!
 */
export function buildContinuousOutageBlocks(
  today: NormalizedSchedule | null,
  tomorrow: NormalizedSchedule | null,
): { blocks: OutageBlock[]; events: ScheduleEvent[] } {
  const blocks: OutageBlock[] = [];
  const events: ScheduleEvent[] = [];

  const todayReady = isReadyWithSchedule(today);
  const tomorrowReady = isReadyWithSchedule(tomorrow);
  const tomorrowKnown = isReadyKnownTomorrow(tomorrow);

  const subqueues = new Set<string>();
  if (todayReady) {
    for (const code of Object.keys(today.subqueues)) subqueues.add(code);
  }
  if (tomorrowReady) {
    for (const code of Object.keys(tomorrow.subqueues)) subqueues.add(code);
  }

  for (const code of Array.from(subqueues).sort()) {
    const todayIntervals = todayReady ? [...(today.subqueues[code] ?? [])] : [];
    const tomorrowIntervals = tomorrowReady ? [...(tomorrow.subqueues[code] ?? [])] : [];

    let consumedTomorrowFirst = false;

    for (const it of todayIntervals) {
      const endsAtMidnight = it.to === '24:00';
      const firstTomorrow = tomorrowIntervals[0];

      if (endsAtMidnight && firstTomorrow && firstTomorrow.from === '00:00' && tomorrow) {
        // Case 1: merge across midnight into a single continuous outage block.
        consumedTomorrowFirst = true;
        blocks.push({
          subqueue: code,
          startsAtUtc: kyivWallClockToUtc(today!.date, it.from),
          endsAtUtc: kyivWallClockToUtc(tomorrow.date, firstTomorrow.to),
          mergedAcrossMidnight: true,
          provisionalEnd: false,
        });
      } else {
        // Case 2 (tomorrowKnown) or Case 4 (!tomorrowKnown -> provisionalEnd=true, suppress `on`!)
        const provisionalEnd = endsAtMidnight && !tomorrowKnown;
        blocks.push({
          subqueue: code,
          startsAtUtc: kyivWallClockToUtc(today!.date, it.from),
          endsAtUtc: kyivWallClockToUtc(today!.date, it.to),
          mergedAcrossMidnight: false,
          provisionalEnd,
        });
      }
    }

    if (tomorrowReady && tomorrow) {
      const startIndex = consumedTomorrowFirst ? 1 : 0;
      for (let i = startIndex; i < tomorrowIntervals.length; i++) {
        const it = tomorrowIntervals[i]!;
        blocks.push({
          subqueue: code,
          startsAtUtc: kyivWallClockToUtc(tomorrow.date, it.from),
          endsAtUtc: kyivWallClockToUtc(tomorrow.date, it.to),
          mergedAcrossMidnight: false,
          provisionalEnd: false,
        });
      }
    }
  }

  for (const block of blocks) {
    events.push({ subqueue: block.subqueue, kind: 'off', eventAtUtc: block.startsAtUtc });
    if (!block.provisionalEnd) {
      events.push({ subqueue: block.subqueue, kind: 'on', eventAtUtc: block.endsAtUtc });
    }
  }

  events.sort((a, b) => a.eventAtUtc.localeCompare(b.eventAtUtc));
  return { blocks, events };
}
