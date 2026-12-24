import { createOutbox, type DbPool } from '@barpraza/service-kit';
import type { PoolConnection, RowDataPacket } from 'mysql2/promise';

export interface CustomerOrder {
  id: string;
  number: string;
  status: string;
  channel: string;
  customer_name: string | null;
  total_cents: number;
  placed_at: string;
  pickup_at: string | null;
  items: { name: string; qty: number; price_cents: number }[];
}

export interface ErasureOrder {
  customer_id: string | null;
  request_id: string;
  order_ids: string[];
}

export interface CustomerData {
  /** Every order of one customer account, newest first, without voided lines. */
  ordersOf(userId: string): Promise<CustomerOrder[]>;
  /** Takes the personal fields off the orders of the customer and the stored answers to them, keeps amounts and items, and answers erasure.done. */
  erase(tx: PoolConnection, venueId: string, request: ErasureOrder): Promise<void>;
}

const iso = (value: unknown): string | null => (value === null ? null : (value as Date).toISOString());

/** The data ordering holds about a customer account: what the export lists and what an erasure takes away. */
export function createCustomerData(deps: { pool: DbPool }): CustomerData {
  return {
    async ordersOf(userId) {
      const [orders] = await deps.pool.query<RowDataPacket[]>(
        `SELECT id, number, status, channel, customer_name, total_cents, placed_at, pickup_at
           FROM orders WHERE customer_id = ? ORDER BY placed_at DESC, id DESC`,
        [userId],
      );
      if (orders.length === 0) return [];
      const [lines] = await deps.pool.query<RowDataPacket[]>(
        `SELECT order_id, name, qty, price_cents FROM order_items
          WHERE order_id IN (?) AND voided_at IS NULL ORDER BY seq`,
        [orders.map((row) => String(row['id']))],
      );
      return orders.map((row) => ({
        id: String(row['id']),
        number: String(row['number']),
        status: String(row['status']),
        channel: String(row['channel']),
        customer_name: row['customer_name'] as string | null,
        total_cents: Number(row['total_cents']),
        placed_at: iso(row['placed_at']) as string,
        pickup_at: iso(row['pickup_at']),
        items: lines
          .filter((line) => line['order_id'] === row['id'])
          .map((line) => ({
            name: String(line['name']),
            qty: Number(line['qty']),
            price_cents: Number(line['price_cents']),
          })),
      }));
    },

    async erase(tx, venueId, request) {
      const [owned] = await tx.query<RowDataPacket[]>(
        'SELECT id FROM orders WHERE venue_id = ? AND (customer_id = ? OR id IN (?))',
        [venueId, request.customer_id ?? '', request.order_ids.length === 0 ? [''] : request.order_ids],
      );
      const ids = owned.map((row) => String(row['id']));
      if (ids.length > 0) {
        await tx.query(
          'UPDATE orders SET customer_name = NULL, customer_email = NULL, customer_id = NULL, notes = NULL, tracking_token_hash = NULL WHERE id IN (?)',
          [ids],
        );
        await tx.query('UPDATE order_items SET note = NULL WHERE order_id IN (?)', [ids]);
        await tx.query("DELETE FROM idempotency_keys WHERE response->>'$.body.id' IN (?) OR expires_at < NOW(3)", [
          ids,
        ]);
      }
      await createOutbox({ producer: 'ordering', venueId }).enqueue(tx, 'erasure.done', {
        request_id: request.request_id,
        service: 'ordering',
      });
    },
  };
}
