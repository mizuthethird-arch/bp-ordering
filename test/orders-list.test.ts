import { runMigrations, type DbPool } from '@barpraza/service-kit';
import { BAR_PRAZA_VENUE_ID as VENUE_ID, startMysql, type MysqlHandle, type TestDatabase } from '@barpraza/testing';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createOrdersService, type OrdersService } from '../src/application/orders.service.js';
import { decodeCursor } from '../src/domain/cursor.js';
import { clearOrders, insertLine, insertOrder } from './order-fixtures.js';

const OTHER_VENUE = '22222222-aaaa-aaaa-aaaa-222222222222';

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

function service(at = '2026-11-09T12:00:00+01:00'): OrdersService {
  return createOrdersService({ pool, now: () => new Date(at) });
}

const DEFAULTS = { period: 'today' as const, limit: 50 };

describe('orders list', () => {
  it('lists the day newest first with the fields the dashboard shows', async () => {
    await insertOrder(pool, {
      venueId: VENUE_ID,
      number: '#1',
      date: '2026-11-09',
      placedAt: '2026-11-09T11:00:00+01:00',
      totalCents: 1250,
      customerName: 'Ana',
    });
    await insertOrder(pool, {
      venueId: VENUE_ID,
      number: '#2',
      date: '2026-11-09',
      placedAt: '2026-11-09T11:30:00+01:00',
      totalCents: 800,
      channel: 'bar',
      status: 'preparing',
    });

    const body = await service().list(VENUE_ID, DEFAULTS);
    expect(body.data.map((o) => o.number)).toEqual(['#2', '#1']);
    expect(body.data[1]).toEqual({
      id: expect.any(String) as unknown,
      number: '#1',
      business_date: '2026-11-09',
      channel: 'app',
      status: 'new',
      customer_name: 'Ana',
      total_cents: 1250,
      payment_mode: 'at_pickup',
      is_asap: false,
      is_demo: false,
      pickup_at: null,
      placed_at: '2026-11-09T10:00:00.000Z',
      cancelled_at: null,
      items_count: 0,
      items_summary: '',
    });
  });

  it('shows yesterday on its own and the last seven business days together', async () => {
    await insertOrder(pool, {
      venueId: VENUE_ID,
      number: '#10',
      date: '2026-11-08',
      placedAt: '2026-11-08T20:00:00+01:00',
      totalCents: 500,
    });
    await insertOrder(pool, {
      venueId: VENUE_ID,
      number: '#11',
      date: '2026-11-03',
      placedAt: '2026-11-03T20:00:00+01:00',
      totalCents: 500,
    });
    await insertOrder(pool, {
      venueId: VENUE_ID,
      number: '#12',
      date: '2026-11-02',
      placedAt: '2026-11-02T20:00:00+01:00',
      totalCents: 500,
    });

    const yesterday = await service().list(VENUE_ID, { ...DEFAULTS, period: 'yesterday' });
    expect(yesterday.data.map((o) => o.number)).toEqual(['#10']);

    const week = await service().list(VENUE_ID, { ...DEFAULTS, period: 'last_7_days' });
    expect(week.data.map((o) => o.number)).toEqual(['#10', '#11']);
  });

  it('filters by channel and by status', async () => {
    await insertOrder(pool, {
      venueId: VENUE_ID,
      number: '#20',
      date: '2026-11-09',
      placedAt: '2026-11-09T11:00:00+01:00',
      totalCents: 100,
      channel: 'app',
      status: 'ready',
    });
    await insertOrder(pool, {
      venueId: VENUE_ID,
      number: 'B-3',
      date: '2026-11-09',
      placedAt: '2026-11-09T11:05:00+01:00',
      totalCents: 100,
      channel: 'bar',
      status: 'ready',
    });

    const bar = await service().list(VENUE_ID, { ...DEFAULTS, channel: 'bar' });
    expect(bar.data.map((o) => o.number)).toEqual(['B-3']);

    const ready = await service().list(VENUE_ID, { ...DEFAULTS, status: 'ready' });
    expect(ready.data).toHaveLength(2);

    const none = await service().list(VENUE_ID, { ...DEFAULTS, channel: 'bar', status: 'new' });
    expect(none.data).toEqual([]);
  });

  it('searches by number or customer name, ignoring case, with % and _ taken literally', async () => {
    await insertOrder(pool, {
      venueId: VENUE_ID,
      number: '#44',
      date: '2026-11-09',
      placedAt: '2026-11-09T11:00:00+01:00',
      totalCents: 100,
      customerName: 'María García',
    });
    await insertOrder(pool, {
      venueId: VENUE_ID,
      number: '#45',
      date: '2026-11-09',
      placedAt: '2026-11-09T11:01:00+01:00',
      totalCents: 100,
      customerName: 'Luis',
    });

    expect(
      (await service().list(VENUE_ID, { ...DEFAULTS, q: 'garc' })).data.map((o) => o.number),
    ).toEqual(['#44']);
    expect(
      (await service().list(VENUE_ID, { ...DEFAULTS, q: '#45' })).data.map((o) => o.number),
    ).toEqual(['#45']);
    expect(await service().list(VENUE_ID, { ...DEFAULTS, q: '%' })).toEqual({ data: [], next_cursor: null });
    expect(await service().list(VENUE_ID, { ...DEFAULTS, q: '_' })).toEqual({ data: [], next_cursor: null });
  });

  it('caps the number of rows at the limit', async () => {
    for (let i = 0; i < 3; i += 1) {
      await insertOrder(pool, {
        venueId: VENUE_ID,
        number: `#${String(30 + i)}`,
        date: '2026-11-09',
        placedAt: `2026-11-09T11:0${String(i)}:00+01:00`,
        totalCents: 100,
      });
    }
    const body = await service().list(VENUE_ID, { ...DEFAULTS, limit: 2 });
    expect(body.data).toHaveLength(2);
  });

  it('never returns orders of another venue', async () => {
    await insertOrder(pool, {
      venueId: OTHER_VENUE,
      number: '#99',
      date: '2026-11-09',
      placedAt: '2026-11-09T11:00:00+01:00',
      totalCents: 100,
    });
    expect(await service().list(VENUE_ID, DEFAULTS)).toEqual({ data: [], next_cursor: null });
  });

  it('shows the pickup time, the asap flag and the cancellation time when set', async () => {
    await insertOrder(pool, {
      venueId: VENUE_ID,
      number: '#50',
      date: '2026-11-09',
      placedAt: '2026-11-09T11:00:00+01:00',
      totalCents: 100,
      isAsap: true,
      pickupAt: '2026-11-09T12:30:00+01:00',
      cancelledAt: '2026-11-09T11:10:00+01:00',
      status: 'cancelled',
    });
    const body = await service().list(VENUE_ID, DEFAULTS);
    expect(body.data[0]).toMatchObject({
      is_asap: true,
      pickup_at: '2026-11-09T11:30:00.000Z',
      cancelled_at: '2026-11-09T10:10:00.000Z',
    });
  });

  it('uses the wall clock when no clock is given', async () => {
    const live = createOrdersService({ pool });
    expect(await live.list(VENUE_ID, DEFAULTS)).toEqual({ data: [], next_cursor: null });
  });

  it('includes demo orders and marks them', async () => {
    await insertOrder(pool, {
      venueId: VENUE_ID,
      number: '#77',
      date: '2026-11-09',
      placedAt: '2026-11-09T11:00:00+01:00',
      totalCents: 100,
      isDemo: true,
    });
    const body = await service().list(VENUE_ID, DEFAULTS);
    expect(body.data[0]?.is_demo).toBe(true);
  });

  it('counts and names the lines still on each order', async () => {
    const id = await insertOrder(pool, {
      venueId: VENUE_ID,
      number: '#80',
      date: '2026-11-09',
      placedAt: '2026-11-09T11:00:00+01:00',
      totalCents: 100,
    });
    await insertLine(pool, id, { name: 'Pulpo', qty: 2 });
    await insertLine(pool, id, { name: 'Tortilla', qty: 1, voided: true });

    const body = await service().list(VENUE_ID, DEFAULTS);
    expect(body.data[0]).toMatchObject({ items_count: 2, items_summary: '2× Pulpo' });
  });

  it('pages with a cursor, without repeating or skipping orders placed at the same instant', async () => {
    for (const number of ['#1', '#2', '#3', '#4', '#5']) {
      await insertOrder(pool, {
        venueId: VENUE_ID,
        number,
        date: '2026-11-09',
        placedAt: '2026-11-09T11:00:00+01:00',
        totalCents: 100,
      });
    }
    const seen: string[] = [];
    let cursor: string | null = null;
    do {
      const after = cursor === null ? null : decodeCursor(cursor);
      const page = await service().list(VENUE_ID, { ...DEFAULTS, limit: 2, ...(after && { after }) });
      seen.push(...page.data.map((o) => o.number));
      cursor = page.next_cursor;
    } while (cursor !== null);
    expect(seen.sort()).toEqual(['#1', '#2', '#3', '#4', '#5']);
  });

  it('gives no cursor when the last page is exactly full', async () => {
    await insertOrder(pool, {
      venueId: VENUE_ID,
      number: '#1',
      date: '2026-11-09',
      placedAt: '2026-11-09T11:00:00+01:00',
      totalCents: 100,
    });
    expect((await service().list(VENUE_ID, { ...DEFAULTS, limit: 1 })).next_cursor).toBeNull();
  });

  it('still counts the 19th as today at 01:30 on the 20th', async () => {
    await insertOrder(pool, {
      venueId: VENUE_ID,
      number: '#19',
      date: '2026-11-19',
      placedAt: '2026-11-19T23:30:00+01:00',
      totalCents: 100,
    });
    const body = await service('2026-11-20T01:30:00+01:00').list(VENUE_ID, DEFAULTS);
    expect(body.data.map((o) => o.number)).toEqual(['#19']);
  });
});
