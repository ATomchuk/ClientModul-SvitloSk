// Deno- and Node-compatible schedule normalization, SHA-256 content_hash,
// monotonic Europe/Kyiv DST conversion, and Option 5-B smooth midnight block stitching
// matching Parser-SvitloSk-2 (data_contract 1.4).
//
// IMPORTANT: Keep `src/schedule/normalize.ts` and `supabase/functions/_shared/schedule.ts`
// byte-for-byte identical (enforced by tests/unit/schedule.test.ts).

export type DatasetStatus = 'waiting' | 'initial' | 'updated' | 'canceled' | 'expired';

export interface TimeInterval {
  from: string;
  to: string;
}

export interface ParserSubqueueEntry {
  intervals: TimeInterval[];
  grid_48: string;
}

export interface ParserGpvSlice {
  schema_version?: string;
  dataset?: 'gpv';
  slice?: 'today' | 'tomorrow';
  date: string;
  status: DatasetStatus;
  revision: number;
  generated_at?: string;
  source_url?: string;
  subqueues?: Record<string, ParserSubqueueEntry>;
  changed_subqueues?: string[];
  revisions_summary?: unknown[];
}

export interface NormalizedSchedule {
  date: string;
  status: DatasetStatus;
  subqueues: Record<string, TimeInterval[]>;
}

export interface OutageBlockRow {
  subqueue: string;
  starts_at: string;
  ends_at: string;
  merged_across_midnight: boolean;
  provisional_end: boolean;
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
const VALID_STATUSES = new Set<string>(['waiting', 'initial', 'updated', 'canceled', 'expired']);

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

export function isValidCalendarDate(date: string): boolean {
  const match = DATE_RE.exec(date);
  if (!match) return false;
  const y = Number(match[1]);
  const m = Number(match[2]);
  const d = Number(match[3]);
  const check = new Date(Date.UTC(y, m - 1, d));
  return check.getUTCFullYear() === y && check.getUTCMonth() === m - 1 && check.getUTCDate() === d;
}

export function getKyivDateString(now = new Date()): string {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: KYIV_TZ,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(now);
  const map: Record<string, string> = {};
  for (const p of parts) {
    if (p.type !== 'literal') map[p.type] = p.value;
  }
  return `${map.year}-${map.month}-${map.day}`;
}

export function getKyivTimeString(now = new Date()): string {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: KYIV_TZ,
    hour12: false,
    hour: '2-digit',
    minute: '2-digit',
  }).formatToParts(now);
  const map: Record<string, string> = {};
  for (const p of parts) {
    if (p.type !== 'literal') map[p.type] = p.value;
  }
  const hour = map.hour === '24' ? '00' : (map.hour ?? '00');
  return `${hour}:${map.minute ?? '00'}`;
}

function getTimeZoneOffsetMinutes(utcMs: number): number {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: KYIV_TZ,
    hour12: false,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  }).formatToParts(new Date(utcMs));
  const map: Record<string, number> = {};
  for (const part of parts) {
    if (part.type !== 'literal') map[part.type] = Number(part.value);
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

function getLocalWallClockParts(utcMs: number) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: KYIV_TZ,
    hour12: false,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  }).formatToParts(new Date(utcMs));
  const map: Record<string, number> = {};
  for (const part of parts) {
    if (part.type !== 'literal') map[part.type] = Number(part.value);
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
 * DST rules (Q-04):
 * - Spring nonexistent hour (e.g. 2027-03-28 03:00..03:59 skipped 03:00->04:00):
 *   clamps monotonically to the exact DST transition instant (01:00:00Z = 04:00 EEST)
 *   so intervals never invert (`starts_at <= ends_at` always holds).
 * - Autumn ambiguous hour (e.g. 2027-10-31 03:00..03:59 repeated 04:00->03:00):
 *   picks the FIRST occurrence (ascending candidate sort).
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
  const offsetAtBefore = getTimeZoneOffsetMinutes(naiveUtcMs - 3 * 3600_000);
  const offsetAtAfter = getTimeZoneOffsetMinutes(naiveUtcMs + 3 * 3600_000);

  const uniqueCandidates = Array.from(
    new Set([naiveUtcMs - offsetAtBefore * 60_000, naiveUtcMs - offsetAtAfter * 60_000]),
  ).sort((a, b) => a - b);

  for (const candidate of uniqueCandidates) {
    const p = getLocalWallClockParts(candidate);
    if (
      p.year === year &&
      p.month === month &&
      p.day === day &&
      p.hour === hour &&
      p.minute === minute
    ) {
      return new Date(candidate).toISOString();
    }
  }

  // Spring-forward nonexistent hour: binary search for the exact transition instant
  // where the offset changes from offsetAtBefore to offsetAtAfter (monotonic clamp).
  if (offsetAtAfter > offsetAtBefore) {
    let lo = naiveUtcMs - offsetAtAfter * 60_000;
    let hi = naiveUtcMs - offsetAtBefore * 60_000;
    while (lo < hi) {
      const mid = Math.floor((lo + hi) / 2);
      if (getTimeZoneOffsetMinutes(mid) === offsetAtAfter) {
        hi = mid;
      } else {
        lo = mid + 1;
      }
    }
    return new Date(lo).toISOString();
  }

  const preTransitionOffset = Math.min(offsetAtBefore, offsetAtAfter);
  return new Date(naiveUtcMs - preTransitionOffset * 60_000).toISOString();
}

