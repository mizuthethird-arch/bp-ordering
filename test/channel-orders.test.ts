import { expectMatchesOpenApi } from '@barpraza/testing';
import type { RowDataPacket } from 'mysql2';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { saveRules } from '../src/infrastructure/venue-rules.repository.js';
import { BURGER_UNICA, PULPO_ENTERA, PULPO_MEDIA } from './catalog-fixtures.js';
import { startModifiersApp, type ModifiersApp } from './modifiers-harness.js';
import { venueRules } from './venue-fixtures.js';

const VENUE_ID = '11111111-1111-1111-1111-111111111111';
const ORDER = {
  channel: 'glovo',
  customer_name: 'Ana',
  notes: 'Sin cubiertos',
  items: [
    { variant_id: PULPO_MEDIA, qty: 2, unit_price_cents: 1430, note: 'Sin pimentón' },
    { variant_id: PULPO_ENTERA, qty: 1, unit_price_cents: 2470 },
  ],
};

let t: ModifiersApp;
beforeAll(async () => {
  t = await startModifiersApp();
});
afterAll(() => t.stop());
beforeEach(async () => {
  await t.db.pool.query('DELETE FROM order_payment_facts');
  await t.reset();
});

const place = (body: object = ORDER, key = 'glovo:1', scope = 'orders.create') =>
  t.asService(scope, 'post', '/internal/channel-orders', body, key);
const read = (query = '') => t.asService('orders.read', 'get', `/internal/orders${query}`);

describe('POST /internal/channel-orders', () => {
  it('places a paid order at the price of the platform, without a pickup slot', async () => {
    const answer = await place();
    expect(answer.status).toBe(201);
    expectMatchesOpenApi(answer, 'ordering', 'postInternalChannelOrders');
    const [[order]] = await t.db.pool.query<RowDataPacket[]>(
      `SELECT number, channel, status, customer_name, notes, total_cents, payment_mode, payment_status, paid_cents, pickup_at
         FROM orders WHERE id = ?`,
      [answer.body.id],
    );
    expect(order).toEqual({
      number: answer.body.number,
      channel: 'glovo',
      status: 'new',
      customer_name: 'Ana',
      notes: 'Sin cubiertos',
      total_cents: 5330,
      payment_mode: 'external',
      payment_status: 'paid',
      paid_cents: 5330,
      pickup_at: new Date(t.clock.now.getTime() + venueRules().min_prep_minutes * 60_000),
    });
    const [lines] = await t.db.pool.query<RowDataPacket[]>(
      'SELECT name, qty, price_cents, note FROM order_items ORDER BY seq',
    );
    expect(lines).toEqual([
      { name: 'Pulpo á feira · Media', qty: 2, price_cents: 1430, note: 'Sin pimentón' },
      { name: 'Pulpo á feira · Ración', qty: 1, price_cents: 2470, note: null },
    ]);
    expect(await t.count('pickup_slots')).toBe(0);
    expect(t.startSaga.mock.calls[0]?.slice(1)).toEqual([
      answer.body.id,
      [
        { variant_id: PULPO_MEDIA, qty: 2 },
        { variant_id: PULPO_ENTERA, qty: 1 },
      ],
    ]);
    const [[event]] = await t.db.pool.query<RowDataPacket[]>("SELECT payload FROM outbox WHERE type = 'order.created'");
    expect((event?.['payload'] as { data: object }).data).toMatchObject({ channel: 'glovo', customer_phone: null });
  });

  it('answers the same order for the same key', async () => {
    const [first, second] = [await place(), await place()];
    expect(second.body).toEqual(first.body);
    expect(await t.count('orders')).toBe(1);
  });

  it('refuses a dish that is sold out or unknown, and one that needs a choice', async () => {
    const one = (variant_id: string) => ({ ...ORDER, items: [{ variant_id, qty: 1, unit_price_cents: 900 }] });
    expect((await place(one('nothing'))).body.error.code).toBe('product_unavailable');
    expect((await place(one(BURGER_UNICA))).body.error.code).toBe('modifiers_required');
    await t.db.pool.query('UPDATE catalog_variants SET is_available = 0');
    const soldOut = await place();
    expect([soldOut.status, soldOut.body.error.code]).toEqual([409, 'product_unavailable']);
    expect(await t.count('orders')).toBe(0);
  });

  it('refuses an order while the bar takes none', async () => {
    await saveRules(t.db.pool, VENUE_ID, venueRules({ accepting_orders: false, read_at: '2030-01-01T00:00:00.000Z' }));
    expect((await place()).body.error.code).toBe('not_accepting_orders');
  });

  it('refuses a wrong body, a missing key and another scope', async () => {
    expect((await place({ ...ORDER, channel: 'app' })).status).toBe(400);
    expect((await place({ ...ORDER, items: [] })).status).toBe(400);
    expect((await t.asService('orders.create', 'post', '/internal/channel-orders', ORDER)).status).toBe(400);
    expect((await place(ORDER, 'glovo:1', 'orders.read')).status).toBe(403);
  });
});

describe('GET /internal/orders', () => {
  it('pages through the orders, newest first and without personal data', async () => {
    for (const key of ['a', 'b', 'c']) {
      await place(ORDER, key);
      t.clock.now = new Date(t.clock.now.getTime() + 1000);
    }
    const first = await read('?limit=2');
    expect(first.status).toBe(200);
    expectMatchesOpenApi(first, 'ordering', 'getInternalOrders');
    expect(first.body.items.map((order: { number: string }) => order.number)).toEqual(['3', '2']);
    expect(JSON.stringify(first.body)).not.toMatch(/Ana|cubiertos|pimentón/);
    const second = await read(`?limit=2&cursor=${String(first.body.next_cursor)}`);
    expect(second.body.items).toHaveLength(1);
    expect(second.body.next_cursor).toBeNull();
    expect(second.body.items[0]).toMatchObject({
      channel: 'glovo',
      total_cents: 5330,
      items: [
        { name: 'Pulpo á feira · Media', qty: 2, unit_price_cents: 1430 },
        { name: 'Pulpo á feira · Ración', qty: 1, unit_price_cents: 2470 },
      ],
    });
  });

  it('leaves out demo orders and voided lines, and shows an order without a pickup time', async () => {
    expect((await read()).body).toEqual({ items: [], next_cursor: null });
    await place(ORDER, 'a');
    await place(ORDER, 'b');
    await t.db.pool.query("UPDATE orders SET is_demo = 1 WHERE number = '1'");
    await t.db.pool.query("UPDATE orders SET pickup_at = NULL WHERE number = '2'");
    await t.db.pool.query('UPDATE order_items SET voided_at = NOW(3)');
    const { items } = (await read()).body as { items: object[] };
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ number: '2', pickup_at: null, items: [] });
  });

  it('refuses a wrong cursor or limit and another scope', async () => {
    for (const query of ['?limit=0', '?limit=101', '?cursor=wrong']) expect((await read(query)).status).toBe(400);
    expect((await t.asService('orders.create', 'get', '/internal/orders')).status).toBe(403);
  });
});
