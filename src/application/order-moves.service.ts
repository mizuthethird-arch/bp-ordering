import { createOutbox, withTransaction, type DbPool, type StaffIdentity } from '@barpraza/service-kit';
import type { PoolConnection, RowDataPacket } from 'mysql2/promise';
import { usesSlot } from '../domain/order-channel.js';
import { canMove, OrderError } from '../domain/order-state.js';
import type { StockPort } from '../ports/stock.js';
import { readLineModifiers } from '../infrastructure/order-item-modifiers.repository.js';
import { readVatTotals } from '../infrastructure/order-vat.repository.js';
import { hashToken } from './checkout.service.js';
import type { QuoteLine } from './price-lines.js';
import { sendTicketSettled } from './ticket-settled.js';

export interface OrderDetail {
  id: string;
  number: string;
  status: string;
  channel: string;
  customer_name: string | null;
  pickup_at: string | null;
  placed_at: string;
  total_cents: number;
  items: QuoteLine[];
}

/** The staff and device names to keep with a change, as they are at that moment. */
export interface ActorNames {
  staffName: string | null;
  deviceName: string | null;
}

const NO_NAMES: ActorNames = { staffName: null, deviceName: null };

export interface OrderMovesService {
  byToken(orderId: string, token: string): Promise<OrderDetail>;
  forStaff(orderId: string, venueId: string): Promise<OrderDetail>;
  forCustomer(orderId: string, customerId: string): Promise<OrderDetail>;
  move(orderId: string, to: string, staff: StaffIdentity, names?: ActorNames): Promise<OrderDetail>;
  cancel(orderId: string, reason: string, staff: StaffIdentity, names?: ActorNames): Promise<OrderDetail>;
}

const STAMP: Record<string, string> = { ready: 'ready_at', collected: 'collected_at', cancelled: 'cancelled_at' };

const notFound = () => new OrderError(404, 'not_found', 'Order not found');

type Db = DbPool | PoolConnection;

async function detail(db: Db, where: string, params: string[]): Promise<OrderDetail> {
  const [rows] = await db.query<RowDataPacket[]>(
    `SELECT id, number, status, channel, customer_name, pickup_at, placed_at, total_cents FROM orders WHERE ${where}`,
    params,
  );
  const row = rows[0];
  if (row === undefined) throw notFound();
  const [lines] = await db.query<RowDataPacket[]>(
    `SELECT id, variant_id, name, qty, price_cents, note FROM order_items
      WHERE order_id = ? AND voided_at IS NULL ORDER BY created_at, id`,
    [row['id']],
  );
  const modifiersOf = await readLineModifiers(
    db,
    lines.map((line) => String(line['id'])),
  );
  return {
    id: String(row['id']),
    number: String(row['number']),
    status: String(row['status']),
    channel: String(row['channel']),
    customer_name: row['customer_name'] as string | null,
    pickup_at: row['pickup_at'] === null ? null : (row['pickup_at'] as Date).toISOString(),
    placed_at: (row['placed_at'] as Date).toISOString(),
    total_cents: Number(row['total_cents']),
    items: lines.map((line) => ({
      variant_id: String(line['variant_id']),
      name: String(line['name']),
      qty: Number(line['qty']),
      unit_price_cents: Number(line['price_cents']),
      line_cents: Number(line['price_cents']) * Number(line['qty']),
      note: line['note'] as string | null,
      modifiers: modifiersOf(String(line['id'])),
    })),
  };
}

/** A ticket with lines in the kitchen, neither served nor voided, cannot be closed. */
async function refusePendingLines(tx: PoolConnection, orderId: string): Promise<void> {
  const [rows] = await tx.query<RowDataPacket[]>(
    `SELECT 1 FROM order_items
      WHERE order_id = ? AND sent_at IS NOT NULL AND served_at IS NULL AND voided_at IS NULL LIMIT 1`,
    [orderId],
  );
  if (rows.length > 0) throw new OrderError(409, 'lines_pending', 'Some lines are still in the kitchen');
}

/** Reads one order and moves it through the state machine, one outbox event per change. */
export function createOrderMovesService(deps: {
  pool: DbPool;
  now?: () => Date;
  stock?: StockPort;
}): OrderMovesService {
  const { pool } = deps;
  const now = deps.now ?? ((): Date => new Date());

  async function change(
    orderId: string,
    to: string,
    staff: StaffIdentity,
    reason: string | null,
    names: ActorNames,
  ): Promise<OrderDetail> {
    return withTransaction(pool, async (tx) => {
      const [rows] = await tx.query<RowDataPacket[]>(
        'SELECT status, channel, pickup_at, total_cents, customer_id FROM orders WHERE id = ? AND venue_id = ? FOR UPDATE',
        [orderId, staff.venueId],
      );
      const order = rows[0];
      if (order === undefined) throw notFound();
      const from = String(order['status']);
      if (!canMove(from, to)) {
        throw new OrderError(409, 'invalid_transition', `Cannot move the order from ${from} to ${to}`, { from, to });
      }
      if (to === 'paid') await refusePendingLines(tx, orderId);
      const at = now();
      const stamp = STAMP[to];
      await tx.query(
        `UPDATE orders SET status = ?${stamp ? `, ${stamp} = ?` : ''}${reason === null ? '' : ', cancel_reason = ?, cancelled_by = ?'}
          WHERE id = ?`,
        [to, ...(stamp ? [at] : []), ...(reason === null ? [] : [reason, staff.userId]), orderId],
      );
      await tx.query(
        `INSERT INTO order_events
           (order_id, type, from_status, to_status, actor_kind, staff_id, staff_name, device_name, created_at)
         VALUES (?, 'status_changed', ?, ?, 'staff', ?, ?, ?, ?)`,
        [orderId, from, to, staff.userId, names.staffName, names.deviceName, at],
      );
      const outbox = createOutbox({ producer: 'ordering', venueId: staff.venueId });
      if (to === 'cancelled') {
        if (order['pickup_at'] !== null && usesSlot(String(order['channel']))) {
          await tx.query(
            'UPDATE pickup_slots SET reserved = reserved - 1 WHERE venue_id = ? AND starts_at = ? AND reserved > 0',
            [staff.venueId, order['pickup_at']],
          );
        }
        await outbox.enqueue(tx, 'order.cancelled', { order_id: orderId, reason, cancelled_by: staff.userId });
        await deps.stock?.release(tx, orderId);
      }
      if (to === 'collected') {
        await outbox.enqueue(tx, 'order.collected', {
          order_id: orderId,
          customer_id: order['customer_id'] as string | null,
          total_cents: Number(order['total_cents']),
          vat_lines: await readVatTotals(tx, orderId, Number(order['total_cents'])),
        });
      }
      await outbox.enqueue(tx, 'order.status_changed', { order_id: orderId, from, to, actor_kind: 'staff' });
      if (to === 'paid') await sendTicketSettled(tx, orderId, staff.venueId);
      return detail(tx, 'id = ?', [orderId]);
    });
  }

  return {
    byToken: (orderId, token) => detail(pool, 'id = ? AND tracking_token_hash = ?', [orderId, hashToken(token)]),
    forStaff: (orderId, venueId) => detail(pool, 'id = ? AND venue_id = ?', [orderId, venueId]),
    forCustomer: (orderId, customerId) => detail(pool, 'id = ? AND customer_id = ?', [orderId, customerId]),
    move: (orderId, to, staff, names = NO_NAMES) => change(orderId, to, staff, null, names),
    cancel: (orderId, reason, staff, names = NO_NAMES) => change(orderId, 'cancelled', staff, reason, names),
  };
}
