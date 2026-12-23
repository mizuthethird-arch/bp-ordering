import { describe, expect, it } from 'vitest';
import { priceAt, type PriceOffer } from '../src/domain/price-offers.js';

const happyHour: PriceOffer = {
  price_cents: 240,
  days: [5],
  starts_at: '17:00',
  ends_at: '19:00',
  channels: ['bar', 'table'],
};
const at = (offers: PriceOffer[], time: string, channel = 'bar') => priceAt(300, offers, channel, new Date(time));

describe('priceAt', () => {
  it.each([
    ['the minute before the start', '2026-11-20T16:59:59+01:00', 300],
    ['the start minute', '2026-11-20T17:00:00+01:00', 240],
    ['half past five', '2026-11-20T17:30:00+01:00', 240],
    ['the last second', '2026-11-20T18:59:59+01:00', 240],
    ['the end minute', '2026-11-20T19:00:00+01:00', 300],
    ['eight in the evening', '2026-11-20T20:00:00+01:00', 300],
    ['the same time on a Saturday', '2026-11-21T17:30:00+01:00', 300],
  ])('on a Friday happy hour from 17:00 to 19:00, %s', (_name, time, expected) => {
    expect(at([happyHour], time)).toBe(expected);
  });

  it.each([
    ['winter, one hour ahead', '2026-11-20T16:00:00Z', 240],
    ['winter, too early', '2026-11-20T15:59:00Z', 300],
    ['summer, two hours ahead', '2026-07-03T15:00:00Z', 240],
    ['summer, too late', '2026-07-03T17:00:00Z', 300],
  ])('reads the clock of Madrid in %s', (_name, time, expected) => {
    expect(at([happyHour], time)).toBe(expected);
  });

  it('counts the weekday of Madrid, not of UTC', () => {
    const fridayNight = { ...happyHour, starts_at: '00:00', ends_at: '01:00' };
    expect(at([fridayNight], '2026-11-19T23:30:00Z')).toBe(240);
    expect(at([fridayNight], '2026-11-20T23:30:00Z')).toBe(300);
  });

  it('runs until the last minute of the day when it ends at 24:00', () => {
    const allDay = { ...happyHour, starts_at: '00:00', ends_at: '24:00' };
    expect(at([allDay], '2026-11-20T00:00:00+01:00')).toBe(240);
    expect(at([allDay], '2026-11-20T23:59:59+01:00')).toBe(240);
    expect(at([allDay], '2026-11-21T00:00:00+01:00')).toBe(300);
  });

  it('only counts on the channels of the offer', () => {
    expect(at([happyHour], '2026-11-20T17:30:00+01:00', 'table')).toBe(240);
    expect(at([happyHour], '2026-11-20T17:30:00+01:00', 'app')).toBe(300);
  });

  it('takes the lowest of the running offers, and never raises the price', () => {
    const offers = [{ ...happyHour, price_cents: 260 }, happyHour, { ...happyHour, price_cents: 900 }];
    expect(at(offers, '2026-11-20T17:30:00+01:00')).toBe(240);
    expect(at([{ ...happyHour, price_cents: 900 }], '2026-11-20T17:30:00+01:00')).toBe(300);
    expect(at([], '2026-11-20T17:30:00+01:00')).toBe(300);
  });
});
