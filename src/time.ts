export const SECOND = 1000;
export const MINUTE = 60 * SECOND;
export const HOUR = 60 * MINUTE;
export const DAY = 24 * HOUR;

export interface Period {
  start: number;
  end: number;
}

export type Schedule =
  { repeat: 'monthly' | 'weekly'; resetAt: number } | { repeat: 'none'; startsAt: number; expiresAt: number };

/** ISO 8601 with `Z`, whole seconds. */
export const iso = (time: number): string => `${new Date(time).toISOString().slice(0, 19)}Z`;

export const isoOrNull = (time: number | null): string | null => (time === null ? null : iso(time));

/** Accepts only `2027-01-01T00:00:00Z`. Anything else, impossible dates included, is null. */
export function parseUtc(text: string): number | null {
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/.test(text)) return null;
  const time = Date.parse(text);
  return Number.isNaN(time) || iso(time) !== text ? null : time;
}

/** Same day and time `months` later, or the last day of a shorter month. */
export function addMonths(time: number, months: number): number {
  const date = new Date(time);
  const year = date.getUTCFullYear();
  const month = date.getUTCMonth() + months;
  const lastDay = new Date(Date.UTC(year, month + 1, 0)).getUTCDate();
  return Date.UTC(year, month, Math.min(date.getUTCDate(), lastDay)) + (time % DAY);
}

/** The budget period that contains `now`. For a one-off credit it is always the whole credit. */
export function periodAt(schedule: Schedule, now: number): Period {
  if (schedule.repeat === 'none') return { start: schedule.startsAt, end: schedule.expiresAt };
  const { repeat, resetAt } = schedule;
  // Every reset is derived from the original one, so a reset on the 31st never drifts to the 28th.
  const reset = (n: number) => (repeat === 'weekly' ? resetAt + n * 7 * DAY : addMonths(resetAt, n));
  let n = Math.floor((now - resetAt) / (repeat === 'weekly' ? 7 * DAY : 31 * DAY));
  while (reset(n) > now) n--;
  while (reset(n + 1) <= now) n++;
  return { start: reset(n), end: reset(n + 1) };
}
