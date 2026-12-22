import { createHash } from 'node:crypto';
import { withTransaction } from '@barpraza/service-kit';
import { BAR_PRAZA_VENUE_ID, startMysql, type MysqlHandle, type TestDatabase } from '@barpraza/testing';
import type { RowDataPacket } from 'mysql2';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createCheckoutService, type CheckoutService, type PlaceInput } from '../src/application/checkout.service.js';
import { createSlotsService } from '../src/application/slots.service.js';
import { OrderError } from '../src/domain/order-state.js';
import type { PromoClient } from '../src/infrastructure/promo-client.js';
import { saveMenu } from '../src/infrastructure/catalog-variants.repository.js';
import { saveRules } from '../src/infrastructure/venue-rules.repository.js';
import { PULPO_ENTERA, PULPO_MEDIA, TORTILLA_PINCHO, dish, tortilla } from './catalog-fixtures.js';
import { venueRules } from './venue-fixtures.js';

const startSaga = vi.fn().mockResolvedValue(undefined);
let mysql: MysqlHandle;
let db: TestDatabase;
let now: Date;
const readMenu = vi.fn();

beforeAll(async () => {
  mysql = await startMysql();
  db = await mysql.createDatabase({ migrationsDir: 'migrations' });
});
afterAll(async () => {
  await db.drop();
  await mysql.stop();
});
beforeEach(async () => {
  now = new Date('2026-11-20T12:02:00.000Z');
  for (const table of [
    'order_events',
    'order_items',
    'orders',
    'order_counters',
    'pickup_slots',
    'outbox',
    'catalog_variants',
    'venue_rules',
  ]) {
    await db.pool.query(`DELETE FROM ${table}`);
  }
  await saveRules(db.pool, BAR_PRAZA_VENUE_ID, venueRules({ read_at: '2026-11-20T08:00:00.000Z' }));
  await saveMenu(db.pool, [dish(), tortilla()]);
  readMenu.mockReset().mockResolvedValue([dish(), tortilla()]);
});

const service = (promo?: PromoClient): CheckoutService => {
  const clock = () => now;
  const slots = createSlotsService({ pool: db.pool, venueId: BAR_PRAZA_VENUE_ID, readRules: vi.fn(), now: clock });
  return createCheckoutService({
    pool: db.pool,
    venueId: BAR_PRAZA_VENUE_ID,
    saga: { start: startSaga },
    slots,
    readMenu,
    ...(promo === undefined ? {} : { promo }),
    now: clock,
  });
};

const cart = (change: Partial<PlaceInput> = {}): PlaceInput => ({
  items: [
    { variant_id: PULPO_MEDIA, qty: 2, note: 'sin pimentón' },
    { variant_id: TORTILLA_PINCHO, qty: 1 },
  ],
  pickup: 'asap',
  customer_name: 'Ana',
  ...change,
});

const place = (input = cart()) => withTransaction(db.pool, (tx) => service().place(tx, input));

async function refusal(promise: Promise<unknown>): Promise<OrderError> {
  const error = await promise.catch((caught: unknown) => caught);
  expect(error).toBeInstanceOf(OrderError);
  return error as OrderError;
}

