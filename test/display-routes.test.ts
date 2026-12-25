import { createAuth, createLogger, type Broker, type DbPool } from '@barpraza/service-kit';
import { BAR_PRAZA_VENUE_ID, expectMatchesOpenApi, startTestJwks, type TestJwks } from '@barpraza/testing';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildApp } from '../src/app.js';

const pool = { query: () => Promise.resolve([[{ ok: 1 }], []]) } as unknown as DbPool;
const broker = { channel: () => Promise.resolve({ close: () => Promise.resolve() }) } as unknown as Broker;
const consoleBoard = { board: vi.fn() };
const orders = { list: vi.fn() };
const display = { ready: vi.fn() };

const NUMBERS = { preparing: ['42', '43'], ready: ['41'] };
const DISPLAY = '/api/v1/display/ready';

let jwks: TestJwks;
let tv: string;
let staff: string;

beforeAll(async () => {
  jwks = await startTestJwks();
  tv = await jwks.signStaffToken({ role: 'display', perms: ['display.view'] });
  staff = await jwks.signStaffToken({ role: 'staff', perms: ['orders.view'] });
});
afterAll(async () => {
  await jwks.close();
});
beforeEach(() => {
  consoleBoard.board.mockReset();
  orders.list.mockReset();
  display.ready.mockReset().mockResolvedValue(NUMBERS);
});

const app = () =>
  buildApp({
    serviceName: 'bp-ordering',
    display,
    pool,
    logger: createLogger('silent'),
    broker,
    orders,
    slots: { free: vi.fn() },
    consoleBoard,
    checkout: { quote: vi.fn(), place: vi.fn() },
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
    resolveQr: vi.fn(),
    qrLimit: (_req, _res, next) => next(),
    qrBillLimit: (_req, _res, next) => next(),
    qrCallLimit: (_req, _res, next) => next(),
    tableBill: { read: vi.fn() },
    auth: createAuth({ jwksUrl: `${jwks.url}/jwks`, issuer: jwks.issuer }),
  });

const get = (path: string, token: string) => request(app()).get(path).set('Cookie', `bp_staff=${token}`);

describe('GET /api/v1/display/ready', () => {
  it('answers the numbers of the venue in the token, never cached', async () => {
    const res = await get(DISPLAY, tv);
    expect(res.status).toBe(200);
    expect(res.body).toEqual(NUMBERS);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(display.ready).toHaveBeenCalledWith(BAR_PRAZA_VENUE_ID);
    expectMatchesOpenApi(res, 'ordering', 'getDisplayReady');
  });

  it('answers two empty lists when nothing is on the board', async () => {
    display.ready.mockResolvedValue({ preparing: [], ready: [] });
    const res = await get(DISPLAY, tv);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ preparing: [], ready: [] });
  });

  it('ignores a venue in the query', async () => {
    await get(`${DISPLAY}?venue_id=22222222-aaaa-aaaa-aaaa-222222222222`, tv);
    expect(display.ready).toHaveBeenCalledExactlyOnceWith(BAR_PRAZA_VENUE_ID);
  });

  it('answers 401 without a cookie or with a broken token', async () => {
    expect((await request(app()).get(DISPLAY)).status).toBe(401);
    expect((await get(DISPLAY, 'nope')).status).toBe(401);
    expect(display.ready).not.toHaveBeenCalled();
  });

  it('answers 401 for a customer token', async () => {
    expect((await get(DISPLAY, await jwks.signCustomerToken())).status).toBe(401);
    expect(display.ready).not.toHaveBeenCalled();
  });

  it('answers 403 for staff with orders.view and no display.view', async () => {
    expect((await get(DISPLAY, staff)).status).toBe(403);
    expect(display.ready).not.toHaveBeenCalled();
  });
});

describe('the display token on other routes', () => {
  it.each(['/api/v1/console/orders', '/api/v1/orders'])('answers 403 on %s', async (path) => {
    expect((await get(path, tv)).status).toBe(403);
    expect(consoleBoard.board).not.toHaveBeenCalled();
    expect(orders.list).not.toHaveBeenCalled();
  });
});
