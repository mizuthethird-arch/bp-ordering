import { calendarDate, clockTime, weekdayOf } from './business-clock.js';

/** The ISO weekdays and the Madrid times at which a combo is sold. */
export interface SaleHours {
  days: number[];
  starts_at: string;
  ends_at: string;
}

/** Whether something with these hours is sold at an instant. Both ends count; no hours means always. */
export function isOnSale(hours: SaleHours | null, at: Date): boolean {
  if (hours === null) return true;
  const time = clockTime(at);
  return hours.days.includes(weekdayOf(calendarDate(at))) && time >= hours.starts_at && time <= hours.ends_at;
}
