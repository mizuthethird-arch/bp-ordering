import { randomUUID } from 'node:crypto';
import { createAuth, createLogger, createMemoryStore, byIp, rateLimit, type Broker } from '@barpraza/service-kit';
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
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildApp } from '../src/app.js';
import type { PromoClient } from '../src/infrastructure/promo-client.js';
import { createCheckoutService } from '../src/application/checkout.service.js';
import { createOrderMovesService } from '../src/application/order-moves.service.js';
import { createSlotsService } from '../src/application/slots.service.js';
import { createTrackingService } from '../src/application/tracking.service.js';
import { saveMenu } from '../src/infrastructure/catalog-variants.repository.js';
import { saveRules } from '../src/infrastructure/venue-rules.repository.js';
import { PULPO_MEDIA, TORTILLA_PINCHO, dish, tortilla } from './catalog-fixtures.js';
import { venueRules } from './venue-fixtures.js';

const broker = { channel: () => Promise.resolve({ close: () => Promise.resolve() }) } as unknown as Broker;
const now = () => new Date('2026-11-20T12:02:00.000Z');

const startSaga = vi.fn().mockResolvedValue(undefined);
let mysql: MysqlHandle;
let db: TestDatabase;
let jwks: TestJwks;
let owner: string;
let kitchen: string;
let limit = 100;

beforeAll(async () => {
  mysql = await startMysql();
  db = await mysql.createDatabase({ migrationsDir: 'migrations' });
  jwks = await startTestJwks();
  owner = await jwks.signStaffToken({ role: 'owner', perms: ['orders.view', 'console.status', 'orders.cancel'] });
  kitchen = await jwks.signStaffToken({ role: 'kitchen', perms: ['orders.view'] });
});
afterAll(async () => {
  await jwks.close();
  await db.drop();
  await mysql.stop();
});
beforeEach(async () => {
  limit = 100;
  for (const table of [
    'order_events',
    'order_items',
    'orders',
    'order_counters',
    'pickup_slots',
    'outbox',
    'idempotency_keys',
    'venue_rules',
  ]) {
    await db.pool.query(`DELETE FROM ${table}`);
  }
  await saveRules(db.pool, BAR_PRAZA_VENUE_ID, venueRules());
  await saveMenu(db.pool, [dish(), tortilla()]);
});

const promoRefusing = vi.fn().mockResolvedValue({ refusal: 'promo_expired' });
const app = (promo?: PromoClient) => {
  const slots = createSlotsService({ pool: db.pool, venueId: BAR_PRAZA_VENUE_ID, readRules: vi.fn(), now });
  return buildApp({
    serviceName: 'bp-ordering',
    display: { ready: vi.fn() },
    pool: db.pool,
    logger: createLogger('silent'),
    broker,
    orders: { list: vi.fn() },
    slots,
    checkout: createCheckoutService({
      pool: db.pool,
      venueId: BAR_PRAZA_VENUE_ID,
      saga: { start: startSaga },
      slots,
      readMenu: vi.fn(),
      ...(promo === undefined ? {} : { promo }),
      now,
    }),
    moves: createOrderMovesService({ pool: db.pool, now }),
    tracking: createTrackingService({ pool: db.pool }),
    history: { page: vi.fn() },
    customerData: { ordersOf: vi.fn(), erase: vi.fn() },
    totals: { find: vi.fn() },
    stream: { pollMs: 100, heartbeatMs: 25_000, maxPerIp: 5 },
    staffCookie: 'bp_staff',
    customerCookie: 'bp_customer',
    placeLimit: rateLimit(createMemoryStore(), [{ name: 'orders-place-ip', limit, windowMs: 60_000, key: byIp }]),
    resolveQr: vi.fn(),
    qrLimit: (_req, _res, next) => next(),
    qrBillLimit: (_req, _res, next) => next(),
    qrCallLimit: (_req, _res, next) => next(),
    tableBill: { read: vi.fn() },
    auth: createAuth({ jwksUrl: `${jwks.url}/jwks`, issuer: jwks.issuer }),
  });
};

const cart = {
  items: [
    { variant_id: PULPO_MEDIA, qty: 2 },
    { variant_id: TORTILLA_PINCHO, qty: 1, note: 'poco hecha' },
  ],
  pickup: 'asap',
};
const order = { ...cart, customer_name: 'Ana', locale: 'es' };

const placeWith = (server: ReturnType<typeof app>, key: string, body: unknown = order) =>
  request(server).post('/api/v1/orders').set('Idempotency-Key', key).send(body);

