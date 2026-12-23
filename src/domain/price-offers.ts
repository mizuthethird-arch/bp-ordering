import { calendarDate, clockTime, weekdayOf } from './business-clock.js';

/** A lower price that runs on some ISO weekdays, from starts_at until just before ends_at in Madrid, on some channels. */
export interface PriceOffer {
  price_cents: number;
  days: number[];
  starts_at: string;
  ends_at: string;
  channels: string[];
}

/** The price charged at an instant on a channel: the lowest running offer, or the normal price. */
export function priceAt(normalCents: number, offers: PriceOffer[], channel: string, at: Date): number {
  const time = clockTime(at);
  const weekday = weekdayOf(calendarDate(at));
  const running = offers.filter(
    (offer) =>
      offer.channels.includes(channel) &&
      offer.days.includes(weekday) &&
      time >= offer.starts_at &&
      time < offer.ends_at,
  );
  return Math.min(normalCents, ...running.map((offer) => offer.price_cents));
}
