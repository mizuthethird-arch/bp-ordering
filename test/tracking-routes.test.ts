import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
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
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildApp } from '../src/app.js';
import { createCheckoutService } from '../src/application/checkout.service.js';
import { createOrderMovesService } from '../src/application/order-moves.service.js';
import { createSlotsService } from '../src/application/slots.service.js';
import { createTrackingService } from '../src/application/tracking.service.js';
import { saveDish, saveMenu } from '../src/infrastructure/catalog-variants.repository.js';
import { saveRules } from '../src/infrastructure/venue-rules.repository.js';
import { PULPO, PULPO_MEDIA, TORTILLA, TORTILLA_PINCHO, dish, tortilla } from './catalog-fixtures.js';
import { insertLine, insertOrder } from './order-fixtures.js';
import { venueRules } from './venue-fixtures.js';

const broker = { channel: () => Promise.resolve({ close: () => Promise.resolve() }) } as unknown as Broker;
const now = () => new Date('2026-11-20T12:02:00.000Z');
const OTHER_VENUE = '99999999-0000-4000-8000-000000000000';

let mysql: MysqlHandle;
let db: TestDatabase;
let jwks: TestJwks;
let owner: string;
let kitchen: string;
let anna: string;
let bea: string;
let maxStreams = 5;
const servers: Server[] = [];

