import type { DbPool } from '@barpraza/service-kit';
import { BAR_PRAZA_VENUE_ID, startMysql, type MysqlHandle, type TestDatabase } from '@barpraza/testing';
import type { RowDataPacket } from 'mysql2';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { forgetOldOrders } from '../src/application/retention.js';
import { clearOrders, insertLine, insertOrder } from './order-fixtures.js';

const NOW = new Date('2026-12-24T12:00:00.000Z');
const LIMIT = '2026-11-24T12:00:00.000Z';
const JUST_OVER = '2026-11-24T11:59:59.999Z';

let mysql: MysqlHandle;
let db: TestDatabase;
let count = 0;

beforeAll(async () => {
  mysql = await startMysql();
  db = await mysql.createDatabase({ migrationsDir: 'migrations' });
});
afterAll(async () => {
  await db.drop();
  await mysql.stop();
});
beforeEach(async () => {
  await clearOrders(db.pool, [BAR_PRAZA_VENUE_ID]);
  await db.pool.query('DELETE FROM idempotency_keys');
});
afterEach(() => {
  vi.restoreAllMocks();
});

async function order(status: string, dates: Record<string, string> = {}): Promise<string> {
  const id = await insertOrder(db.pool, {
    venueId: BAR_PRAZA_VENUE_ID,
    number: `#${++count}`,
    date: '2026-11-01',
    placedAt: '2026-11-01T12:00:00.000Z',
    totalCents: 1250,
    customerName: 'Ana Pérez',
    status,
  });
  await db.pool.query(
    'UPDATE orders SET notes = ?, customer_email = ?, collected_at = ?, cancelled_at = ?, paid_at = ?, updated_at = ? WHERE id = ?',
    [
      'soy Ana',
      'ana@example.com',
      ...['collected_at', 'cancelled_at', 'paid_at'].map((name) => (dates[name] ? new Date(dates[name]) : null)),
      new Date(dates['updated_at'] ?? NOW),
      id,
    ],
  );
  const line = await insertLine(db.pool, id, { name: 'Pulpo á feira', qty: 2, priceCents: 625 });
  await db.pool.query('UPDATE order_items SET note = ? WHERE id = ?', ['para Ana', line]);
  return id;
}

async function personal(id: string): Promise<unknown[]> {
  const [rows] = await db.pool.query<RowDataPacket[]>(
    'SELECT customer_name, customer_email, notes, note FROM orders JOIN order_items ON order_id = orders.id WHERE orders.id = ?',
    [id],
  );
  return Object.values(rows[0] ?? {});
}

const CLEARED = [null, null, null, null];
const KEPT = ['Ana Pérez', 'ana@example.com', 'soy Ana', 'para Ana'];

