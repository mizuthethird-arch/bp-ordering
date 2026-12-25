import { createAuth, createLogger, type Broker, type DbPool } from '@barpraza/service-kit';
import {
  BAR_PRAZA_VENUE_ID,
  checkPermissionMatrix,
  expectMatchesOpenApi,
  routesMissingFromContract,
  startTestJwks,
  type TestJwks,
} from '@barpraza/testing';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildApp } from '../src/app.js';
import { loadOrderingConfig } from '../src/config.js';
import { encodeCursor } from '../src/domain/cursor.js';

const pool = { query: () => Promise.resolve([[{ ok: 1 }], []]) } as unknown as DbPool;
const broker = { channel: () => Promise.resolve({ close: () => Promise.resolve() }) } as unknown as Broker;
const orders = { list: vi.fn() };
const slots = { free: vi.fn() };

let jwks: TestJwks;
let token: string;

beforeAll(async () => {
  jwks = await startTestJwks();
  token = await jwks.signStaffToken({ role: 'owner', perms: ['orders.view'] });
});
afterAll(async () => {
  await jwks.close();
});
beforeEach(() => {
  orders.list.mockReset().mockResolvedValue({ data: [], next_cursor: null });
});

const app = () =>
  buildApp({
    serviceName: 'bp-ordering',
    display: { ready: vi.fn() },
    pool,
    logger: createLogger('silent'),
    broker,
    orders,
    slots,
    checkout: { quote: vi.fn(), place: vi.fn() },
    moves: { byToken: vi.fn(), forStaff: vi.fn(), forCustomer: vi.fn(), move: vi.fn(), cancel: vi.fn() },
    tracking: { currentStatus: vi.fn(), changesAfter: vi.fn(), timeline: vi.fn(), myOrders: vi.fn(), repeat: vi.fn() },
    history: { page: vi.fn() },
    customerData: { ordersOf: vi.fn(), erase: vi.fn() },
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

const get = (query = '') => request(app()).get(`/api/v1/orders${query}`).set('Cookie', `bp_staff=${token}`);

describe('GET /api/v1/orders', () => {
  it('asks for today and 50 rows of the venue in the token by default', async () => {
    const res = await get();
    expect(res.status).toBe(200);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(orders.list).toHaveBeenCalledWith(BAR_PRAZA_VENUE_ID, { period: 'today', limit: 50 });
    expectMatchesOpenApi(res, 'ordering', 'ordersList');
  });

  it('passes every filter and the cursor on, dropping a blank search', async () => {
    const after = { placedAt: new Date('2026-11-09T10:00:00.000Z'), id: 'abc' };
    await get(`?period=yesterday&channel=bar&status=ready&q=%20%20&limit=100&cursor=${encodeCursor(after)}`);
    expect(orders.list).toHaveBeenCalledWith(BAR_PRAZA_VENUE_ID, {
      period: 'yesterday',
      channel: 'bar',
      status: 'ready',
      limit: 100,
      after,
    });
    await get('?q=ana');
    expect(orders.list).toHaveBeenLastCalledWith(BAR_PRAZA_VENUE_ID, { period: 'today', limit: 50, q: 'ana' });
  });

  it.each([
    'period=month',
    'channel=fax',
    'status=lost',
    'limit=0',
    'limit=101',
    'limit=1.5',
    `q=${'a'.repeat(61)}`,
    'cursor=nonsense',
    `cursor=${'a'.repeat(201)}`,
    `cursor=${Buffer.from('2026-11-09T10:00:00.000Z|').toString('base64url')}`,
    'period=today&period=yesterday',
  ])('answers 400 validation_error to %s', async (query) => {
    const res = await get(`?${query}`);
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('validation_error');
    expect(orders.list).not.toHaveBeenCalled();
  });

  it('answers 500 without details when the database fails', async () => {
    orders.list.mockRejectedValue(new Error('connection lost to 10.0.0.1'));
    const res = await get();
    expect(res.status).toBe(500);
    expect(res.text).not.toContain('10.0.0.1');
  });

  it('refuses every caller the contract does not allow', async () => {
    expect(await checkPermissionMatrix(app(), 'ordering', jwks)).toEqual([]);
    expect(routesMissingFromContract(app(), 'ordering').filter((route) => route.includes('/api/v1/'))).toEqual([]);
  });
});

describe('GET /readyz', () => {
  it('is ready when MySQL and RabbitMQ answer', async () => {
    expect((await request(app()).get('/readyz')).status).toBe(200);
  });
});

describe('config', () => {
  const env = {
    SERVICE_NAME: 'bp-ordering',
    DB_HOST: 'mysql',
    DB_NAME: 'ordering',
    DB_USER: 'ordering',
    DB_PASSWORD: 'x',
    RABBITMQ_URL: 'amqp://rabbitmq',
    VALKEY_URL: 'redis://valkey:6379',
    JWKS_URL: 'http://identity/jwks',
    JWT_ISSUER: 'https://identity.barpraza.test',
    VENUE_ID: '11111111-1111-1111-1111-111111111111',
    VENUE_URL: 'http://venue:3000',
    CATALOG_URL: 'http://catalog:3000',
    IDENTITY_URL: 'http://identity:3000',
    SERVICE_CLIENT_SECRET: 'secret',
  };

  it('reads the settings, with the staff cookie of identity and 20 orders per address an hour by default', () => {
    expect(loadOrderingConfig(env).STAFF_COOKIE).toBe('__Host-bp_s_at');
    expect(loadOrderingConfig(env).ORDERS_PER_IP_PER_HOUR).toBe(20);
    expect(loadOrderingConfig(env).ONLINE_PAYMENT_TIMEOUT_SECONDS).toBe(900);
    expect(loadOrderingConfig(env).GROWTH_URL).toBe('http://growth:3000');
    expect(loadOrderingConfig(env)).toMatchObject({
      BOOKING_URL: 'http://booking:3000',
      QR_ORDERS_PER_TOKEN_PER_HOUR: 30,
      QR_ORDERS_PER_IP_PER_HOUR: 120,
      QR_CALLS_PER_TOKEN_PER_HOUR: 20,
      QR_BILLS_PER_TOKEN_PER_HOUR: 600,
    });
    expect(loadOrderingConfig({ ...env, GROWTH_URL: 'http://g:1' }).GROWTH_URL).toBe('http://g:1');
    expect(loadOrderingConfig({ ...env, ONLINE_PAYMENT_TIMEOUT_SECONDS: '60' }).ONLINE_PAYMENT_TIMEOUT_SECONDS).toBe(
      60,
    );
  });

  it.each(['QR_CALLS_PER_TOKEN_PER_HOUR', 'QR_BILLS_PER_TOKEN_PER_HOUR'])('reads %s and refuses less than 1', (key) => {
    expect(loadOrderingConfig({ ...env, [key]: '5' })).toMatchObject({ [key]: 5 });
    for (const value of ['0', '1.5', 'many'])
      expect(() => loadOrderingConfig({ ...env, [key]: value })).toThrow(new RegExp(key));
  });

  it('refuses to start without the key address', () => {
    expect(() => loadOrderingConfig({ ...env, JWKS_URL: undefined })).toThrow(/JWKS_URL/);
  });
});
