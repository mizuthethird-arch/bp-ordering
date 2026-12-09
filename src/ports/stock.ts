import type { PoolConnection } from 'mysql2/promise';

export interface StockLine {
  variant_id: string;
  qty: number;
}

/** Holds stock for an order. "waiting" means the answer comes later as a stock.reserved reply. */
export interface StockPort {
  reserve(tx: PoolConnection, orderId: string, lines: StockLine[]): Promise<'reserved' | 'waiting'>;
  release(tx: PoolConnection, orderId: string): Promise<void>;
}
