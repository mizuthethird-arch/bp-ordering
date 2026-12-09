import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { createOutbox, type DbPool } from '@barpraza/service-kit';
import type { PoolConnection, ResultSetHeader, RowDataPacket } from 'mysql2/promise';
import { businessDate } from '../domain/business-clock.js';
import { OrderError } from '../domain/order-state.js';
import type { CatalogDish } from '../infrastructure/catalog-client.js';
import { findVariants, hasVariants, saveMenu } from '../infrastructure/catalog-variants.repository.js';
import type { OrderSaga } from './order-saga.js';
import type { SlotsService } from './slots.service.js';

const CHECK_VIOLATION = 3819;

export interface CartLine {
  variant_id: string;
  qty: number;
  note?: string | undefined;
}

export interface QuoteInput {
  items: CartLine[];
  /** "asap" or a starts_at of GET /pickup-slots. */
  pickup: string;
}

export interface PlaceInput extends QuoteInput {
  customer_name: string;
  customer_email?: string | undefined;
  notes?: string | undefined;
  locale?: 'es' | 'gl' | undefined;
}

export interface QuoteLine {
  variant_id: string;
  name: string;
  qty: number;
  unit_price_cents: number;
  line_cents: number;
  note: string | null;
}

export interface OrderQuote {
  items: QuoteLine[];
  subtotal_cents: number;
  total_cents: number;
  pickup_at: string;
}

export interface PlacedOrder {
  id: string;
  number: string;
  status: string;
  channel: string;
  customer_name: string;
  pickup_at: string;
  placed_at: string;
  total_cents: number;
  items: QuoteLine[];
  tracking_token: string;
}

export interface CheckoutService {
  quote(input: QuoteInput): Promise<OrderQuote>;
  /** Places the order inside the caller's transaction, so the idempotency key is saved with it. */
  place(tx: PoolConnection, input: PlaceInput, customerId?: string | null): Promise<PlacedOrder>;
}

export interface CheckoutDeps {
  pool: DbPool;
  venueId: string;
  saga: Pick<OrderSaga, 'start'>;
  slots: Pick<SlotsService, 'free'>;
  readMenu: () => Promise<CatalogDish[]>;
  now?: () => Date;
}

export function hashToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

const unavailable = (variantId: string) =>
  new OrderError(409, 'product_unavailable', 'A product in the cart is not available', { variant_id: variantId });

