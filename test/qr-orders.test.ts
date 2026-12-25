import { randomUUID } from 'node:crypto';
import { byIp, createAuth, createLogger, createMemoryStore, rateLimit, type Broker } from '@barpraza/service-kit';
import {
  BAR_PRAZA_VENUE_ID,
  expectMatchesOpenApi,
  startMysql,
  startTestJwks,
  type MysqlHandle,
  type TestDatabase,
  type TestJwks,
} from '@barpraza/testing';
import type { RowDataPacket } from 'mysql2';
import request, { type Response } from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildApp } from '../src/app.js';
import { createCheckoutService } from '../src/application/checkout.service.js';
import { createSlotsService } from '../src/application/slots.service.js';
import type { VenueRules } from '../src/domain/slots.js';
import type { createBookingClient } from '../src/infrastructure/booking-client.js';
import type { PromoClient } from '../src/infrastructure/promo-client.js';
import { saveMenu } from '../src/infrastructure/catalog-variants.repository.js';
import { saveRules } from '../src/infrastructure/venue-rules.repository.js';
import { PULPO_MEDIA, dish, tortilla } from './catalog-fixtures.js';
import { venueRules } from './venue-fixtures.js';

const TOKEN = 'a'.repeat(32);
const OTHER_TOKEN = 'b'.repeat(32);
const THIRD_TOKEN = 'c'.repeat(32);
const TABLES: Record<string, { table_id: string; table_label: string }> = {
  [TOKEN]: { table_id: '44444444-4444-4444-8444-444444444444', table_label: '4' },
  [OTHER_TOKEN]: { table_id: '55555555-5555-4555-8555-555555555555', table_label: '7' },
};
const WRITTEN_TABLES = [
  'order_events',
  'order_items',
  'orders',
  'order_counters',
  'pickup_slots',
  'outbox',
  'idempotency_keys',
];

const broker = { channel: () => Promise.resolve({ close: () => Promise.resolve() }) } as unknown as Broker;
const now = () => new Date('2026-11-20T12:02:00.000Z');
const resolveQr = vi.fn<ReturnType<typeof createBookingClient>>();
const promo = vi.fn<PromoClient>();
const startSaga = vi.fn().mockResolvedValue(undefined);
const readRules = vi.fn();

let mysql: MysqlHandle;
let db: TestDatabase;
let jwks: TestJwks;
let limits: { token: number; ip: number };

beforeAll(async () => {
  mysql = await startMysql();
  db = await mysql.createDatabase({ migrationsDir: 'migrations' });
  jwks = await startTestJwks();
});
afterAll(async () => {
  await jwks.close();
  await db.drop();
  await mysql.stop();
});
beforeEach(async () => {
  limits = { token: 100, ip: 100 };
  resolveQr.mockReset().mockImplementation((token) => Promise.resolve(TABLES[token] ?? 'not_found'));
  promo.mockReset().mockResolvedValue({ promotion_id: 'p-1', discount_cents: 100 });
  for (const table of [...WRITTEN_TABLES, 'venue_rules']) await db.pool.query(`DELETE FROM ${table}`);
  await saveRules(db.pool, BAR_PRAZA_VENUE_ID, venueRules());
  await saveMenu(db.pool, [dish(), tortilla()]);
});

const slots = () => createSlotsService({ pool: db.pool, venueId: BAR_PRAZA_VENUE_ID, readRules, now });
const app = () =>
  buildApp({
    serviceName: 'bp-ordering',
    display: { ready: vi.fn() },
    pool: db.pool,
    logger: createLogger('silent'),
    broker,
    orders: { list: vi.fn() },
    slots: slots(),
    consoleBoard: { board: vi.fn() },
    checkout: createCheckoutService({
      pool: db.pool,
      venueId: BAR_PRAZA_VENUE_ID,
      saga: { start: startSaga },
      slots: slots(),
      readMenu: vi.fn(),
      promo,
      now,
    }),
    moves: { byToken: vi.fn(), forStaff: vi.fn(), forCustomer: vi.fn(), move: vi.fn(), cancel: vi.fn() },
    tracking: { currentStatus: vi.fn(), changesAfter: vi.fn(), timeline: vi.fn(), myOrders: vi.fn(), repeat: vi.fn() },
    tickets: {} as never,
    history: { page: vi.fn() },
    customerData: { ordersOf: vi.fn(), erase: vi.fn() },
    totals: { find: vi.fn() },
    stream: { pollMs: 100, heartbeatMs: 25_000, maxPerIp: 5 },
    staffCookie: 'bp_staff',
    customerCookie: 'bp_customer',
    placeLimit: (_req, _res, next) => next(),
    resolveQr,
    qrLimit: rateLimit(createMemoryStore(), [
      { name: 'qr-order-token', limit: limits.token, windowMs: 60_000, key: (req) => String(req.params['token']) },
      { name: 'qr-order-ip', limit: limits.ip, windowMs: 60_000, key: byIp },
    ]),
    qrBillLimit: (_req, _res, next) => next(),
    qrCallLimit: (_req, _res, next) => next(),
    tableBill: { read: vi.fn() },
    auth: createAuth({ jwksUrl: `${jwks.url}/jwks`, issuer: jwks.issuer }),
  });

