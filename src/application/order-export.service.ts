import type { DbPool } from '@barpraza/service-kit';
import type { RowDataPacket } from 'mysql2/promise';
import { encodeCursor, type Cursor } from '../domain/cursor.js';

export interface ExportedOrder {
  id: string;
  number: string;
  channel: string;
  status: string;
  total_cents: number;
  placed_at: string;
  pickup_at: string | null;
  items: { name: string; qty: number; unit_price_cents: number }[];
}

export interface OrderExport {
  page(limit: number, after?: Cursor): Promise<{ items: ExportedOrder[]; next_cursor: string | null }>;
}

/** The orders of the public API: newest first, without demo orders and without personal data. */
export function createOrderExport({ pool, venueId }: { pool: DbPool; venueId: string }): OrderExport {
  return {
    async page(limit, after) {
      const [rows] = await pool.query<RowDataPacket[]>(
        `SELECT id, number, channel, status, total_cents, placed_at, pickup_at
           FROM orders
          WHERE venue_id = ? AND is_demo = 0 ${after === undefined ? '' : 'AND (placed_at, id) < (?, ?)'}
          ORDER BY placed_at DESC, id DESC
          LIMIT ?`,
        [venueId, ...(after === undefined ? [] : [after.placedAt, after.id]), limit + 1],
      );
      const orders = rows.slice(0, limit);
      const last = rows.length > limit ? orders.at(-1) : undefined;
      if (orders.length === 0) return { items: [], next_cursor: null };
      const [lines] = await pool.query<RowDataPacket[]>(
        `SELECT order_id, name, qty, price_cents FROM order_items
          WHERE order_id IN (?) AND voided_at IS NULL ORDER BY seq`,
        [orders.map((order) => order['id'])],
      );
      return {
        items: orders.map((order) => ({
          id: String(order['id']),
          number: String(order['number']),
          channel: String(order['channel']),
          status: String(order['status']),
          total_cents: Number(order['total_cents']),
          placed_at: (order['placed_at'] as Date).toISOString(),
          pickup_at: (order['pickup_at'] as Date | null)?.toISOString() ?? null,
          items: lines
            .filter((line) => line['order_id'] === order['id'])
            .map((line) => ({
              name: String(line['name']),
              qty: Number(line['qty']),
              unit_price_cents: Number(line['price_cents']),
            })),
        })),
        next_cursor:
          last === undefined ? null : encodeCursor({ placedAt: last['placed_at'] as Date, id: String(last['id']) }),
      };
    },
  };
}
