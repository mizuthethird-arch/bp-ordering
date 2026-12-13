import { describe, expect, it } from 'vitest';
import { paymentStatus } from '../src/domain/payment-status.js';

describe('payment status of an order', () => {
  it.each([
    [1000, 0, 0, 0, 'unpaid'],
    [1000, 400, 0, 0, 'partial'],
    [1000, 1000, 0, 0, 'paid'],
    [1000, 1200, 0, 0, 'paid'],
    [1000, 600, 0, 400, 'paid'],
    [1000, 0, 0, 1000, 'paid'],
    [1000, 0, 0, 300, 'partial'],
    [1000, 1000, 300, 0, 'partial'],
    [1000, 1000, 1000, 0, 'refunded'],
    [1000, 600, 600, 0, 'refunded'],
    [1000, 600, 600, 400, 'partial'],
    [1000, 0, 500, 0, 'unpaid'],
    [1000, 1000, 500, 400, 'partial'],
    [0, 0, 0, 0, 'unpaid'],
  ])('total %i, paid %i, refunded %i, comped %i is %s', (total, paid, refunded, comped, expected) => {
    expect(paymentStatus({ totalCents: total, paidCents: paid, refundedCents: refunded, compedCents: comped })).toBe(
      expected,
    );
  });
});
