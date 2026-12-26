import { randomUUID } from 'node:crypto';
import { withTransaction } from '@barpraza/service-kit';
import { BAR_PRAZA_VENUE_ID, startMysql, type MysqlHandle, type TestDatabase } from '@barpraza/testing';
import type { RowDataPacket } from 'mysql2';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createOrderMovesService } from '../src/application/order-moves.service.js';
import { createOrderPayments, type PaymentEvent } from '../src/application/order-payments.service.js';
import { clearOrders, insertLine, insertOrder, type OrderSeed } from './order-fixtures.js';

const STAFF = { userId: 'staff-1', venueId: BAR_PRAZA_VENUE_ID, role: 'owner', permissions: [] };
/** Placed late on the 20th, closed the next morning: the bill belongs to the 20th. */
const DAY = '2026-11-20';
const PLACED = '2026-11-20T23:30:00.000Z';
const now = () => new Date('2026-11-21T10:00:00.000Z');

let mysql: MysqlHandle;
let db: TestDatabase;

beforeAll(async () => {
  mysql = await startMysql();
  db = await mysql.createDatabase({ migrationsDir: 'migrations' });
});
afterAll(async () => {
  await db.drop();
  await mysql.stop();
});
beforeEach(async () => {
  await clearOrders(db.pool, [BAR_PRAZA_VENUE_ID]);
  await db.pool.query('DELETE FROM outbox');
});

const bill = (seed: Partial<OrderSeed> = {}) =>
  insertOrder(db.pool, {
    venueId: BAR_PRAZA_VENUE_ID,
    number: '12',
    date: DAY,
    placedAt: PLACED,
    totalCents: 1850,
    channel: 'table',
    status: 'open',
    customerName: 'Ana',
    ...seed,
  });

const envelope = (type: PaymentEvent['type'], data: unknown) =>
  ({
    id: randomUUID(),
    type,
    occurred_at: now().toISOString(),
    producer: 'payments',
    venue_id: BAR_PRAZA_VENUE_ID,
    data,
  }) as PaymentEvent;
const payment = (orderId: string, cents: number, paymentId: string = randomUUID()) =>
  envelope('payment.succeeded', { payment_id: paymentId, order_id: orderId, method: 'cash', amount_cents: cents });
const refund = (orderId: string, cents: number, paymentId: string) =>
  envelope('payment.refunded', {
    refund_id: randomUUID(),
    payment_id: paymentId,
    order_id: orderId,
    method: 'cash',
    amount_cents: cents,
  });
const comp = (orderId: string, cents: number) =>
  envelope('payment.comped', {
    comp_id: randomUUID(),
    order_id: orderId,
    kind: 'amount',
    amount_cents: cents,
    reason: 'invitación',
    settled: false,
  });

const apply = (event: PaymentEvent) => withTransaction(db.pool, (tx) => createOrderPayments({ now }).apply(tx, event));
const move = (orderId: string, to: string) => createOrderMovesService({ pool: db.pool, now }).move(orderId, to, STAFF);

/** The two ways a bill of 18.50 is closed. */
const close = {
  payment: (orderId: string) => apply(payment(orderId, 1850)),
  staff: (orderId: string) => move(orderId, 'paid'),
};

async function statusOf(orderId: string): Promise<unknown> {
  const [rows] = await db.pool.query<RowDataPacket[]>('SELECT status FROM orders WHERE id = ?', [orderId]);
  return rows[0]?.['status'];
}

async function variantOf(lineId: string): Promise<string> {
  const [rows] = await db.pool.query<RowDataPacket[]>('SELECT variant_id FROM order_items WHERE id = ?', [lineId]);
  return String(rows[0]?.['variant_id']);
}

async function sent(type: string): Promise<Record<string, unknown>[]> {
  const [rows] = await db.pool.query<RowDataPacket[]>('SELECT payload FROM outbox WHERE type = ?', [type]);
  return rows.map((row) => (row['payload'] as { data: Record<string, unknown> }).data);
}
const settled = () => sent('ticket.settled');

