import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createBroker, createOutbox, createRelay, withTransaction, type Broker } from '@barpraza/service-kit';
import {
  BAR_PRAZA_VENUE_ID,
  startMysql,
  startRabbit,
  type MysqlHandle,
  type RabbitHandle,
  type TestDatabase,
} from '@barpraza/testing';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { consumeEvents } from '../src/consumers/events.js';
import { createCatalogClient } from '../src/infrastructure/catalog-client.js';
import { findVariants, hasVariants, saveDish, saveMenu } from '../src/infrastructure/catalog-variants.repository.js';
import { PULPO, PULPO_ENTERA, PULPO_MEDIA, TORTILLA, TORTILLA_PINCHO, dish, tortilla } from './catalog-fixtures.js';
import { venueRules } from './venue-fixtures.js';

let dishes: Record<string, unknown> = {};
let menuStatus = 200;
let server: Server;
let catalogUrl: string;
let mysql: MysqlHandle;
let rabbit: RabbitHandle;
let db: TestDatabase;
let broker: Broker;

beforeAll(async () => {
  server = createServer((req, res) => {
    const url = String(req.url);
    if (url === '/api/v1/menu') {
      res.writeHead(menuStatus, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ categories: [{ slug: 'raciones', name: 'Raciones', items: [dish(), tortilla()] }] }));
      return;
    }
    const found = dishes[url.replace('/api/v1/products/', '')];
    res.writeHead(found === undefined ? 404 : 200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(found ?? { error: { code: 'not_found', message: 'nope' } }));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  catalogUrl = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`;
  mysql = await startMysql();
  db = await mysql.createDatabase({ migrationsDir: 'migrations' });
  rabbit = await startRabbit();
  broker = createBroker(rabbit.url, { declareExchanges: true });
});
afterAll(async () => {
  await broker.close();
  await rabbit.stop();
  await db.drop();
  await mysql.stop();
  await new Promise((resolve) => server.close(resolve));
});
beforeEach(async () => {
  dishes = {};
  menuStatus = 200;
  await db.pool.query('DELETE FROM catalog_variants');
});

const client = () => createCatalogClient({ catalogUrl });

describe('catalog client', () => {
  it('reads every dish of the menu', async () => {
    expect(await client().readMenu()).toEqual([dish(), tortilla()]);
  });

  it('reads one dish, and null when the catalog no longer shows it', async () => {
    dishes[PULPO] = { ...dish(), extra: 'ignored' };
    expect(await client().readDish(PULPO)).toEqual(dish());
    expect(await client().readDish(TORTILLA)).toBeNull();
  });

  it('fails on an error status and on a body that is not a dish', async () => {
    menuStatus = 503;
    await expect(client().readMenu()).rejects.toThrow('503');
    menuStatus = 404;
    await expect(client().readMenu()).rejects.toThrow('404');
    dishes[PULPO] = { id: PULPO };
    await expect(client().readDish(PULPO)).rejects.toThrow();
  });

  it('refuses an id that is not a plain id, so it never reaches another path', async () => {
    await expect(client().readDish('../menu')).rejects.toThrow('product id');
  });
});

describe('catalog copy', () => {
  it('stores each variant with the dish name and its availability', async () => {
    await saveDish(db.pool, PULPO, dish({ is_available: false }));
    expect(await findVariants(db.pool, [PULPO_MEDIA, PULPO_ENTERA, 'unknown'])).toEqual([
      { variant_id: PULPO_MEDIA, name: 'Pulpo á feira · Media', price_cents: 1100, is_available: false },
      { variant_id: PULPO_ENTERA, name: 'Pulpo á feira · Ración', price_cents: 1900, is_available: false },
    ]);
  });

  it('names a dish with one variant by the dish alone', async () => {
    await saveDish(db.pool, TORTILLA, tortilla());
    expect(await findVariants(db.pool, [TORTILLA_PINCHO])).toEqual([
      { variant_id: TORTILLA_PINCHO, name: 'Tortilla de patatas', price_cents: 350, is_available: true },
    ]);
  });

  it('replaces the variants of a dish and drops the ones the catalog removed', async () => {
    await saveDish(db.pool, PULPO, dish());
    await saveDish(db.pool, PULPO, dish({ variants: [{ id: PULPO_ENTERA, name: 'Ración', price_cents: 2000 }] }));
    expect(await findVariants(db.pool, [PULPO_MEDIA, PULPO_ENTERA])).toEqual([
      { variant_id: PULPO_ENTERA, name: 'Pulpo á feira', price_cents: 2000, is_available: true },
    ]);
  });

  it('forgets a dish the catalog no longer shows', async () => {
    await saveDish(db.pool, PULPO, dish());
    await saveDish(db.pool, PULPO, null);
    expect(await findVariants(db.pool, [PULPO_MEDIA])).toEqual([]);
  });

  it('answers no variants for an empty list, and knows when the copy is empty', async () => {
    expect(await findVariants(db.pool, [])).toEqual([]);
    expect(await hasVariants(db.pool)).toBe(false);
    await saveMenu(db.pool, [dish(), tortilla()]);
    expect(await hasVariants(db.pool)).toBe(true);
    expect(await findVariants(db.pool, [TORTILLA_PINCHO])).toHaveLength(1);
  });
});

describe('ordering events', () => {
  it('refreshes a dish on product.updated and menu.availability, and the venue rules on venue events', async () => {
    const onError = vi.fn();
    const readRules = vi.fn().mockResolvedValue(venueRules({ read_at: new Date().toISOString() }));
    const consumer = await consumeEvents({
      broker,
      pool: db.pool,
      venueId: BAR_PRAZA_VENUE_ID,
      customerData: { erase: vi.fn() },
      readRules,
      readDish: (id) => client().readDish(id),
      onError,
    });
    dishes[PULPO] = dish({ is_available: false });
    const catalog = createOutbox({ producer: 'catalog', venueId: BAR_PRAZA_VENUE_ID });
    const venue = createOutbox({ producer: 'venue', venueId: BAR_PRAZA_VENUE_ID });
    await withTransaction(db.pool, async (tx) => {
      await catalog.enqueue(tx, 'menu.availability', { product_id: PULPO, is_available: false, reason: null });
      await catalog.enqueue(tx, 'product.updated', { product_id: TORTILLA, fields: ['name'] });
      await venue.enqueue(tx, 'venue.status', {
        venue_id: BAR_PRAZA_VENUE_ID,
        accepting_orders: true,
        paused_until: null,
        reason: null,
      });
    });
    const relay = createRelay({ pool: db.pool, broker, onError });
    relay.start();
    await vi.waitFor(
      async () => {
        expect(await findVariants(db.pool, [PULPO_MEDIA])).toEqual([expect.objectContaining({ is_available: false })]);
        expect(onError.mock.calls).toEqual([]);
        expect(readRules).toHaveBeenCalled();
      },
      { timeout: 10_000 },
    );
    expect(onError).not.toHaveBeenCalled();
    await relay.stop();
    await consumer.stop();
  });
});

describe('customer.erasure_requested', () => {
  it('hands the request to the erasure of customer data', async () => {
    const erase = vi.fn().mockResolvedValue(undefined);
    const onError = vi.fn();
    const consumer = await consumeEvents({
      broker,
      pool: db.pool,
      venueId: BAR_PRAZA_VENUE_ID,
      customerData: { erase },
      readRules: vi.fn(),
      readDish: vi.fn(),
      onError,
    });
    const customers = createOutbox({ producer: 'customers', venueId: BAR_PRAZA_VENUE_ID });
    await withTransaction(db.pool, async (tx) => {
      await customers.enqueue(tx, 'customer.erasure_requested', {
        customer_id: 'user-1',
        request_id: 'req-1',
        due_at: '2027-01-13T12:00:00.000Z',
        order_ids: ['order-1'],
      });
    });
    const relay = createRelay({ pool: db.pool, broker, onError });
    relay.start();
    await vi.waitFor(() => expect(erase).toHaveBeenCalledOnce(), { timeout: 10_000 });
    expect(erase.mock.calls[0]?.[1]).toBe(BAR_PRAZA_VENUE_ID);
    expect(erase.mock.calls[0]?.[2]).toEqual({
      customer_id: 'user-1',
      request_id: 'req-1',
      due_at: '2027-01-13T12:00:00.000Z',
      order_ids: ['order-1'],
    });
    expect(onError).not.toHaveBeenCalled();
    await relay.stop();
    await consumer.stop();
  });
});
