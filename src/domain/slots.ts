import { calendarDate, madridInstant, shiftDate, weekdayOf } from './business-clock.js';

export interface Shift {
  opens_at: string;
  closes_at: string;
}

/** The ordering rules of the venue, as bp-venue serves them. */
export interface VenueRules {
  read_at: string;
  accepting_orders: boolean;
  paused: boolean;
  paused_until: string | null;
  min_prep_minutes: number;
  last_order_before_close_min: number;
  slot_minutes: number;
  max_orders_per_slot: number;
  week: Array<{ weekday: number; shifts: Shift[] }>;
  closures: Array<{ date: string; shifts: Shift[] }>;
}

const MINUTE_MS = 60_000;

/** A special closure replaces the weekly hours of its date. */
function shiftsOn(rules: VenueRules, date: string): Shift[] {
  const closure = rules.closures.find((entry) => entry.date === date);
  if (closure) return closure.shifts;
  return rules.week.find((day) => day.weekday === weekdayOf(date))?.shifts ?? [];
}

/** The opening and closing instants of the shifts that start on a date. One closing at or before its opening time runs past midnight. */
function openingsOn(rules: VenueRules, date: string): Array<{ opens: number; closes: number }> {
  return shiftsOn(rules, date).map((shift) => ({
    opens: madridInstant(date, shift.opens_at).getTime(),
    closes: madridInstant(shift.closes_at <= shift.opens_at ? shiftDate(date, 1) : date, shift.closes_at).getTime(),
  }));
}

/** Whether the bar takes an order at a table now: accepting orders, not paused and inside a shift. */
export function openNow(rules: VenueRules, now: Date): boolean {
  const at = now.getTime();
  if (!rules.accepting_orders) return false;
  if (rules.paused && (rules.paused_until === null || Date.parse(rules.paused_until) > at)) return false;
  const today = calendarDate(now);
  return [shiftDate(today, -1), today]
    .flatMap((date) => openingsOn(rules, date))
    .some((shift) => shift.opens <= at && at < shift.closes);
}

/**
 * The pickup times of a business date that can still be ordered at `now`, before looking at capacity.
 */
export function slotTimes(rules: VenueRules, date: string, now: Date): Date[] {
  if (!rules.accepting_orders || (rules.paused && rules.paused_until === null)) return [];
  const step = rules.slot_minutes * MINUTE_MS;
  const earliest = Math.max(
    now.getTime() + rules.min_prep_minutes * MINUTE_MS,
    rules.paused_until === null ? 0 : Date.parse(rules.paused_until),
  );
  const times: Date[] = [];
  for (const { opens, closes } of openingsOn(rules, date)) {
    const last = closes - rules.last_order_before_close_min * MINUTE_MS;
    for (let at = Math.ceil(Math.max(opens, earliest) / step) * step; at <= last; at += step) {
      times.push(new Date(at));
    }
  }
  return times;
}