describe('quote', () => {
  it('prices the cart from ordering’s copy of the catalog and takes the first free slot for asap', async () => {
    const quote = await service().quote(cart());
    expect(quote).toEqual({
      items: [
        {
          variant_id: PULPO_MEDIA,
          name: 'Pulpo á feira · Media',
          qty: 2,
          unit_price_cents: 1100,
          line_cents: 2200,
          note: 'sin pimentón',
          modifiers: [],
        },
        {
          variant_id: TORTILLA_PINCHO,
          name: 'Tortilla de patatas',
          qty: 1,
          unit_price_cents: 350,
          line_cents: 350,
          note: null,
          modifiers: [],
        },
      ],
      subtotal_cents: 2550,
      discount_cents: 0,
      total_cents: 2550,
      pickup_at: '2026-11-20T12:30:00.000Z',
      warnings: [],
    });
  });

  it('accepts a free slot named by its time', async () => {
    expect((await service().quote(cart({ pickup: '2026-11-20T13:00:00.000Z' }))).pickup_at).toBe(
      '2026-11-20T13:00:00.000Z',
    );
  });

  it('refuses an unknown or sold-out variant with product_unavailable', async () => {
    expect((await refusal(service().quote(cart({ items: [{ variant_id: 'nope', qty: 1 }] })))).body()).toEqual({
      error: { code: 'product_unavailable', message: 'A product in the cart is not available', variant_id: 'nope' },
    });
    await saveMenu(db.pool, [dish({ is_available: false })]);
    const error = await refusal(service().quote(cart({ items: [{ variant_id: PULPO_ENTERA, qty: 1 }] })));
    expect(error.status).toBe(409);
    expect(error.details).toEqual({ variant_id: PULPO_ENTERA });
  });

  it('fills an empty copy of the catalog from the menu once', async () => {
    await db.pool.query('DELETE FROM catalog_variants');
    await service().quote(cart());
    await service().quote(cart());
    expect(readMenu).toHaveBeenCalledTimes(1);
  });

  it('refuses with not_accepting_orders while paused or with no slot left today', async () => {
    await saveRules(
      db.pool,
      BAR_PRAZA_VENUE_ID,
      venueRules({ read_at: '2026-11-20T09:00:00.000Z', paused: true, paused_until: null }),
    );
    expect((await refusal(service().quote(cart()))).code).toBe('not_accepting_orders');
    expect((await refusal(service().quote(cart({ pickup: '2026-11-20T13:00:00.000Z' })))).code).toBe(
      'not_accepting_orders',
    );
  });

  it('refuses a time that is not a free slot with slot_full', async () => {
    expect((await refusal(service().quote(cart({ pickup: '2026-11-20T13:07:00.000Z' })))).code).toBe('slot_full');
    expect((await refusal(service().quote(cart({ pickup: 'tomorrow' })))).code).toBe('slot_full');
  });

  it('merges two lines of the same variant into the right count of lookups', async () => {
    const quote = await service().quote(
      cart({
        items: [
          { variant_id: PULPO_MEDIA, qty: 1 },
          { variant_id: PULPO_MEDIA, qty: 3 },
        ],
      }),
    );
    expect(quote.total_cents).toBe(4400);
  });
});

