import { withTransaction } from '@barpraza/service-kit';
import { BAR_PRAZA_VENUE_ID, startMysql, type MysqlHandle, type TestDatabase } from '@barpraza/testing';
import type { RowDataPacket } from 'mysql2';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createOrderSaga, type OrderSaga, type PaymentReply } from '../../src/application/order-saga.js';
import { createPaymentRequests } from '../../src/infrastructure/payment-adapters.js';
import type { StockPort } from '../../src/ports/stock.js';
import { insertOrder } from '../order-fixtures.js';

const TIMEOUT_MS = 900_000;
const PICKUP = '2026-12-09T12:30:00.000Z';
const LINES = [{ variant_id: 'var-1', qty: 2 }];

let mysql: MysqlHandle;
let db: TestDatabase;
let now: Date;
let released: string[];
let number = 0;

const stock: StockPort = {
  reserve: () => Promise.resolve('reserved'),
  release: async (_tx, orderId) => {
    released.push(orderId);
  },
};

beforeAll(async () => {
  mysql = await startMysql();
  db = await mysql.createDatabase({ migrationsDir: 'migrations' });
});
afterAll(async () => {
  await db.drop();
  await mysql.stop();
});
beforeEach(async () => {
  for (const table of ['order_sagas', 'order_events', 'orders', 'pickup_slots', 'outbox']) {
    await db.pool.query(`DELETE FROM ${table}`);
  }
  now = new Date('2026-12-09T12:00:00.000Z');
  released = [];
});

const saga = (): OrderSaga =>
  createOrderSaga({
    pool: db.pool,
    venueId: BAR_PRAZA_VENUE_ID,
    stock,
    payment: createPaymentRequests({ venueId: BAR_PRAZA_VENUE_ID }),
    onlinePaymentTimeoutMs: TIMEOUT_MS,
    now: () => now,
  });

async function onlineOrder(mode = 'online'): Promise<string> {
  const id = await insertOrder(db.pool, {
    venueId: BAR_PRAZA_VENUE_ID,
    number: String(++number),
    date: '2026-12-09',
    placedAt: now.toISOString(),
    totalCents: 2200,
    pickupAt: PICKUP,
  });
  await db.pool.query('UPDATE orders SET payment_mode = ? WHERE id = ?', [mode, id]);
  await db.pool.query(
    'INSERT INTO pickup_slots (venue_id, starts_at, capacity, reserved) VALUES (?, ?, 4, 1) ON DUPLICATE KEY UPDATE reserved = reserved + 1',
    [BAR_PRAZA_VENUE_ID, new Date(PICKUP)],
  );
  await withTransaction(db.pool, (tx) => saga().start(tx, id, LINES));
  return id;
}

const reply = (data: PaymentReply) => withTransaction(db.pool, (tx) => saga().onPaymentReply(tx, data));
const succeeded = (orderId: string): PaymentReply => ({
  order_id: orderId,
  ok: true,
  payment_id: 'pay-1',
  amount_cents: 2200,
});
const failed = (orderId: string): PaymentReply => ({
  order_id: orderId,
  ok: false,
  payment_id: 'ses-1',
  amount_cents: 0,
});

async function sagaRow(orderId: string): Promise<RowDataPacket | undefined> {
  const [rows] = await db.pool.query<RowDataPacket[]>('SELECT * FROM order_sagas WHERE order_id = ?', [orderId]);
  return rows[0];
}

async function order(orderId: string): Promise<RowDataPacket> {
  const [rows] = await db.pool.query<RowDataPacket[]>('SELECT status, cancel_reason FROM orders WHERE id = ?', [
    orderId,
  ]);
  return rows[0] as RowDataPacket;
}

async function slotReserved(): Promise<number> {
  const [rows] = await db.pool.query<RowDataPacket[]>('SELECT reserved FROM pickup_slots');
  return Number(rows[0]?.['reserved']);
}

async function outbox(): Promise<Array<{ type: string; data: Record<string, unknown> }>> {
  const [rows] = await db.pool.query<RowDataPacket[]>('SELECT payload FROM outbox ORDER BY occurred_at, type');
  return rows.map((row) => {
    const payload = typeof row['payload'] === 'string' ? JSON.parse(row['payload']) : row['payload'];
    return { type: payload.type, data: payload.data };
  });
}

