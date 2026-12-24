import { setTimeout as sleep } from 'node:timers/promises';
import { createBroker, createOutbox, createRelay, withTransaction, type Broker } from '@barpraza/service-kit';
import {
  BAR_PRAZA_VENUE_ID,
  startMysql,
  startRabbit,
  type MysqlHandle,
  type RabbitHandle,
  type TestDatabase,
} from '@barpraza/testing';
import type { RowDataPacket } from 'mysql2';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { consumeEvents, type EventsConsumerDeps } from '../src/consumers/events.js';
import type { CatalogDish } from '../src/infrastructure/catalog-client.js';
import {
  findVariants,
  saveBundles,
  saveMenu,
  type CatalogVariant,
} from '../src/infrastructure/catalog-variants.repository.js';
import { MENU, menuDelDia } from './catalog-fixtures.js';

const CENA = '0e000000-0000-4000-8000-000000000002';
const cena = () => menuDelDia({ id: CENA, name: 'Cena', variants: [{ id: CENA, name: 'Cena', price_cents: 1800 }] });

const dishId = (n: number) => `0a000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const variantId = (n: number) => `0b000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

const plainDish = (n: number, change: Partial<CatalogDish> = {}, priceCents = 1000): CatalogDish => ({
  id: dishId(n),
  name: `Ración ${String(n)}`,
  is_available: true,
  variants: [{ id: variantId(n), name: 'Única', price_cents: priceCents }],
  ...change,
});

const plainDishes = (count: number) => Array.from({ length: count }, (_, n) => plainDish(n));

let mysql: MysqlHandle;
let rabbit: RabbitHandle;
let db: TestDatabase;
let broker: Broker;
let catalog: Map<string, CatalogDish>;

/** A RabbitMQ for this file alone, because other files also consume ordering.events on the shared one. */
async function startOwnRabbit(): Promise<RabbitHandle> {
  vi.stubEnv('BP_TEST_RABBIT_URL', undefined);
  try {
    return await startRabbit();
  } finally {
    vi.unstubAllEnvs();
  }
}

beforeAll(async () => {
  mysql = await startMysql();
  db = await mysql.createDatabase({ migrationsDir: 'migrations' });
  rabbit = await startOwnRabbit();
  broker = createBroker(rabbit.url, { declareExchanges: true });
});
afterAll(async () => {
  await broker.close();
  await rabbit.stop();
  await db.drop();
  await mysql.stop();
});
beforeEach(async () => {
  await db.pool.query('DELETE FROM inbox');
  await db.pool.query('DELETE FROM outbox');
  await db.pool.query('DELETE FROM catalog_variants');
  catalog = new Map([...plainDishes(6), menuDelDia()].map((dish) => [dish.id, dish]));
  await saveMenu(db.pool, [...catalog.values()]);
});

/** GET /products/:id answers 404 for a combo, so only GET /menu brings it. */
function currentDish(id: string): CatalogDish | null {
  const found = catalog.get(id);
  return found === undefined || found.sale_hours !== undefined ? null : found;
}

const byVariant = (a: CatalogVariant, b: CatalogVariant) => a.variant_id.localeCompare(b.variant_id);

async function savedCopy(): Promise<CatalogVariant[]> {
  const [rows] = await db.pool.query<RowDataPacket[]>('SELECT variant_id FROM catalog_variants');
  const found = await findVariants(
    db.pool,
    rows.map((row) => String(row['variant_id'])),
  );
  return found.sort(byVariant);
}

/** What the copy must hold for the catalog as it is now; every dish here has one variant. */
function expectedCopy(): CatalogVariant[] {
  return [...catalog.values()]
    .flatMap((dish) =>
      dish.variants.map((variant) => ({
        variant_id: variant.id,
        name: dish.name,
        price_cents: variant.price_cents,
        is_available: dish.is_available,
        modifier_groups: dish.modifier_groups ?? [],
        sale_hours: dish.sale_hours ?? null,
        offers: [],
      })),
    )
    .sort(byVariant);
}

async function inboxIds(): Promise<string[]> {
  const [rows] = await db.pool.query<RowDataPacket[]>('SELECT message_id FROM inbox');
  return rows.map((row) => String(row['message_id'])).sort();
}

async function parkedMessages(): Promise<number> {
  const channel = await broker.channel();
  const { messageCount } = await channel.checkQueue('ordering.events.dlq');
  await channel.close();
  return messageCount;
}

const outbox = createOutbox({ producer: 'catalog', venueId: BAR_PRAZA_VENUE_ID });

const announce = (productId: string) =>
  withTransaction(db.pool, (tx) => outbox.enqueue(tx, 'product.updated', { product_id: productId, fields: ['name'] }));

/** Runs the consumer and the relay while the work runs, and stops both also when it fails. */
async function whileConsuming(
  deps: Pick<EventsConsumerDeps, 'readDish' | 'readMenu' | 'onError'>,
  work: () => Promise<void>,
): Promise<void> {
  const consumer = await consumeEvents({
    broker,
    pool: db.pool,
    venueId: BAR_PRAZA_VENUE_ID,
    customerData: { erase: vi.fn() },
    readRules: vi.fn(),
    ...deps,
  });
  const relay = createRelay({ pool: db.pool, broker, intervalMs: 20, onError: deps.onError });
  relay.start();
  try {
    await work();
  } finally {
    await relay.stop();
    await consumer.stop();
  }
}

const waitForInbox = (ids: string[]) =>
  vi.waitFor(async () => expect(await inboxIds()).toEqual([...ids].sort()), { timeout: 60_000, interval: 100 });