describe('forgetOldOrders', () => {
  it.each([
    ['collected', 'collected_at'],
    ['cancelled', 'cancelled_at'],
    ['paid', 'paid_at'],
    ['paid', 'updated_at'],
  ])('clears a %s order just after 30 days from %s, not at the limit', async (status, date) => {
    const over = await order(status, { [date]: JUST_OVER });
    const atLimit = await order(status, { [date]: LIMIT });
    expect(await forgetOldOrders(db.pool, NOW)).toEqual({ orders: 1, storedAnswers: 0 });
    expect(await personal(over)).toEqual(CLEARED);
    expect(await personal(atLimit)).toEqual(KEPT);
  });

  it('counts from the collection when the order was paid earlier', async () => {
    const id = await order('collected', { paid_at: JUST_OVER, collected_at: LIMIT });
    await forgetOldOrders(db.pool, NOW);
    expect(await personal(id)).toEqual(KEPT);
  });

  it.each(['new', 'preparing', 'ready', 'open'])('never touches an order that is still %s', async (status) => {
    const id = await order(status, { updated_at: JUST_OVER, paid_at: JUST_OVER });
    expect(await forgetOldOrders(db.pool, NOW)).toMatchObject({ orders: 0 });
    expect(await personal(id)).toEqual(KEPT);
  });

  it('keeps everything the accounts need and the date of the last change', async () => {
    const id = await order('collected', { collected_at: JUST_OVER, updated_at: JUST_OVER });
    const read = async () => {
      const [orders] = await db.pool.query<RowDataPacket[]>('SELECT * FROM orders WHERE id = ?', [id]);
      const [lines] = await db.pool.query<RowDataPacket[]>('SELECT * FROM order_items WHERE order_id = ?', [id]);
      return { order: orders[0], line: lines[0] };
    };
    const before = await read();
    await forgetOldOrders(db.pool, NOW);
    expect(await read()).toEqual({
      order: { ...before.order, customer_name: null, customer_email: null, notes: null },
      line: { ...before.line, note: null },
    });
  });

  it('changes nothing the second time', async () => {
    await order('collected', { collected_at: JUST_OVER });
    await forgetOldOrders(db.pool, NOW);
    expect(await forgetOldOrders(db.pool, NOW)).toEqual({ orders: 0, storedAnswers: 0 });
  });

  it('clears an order that only has the note of a line', async () => {
    const id = await order('collected', { collected_at: JUST_OVER });
    await db.pool.query('UPDATE orders SET customer_name = NULL, customer_email = NULL, notes = NULL WHERE id = ?', [
      id,
    ]);
    expect(await forgetOldOrders(db.pool, NOW)).toMatchObject({ orders: 1 });
    expect(await personal(id)).toEqual(CLEARED);
  });

  it('clears an order that only has an email, once and just after the limit', async () => {
    const over = await order('collected', { collected_at: JUST_OVER });
    const atLimit = await order('collected', { collected_at: LIMIT });
    const open = await order('ready', { updated_at: JUST_OVER });
    await db.pool.query('UPDATE orders SET customer_name = NULL, notes = NULL');
    await db.pool.query('UPDATE order_items SET note = NULL');
    expect(await forgetOldOrders(db.pool, NOW)).toMatchObject({ orders: 1 });
    expect(await personal(over)).toEqual(CLEARED);
    expect(await personal(atLimit)).toEqual([null, 'ana@example.com', null, null]);
    expect(await personal(open)).toEqual([null, 'ana@example.com', null, null]);
    expect(await forgetOldOrders(db.pool, NOW)).toMatchObject({ orders: 0 });
  });

  it('leaves the order whole when it fails half way, and finishes in the next run', async () => {
    const id = await order('collected', { collected_at: JUST_OVER });
    const broken = {
      query: db.pool.query.bind(db.pool),
      getConnection: async () => {
        const connection = await db.pool.getConnection();
        const query = connection.query.bind(connection) as (sql: string, values?: unknown) => Promise<unknown>;
        vi.spyOn(connection, 'query').mockImplementation(((sql: string, values?: unknown) =>
          sql.startsWith('UPDATE order_items')
            ? Promise.reject(new Error('connection lost'))
            : query(sql, values)) as never);
        return connection;
      },
    } as unknown as DbPool;
    await expect(forgetOldOrders(broken, NOW)).rejects.toThrow('connection lost');
    vi.restoreAllMocks();
    expect(await personal(id)).toEqual(KEPT);
    await forgetOldOrders(db.pool, NOW);
    expect(await personal(id)).toEqual(CLEARED);
  });

  it('clears more orders than one batch holds', async () => {
    await db.pool.query(
      `INSERT INTO orders (id, venue_id, number, business_date, channel, status, customer_name, subtotal_cents, total_cents, collected_at)
       WITH RECURSIVE numbers AS (SELECT 1 AS n UNION ALL SELECT n + 1 FROM numbers WHERE n < 501)
       SELECT UUID(), ?, CONCAT('B', n), '2026-11-01', 'app', 'collected', 'Ana', 100, 100, ? FROM numbers`,
      [BAR_PRAZA_VENUE_ID, new Date(JUST_OVER)],
    );
    expect(await forgetOldOrders(db.pool, NOW)).toMatchObject({ orders: 501 });
  });

  it('deletes only the stored answers that expired', async () => {
    const save = (key: string, expiresAt: Date) =>
      db.pool.query("INSERT INTO idempotency_keys VALUES (?, 'orders.place', ?, '{}', ?)", [
        key,
        'h'.repeat(64),
        expiresAt,
      ]);
    await save('expired', new Date(NOW.getTime() - 1));
    await save('valid', NOW);
    expect(await forgetOldOrders(db.pool, NOW)).toEqual({ orders: 0, storedAnswers: 1 });
    const [rows] = await db.pool.query<RowDataPacket[]>('SELECT `key` FROM idempotency_keys');
    expect(rows).toEqual([{ key: 'valid' }]);
  });

  it('uses the time of the call by default', async () => {
    const id = await order('collected', { collected_at: new Date().toISOString() });
    await forgetOldOrders(db.pool);
    expect(await personal(id)).toEqual(KEPT);
  });
});
