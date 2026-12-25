import { randomUUID } from 'node:crypto';
import { createAuth, createLogger, type Broker, type DbPool } from '@barpraza/service-kit';
import { expectMatchesOpenApi, startTestJwks, type TestJwks } from '@barpraza/testing';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildApp } from '../src/app.js';
import { OrderError } from '../src/domain/order-state.js';

const pool = { query: () => Promise.resolve([[{ ok: 1 }], []]) } as unknown as DbPool;
const broker = { channel: () => Promise.resolve({ close: () => Promise.resolve() }) } as unknown as Broker;
const ORDER_ID = randomUUID();
const ANSWER = {
  order_id: ORDER_ID,
  venue_id: randomUUID(),
  number: '12',
  status: 'open',
  total_cents: 1850,
  items: [{ id: randomUUID(), name: 'Pulpo', qty: 1, price_cents: 1850 }],
};
const totals = { find: vi.fn() };
const cancel = vi.fn();
const move = vi.fn();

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
    moves: { byToken: vi.fn(), forStaff: vi.fn(), forCustomer: vi.fn(), move, cancel },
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
  cancel.mockReset();
  move.mockReset();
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

describe('POST /internal/orders/:id/cancel', () => {
  const VENUE = randomUUID();
  const BODY = { venue_id: VENUE, staff_id: 'staff-1', staff_name: 'Ux�a Rei', reason: 'No hay pulpo' };

  async function cancelAs(scope: string, body: object = BODY) {
    const token = await jwks.signServiceToken({ sub: 'ops', scope });
    return request(app).post(`/internal/orders/${ORDER_ID}/cancel`).set('Authorization', `Bearer ${token}`).send(body);
  }

  it('cancels in the name of the person who approved', async () => {
    const res = await cancelAs('orders.cancel');
    expect(res.status).toBe(204);
    expectMatchesOpenApi(res, 'ordering', 'postInternalOrdersByIdCancel');
    expect(cancel).toHaveBeenCalledWith(
      ORDER_ID,
      'No hay pulpo',
      { userId: 'staff-1', venueId: VENUE, role: '', permissions: [] },
      { staffName: 'Ux�a Rei', deviceName: null },
    );
  });

  it('answers 204 when the order is already cancelled', async () => {
    cancel.mockRejectedValue(new OrderError(409, 'invalid_transition', 'No', { from: 'cancelled', to: 'cancelled' }));
    expect((await cancelAs('orders.cancel')).status).toBe(204);
  });

  it.each([
    [404, 'not_found', {}],
    [409, 'invalid_transition', { from: 'collected', to: 'cancelled' }],
  ])('passes on the refusal %i %s', async (status, code, details) => {
    cancel.mockRejectedValue(new OrderError(status, code, 'No', details));
    const res = await cancelAs('orders.cancel');
    expect(res.status).toBe(status);
    expect(res.body.error.code).toBe(code);
    expectMatchesOpenApi(res, 'ordering', 'postInternalOrdersByIdCancel');
  });

  it('answers 500 when something else fails', async () => {
    cancel.mockRejectedValue(new Error('down'));
    expect((await cancelAs('orders.cancel')).status).toBe(500);
  });

  it.each([
    ['no reason', { ...BODY, reason: ' ' }],
    ['no name', { ...BODY, staff_name: '' }],
    ['a venue that is not an id', { ...BODY, venue_id: 'x' }],
    ['an unknown field', { ...BODY, role: 'owner' }],
  ])('refuses %s with 400', async (_name, body) => {
    expect((await cancelAs('orders.cancel', body)).status).toBe(400);
    expect(cancel).not.toHaveBeenCalled();
  });

  it('refuses another scope, a staff cookie and no token', async () => {
    expect((await cancelAs('orders.total')).status).toBe(403);
    const staff = await jwks.signStaffToken({ role: 'owner', perms: ['orders.cancel'] });
    const url = `/internal/orders/${ORDER_ID}/cancel`;
    expect((await request(app).post(url).set('Cookie', `bp_staff=${staff}`).send(BODY)).status).toBe(401);
    expect((await request(app).post(url).send(BODY)).status).toBe(401);
    expect(cancel).not.toHaveBeenCalled();
  });
});

describe('POST /internal/orders/:id/status', () => {
  const BODY = { venue_id: randomUUID(), staff_id: 'staff-1', staff_name: 'Ana Rei', to: 'ready' };

  async function moveAs(scope: string, body: object = BODY) {
    const token = await jwks.signServiceToken({ sub: 'ops', scope });
    return request(app).post(`/internal/orders/${ORDER_ID}/status`).set('Authorization', `Bearer ${token}`).send(body);
  }

  it('moves the order in the name of the person who tapped', async () => {
    const res = await moveAs('orders.status');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ status: 'ready' });
    expectMatchesOpenApi(res, 'ordering', 'postInternalOrdersByIdStatus');
    expect(move).toHaveBeenCalledWith(
      ORDER_ID,
      'ready',
      { userId: 'staff-1', venueId: BODY.venue_id, role: '', permissions: [] },
      { staffName: 'Ana Rei', deviceName: null },
    );
  });

  it('answers the same when the order is already there', async () => {
    move.mockRejectedValue(new OrderError(409, 'invalid_transition', 'No', { from: 'ready', to: 'ready' }));
    expect((await moveAs('orders.status')).body).toEqual({ status: 'ready' });
  });

  it('tells the status the order keeps', async () => {
    move.mockRejectedValue(new OrderError(409, 'invalid_transition', 'No', { from: 'cancelled', to: 'ready' }));
    const res = await moveAs('orders.status');
    expect(res.status).toBe(409);
    expect(res.body.error).toMatchObject({ code: 'invalid_transition', details: { status: 'cancelled' } });
    expectMatchesOpenApi(res, 'ordering', 'postInternalOrdersByIdStatus');
  });

  it('passes on the other refusals and refuses a wrong body', async () => {
    move.mockRejectedValueOnce(new OrderError(404, 'not_found', 'No'));
    expect((await moveAs('orders.status')).status).toBe(404);
    move.mockRejectedValueOnce(new OrderError(409, 'lines_pending', 'No'));
    expect((await moveAs('orders.status')).body.error.code).toBe('lines_pending');
    move.mockRejectedValueOnce(new Error('down'));
    expect((await moveAs('orders.status')).status).toBe(500);
    const wrong = await moveAs('orders.status', { ...BODY, to: 'cancelled' });
    expect([wrong.status, wrong.body.error.code]).toEqual([422, 'validation_error']);
  });

  it('refuses another scope, a staff cookie and no token', async () => {
    expect((await moveAs('orders.cancel')).status).toBe(403);
    const staff = await jwks.signStaffToken({ role: 'owner', perms: ['console.status'] });
    const url = `/internal/orders/${ORDER_ID}/status`;
    expect((await request(app).post(url).set('Cookie', `bp_staff=${staff}`).send(BODY)).status).toBe(401);
    expect((await request(app).post(url).send(BODY)).status).toBe(401);
    expect(move).not.toHaveBeenCalled();
  });
});
