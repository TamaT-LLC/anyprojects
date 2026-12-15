/**
 * Minimal, dependency-free 5-field cron engine for `cron` subscriptions.
 *
 * Grammar per field: `*`, `*\/n`, `a`, `a-b`, `a-b/n`, `a/n` (= `a-max/n`), comma lists.
 * Fields: `minute(0-59) hour(0-23) day-of-month(1-31) month(1-12) day-of-week(0-7, 7 = Sunday)`.
 * Day matching follows Vixie cron: when BOTH day-of-month and day-of-week are restricted
 * (neither field starts with `*`) a day matches if EITHER matches; otherwise both must match.
 */

export interface CronMinuteParts {
  readonly minute: number;
  readonly hour: number;
  readonly dayOfMonth: number;
  /** 1-12 */
  readonly month: number;
  /** 0-6, 0 = Sunday */
  readonly dayOfWeek: number;
}

export interface ZonedMinuteParts extends CronMinuteParts {
  readonly year: number;
}

export interface ParsedCron {
  readonly expression: string;
  readonly minutes: ReadonlySet<number>;
  readonly hours: ReadonlySet<number>;
  readonly daysOfMonth: ReadonlySet<number>;
  readonly months: ReadonlySet<number>;
  /** Normalized to 0-6 (7 folded into 0). */
  readonly daysOfWeek: ReadonlySet<number>;
  readonly dayOfMonthRestricted: boolean;
  readonly dayOfWeekRestricted: boolean;
}

export class CronParseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CronParseError";
  }
}

interface FieldSpec {
  readonly name: string;
  readonly min: number;
  readonly max: number;
}

const FIELD_SPECS: readonly [FieldSpec, FieldSpec, FieldSpec, FieldSpec, FieldSpec] = [
  { name: "minute", min: 0, max: 59 },
  { name: "hour", min: 0, max: 23 },
  { name: "day-of-month", min: 1, max: 31 },
  { name: "month", min: 1, max: 12 },
  { name: "day-of-week", min: 0, max: 7 },
];

const ATOM_PATTERN = /^(\*|(\d+)(?:-(\d+))?)(?:\/(\d+))?$/;
const MINUTE_MS = 60_000;
const MINUTES_PER_HOUR = 60;
const MINUTES_PER_DAY = 24 * MINUTES_PER_HOUR;
const MAX_SEARCH_DAYS = 366;
const SUNDAY_ALIAS = 7;
const MAX_FORMATTER_CACHE_SIZE = 512;
/**
 * Safe wall-clock hour ceiling for multi-hour day skipping.
 * Leaving a 3-hour buffer before midnight guarantees that even a +2h DST spring-forward
 * never overshoots 00:00 of the next day.
 */
const SAFE_DAY_SKIP_TARGET_HOUR = 21;
/**
 * Safe day-of-month ceiling for multi-day month skipping (every calendar month has >= 28 days,
 * leaving >= 2 full days of margin against any timezone/DST shift).
 */
const SAFE_MONTH_SKIP_TARGET_DAY = 26;

function parseAtom(atom: string, spec: FieldSpec, into: Set<number>): void {
  const match = ATOM_PATTERN.exec(atom);
  if (!match) {
    throw new CronParseError(`invalid ${spec.name} atom "${atom}"`);
  }
  const [, , startRaw, endRaw, stepRaw] = match;
  const step = stepRaw === undefined ? 1 : Number(stepRaw);
  if (!Number.isInteger(step) || step < 1) {
    throw new CronParseError(`invalid ${spec.name} step in "${atom}"`);
  }
  let start = spec.min;
  let end = spec.max;
  if (startRaw !== undefined) {
    start = Number(startRaw);
    end = endRaw !== undefined ? Number(endRaw) : stepRaw !== undefined ? spec.max : start;
  }
  if (start < spec.min || end > spec.max || start > end) {
    throw new CronParseError(
      `${spec.name} "${atom}" is out of range ${spec.min}-${spec.max} or reversed`,
    );
  }
  for (let value = start; value <= end; value += step) {
    into.add(value);
  }
}

function parseField(field: string, spec: FieldSpec): Set<number> {
  if (field.length === 0) {
    throw new CronParseError(`empty ${spec.name} field`);
  }
  const values = new Set<number>();
  for (const atom of field.split(",")) {
    parseAtom(atom, spec, values);
  }
  return values;
}

