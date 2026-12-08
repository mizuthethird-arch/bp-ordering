import type { VenueRules } from '../src/domain/slots.js';

const shifts = [{ opens_at: '12:00', closes_at: '02:00' }];

/** The seeded Bar Praza rules: open every day 12:00 to 02:00. */
export function venueRules(change: Partial<VenueRules> = {}): VenueRules {
  return {
    read_at: '2026-11-20T08:00:00.000Z',
    accepting_orders: true,
    paused: false,
    paused_until: null,
    min_prep_minutes: 20,
    last_order_before_close_min: 30,
    slot_minutes: 15,
    max_orders_per_slot: 4,
    week: [1, 2, 3, 4, 5, 6, 7].map((weekday) => ({ weekday, shifts })),
    closures: [],
    ...change,
  };
}