const types = async () => (await outbox()).map((entry) => entry.type);

describe('order saga, online payment step', () => {
  it('asks payments for a session of the order total and waits in awaiting_payment until the deadline', async () => {
    const id = await onlineOrder();
    expect(await sagaRow(id)).toMatchObject({ step: 'awaiting_payment', status: 'running', stock_reserved: 1 });
    expect((await sagaRow(id))?.['deadline_at']).toEqual(new Date(now.getTime() + TIMEOUT_MS));
    expect(await outbox()).toEqual([{ type: 'payment.requested', data: { order_id: id, amount_cents: 2200 } }]);
    expect(await order(id)).toMatchObject({ status: 'new' });
  });

  it('payment.succeeded confirms the order and keeps its stock and slot', async () => {
    const id = await onlineOrder();
    await reply(succeeded(id));
    expect(await sagaRow(id)).toMatchObject({ step: 'done', status: 'done' });
    expect(await order(id)).toMatchObject({ status: 'new', cancel_reason: null });
    expect(await slotReserved()).toBe(1);
    expect(released).toEqual([]);
  });

  it('payment.failed releases stock and slot and cancels with payment_failed', async () => {
    const id = await onlineOrder();
    await reply(failed(id));
    expect(await sagaRow(id)).toMatchObject({ status: 'failed' });
    expect(await order(id)).toMatchObject({ status: 'cancelled', cancel_reason: 'payment_failed' });
    expect(await slotReserved()).toBe(0);
    expect(released).toEqual([id]);
    expect(await types()).toEqual(expect.arrayContaining(['order.cancelled', 'order.status_changed']));
  });

  it('no payment before ONLINE_PAYMENT_TIMEOUT_SECONDS cancels with payment_timeout', async () => {
    const id = await onlineOrder();
    now = new Date(now.getTime() + TIMEOUT_MS - 1);
    expect(await saga().sweep()).toBe(0);
    now = new Date(now.getTime() + 2);
    expect(await saga().sweep()).toBe(1);
    expect(await order(id)).toMatchObject({ status: 'cancelled', cancel_reason: 'payment_timeout' });
    expect(await slotReserved()).toBe(0);
    expect(released).toEqual([id]);
  });

  it('a payment that succeeds after the timeout is refunded in full automatically', async () => {
    const id = await onlineOrder();
    now = new Date(now.getTime() + TIMEOUT_MS + 1);
    await saga().sweep();
    await reply(succeeded(id));
    const refunds = (await outbox()).filter((entry) => entry.type === 'payment.refund_requested');
    expect(refunds).toEqual([
      {
        type: 'payment.refund_requested',
        data: { order_id: id, payment_id: 'pay-1', amount_cents: 2200, reason: 'payment_after_cancel' },
      },
    ]);
    expect(await order(id)).toMatchObject({ status: 'cancelled', cancel_reason: 'payment_timeout' });
  });

  it('duplicate and late events change nothing more', async () => {
    const id = await onlineOrder();
    await reply(succeeded(id));
    await reply(succeeded(id));
    await reply(failed(id));
    expect(await sagaRow(id)).toMatchObject({ status: 'done' });
    expect(await order(id)).toMatchObject({ status: 'new' });

    const other = await onlineOrder();
    await reply(failed(other));
    await reply(failed(other));
    expect(released).toEqual([other]);
    expect((await types()).filter((type) => type === 'order.cancelled')).toHaveLength(1);
  });

  it('ignores payment events of an unknown order and of a pay-at-pickup order', async () => {
    await reply(succeeded('00000000-0000-0000-0000-000000000000'));
    const id = await onlineOrder('at_pickup');
    expect(await sagaRow(id)).toMatchObject({ status: 'done' });
    await reply(failed(id));
    expect(await order(id)).toMatchObject({ status: 'new' });
    expect(await types()).toEqual([]);
  });

  it('pay-at-pickup still finishes at once without asking payments', async () => {
    const id = await onlineOrder('at_pickup');
    expect(await sagaRow(id)).toMatchObject({ step: 'done', status: 'done' });
    expect(await outbox()).toEqual([]);
  });
});
