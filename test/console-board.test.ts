import { describe, expect, it } from 'vitest';
import { isLate, LATE_WITHOUT_PICKUP_MINUTES, minutesWaiting } from '../src/domain/console-board.js';

const now = new Date('2026-11-09T12:00:00Z');
const minutesAgo = (minutes: number) => new Date(now.getTime() - minutes * 60_000);

describe('minutesWaiting', () => {
  it('counts whole minutes since the order was placed', () => {
    expect(minutesWaiting(minutesAgo(7.9), now)).toBe(7);
  });

  it('never goes below zero when a clock is ahead', () => {
    expect(minutesWaiting(new Date(now.getTime() + 60_000), now)).toBe(0);
  });
});

describe('isLate', () => {
  it('is late once the pickup time has passed', () => {
    expect(isLate({ status: 'preparing', pickupAt: minutesAgo(1), placedAt: minutesAgo(30) }, now)).toBe(true);
  });

  it('is on time until the pickup time, however long it waits', () => {
    expect(isLate({ status: 'new', pickupAt: new Date(now.getTime() + 60_000), placedAt: minutesAgo(90) }, now)).toBe(
      false,
    );
  });

  it('without a pickup time, is late after the wait limit', () => {
    const order = (minutes: number) => ({ status: 'new', pickupAt: null, placedAt: minutesAgo(minutes) });
    expect(isLate(order(LATE_WITHOUT_PICKUP_MINUTES - 1), now)).toBe(false);
    expect(isLate(order(LATE_WITHOUT_PICKUP_MINUTES), now)).toBe(true);
  });

  it('a ready order is never late: it waits for the customer, not the kitchen', () => {
    expect(isLate({ status: 'ready', pickupAt: minutesAgo(20), placedAt: minutesAgo(60) }, now)).toBe(false);
  });
});