const order = { items: [{ variant_id: PULPO_MEDIA, qty: 2 }], customer_name: 'Ana', locale: 'es' };
const place = (server: ReturnType<typeof app>, key: string, token = TOKEN, body: unknown = order) =>
  request(server).post(`/api/v1/qr/${token}/orders`).set('Idempotency-Key', key).send(body);

async function orders(): Promise<RowDataPacket[]> {
  const [rows] = await db.pool.query<RowDataPacket[]>('SELECT * FROM orders ORDER BY number');
  return rows;
}

async function expectNothingWritten(): Promise<void> {
  for (const table of WRITTEN_TABLES) {
    const [rows] = await db.pool.query<RowDataPacket[]>(`SELECT * FROM ${table}`);
    expect(rows, table).toEqual([]);
  }
}

async function expectRefusal(res: Response, status: number, code: string): Promise<void> {
  expect(res.status).toBe(status);
  expect(res.body.error).toMatchObject({ code, message: expect.any(String) });
  expectMatchesOpenApi(res, 'ordering', 'postQrByTokenOrders');
  await expectNothingWritten();
}

describe('POST /api/v1/qr/:token/orders', () => {
  it('places the order at the table of the QR and matches the contract', async () => {
    const res = await place(app(), 'key-1');
    expect(res.status).toBe(201);
    expectMatchesOpenApi(res, 'ordering', 'postQrByTokenOrders');
    expect(res.body).toMatchObject({
      channel: 'table',
      customer_name: 'Ana',
      total_cents: 2200,
      pickup_at: '2026-11-20T12:22:00.000Z',
    });
    expect(resolveQr).toHaveBeenCalledWith(TOKEN);
    expect(await orders()).toMatchObject([
      {
        id: res.body.id,
        channel: 'table',
        table_id: TABLES[TOKEN]?.table_id,
        table_label: '4',
        is_asap: 1,
        payment_mode: 'at_pickup',
        customer_id: null,
      },
    ]);
  });

  it('is taken when every pickup slot is full, and takes no place of any', async () => {
    const { slots: free } = await slots().free();
    await db.pool.query('INSERT INTO pickup_slots (venue_id, starts_at, capacity, reserved) VALUES ?', [
      free.map((slot) => [BAR_PRAZA_VENUE_ID, new Date(slot.starts_at), 4, 4]),
    ]);
    expect((await slots().free()).slots).toEqual([]);
    expect((await place(app(), 'key-full')).status).toBe(201);
    const [rows] = await db.pool.query<RowDataPacket[]>('SELECT reserved FROM pickup_slots');
    expect(rows).toHaveLength(free.length);
    expect(rows.every((row) => row['reserved'] === 4)).toBe(true);
  });

  it('sets the tracking cookie of the order, like POST /orders', async () => {
    const res = await place(app(), 'key-cookie');
    const [cookie] = res.headers['set-cookie'] as unknown as string[];
    expect(cookie).toContain(`bp_track=${res.body.tracking_token};`);
    expect(cookie).toContain(`Path=/api/v1/orders/${res.body.id};`);
    for (const flag of ['HttpOnly', 'Secure', 'SameSite=Strict']) expect(cookie).toContain(flag);
  });

  it('signs the order to a customer with a session, and takes a bad session as a guest', async () => {
    const customer = randomUUID();
    const session = await jwks.signCustomerToken({ sub: customer });
    const server = app();
    expect((await place(server, 'key-mine').set('Cookie', `bp_customer=${session}`)).status).toBe(201);
    expect((await place(server, 'key-guest').set('Cookie', 'bp_customer=forged')).status).toBe(201);
    expect((await orders()).map((row) => row['customer_id'])).toEqual([customer, null]);
  });

  it('takes a promo code and answers 409 when growth refuses it', async () => {
    const body = { ...order, promo_code: 'VERANO10' };
    promo.mockResolvedValueOnce({ refusal: 'promo_expired' });
    await expectRefusal(await place(app(), 'key-old', TOKEN, body), 409, 'promo_expired');
    expect((await place(app(), 'key-promo', TOKEN, body)).body.total_cents).toBe(2100);
  });
});

