import { describe, expect, it } from 'vitest';
import { madridInstant, weekdayOf } from '../src/domain/business-clock.js';
import { slotTimes } from '../src/domain/slots.js';
import { venueRules } from './venue-fixtures.js';

/** Friday 20 November 2026, 13:02 in Madrid. */
const NOW = madridInstant('2026-11-20', '13:02');
const FRIDAY = '2026-11-20';

const madrid = new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/Madrid', hour: '2-digit', minute: '2-digit' });
const hours = (times: Date[]) => times.map((time) => madrid.format(time));

describe('slotTimes', () => {
  it('starts at 13:30 at 13:02 and ends 30 minutes before the 02:00 close, still on Friday', () => {
    const times = slotTimes(venueRules(), FRIDAY, NOW);
    expect(hours(times.slice(0, 2))).toEqual(['13:30', '13:45']);
    expect(times.at(-1)).toEqual(madridInstant('2026-11-21', '01:30'));
  });

  it('starts at the opening time when it is still far away', () => {
    expect(hours(slotTimes(venueRules(), '2026-11-21', NOW)).at(0)).toBe('12:00');
  });

  it('gives nothing for a past day', () => {
    expect(slotTimes(venueRules(), '2026-11-19', NOW)).toEqual([]);
  });

  it('covers both shifts of a split day and nothing in the break', () => {
    const week = [
      {
        weekday: 5,
        shifts: [
          { opens_at: '13:00', closes_at: '15:00' },
          { opens_at: '20:00', closes_at: '21:00' },
        ],
      },
    ];
    expect(hours(slotTimes(venueRules({ week }), FRIDAY, NOW))).toEqual([
      '13:30',
      '13:45',
      '14:00',
      '14:15',
      '14:30',
      '20:00',
      '20:15',
      '20:30',
    ]);
  });

  it('gives nothing on a weekday without hours', () => {
    expect(slotTimes(venueRules({ week: [] }), FRIDAY, NOW)).toEqual([]);
  });

  it('follows a special closure instead of the weekly hours', () => {
    const closed = venueRules({ closures: [{ date: FRIDAY, shifts: [] }] });
    expect(slotTimes(closed, FRIDAY, NOW)).toEqual([]);
    const short = venueRules({ closures: [{ date: FRIDAY, shifts: [{ opens_at: '18:00', closes_at: '19:00' }] }] });
    expect(hours(slotTimes(short, FRIDAY, NOW))).toEqual(['18:00', '18:15', '18:30']);
  });

  it('hides the slots before the end of a pause', () => {
    const until = madridInstant(FRIDAY, '14:05').toISOString();
    expect(hours(slotTimes(venueRules({ paused: true, paused_until: until }), FRIDAY, NOW)).at(0)).toBe('14:15');
  });

  it.each([
    ['a pause with no end', { paused: true }],
    ['orders switched off', { accepting_orders: false }],
  ])('gives nothing with %s', (_name, change) => {
    expect(slotTimes(venueRules(change), FRIDAY, NOW)).toEqual([]);
  });

  it.each([
    ['2026-03-28', '2026-03-29T00:30:00.000Z'],
    ['2026-10-24', '2026-10-25T00:30:00.000Z'],
  ])('closes at the same instant as bp-venue on the night the clocks change (%s)', (date, last) => {
    const week = [{ weekday: 6, shifts: [{ opens_at: '20:00', closes_at: '02:00' }] }];
    const times = slotTimes(venueRules({ week }), date, madridInstant(date, '12:00'));
    expect(times.at(0)).toEqual(madridInstant(date, '20:00'));
    expect(times.at(-1)?.toISOString()).toBe(last);
  });
});

describe('weekdayOf', () => {
  it.each([
    ['2026-11-16', 1],
    ['2026-11-22', 7],
  ])('numbers %s as %i', (date, weekday) => {
    expect(weekdayOf(date)).toBe(weekday);
  });
});
