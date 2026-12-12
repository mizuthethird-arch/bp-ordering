import type { DbPool } from '@barpraza/service-kit';
import type { RowDataPacket } from 'mysql2/promise';

export interface OrderTotal {
  order_id: string;
  venue_id: string;
  total_cents: number;
}

export interface OrderTotals {
  find(orderId: string): Promise<OrderTotal | null>;
}

/** Reads the venue and the total of one order, demo orders included. Used by payments to refuse an overpayment. */
export function createOrderTotals(deps: { pool: DbPool }): OrderTotals {
  return {
    async find(orderId) {
      const [rows] = await deps.pool.query<RowDataPacket[]>(
        'SELECT id, venue_id, total_cents FROM orders WHERE id = ?',
        [orderId],
      );
      const row = rows[0];
      if (row === undefined) return null;
      return { order_id: row.id as string, venue_id: row.venue_id as string, total_cents: Number(row.total_cents) };
    },
  };
}
