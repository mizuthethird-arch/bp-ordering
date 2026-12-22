import { runMigrations, type DbPool } from '@barpraza/service-kit';
import { BAR_PRAZA_VENUE_ID as VENUE_ID, startMysql, type MysqlHandle, type TestDatabase } from '@barpraza/testing';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createConsoleBoardService } from '../src/application/console-board.service.js';
import { clearOrders, insertLine, insertOrder } from './order-fixtures.js';

const OTHER_VENUE = '22222222-aaaa-aaaa-aaaa-222222222222';
const NOW = '2026-11-09T12:00:00+01:00';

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
  await clearOrders(pool, [VENUE_ID, OTHER_VENUE]);
});

afterAll(async () => {
  await db.drop();
  await mysql.stop();
});

const board = (at = NOW) => createConsoleBoardService({ pool, now: () => new Date(at) }).board(VENUE_ID);

const order = (number: string, extra: Partial<Parameters<typeof insertOrder>[1]> = {}) =>
  insertOrder(pool, {
    venueId: VENUE_ID,
    number,
    date: '2026-11-09',
    placedAt: '2026-11-09T11:50:00+01:00',
    totalCents: 900,
    ...extra,
  });

describe('console board', () => {
  it('puts today’s pickup orders in their column, oldest first, with the card fields', async () => {
    const id = await order('#1', { customerName: 'Ana', pickupAt: '2026-11-09T12:10:00+01:00' });
    await insertLine(pool, id, { name: 'Caña', qty: 2 });
    await insertLine(pool, id, { name: 'Tortilla', qty: 1, voided: true });
    await order('#3', { status: 'preparing', placedAt: '2026-11-09T11:55:00+01:00', isAsap: true });
    await order('#2', { status: 'preparing', placedAt: '2026-11-09T11:30:00+01:00', isAsap: true });
    await order('#4', { status: 'ready' });

    const body = await board();
    expect(body.business_date).toBe('2026-11-09');
    expect(body.new).toEqual([
      {
        id,
        number: '#1',
        channel: 'app',
        status: 'new',
        customer_name: 'Ana',
        is_asap: false,
        pickup_at: '2026-11-09T11:10:00.000Z',
        placed_at: '2026-11-09T10:50:00.000Z',
        total_cents: 900,
        minutes_waiting: 10,
        late: false,
        table_label: null,
        lines: [{ name: 'Caña', qty: 2, note: null, modifiers: [] }],
      },
    ]);
    expect(body.preparing.map((card) => [card.number, card.late])).toEqual([
      ['#2', true],
      ['#3', false],
    ]);
    expect(body.ready.map((card) => card.number)).toEqual(['#4']);
  });

  it('shows the table of an order from a table QR', async () => {
    const id = await order('#6', { channel: 'table' });
    await pool.query("UPDATE orders SET table_label = '4' WHERE id = ?", [id]);
    expect((await board()).new).toMatchObject([{ number: '#6', channel: 'table', table_label: '4' }]);
  });

  it('leaves out other days, other venues, tickets and finished orders', async () => {
    await order('#9', { date: '2026-11-08', placedAt: '2026-11-08T21:00:00+01:00' });
    await insertOrder(pool, {
      venueId: OTHER_VENUE,
      number: '#1',
      date: '2026-11-09',
      placedAt: '2026-11-09T11:00:00+01:00',
      totalCents: 100,
    });
    for (const status of ['collected', 'cancelled', 'open', 'paid']) await order(`#${status}`, { status });

    expect(await board()).toEqual({ business_date: '2026-11-09', new: [], preparing: [], ready: [] });
  });

  it('leaves out an online order still waiting for its payment', async () => {
    const id = await order('#online');
    await pool.query(
      "INSERT INTO order_sagas (order_id, step, status, deadline_at) VALUES (?, 'awaiting_payment', 'running', NOW())",
      [id],
    );
    expect((await board()).new).toEqual([]);
    await pool.query("UPDATE order_sagas SET step = 'done', status = 'done' WHERE order_id = ?", [id]);
    expect((await board()).new).toHaveLength(1);
  });

  it('after midnight still shows the open business day', async () => {
    await order('#5', { date: '2026-11-09', placedAt: '2026-11-09T23:50:00+01:00' });
    const body = await board('2026-11-10T00:30:00+01:00');
    expect(body.business_date).toBe('2026-11-09');
    expect(body.new.map((card) => card.number)).toEqual(['#5']);
  });
});