beforeAll(async () => {
  mysql = await startMysql();
  db = await mysql.createDatabase({ migrationsDir: 'migrations' });
  jwks = await startTestJwks();
  owner = await jwks.signStaffToken({
    role: 'owner',
    perms: ['orders.view', 'console.status', 'orders.cancel'],
    name: 'Lucía',
    deviceName: 'Barra 1',
  });
  kitchen = await jwks.signStaffToken({ role: 'kitchen', perms: ['console.status'] });
  anna = await jwks.signCustomerToken({ sub: 'customer-anna' });
  bea = await jwks.signCustomerToken({ sub: 'customer-bea' });
});
afterAll(async () => {
  await jwks.close();
  await db.drop();
  await mysql.stop();
});
beforeEach(async () => {
  maxStreams = 5;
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
afterEach(async () => {
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
});

const app = (stream = { pollMs: 30, heartbeatMs: 60_000, maxPerIp: maxStreams }) => {
  const slots = createSlotsService({ pool: db.pool, venueId: BAR_PRAZA_VENUE_ID, readRules: vi.fn(), now });
  return buildApp({
    serviceName: 'bp-ordering',
    display: { ready: vi.fn() },
    history: { page: vi.fn() },
    customerData: { ordersOf: vi.fn(), erase: vi.fn() },
    totals: { find: vi.fn() },
    pool: db.pool,
    logger: createLogger('silent'),
    broker,
    orders: { list: vi.fn() },
    slots,
    checkout: createCheckoutService({
      pool: db.pool,
      venueId: BAR_PRAZA_VENUE_ID,
      saga: { start: vi.fn().mockResolvedValue(undefined) },
      slots,
      readMenu: vi.fn(),
      now,
    }),
    moves: createOrderMovesService({ pool: db.pool, now }),
    tracking: createTrackingService({ pool: db.pool }),
    stream,
    placeLimit: rateLimit(createMemoryStore(), [{ name: 'orders-place-ip', limit: 100, windowMs: 60_000, key: byIp }]),
    resolveQr: vi.fn(),
    qrLimit: (_req, _res, next) => next(),
    qrBillLimit: (_req, _res, next) => next(),
    qrCallLimit: (_req, _res, next) => next(),
    tableBill: { read: vi.fn() },
    auth: createAuth({ jwksUrl: `${jwks.url}/jwks`, issuer: jwks.issuer }),
    staffCookie: 'bp_staff',
    customerCookie: 'bp_customer',
  });
};

const order = {
  items: [
    { variant_id: PULPO_MEDIA, qty: 2 },
    { variant_id: TORTILLA_PINCHO, qty: 1 },
  ],
  pickup: 'asap',
  customer_name: 'Ana',
};

const place = (server: ReturnType<typeof app>, key: string, cookie?: string) => {
  const call = request(server).post('/api/v1/orders').set('Idempotency-Key', key);
  if (cookie !== undefined) call.set('Cookie', cookie);
  return call.send(order);
};

const trackCookie = (token: string) => `bp_track=${token}`;

function listen(server: ReturnType<typeof app>): string {
  const running = server.listen(0);
  servers.push(running);
  return `http://127.0.0.1:${String((running.address() as AddressInfo).port)}`;
}

interface Stream {
  status: number;
  headers: Headers;
  /** Resolves with all text read once the text matches, or the stream ends. */
  readUntil(match: (text: string) => boolean): Promise<string>;
  close(): void;
}

async function openStream(url: string, headers: Record<string, string>): Promise<Stream> {
  const abort = new AbortController();
  const response = await fetch(url, { headers, signal: abort.signal });
  const reader = response.body?.getReader();
  const decoder = new TextDecoder();
  let text = '';
  return {
    status: response.status,
    headers: response.headers,
    async readUntil(match) {
      while (reader !== undefined && !match(text)) {
        const chunk = await reader.read();
        if (chunk.done) break;
        text += decoder.decode(chunk.value);
      }
      return text;
    },
    close: () => abort.abort(),
  };
}

const statuses = (text: string) => [...text.matchAll(/data: (\{.*\})/g)].map((m) => JSON.parse(m[1] ?? '{}').status);

describe('POST /api/v1/orders sets the tracking cookie', () => {
  it('sets bp_track for the order only, HttpOnly, Secure and SameSite=Strict, also on a replay', async () => {
    const server = app();
    const first = await place(server, 'key-c1');
    const cookie = String(first.headers['set-cookie']);
    expect(cookie).toContain(`bp_track=${String(first.body.tracking_token)}`);
    expect(cookie).toContain(`Path=/api/v1/orders/${String(first.body.id)}`);
    expect(cookie).toMatch(/HttpOnly/);
    expect(cookie).toMatch(/Secure/);
    expect(cookie).toMatch(/SameSite=Strict/);
    expect(cookie).toMatch(/Max-Age=86400/);
    expectMatchesOpenApi(first, 'ordering', 'postOrders');
    const again = await place(server, 'key-c1');
    expect(String(again.headers['set-cookie'])).toContain(`bp_track=${String(first.body.tracking_token)}`);
  });

  it('sets no cookie when the order is refused', async () => {
    const res = await request(app()).post('/api/v1/orders').set('Idempotency-Key', 'key-c2').send({});
    expect(res.status).toBe(400);
    expect(res.headers['set-cookie']).toBeUndefined();
  });
});

describe('GET /api/v1/orders/{id}/events', () => {
  it('sends the current status first, then each change within a second, without buffering', async () => {
    const server = app();
    const placed = (await place(server, 'key-e1')).body;
    const base = listen(server);
    const stream = await openStream(`${base}/api/v1/orders/${String(placed.id)}/events`, {
      Cookie: trackCookie(placed.tracking_token),
    });
    expect(stream.status).toBe(200);
    expect(stream.headers.get('content-type')).toContain('text/event-stream');
    expect(stream.headers.get('cache-control')).toBe('no-store');
    expect(stream.headers.get('x-accel-buffering')).toBe('no');
    expect(statuses(await stream.readUntil((text) => text.includes('"new"')))).toEqual(['new']);

    const started = Date.now();
    await request(server)
      .post(`/api/v1/orders/${String(placed.id)}/status`)
      .set('Cookie', `bp_staff=${owner}`)
      .send({ to: 'preparing' });
    const text = await stream.readUntil((all) => all.includes('"preparing"'));
    expect(Date.now() - started).toBeLessThan(1000);
    expect(statuses(text)).toEqual(['new', 'preparing']);
    expect(text).toMatch(/event: status\nid: \d+\ndata: /);
    stream.close();
  });

  it('sends a ping comment between changes', async () => {
    const server = app();
    const placed = (await place(server, 'key-e2')).body;
    const pinging = app({ pollMs: 30, heartbeatMs: 40, maxPerIp: 5 });
    const stream = await openStream(`${listen(pinging)}/api/v1/orders/${String(placed.id)}/events`, {
      Cookie: trackCookie(placed.tracking_token),
    });
    expect(await stream.readUntil((text) => text.includes(': ping'))).toContain(': ping\n\n');
    stream.close();
  });

  it('resumes after Last-Event-ID with only the changes it missed', async () => {
    const server = app();
    const placed = (await place(server, 'key-e3')).body;
    const base = listen(server);
    const url = `${base}/api/v1/orders/${String(placed.id)}/events`;
    const first = await openStream(url, { Cookie: trackCookie(placed.tracking_token) });
    const lastId = /id: (\d+)/.exec(await first.readUntil((text) => text.includes('"new"')))?.[1] ?? '';
    first.close();
    await request(server)
      .post(`/api/v1/orders/${String(placed.id)}/status`)
      .set('Cookie', `bp_staff=${owner}`)
      .send({ to: 'preparing' });
    const resumed = await openStream(url, { Cookie: trackCookie(placed.tracking_token), 'Last-Event-ID': lastId });
    expect(statuses(await resumed.readUntil((text) => text.includes('"preparing"')))).toEqual(['preparing']);
    resumed.close();
  });

  it('ignores a Last-Event-ID that is not a number and starts from the current status', async () => {
    const server = app();
    const placed = (await place(server, 'key-e4')).body;
    const stream = await openStream(`${listen(server)}/api/v1/orders/${String(placed.id)}/events`, {
      Cookie: trackCookie(placed.tracking_token),
      'Last-Event-ID': '1 OR 1=1',
    });
    expect(statuses(await stream.readUntil((text) => text.includes('"new"')))).toEqual(['new']);
    stream.close();
  });

  it('ends the stream once the order is cancelled', async () => {
    const server = app();
    const placed = (await place(server, 'key-e5')).body;
    const stream = await openStream(`${listen(server)}/api/v1/orders/${String(placed.id)}/events`, {
      Cookie: trackCookie(placed.tracking_token),
    });
    await stream.readUntil((text) => text.includes('"new"'));
    await request(server)
      .post(`/api/v1/orders/${String(placed.id)}/cancel`)
      .set('Cookie', `bp_staff=${owner}`)
      .send({ reason: 'Sin pulpo' });
    expect(statuses(await stream.readUntil(() => false))).toEqual(['new', 'cancelled']);
  });

  it('sends the final status and ends at once for an order already collected', async () => {
    const server = app();
    const placed = (await place(server, 'key-e6')).body;
    await db.pool.query("UPDATE orders SET status = 'collected' WHERE id = ?", [placed.id]);
    await db.pool.query(
      "INSERT INTO order_events (order_id, type, from_status, to_status, actor_kind) VALUES (?, 'status_changed', 'ready', 'collected', 'staff')",
      [placed.id],
    );
    const stream = await openStream(`${listen(server)}/api/v1/orders/${String(placed.id)}/events`, {
      Cookie: trackCookie(placed.tracking_token),
    });
    expect(statuses(await stream.readUntil(() => false))).toEqual(['collected']);
  });

  it('answers with the order status for an order with no events yet', async () => {
    const id = await insertOrder(db.pool, {
      venueId: BAR_PRAZA_VENUE_ID,
      number: '7',
      date: '2026-11-20',
      placedAt: '2026-11-20T12:00:00.000Z',
      totalCents: 100,
      status: 'ready',
    });
    const token = 'b'.repeat(32);
    await db.pool.query('UPDATE orders SET tracking_token_hash = SHA2(?, 256) WHERE id = ?', [token, id]);
    const stream = await openStream(`${listen(app())}/api/v1/orders/${id}/events`, { Cookie: trackCookie(token) });
    expect(statuses(await stream.readUntil((text) => text.includes('"ready"')))).toEqual(['ready']);
    stream.close();
  });

  it.each([
    ['no cookie', {}],
    ['a wrong token', { Cookie: trackCookie('a'.repeat(32)) }],
    ['a malformed token', { Cookie: trackCookie('<script>') }],
  ])('answers 404 with %s', async (_label, headers: Record<string, string>) => {
    const server = app();
    const placed = (await place(server, 'key-e7')).body;
    const res = await request(server)
      .get(`/api/v1/orders/${String(placed.id)}/events`)
      .set(headers);
    expect(res.status).toBe(404);
    expect(res.body.error.code).toBe('not_found');
  });

  it('answers 404 to a token in the URL, never reading it', async () => {
    const server = app();
    const placed = (await place(server, 'key-e8')).body;
    const res = await request(server).get(
      `/api/v1/orders/${String(placed.id)}/events?token=${String(placed.tracking_token)}`,
    );
    expect(res.status).toBe(404);
  });

  it("answers 404 to another order's cookie", async () => {
    const server = app();
    const mine = (await place(server, 'key-e9')).body;
    const other = (await place(server, 'key-e10')).body;
    const res = await request(server)
      .get(`/api/v1/orders/${String(other.id)}/events`)
      .set('Cookie', trackCookie(mine.tracking_token));
    expect(res.status).toBe(404);
  });

  it('caps the open streams per address and frees the place when one closes', async () => {
    maxStreams = 1;
    const server = app();
    const placed = (await place(server, 'key-e11')).body;
    const url = `${listen(server)}/api/v1/orders/${String(placed.id)}/events`;
    const headers = { Cookie: trackCookie(placed.tracking_token) };
    const first = await openStream(url, headers);
    await first.readUntil((text) => text.includes('"new"'));
    const second = await fetch(url, { headers });
    expect(second.status).toBe(429);
    expect(((await second.json()) as { error: { code: string } }).error.code).toBe('rate_limited');
    first.close();
    await new Promise((resolve) => setTimeout(resolve, 100));
    const third = await openStream(url, headers);
    expect(third.status).toBe(200);
    third.close();
  });
});

describe('GET /api/v1/orders/{id}/timeline', () => {
  it('lists every change, oldest first, with the staff and device names kept at the time', async () => {
    const server = app();
    const placed = (await place(server, 'key-t1')).body;
    await request(server)
      .post(`/api/v1/orders/${String(placed.id)}/status`)
      .set('Cookie', `bp_staff=${owner}`)
      .send({ to: 'preparing' });
    await request(server)
      .post(`/api/v1/orders/${String(placed.id)}/status`)
      .set('Cookie', `bp_staff=${kitchen}`)
      .send({ to: 'ready' });
    const res = await request(server)
      .get(`/api/v1/orders/${String(placed.id)}/timeline`)
      .set('Cookie', `bp_staff=${owner}`);
    expect(res.status).toBe(200);
    expect(res.headers['cache-control']).toBe('no-store');
    expectMatchesOpenApi(res, 'ordering', 'getOrdersByIdTimeline');
    expect(res.body.data).toEqual([
      expect.objectContaining({ type: 'created', to_status: 'new', actor_kind: 'customer', staff_name: null }),
      expect.objectContaining({ to_status: 'preparing', staff_name: 'Lucía', device_name: 'Barra 1' }),
      expect.objectContaining({ to_status: 'ready', actor_kind: 'staff', staff_name: null, device_name: null }),
    ]);
  });

  it('keeps the names on a cancel as well', async () => {
    const server = app();
    const placed = (await place(server, 'key-t2')).body;
    await request(server)
      .post(`/api/v1/orders/${String(placed.id)}/cancel`)
      .set('Cookie', `bp_staff=${owner}`)
      .send({ reason: 'Cerramos' });
    const res = await request(server)
      .get(`/api/v1/orders/${String(placed.id)}/timeline`)
      .set('Cookie', `bp_staff=${owner}`);
    expect(res.body.data.at(-1)).toMatchObject({ to_status: 'cancelled', staff_name: 'Lucía' });
  });

  it('answers 401 without a session, 403 without orders.view and 404 for an unknown or other venue order', async () => {
    const server = app();
    const placed = (await place(server, 'key-t3')).body;
    const url = `/api/v1/orders/${String(placed.id)}/timeline`;
    expect((await request(server).get(url)).status).toBe(401);
    expect((await request(server).get(url).set('Cookie', `bp_staff=${kitchen}`)).status).toBe(403);
    expect(
      (await request(server).get('/api/v1/orders/unknown/timeline').set('Cookie', `bp_staff=${owner}`)).status,
    ).toBe(404);
    const foreign = await insertOrder(db.pool, {
      venueId: OTHER_VENUE,
      number: '1',
      date: '2026-11-20',
      placedAt: '2026-11-20T12:00:00.000Z',
      totalCents: 100,
    });
    const res = await request(server).get(`/api/v1/orders/${foreign}/timeline`).set('Cookie', `bp_staff=${owner}`);
    expect(res.status).toBe(404);
  });
});

describe('GET /api/v1/me/orders', () => {
  it('lists the signed-in customer orders, newest first, and none of another customer', async () => {
    const server = app();
    const first = (await place(server, 'key-m1', `bp_customer=${anna}`)).body;
    const second = (await place(server, 'key-m2', `bp_customer=${anna}`)).body;
    await place(server, 'key-m3', `bp_customer=${bea}`);
    await place(server, 'key-m4');
    await db.pool.query('UPDATE orders SET placed_at = placed_at - INTERVAL 1 MINUTE WHERE id = ?', [first.id]);
    const res = await request(server).get('/api/v1/me/orders').set('Cookie', `bp_customer=${anna}`);
    expect(res.status).toBe(200);
    expect(res.headers['cache-control']).toBe('no-store');
    expectMatchesOpenApi(res, 'ordering', 'getMeOrders');
    expect(res.body.data.map((item: { id: string }) => item.id)).toEqual([second.id, first.id]);
    expect(res.body.data[0]).toMatchObject({
      number: second.number,
      status: 'new',
      total_cents: 2550,
    });
    expect(res.body.data[0].items_summary.split(', ').sort()).toEqual([
      '1× Tortilla de patatas',
      '2× Pulpo á feira · Media',
    ]);
  });

  it('shows at most the last 20 orders', async () => {
    for (let n = 1; n <= 21; n += 1) {
      const id = await insertOrder(db.pool, {
        venueId: BAR_PRAZA_VENUE_ID,
        number: String(n),
        date: '2026-11-20',
        placedAt: `2026-11-20T10:${String(n).padStart(2, '0')}:00.000Z`,
        totalCents: 100,
      });
      await db.pool.query("UPDATE orders SET customer_id = 'customer-anna' WHERE id = ?", [id]);
      await insertLine(db.pool, id, { name: 'Café', qty: 1 });
    }
    const res = await request(app()).get('/api/v1/me/orders').set('Cookie', `bp_customer=${anna}`);
    expect(res.body.data).toHaveLength(20);
    expect(res.body.data[0].number).toBe('21');
  });

  it('answers 401 without a customer session, also with a staff one', async () => {
    const server = app();
    expect((await request(server).get('/api/v1/me/orders')).status).toBe(401);
    expect((await request(server).get('/api/v1/me/orders').set('Cookie', `bp_staff=${owner}`)).status).toBe(401);
  });

  it('places a guest order when the customer cookie is not valid', async () => {
    const server = app();
    const res = await place(server, 'key-m5', 'bp_customer=expired');
    expect(res.status).toBe(201);
    const [rows] = await db.pool.query<RowDataPacket[]>('SELECT customer_id FROM orders WHERE id = ?', [res.body.id]);
    expect(rows[0]?.['customer_id']).toBeNull();
  });
});

describe('POST /api/v1/me/orders/{id}/repeat', () => {
  it('rebuilds the cart at current prices', async () => {
    const server = app();
    const placed = (await place(server, 'key-r1', `bp_customer=${anna}`)).body;
    await saveDish(db.pool, PULPO, dish({ variants: [{ id: PULPO_MEDIA, name: 'Media', price_cents: 1200 }] }));
    const res = await request(server)
      .post(`/api/v1/me/orders/${String(placed.id)}/repeat`)
      .set('Cookie', `bp_customer=${anna}`);
    expect(res.status).toBe(200);
    expectMatchesOpenApi(res, 'ordering', 'postMeOrdersByIdRepeat');
    expect(res.body.dropped).toEqual([]);
    expect(res.body.items).toHaveLength(2);
    expect(res.body.items).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ variant_id: PULPO_MEDIA, qty: 2, unit_price_cents: 1200, line_cents: 2400 }),
        expect.objectContaining({ variant_id: TORTILLA_PINCHO, qty: 1, unit_price_cents: 350 }),
      ]),
    );
  });

  it('drops the archived and the sold out lines and says why', async () => {
    const server = app();
    const placed = (await place(server, 'key-r2', `bp_customer=${anna}`)).body;
    await saveDish(db.pool, PULPO, dish({ is_available: false }));
    await saveDish(db.pool, TORTILLA, null);
    const res = await request(server)
      .post(`/api/v1/me/orders/${String(placed.id)}/repeat`)
      .set('Cookie', `bp_customer=${anna}`);
    expect(res.body.items).toEqual([]);
    expect(res.body.dropped).toHaveLength(2);
    expect(res.body.dropped).toEqual(
      expect.arrayContaining([
        { variant_id: PULPO_MEDIA, name: 'Pulpo á feira · Media', reason: 'sold_out' },
        { variant_id: TORTILLA_PINCHO, name: 'Tortilla de patatas', reason: 'archived' },
      ]),
    );
  });

  it("answers 404 for another customer's order and an unknown one, 401 without a session", async () => {
    const server = app();
    const placed = (await place(server, 'key-r3', `bp_customer=${anna}`)).body;
    const url = `/api/v1/me/orders/${String(placed.id)}/repeat`;
    expect((await request(server).post(url).set('Cookie', `bp_customer=${bea}`)).status).toBe(404);
    expect((await request(server).post('/api/v1/me/orders/x/repeat').set('Cookie', `bp_customer=${anna}`)).status).toBe(
      404,
    );
    expect((await request(server).post(url)).status).toBe(401);
  });
});