describe('saveBundles', () => {
  it('finishes while another transaction holds a dish that is not a combo', async () => {
    await saveMenu(db.pool, plainDishes(60));
    const holder = await db.pool.getConnection();
    const writer = await db.pool.getConnection();
    try {
      await holder.beginTransaction();
      await holder.query('SELECT 1 FROM catalog_variants WHERE variant_id = ? FOR UPDATE', [variantId(3)]);
      await writer.query('SET SESSION innodb_lock_wait_timeout = 2');
      await saveBundles(writer, [cena()]);
    } finally {
      await holder.rollback();
      holder.release();
      writer.destroy();
    }
    const names = (await savedCopy()).filter((variant) => variant.sale_hours !== null).map((variant) => variant.name);
    expect(names).toEqual(['Cena']);
  });
});

describe('catalog messages at the same time', () => {
  it('leave the copy as the catalog is, with no error', async () => {
    catalog.set(CENA, cena());
    await saveBundles(db.pool, [...catalog.values()]);
    const onError = vi.fn();
    let reads = 0;
    const delay = () => sleep(((reads++ * 7) % 5) * 10);
    const deps = {
      readDish: async (id: string) => {
        const seen = currentDish(id);
        await delay();
        return seen;
      },
      readMenu: async () => {
        const seen = [...catalog.values()];
        await delay();
        return seen;
      },
      onError,
    };

    const changeAndAnnounce = (from: number) =>
      withTransaction(db.pool, async (tx) => {
        const ids: string[] = [];
        for (let n = from; n < from + 9; n++) {
          const isAvailable = n % 4 !== 0;
          const changed = plainDish(n % 6, { is_available: isAvailable }, 1000 + n);
          catalog.set(changed.id, changed);
          const id =
            n % 2 === 0
              ? await outbox.enqueue(tx, 'product.updated', { product_id: changed.id, fields: ['price'] })
              : await outbox.enqueue(tx, 'menu.availability', {
                  product_id: changed.id,
                  is_available: isAvailable,
                  reason: null,
                });
          ids.push(id);
        }
        return ids;
      });

    await whileConsuming(deps, async () => {
      const ids = await changeAndAnnounce(1);
      catalog.set(MENU, menuDelDia({ variants: [{ id: MENU, name: 'Menú del día', price_cents: 1500 }] }));
      ids.push(await announce(MENU));
      ids.push(...(await changeAndAnnounce(10)));
      catalog.delete(CENA);
      ids.push(await announce(CENA));
      expect(ids).toHaveLength(20);
      await waitForInbox(ids);
    });

    expect(onError.mock.calls).toEqual([]);
    expect(await savedCopy()).toEqual(expectedCopy());
  });

  it('keep the newest state of a dish when an older message reads the catalog slowly', async () => {
    const onError = vi.fn();
    const readDish = vi.fn(async (id: string) => {
      const seen = currentDish(id);
      if (readDish.mock.calls.length === 1) await sleep(1500);
      return seen;
    });
    const deps = { readDish, readMenu: () => Promise.resolve([...catalog.values()]), onError };

    await whileConsuming(deps, async () => {
      const older = await announce(dishId(1));
      await vi.waitFor(() => expect(readDish).toHaveBeenCalledOnce(), { timeout: 10_000 });
      catalog.set(dishId(1), plainDish(1, { name: 'Ración nueva' }, 1250));
      const newer = await announce(dishId(1));
      await waitForInbox([older, newer]);
    });

    expect(onError.mock.calls).toEqual([]);
    expect(await savedCopy()).toEqual(expectedCopy());
  });
});

describe('a catalog message that MySQL stops with a deadlock', () => {
  it('is tried again and applied once', async () => {
    const onError = vi.fn();
    const rival = await db.pool.getConnection();
    let messageId = '';
    let rivalDone: Promise<unknown> = Promise.resolve();

    /** Holds the dish, then waits for the inbox row of the message. Its many rows make MySQL stop the message instead. */
    async function startDeadlock(): Promise<void> {
      await rival.beginTransaction();
      const rows = Array.from({ length: 200 }, (_, n) => [`rival-${String(n)}`]);
      await rival.query('INSERT INTO inbox (message_id) VALUES ?', [rows]);
      await rival.query('SELECT 1 FROM catalog_variants WHERE product_id = ? FOR UPDATE', [dishId(1)]);
      rivalDone = rival
        .query('SELECT 1 FROM inbox WHERE message_id = ? FOR UPDATE', [messageId])
        .finally(() => rival.rollback());
      rivalDone.catch(() => undefined);
    }

    const readDish = vi.fn(async (id: string) => {
      if (readDish.mock.calls.length === 1) await startDeadlock();
      return currentDish(id);
    });
    const deps = { readDish, readMenu: () => Promise.resolve([...catalog.values()]), onError };

    catalog.set(dishId(1), plainDish(1, { is_available: false }, 1300));
    messageId = await announce(dishId(1));
    try {
      await whileConsuming(deps, () => waitForInbox([messageId]));
      await rivalDone;
    } finally {
      rival.destroy();
    }

    expect(onError.mock.calls).toEqual([[expect.objectContaining({ code: 'ER_LOCK_DEADLOCK' })]]);
    expect(readDish).toHaveBeenCalledTimes(2);
    expect(await savedCopy()).toEqual(expectedCopy());
    expect(await inboxIds()).toEqual([messageId]);
    expect(await parkedMessages()).toBe(0);
  });
});
