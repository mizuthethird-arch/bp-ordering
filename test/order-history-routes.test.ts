import { createAuth, createLogger, type Broker, type DbPool } from '@barpraza/service-kit';
import { expectMatchesOpenApi, startTestJwks, type TestJwks } from '@barpraza/testing';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildApp } from '../src/app.js';

const pool = { query: () => Promise.resolve([[{ ok: 1 }], []]) } as unknown as DbPool;
const broker = { channel: () => Promise.resolve({ close: () => Promise.resolve() }) } as unknown as Broker;
const PAGE = {
  orders: [
    {
      order_id: 'o-1',
      venue_id: 'v-1',
      number: '#1',
      business_date: '2026-12-09',
      channel: 'app',
      status: 'new',
      total_cents: 100,
      placed_at: '2026-12-09T12:00:00.000Z',
      pickup_at: null,
      ready_at: null,
      items: [{ variant_id: 'x', name: 'Tortilla', qty: 1 }],
    },
  ],
  next_cursor: 'o-1',
};
const history = { page: vi.fn(() => Promise.resolve(PAGE)) };
const ORDERS = [
  {
    id: 'o-1',
    number: '#1',
    status: 'collected',
    channel: 'app',
    customer_name: 'Ana',
    total_cents: 1250,
    placed_at: '2026-12-09T12:00:00.000Z',
    pickup_at: null,
    items: [{ name: 'Tortilla', qty: 1, price_cents: 1250 }],
  },
];
const customerData = { ordersOf: vi.fn(() => Promise.resolve(ORDERS)), erase: vi.fn() };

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
    history,
    customerData,
    totals: { find: vi.fn() },
    stream: { pollMs: 100, heartbeatMs: 25_000, maxPerIp: 5 },
    staffCookie: 'bp_staff',
    customerCookie: 'bp_customer',
    placeLimit: (_req, _res, next) => next(),
    resolveQr: vi.fn(),
    qrLimit: (_req, _res, next) => next(),
    qrBillLimit: (_req, _res, next) => next(),
    qrCallLimit: (_req, _res, next) => next(),
    tableBill: { read: vi.fn() },
    auth: createAuth({ jwksUrl: `${jwks.url}/jwks`, issuer: jwks.issuer }),
  });
});
afterAll(async () => {
  await jwks.close();
});
beforeEach(() => {
  history.page.mockClear();
});

async function asService(scope: string, query = '') {
  const token = await jwks.signServiceToken({ sub: 'reports', scope });
  return request(app).get(`/internal/orders/history${query}`).set('Authorization', `Bearer ${token}`);
}

describe('GET /internal/orders/history', () => {
  it('answers a page for a service token with orders.history', async () => {
    const res = await asService('orders.history', '?after=o-0&limit=200');
    expect(res.status).toBe(200);
    expect(res.body).toEqual(PAGE);
    expect(history.page).toHaveBeenCalledWith('o-0', 200);
    expectMatchesOpenApi(res, 'ordering', 'getInternalOrdersHistory');
  });

  it('reads from the start with 500 orders by default', async () => {
    await asService('orders.history');
    expect(history.page).toHaveBeenCalledWith(null, 500);
  });

  it.each(['?limit=0', '?limit=501', '?limit=x', `?after=${'a'.repeat(65)}`])('answers 422 for %s', async (query) => {
    const res = await asService('orders.history', query);
    expect(res.status).toBe(422);
    expect(history.page).not.toHaveBeenCalled();
  });

  it('refuses another scope, a staff cookie and no token', async () => {
    expect((await asService('exports.write')).status).toBe(403);
    const staff = await jwks.signStaffToken({ role: 'owner', perms: ['orders.view'] });
    const cookie = await request(app).get('/internal/orders/history').set('Cookie', `bp_staff=${staff}`);
    expect([401, 403]).toContain(cookie.status);
    expect((await request(app).get('/internal/orders/history')).status).toBe(401);
    expect(history.page).not.toHaveBeenCalled();
  });
});

describe('GET /internal/customers/{id}/orders', () => {
  async function ofCustomer(scope: string | null, id = 'user-1') {
    const call = request(app).get(`/internal/customers/${id}/orders`);
    if (scope === null) return call;
    return call.set('Authorization', `Bearer ${await jwks.signServiceToken({ sub: 'customers', scope })}`);
  }

  it('answers the orders for a service token with customers.orders and never caches them', async () => {
    const res = await ofCustomer('customers.orders');
    expect(res.status).toBe(200);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.body).toEqual({ orders: ORDERS });
    expect(customerData.ordersOf).toHaveBeenCalledWith('user-1');
    expectMatchesOpenApi(res, 'ordering', 'getInternalCustomersByIdOrders');
  });

  it('refuses a token with another scope, a staff cookie and a call without a token', async () => {
    expect((await ofCustomer('orders.history')).status).toBe(403);
    expect((await ofCustomer(null)).status).toBe(401);
    const staff = await jwks.signStaffToken({ role: 'owner', perms: ['orders.view'] });
    expect(
      (await request(app).get('/internal/customers/user-1/orders').set('Cookie', `bp_staff=${staff}`)).status,
    ).toBe(401);
  });
});