describe('GET /api/v1/me/orders/{id}', () => {
  it('gives the signed-in customer one of their orders with its lines', async () => {
    const server = app();
    const placed = (await place(server, 'key-d1', `bp_customer=${anna}`)).body;
    const res = await request(server)
      .get(`/api/v1/me/orders/${String(placed.id)}`)
      .set('Cookie', `bp_customer=${anna}`);
    expect(res.status).toBe(200);
    expect(res.headers['cache-control']).toBe('no-store');
    expectMatchesOpenApi(res, 'ordering', 'getMeOrder');
    expect(res.body).toMatchObject({ id: placed.id, number: placed.number, status: 'new', total_cents: 2550 });
    expect(res.body.items).toHaveLength(2);
  });

  it("answers 404 to another customer's order and to a guest order", async () => {
    const server = app();
    const beas = (await place(server, 'key-d2', `bp_customer=${bea}`)).body;
    const guest = (await place(server, 'key-d3')).body;
    for (const id of [beas.id, guest.id, 'missing']) {
      const res = await request(server)
        .get(`/api/v1/me/orders/${String(id)}`)
        .set('Cookie', `bp_customer=${anna}`);
      expect(res.status).toBe(404);
      expect(res.body.error.code).toBe('not_found');
    }
  });

  it('answers 401 without a customer session', async () => {
    const server = app();
    const placed = (await place(server, 'key-d4', `bp_customer=${anna}`)).body;
    const url = `/api/v1/me/orders/${String(placed.id)}`;
    expect((await request(server).get(url)).status).toBe(401);
    expect((await request(server).get(url).set('Cookie', `bp_staff=${owner}`)).status).toBe(401);
  });
});

