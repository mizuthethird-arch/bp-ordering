import { runMigrations, type DbPool } from '@barpraza/service-kit';
import { BAR_PRAZA_VENUE_ID as VENUE_ID, startMysql, type MysqlHandle, type TestDatabase } from '@barpraza/testing';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createDisplayService } from '../src/application/display.service.js';
import { clearOrders, insertOrder } from './order-fixtures.js';

const OTHER_VENUE = '22222222-aaaa-aaaa-aaaa-222222222222';
const NOW = '2026-11-09T12:00:00+01:00';
const EMPTY = { preparing: [], ready: [] };

let mysql: MysqlHandle;
let db: TestDatabase;
let pool: DbPool;

beforeAll(async () => {
  mysql = await startMysql();
  db = await mysql.createDatabase();
  pool = db.pool;
  await runMigrations(pool, 'migrations');
});

beforeEach(async () => {
  await pool.query('DELETE FROM order_sagas');
  await clearOrders(pool, [VENUE_ID, OTHER_VENUE]);
});

afterAll(async () => {
  await db.drop();
  await mysql.stop();
});

const ready = (at = NOW) => createDisplayService({ pool, now: () => new Date(at) }).ready(VENUE_ID);

const order = (number: string, status: string, extra: Partial<Parameters<typeof insertOrder>[1]> = {}) =>
  insertOrder(pool, {
    venueId: VENUE_ID,
    number,
    status,
    date: '2026-11-09',
    placedAt: '2026-11-09T11:50:00+01:00',
    totalCents: 900,
    ...extra,
  });

async function readyOrder(number: string, readyAt: string): Promise<void> {
  const id = await order(number, 'ready');
  await pool.query('UPDATE orders SET ready_at = ? WHERE id = ?', [new Date(readyAt), id]);
}

describe('display board', () => {
  it('lists the orders in preparation, the oldest first', async () => {
    await order('43', 'preparing', { placedAt: '2026-11-09T11:55:00+01:00' });
    await order('42', 'preparing', { placedAt: '2026-11-09T11:30:00+01:00' });
    expect(await ready()).toEqual({ preparing: ['42', '43'], ready: [] });
  });

  it('lists the ready orders, the latest ready first', async () => {
    await readyOrder('40', '2026-11-09T11:58:00+01:00');
    await readyOrder('41', '2026-11-09T11:52:00+01:00');
    expect(await ready()).toEqual({ preparing: [], ready: ['40', '41'] });
  });

  it('gives the numbers only, never the customer', async () => {
    await order('42', 'preparing', { customerName: 'Ana' });
    await order('41', 'ready', { customerName: 'Pablo' });
    expect(await ready()).toEqual({ preparing: ['42'], ready: ['41'] });
  });

  it.each(['new', 'collected', 'cancelled', 'open', 'paid'])('leaves out an order that is %s', async (status) => {
    await order('50', status);
    expect(await ready()).toEqual(EMPTY);
  });

  it('leaves out other business dates', async () => {
    await order('60', 'preparing', { date: '2026-11-08' });
    await order('61', 'ready', { date: '2026-11-10' });
    expect(await ready()).toEqual(EMPTY);
  });

  it('leaves out other venues', async () => {
    await order('70', 'preparing', { venueId: OTHER_VENUE });
    await order('71', 'ready', { venueId: OTHER_VENUE });
    expect(await ready()).toEqual(EMPTY);
  });

  it.each(['preparing', 'ready'] as const)('hides an order in %s until its payment arrives', async (status) => {
    const id = await order('80', status);
    await pool.query(
      "INSERT INTO order_sagas (order_id, step, status, deadline_at) VALUES (?, 'awaiting_payment', 'running', NOW())",
      [id],
    );
    expect(await ready()).toEqual(EMPTY);
    await pool.query("UPDATE order_sagas SET step = 'done', status = 'done' WHERE order_id = ?", [id]);
    expect((await ready())[status]).toEqual(['80']);
  });

  it('after midnight still shows the open business day', async () => {
    await order('90', 'preparing', { placedAt: '2026-11-09T23:50:00+01:00' });
    expect((await ready('2026-11-10T00:30:00+01:00')).preparing).toEqual(['90']);
  });

  it('reads the real clock by default', async () => {
    await order('95', 'preparing');
    expect(await createDisplayService({ pool }).ready(VENUE_ID)).toEqual(EMPTY);
  });
});
