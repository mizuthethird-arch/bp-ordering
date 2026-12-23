import { AppError, type DbPool } from '@barpraza/service-kit';
import type { RowDataPacket } from 'mysql2/promise';
import { findVariants, type CatalogVariant } from '../infrastructure/catalog-variants.repository.js';
import { OrderError } from '../domain/order-state.js';
import { readLineModifiers } from '../infrastructure/order-item-modifiers.repository.js';
import { hashToken } from './checkout.service.js';
import { priceLine, type CartLine, type QuoteLine, type Sale } from './price-lines.js';

export const FINAL_STATUSES = ['collected', 'paid', 'cancelled'];
const MY_ORDERS_LIMIT = 20;

export interface StatusChange {
  id: number;
  status: string;
  at: string;
}

export interface TimelineEntry {
  type: string;
  from_status: string | null;
  to_status: string | null;
  actor_kind: string;
  staff_name: string | null;
  device_name: string | null;
  at: string;
}

export interface MyOrder {
  id: string;
  number: string;
  status: string;
  placed_at: string;
  total_cents: number;
  items_summary: string;
}

export interface DroppedLine {
  variant_id: string;
  name: string;
  reason: 'archived' | 'sold_out' | 'modifiers_changed';
}

export interface TrackingService {
  /** The latest status of an order whose tracking token matches, or null. */
  currentStatus(orderId: string, token: string): Promise<StatusChange | null>;
  /** The latest status of an order placed by this customer, or null. */
  customerStatus(orderId: string, customerId: string): Promise<StatusChange | null>;
  changesAfter(orderId: string, afterId: number): Promise<StatusChange[]>;
  timeline(orderId: string, venueId: string): Promise<TimelineEntry[]>;
  myOrders(customerId: string): Promise<MyOrder[]>;
  repeat(orderId: string, customerId: string): Promise<{ items: QuoteLine[]; dropped: DroppedLine[] }>;
}

const notFound = () => new AppError('not_found', 'Order not found');

function toChange(row: RowDataPacket): StatusChange {
  return { id: Number(row['id']), status: String(row['to_status']), at: (row['created_at'] as Date).toISOString() };
}

/** The line at today's prices, or null when its choices are no longer offered. */
function repriced(variant: CatalogVariant, item: CartLine, sale: Sale): QuoteLine | null {
  try {
    return priceLine(variant, item, sale).line;
  } catch (error) {
    if (error instanceof OrderError) return null;
    throw error;
  }
}

/** Reads what the customer and the staff follow on an order: its status changes, timeline and history. */
export function createTrackingService(deps: { pool: DbPool; now?: () => Date }): TrackingService {
  const { pool } = deps;
  const now = deps.now ?? ((): Date => new Date());

  async function latest(
    orderId: string,
    column: 'tracking_token_hash' | 'customer_id',
    value: string,
  ): Promise<StatusChange | null> {
    const [orders] = await pool.query<RowDataPacket[]>(
      `SELECT status, placed_at FROM orders WHERE id = ? AND ${column} = ?`,
      [orderId, value],
    );
    const order = orders[0];
    if (order === undefined) return null;
    const [events] = await pool.query<RowDataPacket[]>(
      `SELECT id, to_status, created_at FROM order_events
        WHERE order_id = ? AND to_status IS NOT NULL ORDER BY id DESC LIMIT 1`,
      [orderId],
    );
    const last = events[0];
    if (last === undefined) {
      return { id: 0, status: String(order['status']), at: (order['placed_at'] as Date).toISOString() };
    }
    return toChange(last);
  }

  return {
    currentStatus: (orderId, token) => latest(orderId, 'tracking_token_hash', hashToken(token)),
    customerStatus: (orderId, customerId) => latest(orderId, 'customer_id', customerId),

    async changesAfter(orderId, afterId) {
      const [rows] = await pool.query<RowDataPacket[]>(
        `SELECT id, to_status, created_at FROM order_events
          WHERE order_id = ? AND id > ? AND to_status IS NOT NULL ORDER BY id`,
        [orderId, afterId],
      );
      return rows.map(toChange);
    },

    async timeline(orderId, venueId) {
      const [orders] = await pool.query<RowDataPacket[]>('SELECT id FROM orders WHERE id = ? AND venue_id = ?', [
        orderId,
        venueId,
      ]);
      if (orders.length === 0) throw notFound();
      const [rows] = await pool.query<RowDataPacket[]>(
        `SELECT type, from_status, to_status, actor_kind, staff_name, device_name, created_at
           FROM order_events WHERE order_id = ? ORDER BY id`,
        [orderId],
      );
      return rows.map((row) => ({
        type: String(row['type']),
        from_status: row['from_status'] as string | null,
        to_status: row['to_status'] as string | null,
        actor_kind: String(row['actor_kind']),
        staff_name: row['staff_name'] as string | null,
        device_name: row['device_name'] as string | null,
        at: (row['created_at'] as Date).toISOString(),
      }));
    },

    async myOrders(customerId) {
      const [rows] = await pool.query<RowDataPacket[]>(
        `SELECT o.id, o.number, o.status, o.placed_at, o.total_cents,
                GROUP_CONCAT(CONCAT(i.qty, '× ', i.name) ORDER BY i.created_at, i.id SEPARATOR ', ') AS items_summary
           FROM orders o
           LEFT JOIN order_items i ON i.order_id = o.id AND i.voided_at IS NULL
          WHERE o.customer_id = ?
          GROUP BY o.id
          ORDER BY o.placed_at DESC, o.id DESC
          LIMIT ?`,
        [customerId, MY_ORDERS_LIMIT],
      );
      return rows.map((row) => ({
        id: String(row['id']),
        number: String(row['number']),
        status: String(row['status']),
        placed_at: (row['placed_at'] as Date).toISOString(),
        total_cents: Number(row['total_cents']),
        items_summary: String(row['items_summary'] ?? ''),
      }));
    },

    async repeat(orderId, customerId) {
      const [lines] = await pool.query<RowDataPacket[]>(
        `SELECT i.id, i.variant_id, i.name, i.qty, i.note FROM order_items i
           JOIN orders o ON o.id = i.order_id
          WHERE o.id = ? AND o.customer_id = ? AND i.voided_at IS NULL
          ORDER BY i.created_at, i.id`,
        [orderId, customerId],
      );
      if (lines.length === 0) throw notFound();
      const variants = await findVariants(
        pool,
        lines.map((line) => String(line['variant_id'])),
      );
      const modifiersOf = await readLineModifiers(
        pool,
        lines.map((line) => String(line['id'])),
      );
      const sale: Sale = { channel: 'app', at: now() };
      const items: QuoteLine[] = [];
      const dropped: DroppedLine[] = [];
      for (const line of lines) {
        const variantId = String(line['variant_id']);
        const variant = variants.find((candidate) => candidate.variant_id === variantId);
        if (variant === undefined) {
          dropped.push({ variant_id: variantId, name: String(line['name']), reason: 'archived' });
        } else if (!variant.is_available) {
          dropped.push({ variant_id: variantId, name: variant.name, reason: 'sold_out' });
        } else {
          const repeated: CartLine = {
            variant_id: variantId,
            qty: Number(line['qty']),
            note: (line['note'] as string | null) ?? undefined,
            modifiers: modifiersOf(String(line['id'])).map((modifier) => modifier.id),
          };
          const item = repriced(variant, repeated, sale);
          if (item === null) dropped.push({ variant_id: variantId, name: variant.name, reason: 'modifiers_changed' });
          else items.push(item);
        }
      }
      return { items, dropped };
    },
  };
}
