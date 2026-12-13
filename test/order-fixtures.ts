import { randomUUID } from 'node:crypto';
import type { DbPool } from '@barpraza/service-kit';

export interface OrderSeed {
  venueId: string;
  number: string;
  /** Business date, YYYY-MM-DD. */
  date: string;
  /** When the order was placed, as an ISO instant. */
  placedAt: string;
  totalCents: number;
  channel?: string;
  status?: string;
  customerName?: string | null;
  isDemo?: boolean;
  isAsap?: boolean;
  pickupAt?: string;
  cancelledAt?: string;
}

const instant = (value: string | undefined): Date | null => (value === undefined ? null : new Date(value));

export async function insertOrder(pool: DbPool, seed: OrderSeed): Promise<string> {
  const id = randomUUID();
  await pool.query(
    `INSERT INTO orders
       (id, venue_id, number, business_date, channel, status, customer_name,
        subtotal_cents, total_cents, is_demo, is_asap, pickup_at, cancelled_at, placed_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      id,
      seed.venueId,
      seed.number,
      seed.date,
      seed.channel ?? 'app',
      seed.status ?? 'new',
      seed.customerName ?? null,
      seed.totalCents,
      seed.totalCents,
      seed.isDemo === true ? 1 : 0,
      seed.isAsap === true ? 1 : 0,
      instant(seed.pickupAt),
      instant(seed.cancelledAt),
      new Date(seed.placedAt),
    ],
  );
  return id;
}

export async function clearOrders(pool: DbPool, venueIds: ReadonlyArray<string>): Promise<void> {
  await pool.query(`DELETE FROM orders WHERE venue_id IN (?)`, [venueIds]);
}

export async function insertLine(
  pool: DbPool,
  orderId: string,
  line: { name: string; qty: number; priceCents?: number; voided?: boolean },
): Promise<string> {
  const id = randomUUID();
  await pool.query(
    `INSERT INTO order_items (id, order_id, variant_id, name, price_cents, qty, voided_at)
     VALUES (?, ?, UUID(), ?, ?, ?, ?)`,
    [id, orderId, line.name, line.priceCents ?? 100, line.qty, line.voided === true ? new Date() : null],
  );
  return id;
}