export function normalizeIntervals(intervals: TimeInterval[]): TimeInterval[] {
  const parsed = intervals.map((it) => {
    if (!it || typeof it.from !== 'string' || typeof it.to !== 'string') {
      throw new Error('INVALID_INTERVAL');
    }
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
      prev.to = cur.to;
    } else {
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
    for (let i = from / 30; i < to / 30; i++) {
      slots[i] = '0';
    }
  }
  return slots.join('');
}

export function normalizeParserSlice(
  raw: unknown,
  allowedSubqueues?: Set<string>,
): NormalizedSchedule {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('INVALID_CONTENT');
  }
  const slice = raw as ParserGpvSlice;
  if (typeof slice.date !== 'string' || !isValidCalendarDate(slice.date)) {
    throw new Error('INVALID_DATE');
  }
  if (typeof slice.status !== 'string' || !VALID_STATUSES.has(slice.status)) {
    throw new Error('INVALID_STATUS');
  }
  if (
    typeof slice.revision !== 'number' ||
    !Number.isInteger(slice.revision) ||
    slice.revision < 0
  ) {
    throw new Error('INVALID_REVISION');
  }

  const normalizedSubqueues: Record<string, TimeInterval[]> = {};
  if (slice.status === 'waiting' || slice.revision === 0) {
    return { date: slice.date, status: slice.status, subqueues: {} };
  }

  if (slice.status === 'initial' || slice.status === 'updated') {
    if (!slice.subqueues || typeof slice.subqueues !== 'object' || Array.isArray(slice.subqueues)) {
      throw new Error('MISSING_SUBQUEUES');
    }
    for (const code of Object.keys(slice.subqueues).sort()) {
      if (allowedSubqueues && !allowedSubqueues.has(code)) {
        throw new Error(`UNKNOWN_SUBQUEUE:${code}`);
      }
      const entry = slice.subqueues[code];
      if (!entry || !Array.isArray(entry.intervals) || typeof entry.grid_48 !== 'string') {
        throw new Error(`INVALID_SUBQUEUE_ENTRY:${code}`);
      }
      if (!/^[01]{48}$/.test(entry.grid_48)) {
        throw new Error(`INVALID_GRID_48:${code}`);
      }
      const merged = normalizeIntervals(entry.intervals);
      if (intervalsToGrid48(merged) !== entry.grid_48) {
        throw new Error(`GRID_48_MISMATCH:${code}`);
      }
      normalizedSubqueues[code] = merged;
    }
  }

  return { date: slice.date, status: slice.status, subqueues: normalizedSubqueues };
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

export async function computeContentHash(normalized: NormalizedSchedule): Promise<string> {
  const canonical = canonicalizeSchedulePayload(normalized);
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(canonical));
  const hex = Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
  return `sha256:${hex}`;
}

function isReadyWithSchedule(s: NormalizedSchedule | null): s is NormalizedSchedule {
  return s !== null && (s.status === 'initial' || s.status === 'updated');
}

