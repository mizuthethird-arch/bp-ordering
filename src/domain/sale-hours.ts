import { calendarDate, clockTime, weekdayOf } from './business-clock.js';

/** The ISO weekdays, the Madrid times and the first and last day at which a combo is sold. */
export interface SaleHours {
  days: number[];
  starts_at: string;
  ends_at: string;
  starts_on?: string | null | undefined;
  ends_on?: string | null | undefined;
}

/** Whether something with these hours is sold at an instant. Both ends count; no hours means always and no date means no limit. */
export function isOnSale(hours: SaleHours | null, at: Date): boolean {
  if (hours === null) return true;
  const time = clockTime(at);
  const day = calendarDate(at);
  if ((hours.starts_on && day < hours.starts_on) || (hours.ends_on && day > hours.ends_on)) return false;
  return hours.days.includes(weekdayOf(day)) && time >= hours.starts_at && time <= hours.ends_at;
}
