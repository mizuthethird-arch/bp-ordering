import { withTransaction } from '@barpraza/service-kit';
import { BAR_PRAZA_VENUE_ID, startMysql, type MysqlHandle, type TestDatabase } from '@barpraza/testing';
import type { RowDataPacket } from 'mysql2';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createOrderSaga, SAGA_STEP_TIMEOUT_MS, type OrderSaga } from '../../src/application/order-saga.js';
import type { PaymentPort } from '../../src/ports/payment.js';
import type { StockPort } from '../../src/ports/stock.js';
import { insertOrder } from '../order-fixtures.js';

let mysql: MysqlHandle;
let db: TestDatabase;
let now: Date;
let calls: string[];
let stockAnswer: 'reserved' | 'waiting';
let paid: boolean;

const PICKUP = '2026-12-09T12:30:00.000Z';
const LINES = [{ variant_id: 'var-1', qty: 2 }];

const stock: StockPort = {
  reserve: vi.fn(async (_tx, orderId: string) => {
    calls.push(`reserve ${orderId}`);
    return stockAnswer;
  }),
  release: vi.fn(async (_tx, orderId: string) => {
    calls.push(`release stock ${orderId}`);
  }),
};
const payment: PaymentPort = {
  refund: vi.fn(async () => undefined),
  take: vi.fn(async (_tx, orderId: string) => {
    calls.push(`pay ${orderId}`);
    return paid ? 'paid' : 'failed';
  }),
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
  calls = [];
  stockAnswer = 'reserved';
  paid = true;
});

const saga = (): OrderSaga =>
  createOrderSaga({ pool: db.pool, venueId: BAR_PRAZA_VENUE_ID, stock, payment, now: () => now });

/** An order in status new holding one place of its pickup slot, as POST /orders leaves it. */
async function placedOrder(): Promise<string> {
  const id = await insertOrder(db.pool, {
    venueId: BAR_PRAZA_VENUE_ID,
    number: '1',
    date: '2026-12-09',
    placedAt: now.toISOString(),
    totalCents: 2200,
    pickupAt: PICKUP,
  });
  await db.pool.query('INSERT INTO pickup_slots (venue_id, starts_at, capacity, reserved) VALUES (?, ?, 4, 1)', [
    BAR_PRAZA_VENUE_ID,
    new Date(PICKUP),
  ]);
  return id;
}

const start = (orderId: string) => withTransaction(db.pool, (tx) => saga().start(tx, orderId, LINES));
const reply = (orderId: string, ok: boolean) =>
  withTransaction(db.pool, (tx) => saga().onStockReply(tx, { order_id: orderId, ok, missing: ok ? [] : ['var-1'] }));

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

async function outboxTypes(): Promise<string[]> {
  const [rows] = await db.pool.query<RowDataPacket[]>('SELECT type FROM outbox ORDER BY occurred_at, type');
  return rows.map((row) => String(row['type']));
}

async function cancelledPayload(): Promise<Record<string, unknown>> {
  const [rows] = await db.pool.query<RowDataPacket[]>("SELECT payload FROM outbox WHERE type = 'order.cancelled'");
  const payload = rows[0]?.['payload'];
  return (typeof payload === 'string' ? JSON.parse(payload) : payload).data as Record<string, unknown>;
}

