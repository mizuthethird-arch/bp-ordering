import type { DbPool } from '@barpraza/service-kit';
import type { RowDataPacket } from 'mysql2/promise';

export interface OrderHistoryEntry {
  order_id: string;
  venue_id: string;
  number: string;
  business_date: string;
  channel: string;
  status: string;
  total_cents: number;
  placed_at: string;
  pickup_at: string | null;
  ready_at: string | null;
  items: { variant_id: string; name: string; qty: number }[];
}

export interface OrderHistoryPage {
  orders: OrderHistoryEntry[];
  next_cursor: string | null;
}

export interface OrderHistory {
  page(after: string | null, limit: number): Promise<OrderHistoryPage>;
}

const iso = (value: unknown): string | null => (value === null ? null : (value as Date).toISOString());

/** Pages through every order that is not a demo, by id, with its lines that were not voided. Used by the reports rebuild. */
export function createOrderHistory(deps: { pool: DbPool }): OrderHistory {
  return {
    async page(after, limit) {
      const [orders] = await deps.pool.query<RowDataPacket[]>(
        `SELECT id, venue_id, number, DATE_FORMAT(business_date, '%Y-%m-%d') AS business_date, channel, status,
                total_cents, placed_at, pickup_at, ready_at
           FROM orders
          WHERE is_demo = 0 AND id > ?
          ORDER BY id
          LIMIT ?`,
        [after ?? '', limit],
      );
      const ids = orders.map((row) => String(row['id']));
      const [lines] =
        ids.length === 0
          ? [[] as RowDataPacket[]]
          : await deps.pool.query<RowDataPacket[]>(
              `SELECT order_id, variant_id, name, qty FROM order_items
                WHERE order_id IN (?) AND voided_at IS NULL ORDER BY seq`,
              [ids],
            );
      const entries = orders.map((row) => ({
        order_id: String(row['id']),
        venue_id: String(row['venue_id']),
        number: String(row['number']),
        business_date: String(row['business_date']),
        channel: String(row['channel']),
        status: String(row['status']),
        total_cents: Number(row['total_cents']),
        placed_at: iso(row['placed_at']) as string,
        pickup_at: iso(row['pickup_at']),
        ready_at: iso(row['ready_at']),
        items: lines
          .filter((line) => line['order_id'] === row['id'])
          .map((line) => ({
            variant_id: String(line['variant_id']),
            name: String(line['name']),
            qty: Number(line['qty']),
          })),
      }));
      const last = ids[ids.length - 1];
      return { orders: entries, next_cursor: ids.length === limit && last !== undefined ? last : null };
    },
  };
}