describe('the Idempotency-Key of a table order', () => {
  it('gives one order to two requests at the same time', async () => {
    const server = app();
    const [first, second] = await Promise.all([place(server, 'key-1'), place(server, 'key-1')]);
    expect([first.status, second.status]).toEqual([201, 201]);
    expect(second.body).toEqual(first.body);
    expect(await orders()).toHaveLength(1);
  });

  it('never shares an answer between two QR codes', async () => {
    const server = app();
    const mine = await place(server, 'key-1', TOKEN);
    const theirs = await place(server, 'key-1', OTHER_TOKEN);
    expect([mine.status, theirs.status]).toEqual([201, 201]);
    expect(theirs.body.id).not.toBe(mine.body.id);
    expect(theirs.body.tracking_token).not.toBe(mine.body.tracking_token);
    expect((await orders()).map((row) => row['table_label'])).toEqual(['4', '7']);
  });

  it('is not shared with POST /orders either', async () => {
    const server = app();
    const table = await place(server, 'key-1');
    const pickup = await request(server)
      .post('/api/v1/orders')
      .set('Idempotency-Key', 'key-1')
      .send({ ...order, pickup: 'asap' });
    expect(pickup.status).toBe(201);
    expect(pickup.body.id).not.toBe(table.body.id);
    expect((await orders()).map((row) => row['channel'])).toEqual(['table', 'app']);
  });

  it('answers 422 to the same key with another body', async () => {
    const server = app();
    await place(server, 'key-1');
    const res = await place(server, 'key-1', TOKEN, { ...order, customer_name: 'Bea' });
    expect(res.status).toBe(422);
    expect(res.body.error.code).toBe('idempotency_key_reused');
    expectMatchesOpenApi(res, 'ordering', 'postQrByTokenOrders');
    expect(await orders()).toHaveLength(1);
  });

  it('is needed, and can have 100 characters', async () => {
    const missing = await request(app()).post(`/api/v1/qr/${TOKEN}/orders`).send(order);
    await expectRefusal(missing, 400, 'bad_request');
    expect((await place(app(), 'k'.repeat(100))).status).toBe(201);
  });
});