export function createCheckoutService(deps: CheckoutDeps): CheckoutService {
  const { pool, venueId } = deps;
  const now = deps.now ?? ((): Date => new Date());
  const outbox = createOutbox({ producer: 'ordering', venueId });

  async function priceLines(items: CartLine[]): Promise<QuoteLine[]> {
    if (!(await hasVariants(pool))) await saveMenu(pool, await deps.readMenu());
    const variants = await findVariants(
      pool,
      items.map((item) => item.variant_id),
    );
    return items.map((item) => {
      const variant = variants.find((candidate) => candidate.variant_id === item.variant_id);
      if (variant === undefined || !variant.is_available) throw unavailable(item.variant_id);
      return {
        variant_id: item.variant_id,
        name: variant.name,
        qty: item.qty,
        unit_price_cents: variant.price_cents,
        line_cents: variant.price_cents * item.qty,
        note: item.note ?? null,
      };
    });
  }

  /** The pickup instant: the first free slot of today for asap, otherwise the free slot named. */
  async function pickupAt(pickup: string): Promise<string> {
    if (pickup === 'asap') {
      const today = await deps.slots.free();
      if (today.asap === null) throw new OrderError(409, 'not_accepting_orders', 'The bar is not taking orders now');
      return today.asap.starts_at;
    }
    const time = new Date(pickup);
    if (Number.isNaN(time.getTime())) throw new OrderError(409, 'slot_full', 'That pickup time is not free');
    const day = await deps.slots.free(businessDate(time));
    if (day.slots.length === 0) throw new OrderError(409, 'not_accepting_orders', 'The bar is not taking orders then');
    if (!day.slots.some((slot) => slot.starts_at === time.toISOString())) {
      throw new OrderError(409, 'slot_full', 'That pickup time is not free');
    }
    return time.toISOString();
  }

  async function quote(input: QuoteInput): Promise<OrderQuote> {
    const items = await priceLines(input.items);
    const subtotal = items.reduce((sum, item) => sum + item.line_cents, 0);
    return { items, subtotal_cents: subtotal, total_cents: subtotal, pickup_at: await pickupAt(input.pickup) };
  }

  /** Takes one place of the slot; the CHECK on pickup_slots refuses a place over capacity. */
  async function reserveSlot(tx: PoolConnection, startsAt: Date, capacity: number): Promise<void> {
    try {
      await tx.query(
        `INSERT INTO pickup_slots (venue_id, starts_at, capacity, reserved) VALUES (?, ?, ?, 1)
         ON DUPLICATE KEY UPDATE reserved = reserved + 1`,
        [venueId, startsAt, capacity],
      );
    } catch (error) {
      if ((error as { errno?: number }).errno === CHECK_VIOLATION) {
        throw new OrderError(409, 'slot_full', 'That pickup time is not free');
      }
      throw error;
    }
  }

  /** The next order number of a business date, counted under the row lock of order_counters. */
  async function nextNumber(tx: PoolConnection, date: string): Promise<number> {
    const [result] = await tx.query<ResultSetHeader>(
      `INSERT INTO order_counters (venue_id, business_date, last_number) VALUES (?, ?, 1)
       ON DUPLICATE KEY UPDATE last_number = LAST_INSERT_ID(last_number + 1)`,
      [venueId, date],
    );
    return result.insertId === 0 ? 1 : result.insertId;
  }

  async function slotCapacity(startsAt: string): Promise<number> {
    const day = await deps.slots.free(businessDate(new Date(startsAt)));
    return day.slots.find((slot) => slot.starts_at === startsAt)?.remaining ?? 0;
  }

  return {
    quote,

    async place(tx, input, customerId = null) {
      const priced = await quote(input);
      const placedAt = now();
      const date = businessDate(placedAt);
      const pickup = new Date(priced.pickup_at);
      const [rows] = await tx.query<RowDataPacket[]>(
        'SELECT capacity, reserved FROM pickup_slots WHERE venue_id = ? AND starts_at = ?',
        [venueId, pickup],
      );
      const capacity = rows[0] ? Number(rows[0]['capacity']) : await slotCapacity(priced.pickup_at);
      await reserveSlot(tx, pickup, capacity);

      const id = randomUUID();
      const number = await nextNumber(tx, date);
      const token = randomBytes(16).toString('hex');
      await tx.query(
        `INSERT INTO orders
           (id, venue_id, number, business_date, channel, status, customer_name, customer_email, locale,
            pickup_at, is_asap, notes, subtotal_cents, total_cents, tracking_token_hash, placed_at, customer_id)
         VALUES (?, ?, ?, ?, 'app', 'new', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          id,
          venueId,
          String(number),
          date,
          input.customer_name,
          input.customer_email ?? null,
          input.locale ?? 'es',
          pickup,
          input.pickup === 'asap' ? 1 : 0,
          input.notes ?? null,
          priced.subtotal_cents,
          priced.total_cents,
          hashToken(token),
          placedAt,
          customerId,
        ],
      );
      await tx.query('INSERT INTO order_items (id, order_id, variant_id, name, price_cents, qty, note) VALUES ?', [
        priced.items.map((item) => [
          randomUUID(),
          id,
          item.variant_id,
          item.name,
          item.unit_price_cents,
          item.qty,
          item.note,
        ]),
      ]);
      await deps.saga.start(
        tx,
        id,
        priced.items.map((item) => ({ variant_id: item.variant_id, qty: item.qty })),
      );
      await tx.query(
        "INSERT INTO order_events (order_id, type, to_status, actor_kind) VALUES (?, 'created', 'new', 'customer')",
        [id],
      );
      await outbox.enqueue(tx, 'order.created', {
        order_id: id,
        number,
        channel: 'app',
        total_cents: priced.total_cents,
        pickup_at: priced.pickup_at,
        customer_email: input.customer_email ?? null,
        customer_id: customerId,
        locale: input.locale ?? 'es',
      });
      return {
        id,
        number: String(number),
        status: 'new',
        channel: 'app',
        customer_name: input.customer_name,
        pickup_at: priced.pickup_at,
        placed_at: placedAt.toISOString(),
        total_cents: priced.total_cents,
        items: priced.items,
        tracking_token: token,
      };
    },
  };
}