function isReadyKnownTomorrow(s: NormalizedSchedule | null): boolean {
  return (
    s !== null && (s.status === 'initial' || s.status === 'updated' || s.status === 'canceled')
  );
}

/**
 * Builds continuous outage blocks across [yesterday?] + today + tomorrow (Option 5-B).
 * - Preserves cross-midnight stitching from yesterday 22:00-24:00 into today 00:00-xx:xx
 *   (and further into tomorrow 00:00-yy:yy if today is 00:00-24:00).
 * - Drops zero-duration blocks created when an interval lies entirely inside the spring DST gap.
 * - Merges adjacent UTC blocks per subqueue (e.g. 02:00-03:00 + 04:00-05:00 on spring DST day).
 */
export function buildOutageBlockRows(
  today: NormalizedSchedule | null,
  tomorrow: NormalizedSchedule | null,
  yesterday: NormalizedSchedule | null = null,
): OutageBlockRow[] {
  const blocks: OutageBlockRow[] = [];
  const yesterdayReady = isReadyWithSchedule(yesterday);
  const todayReady = isReadyWithSchedule(today);
  const tomorrowReady = isReadyWithSchedule(tomorrow);
  const tomorrowKnown = isReadyKnownTomorrow(tomorrow);

  const subqueues = new Set<string>();
  if (yesterdayReady) for (const c of Object.keys(yesterday.subqueues)) subqueues.add(c);
  if (todayReady) for (const c of Object.keys(today.subqueues)) subqueues.add(c);
  if (tomorrowReady) for (const c of Object.keys(tomorrow.subqueues)) subqueues.add(c);

  const pushValid = (row: OutageBlockRow) => {
    if (Date.parse(row.starts_at) < Date.parse(row.ends_at)) {
      blocks.push(row);
    }
  };

  for (const code of Array.from(subqueues).sort()) {
    const rawBlocks: OutageBlockRow[] = [];
    const yesterdayIntervals = yesterdayReady ? [...(yesterday.subqueues[code] ?? [])] : [];
    const todayIntervals = todayReady ? [...(today.subqueues[code] ?? [])] : [];
    const tomorrowIntervals = tomorrowReady ? [...(tomorrow.subqueues[code] ?? [])] : [];

    let consumedTodayFirst = false;
    let consumedTomorrowFirst = false;

    // Only emit yesterday's trailing midnight block when stitching into today.
    const lastYesterday =
      yesterdayIntervals.length > 0 ? yesterdayIntervals[yesterdayIntervals.length - 1] : null;
    const firstToday = todayIntervals.length > 0 ? todayIntervals[0] : null;
    const firstTomorrow = tomorrowIntervals.length > 0 ? tomorrowIntervals[0] : null;

    if (
      yesterdayReady &&
      yesterday &&
      lastYesterday &&
      lastYesterday.to === '24:00' &&
      todayReady &&
      today &&
      firstToday &&
      firstToday.from === '00:00'
    ) {
      consumedTodayFirst = true;
      if (
        firstToday.to === '24:00' &&
        tomorrowReady &&
        tomorrow &&
        firstTomorrow?.from === '00:00'
      ) {
        consumedTomorrowFirst = true;
        rawBlocks.push({
          subqueue: code,
          starts_at: kyivWallClockToUtc(yesterday.date, lastYesterday.from),
          ends_at: kyivWallClockToUtc(tomorrow.date, firstTomorrow.to),
          merged_across_midnight: true,
          provisional_end: false,
        });
      } else {
        rawBlocks.push({
          subqueue: code,
          starts_at: kyivWallClockToUtc(yesterday.date, lastYesterday.from),
          ends_at: kyivWallClockToUtc(today.date, firstToday.to),
          merged_across_midnight: true,
          provisional_end: firstToday.to === '24:00' && !tomorrowKnown,
        });
      }
    }

    if (todayReady && today) {
      for (let i = consumedTodayFirst ? 1 : 0; i < todayIntervals.length; i++) {
        const it = todayIntervals[i]!;
        const endsAtMidnight = it.to === '24:00';
        const tomFirst = tomorrowIntervals[0];

        if (
          endsAtMidnight &&
          !consumedTomorrowFirst &&
          tomorrowReady &&
          tomorrow &&
          tomFirst &&
          tomFirst.from === '00:00'
        ) {
          consumedTomorrowFirst = true;
          rawBlocks.push({
            subqueue: code,
            starts_at: kyivWallClockToUtc(today.date, it.from),
            ends_at: kyivWallClockToUtc(tomorrow.date, tomFirst.to),
            merged_across_midnight: true,
            provisional_end: false,
          });
        } else {
          rawBlocks.push({
            subqueue: code,
            starts_at: kyivWallClockToUtc(today.date, it.from),
            ends_at: kyivWallClockToUtc(today.date, it.to),
            merged_across_midnight: false,
            provisional_end: endsAtMidnight && !tomorrowKnown,
          });
        }
      }
    }

    if (tomorrowReady && tomorrow) {
      for (let i = consumedTomorrowFirst ? 1 : 0; i < tomorrowIntervals.length; i++) {
        const it = tomorrowIntervals[i]!;
        rawBlocks.push({
          subqueue: code,
          starts_at: kyivWallClockToUtc(tomorrow.date, it.from),
          ends_at: kyivWallClockToUtc(tomorrow.date, it.to),
          merged_across_midnight: false,
          provisional_end: false,
        });
      }
    }

    // Filter out zero-duration intervals (e.g. entirely inside nonexistent spring DST hour)
    // and merge adjacent blocks in UTC timeline.
    const validSorted = rawBlocks
      .filter((r) => Date.parse(r.starts_at) < Date.parse(r.ends_at))
      .sort((a, b) => Date.parse(a.starts_at) - Date.parse(b.starts_at));

    const merged: OutageBlockRow[] = [];
    for (const cur of validSorted) {
      const prev = merged[merged.length - 1];
      if (!prev) {
        merged.push({ ...cur });
      } else if (Date.parse(cur.starts_at) <= Date.parse(prev.ends_at)) {
        if (Date.parse(cur.ends_at) > Date.parse(prev.ends_at)) {
          prev.ends_at = cur.ends_at;
          prev.provisional_end = cur.provisional_end;
        } else if (Date.parse(cur.ends_at) === Date.parse(prev.ends_at)) {
          prev.provisional_end = prev.provisional_end && cur.provisional_end;
        }
        prev.merged_across_midnight = prev.merged_across_midnight || cur.merged_across_midnight;
      } else {
        merged.push({ ...cur });
      }
    }

    for (const row of merged) {
      pushValid(row);
    }
  }

  return blocks;
}

