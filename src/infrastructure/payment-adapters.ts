import { createOutbox } from '@barpraza/service-kit';
import type { PaymentPort } from '../ports/payment.js';

/** Orders paid at pickup or already paid to a delivery platform need nothing now; online orders ask bp-payments for a session through the outbox and wait. */
export function createPaymentRequests(settings: { venueId: string }): PaymentPort {
  const outbox = createOutbox({ producer: 'ordering', venueId: settings.venueId });
  return {
    async take(tx, orderId, paymentMode, amountCents) {
      if (paymentMode === 'at_pickup' || paymentMode === 'external') return 'paid';
      if (paymentMode !== 'online') return 'failed';
      await outbox.enqueue(tx, 'payment.requested', { order_id: orderId, amount_cents: amountCents });
      return 'waiting';
    },
    async refund(tx, request) {
      await outbox.enqueue(tx, 'payment.refund_requested', request);
    },
  };
}
