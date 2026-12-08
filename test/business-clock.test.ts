import { describe, expect, it } from 'vitest';
import { businessDate, shiftDate } from '../src/domain/business-clock.js';

describe('businessDate', () => {
  it.each([
    ['23:30 on the 19th', '2026-11-19T23:30:00+01:00', '2026-11-19'],
    ['01:30 after the 19th', '2026-11-20T01:30:00+01:00', '2026-11-19'],
    ['02:00 starts the 20th', '2026-11-20T02:00:00+01:00', '2026-11-20'],
    ['01:30 on the spring clock change', '2027-03-28T01:30:00+01:00', '2027-03-27'],
    ['03:00 after the spring jump', '2027-03-28T03:00:00+02:00', '2027-03-28'],
    ['the first 02:30 of the autumn night', '2026-10-25T02:30:00+02:00', '2026-10-25'],
    ['the repeated 02:30 of the autumn night', '2026-10-25T02:30:00+01:00', '2026-10-25'],
    ['01:30 before the autumn change', '2026-10-25T01:30:00+02:00', '2026-10-24'],
  ])('%s', (_name, instant, expected) => {
    expect(businessDate(new Date(instant))).toBe(expected);
  });

  it('moves across months and years', () => {
    expect(shiftDate('2027-01-01', -1)).toBe('2026-12-31');
    expect(shiftDate('2026-11-30', 1)).toBe('2026-12-01');
  });
});
