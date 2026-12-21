import { createBroker, createOutbox, createRelay, withTransaction, type Broker } from '@barpraza/service-kit';
import {
  BAR_PRAZA_VENUE_ID,
  startMysql,
  startRabbit,
  type MysqlHandle,
  type RabbitHandle,
  type TestDatabase,
} from '@barpraza/testing';
import type { RowDataPacket } from 'mysql2';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createOrderPayments } from '../src/application/order-payments.service.js';
import { consumePayments } from '../src/consumers/payments.js';
import { insertOrder } from './order-fixtures.js';

let mysql: MysqlHandle;
let rabbit: RabbitHandle;
let db: TestDatabase;
let broker: Broker;

beforeAll(async () => {
  mysql = await startMysql();
  db = await mysql.createDatabase({ migrationsDir: 'migrations' });
  rabbit = await startRabbit();
  broker = createBroker(rabbit.url, { declareExchanges: true });
});
afterAll(async () => {
  await broker.close();
  await rabbit.stop();
  await db.drop();
  await mysql.stop();
});

describe('payments consumer', () => {
  it('pays an open ticket from payment events of payments, once, even when a message is delivered twice', async () => {
    const id = await insertOrder(db.pool, {
      venueId: BAR_PRAZA_VENUE_ID,
      number: '1',
      date: '2026-11-20',
      placedAt: '2026-11-20T12:00:00.000Z',
      totalCents: 1000,
      status: 'open',
    });
    const consumer = await consumePayments({
      broker,
      pool: db.pool,
      payments: createOrderPayments(),
      saga: { onPaymentReply: vi.fn().mockResolvedValue(undefined) },
      onError: vi.fn(),
    });
    const payments = createOutbox({ producer: 'payments', venueId: BAR_PRAZA_VENUE_ID });
    await withTransaction(db.pool, async (tx) => {
      await payments.enqueue(tx, 'payment.comped', {
        comp_id: 'comp-1',
        order_id: id,
        kind: 'amount',
        amount_cents: 200,
        reason: 'invitación',
        settled: false,
      });
      await payments.enqueue(tx, 'payment.succeeded', {
        payment_id: 'pay-1',
        order_id: id,
        method: 'card',
        amount_cents: 800,
      });
    });
    const relay = createRelay({ pool: db.pool, broker, onError: vi.fn() });
    relay.start();
    const read = async () => {
      const [rows] = await db.pool.query<RowDataPacket[]>(
        'SELECT status, payment_status, paid_cents, comped_cents FROM orders WHERE id = ?',
        [id],
      );
      return rows[0];
    };
    await vi.waitFor(async () => expect(await read()).toMatchObject({ status: 'paid', payment_status: 'paid' }), {
      timeout: 60_000,
    });
    await db.pool.query('UPDATE outbox SET published_at = NULL WHERE type LIKE ?', ['payment.%']);
    await new Promise((resolve) => setTimeout(resolve, 2000));
    expect(await read()).toMatchObject({ status: 'paid', paid_cents: 800, comped_cents: 200 });
    await relay.stop();
    await consumer.stop();
  });

  it('hands online payment results to the order saga: succeeded as ok, failed as not ok', async () => {
    const id = await insertOrder(db.pool, {
      venueId: BAR_PRAZA_VENUE_ID,
      number: '8',
      date: '2026-11-20',
      placedAt: '2026-11-20T12:00:00.000Z',
      totalCents: 1000,
    });
    const onPaymentReply = vi.fn().mockResolvedValue(undefined);
    const consumer = await consumePayments({
      broker,
      pool: db.pool,
      payments: createOrderPayments(),
      saga: { onPaymentReply },
      onError: vi.fn(),
      queue: 'ordering.payments.saga-test',
    });
    const payments = createOutbox({ producer: 'payments', venueId: BAR_PRAZA_VENUE_ID });
    await withTransaction(db.pool, async (tx) => {
      await payments.enqueue(tx, 'payment.succeeded', {
        payment_id: 'pay-9',
        order_id: id,
        method: 'bizum',
        amount_cents: 1000,
      });
      await payments.enqueue(tx, 'payment.failed', { payment_id: 'ses-9', order_id: id, reason: null });
    });
    const relay = createRelay({ pool: db.pool, broker, onError: vi.fn() });
    relay.start();
    await vi.waitFor(() => expect(onPaymentReply).toHaveBeenCalledTimes(2), { timeout: 60_000 });
    expect(onPaymentReply).toHaveBeenCalledWith(expect.anything(), {
      order_id: id,
      ok: true,
      payment_id: 'pay-9',
      amount_cents: 1000,
    });
    expect(onPaymentReply).toHaveBeenCalledWith(expect.anything(), {
      order_id: id,
      ok: false,
      payment_id: 'ses-9',
      amount_cents: 0,
    });
    await relay.stop();
    await consumer.stop();
  });
});
