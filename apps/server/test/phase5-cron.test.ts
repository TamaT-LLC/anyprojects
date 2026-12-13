import { isValidCronExpression } from "@anyprojects/contracts";
import { describe, expect, it } from "vitest";
import {
  CronParseError,
  cronMatches,
  formatMinuteSlot,
  getZonedMinuteParts,
  isCronDue,
  isValidTimeZone,
  nextCronOccurrence,
  parseCronExpression,
} from "../src/subscriptions/cron.js";

function sorted(values: ReadonlySet<number>): number[] {
  return [...values].sort((a, b) => a - b);
}

describe("parseCronExpression", () => {
  it("parses wildcards, steps, ranges and lists", () => {
    const parsed = parseCronExpression("*/15 9-17/2 1,15 * 1-5");
    expect(sorted(parsed.minutes)).toEqual([0, 15, 30, 45]);
    expect(sorted(parsed.hours)).toEqual([9, 11, 13, 15, 17]);
    expect(sorted(parsed.daysOfMonth)).toEqual([1, 15]);
    expect(parsed.months.size).toBe(12);
    expect(sorted(parsed.daysOfWeek)).toEqual([1, 2, 3, 4, 5]);
    expect(parsed.dayOfMonthRestricted).toBe(true);
    expect(parsed.dayOfWeekRestricted).toBe(true);
  });

  it("treats `a/n` as `a-max/n` and folds day-of-week 7 into Sunday", () => {
    const parsed = parseCronExpression("5/20 0 * * 7");
    expect(sorted(parsed.minutes)).toEqual([5, 25, 45]);
    expect(sorted(parsed.daysOfWeek)).toEqual([0]);
    expect(sorted(parseCronExpression("0 0 * * 5-7").daysOfWeek)).toEqual([0, 5, 6]);
  });

  it.each([
    "",
    "* * * *",
    "* * * * * *",
    "60 * * * *",
    "* 24 * * *",
    "* * 0 * *",
    "* * 32 * *",
    "* * * 13 *",
    "* * * 0 *",
    "* * * * 8",
    "5-1 * * * *",
    "*/0 * * * *",
    "a * * * *",
    "1,,2 * * * *",
    "@daily",
    "MON * * * *",
  ])("rejects %j", (expression) => {
    expect(() => parseCronExpression(expression)).toThrow(CronParseError);
    expect(isValidCronExpression(expression)).toBe(false);
  });

  it("accepts every expression the contracts validator accepts in these samples", () => {
    for (const expression of ["0 9 * * 1-5", "*/5 * * * *", "0 0 1 1 *", "15,45 */2 * * 0,7"]) {
      expect(isValidCronExpression(expression)).toBe(true);
      expect(() => parseCronExpression(expression)).not.toThrow();
    }
  });
});

describe("cronMatches", () => {
  const base = { minute: 0, hour: 0, month: 3 };

  it("uses Vixie OR semantics when both day fields are restricted", () => {
    const parsed = parseCronExpression("0 0 13 * 5");
    expect(cronMatches(parsed, { ...base, dayOfMonth: 13, dayOfWeek: 1 })).toBe(true);
    expect(cronMatches(parsed, { ...base, dayOfMonth: 14, dayOfWeek: 5 })).toBe(true);
    expect(cronMatches(parsed, { ...base, dayOfMonth: 14, dayOfWeek: 1 })).toBe(false);
  });

  it("uses AND semantics when either day field starts with `*`", () => {
    const parsed = parseCronExpression("0 0 */2 * 1");
    expect(cronMatches(parsed, { ...base, dayOfMonth: 3, dayOfWeek: 1 })).toBe(true);
    expect(cronMatches(parsed, { ...base, dayOfMonth: 4, dayOfWeek: 1 })).toBe(false);
    expect(cronMatches(parsed, { ...base, dayOfMonth: 3, dayOfWeek: 2 })).toBe(false);
    const domOnly = parseCronExpression("0 0 13 * *");
    expect(cronMatches(domOnly, { ...base, dayOfMonth: 13, dayOfWeek: 4 })).toBe(true);
    expect(cronMatches(domOnly, { ...base, dayOfMonth: 12, dayOfWeek: 4 })).toBe(false);
  });

  it("checks minute, hour and month", () => {
    const parsed = parseCronExpression("30 9 * 6 *");
    const parts = { minute: 30, hour: 9, dayOfMonth: 1, month: 6, dayOfWeek: 1 };
    expect(cronMatches(parsed, parts)).toBe(true);
    expect(cronMatches(parsed, { ...parts, minute: 31 })).toBe(false);
    expect(cronMatches(parsed, { ...parts, hour: 10 })).toBe(false);
    expect(cronMatches(parsed, { ...parts, month: 7 })).toBe(false);
  });
});

