import { randomUUID } from 'node:crypto';
import { AppError, createOutbox, withTransaction, type DbPool, type StaffIdentity } from '@barpraza/service-kit';
import type { PoolConnection, RowDataPacket } from 'mysql2/promise';
import { businessDate } from '../domain/business-clock.js';
import { OrderError } from '../domain/order-state.js';
import type { CatalogDish } from '../infrastructure/catalog-client.js';
import { readLineModifiers, saveLineModifiers } from '../infrastructure/order-item-modifiers.repository.js';
import { saveLineVatRates } from '../infrastructure/order-vat.repository.js';
import { nextNumber } from '../infrastructure/order-counters.js';
import type { ActorNames } from './order-moves.service.js';
import { createLinePricer, refuseOutOfHours, type CartLine, type QuoteLine } from './price-lines.js';

const KITCHEN = 'kitchen';

export interface OpenTicketInput {
  channel: 'bar' | 'table' | 'phone';
  table_id?: string | undefined;
  customer_name?: string | undefined;
}

export interface LineChange {
  version: number;
  qty?: number | undefined;
  note?: string | null | undefined;
}

export interface VoidInput {
  version: number;
  reason?: string | undefined;
}

export interface TicketLine extends QuoteLine {
  id: string;
  station: string | null;
  version: number;
  sent_at: string | null;
  served_at: string | null;
  voided_at: string | null;
}

export interface Ticket {
  id: string;
  number: string;
  status: string;
  channel: string;
  table_id: string | null;
  customer_name: string | null;
  placed_at: string;
  total_cents: number;
  lines: TicketLine[];
}

export interface TicketsService {
  /** The open tickets of the staff member's venue for today's business date, newest first, with their lines. */
  listOpen(staff: StaffIdentity): Promise<Ticket[]>;
  /** Opens a ticket inside the caller's transaction, so the idempotency key is saved with it. */
  open(tx: PoolConnection, input: OpenTicketInput, staff: StaffIdentity, names: ActorNames): Promise<Ticket>;
  /** Adds priced lines inside the caller's transaction, so the idempotency key is saved with them. */
  addItems(tx: PoolConnection, orderId: string, items: CartLine[], staff: StaffIdentity): Promise<Ticket>;
  editItem(orderId: string, itemId: string, change: LineChange, staff: StaffIdentity): Promise<Ticket>;
  voidItem(orderId: string, itemId: string, input: VoidInput, staff: StaffIdentity, names: ActorNames): Promise<Ticket>;
  sendToKitchen(orderId: string, staff: StaffIdentity, names: ActorNames): Promise<Ticket>;
  markServed(orderId: string, itemId: string, staff: StaffIdentity): Promise<Ticket>;
}

export interface TicketsDeps {
  pool: DbPool;
  readMenu: () => Promise<CatalogDish[]>;
  /** Reads the label of a table for the kitchen, or null when it cannot be read. */
  readTableLabel: (tableId: string) => Promise<string | null>;
  now?: () => Date;
}

const iso = (value: unknown): string | null => (value === null ? null : (value as Date).toISOString());

const notFound = () => new OrderError(404, 'not_found', 'Order not found');
const lineNotFound = () => new OrderError(404, 'not_found', 'Line not found');

async function readTicket(db: PoolConnection, orderId: string): Promise<Ticket> {
  const [rows] = await db.query<RowDataPacket[]>(
    `SELECT id, number, status, channel, table_id, customer_name, placed_at, total_cents FROM orders WHERE id = ?`,
    [orderId],
  );
  const row = rows[0] as RowDataPacket;
  const [lines] = await db.query<RowDataPacket[]>(
    `SELECT id, variant_id, name, qty, price_cents, note, station, version, sent_at, served_at, voided_at
       FROM order_items WHERE order_id = ? ORDER BY seq`,
    [orderId],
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
    table_id: row['table_id'] as string | null,
    customer_name: row['customer_name'] as string | null,
    placed_at: (row['placed_at'] as Date).toISOString(),
    total_cents: Number(row['total_cents']),
    lines: lines.map((line) => ({
      id: String(line['id']),
      variant_id: String(line['variant_id']),
      name: String(line['name']),
      qty: Number(line['qty']),
      unit_price_cents: Number(line['price_cents']),
      line_cents: Number(line['price_cents']) * Number(line['qty']),
      note: line['note'] as string | null,
      modifiers: modifiersOf(String(line['id'])),
      station: line['station'] as string | null,
      version: Number(line['version']),
      sent_at: iso(line['sent_at']),
      served_at: iso(line['served_at']),
      voided_at: iso(line['voided_at']),
    })),
  };
}

