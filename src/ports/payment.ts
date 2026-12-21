import type { PoolConnection } from 'mysql2/promise';

export interface RefundRequest {
  order_id: string;
  payment_id: string;
  amount_cents: number;
  reason: string;
}

/** Takes the payment of an order: paid at once, waiting for the online payment, or failed. */
export interface PaymentPort {
  take(
    tx: PoolConnection,
    orderId: string,
    paymentMode: string,
    amountCents: number,
  ): Promise<'paid' | 'waiting' | 'failed'>;
  /** Asks payments to give an online payment back. */
  refund(tx: PoolConnection, request: RefundRequest): Promise<void>;
}
