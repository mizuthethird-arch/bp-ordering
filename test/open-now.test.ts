import { describe, expect, it } from 'vitest';
import { madridInstant } from '../src/domain/business-clock.js';
import { openNow } from '../src/domain/slots.js';
import { venueRules } from './venue-fixtures.js';

const FRIDAY = '2026-11-20';
const SATURDAY = '2026-11-21';
const LUNCH = madridInstant(FRIDAY, '13:02');

const fridayOnly = (...shifts: { opens_at: string; closes_at: string }[]) =>
  venueRules({ week: [{ weekday: 5, shifts }] });

describe('openNow', () => {
  it.each([
    ['before it opens', FRIDAY, '11:59', false],
    ['at the opening minute', FRIDAY, '12:00', true],
    ['in the last minute', FRIDAY, '15:59', true],
    ['at the closing minute', FRIDAY, '16:00', false],
    ['in the break', FRIDAY, '18:00', false],
    ['in the second shift', FRIDAY, '20:00', true],
    ['after midnight, in the shift of the day before', SATURDAY, '00:59', true],
    ['at the close after midnight', SATURDAY, '01:00', false],
    ['early on the same day, before the night shift starts', FRIDAY, '00:30', false],
    ['on a day without hours', SATURDAY, '13:00', false],
  ])('%s (%s %s) is %s', (_name, date, time, open) => {
    const rules = fridayOnly({ opens_at: '12:00', closes_at: '16:00' }, { opens_at: '20:00', closes_at: '01:00' });
    expect(openNow(rules, madridInstant(date, time))).toBe(open);
  });

  it('is open in the last half hour, when no pickup time is left', () => {
    expect(openNow(venueRules(), madridInstant(SATURDAY, '01:45'))).toBe(true);
  });

  it('follows a closure instead of the week, also for the night it started', () => {
    const closed = venueRules({ closures: [{ date: FRIDAY, shifts: [] }] });
    expect(openNow(closed, LUNCH)).toBe(false);
    expect(openNow(closed, madridInstant(SATURDAY, '00:30'))).toBe(false);
    expect(openNow(closed, madridInstant(SATURDAY, '13:00'))).toBe(true);
    const night = [{ opens_at: '22:00', closes_at: '03:00' }];
    const special = venueRules({ closures: [{ date: FRIDAY, shifts: night }] });
    expect(openNow(special, LUNCH)).toBe(false);
    expect(openNow(special, madridInstant(SATURDAY, '02:30'))).toBe(true);
  });

  it.each([
    ['orders switched off', { accepting_orders: false }, false],
    ['a pause with no end', { paused: true }, false],
    ['a pause that ends later', { paused: true, paused_until: '2026-11-20T12:03:00.000Z' }, false],
    ['a pause that is over', { paused: true, paused_until: '2026-11-20T12:01:00.000Z' }, true],
  ])('with %s', (_name, change, open) => {
    expect(openNow(venueRules(change), LUNCH)).toBe(open);
  });

  it('closes at the Madrid hour on the night the clocks change', () => {
    const rules = venueRules({ week: [{ weekday: 6, shifts: [{ opens_at: '20:00', closes_at: '02:00' }] }] });
    expect(openNow(rules, new Date('2026-10-25T00:59:00.000Z'))).toBe(true);
    expect(openNow(rules, new Date('2026-10-25T01:00:00.000Z'))).toBe(false);
  });
});