/** The product of each variant, so the kitchen can route the line to its station. */
async function readProductIds(db: PoolConnection, lines: TicketLine[]): Promise<Map<string, string>> {
  const [rows] = await db.query<RowDataPacket[]>(
    'SELECT variant_id, product_id FROM catalog_variants WHERE variant_id IN (?)',
    [lines.map((line) => line.variant_id)],
  );
  return new Map(rows.map((row) => [String(row['variant_id']), String(row['product_id'])]));
}

/** Locks the ticket row and answers its channel; only an open ticket of the staff member's venue can change. */
async function lockOpenTicket(tx: PoolConnection, orderId: string, venueId: string): Promise<string> {
  const [rows] = await tx.query<RowDataPacket[]>(
    'SELECT status, channel FROM orders WHERE id = ? AND venue_id = ? FOR UPDATE',
    [orderId, venueId],
  );
  const order = rows[0];
  if (order === undefined) throw notFound();
  if (order['status'] !== 'open') throw new OrderError(409, 'ticket_closed', 'The ticket is not open');
  return String(order['channel']);
}

/** Reads one line of the ticket that is not voided, under a row lock. */
async function lockLine(tx: PoolConnection, orderId: string, itemId: string): Promise<RowDataPacket> {
  const [rows] = await tx.query<RowDataPacket[]>(
    'SELECT version, sent_at FROM order_items WHERE id = ? AND order_id = ? AND voided_at IS NULL FOR UPDATE',
    [itemId, orderId],
  );
  const line = rows[0];
  if (line === undefined) throw lineNotFound();
  return line;
}

function checkVersion(line: RowDataPacket, version: number): void {
  if (Number(line['version']) !== version) {
    throw new OrderError(409, 'stale_version', 'Someone changed the line first');
  }
}

/** Keeps orders.subtotal_cents and total_cents equal to the sum of the lines that are not voided. */
async function updateTotal(tx: PoolConnection, orderId: string): Promise<void> {
  await tx.query(
    `UPDATE orders SET subtotal_cents = (
        SELECT COALESCE(SUM(price_cents * qty), 0) FROM order_items WHERE order_id = ? AND voided_at IS NULL
      ) WHERE id = ?`,
    [orderId, orderId],
  );
  await tx.query('UPDATE orders SET total_cents = subtotal_cents WHERE id = ?', [orderId]);
}

async function recordEvent(
  tx: PoolConnection,
  orderId: string,
  type: string,
  staff: StaffIdentity,
  names: ActorNames,
  at: Date,
) {
  await tx.query(
    `INSERT INTO order_events (order_id, type, actor_kind, staff_id, staff_name, device_name, created_at)
     VALUES (?, ?, 'staff', ?, ?, ?, ?)`,
    [orderId, type, staff.userId, names.staffName, names.deviceName, at],
  );
}