describe('place', () => {
  it('starts the order saga in the same transaction with the variant lines', async () => {
    startSaga.mockClear();
    const placed = await place();
    expect(startSaga).toHaveBeenCalledWith(expect.anything(), placed.id, [
      { variant_id: PULPO_MEDIA, qty: 2 },
      { variant_id: TORTILLA_PINCHO, qty: 1 },
    ]);
  });

  it('stores how the customer pays, at the counter unless they chose online', async () => {
    const counter = await place();
    const online = await place(cart({ payment_mode: 'online' }));
    const [rows] = await db.pool.query<RowDataPacket[]>('SELECT id, payment_mode FROM orders WHERE id IN (?, ?)', [
      counter.id,
      online.id,
    ]);
    const modes = Object.fromEntries(rows.map((row) => [String(row['id']), row['payment_mode']]));
    expect(modes).toEqual({ [counter.id]: 'at_pickup', [online.id]: 'online' });
  });

  it('saves nothing when the saga cannot start', async () => {
    startSaga.mockRejectedValueOnce(new Error('saga down'));
    await expect(place()).rejects.toThrow('saga down');
    const [rows] = await db.pool.query<RowDataPacket[]>('SELECT COUNT(*) AS n FROM orders');
    expect(Number(rows[0]?.['n'])).toBe(0);
  });

  it('saves the order with its lines, a number, a hashed tracking token and order.created', async () => {
    const placed = await place(
      cart({
        customer_email: 'ana@example.test',
        customer_phone: '+34 600 111 222',
        notes: 'Llamo al llegar',
        locale: 'gl',
      }),
    );
    expect(placed).toMatchObject({
      number: '1',
      status: 'new',
      channel: 'app',
      customer_name: 'Ana',
      pickup_at: '2026-11-20T12:30:00.000Z',
      placed_at: '2026-11-20T12:02:00.000Z',
      total_cents: 2550,
    });
    expect(placed.tracking_token).toMatch(/^[0-9a-f]{32}$/);
    expect(placed.items).toHaveLength(2);
    const [[order]] = await db.pool.query<RowDataPacket[]>('SELECT * FROM orders WHERE id = ?', [placed.id]);
    expect(order).toMatchObject({
      tracking_token_hash: createHash('sha256').update(placed.tracking_token).digest('hex'),
      customer_email: 'ana@example.test',
      locale: 'gl',
      notes: 'Llamo al llegar',
      business_date: expect.any(Date),
      is_asap: 1,
    });
    const [events] = await db.pool.query<RowDataPacket[]>('SELECT type, payload FROM outbox');
    expect(events).toEqual([
      {
        type: 'order.created',
        payload: expect.objectContaining({
          data: {
            order_id: placed.id,
            number: 1,
            channel: 'app',
            total_cents: 2550,
            pickup_at: '2026-11-20T12:30:00.000Z',
            customer_email: 'ana@example.test',
            customer_id: null,
            locale: 'gl',
            customer_name: 'Ana',
            customer_phone: '+34 600 111 222',
            tracking_token_hash: createHash('sha256').update(placed.tracking_token).digest('hex'),
            promotion_id: null,
            discount_cents: 0,
            items: placed.items.map((item) => ({ variant_id: item.variant_id, name: item.name, qty: item.qty })),
          },
        }),
      },
    ]);
    const [history] = await db.pool.query<RowDataPacket[]>('SELECT type, to_status, actor_kind FROM order_events');
    expect(history).toEqual([{ type: 'created', to_status: 'new', actor_kind: 'customer' }]);
  });

  it('numbers the orders of one business date in turn and starts again the next day', async () => {
    expect((await place()).number).toBe('1');
    expect((await place()).number).toBe('2');
    now = new Date('2026-11-21T12:02:00.000Z');
    expect((await place()).number).toBe('1');
  });

  it('marks a chosen time as not asap and keeps the default locale es', async () => {
    const placed = await place(cart({ pickup: '2026-11-20T13:00:00.000Z' }));
    const [[order]] = await db.pool.query<RowDataPacket[]>(
      'SELECT is_asap, locale, customer_email FROM orders WHERE id = ?',
      [placed.id],
    );
    expect(order).toEqual({ is_asap: 0, locale: 'es', customer_email: null });
  });

  it('gives the last place of a slot to one order and refuses the next with slot_full', async () => {
    const time = '2026-11-20T13:00:00.000Z';
    await db.pool.query('INSERT INTO pickup_slots (venue_id, starts_at, capacity, reserved) VALUES (?, ?, 4, 3)', [
      BAR_PRAZA_VENUE_ID,
      new Date(time),
    ]);
    const results = await Promise.allSettled([place(cart({ pickup: time })), place(cart({ pickup: time }))]);
    expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
    const failed = results.find((result) => result.status === 'rejected');
    expect((failed?.reason as OrderError).code).toBe('slot_full');
    const [[slot]] = await db.pool.query<RowDataPacket[]>('SELECT reserved FROM pickup_slots WHERE starts_at = ?', [
      new Date(time),
    ]);
    expect(slot?.['reserved']).toBe(4);
  });

  it.each(['asap', '2026-11-21T01:15:00.000Z'])(
    'takes an order after 02:00 when the bar is still open: %s',
    async (pickup) => {
      now = new Date('2026-11-21T00:50:00.000Z');
      const shifts = [{ opens_at: '06:00', closes_at: '05:59' }];
      const week = [1, 2, 3, 4, 5, 6, 7].map((weekday) => ({ weekday, shifts }));
      await saveRules(db.pool, BAR_PRAZA_VENUE_ID, venueRules({ read_at: '2026-11-20T09:00:00.000Z', week }));
      expect((await place(cart({ pickup }))).pickup_at).toBe('2026-11-21T01:15:00.000Z');
      const [[slot]] = await db.pool.query<RowDataPacket[]>('SELECT capacity, reserved FROM pickup_slots');
      expect(slot).toEqual({ capacity: 4, reserved: 1 });
    },
  );

  it('lets an unexpected database error through', async () => {
    const broken = { query: () => Promise.reject(new Error('db down')) };
    const slots = {
      free: () =>
        Promise.resolve({
          date: '2026-11-20',
          asap: { starts_at: '2026-11-20T12:30:00.000Z', remaining: 4 },
          slots: [],
        }),
    };
    const checkout = createCheckoutService({
      pool: db.pool,
      venueId: BAR_PRAZA_VENUE_ID,
      saga: { start: startSaga },
      slots,
      readMenu,
      now: () => now,
    });
    await expect(checkout.place(broken as never, cart())).rejects.toThrow('db down');
  });

  it('takes the capacity of a slot whose last place went while the order was priced', async () => {
    let calls = 0;
    const asap = { starts_at: '2026-11-20T12:30:00.000Z', remaining: 4 };
    const slots = {
      free: () => {
        calls += 1;
        return Promise.resolve({ date: '2026-11-20', asap, slots: calls === 1 ? [asap] : [] });
      },
    };
    const checkout = createCheckoutService({
      pool: db.pool,
      venueId: BAR_PRAZA_VENUE_ID,
      saga: { start: startSaga },
      slots,
      readMenu,
    });
    const error = await refusal(withTransaction(db.pool, (tx) => checkout.place(tx, cart())));
    expect(error.code).toBe('slot_full');
  });
});

