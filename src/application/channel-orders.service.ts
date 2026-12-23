import { randomBytes, randomUUID } from 'node:crypto';
import { createOutbox, type DbPool } from '@barpraza/service-kit';
import type { PoolConnection } from 'mysql2/promise';
import { businessDate } from '../domain/business-clock.js';
import type { DeliveryChannel } from '../domain/order-channel.js';
import { OrderError } from '../domain/order-state.js';
import type { CatalogDish } from '../infrastructure/catalog-client.js';
import { nextNumber } from '../infrastructure/order-counters.js';
import { saveLineVatRates } from '../infrastructure/order-vat.repository.js';
import { hashToken } from './checkout.service.js';
import type { OrderSaga } from './order-saga.js';
import { createLinePricer, stockLinesOf } from './price-lines.js';
import type { SlotsService } from './slots.service.js';

export interface ChannelOrderInput {
  channel: DeliveryChannel;
  customer_name: string;
  notes?: string | undefined;
  items: { variant_id: string; qty: number; unit_price_cents: number; note?: string | undefined }[];
}

export interface ChannelOrdersService {
  /** Places the order inside the caller's transaction, so the idempotency key is saved with it. */
  place(tx: PoolConnection, input: ChannelOrderInput): Promise<{ id: string; number: string }>;
}

export interface ChannelOrdersDeps {
  pool: DbPool;
  venueId: string;
  saga: Pick<OrderSaga, 'start'>;
  slots: Pick<SlotsService, 'tableReadyAt'>;
  readMenu: () => Promise<CatalogDish[]>;
  now?: () => Date;
}

/** Places the orders of the delivery platforms: at the price of the platform, already paid and without a pickup slot. */
export function createChannelOrdersService(deps: ChannelOrdersDeps): ChannelOrdersService {
  const { pool, venueId } = deps;
  const now = deps.now ?? ((): Date => new Date());
  const outbox = createOutbox({ producer: 'ordering', venueId });
  const priceLines = createLinePricer({ pool, readMenu: deps.readMenu });

  async function linesOf(input: ChannelOrderInput, at: Date) {
    const items = input.items.map(({ variant_id, qty, note }) => ({ variant_id, qty, note }));
    try {
      return await priceLines(items, { channel: input.channel, at });
    } catch (error) {
      if (error instanceof OrderError && error.code === 'modifier_choices') {
        throw new OrderError(409, 'modifiers_required', 'A dish needs a choice the platform cannot send');
      }
      throw error;
    }
  }

  return {
    async place(tx, input) {
      const placedAt = now();
      const priced = await linesOf(input, placedAt);
      const readyAt = await deps.slots.tableReadyAt();
      if (readyAt === null) throw new OrderError(409, 'not_accepting_orders', 'The bar is not taking orders now');

      const id = randomUUID();
      const date = businessDate(placedAt);
      const number = await nextNumber(tx, venueId, date);
      const tokenHash = hashToken(randomBytes(16).toString('hex'));
      const total = input.items.reduce((sum, item) => sum + item.qty * item.unit_price_cents, 0);
      await tx.query(
        `INSERT INTO orders
           (id, venue_id, number, business_date, channel, status, customer_name, pickup_at, is_asap, notes,
            subtotal_cents, total_cents, tracking_token_hash, placed_at, payment_mode, payment_status, paid_cents, paid_at)
         VALUES (?, ?, ?, ?, ?, 'new', ?, ?, 1, ?, ?, ?, ?, ?, 'external', 'paid', ?, ?)`,
        [
          id,
          venueId,
          String(number),
          date,
          input.channel,
          input.customer_name,
          new Date(readyAt),
          input.notes ?? null,
          total,
          total,
          tokenHash,
          placedAt,
          total,
          placedAt,
        ],
      );
      await tx.query(
        "INSERT INTO order_payment_facts (kind, fact_id, order_id, amount_cents) VALUES ('payment', ?, ?, ?)",
        [`${input.channel}:${id}`, id, total],
      );
      const lines = input.items.map((item, index) => ({
        ...item,
        id: randomUUID(),
        name: String(priced[index]?.line.name),
      }));
      await tx.query('INSERT INTO order_items (id, order_id, variant_id, name, price_cents, qty, note) VALUES ?', [
        lines.map((line) => [
          line.id,
          id,
          line.variant_id,
          line.name,
          line.unit_price_cents,
          line.qty,
          line.note ?? null,
        ]),
      ]);
      await saveLineVatRates(
        tx,
        lines.map((line) => line.id),
      );
      await deps.saga.start(tx, id, stockLinesOf(priced));
      await tx.query(
        "INSERT INTO order_events (order_id, type, to_status, actor_kind) VALUES (?, 'created', 'new', 'system')",
        [id],
      );
      await outbox.enqueue(tx, 'order.created', {
        order_id: id,
        number,
        channel: input.channel,
        total_cents: total,
        pickup_at: readyAt,
        customer_email: null,
        customer_id: null,
        locale: 'es',
        customer_name: input.customer_name,
        customer_phone: null,
        tracking_token_hash: tokenHash,
        promotion_id: null,
        discount_cents: 0,
        items: lines.map((line) => ({ variant_id: line.variant_id, name: line.name, qty: line.qty })),
      });
      return { id, number: String(number) };
    },
  };
}
