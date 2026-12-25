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
import {
  findVariants,
  hasVariants,
  saveBundles,
  saveDish,
  saveMenu,
} from '../src/infrastructure/catalog-variants.repository.js';
import {
  BURGER,
  BURGER_UNICA,
  EXTRAS,
  MENU,
  PRIMERO_PULPO,
  PULPO,
  PULPO_ENTERA,
  PULPO_MEDIA,
  PUNTO,
  TORTILLA,
  TORTILLA_PINCHO,
  burger,
  dish,
  menuDelDia,
  menuWithoutPulpo,
  tortilla,
} from './catalog-fixtures.js';
import { venueRules } from './venue-fixtures.js';

let dishes: Record<string, unknown> = {};
let menuStatus = 200;
let menu: object = {};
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
      res.end(JSON.stringify(menu));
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
  menu = { categories: [{ slug: 'raciones', name: 'Raciones', items: [dish(), tortilla()] }] };
  await db.pool.query('DELETE FROM catalog_variants');
});

const client = () => createCatalogClient({ catalogUrl });

/** The menú del día as GET /menu of the catalog serves it. */
const servedBundle = () => {
  const { id, name, modifier_groups: courses = [], sale_hours: hours } = menuDelDia();
  return {
    id,
    name,
    description: 'Con pan y agua',
    price_cents: 1400,
    ...hours,
    courses: courses.map((course) => ({
      name: course.name,
      options: course.modifiers.map((option) => ({ ...option, allergens: [] })),
    })),
  };
};