describe('an order at a table', () => {
  const table = { id: '44444444-4444-4444-8444-444444444444', label: '4' };
  const tableCart = (change: Partial<PlaceInput> = {}) => cart({ pickup: 'table', table, ...change });
  const READY_AT = '2026-11-20T12:22:00.000Z';

  it('stores the table and says channel table in the answer and in order.created', async () => {
    const placed = await place(tableCart());
    expect(placed).toMatchObject({ channel: 'table', pickup_at: READY_AT });
    const [[order]] = await db.pool.query<RowDataPacket[]>(
      'SELECT channel, table_id, table_label, is_asap, pickup_at FROM orders',
    );
    expect(order).toEqual({
      channel: 'table',
      table_id: table.id,
      table_label: '4',
      is_asap: 1,
      pickup_at: new Date(READY_AT),
    });
    const [[event]] = await db.pool.query<RowDataPacket[]>("SELECT payload FROM outbox WHERE type = 'order.created'");
    expect(event?.['payload'].data).toMatchObject({ order_id: placed.id, channel: 'table', pickup_at: READY_AT });
  });

  it('stores no table for any other order', async () => {
    expect((await place()).channel).toBe('app');
    const [[order]] = await db.pool.query<RowDataPacket[]>('SELECT channel, table_id, table_label FROM orders');
    expect(order).toEqual({ channel: 'app', table_id: null, table_label: null });
  });

  it('never reads or writes a pickup slot', async () => {
    const free = vi.fn().mockRejectedValue(new Error('the pickup slots were read'));
    const checkout = createCheckoutService({
      pool: db.pool,
      venueId: BAR_PRAZA_VENUE_ID,
      saga: { start: startSaga },
      slots: { free, tableReadyAt: () => Promise.resolve(READY_AT) },
      readMenu,
      now: () => now,
    });
    expect((await checkout.quote(cart({ pickup: 'table' }))).pickup_at).toBe(READY_AT);
    await withTransaction(db.pool, async (tx) => {
      const query = vi.spyOn(tx, 'query');
      expect((await checkout.place(tx, tableCart())).pickup_at).toBe(READY_AT);
      const statements = query.mock.calls.map(([sql]) => String(sql));
      expect(statements.join()).toContain('INSERT INTO orders');
      expect(statements.join()).not.toContain('pickup_slots');
      query.mockRestore();
    });
    expect(free).not.toHaveBeenCalled();
  });

  it('is taken before closing, when no pickup time is left', async () => {
    now = new Date('2026-11-21T00:45:00.000Z');
    expect((await refusal(place())).code).toBe('not_accepting_orders');
    expect((await place(tableCart())).pickup_at).toBe('2026-11-21T01:05:00.000Z');
  });

  it('is refused before the bar opens, when a pickup order for later is still fine', async () => {
    now = new Date('2026-11-20T10:00:00.000Z');
    for (const attempt of [() => service().quote(cart({ pickup: 'table' })), () => place(tableCart())]) {
      const error = await refusal(attempt());
      expect([error.status, error.code]).toEqual([409, 'not_accepting_orders']);
    }
    expect((await place()).pickup_at).toBe('2026-11-20T11:00:00.000Z');
  });
});

