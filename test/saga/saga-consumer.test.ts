import { createBroker, createOutbox, createRelay, withTransaction, type Broker } from '@barpraza/service-kit';
import {
  BAR_PRAZA_VENUE_ID,
  startMysql,
  startRabbit,
  type MysqlHandle,
  type RabbitHandle,
  type TestDatabase,
} from '@barpraza/testing';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { consumeSagaReplies } from '../../src/consumers/saga-replies.js';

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

describe('saga replies', () => {
  it('hands each stock.reserved reply to the saga once, even when the message is delivered twice', async () => {
    const onStockReply = vi.fn().mockResolvedValue(undefined);
    const consumer = await consumeSagaReplies({ broker, pool: db.pool, saga: { onStockReply }, onError: vi.fn() });
    const inventory = createOutbox({ producer: 'inventory', venueId: BAR_PRAZA_VENUE_ID });
    const reply = { order_id: 'ord-1', ok: true, missing: [] };
    await withTransaction(db.pool, (tx) => inventory.enqueue(tx, 'stock.reserved', reply));
    const relay = createRelay({ pool: db.pool, broker, onError: vi.fn() });
    relay.start();
    await vi.waitFor(() => expect(onStockReply).toHaveBeenCalledTimes(1), { timeout: 15_000 });
    await db.pool.query('UPDATE outbox SET published_at = NULL');
    await new Promise((resolve) => setTimeout(resolve, 2000));
    expect(onStockReply).toHaveBeenCalledTimes(1);
    expect(onStockReply).toHaveBeenCalledWith(expect.anything(), reply);
    await relay.stop();
    await consumer.stop();
  });
});
