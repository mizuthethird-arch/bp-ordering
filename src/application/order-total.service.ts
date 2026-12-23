import type { DbPool } from '@barpraza/service-kit';
import type { RowDataPacket } from 'mysql2/promise';

export interface OrderLine {
  id: string;
  name: string;
  qty: number;
  price_cents: number;
}

export interface OrderTotal {
  order_id: string;
  venue_id: string;
  number: string;
  status: string;
  total_cents: number;
  items: OrderLine[];
}

export interface OrderTotals {
  find(orderId: string): Promise<OrderTotal | null>;
}

/** Reads the venue, the status, the total and the lines (voided ones left out) of one order, demo orders included. Used by payments to refuse an overpayment and to split or comp by line. */
export function createOrderTotals(deps: { pool: DbPool }): OrderTotals {
  return {
    async find(orderId) {
      const [rows] = await deps.pool.query<RowDataPacket[]>(
        'SELECT id, venue_id, number, status, total_cents FROM orders WHERE id = ?',
        [orderId],
      );
      const row = rows[0];
      if (row === undefined) return null;
      const [lines] = await deps.pool.query<RowDataPacket[]>(
        'SELECT id, name, qty, price_cents FROM order_items WHERE order_id = ? AND voided_at IS NULL ORDER BY seq',
        [orderId],
      );
      const items = lines.map((line) => ({
        id: line.id as string,
        name: line.name as string,
        qty: Number(line.qty),
        price_cents: Number(line.price_cents),
      }));
      return {
        order_id: row.id as string,
        venue_id: row.venue_id as string,
        number: row.number as string,
        status: row.status as string,
        total_cents: Number(row.total_cents),
        items,
      };
    },
  };
}
