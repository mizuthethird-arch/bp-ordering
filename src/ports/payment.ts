import type { PoolConnection } from 'mysql2/promise';

/** Takes the payment of an order. Resolves false when the payment failed. */
export interface PaymentPort {
  take(tx: PoolConnection, orderId: string, paymentMode: string): Promise<boolean>;
}
