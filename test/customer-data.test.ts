import { randomUUID } from 'node:crypto';
import { withTransaction } from '@barpraza/service-kit';
import { BAR_PRAZA_VENUE_ID, startMysql, type MysqlHandle, type TestDatabase } from '@barpraza/testing';
import type { RowDataPacket } from 'mysql2';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createCustomerData } from '../src/application/customer-data.service.js';
import { clearOrders, insertLine, insertOrder } from './order-fixtures.js';

const VENUE = BAR_PRAZA_VENUE_ID;
const ANA = '33333333-3333-4333-8333-333333333333';
const LUIS = '44444444-4444-4444-8444-444444444444';

let mysql: MysqlHandle;
let db: TestDatabase;
const data = () => createCustomerData({ pool: db.pool });

beforeAll(async () => {
  mysql = await startMysql();
  db = await mysql.createDatabase({ migrationsDir: 'migrations' });
});
afterAll(async () => {
  await db.drop();
  await mysql.stop();
});
beforeEach(async () => {
  await clearOrders(db.pool, [VENUE]);
  await db.pool.query('DELETE FROM outbox');
});

async function orderOf(
  userId: string | null,
  number: string,
  placedAt: string,
  extra: { note?: string } = {},
): Promise<string> {
  const id = await insertOrder(db.pool, {
    venueId: VENUE,
    number,
    date: placedAt.slice(0, 10),
    placedAt,
    totalCents: 1250,
    customerName: userId === null ? 'Invitado' : 'Ana Pérez',
    status: 'collected',
  });
  await db.pool.query(
    `UPDATE orders SET customer_id = ?, customer_email = ?, notes = ?, tracking_token_hash = ? WHERE id = ?`,
    [
      userId,
      userId === null ? 'guest@example.com' : 'ana@example.com',
      extra.note ?? 'sin gluten, soy Ana',
      'a'.repeat(64),
      id,
    ],
  );
  const line = await insertLine(db.pool, id, { name: 'Pulpo á feira', qty: 2, priceCents: 625 });
  await db.pool.query('UPDATE order_items SET note = ? WHERE id = ?', ['para Ana', line]);
  return id;
}

async function row(id: string): Promise<RowDataPacket> {
  const [rows] = await db.pool.query<RowDataPacket[]>(
    'SELECT customer_name, customer_email, customer_id, notes, tracking_token_hash, total_cents, status FROM orders WHERE id = ?',
    [id],
  );
  return rows[0] as RowDataPacket;
}

async function replies(): Promise<Record<string, unknown>[]> {
  const [rows] = await db.pool.query<RowDataPacket[]>("SELECT payload FROM outbox WHERE type = 'erasure.done'");
  return rows.map((entry) => {
    const payload = typeof entry['payload'] === 'string' ? JSON.parse(entry['payload']) : entry['payload'];
    return (payload as { data: Record<string, unknown> }).data;
  });
}

const erase = (customerId: string | null, orderIds: string[], requestId = 'req-1') =>
  withTransaction(db.pool, (tx) =>
    data().erase(tx, VENUE, { customer_id: customerId, request_id: requestId, order_ids: orderIds }),
  );

describe('the orders of a customer', () => {
  it('lists them newest first with their lines and without voided ones', async () => {
    const older = await orderOf(ANA, '#1', '2026-12-01T12:00:00.000Z');
    const newer = await orderOf(ANA, '#2', '2026-12-03T12:00:00.000Z');
    await orderOf(LUIS, '#3', '2026-12-02T12:00:00.000Z');
    await insertLine(db.pool, newer, { name: 'Anulado', qty: 1, voided: true });
    const orders = await data().ordersOf(ANA);
    expect(orders.map((order) => order.id)).toEqual([newer, older]);
    expect(orders[0]).toMatchObject({
      number: '#2',
      status: 'collected',
      channel: 'app',
      customer_name: 'Ana Pérez',
      total_cents: 1250,
      items: [{ name: 'Pulpo á feira', qty: 2, price_cents: 625 }],
    });
  });

  it('answers an empty list for a customer without orders', async () => {
    expect(await data().ordersOf(randomUUID())).toEqual([]);
  });
});

describe('erasing a customer', () => {
  it('takes the name, email, notes and tracking token off the orders and keeps the amounts', async () => {
    const id = await orderOf(ANA, '#1', '2026-12-01T12:00:00.000Z');
    await erase(ANA, [id]);
    expect(await row(id)).toEqual({
      customer_name: null,
      customer_email: null,
      customer_id: null,
      notes: null,
      tracking_token_hash: null,
      total_cents: 1250,
      status: 'collected',
    });
    const [lines] = await db.pool.query<RowDataPacket[]>(
      'SELECT note, name, qty, price_cents FROM order_items WHERE order_id = ?',
      [id],
    );
    expect(lines).toEqual([{ note: null, name: 'Pulpo á feira', qty: 2, price_cents: 625 }]);
  });

  it('deletes the stored answers with the name of the customer and the expired ones, and keeps the others', async () => {
    const mine = await orderOf(ANA, '#1', '2026-12-01T12:00:00.000Z');
    const other = await orderOf(LUIS, '#2', '2026-12-01T13:00:00.000Z');
    const save = (key: string, id: string, hours: number) =>
      db.pool.query(
        "INSERT INTO idempotency_keys VALUES (?, 'orders.place', ?, ?, DATE_ADD(NOW(3), INTERVAL ? HOUR))",
        [key, 'h'.repeat(64), JSON.stringify({ status: 201, body: { id, customer_name: 'Ana Pérez' } }), hours],
      );
    await save('mine', mine, 24);
    await save('other', other, 24);
    await save('expired', other, -1);
    await erase(ANA, [mine]);
    const [kept] = await db.pool.query<RowDataPacket[]>('SELECT `key` FROM idempotency_keys');
    expect(kept).toEqual([{ key: 'other' }]);
  });

  it('finds the orders by the customer id even when the event does not list them', async () => {
    const id = await orderOf(ANA, '#1', '2026-12-01T12:00:00.000Z');
    await erase(ANA, []);
    expect((await row(id))['customer_name']).toBeNull();
  });

  it('leaves the orders of other customers and guests as they are', async () => {
    const mine = await orderOf(ANA, '#1', '2026-12-01T12:00:00.000Z');
    const other = await orderOf(LUIS, '#2', '2026-12-01T13:00:00.000Z');
    const guest = await orderOf(null, '#3', '2026-12-01T14:00:00.000Z');
    await erase(ANA, [mine]);
    expect((await row(other))['customer_name']).toBe('Ana Pérez');
    expect((await row(guest))['customer_email']).toBe('guest@example.com');
  });

  it('answers erasure.done with the request and the service, again for a repeated event', async () => {
    const id = await orderOf(ANA, '#1', '2026-12-01T12:00:00.000Z');
    await erase(ANA, [id], 'req-9');
    await erase(ANA, [id], 'req-9');
    expect(await replies()).toEqual([
      { request_id: 'req-9', service: 'ordering' },
      { request_id: 'req-9', service: 'ordering' },
    ]);
  });

  it('answers even when the customer has no orders', async () => {
    await erase(ANA, []);
    expect(await replies()).toHaveLength(1);
  });
});