/** Parses a 5-field cron expression. Throws {@link CronParseError} when invalid. */
export function parseCronExpression(expression: string): ParsedCron {
  const trimmed = expression.trim();
  const fields = trimmed.length === 0 ? [] : trimmed.split(/\s+/);
  if (fields.length !== FIELD_SPECS.length) {
    throw new CronParseError(
      `cron expression must have 5 fields (minute hour day-of-month month day-of-week), got ${fields.length}`,
    );
  }
  const [minuteField = "", hourField = "", domField = "", monthField = "", dowField = ""] = fields;
  const [minuteSpec, hourSpec, domSpec, monthSpec, dowSpec] = FIELD_SPECS;
  const rawDaysOfWeek = parseField(dowField, dowSpec);
  const daysOfWeek = new Set<number>();
  for (const day of rawDaysOfWeek) {
    daysOfWeek.add(day === SUNDAY_ALIAS ? 0 : day);
  }
  return {
    expression: trimmed,
    minutes: parseField(minuteField, minuteSpec),
    hours: parseField(hourField, hourSpec),
    daysOfMonth: parseField(domField, domSpec),
    months: parseField(monthField, monthSpec),
    daysOfWeek,
    dayOfMonthRestricted: !domField.startsWith("*"),
    dayOfWeekRestricted: !dowField.startsWith("*"),
  };
}

function cronDayMatches(parsed: ParsedCron, parts: CronMinuteParts): boolean {
  const domMatch = parsed.daysOfMonth.has(parts.dayOfMonth);
  const dowMatch = parsed.daysOfWeek.has(parts.dayOfWeek);
  if (parsed.dayOfMonthRestricted && parsed.dayOfWeekRestricted) {
    return domMatch || dowMatch;
  }
  return domMatch && dowMatch;
}

export function cronMatches(parsed: ParsedCron, parts: CronMinuteParts): boolean {
  return (
    parsed.minutes.has(parts.minute) &&
    parsed.hours.has(parts.hour) &&
    parsed.months.has(parts.month) &&
    cronDayMatches(parsed, parts)
  );
}

const WEEKDAY_INDEX: Readonly<Record<string, number>> = {
  Sun: 0,
  Mon: 1,
  Tue: 2,
  Wed: 3,
  Thu: 4,
  Fri: 5,
  Sat: 6,
};

const formatterCache = new Map<string, Intl.DateTimeFormat>();

function getFormatter(timeZone: string): Intl.DateTimeFormat {
  const cached = formatterCache.get(timeZone);
  if (cached) {
    return cached;
  }
  const formatter = new Intl.DateTimeFormat("en-US", {
    timeZone,
    hourCycle: "h23",
    year: "numeric",
    month: "numeric",
    day: "numeric",
    hour: "numeric",
    minute: "numeric",
    weekday: "short",
  });
  if (formatterCache.size >= MAX_FORMATTER_CACHE_SIZE) {
    const oldestKey = formatterCache.keys().next().value;
    if (oldestKey !== undefined) {
      formatterCache.delete(oldestKey);
    }
  }
  formatterCache.set(timeZone, formatter);
  return formatter;
}

/** `true` when `timeZone` is a valid IANA zone (or empty/null = local). */
export function isValidTimeZone(timeZone: string | null | undefined): boolean {
  if (!timeZone) {
    return true;
  }
  try {
    getFormatter(timeZone);
    return true;
  } catch {
    return false;
  }
}

/**
 * Wall-clock minute parts of `epochMs` in `timeZone` (IANA). `null`/omitted/empty = local time.
 * Throws `RangeError` for an unknown time zone.
 */
