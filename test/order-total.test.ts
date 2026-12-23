import { randomUUID } from 'node:crypto';
import { runMigrations, type DbPool } from '@barpraza/service-kit';
import { BAR_PRAZA_VENUE_ID as VENUE_ID, startMysql, type MysqlHandle, type TestDatabase } from '@barpraza/testing';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createOrderTotals, type OrderTotals } from '../src/application/order-total.service.js';
import { clearOrders, insertLine, insertOrder } from './order-fixtures.js';

let mysql: MysqlHandle;
let db: TestDatabase;
let pool: DbPool;
let totals: OrderTotals;

beforeAll(async () => {
  mysql = await startMysql();
  db = await mysql.createDatabase();
  pool = db.pool;
  await runMigrations(pool, 'migrations');
  totals = createOrderTotals({ pool });
});
beforeEach(async () => {
  await clearOrders(pool, [VENUE_ID]);
});
afterAll(async () => {
  await db.drop();
  await mysql.stop();
});

const seed = { venueId: VENUE_ID, number: '#1', date: '2026-12-09', placedAt: '2026-12-09T12:00:00.000Z' };

describe('order totals', () => {
  it('gives the venue and the total of an order', async () => {
    const id = await insertOrder(pool, { ...seed, totalCents: 1850 });
    expect(await totals.find(id)).toEqual({
      order_id: id,
      venue_id: VENUE_ID,
      number: '#1',
      status: 'new',
      total_cents: 1850,
      items: [],
    });
  });

  it('gives the lines that were not voided, oldest first', async () => {
    const id = await insertOrder(pool, { ...seed, totalCents: 1400 });
    const pulpo = await insertLine(pool, id, { name: 'Pulpo', qty: 1, priceCents: 1200 });
    await insertLine(pool, id, { name: 'Vermú', qty: 1, priceCents: 300, voided: true });
    const pan = await insertLine(pool, id, { name: 'Pan', qty: 2, priceCents: 100 });
    expect((await totals.find(id))?.items).toEqual([
      { id: pulpo, name: 'Pulpo', qty: 1, price_cents: 1200 },
      { id: pan, name: 'Pan', qty: 2, price_cents: 100 },
    ]);
  });

  it('counts a demo order as found', async () => {
    const id = await insertOrder(pool, { ...seed, totalCents: 400, isDemo: true });
    expect(await totals.find(id)).toEqual({
      order_id: id,
      venue_id: VENUE_ID,
      number: '#1',
      status: 'new',
      total_cents: 400,
      items: [],
    });
  });

  it('gives the status of a cancelled order', async () => {
    const id = await insertOrder(pool, { ...seed, totalCents: 500, status: 'cancelled' });
    expect((await totals.find(id))?.status).toBe('cancelled');
  });

  it('gives null for an unknown order', async () => {
    expect(await totals.find(randomUUID())).toBeNull();
  });
});
