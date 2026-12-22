import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { createOutbox, type DbPool } from '@barpraza/service-kit';
import type { PoolConnection, RowDataPacket } from 'mysql2/promise';
import { businessDate, shiftDate } from '../domain/business-clock.js';
import { OrderError } from '../domain/order-state.js';
import type { CatalogDish } from '../infrastructure/catalog-client.js';
import type { PromoClient } from '../infrastructure/promo-client.js';
import { nextNumber } from '../infrastructure/order-counters.js';
import { findVariants, hasVariants, saveMenu } from '../infrastructure/catalog-variants.repository.js';
import type { OrderSaga } from './order-saga.js';
import type { PickupSlot, SlotsService } from './slots.service.js';

const CHECK_VIOLATION = 3819;

export interface CartLine {
  variant_id: string;
  qty: number;
  note?: string | undefined;
}

export interface QuoteInput {
  items: CartLine[];
  /** "asap", a starts_at of GET /pickup-slots, or "table" for an order at a table, which uses no pickup slot. */
  pickup: string;
  /** A promo code of growth. */
  promo_code?: string | undefined;
}

export interface PlaceInput extends QuoteInput {
  customer_name: string;
  customer_email?: string | undefined;
  customer_phone?: string | undefined;
  notes?: string | undefined;
  locale?: 'es' | 'gl' | undefined;
  payment_mode?: 'at_pickup' | 'online' | undefined;
  /** The table of an order placed from its QR. */
  table?: { id: string; label: string } | undefined;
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
  discount_cents: number;
  total_cents: number;
  pickup_at: string;
  warnings: string[];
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
  /** The priced cart; customerId turns on the per-customer limit of a promo code. */
  quote(input: QuoteInput, customerId?: string | null): Promise<OrderQuote>;
  /** Places the order inside the caller's transaction, so the idempotency key is saved with it. */
  place(tx: PoolConnection, input: PlaceInput, customerId?: string | null): Promise<PlacedOrder>;
}

export interface CheckoutDeps {
  pool: DbPool;
  venueId: string;
  saga: Pick<OrderSaga, 'start'>;
  slots: Pick<SlotsService, 'free' | 'tableReadyAt'>;
  readMenu: () => Promise<CatalogDish[]>;
  /** Prices promo codes; without it a code is ignored with the warning PROMO_UNAVAILABLE. */
  promo?: PromoClient;
  now?: () => Date;
}

export function hashToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