describe('closing a bill sends ticket.settled', () => {
  it.each([
    ['payment', 'table'],
    ['payment', 'bar'],
    ['staff', 'table'],
    ['staff', 'phone'],
  ] as const)('once with the whole bill, closed by %s on the channel %s', async (way, channel) => {
    const id = await bill({ channel });
    const pulpo = await insertLine(db.pool, id, { name: 'Pulpo', qty: 2 });
    await insertLine(db.pool, id, { name: 'Tortilla', qty: 1, voided: true });
    await close[way](id);
    expect(await settled()).toEqual([
      {
        order_id: id,
        number: 12,
        channel,
        business_date: DAY,
        total_cents: 1850,
        placed_at: PLACED,
        items: [{ variant_id: await variantOf(pulpo), name: 'Pulpo', qty: 2 }],
      },
    ]);
    expect(await sent('order.status_changed')).toMatchObject([{ order_id: id, from: 'open', to: 'paid' }]);
  });

  it('not while it is partly paid, and never a second time', async () => {
    const id = await bill();
    await apply(payment(id, 1000));
    expect(await settled()).toEqual([]);
    const last = payment(id, 850, 'pay-last');
    await apply(last);
    await apply(last);
    await apply(payment(id, 50));
    await apply(comp(id, 100));
    await apply(refund(id, 850, 'pay-last'));
    expect(await settled()).toHaveLength(1);
  });

  it('for a bill of 0 euros', async () => {
    const id = await bill({ totalCents: 0 });
    await insertLine(db.pool, id, { name: 'Tapa', qty: 1, priceCents: 0 });
    await close.staff(id);
    expect(await settled()).toMatchObject([{ order_id: id, total_cents: 0, items: [{ name: 'Tapa', qty: 1 }] }]);
  });

  it('for a bill without lines that is comped in full', async () => {
    const id = await bill();
    await apply(comp(id, 1850));
    expect(await statusOf(id)).toBe('paid');
    expect(await settled()).toMatchObject([{ order_id: id, total_cents: 1850, items: [] }]);
  });

  it.each([
    ['payment', 'B-12', 12],
    ['payment', 'demo', 0],
    ['staff', 'B-12', 12],
    ['staff', 'demo', 0],
  ] as const)('closed by %s with the number %s as %i', async (way, number, digits) => {
    const id = await bill({ number });
    await close[way](id);
    expect(await statusOf(id)).toBe('paid');
    expect(await settled()).toMatchObject([{ order_id: id, number: digits }]);
  });
});

describe('no ticket.settled', () => {
  /** An order by QR has the channel table too, but it starts as new and order.created announced it. */
  it.each(['app', 'table', 'glovo'])('for an order of the channel %s that was announced', async (channel) => {
    const id = await bill({ channel, status: 'new' });
    await close.payment(id);
    for (const to of ['preparing', 'ready', 'collected']) await move(id, to);
    expect(await statusOf(id)).toBe('collected');
    expect(await settled()).toEqual([]);
  });

  it.each(['payment', 'staff'] as const)('for a demo order closed by %s', async (way) => {
    const id = await bill({ isDemo: true });
    await close[way](id);
    expect(await statusOf(id)).toBe('paid');
    expect(await settled()).toEqual([]);
  });

  it('when the transaction that closes the bill fails afterwards', async () => {
    const id = await bill();
    const closing = withTransaction(db.pool, async (tx) => {
      await createOrderPayments({ now }).apply(tx, payment(id, 1850));
      const [rows] = await tx.query<RowDataPacket[]>('SELECT status FROM orders WHERE id = ?', [id]);
      expect(rows[0]?.['status']).toBe('paid');
      throw new Error('failed after closing');
    });
    await expect(closing).rejects.toThrow('failed after closing');
    expect(await statusOf(id)).toBe('open');
    expect(await settled()).toEqual([]);
  });
});
