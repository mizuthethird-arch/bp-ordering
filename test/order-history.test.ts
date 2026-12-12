import { runMigrations, type DbPool } from '@barpraza/service-kit';
import { BAR_PRAZA_VENUE_ID as VENUE_ID, startMysql, type MysqlHandle, type TestDatabase } from '@barpraza/testing';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createOrderHistory, type OrderHistory } from '../src/application/order-history.service.js';
import { clearOrders, insertLine, insertOrder } from './order-fixtures.js';

let mysql: MysqlHandle;
let db: TestDatabase;
let pool: DbPool;
let history: OrderHistory;

beforeAll(async () => {
  mysql = await startMysql();
  db = await mysql.createDatabase();
  pool = db.pool;
  await runMigrations(pool, 'migrations');
  history = createOrderHistory({ pool });
});
beforeEach(async () => {
  await clearOrders(pool, [VENUE_ID]);
});
afterAll(async () => {
  await db.drop();
  await mysql.stop();
});

async function readAll(limit: number) {
  const pages = [];
  let after: string | null = null;
  do {
    const page = await history.page(after, limit);
    pages.push(page);
    after = page.next_cursor;
  } while (after !== null);
  return pages;
}

describe('order history', () => {
  it('gives an empty last page when there is no order', async () => {
    expect(await history.page(null, 500)).toEqual({ orders: [], next_cursor: null });
  });

  it('gives every order with its lines, voided lines and demo orders left out', async () => {
    const id = await insertOrder(pool, {
      venueId: VENUE_ID,
      number: '#44',
      date: '2026-12-09',
      placedAt: '2026-12-09T20:05:00.000Z',
      pickupAt: '2026-12-09T20:30:00.000Z',
      totalCents: 1250,
      status: 'ready',
    });
    await pool.query("UPDATE orders SET ready_at = '2026-12-09 20:20:00.000' WHERE id = ?", [id]);
    await insertLine(pool, id, { name: 'Pulpo', qty: 2 });
    await insertLine(pool, id, { name: 'Viejo', qty: 1, voided: true });
    await insertOrder(pool, {
      venueId: VENUE_ID,
      number: '#45',
      date: '2026-12-09',
      placedAt: '2026-12-09T20:06:00.000Z',
      totalCents: 900,
      isDemo: true,
    });

    const [page] = await readAll(500);
    expect(page?.next_cursor).toBeNull();
    expect(page?.orders).toHaveLength(1);
    const entry = page?.orders[0];
    expect(entry).toMatchObject({
      order_id: id,
      venue_id: VENUE_ID,
      number: '#44',
      business_date: '2026-12-09',
      channel: 'app',
      status: 'ready',
      total_cents: 1250,
      placed_at: '2026-12-09T20:05:00.000Z',
      pickup_at: '2026-12-09T20:30:00.000Z',
      ready_at: '2026-12-09T20:20:00.000Z',
    });
    expect(entry?.items).toEqual([{ variant_id: expect.any(String) as string, name: 'Pulpo', qty: 2 }]);
  });

  it('pages by id and ends with a null cursor', async () => {
    for (let n = 1; n <= 5; n += 1) {
      await insertOrder(pool, {
        venueId: VENUE_ID,
        number: `#${String(n)}`,
        date: '2026-12-09',
        placedAt: '2026-12-09T12:00:00.000Z',
        totalCents: 100,
      });
    }
    const pages = await readAll(2);
    expect(pages.map((page) => page.orders.length)).toEqual([2, 2, 1]);
    const ids = pages.flatMap((page) => page.orders.map((order) => order.order_id));
    expect(new Set(ids).size).toBe(5);
    expect([...ids].sort()).toEqual(ids);
  });

  it('gives null times for an order without pickup or ready time', async () => {
    await insertOrder(pool, {
      venueId: VENUE_ID,
      number: 'B-1',
      date: '2026-12-09',
      placedAt: '2026-12-09T12:00:00.000Z',
      totalCents: 100,
      channel: 'bar',
    });
    const [page] = await readAll(10);
    expect(page?.orders[0]).toMatchObject({ number: 'B-1', pickup_at: null, ready_at: null, items: [] });
  });
});