const notAccepting = () => new OrderError(409, 'not_accepting_orders', 'The bar is not taking orders now');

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

  /** The free slots of the business date that holds a time: a shift open past 02:00 still belongs to the day before. */
  async function slotsAround(time: Date): Promise<PickupSlot[]> {
    const date = businessDate(time);
    const night = await deps.slots.free(shiftDate(date, -1));
    if (night.slots.some((slot) => slot.starts_at === time.toISOString())) return night.slots;
    return (await deps.slots.free(date)).slots;
  }

  /** The pickup instant: the first free slot of today for asap, now plus the preparation for a table, otherwise the free slot named. */
  async function pickupAt(pickup: string): Promise<string> {
    if (pickup === 'table') {
      const readyAt = await deps.slots.tableReadyAt();
      if (readyAt === null) throw notAccepting();
      return readyAt;
    }
    if (pickup === 'asap') {
      const today = await deps.slots.free();
      if (today.asap === null) throw notAccepting();
      return today.asap.starts_at;
    }
    const time = new Date(pickup);
    if (Number.isNaN(time.getTime())) throw new OrderError(409, 'slot_full', 'That pickup time is not free');
    const slots = await slotsAround(time);
    if (slots.length === 0) throw new OrderError(409, 'not_accepting_orders', 'The bar is not taking orders then');
    if (!slots.some((slot) => slot.starts_at === time.toISOString())) {
      throw new OrderError(409, 'slot_full', 'That pickup time is not free');
    }
    return time.toISOString();
  }

  /** What the promo code of the cart takes off: nothing without a code or while growth is down, a 409 when growth refuses it. */
  async function applyPromo(code: string | undefined, subtotal: number, customerId: string | null) {
    const none = { discount_cents: 0, promotion_id: null, warnings: [] as string[] };
    if (code === undefined) return none;
    const result = deps.promo
      ? await deps.promo({ code, subtotal_cents: subtotal, customer_id: customerId })
      : 'unavailable';
    if (result === 'unavailable') return { ...none, warnings: ['PROMO_UNAVAILABLE'] };
    if ('refusal' in result) throw new OrderError(409, result.refusal, 'That promo code cannot be used');
    return { discount_cents: result.discount_cents, promotion_id: result.promotion_id, warnings: [] };
  }

  async function price(input: QuoteInput, customerId: string | null) {
    const items = await priceLines(input.items);
    const subtotal = items.reduce((sum, item) => sum + item.line_cents, 0);
    const promo = await applyPromo(input.promo_code, subtotal, customerId);
    const quote: OrderQuote = {
      items,
      subtotal_cents: subtotal,
      discount_cents: promo.discount_cents,
      total_cents: subtotal - promo.discount_cents,
      pickup_at: await pickupAt(input.pickup),
      warnings: promo.warnings,
    };
    return { quote, promotion_id: promo.promotion_id };
  }

  /** Takes one place of the slot; the CHECK on pickup_slots refuses a place over capacity. */
  async function reserveSlot(tx: PoolConnection, startsAt: Date): Promise<void> {
    const [rows] = await tx.query<RowDataPacket[]>(
      'SELECT capacity, reserved FROM pickup_slots WHERE venue_id = ? AND starts_at = ?',
      [venueId, startsAt],
    );
    const capacity = rows[0] ? Number(rows[0]['capacity']) : await slotCapacity(startsAt.toISOString());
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

  async function slotCapacity(startsAt: string): Promise<number> {
    const slots = await slotsAround(new Date(startsAt));
    return slots.find((slot) => slot.starts_at === startsAt)?.remaining ?? 0;
  }

  return {
    async quote(input, customerId = null) {
      return (await price(input, customerId)).quote;
    },

    async place(tx, input, customerId = null) {
      const { quote: priced, promotion_id: promotionId } = await price(input, customerId);
      const placedAt = now();
      const date = businessDate(placedAt);
      const pickup = new Date(priced.pickup_at);
      const channel = input.table === undefined ? 'app' : 'table';
      if (channel === 'app') await reserveSlot(tx, pickup);

      const id = randomUUID();
      const number = await nextNumber(tx, venueId, date);
      const token = randomBytes(16).toString('hex');
      await tx.query(
        `INSERT INTO orders
           (id, venue_id, number, business_date, channel, status, customer_name, customer_email, locale,
            pickup_at, is_asap, notes, subtotal_cents, total_cents, tracking_token_hash, placed_at, customer_id, payment_mode,
            discount_cents, promotion_id, table_id, table_label)
         VALUES (?, ?, ?, ?, ?, 'new', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          id,
          venueId,
          String(number),
          date,
          channel,
          input.customer_name,
          input.customer_email ?? null,
          input.locale ?? 'es',
          pickup,
          ['asap', 'table'].includes(input.pickup) ? 1 : 0,
          input.notes ?? null,
          priced.subtotal_cents,
          priced.total_cents,
          hashToken(token),
          placedAt,
          customerId,
          input.payment_mode ?? 'at_pickup',
          priced.discount_cents,
          promotionId,
          input.table?.id ?? null,
          input.table?.label ?? null,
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
        channel,
        total_cents: priced.total_cents,
        pickup_at: priced.pickup_at,
        customer_email: input.customer_email ?? null,
        customer_id: customerId,
        locale: input.locale ?? 'es',
        customer_name: input.customer_name,
        customer_phone: input.customer_phone ?? null,
        tracking_token_hash: hashToken(token),
        promotion_id: promotionId,
        discount_cents: priced.discount_cents,
        items: priced.items.map((item) => ({ variant_id: item.variant_id, name: item.name, qty: item.qty })),
      });
      return {
        id,
        number: String(number),
        status: 'new',
        channel,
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
