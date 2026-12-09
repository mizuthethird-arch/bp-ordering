import { withTransaction } from '@barpraza/service-kit';
import { BAR_PRAZA_VENUE_ID, startMysql, type MysqlHandle, type TestDatabase } from '@barpraza/testing';
import type { RowDataPacket } from 'mysql2';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { payAtPickup } from '../../src/infrastructure/payment-adapters.js';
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
  it('skips payment for pay-at-pickup orders and refuses online ones until payments exist', async () => {
    await withTransaction(db.pool, async (tx) => {
      expect(await payAtPickup.take(tx, 'ord-1', 'at_pickup')).toBe(true);
      expect(await payAtPickup.take(tx, 'ord-1', 'online')).toBe(false);
    });
  });
});
