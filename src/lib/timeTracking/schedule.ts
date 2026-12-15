/*
 * Workday arithmetic for time tracking (docs/design/time-tracking.md §3).
 *
 * A workday D is closed at its cutoff, D at `runAt` in the operator's time
 * zone. Its commits are the ones after the previous workday's cutoff and up to
 * its own, so a commit made after the cutoff, or on a day off, counts toward
 * the next workday. Nothing here reads a file or the clock.
 */

export interface WorkSchedule {
  /** 0 is Sunday … 6 is Saturday, as `Date#getUTCDay` numbers them. */
  workdays: readonly number[];
  /** "HH:MM", 24-hour. */
  runAt: string;
  /** IANA zone; null reads the process's own zone. */
  timeZone: string | null;
}

/** How far back a window may reach when the previous workday is long ago. */
export const MAX_WINDOW_DAYS = 7;

export function validRunAt(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const match = /^(\d{2}):(\d{2})$/.exec(value);
  return !!match && Number(match[1]) <= 23 && Number(match[2]) <= 59;
}

export function validWorkdays(value: unknown): value is number[] {
  return Array.isArray(value) && value.length > 0 && value.length <= 7
    && value.every(day => Number.isInteger(day) && day >= 0 && day <= 6)
    && new Set(value).size === value.length;
}

/** "YYYY-MM-DD" ± days, on the calendar alone. */
export function addDays(date: string, days: number): string {
  const at = new Date(`${date}T00:00:00Z`);
  at.setUTCDate(at.getUTCDate() + days);
  return at.toISOString().slice(0, 10);
}

export function weekday(date: string): number {
  return new Date(`${date}T00:00:00Z`).getUTCDay();
}

function zoneParts(at: Date, timeZone: string | null): Record<string, number> {
  const format = new Intl.DateTimeFormat("en-CA", {
    timeZone: timeZone ?? undefined, hourCycle: "h23",
    year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit",
  });
  const parts: Record<string, number> = {};
  for (const part of format.formatToParts(at)) if (part.type !== "literal") parts[part.type] = Number(part.value);
  return parts;
}

/** The calendar date of an instant in the zone. */
export function localDate(at: Date, timeZone: string | null): string {
  const p = zoneParts(at, timeZone);
  return `${String(p.year).padStart(4, "0")}-${String(p.month).padStart(2, "0")}-${String(p.day).padStart(2, "0")}`;
}

/** The instant a wall-clock time on a date names in the zone. Two passes settle a DST offset. */
export function zonedInstant(date: string, time: string, timeZone: string | null): Date {
  const [hour, minute] = time.split(":").map(Number);
  const wall = Date.UTC(Number(date.slice(0, 4)), Number(date.slice(5, 7)) - 1, Number(date.slice(8, 10)), hour, minute);
  let guess = wall;
  for (let pass = 0; pass < 2; pass += 1) {
    const p = zoneParts(new Date(guess), timeZone);
    const shown = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
    guess += wall - shown;
  }
  return new Date(guess);
}

export function isWorkday(date: string, schedule: WorkSchedule): boolean {
  return schedule.workdays.includes(weekday(date));
}

export function cutoff(date: string, schedule: WorkSchedule): Date {
  return zonedInstant(date, schedule.runAt, schedule.timeZone);
}

/** The workday before `date`, at most MAX_WINDOW_DAYS back; null when none is that close. */
export function previousWorkday(date: string, schedule: WorkSchedule): string | null {
  for (let back = 1; back <= MAX_WINDOW_DAYS; back += 1) {
    const day = addDays(date, -back);
    if (isWorkday(day, schedule)) return day;
  }
  return null;
}

/** The commit window a workday closes: (start, end]. */
export function workdayWindow(date: string, schedule: WorkSchedule): { start: Date; end: Date } {
  const previous = previousWorkday(date, schedule);
  const start = previous ? cutoff(previous, schedule) : cutoff(addDays(date, -MAX_WINDOW_DAYS), schedule);
  return { start, end: cutoff(date, schedule) };
}

/**
 * Workdays after `closedThrough` whose cutoff has passed, oldest first.
 * `includeToday` closes today before its cutoff (the operator's "log now").
 */
export function dueWorkdays(now: Date, closedThrough: string, schedule: WorkSchedule, options: { includeToday?: boolean; maxDays?: number } = {}): string[] {
  const today = localDate(now, schedule.timeZone);
  const maxDays = options.maxDays ?? 31;
  const due: string[] = [];
  let day = addDays(closedThrough, 1);
  if (day < addDays(today, -maxDays)) day = addDays(today, -maxDays);
  for (; day <= today; day = addDays(day, 1)) {
    if (!isWorkday(day, schedule)) continue;
    if (day === today && !options.includeToday && cutoff(day, schedule).getTime() > now.getTime()) continue;
    due.push(day);
  }
  return due;
}