describe('catalog client', () => {
  it('reads every dish of the menu', async () => {
    expect(await client().readMenu()).toEqual([dish(), tortilla()]);
  });

  it('reads the modifier groups of a dish, and each bundle as a dish after all the others', async () => {
    menu = {
      categories: [
        { slug: 'raciones', name: 'Raciones', items: [burger()] },
        { slug: 'bocadillos', name: 'Bocadillos', items: [{ ...tortilla(), modifier_groups: [] }] },
      ],
      bundles: [servedBundle()],
    };
    expect(await client().readMenu()).toEqual([burger(), { ...tortilla(), modifier_groups: [] }, menuDelDia()]);
  });

  it.each([
    ['both dates', { starts_on: '2026-12-24', ends_on: '2026-12-31' }],
    ['null dates', { starts_on: null, ends_on: null }],
  ])('reads %s of a bundle into its hours, and the copy keeps them', async (_name, dates) => {
    menu = { categories: [], bundles: [{ ...servedBundle(), ...dates }] };
    const dishes = await client().readMenu();
    expect(dishes.map((bundle) => bundle.sale_hours)).toEqual([{ ...menuDelDia().sale_hours, ...dates }]);
    await saveMenu(db.pool, dishes);
    expect((await findVariants(db.pool, [MENU]))[0]?.sale_hours).toEqual({ ...menuDelDia().sale_hours, ...dates });
  });

  it('fails on a bundle whose date is not a text', async () => {
    menu = { categories: [], bundles: [{ ...servedBundle(), ends_on: 20261231 }] };
    await expect(client().readMenu()).rejects.toThrow();
  });

  it('reads the modifier groups of one dish', async () => {
    dishes[BURGER] = burger();
    expect(await client().readDish(BURGER)).toEqual(burger());
  });

  it('fails on a bundle that is not complete', async () => {
    menu = { categories: [], bundles: [{ id: MENU, name: 'Menú del día' }] };
    await expect(client().readMenu()).rejects.toThrow();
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
      {
        variant_id: PULPO_MEDIA,
        name: 'Pulpo á feira · Media',
        price_cents: 1100,
        is_available: false,
        modifier_groups: [],
        sale_hours: null,
        offers: [],
      },
      {
        variant_id: PULPO_ENTERA,
        name: 'Pulpo á feira · Ración',
        price_cents: 1900,
        is_available: false,
        modifier_groups: [],
        sale_hours: null,
        offers: [],
      },
    ]);
  });

  it('names a dish with one variant by the dish alone', async () => {
    await saveDish(db.pool, TORTILLA, tortilla());
    expect(await findVariants(db.pool, [TORTILLA_PINCHO])).toEqual([
      {
        variant_id: TORTILLA_PINCHO,
        name: 'Tortilla de patatas',
        price_cents: 350,
        is_available: true,
        modifier_groups: [],
        sale_hours: null,
        offers: [],
      },
    ]);
  });

  it('replaces the variants of a dish and drops the ones the catalog removed', async () => {
    await saveDish(db.pool, PULPO, dish());
    await saveDish(db.pool, PULPO, dish({ variants: [{ id: PULPO_ENTERA, name: 'Ración', price_cents: 2000 }] }));
    expect(await findVariants(db.pool, [PULPO_MEDIA, PULPO_ENTERA])).toEqual([
      {
        variant_id: PULPO_ENTERA,
        name: 'Pulpo á feira',
        price_cents: 2000,
        is_available: true,
        modifier_groups: [],
        sale_hours: null,
        offers: [],
      },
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

describe('catalog copy of modifiers and bundles', () => {
  it('stores the offers of each size', async () => {
    const offer = { price_cents: 280, days: [5], starts_at: '17:00', ends_at: '24:00', channels: ['bar'] };
    const variants = tortilla().variants.map((variant) => ({ ...variant, offers: [offer] }));
    await saveDish(db.pool, TORTILLA, { ...tortilla(), variants });
    expect((await findVariants(db.pool, [TORTILLA_PINCHO]))[0]?.offers).toEqual([offer]);
  });

  it('stores the modifier groups of a dish and the hours of a bundle', async () => {
    await saveMenu(db.pool, [burger(), menuDelDia()]);
    expect(await findVariants(db.pool, [BURGER_UNICA, MENU])).toEqual([
      {
        variant_id: BURGER_UNICA,
        name: 'Hamburguesa',
        price_cents: 900,
        is_available: true,
        modifier_groups: [PUNTO, EXTRAS],
        sale_hours: null,
        offers: [],
      },
      {
        variant_id: MENU,
        name: 'Menú del día',
        price_cents: 1400,
        is_available: true,
        modifier_groups: menuDelDia().modifier_groups,
        sale_hours: menuDelDia().sale_hours,
        offers: [],
      },
    ]);
  });

  it('saveBundles replaces every bundle and leaves the dishes alone', async () => {
    await saveMenu(db.pool, [dish(), menuDelDia()]);
    const id = '0e000000-0000-4000-8000-000000000002';
    const supper = menuDelDia({ id, name: 'Cena', variants: [{ id, name: 'Cena', price_cents: 1800 }] });
    await saveBundles(db.pool, [burger(), supper]);
    const found = await findVariants(db.pool, [PULPO_MEDIA, BURGER_UNICA, MENU, id]);
    expect(found.map((variant) => variant.name)).toEqual(['Pulpo á feira · Media', 'Cena']);
  });

  it('saveBundles forgets the bundles when the menu has none', async () => {
    await saveMenu(db.pool, [dish(), menuDelDia()]);
    await saveBundles(db.pool, [dish()]);
    expect(await findVariants(db.pool, [MENU])).toEqual([]);
    expect(await findVariants(db.pool, [PULPO_MEDIA])).toHaveLength(1);
  });
});

describe('ordering events', () => {
  it.each([
    ['product.updated', { product_id: MENU, fields: ['bundle'] }],
    ['menu.availability', { product_id: PULPO, is_available: false, reason: null }],
  ] as const)('refreshes the bundles on %s', async (type, data) => {
    await saveMenu(db.pool, [menuDelDia()]);
    const onError = vi.fn();
    const consumer = await consumeEvents({
      broker,
      pool: db.pool,
      venueId: BAR_PRAZA_VENUE_ID,
      customerData: { erase: vi.fn() },
      readRules: vi.fn(),
      readDish: () => Promise.resolve(null),
      readMenu: () => Promise.resolve([menuWithoutPulpo()]),
      onError,
    });
    const catalog = createOutbox({ producer: 'catalog', venueId: BAR_PRAZA_VENUE_ID });
    await withTransaction(db.pool, (tx) =>
      type === 'product.updated'
        ? catalog.enqueue(tx, type, { ...data, fields: [...data.fields] })
        : catalog.enqueue(tx, type, data),
    );
    const relay = createRelay({ pool: db.pool, broker, onError });
    relay.start();
    await vi.waitFor(
      async () => {
        const [bundle] = await findVariants(db.pool, [MENU]);
        const option = bundle?.modifier_groups[0]?.modifiers.find((modifier) => modifier.id === PRIMERO_PULPO);
        expect(option?.is_available).toBe(false);
      },
      { timeout: 10_000 },
    );
    expect(onError).not.toHaveBeenCalled();
    await relay.stop();
    await consumer.stop();
  });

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
      readMenu: () => client().readMenu(),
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
      readMenu: vi.fn(),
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