describe("time zones", () => {
  const instant = Date.UTC(2026, 0, 1, 0, 30, 45);

  it("derives wall-clock parts in an IANA zone", () => {
    expect(getZonedMinuteParts(instant, "Asia/Tokyo")).toEqual({
      year: 2026,
      month: 1,
      dayOfMonth: 1,
      hour: 9,
      minute: 30,
      dayOfWeek: 4,
    });
    expect(getZonedMinuteParts(instant, "America/New_York")).toEqual({
      year: 2025,
      month: 12,
      dayOfMonth: 31,
      hour: 19,
      minute: 30,
      dayOfWeek: 3,
    });
    expect(getZonedMinuteParts(instant, "Asia/Kolkata").hour).toBe(6);
    expect(getZonedMinuteParts(instant, "Asia/Kolkata").minute).toBe(0);
    expect(getZonedMinuteParts(Date.UTC(2026, 0, 1, 0, 0), "UTC").hour).toBe(0);
  });

  it("uses local time for null / omitted zones", () => {
    const date = new Date(instant);
    const expected = {
      year: date.getFullYear(),
      month: date.getMonth() + 1,
      dayOfMonth: date.getDate(),
      hour: date.getHours(),
      minute: date.getMinutes(),
      dayOfWeek: date.getDay(),
    };
    expect(getZonedMinuteParts(instant, null)).toEqual(expected);
    expect(getZonedMinuteParts(instant)).toEqual(expected);
  });

  it("formats minute slots and rejects unknown zones", () => {
    expect(formatMinuteSlot(getZonedMinuteParts(instant, "Asia/Tokyo"))).toBe("2026-01-01T09:30");
    expect(formatMinuteSlot(getZonedMinuteParts(instant, "America/New_York"))).toBe(
      "2025-12-31T19:30",
    );
    expect(() => getZonedMinuteParts(instant, "Mars/Olympus_Mons")).toThrow(RangeError);
    expect(isValidTimeZone("Mars/Olympus_Mons")).toBe(false);
    expect(isValidTimeZone("Europe/Berlin")).toBe(true);
    expect(isValidTimeZone(null)).toBe(true);
  });
});

describe("nextCronOccurrence / isCronDue", () => {
  it("finds the next matching minute in the configured zone", () => {
    const after = Date.UTC(2026, 0, 1, 0, 30); // 09:30 JST
    const parsed = parseCronExpression("0 9 * * *");
    expect(nextCronOccurrence(parsed, after, "Asia/Tokyo")).toBe(Date.UTC(2026, 0, 2, 0, 0));
    expect(nextCronOccurrence(parsed, after, "UTC")).toBe(Date.UTC(2026, 0, 1, 9, 0));
  });

  it("is strictly after `afterMs` and aligned to minute boundaries", () => {
    const parsed = parseCronExpression("* * * * *");
    const onBoundary = Date.UTC(2026, 4, 5, 10, 0);
    expect(nextCronOccurrence(parsed, onBoundary, "UTC")).toBe(onBoundary + 60_000);
    expect(nextCronOccurrence(parsed, onBoundary + 1_500, "UTC")).toBe(onBoundary + 60_000);
  });

  it("skips wall-clock times that do not exist across a DST jump", () => {
    // 2026-03-08 02:30 does not exist in New York (02:00 EST -> 03:00 EDT).
    const parsed = parseCronExpression("30 2 * * *");
    const after = Date.UTC(2026, 2, 7, 12, 0);
    expect(nextCronOccurrence(parsed, after, "America/New_York")).toBe(Date.UTC(2026, 2, 9, 6, 30));
  });

  it("returns null when nothing matches within a year", () => {
    expect(nextCronOccurrence(parseCronExpression("0 0 30 2 *"), Date.UTC(2026, 0, 1), "UTC")).toBe(
      null,
    );
  });

  it("handles weekday-restricted schedules", () => {
    const parsed = parseCronExpression("0 9 * * 1-5");
    // 2026-12-12 is a Saturday.
    expect(nextCronOccurrence(parsed, Date.UTC(2026, 11, 12, 12), "UTC")).toBe(
      Date.UTC(2026, 11, 14, 9, 0),
    );
  });

  it("reports whether the current minute is due", () => {
    const parsed = parseCronExpression("*/5 * * * *");
    expect(isCronDue(parsed, Date.UTC(2026, 0, 1, 0, 10, 59), "UTC")).toBe(true);
    expect(isCronDue(parsed, Date.UTC(2026, 0, 1, 0, 11), "UTC")).toBe(false);
  });
});
