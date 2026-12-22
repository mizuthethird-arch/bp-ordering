import { randomUUID } from 'node:crypto';
import { createAuth, createLogger, type Broker, type DbPool } from '@barpraza/service-kit';
import { expectMatchesOpenApi, startTestJwks, type TestJwks } from '@barpraza/testing';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildApp } from '../src/app.js';

const pool = { query: () => Promise.resolve([[{ ok: 1 }], []]) } as unknown as DbPool;
const broker = { channel: () => Promise.resolve({ close: () => Promise.resolve() }) } as unknown as Broker;
const ORDER_ID = randomUUID();
const ANSWER = {
  order_id: ORDER_ID,
  venue_id: randomUUID(),
  total_cents: 1850,
  items: [{ id: randomUUID(), name: 'Pulpo', qty: 1, price_cents: 1850 }],
};
const totals = { find: vi.fn() };

let jwks: TestJwks;
let app: ReturnType<typeof buildApp>;

beforeAll(async () => {
  jwks = await startTestJwks();
  app = buildApp({
    serviceName: 'bp-ordering',
    display: { ready: vi.fn() },
    pool,
    logger: createLogger('silent'),
    broker,
    orders: { list: vi.fn() },
    slots: { free: vi.fn() },
    consoleBoard: { board: vi.fn() } as never,
    checkout: { quote: vi.fn(), place: vi.fn() },
    moves: { byToken: vi.fn(), forStaff: vi.fn(), forCustomer: vi.fn(), move: vi.fn(), cancel: vi.fn() },
    tracking: { currentStatus: vi.fn(), changesAfter: vi.fn(), timeline: vi.fn(), myOrders: vi.fn(), repeat: vi.fn() },
    tickets: {} as never,
    history: { page: vi.fn() },
    customerData: { ordersOf: vi.fn(), erase: vi.fn() },
    totals,
    stream: { pollMs: 100, heartbeatMs: 25_000, maxPerIp: 5 },
    staffCookie: 'bp_staff',
    customerCookie: 'bp_customer',
    placeLimit: (_req, _res, next) => next(),
    resolveQr: vi.fn(),
    qrLimit: (_req, _res, next) => next(),
    auth: createAuth({ jwksUrl: `${jwks.url}/jwks`, issuer: jwks.issuer }),
  });
});
afterAll(async () => {
  await jwks.close();
});
beforeEach(() => {
  totals.find.mockReset();
  totals.find.mockResolvedValue(ANSWER);
});

async function asService(scope: string, id = ORDER_ID) {
  const token = await jwks.signServiceToken({ sub: 'payments', scope });
  return request(app).get(`/internal/orders/${id}/total`).set('Authorization', `Bearer ${token}`);
}

describe('GET /internal/orders/:id/total', () => {
  it('answers the total for a service token with orders.total', async () => {
    const res = await asService('orders.total');
    expect(res.status).toBe(200);
    expect(res.body).toEqual(ANSWER);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(totals.find).toHaveBeenCalledWith(ORDER_ID);
    expectMatchesOpenApi(res, 'ordering', 'getInternalOrdersByIdTotal');
  });

  it('answers 404 for an unknown order', async () => {
    totals.find.mockResolvedValue(null);
    const res = await asService('orders.total');
    expect(res.status).toBe(404);
    expect(res.body).toEqual({ error: { code: 'not_found', message: 'Order not found' } });
  });

  it('answers 404 for an id that is not a uuid without reading', async () => {
    const res = await asService('orders.total', 'not-a-uuid');
    expect(res.status).toBe(404);
    expect(totals.find).not.toHaveBeenCalled();
  });

  it('refuses another scope, a staff cookie and no token', async () => {
    expect((await asService('orders.history')).status).toBe(403);
    const staff = await jwks.signStaffToken({ role: 'owner', perms: ['orders.view'] });
    const cookie = await request(app).get(`/internal/orders/${ORDER_ID}/total`).set('Cookie', `bp_staff=${staff}`);
    expect([401, 403]).toContain(cookie.status);
    expect((await request(app).get(`/internal/orders/${ORDER_ID}/total`)).status).toBe(401);
    expect(totals.find).not.toHaveBeenCalled();
  });
});
