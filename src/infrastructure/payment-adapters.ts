import type { PaymentPort } from '../ports/payment.js';

/** Orders are paid at the counter, so there is nothing to take; online payment arrives with bp-payments. */
export const payAtPickup: PaymentPort = {
  take: (_tx, _orderId, paymentMode) => Promise.resolve(paymentMode === 'at_pickup'),
};