describe('GET /api/v1/orders/{id}/events for a signed-in customer', () => {
  it('follows an order of the customer without the tracking cookie', async () => {
    const server = app();
    const placed = (await place(server, 'key-s1', `bp_customer=${anna}`)).body;
    const stream = await openStream(`${listen(server)}/api/v1/orders/${String(placed.id)}/events`, {
      Cookie: `bp_customer=${anna}`,
    });
    expect(stream.status).toBe(200);
    expect(statuses(await stream.readUntil((text) => text.includes('"new"')))).toEqual(['new']);
    stream.close();
  });

  it.each([
    ['another customer', () => `bp_customer=${bea}`],
    ['an invalid session', () => 'bp_customer=expired'],
    ['a staff session', () => `bp_staff=${owner}`],
  ])('answers 404 to %s', async (_label, cookie: () => string) => {
    const server = app();
    const placed = (await place(server, 'key-s2', `bp_customer=${anna}`)).body;
    const res = await request(server)
      .get(`/api/v1/orders/${String(placed.id)}/events`)
      .set('Cookie', cookie());
    expect(res.status).toBe(404);
  });

  it('answers 404 to a customer on a guest order', async () => {
    const server = app();
    const guest = (await place(server, 'key-s3')).body;
    const res = await request(server)
      .get(`/api/v1/orders/${String(guest.id)}/events`)
      .set('Cookie', `bp_customer=${anna}`);
    expect(res.status).toBe(404);
  });
});
