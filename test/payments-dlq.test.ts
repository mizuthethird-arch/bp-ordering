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

describe('payments consumer failures', () => {
  it('retries a payment event for an unknown order 5 times before it is parked, and stores nothing', async () => {
    const onError = vi.fn();
    const consumer = await consumePayments({
      broker,
      pool: db.pool,
      payments: createOrderPayments(),
      saga: { onPaymentReply: vi.fn().mockResolvedValue(undefined) },
      onError,
      queue: 'ordering.payments.dlq-test',
      retryDelaysMs: [50, 50, 50, 50],
    });
    const payments = createOutbox({ producer: 'payments', venueId: BAR_PRAZA_VENUE_ID });
    await withTransaction(db.pool, (tx) =>
      payments.enqueue(tx, 'payment.succeeded', {
        payment_id: 'pay-lost',
        order_id: '00000000-0000-4000-8000-0000000000bb',
        method: 'cash',
        amount_cents: 500,
      }),
    );
    const relay = createRelay({ pool: db.pool, broker, onError: vi.fn() });
    relay.start();
    await vi.waitFor(() => expect(onError).toHaveBeenCalledTimes(5), { timeout: 60_000 });
    const [facts] = await db.pool.query<RowDataPacket[]>(
      "SELECT COUNT(*) AS n FROM order_payment_facts WHERE fact_id = 'pay-lost'",
    );
    expect(facts[0]?.['n']).toBe(0);
    await relay.stop();
    await consumer.stop();
  });
});