describe('promo codes', () => {
  const GUEST_ORDER = 1;
  const promo = (result: Awaited<ReturnType<PromoClient>>) => vi.fn<PromoClient>().mockResolvedValue(result);
  const row = async () => {
    const [rows] = await db.pool.query<RowDataPacket[]>(
      'SELECT subtotal_cents, discount_cents, total_cents, promotion_id FROM orders',
    );
    return rows[GUEST_ORDER - 1];
  };

  it('takes the discount off the total and asks growth with the subtotal and the customer', async () => {
    const ask = promo({ promotion_id: 'p-1', discount_cents: 255 });
    const quote = await service(ask).quote(cart({ promo_code: 'VERANO10' }), 'c-1');
    expect(quote).toMatchObject({ subtotal_cents: 2550, discount_cents: 255, total_cents: 2295, warnings: [] });
    expect(ask).toHaveBeenCalledWith({ code: 'VERANO10', subtotal_cents: 2550, customer_id: 'c-1' });
  });

  it('does not ask growth for a cart without a code', async () => {
    const ask = promo({ promotion_id: 'p-1', discount_cents: 1 });
    expect((await service(ask).quote(cart())).discount_cents).toBe(0);
    expect(ask).not.toHaveBeenCalled();
  });

  it.each(['promo_invalid', 'promo_expired', 'promo_used_up', 'promo_min_basket'])(
    'refuses with 409 %s',
    async (code) => {
      const error = await refusal(service(promo({ refusal: code })).quote(cart({ promo_code: 'X' })));
      expect([error.status, error.code]).toEqual([409, code]);
    },
  );

  it('ignores the code with a warning while growth is down or no client is wired', async () => {
    for (const checkout of [service(promo('unavailable')), service()]) {
      const quote = await checkout.quote(cart({ promo_code: 'X' }));
      expect(quote).toMatchObject({ discount_cents: 0, total_cents: 2550, warnings: ['PROMO_UNAVAILABLE'] });
    }
  });

  it('stores the discount and the promotion on the order and tells growth in order.created', async () => {
    const placed = await withTransaction(db.pool, (tx) =>
      service(promo({ promotion_id: 'p-1', discount_cents: 255 })).place(tx, cart({ promo_code: 'X' }), 'c-1'),
    );
    expect(placed.total_cents).toBe(2295);
    expect(await row()).toMatchObject({
      subtotal_cents: 2550,
      discount_cents: 255,
      total_cents: 2295,
      promotion_id: 'p-1',
    });
    const [events] = await db.pool.query<RowDataPacket[]>("SELECT payload FROM outbox WHERE type = 'order.created'");
    const payload = events[0]?.['payload'];
    const data = (typeof payload === 'string' ? JSON.parse(payload) : payload).data;
    expect(data).toMatchObject({ promotion_id: 'p-1', discount_cents: 255, total_cents: 2295 });
  });

  it('places the order at full price with no promotion while growth is down', async () => {
    await withTransaction(db.pool, (tx) => service(promo('unavailable')).place(tx, cart({ promo_code: 'X' })));
    expect(await row()).toMatchObject({ discount_cents: 0, total_cents: 2550, promotion_id: null });
  });

  it('places no order when growth refuses the code', async () => {
    const error = await refusal(
      withTransaction(db.pool, (tx) =>
        service(promo({ refusal: 'promo_expired' })).place(tx, cart({ promo_code: 'X' })),
      ),
    );
    expect(error.code).toBe('promo_expired');
    expect(await row()).toBeUndefined();
  });
});
