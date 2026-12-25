import { createAuth, createLogger, type Broker, type DbPool } from '@barpraza/service-kit';
import { BAR_PRAZA_VENUE_ID, expectMatchesOpenApi, startTestJwks, type TestJwks } from '@barpraza/testing';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildApp } from '../src/app.js';

const pool = { query: () => Promise.resolve([[{ ok: 1 }], []]) } as unknown as DbPool;
const broker = { channel: () => Promise.resolve({ close: () => Promise.resolve() }) } as unknown as Broker;
const consoleBoard = { board: vi.fn() };

const BOARD = {
  business_date: '2026-11-09',
  new: [
    {
      id: 'o1',
      number: '#1',
      channel: 'app',
      status: 'new',
      customer_name: 'Ana',
      is_asap: false,
      pickup_at: '2026-11-09T11:10:00.000Z',
      placed_at: '2026-11-09T10:50:00.000Z',
      total_cents: 900,
      minutes_waiting: 10,
      late: false,
      table_label: null,
      lines: [{ name: 'Caña', qty: 2, note: null, modifiers: [] }],
    },
  ],
  preparing: [],
  ready: [],
};

let jwks: TestJwks;
let viewer: string;
let noPerms: string;

beforeAll(async () => {
  jwks = await startTestJwks();
  viewer = await jwks.signStaffToken({ role: 'staff', perms: ['orders.view'] });
  noPerms = await jwks.signStaffToken({ role: 'staff', perms: [] });
});
afterAll(async () => {
  await jwks.close();
});
beforeEach(() => {
  consoleBoard.board.mockReset().mockResolvedValue(BOARD);
});

const app = () =>
  buildApp({
    serviceName: 'bp-ordering',
    display: { ready: vi.fn() },
    pool,
    logger: createLogger('silent'),
    broker,
    orders: { list: vi.fn() },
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

const get = (token: string) => request(app()).get('/api/v1/console/orders').set('Cookie', `bp_staff=${token}`);

describe('GET /api/v1/console/orders', () => {
  it('answers the board of the venue in the token with an ETag', async () => {
    const res = await get(viewer);
    expect(res.status).toBe(200);
    expect(res.body).toEqual(BOARD);
    expect(res.headers['etag']).toMatch(/^"[0-9a-f]{40}"$/);
    expect(res.headers['cache-control']).toBe('no-cache');
    expect(consoleBoard.board).toHaveBeenCalledWith(BAR_PRAZA_VENUE_ID);
    expectMatchesOpenApi(res, 'ordering', 'getConsoleOrders');
  });

  it('answers 304 with no body while the board has not changed', async () => {
    const first = await get(viewer);
    const again = await get(viewer).set('If-None-Match', String(first.headers['etag']));
    expect(again.status).toBe(304);
    expect(again.text).toBe('');
  });

  it('answers the new board when it changed since the ETag', async () => {
    const first = await get(viewer);
    consoleBoard.board.mockResolvedValue({ ...BOARD, new: [] });
    const again = await get(viewer).set('If-None-Match', String(first.headers['etag']));
    expect(again.status).toBe(200);
    expect(again.headers['etag']).not.toBe(first.headers['etag']);
  });

  it('refuses without a session or without orders.view', async () => {
    expect((await request(app()).get('/api/v1/console/orders')).status).toBe(401);
    expect((await get(noPerms)).status).toBe(403);
    expect(consoleBoard.board).not.toHaveBeenCalled();
  });
});