export function getZonedMinuteParts(epochMs: number, timeZone?: string | null): ZonedMinuteParts {
  if (!timeZone) {
    const date = new Date(epochMs);
    return {
      year: date.getFullYear(),
      month: date.getMonth() + 1,
      dayOfMonth: date.getDate(),
      hour: date.getHours(),
      minute: date.getMinutes(),
      dayOfWeek: date.getDay(),
    };
  }
  let year = 0;
  let month = 0;
  let dayOfMonth = 0;
  let hour = 0;
  let minute = 0;
  let dayOfWeek = 0;
  for (const part of getFormatter(timeZone).formatToParts(epochMs)) {
    switch (part.type) {
      case "year":
        year = Number(part.value);
        break;
      case "month":
        month = Number(part.value);
        break;
      case "day":
        dayOfMonth = Number(part.value);
        break;
      case "hour":
        hour = Number(part.value);
        break;
      case "minute":
        minute = Number(part.value);
        break;
      case "weekday":
        dayOfWeek = WEEKDAY_INDEX[part.value] ?? 0;
        break;
    }
  }
  return {
    year,
    month,
    dayOfMonth,
    hour: hour === 24 ? 0 : hour,
    minute,
    dayOfWeek,
  };
}

function pad(value: number, width: number): string {
  return String(value).padStart(width, "0");
}

/** Canonical slot identifier: `YYYY-MM-DDTHH:MM` (wall clock of the parts). */
export function formatMinuteSlot(parts: ZonedMinuteParts): string {
  return `${pad(parts.year, 4)}-${pad(parts.month, 2)}-${pad(parts.dayOfMonth, 2)}T${pad(parts.hour, 2)}:${pad(parts.minute, 2)}`;
}

function minutesUntilNextAllowedMinute(parsed: ParsedCron, minute: number): number | null {
  for (let candidate = minute; candidate < MINUTES_PER_HOUR; candidate += 1) {
    if (parsed.minutes.has(candidate)) {
      return candidate - minute;
    }
  }
  return null;
}

/**
 * First minute strictly after `afterMs` (aligned to a minute boundary) matching `parsed`
 * in `timeZone`, or `null` when none exists within 366 days.
 *
 * Steps an hour at a time over non-matching hours/days and jumps straight to the next allowed
 * minute inside a matching hour, re-deriving wall-clock parts each step so DST is honored.
 */
export function nextCronOccurrence(
  parsed: ParsedCron,
  afterMs: number,
  timeZone?: string | null,
): number | null {
  let cursor = (Math.floor(afterMs / MINUTE_MS) + 1) * MINUTE_MS;
  const limit = cursor + MAX_SEARCH_DAYS * MINUTES_PER_DAY * MINUTE_MS;
  while (cursor <= limit) {
    const parts = getZonedMinuteParts(cursor, timeZone);
    const monthMatches = parsed.months.has(parts.month);
    if (!monthMatches) {
      if (parts.dayOfMonth < SAFE_MONTH_SKIP_TARGET_DAY) {
        const skipMinutes =
          (SAFE_MONTH_SKIP_TARGET_DAY - parts.dayOfMonth) * MINUTES_PER_DAY -
          parts.hour * MINUTES_PER_HOUR -
          parts.minute;
        cursor += skipMinutes * MINUTE_MS;
        continue;
      }
      if (parts.hour < SAFE_DAY_SKIP_TARGET_HOUR) {
        const skipMinutes =
          (SAFE_DAY_SKIP_TARGET_HOUR - parts.hour) * MINUTES_PER_HOUR - parts.minute;
        cursor += skipMinutes * MINUTE_MS;
        continue;
      }
      cursor += (MINUTES_PER_HOUR - parts.minute) * MINUTE_MS;
      continue;
    }
    if (!cronDayMatches(parsed, parts)) {
      if (parts.hour < SAFE_DAY_SKIP_TARGET_HOUR) {
        const skipMinutes =
          (SAFE_DAY_SKIP_TARGET_HOUR - parts.hour) * MINUTES_PER_HOUR - parts.minute;
        cursor += skipMinutes * MINUTE_MS;
        continue;
      }
      cursor += (MINUTES_PER_HOUR - parts.minute) * MINUTE_MS;
      continue;
    }
    const skip = parsed.hours.has(parts.hour)
      ? minutesUntilNextAllowedMinute(parsed, parts.minute)
      : null;
    if (skip === 0) {
      return cursor;
    }
    cursor += (skip ?? MINUTES_PER_HOUR - parts.minute) * MINUTE_MS;
  }
  return null;
}

/** `true` when the wall-clock minute containing `nowMs` matches `parsed`. */
export function isCronDue(parsed: ParsedCron, nowMs: number, timeZone?: string | null): boolean {
  return cronMatches(parsed, getZonedMinuteParts(nowMs, timeZone));
}
