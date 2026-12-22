import { describe, expect, it } from 'vitest';
import { isOnSale } from '../src/domain/sale-hours.js';

const weekdays = { days: [1, 2, 3, 4, 5], starts_at: '13:00', ends_at: '16:00' };
const only = (day: number) => ({ days: [day], starts_at: '00:00', ends_at: '23:59' });

describe('isOnSale', () => {
  it.each([
    ['the minute before the start', '2026-11-20T12:59:00+01:00', false],
    ['the start minute', '2026-11-20T13:00:00+01:00', true],
    ['the middle', '2026-11-20T14:30:00+01:00', true],
    ['the end minute', '2026-11-20T16:00:00+01:00', true],
    ['the last second of the end minute', '2026-11-20T16:00:59+01:00', true],
    ['the minute after the end', '2026-11-20T16:01:00+01:00', false],
    ['a Saturday at the right time', '2026-11-21T14:30:00+01:00', false],
  ])('on a Friday from 13:00 to 16:00, %s', (_name, at, expected) => {
    expect(isOnSale(weekdays, new Date(at))).toBe(expected);
  });

  it.each([
    ['winter, one hour ahead', '2026-11-20T12:00:00Z', true],
    ['winter, too early', '2026-11-20T11:00:00Z', false],
    ['summer, two hours ahead', '2026-07-03T11:00:00Z', true],
    ['summer, too early', '2026-07-03T10:59:00Z', false],
    ['summer, too late', '2026-07-03T14:01:00Z', false],
  ])('reads the clock of Madrid in %s', (_name, at, expected) => {
    expect(isOnSale(weekdays, new Date(at))).toBe(expected);
  });

  it.each([
    ['Monday', 1, '2026-11-16'],
    ['Friday', 5, '2026-11-20'],
    ['Saturday', 6, '2026-11-21'],
    ['Sunday', 7, '2026-11-22'],
  ])('counts %s as day %i', (_name, day, date) => {
    const noon = new Date(`${date}T12:00:00+01:00`);
    expect(isOnSale(only(day), noon)).toBe(true);
    expect(isOnSale(only((day % 7) + 1), noon)).toBe(false);
  });

  it('after midnight it is already the next calendar day, although the bar is still open', () => {
    const saturdayAtHalfPastMidnight = new Date('2026-11-21T00:30:00+01:00');
    expect(isOnSale(only(5), saturdayAtHalfPastMidnight)).toBe(false);
    expect(isOnSale(only(6), saturdayAtHalfPastMidnight)).toBe(true);
  });

  it('a dish without hours is always on sale', () => {
    expect(isOnSale(null, new Date('2026-11-22T03:00:00Z'))).toBe(true);
  });
});
