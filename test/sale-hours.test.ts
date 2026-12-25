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

  describe('between two dates', () => {
    const always = { days: [1, 2, 3, 4, 5, 6, 7], starts_at: '00:00', ends_at: '23:59' };
    const christmas = { ...always, starts_on: '2026-12-24', ends_on: '2026-12-31' };

    it.each([
      ['the last minute of the day before', '2026-12-23T23:59:00+01:00', false],
      ['midnight of the first day, still the day before in UTC', '2026-12-24T00:00:00+01:00', true],
      ['a day in the middle', '2026-12-27T12:00:00+01:00', true],
      ['the last minute of the last day', '2026-12-31T23:59:59+01:00', true],
      ['midnight after the last day, although the bar is still open', '2027-01-01T00:00:00+01:00', false],
    ])('counts both ends in Madrid: %s', (_name, at, expected) => {
      expect(isOnSale(christmas, new Date(at))).toBe(expected);
    });

    it.each([
      ['at midnight in summer', '2026-07-01T00:00:00+02:00', true],
      ['the minute before', '2026-06-30T23:59:00+02:00', false],
    ])('reads the date of Madrid in summer: %s', (_name, at, expected) => {
      expect(isOnSale({ ...always, starts_on: '2026-07-01', ends_on: '2026-07-01' }, new Date(at))).toBe(expected);
    });

    it.each([
      ['only a first day, before it', { starts_on: '2026-12-24', ends_on: null }, '2026-12-23', false],
      ['only a first day, long after it', { starts_on: '2026-12-24', ends_on: null }, '2028-01-01', true],
      ['only a last day, long before it', { starts_on: null, ends_on: '2026-12-31' }, '2025-01-01', true],
      ['only a last day, after it', { starts_on: null, ends_on: '2026-12-31' }, '2027-01-01', false],
      ['a missing first day', { ends_on: '2026-12-31' }, '2027-01-01', false],
      ['a missing last day', { starts_on: '2026-12-24' }, '2026-12-23', false],
      ['null dates', { starts_on: null, ends_on: null }, '2026-12-23', true],
      ['no dates, as in an old copy', {}, '2026-12-23', true],
    ])('takes null and missing as no limit: %s', (_name, dates, day, expected) => {
      expect(isOnSale({ ...always, ...dates }, new Date(`${day}T12:00:00+01:00`))).toBe(expected);
    });

    it('still looks at the days and the hours', () => {
      const lunch = { ...weekdays, starts_on: '2026-12-24', ends_on: '2026-12-31' };
      expect(isOnSale(lunch, new Date('2026-12-24T14:00:00+01:00'))).toBe(true);
      expect(isOnSale(lunch, new Date('2026-12-24T17:00:00+01:00'))).toBe(false);
      expect(isOnSale(lunch, new Date('2026-12-26T14:00:00+01:00'))).toBe(false);
    });
  });

  it('a dish without hours is always on sale', () => {
    expect(isOnSale(null, new Date('2026-11-22T03:00:00Z'))).toBe(true);
  });
});