/** Staff order taking: bar, table and phone tickets, their lines, the kitchen and served marks. */
export function createTicketsService(deps: TicketsDeps): TicketsService {
  const { pool } = deps;
  const now = deps.now ?? ((): Date => new Date());

  const priceLines = createLinePricer({ pool, readMenu: deps.readMenu });

  async function tableLabelOf(orderId: string): Promise<string | null> {
    const [rows] = await pool.query<RowDataPacket[]>('SELECT table_id FROM orders WHERE id = ?', [orderId]);
    const tableId = rows[0]?.['table_id'] as string | null | undefined;
    return tableId ? deps.readTableLabel(tableId) : null;
  }

  return {
    listOpen: (staff) =>
      withTransaction(pool, async (tx) => {
        const [rows] = await tx.query<RowDataPacket[]>(
          `SELECT id FROM orders WHERE venue_id = ? AND business_date = ? AND status = 'open'
            ORDER BY placed_at DESC, CAST(number AS UNSIGNED) DESC`,
          [staff.venueId, businessDate(now())],
        );
        return Promise.all(rows.map((row) => readTicket(tx, String(row['id']))));
      }),

    async open(tx, input, staff, names) {
      const id = randomUUID();
      const at = now();
      const date = businessDate(at);
      const number = await nextNumber(tx, staff.venueId, date);
      await tx.query(
        `INSERT INTO orders
           (id, venue_id, number, business_date, channel, status, customer_name, table_id,
            subtotal_cents, total_cents, taken_by, placed_at)
         VALUES (?, ?, ?, ?, ?, 'open', ?, ?, 0, 0, ?, ?)`,
        [
          id,
          staff.venueId,
          String(number),
          date,
          input.channel,
          input.customer_name ?? null,
          input.table_id ?? null,
          staff.userId,
          at,
        ],
      );
      await tx.query(
        `INSERT INTO order_events (order_id, type, to_status, actor_kind, staff_id, staff_name, device_name, created_at)
         VALUES (?, 'created', 'open', 'staff', ?, ?, ?, ?)`,
        [id, staff.userId, names.staffName, names.deviceName, at],
      );
      return readTicket(tx, id);
    },

    async addItems(tx, orderId, items, staff) {
      const channel = await lockOpenTicket(tx, orderId, staff.venueId);
      const at = now();
      const priced = await priceLines(items, { channel, at });
      refuseOutOfHours(priced, at);
      const lines = priced.map((item) => ({ ...item.line, id: randomUUID() }));
      for (const line of lines) {
        await tx.query(
          `INSERT INTO order_items (id, order_id, variant_id, name, price_cents, qty, note, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
          [line.id, orderId, line.variant_id, line.name, line.unit_price_cents, line.qty, line.note, at],
        );
      }
      await saveLineModifiers(tx, lines);
      await saveLineVatRates(
        tx,
        lines.map((line) => line.id),
      );
      await updateTotal(tx, orderId);
      return readTicket(tx, orderId);
    },

    editItem: (orderId, itemId, change, staff) =>
      withTransaction(pool, async (tx) => {
        await lockOpenTicket(tx, orderId, staff.venueId);
        const line = await lockLine(tx, orderId, itemId);
        if (line['sent_at'] !== null) throw new OrderError(409, 'line_sent', 'The line is already in the kitchen');
        checkVersion(line, change.version);
        await tx.query(
          `UPDATE order_items SET qty = COALESCE(?, qty), note = IF(?, ?, note), version = version + 1 WHERE id = ?`,
          [change.qty ?? null, change.note !== undefined, change.note ?? null, itemId],
        );
        await updateTotal(tx, orderId);
        return readTicket(tx, orderId);
      }),

    voidItem: (orderId, itemId, input, staff, names) =>
      withTransaction(pool, async (tx) => {
        await lockOpenTicket(tx, orderId, staff.venueId);
        const line = await lockLine(tx, orderId, itemId);
        checkVersion(line, input.version);
        if (line['sent_at'] === null) {
          await tx.query('DELETE FROM order_items WHERE id = ?', [itemId]);
        } else {
          if (!staff.permissions.includes('orders.cancel')) {
            throw new AppError('forbidden', 'Voiding a sent line needs orders.cancel');
          }
          if (input.reason === undefined) throw new OrderError(422, 'reason_required', 'A sent line needs a reason');
          const at = now();
          await tx.query('UPDATE order_items SET voided_at = ?, version = version + 1 WHERE id = ?', [at, itemId]);
          await recordEvent(tx, orderId, 'line_voided', staff, names, at);
        }
        await updateTotal(tx, orderId);
        return readTicket(tx, orderId);
      }),

    async sendToKitchen(orderId, staff, names) {
      const tableLabel = await tableLabelOf(orderId);
      return withTransaction(pool, async (tx) => {
        await lockOpenTicket(tx, orderId, staff.venueId);
        const [rows] = await tx.query<RowDataPacket[]>(
          `SELECT id FROM order_items WHERE order_id = ? AND sent_at IS NULL AND voided_at IS NULL
            ORDER BY seq FOR UPDATE`,
          [orderId],
        );
        if (rows.length === 0) throw new OrderError(409, 'nothing_to_send', 'There is no new line to send');
        const itemIds = rows.map((row) => String(row['id']));
        const at = now();
        await tx.query('UPDATE order_items SET sent_at = ?, station = ? WHERE id IN (?)', [at, KITCHEN, itemIds]);
        await recordEvent(tx, orderId, 'items_sent', staff, names, at);
        const outbox = createOutbox({ producer: 'ordering', venueId: staff.venueId });
        const ticket = await readTicket(tx, orderId);
        const productOf = await readProductIds(tx, ticket.lines);
        await outbox.enqueue(tx, 'order.items_sent', {
          order_id: orderId,
          item_ids: itemIds,
          station: KITCHEN,
          ticket: {
            number: ticket.number,
            channel: ticket.channel as OpenTicketInput['channel'],
            table_label: tableLabel,
            items: ticket.lines
              .filter(({ id }) => itemIds.includes(id))
              .map(({ id, variant_id: variantId, name, qty, note, modifiers }) => ({
                id,
                name,
                qty,
                note,
                ...(productOf.has(variantId) && { product_id: productOf.get(variantId) }),
                ...(modifiers.length > 0 && { modifiers: modifiers.map((modifier) => modifier.name) }),
              })),
          },
        });
        return ticket;
      });
    },

    markServed: (orderId, itemId, staff) =>
      withTransaction(pool, async (tx) => {
        const [rows] = await tx.query<RowDataPacket[]>('SELECT 1 FROM orders WHERE id = ? AND venue_id = ?', [
          orderId,
          staff.venueId,
        ]);
        if (rows.length === 0) throw notFound();
        const line = await lockLine(tx, orderId, itemId);
        if (line['sent_at'] === null)
          throw new OrderError(409, 'line_not_sent', 'The line has not gone to the kitchen');
        await tx.query('UPDATE order_items SET served_at = ? WHERE id = ? AND served_at IS NULL', [now(), itemId]);
        return readTicket(tx, orderId);
      }),
  };
}