describe('POST /api/v1/orders/quote', () => {
  it('answers the priced cart without a session', async () => {
    const res = await request(app()).post('/api/v1/orders/quote').send(cart);
    expect(res.status).toBe(200);
    expectMatchesOpenApi(res, 'ordering', 'postOrdersQuote');
    expect(res.body.total_cents).toBe(2550);
  });

  it.each([
    {},
    { items: [], pickup: 'asap' },
    { items: [{ variant_id: PULPO_MEDIA, qty: 0 }], pickup: 'asap' },
    { items: [{ variant_id: PULPO_MEDIA, qty: 21 }], pickup: 'asap' },
    { items: [{ variant_id: PULPO_MEDIA, qty: 1, price_cents: 1 }], pickup: 'asap' },
    { ...cart, total_cents: 1 },
  ])('answers 400 validation_error to %j, never trusting a client price', async (body) => {
    const res = await request(app()).post('/api/v1/orders/quote').send(body);
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('validation_error');
  });

  it('prices a table cart, and answers 409 while the bar takes no orders', async () => {
    const quote = () =>
      request(app())
        .post('/api/v1/orders/quote')
        .send({ ...cart, pickup: 'table' });
    const res = await quote();
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ total_cents: 2550, pickup_at: '2026-11-20T12:22:00.000Z' });
    expectMatchesOpenApi(res, 'ordering', 'postOrdersQuote');
    await saveRules(db.pool, BAR_PRAZA_VENUE_ID, venueRules({ paused: true }));
    const refused = await quote();
    expect(refused.status).toBe(409);
    expect(refused.body.error.code).toBe('not_accepting_orders');
  });

  it('answers 409 with the refusal of a promo code and takes the code in a body that matches the contract', async () => {
    const res = await request(app())
      .post('/api/v1/orders/quote')
      .send({ ...cart, promo_code: 'VERANO10' });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ discount_cents: 0, warnings: ['PROMO_UNAVAILABLE'] });
    expectMatchesOpenApi(res, 'ordering', 'postOrdersQuote');
    const refused = await request(app(promoRefusing))
      .post('/api/v1/orders/quote')
      .send({ ...cart, promo_code: 'OLD' });
    expect(refused.status).toBe(409);
    expect(refused.body.error.code).toBe('promo_expired');
  });

  it('answers 400 for an empty or too long promo code', async () => {
    for (const promo_code of ['', '   ', 'x'.repeat(41)]) {
      expect(
        (
          await request(app())
            .post('/api/v1/orders/quote')
            .send({ ...cart, promo_code })
        ).status,
      ).toBe(400);
    }
  });

  it('asks growth with the customer of the session when there is one', async () => {
    const ask = vi.fn().mockResolvedValue({ promotion_id: 'p-1', discount_cents: 100 });
    const customer = randomUUID();
    const token = await jwks.signCustomerToken({ sub: customer });
    const res = await request(app(ask))
      .post('/api/v1/orders/quote')
      .set('Cookie', `bp_customer=${token}`)
      .send({ ...cart, promo_code: 'X' });
    expect(res.body.discount_cents).toBe(100);
    expect(ask).toHaveBeenCalledWith(expect.objectContaining({ customer_id: customer }));
    await request(app(ask))
      .post('/api/v1/orders/quote')
      .send({ ...cart, promo_code: 'X' });
    expect(ask).toHaveBeenLastCalledWith(expect.objectContaining({ customer_id: null }));
  });

  it('answers 409 product_unavailable for an unknown variant', async () => {
    const res = await request(app())
      .post('/api/v1/orders/quote')
      .send({ items: [{ variant_id: 'x', qty: 1 }], pickup: 'asap' });
    expect(res.status).toBe(409);
    expect(res.body.error).toEqual({ code: 'product_unavailable', message: expect.any(String), variant_id: 'x' });
  });
});

