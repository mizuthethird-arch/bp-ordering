export type PaymentStatus = 'unpaid' | 'partial' | 'paid' | 'refunded';

export interface PaymentTotals {
  totalCents: number;
  paidCents: number;
  refundedCents: number;
  compedCents: number;
}

/**
 * How much of an order is settled. Money kept (paid minus refunded, never below zero) plus comps must reach the
 * total to be paid; a payment that was refunded in full is refunded. A refund that arrives first changes nothing
 * until its payment arrives, so the status does not depend on the order of the events.
 */
export function paymentStatus(totals: PaymentTotals): PaymentStatus {
  const kept = Math.max(0, totals.paidCents - totals.refundedCents);
  const settled = kept + totals.compedCents;
  if (settled > 0 && settled >= totals.totalCents) return 'paid';
  if (totals.paidCents > 0 && kept === 0 && totals.compedCents === 0) return 'refunded';
  if (settled > 0) return 'partial';
  return 'unpaid';
}