export function buildContinuousOutageBlocks(
  today: NormalizedSchedule | null,
  tomorrow: NormalizedSchedule | null,
  yesterday: NormalizedSchedule | null = null,
): { blocks: OutageBlock[]; events: ScheduleEvent[] } {
  const rows = buildOutageBlockRows(today, tomorrow, yesterday);
  const blocks: OutageBlock[] = rows.map((r) => ({
    subqueue: r.subqueue,
    startsAtUtc: r.starts_at,
    endsAtUtc: r.ends_at,
    mergedAcrossMidnight: r.merged_across_midnight,
    provisionalEnd: r.provisional_end,
  }));

  const events: ScheduleEvent[] = [];
  for (const block of blocks) {
    events.push({ subqueue: block.subqueue, kind: 'off', eventAtUtc: block.startsAtUtc });
    if (!block.provisionalEnd) {
      events.push({ subqueue: block.subqueue, kind: 'on', eventAtUtc: block.endsAtUtc });
    }
  }
  events.sort((a, b) => a.eventAtUtc.localeCompare(b.eventAtUtc));

  return { blocks, events };
}

export function isQuietAtKyiv(
  now: Date,
  quietFrom: string | null | undefined,
  quietTo: string | null | undefined,
): boolean {
  if (!quietFrom || !quietTo || quietFrom === quietTo) return false;
  const cur = getKyivTimeString(now);
  if (quietFrom < quietTo) {
    return cur >= quietFrom && cur < quietTo;
  }
  return cur >= quietFrom || cur < quietTo;
}