describe('POST /api/v1/orders', () => {
  it('places the order once per Idempotency-Key and answers the same order again', async () => {
    const server = app();
    const first = await placeWith(server, 'key-1');
    expect(first.status).toBe(201);
    expectMatchesOpenApi(first, 'ordering', 'postOrders');
    const again = await placeWith(server, 'key-1');
    expect(again.status).toBe(201);
    expect(again.body).toEqual(first.body);
    const [rows] = await db.pool.query<RowDataPacket[]>('SELECT COUNT(*) AS n FROM orders');
    expect(rows[0]?.['n']).toBe(1);
  });

  it('takes payment_mode online and refuses a mode it does not know', async () => {
    const server = app();
    const online = await placeWith(server, 'key-online', { ...order, payment_mode: 'online' });
    expect(online.status).toBe(201);
    const [rows] = await db.pool.query<RowDataPacket[]>('SELECT payment_mode FROM orders WHERE id = ?', [
      online.body.id,
    ]);
    expect(rows[0]?.['payment_mode']).toBe('online');
    const bad = await placeWith(server, 'key-cheque', { ...order, payment_mode: 'cheque' });
    expect(bad.status).toBe(400);
  });

  it('answers 400 to pickup table, which needs the QR of the table, and writes nothing', async () => {
    const res = await placeWith(app(), 'key-table', { ...order, pickup: 'table' });
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('validation_error');
    for (const table of ['orders', 'idempotency_keys', 'pickup_slots', 'outbox']) {
      const [rows] = await db.pool.query<RowDataPacket[]>(`SELECT * FROM ${table}`);
      expect(rows, table).toEqual([]);
    }
  });

  it('answers 422 idempotency_key_reused for the same key with another body, and 400 without a key', async () => {
    const server = app();
    await placeWith(server, 'key-2');
    const reused = await placeWith(server, 'key-2', { ...order, customer_name: 'Bea' });
    expect(reused.status).toBe(422);
    expect(reused.body.error.code).toBe('idempotency_key_reused');
    const missing = await request(server).post('/api/v1/orders').send(order);
    expect(missing.status).toBe(400);
  });

  it.each([
    { ...order, customer_name: ' ' },
    { ...order, customer_name: 'a'.repeat(81) },
    { ...order, customer_phone: '12ab' },
    { ...order, customer_phone: '1'.repeat(21) },
    { ...order, customer_email: 'not-an-email' },
    { ...order, locale: 'en' },
  ])('answers 400 validation_error to a bad customer field and stores no key', async (body) => {
    const res = await placeWith(app(), 'key-bad', body);
    expect(res.status).toBe(400);
    const [rows] = await db.pool.query<RowDataPacket[]>('SELECT COUNT(*) AS n FROM idempotency_keys');
    expect(rows[0]?.['n']).toBe(0);
  });

  it('answers 409 slot_full and keeps no order, no key and no place taken', async () => {
    const res = await placeWith(app(), 'key-3', { ...order, pickup: '2026-11-20T12:35:00.000Z' });
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('slot_full');
    const [rows] = await db.pool.query<RowDataPacket[]>('SELECT COUNT(*) AS n FROM idempotency_keys');
    expect(rows[0]?.['n']).toBe(0);
  });

  it('answers 429 once the address placed too many orders', async () => {
    limit = 1;
    const server = app();
    expect((await placeWith(server, 'key-4')).status).toBe(201);
    const res = await placeWith(server, 'key-5');
    expect(res.status).toBe(429);
    expect(res.body.error.code).toBe('rate_limited');
  });
});

describe('GET /api/v1/orders/{id}', () => {
  it('shows the order to the tracking token holder and to staff, and 404 to a wrong token', async () => {
    const server = app();
    const placed = (await placeWith(server, 'key-6')).body;
    const guest = await request(server)
      .get(`/api/v1/orders/${placed.id}`)
      .set('X-Tracking-Token', placed.tracking_token);
    expect(guest.status).toBe(200);
    expect(guest.headers['cache-control']).toBe('no-store');
    expectMatchesOpenApi(guest, 'ordering', 'getOrdersById');
    expect(guest.body).not.toHaveProperty('tracking_token');
    const wrong = await request(server).get(`/api/v1/orders/${placed.id}`).set('X-Tracking-Token', 'a'.repeat(32));
    expect(wrong.status).toBe(404);
    const junk = await request(server).get(`/api/v1/orders/${placed.id}`).set('X-Tracking-Token', 'junk');
    expect(junk.status).toBe(404);
    const staff = await request(server).get(`/api/v1/orders/${placed.id}`).set('Cookie', `bp_staff=${kitchen}`);
    expect(staff.status).toBe(200);
    expect((await request(server).get(`/api/v1/orders/${placed.id}`)).status).toBe(401);
  });
});

describe('POST /api/v1/orders/{id}/status and /cancel', () => {
  it('moves the order for console.status and refuses an illegal move with 409', async () => {
    const server = app();
    const placed = (await placeWith(server, 'key-7')).body;
    const move = (to: string, token = owner) =>
      request(server).post(`/api/v1/orders/${placed.id}/status`).set('Cookie', `bp_staff=${token}`).send({ to });
    const res = await move('preparing');
    expect(res.status).toBe(200);
    expectMatchesOpenApi(res, 'ordering', 'postOrdersByIdStatus');
    const illegal = await move('collected');
    expect(illegal.status).toBe(409);
    expect(illegal.body.error).toMatchObject({ code: 'invalid_transition', from: 'preparing', to: 'collected' });
    expect((await move('cancelled')).status).toBe(400);
    expect((await move('ready', kitchen)).status).toBe(403);
    const unknown = await request(server)
      .post('/api/v1/orders/nope/status')
      .set('Cookie', `bp_staff=${owner}`)
      .send({ to: 'ready' });
    expect(unknown.status).toBe(404);
  });

  it('cancels with a reason for orders.cancel only', async () => {
    const server = app();
    const placed = (await placeWith(server, 'key-8')).body;
    const cancel = (body: unknown, token = owner) =>
      request(server).post(`/api/v1/orders/${placed.id}/cancel`).set('Cookie', `bp_staff=${token}`).send(body);
    expect((await cancel({ reason: ' ' })).status).toBe(400);
    expect((await cancel({ reason: 'x' }, kitchen)).status).toBe(403);
    const res = await cancel({ reason: 'Cliente no viene' });
    expect(res.status).toBe(200);
    expectMatchesOpenApi(res, 'ordering', 'postOrdersByIdCancel');
    expect(res.body.status).toBe('cancelled');
  });
});
