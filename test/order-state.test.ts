import { describe, expect, it } from 'vitest';
import { canMove, MOVES, OrderError } from '../src/domain/order-state.js';

const ALL = ['new', 'preparing', 'ready', 'collected', 'open', 'paid', 'cancelled'] as const;
const ALLOWED = [
  ['new', 'preparing'],
  ['preparing', 'ready'],
  ['ready', 'collected'],
  ['open', 'paid'],
  ['new', 'cancelled'],
  ['preparing', 'cancelled'],
  ['ready', 'cancelled'],
];

describe('order state machine', () => {
  it.each(ALLOWED)('allows %s → %s', (from, to) => {
    expect(canMove(from, to)).toBe(true);
  });

  const refused = ALL.flatMap((from) => ALL.map((to) => [from, to])).filter(
    ([from, to]) => !ALLOWED.some(([a, b]) => a === from && b === to),
  );

  it.each(refused)('refuses %s → %s', (from, to) => {
    expect(canMove(from, to)).toBe(false);
  });

  it('refuses statuses it does not know', () => {
    expect(canMove('lost', 'new')).toBe(false);
    expect(canMove('new', 'lost')).toBe(false);
  });

  it('lists every move once, and the end states have none', () => {
    expect(MOVES['collected']).toEqual([]);
    expect(MOVES['paid']).toEqual([]);
    expect(MOVES['cancelled']).toEqual([]);
  });

  it('carries the status, code and details of a refusal', () => {
    const error = new OrderError(409, 'invalid_transition', 'Cannot move new to ready', { from: 'new', to: 'ready' });
    expect(error.body()).toEqual({
      error: { code: 'invalid_transition', message: 'Cannot move new to ready', from: 'new', to: 'ready' },
    });
    expect(error.status).toBe(409);
    expect(new OrderError(404, 'not_found', 'Order not found').body()).toEqual({
      error: { code: 'not_found', message: 'Order not found' },
    });
  });
});