describe('order saga', () => {
  it('happy path: reserves stock, takes payment and finishes, keeping the order and its slot', async () => {
    const id = await placedOrder();
    await start(id);
    expect(calls).toEqual([`reserve ${id}`, `pay ${id}`]);
    expect(await sagaRow(id)).toMatchObject({ step: 'done', status: 'done', stock_reserved: 1, attempts: 1 });
    expect(await order(id)).toMatchObject({ status: 'new', cancel_reason: null });
    expect(await slotReserved()).toBe(1);
    expect(await outboxTypes()).toEqual([]);
  });

  it('waits on the stock reply, then continues when inventory reserved it', async () => {
    stockAnswer = 'waiting';
    const id = await placedOrder();
    await start(id);
    expect(await sagaRow(id)).toMatchObject({ step: 'reserve_stock', status: 'running', stock_reserved: 0 });
    expect((await sagaRow(id))?.['deadline_at']).toEqual(new Date(now.getTime() + SAGA_STEP_TIMEOUT_MS));
    await reply(id, true);
    expect(calls).toEqual([`reserve ${id}`, `pay ${id}`]);
    expect(await sagaRow(id)).toMatchObject({ step: 'done', status: 'done', stock_reserved: 1 });
  });

  it('stock refused: cancels the order with stock_refused and frees the slot', async () => {
    stockAnswer = 'waiting';
    const id = await placedOrder();
    await start(id);
    await reply(id, false);
    expect(calls).toEqual([`reserve ${id}`]);
    expect(await sagaRow(id)).toMatchObject({ status: 'failed' });
    expect(await order(id)).toMatchObject({ status: 'cancelled', cancel_reason: 'stock_refused' });
    expect(await slotReserved()).toBe(0);
    expect(await outboxTypes()).toEqual(expect.arrayContaining(['order.cancelled', 'order.status_changed']));
    expect(await cancelledPayload()).toEqual({ order_id: id, reason: 'stock_refused', cancelled_by: null });
  });

  it.each(['table', 'glovo'])('stock refused for a %s order: cancels it and frees no pickup place', async (channel) => {
    stockAnswer = 'waiting';
    const id = await placedOrder();
    await db.pool.query('UPDATE orders SET channel = ? WHERE id = ?', [channel, id]);
    await start(id);
    await reply(id, false);
    expect(await order(id)).toMatchObject({ status: 'cancelled', cancel_reason: 'stock_refused' });
    expect(await slotReserved()).toBe(1);
  });

  it('payment failed: releases the stock first, then the slot, and cancels with payment_failed', async () => {
    paid = false;
    const id = await placedOrder();
    await start(id);
    expect(calls).toEqual([`reserve ${id}`, `pay ${id}`, `release stock ${id}`]);
    expect(await order(id)).toMatchObject({ status: 'cancelled', cancel_reason: 'payment_failed' });
    expect(await slotReserved()).toBe(0);
    const [events] = await db.pool.query<RowDataPacket[]>('SELECT type, to_status, actor_kind FROM order_events');
    expect(events).toEqual([{ type: 'status_changed', to_status: 'cancelled', actor_kind: 'system' }]);
  });

  it('timeout: a step past its 10 s deadline fails with saga_failed and runs the compensations', async () => {
    stockAnswer = 'waiting';
    const id = await placedOrder();
    await start(id);
    now = new Date(now.getTime() + SAGA_STEP_TIMEOUT_MS - 1);
    expect(await saga().sweep()).toBe(0);
    now = new Date(now.getTime() + 2);
    expect(await saga().sweep()).toBe(1);
    expect(await order(id)).toMatchObject({ status: 'cancelled', cancel_reason: 'saga_failed' });
    expect(await slotReserved()).toBe(0);
    expect(await saga().sweep()).toBe(0);
  });

  it('a late stock reply after the timeout gives the reserved stock back and changes nothing else', async () => {
    stockAnswer = 'waiting';
    const id = await placedOrder();
    await start(id);
    now = new Date(now.getTime() + SAGA_STEP_TIMEOUT_MS + 1);
    await saga().sweep();
    calls = [];
    await reply(id, true);
    expect(calls).toEqual([`release stock ${id}`]);
    expect(await sagaRow(id)).toMatchObject({ status: 'failed' });
    await reply(id, false);
    expect(calls).toEqual([`release stock ${id}`]);
  });

  it('a duplicate reply after the saga finished is ignored', async () => {
    stockAnswer = 'waiting';
    const id = await placedOrder();
    await start(id);
    await reply(id, true);
    await reply(id, true);
    expect(calls).toEqual([`reserve ${id}`, `pay ${id}`]);
  });

  it('a reply for an unknown order is ignored', async () => {
    await reply('00000000-0000-0000-0000-000000000000', true);
    expect(calls).toEqual([]);
  });

  it('does not cancel again an order that staff already cancelled, but still releases the stock', async () => {
    paid = false;
    const id = await placedOrder();
    await db.pool.query("UPDATE orders SET status = 'cancelled', cancel_reason = 'customer_called' WHERE id = ?", [id]);
    await db.pool.query('UPDATE pickup_slots SET reserved = 0');
    await start(id);
    expect(calls).toEqual([`reserve ${id}`, `pay ${id}`, `release stock ${id}`]);
    expect(await order(id)).toMatchObject({ status: 'cancelled', cancel_reason: 'customer_called' });
    expect(await slotReserved()).toBe(0);
    expect(await outboxTypes()).toEqual([]);
  });

  it('starting twice for one order is refused by the saga key, so steps never run twice', async () => {
    const id = await placedOrder();
    await start(id);
    await expect(start(id)).rejects.toThrow();
    expect(calls).toEqual([`reserve ${id}`, `pay ${id}`]);
  });

  it('runs the sweep on a timer until stopped', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    try {
      const sweeper = saga();
      const sweep = vi.spyOn(sweeper, 'sweep').mockResolvedValue(0);
      const onError = vi.fn();
      const timer = sweeper.startSweeper(1000, onError);
      vi.advanceTimersByTime(2500);
      expect(sweep).toHaveBeenCalledTimes(3);
      sweep.mockRejectedValueOnce(new Error('db down'));
      vi.advanceTimersByTime(1000);
      await vi.waitFor(() => expect(onError).toHaveBeenCalledWith(expect.any(Error)));
      await timer.stop();
      vi.advanceTimersByTime(5000);
      expect(sweep).toHaveBeenCalledTimes(4);
    } finally {
      vi.useRealTimers();
    }
  });
});
