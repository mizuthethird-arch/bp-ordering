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

/** The Madrid business date of an instant: until the 02:00 close, the night belongs to the previous day. */
export function businessDate(at: Date): string {
  const parts = Object.fromEntries(formatter.formatToParts(at).map((part) => [part.type, part.value]));
  const date = `${String(parts.year)}-${String(parts.month)}-${String(parts.day)}`;
  return Number(parts.hour) < CLOSE_OF_DAY_HOUR ? shiftDate(date, -1) : date;
}
