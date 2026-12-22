const formatter = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'Europe/Madrid',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  hourCycle: 'h23',
});

const CLOSE_OF_DAY_HOUR = 2;

/** The date `days` after (or before) a YYYY-MM-DD date. */
export function shiftDate(date: string, days: number): string {
  const at = new Date(`${date}T00:00:00Z`);
  at.setUTCDate(at.getUTCDate() + days);
  return at.toISOString().slice(0, 10);
}

/** The Madrid calendar date of an instant. */
export function calendarDate(at: Date): string {
  return formatter.format(at).slice(0, 10);
}

/** The Madrid business date of an instant: until the 02:00 close, the night belongs to the previous day. */
export function businessDate(at: Date): string {
  const parts = Object.fromEntries(formatter.formatToParts(at).map((part) => [part.type, part.value]));
  const date = `${String(parts.year)}-${String(parts.month)}-${String(parts.day)}`;
  return Number(parts.hour) < CLOSE_OF_DAY_HOUR ? shiftDate(date, -1) : date;
}

/** ISO weekday of a YYYY-MM-DD date: 1 is Monday, 7 is Sunday. */
export function weekdayOf(date: string): number {
  return new Date(`${date}T00:00:00Z`).getUTCDay() || 7;
}

const wallClock = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'Europe/Madrid',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  hourCycle: 'h23',
});

/** The Madrid wall-clock time of an instant as HH:MM. */
export function clockTime(at: Date): string {
  return wallClock.format(at).slice(-5);
}

/** How far Madrid is ahead of UTC at an instant on a whole minute. */
function offsetMs(at: number): number {
  const parts = Object.fromEntries(wallClock.formatToParts(at).map((part) => [part.type, part.value]));
  const local = `${String(parts.year)}-${String(parts.month)}-${String(parts.day)}`;
  return Date.parse(`${local}T${String(parts.hour)}:${String(parts.minute)}:00Z`) - at;
}

/** The instant at which the Madrid wall-clock time `date HH:MM` happens. */
export function madridInstant(date: string, hhmm: string): Date {
  const wall = Date.parse(`${date}T${hhmm}:00Z`);
  return new Date(wall - offsetMs(wall - offsetMs(wall)));
}