describe('a table order that is refused writes nothing', () => {
  it.each([
    ['not_found', 404, 'not_found'],
    ['rotated', 410, 'qr_rotated'],
    ['unavailable', 503, 'booking_unavailable'],
  ] as const)('when booking says %s', async (result, status, code) => {
    resolveQr.mockResolvedValue(result);
    const res = await place(app(), 'key-1');
    await expectRefusal(res, status, code);
    expect(res.headers['retry-after']).toBe(status === 503 ? '5' : undefined);
  });

  it.each([
    'a',
    'a'.repeat(33),
    'A'.repeat(32),
    'g'.repeat(32),
    `${TOKEN}%0A`,
    encodeURIComponent("' OR '1'='1"),
    encodeURIComponent('../internal/qr'),
  ])('for the malformed token %s, without asking booking', async (token) => {
    await expectRefusal(await place(app(), 'key-1', token), 404, 'not_found');
    expect(resolveQr).not.toHaveBeenCalled();
  });

  it.each([
    ['a table id', { ...order, table_id: 't-9' }],
    ['a table', { ...order, table: { id: 't-9', label: '9' } }],
    ['a pickup time', { ...order, pickup: 'asap' }],
    ['a payment mode', { ...order, payment_mode: 'online' }],
    ['a total', { ...order, total_cents: 1 }],
    ['a price in a line', { ...order, items: [{ variant_id: PULPO_MEDIA, qty: 1, price_cents: 1 }] }],
    ['no items', { ...order, items: [] }],
    ['a quantity of 0', { ...order, items: [{ variant_id: PULPO_MEDIA, qty: 0 }] }],
    ['no name', { items: order.items }],
    ['a blank name', { ...order, customer_name: ' ' }],
    ['a bad email', { ...order, customer_email: 'nope' }],
    ['another language', { ...order, locale: 'en' }],
  ])('for a body with %s', async (_name, body) => {
    await expectRefusal(await place(app(), 'key-1', TOKEN, body), 400, 'validation_error');
  });

  const refused: [string, Partial<VenueRules>][] = [
    ['paused with no end', { paused: true }],
    ['paused until later', { paused: true, paused_until: '2026-11-20T12:10:00.000Z' }],
    ['not taking orders', { accepting_orders: false }],
    ['closed today', { closures: [{ date: '2026-11-20', shifts: [] }] }],
    ['open only tonight', { closures: [{ date: '2026-11-20', shifts: [{ opens_at: '20:00', closes_at: '23:00' }] }] }],
  ];
  it.each(refused)('while the venue is %s', async (_name, change) => {
    await saveRules(db.pool, BAR_PRAZA_VENUE_ID, venueRules({ read_at: '2026-11-20T09:00:00.000Z', ...change }));
    await expectRefusal(await place(app(), 'key-1'), 409, 'not_accepting_orders');
  });

  it('for a product that is not on the menu', async () => {
    const body = { ...order, items: [{ variant_id: 'x', qty: 1 }] };
    await expectRefusal(await place(app(), 'key-1', TOKEN, body), 409, 'product_unavailable');
  });
});

describe('POST /api/v1/orders', () => {
  it('cannot name a table', async () => {
    for (const extra of [{ table_id: 't-4' }, { table_label: '4' }, { table: { id: 't-4', label: '4' } }]) {
      const res = await request(app())
        .post('/api/v1/orders')
        .set('Idempotency-Key', 'key-1')
        .send({ ...order, pickup: 'asap', ...extra });
      expect(res.status).toBe(400);
    }
    await expectNothingWritten();
  });
});

describe('the limits of table orders', () => {
  it('stop one QR without stopping another table on the same address', async () => {
    limits.token = 1;
    const server = app();
    expect((await place(server, 'key-1', TOKEN)).status).toBe(201);
    const stopped = await place(server, 'key-2', TOKEN);
    expect(stopped.status).toBe(429);
    expect(stopped.body.error.code).toBe('rate_limited');
    expectMatchesOpenApi(stopped, 'ordering', 'postQrByTokenOrders');
    expect((await place(server, 'key-3', OTHER_TOKEN)).status).toBe(201);
    expect(await orders()).toHaveLength(2);
  });

  it('stop one address that tries many tokens, before booking is asked, and not another address', async () => {
    limits.ip = 2;
    const server = app();
    const from = (ip: string, token: string) => place(server, randomUUID(), token).set('X-Forwarded-For', ip);
    expect((await from('10.0.0.1', THIRD_TOKEN)).status).toBe(404);
    expect((await from('10.0.0.1', 'nope')).status).toBe(404);
    resolveQr.mockClear();
    expect((await from('10.0.0.1', TOKEN)).status).toBe(429);
    expect(resolveQr).not.toHaveBeenCalled();
    expect((await from('10.0.0.2', TOKEN)).status).toBe(201);
  });
});

describe('SlotsService.tableReadyAt', () => {
  it('is now plus the preparation time, and null while the bar takes no orders', async () => {
    expect(await slots().tableReadyAt()).toBe('2026-11-20T12:22:00.000Z');
    await saveRules(db.pool, BAR_PRAZA_VENUE_ID, venueRules({ accepting_orders: false }));
    expect(await slots().tableReadyAt()).toBeNull();
  });

  it('reads the rules from venue when ordering has no copy yet', async () => {
    await db.pool.query('DELETE FROM venue_rules');
    readRules.mockResolvedValue(venueRules({ min_prep_minutes: 5 }));
    expect(await slots().tableReadyAt()).toBe('2026-11-20T12:07:00.000Z');
  });
});
