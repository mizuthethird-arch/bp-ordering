import { withTransaction } from '@barpraza/service-kit';
import { BAR_PRAZA_VENUE_ID, startMysql, type MysqlHandle, type TestDatabase } from '@barpraza/testing';
import type { RowDataPacket } from 'mysql2';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createPaymentRequests } from '../../src/infrastructure/payment-adapters.js';
import { alwaysReservedStock, createInventoryStock, stockFor } from '../../src/infrastructure/stock-adapters.js';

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
  await db.pool.query('DELETE FROM outbox');
});

async function outbox(): Promise<Array<{ type: string; data: unknown }>> {
  const [rows] = await db.pool.query<RowDataPacket[]>('SELECT payload FROM outbox ORDER BY type DESC');
  return rows.map((row) => {
    const payload = typeof row['payload'] === 'string' ? JSON.parse(row['payload']) : row['payload'];
    return { type: payload.type, data: payload.data };
  });
}

describe('stock adapters', () => {
  const lines = [{ variant_id: 'var-1', qty: 2 }];

  it('the always-ok stock reserves at once and writes no command', async () => {
    await withTransaction(db.pool, async (tx) => {
      expect(await alwaysReservedStock.reserve(tx, 'ord-1', lines)).toBe('reserved');
      await alwaysReservedStock.release(tx, 'ord-1');
    });
    expect(await outbox()).toEqual([]);
  });

  it('the inventory stock sends reserve and release commands and waits for the reply', async () => {
    const stock = createInventoryStock({ venueId: BAR_PRAZA_VENUE_ID });
    await withTransaction(db.pool, async (tx) => {
      expect(await stock.reserve(tx, 'ord-1', lines)).toBe('waiting');
      await stock.release(tx, 'ord-1');
    });
    expect(await outbox()).toEqual([
      { type: 'inventory.reserve_stock', data: { order_id: 'ord-1', lines } },
      { type: 'inventory.release_stock', data: { order_id: 'ord-1' } },
    ]);
  });

  it('picks the adapter from INVENTORY_RESERVE', () => {
    expect(stockFor('off', BAR_PRAZA_VENUE_ID)).toBe(alwaysReservedStock);
    expect(stockFor('on', BAR_PRAZA_VENUE_ID)).not.toBe(alwaysReservedStock);
  });
});

describe('payment adapter', () => {
  const payments = createPaymentRequests({ venueId: BAR_PRAZA_VENUE_ID });

  it('takes nothing for pay-at-pickup orders and writes no command', async () => {
    await withTransaction(db.pool, async (tx) => {
      expect(await payments.take(tx, 'ord-1', 'at_pickup', 2200)).toBe('paid');
      expect(await payments.take(tx, 'ord-1', 'external', 2200)).toBe('paid');
    });
    expect(await outbox()).toEqual([]);
  });

  it('asks payments for an online session of the order total and waits', async () => {
    await withTransaction(db.pool, async (tx) => {
      expect(await payments.take(tx, 'ord-1', 'online', 2200)).toBe('waiting');
    });
    expect(await outbox()).toEqual([{ type: 'payment.requested', data: { order_id: 'ord-1', amount_cents: 2200 } }]);
  });

  it('refuses a payment mode it does not know', async () => {
    await withTransaction(db.pool, async (tx) => {
      expect(await payments.take(tx, 'ord-1', 'cheque', 2200)).toBe('failed');
    });
  });

  it('asks payments to give an online payment back', async () => {
    await withTransaction(db.pool, (tx) =>
      payments.refund(tx, {
        order_id: 'ord-1',
        payment_id: 'pay-1',
        amount_cents: 2200,
        reason: 'payment_after_cancel',
      }),
    );
    expect(await outbox()).toEqual([
      {
        type: 'payment.refund_requested',
        data: { order_id: 'ord-1', payment_id: 'pay-1', amount_cents: 2200, reason: 'payment_after_cancel' },
      },
    ]);
  });
});
