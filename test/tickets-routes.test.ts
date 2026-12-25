import {
  createAuth,
  createLogger,
  createMemoryStore,
  byIp,
  rateLimit,
  withTransaction,
  type Broker,
} from '@barpraza/service-kit';
import {
  BAR_PRAZA_VENUE_ID,
  expectEventMatches,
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
import { createCheckoutService } from '../src/application/checkout.service.js';
import { createOrderMovesService } from '../src/application/order-moves.service.js';
import { createSlotsService } from '../src/application/slots.service.js';
import { createTicketsService } from '../src/application/tickets.service.js';
import { createTrackingService } from '../src/application/tracking.service.js';
import { saveDish, saveMenu } from '../src/infrastructure/catalog-variants.repository.js';
import { saveRules } from '../src/infrastructure/venue-rules.repository.js';
import { PULPO, PULPO_ENTERA, PULPO_MEDIA, TORTILLA, TORTILLA_PINCHO, dish, tortilla } from './catalog-fixtures.js';
import { insertOrder } from './order-fixtures.js';
import { venueRules } from './venue-fixtures.js';

const broker = { channel: () => Promise.resolve({ close: () => Promise.resolve() }) } as unknown as Broker;
const now = () => new Date('2026-11-20T12:02:00.000Z');
const OTHER_VENUE = '99999999-0000-4000-8000-000000000000';

let mysql: MysqlHandle;
let db: TestDatabase;
let jwks: TestJwks;
let owner: string;
let floor: string;
let kitchen: string;
const readMenu = vi.fn();
const readTableLabel = vi.fn<(tableId: string) => Promise<string | null>>();

beforeAll(async () => {
  mysql = await startMysql();
  db = await mysql.createDatabase({ migrationsDir: 'migrations' });
  jwks = await startTestJwks();
  owner = await jwks.signStaffToken({
    role: 'owner',
    perms: ['orders.view', 'orders.take', 'console.status', 'orders.cancel'],
    name: 'Lucía',
    deviceName: 'Barra 1',
  });
  floor = await jwks.signStaffToken({ role: 'floor', perms: ['orders.view', 'orders.take', 'console.status'] });
  kitchen = await jwks.signStaffToken({ role: 'kitchen', perms: ['orders.view', 'console.status'] });
});
afterAll(async () => {
  await jwks.close();
  await db.drop();
  await mysql.stop();
});
beforeEach(async () => {
  for (const table of [
    'order_events',
    'order_items',
    'orders',
    'order_counters',
    'outbox',
    'idempotency_keys',
    'catalog_variants',
    'venue_rules',
  ]) {
    await db.pool.query(`DELETE FROM ${table}`);
  }
  await saveRules(db.pool, BAR_PRAZA_VENUE_ID, venueRules());
  await saveMenu(db.pool, [dish(), tortilla()]);
  readMenu.mockReset();
  readTableLabel.mockReset().mockResolvedValue(null);
});

const app = () => {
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
      saga: { start: vi.fn().mockResolvedValue(undefined) },
      slots,
      readMenu,
      now,
    }),
    moves: createOrderMovesService({ pool: db.pool, now }),
    tracking: createTrackingService({ pool: db.pool }),
    tickets: createTicketsService({ pool: db.pool, readMenu, readTableLabel, now }),
    history: { page: vi.fn() },
    customerData: { ordersOf: vi.fn(), erase: vi.fn() },
    totals: { find: vi.fn() },
    stream: { pollMs: 30, heartbeatMs: 60_000, maxPerIp: 5 },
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

type Server = ReturnType<typeof app>;
type Line = TicketBody['lines'][number];

function lineAt(ticket: TicketBody, index: number): Line {
  const line = ticket.lines[index];
  if (line === undefined) throw new Error(`no line ${String(index)}`);
  return line;
}

const staff = (token: string) => `bp_staff=${token}`;

interface TicketBody {
  id: string;
  number: string;
  status: string;
  total_cents: number;
  lines: {
    id: string;
    version: number;
    qty: number;
    note: string | null;
    sent_at: string | null;
    served_at: string | null;
    voided_at: string | null;
    station: string | null;
  }[];
}

const openTicket = (server: Server, key: string, body: unknown = { channel: 'bar' }, token = owner) =>
  request(server).post('/api/v1/staff/orders').set('Cookie', staff(token)).set('Idempotency-Key', key).send(body);

const addItems = (server: Server, id: string, key: string, items: unknown, token = owner) =>
  request(server)
    .post(`/api/v1/orders/${id}/items`)
    .set('Cookie', staff(token))
    .set('Idempotency-Key', key)
    .send({ items });

const edit = (server: Server, id: string, itemId: string, body: unknown, token = owner) =>
  request(server).patch(`/api/v1/orders/${id}/items/${itemId}`).set('Cookie', staff(token)).send(body);

const remove = (server: Server, id: string, itemId: string, body: unknown, token = owner) =>
  request(server).delete(`/api/v1/orders/${id}/items/${itemId}`).set('Cookie', staff(token)).send(body);

const send = (server: Server, id: string, token = owner) =>
  request(server).post(`/api/v1/orders/${id}/send-to-kitchen`).set('Cookie', staff(token));

const serve = (server: Server, id: string, itemId: string, token = owner) =>
  request(server).post(`/api/v1/orders/${id}/items/${itemId}/served`).set('Cookie', staff(token));

const move = (server: Server, id: string, to: string, token = owner) =>
  request(server).post(`/api/v1/orders/${id}/status`).set('Cookie', staff(token)).send({ to });

async function ticketWithLines(server: Server): Promise<TicketBody> {
  const opened = await openTicket(server, 'open-1');
  const added = await addItems(server, (opened.body as TicketBody).id, 'add-1', [
    { variant_id: PULPO_MEDIA, qty: 2, note: 'sin pimentón' },
    { variant_id: TORTILLA_PINCHO, qty: 1 },
  ]);
  return added.body as TicketBody;
}

const foreignTicket = () =>
  insertOrder(db.pool, {
    venueId: OTHER_VENUE,
    number: '1',
    date: '2026-11-20',
    placedAt: '2026-11-20T11:00:00.000Z',
    totalCents: 0,
    channel: 'bar',
    status: 'open',
  });

const outbox = async () => {
  const [rows] = await db.pool.query<RowDataPacket[]>('SELECT type, payload FROM outbox ORDER BY occurred_at, type');
  return rows.map((row) => ({ type: row['type'], data: (row['payload'] as { data: unknown }).data }));
};

const eventTypes = async (orderId: string) => {
  const [rows] = await db.pool.query<RowDataPacket[]>(
    'SELECT type, staff_name, device_name FROM order_events WHERE order_id = ? ORDER BY id',
    [orderId],
  );
  return rows.map((row) => ({ type: row['type'], staff: row['staff_name'], device: row['device_name'] }));
};

describe('POST /api/v1/staff/orders', () => {
  it('opens an empty bar ticket with the next number of the business date', async () => {
    const server = app();
    await insertOrder(db.pool, {
      venueId: BAR_PRAZA_VENUE_ID,
      number: '1',
      date: '2026-11-20',
      placedAt: '2026-11-20T11:00:00.000Z',
      totalCents: 100,
    });
    await db.pool.query('INSERT INTO order_counters (venue_id, business_date, last_number) VALUES (?, ?, 1)', [
      BAR_PRAZA_VENUE_ID,
      '2026-11-20',
    ]);
    const res = await openTicket(server, 'open-1');
    expect(res.status).toBe(201);
    expectMatchesOpenApi(res, 'ordering', 'postStaffOrders');
    expect(res.body).toEqual({
      id: expect.any(String),
      number: '2',
      status: 'open',
      channel: 'bar',
      table_id: null,
      customer_name: null,
      placed_at: '2026-11-20T12:02:00.000Z',
      total_cents: 0,
      lines: [],
    });
    expect(await eventTypes((res.body as TicketBody).id)).toEqual([
      { type: 'created', staff: 'Lucía', device: 'Barra 1' },
    ]);
  });

  it('opens a table ticket and a phone ticket with the customer name', async () => {
    const server = app();
    const table = await openTicket(server, 'open-t', { channel: 'table', table_id: 'mesa-4' });
    expect(table.status).toBe(201);
    expect(table.body).toMatchObject({ channel: 'table', table_id: 'mesa-4' });
    const phone = await openTicket(server, 'open-p', { channel: 'phone', customer_name: ' Xan ' });
    expect(phone.body).toMatchObject({ channel: 'phone', customer_name: 'Xan', number: '2' });
  });

  it('answers the same ticket again for the same Idempotency-Key', async () => {
    const server = app();
    const first = await openTicket(server, 'same');
    const again = await openTicket(server, 'same');
    expect(again.status).toBe(201);
    expect((again.body as TicketBody).id).toBe((first.body as TicketBody).id);
    const [rows] = await db.pool.query<RowDataPacket[]>('SELECT COUNT(*) AS n FROM orders');
    expect(rows[0]?.['n']).toBe(1);
  });

  it.each([
    [{ channel: 'app' }],
    [{ channel: 'table' }],
    [{ channel: 'bar', extra: 1 }],
    [{ channel: 'bar', customer_name: '' }],
    [{ channel: 'bar', customer_name: 'x'.repeat(81) }],
  ])('refuses %j with 400 validation_error', async (body) => {
    const res = await openTicket(app(), 'bad', body);
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('validation_error');
  });

  it('refuses Cocina with 403 forbidden and a caller with no session with 401', async () => {
    const server = app();
    expect((await openTicket(server, 'k', { channel: 'bar' }, kitchen)).status).toBe(403);
    const anonymous = await request(server)
      .post('/api/v1/staff/orders')
      .set('Idempotency-Key', 'anon')
      .send({ channel: 'bar' });
    expect(anonymous.status).toBe(401);
  });
});

describe('GET /api/v1/staff/orders', () => {
  const list = (server: Server, token = owner) =>
    request(server).get('/api/v1/staff/orders').set('Cookie', staff(token));

  it('lists the open tickets of the business date with their lines, newest first', async () => {
    const server = app();
    const first = await ticketWithLines(server);
    const second = await openTicket(server, 'open-2', { channel: 'table', table_id: 'mesa-4' });
    const res = await list(server);
    expect(res.status).toBe(200);
    expectMatchesOpenApi(res, 'ordering', 'getStaffOrders');
    const tickets = (res.body as { tickets: TicketBody[] }).tickets;
    expect(tickets.map((ticket) => ticket.id)).toEqual([(second.body as TicketBody).id, first.id]);
    expect(tickets[1]?.lines).toHaveLength(2);
    expect(tickets[1]?.total_cents).toBe(first.total_cents);
  });

  it('leaves out paid tickets, pickup orders, other days and other venues', async () => {
    const server = app();
    const paid = await openTicket(server, 'open-paid');
    await move(server, (paid.body as TicketBody).id, 'paid');
    await insertOrder(db.pool, {
      venueId: BAR_PRAZA_VENUE_ID,
      number: '8',
      date: '2026-11-20',
      placedAt: '2026-11-20T11:00:00.000Z',
      totalCents: 100,
    });
    await insertOrder(db.pool, {
      venueId: BAR_PRAZA_VENUE_ID,
      number: '9',
      date: '2026-11-19',
      placedAt: '2026-11-19T11:00:00.000Z',
      totalCents: 0,
      channel: 'bar',
      status: 'open',
    });
    await foreignTicket();
    const res = await list(server);
    expect((res.body as { tickets: unknown[] }).tickets).toEqual([]);
  });

  it('answers an empty list when nothing is open', async () => {
    const res = await list(app());
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ tickets: [] });
  });

  it('refuses Cocina with 403 forbidden and a caller with no session with 401', async () => {
    const server = app();
    expect((await list(server, kitchen)).status).toBe(403);
    expect((await request(server).get('/api/v1/staff/orders')).status).toBe(401);
  });
});

describe('POST /api/v1/orders/:id/items', () => {
  it('adds lines with the price snapshot of the catalog copy and keeps the total', async () => {
    const server = app();
    const ticket = await ticketWithLines(server);
    expect(ticket.total_cents).toBe(2 * 1100 + 350);
    expect(ticket.lines).toEqual([
      {
        id: expect.any(String),
        variant_id: PULPO_MEDIA,
        name: 'Pulpo á feira · Media',
        qty: 2,
        unit_price_cents: 1100,
        line_cents: 2200,
        note: 'sin pimentón',
        modifiers: [],
        station: null,
        version: 1,
        sent_at: null,
        served_at: null,
        voided_at: null,
      },
      expect.objectContaining({ variant_id: TORTILLA_PINCHO, name: 'Tortilla de patatas', line_cents: 350 }),
    ]);
    await saveDish(db.pool, PULPO, dish({ variants: [{ id: PULPO_MEDIA, name: 'Media', price_cents: 1300 }] }));
    const later = await addItems(server, ticket.id, 'add-2', [{ variant_id: PULPO_MEDIA, qty: 1 }]);
    expect(later.status).toBe(201);
    expectMatchesOpenApi(later, 'ordering', 'postOrdersByIdItems');
    expect((later.body as TicketBody).lines.map((line) => line.qty)).toEqual([2, 1, 1]);
    expect((later.body as TicketBody).total_cents).toBe(2200 + 350 + 1300);
  });

  it('reads the menu from catalog when the copy is empty', async () => {
    const server = app();
    await db.pool.query('DELETE FROM catalog_variants');
    readMenu.mockResolvedValue([dish()]);
    const opened = await openTicket(server, 'o');
    const res = await addItems(server, (opened.body as TicketBody).id, 'a', [{ variant_id: PULPO_ENTERA, qty: 1 }]);
    expect(res.status).toBe(201);
    expect((res.body as TicketBody).total_cents).toBe(1900);
  });

  it('adds the lines once per Idempotency-Key', async () => {
    const server = app();
    const opened = await openTicket(server, 'o');
    const id = (opened.body as TicketBody).id;
    await addItems(server, id, 'twice', [{ variant_id: PULPO_MEDIA, qty: 1 }]);
    const again = await addItems(server, id, 'twice', [{ variant_id: PULPO_MEDIA, qty: 1 }]);
    expect((again.body as TicketBody).lines).toHaveLength(1);
  });

  it('refuses a sold-out or unknown variant with 409 product_unavailable and adds nothing', async () => {
    const server = app();
    await saveDish(db.pool, PULPO, dish({ is_available: false }));
    const opened = await openTicket(server, 'o');
    const id = (opened.body as TicketBody).id;
    const soldOut = await addItems(server, id, 'a', [
      { variant_id: TORTILLA_PINCHO, qty: 1 },
      { variant_id: PULPO_MEDIA, qty: 1 },
    ]);
    expect(soldOut.status).toBe(409);
    expect(soldOut.body.error).toMatchObject({ code: 'product_unavailable', variant_id: PULPO_MEDIA });
    const unknown = await addItems(server, id, 'b', [{ variant_id: 'nope', qty: 1 }]);
    expect(unknown.body.error.code).toBe('product_unavailable');
    const [rows] = await db.pool.query<RowDataPacket[]>('SELECT COUNT(*) AS n FROM order_items');
    expect(rows[0]?.['n']).toBe(0);
  });

  it('refuses a closed ticket with 409 ticket_closed and a pickup order the same way', async () => {
    const server = app();
    const paid = await insertOrder(db.pool, {
      venueId: BAR_PRAZA_VENUE_ID,
      number: '7',
      date: '2026-11-20',
      placedAt: '2026-11-20T11:00:00.000Z',
      totalCents: 0,
      channel: 'bar',
      status: 'paid',
    });
    const pickup = await insertOrder(db.pool, {
      venueId: BAR_PRAZA_VENUE_ID,
      number: '8',
      date: '2026-11-20',
      placedAt: '2026-11-20T11:00:00.000Z',
      totalCents: 0,
    });
    for (const id of [paid, pickup]) {
      const res = await addItems(server, id, `k-${id}`, [{ variant_id: PULPO_MEDIA, qty: 1 }]);
      expect(res.status).toBe(409);
      expect(res.body.error.code).toBe('ticket_closed');
    }
  });

  it("answers 404 for an unknown ticket or another venue's ticket", async () => {
    const server = app();
    const foreignId = await foreignTicket();
    expect((await addItems(server, 'nope', 'a', [{ variant_id: PULPO_MEDIA, qty: 1 }])).status).toBe(404);
    const foreign = await addItems(server, foreignId, 'b', [{ variant_id: PULPO_MEDIA, qty: 1 }]);
    expect(foreign.status).toBe(404);
    expect(foreign.body.error.code).toBe('not_found');
  });

  it.each([[[]], [[{ variant_id: PULPO_MEDIA, qty: 0 }]], [[{ variant_id: PULPO_MEDIA, qty: 21 }]], ['x']])(
    'refuses items %j with 400',
    async (items) => {
      const server = app();
      const opened = await openTicket(server, 'o');
      expect((await addItems(server, (opened.body as TicketBody).id, 'a', items)).status).toBe(400);
    },
  );

  it('refuses Cocina with 403', async () => {
    const server = app();
    const opened = await openTicket(server, 'o');
    const res = await addItems(
      server,
      (opened.body as TicketBody).id,
      'a',
      [{ variant_id: PULPO_MEDIA, qty: 1 }],
      kitchen,
    );
    expect(res.status).toBe(403);
  });
});

describe('PATCH /api/v1/orders/:id/items/:itemId', () => {
  it('changes qty and note of an unsent line and bumps its version', async () => {
    const server = app();
    const ticket = await ticketWithLines(server);
    const line = lineAt(ticket, 0);
    const res = await edit(server, ticket.id, line.id, { version: 1, qty: 3, note: null });
    expect(res.status).toBe(200);
    expectMatchesOpenApi(res, 'ordering', 'patchOrdersByIdItemsByItemId');
    expect((res.body as TicketBody).lines[0]).toMatchObject({ qty: 3, note: null, version: 2 });
    expect((res.body as TicketBody).total_cents).toBe(3 * 1100 + 350);
    const noteOnly = await edit(server, ticket.id, line.id, { version: 2, note: 'ben feito' }, floor);
    expect((noteOnly.body as TicketBody).lines[0]).toMatchObject({ qty: 3, note: 'ben feito', version: 3 });
  });

  it('refuses an old version with 409 stale_version, as when two tablets edit the same line', async () => {
    const server = app();
    const ticket = await ticketWithLines(server);
    const line = lineAt(ticket, 0);
    const [first, second] = await Promise.all([
      edit(server, ticket.id, line.id, { version: 1, qty: 3 }),
      edit(server, ticket.id, line.id, { version: 1, qty: 4 }),
    ]);
    expect([first.status, second.status].sort()).toEqual([200, 409]);
    const refused = first.status === 409 ? first : second;
    expect(refused.body.error.code).toBe('stale_version');
  });

  it('refuses a sent line with 409 line_sent', async () => {
    const server = app();
    const ticket = await ticketWithLines(server);
    await send(server, ticket.id);
    const res = await edit(server, ticket.id, lineAt(ticket, 0).id, { version: 1, qty: 3 });
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('line_sent');
  });

  it('answers 404 for an unknown line, a line of another ticket or a voided line', async () => {
    const server = app();
    const ticket = await ticketWithLines(server);
    const other = await openTicket(server, 'other');
    expect((await edit(server, ticket.id, 'nope', { version: 1, qty: 2 })).status).toBe(404);
    expect(
      (await edit(server, (other.body as TicketBody).id, lineAt(ticket, 0).id, { version: 1, qty: 2 })).status,
    ).toBe(404);
    await remove(server, ticket.id, lineAt(ticket, 1).id, { version: 1 });
    expect((await edit(server, ticket.id, lineAt(ticket, 1).id, { version: 1, qty: 2 })).status).toBe(404);
  });

  it.each([[{ qty: 2 }], [{ version: 1 }], [{ version: 1, qty: 0 }], [{ version: 1, note: 'x'.repeat(141) }]])(
    'refuses %j with 400',
    async (body) => {
      const server = app();
      const ticket = await ticketWithLines(server);
      expect((await edit(server, ticket.id, lineAt(ticket, 0).id, body)).status).toBe(400);
    },
  );

  it('refuses Cocina with 403', async () => {
    const server = app();
    const ticket = await ticketWithLines(server);
    expect((await edit(server, ticket.id, lineAt(ticket, 0).id, { version: 1, qty: 2 }, kitchen)).status).toBe(403);
  });
});

describe('DELETE /api/v1/orders/:id/items/:itemId', () => {
  it('removes an unsent line and lowers the total', async () => {
    const server = app();
    const ticket = await ticketWithLines(server);
    const res = await remove(server, ticket.id, lineAt(ticket, 1).id, { version: 1 }, floor);
    expect(res.status).toBe(200);
    expectMatchesOpenApi(res, 'ordering', 'deleteOrdersByIdItemsByItemId');
    expect((res.body as TicketBody).lines).toHaveLength(1);
    expect((res.body as TicketBody).total_cents).toBe(2200);
  });

  it('voids a sent line with orders.cancel and a reason, keeping it on the ticket', async () => {
    const server = app();
    const ticket = await ticketWithLines(server);
    await send(server, ticket.id);
    const res = await remove(server, ticket.id, lineAt(ticket, 0).id, { version: 1, reason: 'Cliente cambió' });
    expect(res.status).toBe(200);
    const voided = lineAt(res.body as TicketBody, 0);
    expect(voided.voided_at).toBe('2026-11-20T12:02:00.000Z');
    expect(voided.version).toBe(2);
    expect((res.body as TicketBody).total_cents).toBe(350);
    expect(await eventTypes(ticket.id)).toContainEqual({ type: 'line_voided', staff: 'Lucía', device: 'Barra 1' });
  });

  it('refuses to void a sent line without orders.cancel (403) or without a reason (422 reason_required)', async () => {
    const server = app();
    const ticket = await ticketWithLines(server);
    await send(server, ticket.id);
    const line = lineAt(ticket, 0);
    const forbidden = await remove(server, ticket.id, line.id, { version: 1, reason: 'x' }, floor);
    expect(forbidden.status).toBe(403);
    expect(forbidden.body.error.code).toBe('forbidden');
    const noReason = await remove(server, ticket.id, line.id, { version: 1 });
    expect(noReason.status).toBe(422);
    expect(noReason.body.error.code).toBe('reason_required');
  });

  it('refuses an old version with 409 stale_version and a voided line with 404', async () => {
    const server = app();
    const ticket = await ticketWithLines(server);
    await send(server, ticket.id);
    const line = lineAt(ticket, 0);
    expect((await remove(server, ticket.id, line.id, { version: 5, reason: 'x' })).body.error.code).toBe(
      'stale_version',
    );
    await remove(server, ticket.id, line.id, { version: 1, reason: 'x' });
    expect((await remove(server, ticket.id, line.id, { version: 1, reason: 'x' })).status).toBe(404);
  });

  it('refuses a body without version with 400 and Cocina with 403', async () => {
    const server = app();
    const ticket = await ticketWithLines(server);
    expect((await remove(server, ticket.id, lineAt(ticket, 0).id, {})).status).toBe(400);
    expect((await remove(server, ticket.id, lineAt(ticket, 0).id, { version: 1 }, kitchen)).status).toBe(403);
  });
});

describe('POST /api/v1/orders/:id/send-to-kitchen', () => {
  it('stamps the unsent lines and publishes one order.items_sent for the kitchen', async () => {
    const server = app();
    const ticket = await ticketWithLines(server);
    const res = await send(server, ticket.id, floor);
    expect(res.status).toBe(200);
    expectMatchesOpenApi(res, 'ordering', 'postOrdersByIdSendToKitchen');
    for (const line of (res.body as TicketBody).lines) {
      expect(line).toMatchObject({ sent_at: '2026-11-20T12:02:00.000Z', station: 'kitchen', version: 1 });
    }
    expect(await outbox()).toEqual([
      {
        type: 'order.items_sent',
        data: {
          order_id: ticket.id,
          item_ids: ticket.lines.map((line) => line.id),
          station: 'kitchen',
          ticket: {
            number: ticket.number,
            channel: 'bar',
            table_label: null,
            items: [
              {
                id: lineAt(ticket, 0).id,
                product_id: PULPO,
                name: 'Pulpo á feira · Media',
                qty: 2,
                note: 'sin pimentón',
              },
              { id: lineAt(ticket, 1).id, product_id: TORTILLA, name: 'Tortilla de patatas', qty: 1, note: null },
            ],
          },
        },
      },
    ]);
    expect((await eventTypes(ticket.id)).map((event) => event.type)).toEqual(['created', 'items_sent']);
  });

  it('sends only the lines added since the last send', async () => {
    const server = app();
    const ticket = await ticketWithLines(server);
    await send(server, ticket.id);
    const added = await addItems(server, ticket.id, 'later', [{ variant_id: PULPO_ENTERA, qty: 1 }]);
    const newLine = lineAt(added.body as TicketBody, 2);
    await db.pool.query('DELETE FROM outbox');
    await send(server, ticket.id);
    expect(await outbox()).toEqual([
      {
        type: 'order.items_sent',
        data: {
          order_id: ticket.id,
          item_ids: [newLine.id],
          station: 'kitchen',
          ticket: {
            number: ticket.number,
            channel: 'bar',
            table_label: null,
            items: [{ id: newLine.id, product_id: PULPO, name: 'Pulpo á feira · Ración', qty: 1, note: null }],
          },
        },
      },
    ]);
  });

  /** Opens a ticket with one line, sends it and returns the stored order.items_sent message. */
  const sendOne = async (body: unknown) => {
    const server = app();
    const opened = await openTicket(server, 'one', body);
    const id = (opened.body as TicketBody).id;
    await addItems(server, id, 'one-line', [{ variant_id: PULPO_MEDIA, qty: 1 }]);
    expect((await send(server, id)).status).toBe(200);
    const [rows] = await db.pool.query<RowDataPacket[]>('SELECT payload FROM outbox');
    return rows[0]?.['payload'] as { data: { ticket: unknown } };
  };

  it('sends a line without its product when the dish left the menu', async () => {
    const server = app();
    const ticket = await ticketWithLines(server);
    await db.pool.query('DELETE FROM catalog_variants');
    expect((await send(server, ticket.id)).status).toBe(200);
    const [event] = (await outbox()) as { data: { ticket: { items: object[] } } }[];
    expect(event?.data.ticket.items[0]).not.toHaveProperty('product_id');
  });

  it('puts the label of the table on the ticket', async () => {
    readTableLabel.mockResolvedValue('4');
    const event = await sendOne({ channel: 'table', table_id: 'mesa-4' });
    expect(event.data.ticket).toMatchObject({ channel: 'table', table_label: '4' });
    expect(readTableLabel).toHaveBeenCalledWith('mesa-4');
    expectEventMatches(event, 'order.items_sent');
  });

  it('sends the lines without a label when the table cannot be read', async () => {
    const event = await sendOne({ channel: 'table', table_id: 'mesa-4' });
    expect(event.data.ticket).toMatchObject({ channel: 'table', table_label: null });
    expectEventMatches(event, 'order.items_sent');
  });

  it.each([[{ channel: 'bar' }], [{ channel: 'phone', customer_name: 'Xan' }]])(
    'asks for no table for %j',
    async (body) => {
      const event = await sendOne(body);
      expect(event.data.ticket).toMatchObject({ channel: body.channel, table_label: null });
      expect(readTableLabel).not.toHaveBeenCalled();
    },
  );

  it('never puts the name of the customer in the event', async () => {
    const event = await sendOne({ channel: 'phone', customer_name: 'Xan Quintela' });
    expect(JSON.stringify(event)).not.toContain('Xan');
    expect(JSON.stringify(event)).not.toContain('customer_name');
  });

  it('refuses a ticket with nothing new with 409 nothing_to_send', async () => {
    const server = app();
    const opened = await openTicket(server, 'o');
    const res = await send(server, (opened.body as TicketBody).id);
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('nothing_to_send');
  });

  it("refuses Cocina with 403 and another venue's ticket with 404", async () => {
    const server = app();
    const ticket = await ticketWithLines(server);
    expect((await send(server, ticket.id, kitchen)).status).toBe(403);
    expect((await send(server, await foreignTicket())).status).toBe(404);
  });
});

describe('POST /api/v1/orders/:id/items/:itemId/served', () => {
  it('lets Cocina mark a sent line served, once', async () => {
    const server = app();
    const ticket = await ticketWithLines(server);
    await send(server, ticket.id);
    const res = await serve(server, ticket.id, lineAt(ticket, 0).id, kitchen);
    expect(res.status).toBe(200);
    expectMatchesOpenApi(res, 'ordering', 'postOrdersByIdItemsByItemIdServed');
    expect((res.body as TicketBody).lines[0]).toMatchObject({ served_at: '2026-11-20T12:02:00.000Z', version: 1 });
    const again = await serve(server, ticket.id, lineAt(ticket, 0).id, kitchen);
    expect(lineAt(again.body as TicketBody, 0).served_at).toBe('2026-11-20T12:02:00.000Z');
  });

  it('refuses an unsent line with 409 line_not_sent and a voided one with 404', async () => {
    const server = app();
    const ticket = await ticketWithLines(server);
    const unsent = await serve(server, ticket.id, lineAt(ticket, 0).id);
    expect(unsent.status).toBe(409);
    expect(unsent.body.error.code).toBe('line_not_sent');
    await send(server, ticket.id);
    await remove(server, ticket.id, lineAt(ticket, 1).id, { version: 1, reason: 'x' });
    expect((await serve(server, ticket.id, lineAt(ticket, 1).id)).status).toBe(404);
  });

  it('refuses a caller without console.status with 403', async () => {
    const server = app();
    const ticket = await ticketWithLines(server);
    const noStatus = await jwks.signStaffToken({ role: 'floor', perms: ['orders.take'] });
    expect((await serve(server, ticket.id, lineAt(ticket, 0).id, noStatus)).status).toBe(403);
  });

  it("answers 404 for another venue's ticket", async () => {
    const res = await serve(app(), await foreignTicket(), 'any-line');
    expect(res.status).toBe(404);
    expect(res.body.error.code).toBe('not_found');
  });
});

describe('the clock of the tickets service', () => {
  it('stamps a ticket with the current time when no clock is given', async () => {
    const tickets = createTicketsService({ pool: db.pool, readMenu });
    const before = Date.now();
    const ticket = await withTransaction(db.pool, (tx) =>
      tickets.open(
        tx,
        { channel: 'bar' },
        { userId: 's', venueId: BAR_PRAZA_VENUE_ID, role: 'owner', permissions: [] },
        {
          staffName: null,
          deviceName: null,
        },
      ),
    );
    expect(new Date(ticket.placed_at).getTime()).toBeGreaterThanOrEqual(before - 1000);
  });
});

describe('closing a ticket', () => {
  it('refuses to mark it paid while sent lines are neither served nor voided (409 lines_pending)', async () => {
    const server = app();
    const ticket = await ticketWithLines(server);
    await send(server, ticket.id);
    const pending = await move(server, ticket.id, 'paid');
    expect(pending.status).toBe(409);
    expect(pending.body.error.code).toBe('lines_pending');
    await serve(server, ticket.id, lineAt(ticket, 0).id);
    await remove(server, ticket.id, lineAt(ticket, 1).id, { version: 1, reason: 'Non quixo' });
    const paid = await move(server, ticket.id, 'paid');
    expect(paid.status).toBe(200);
    expect(paid.body.status).toBe('paid');
  });

  it('pays a ticket whose lines were never sent and then refuses new lines', async () => {
    const server = app();
    const ticket = await ticketWithLines(server);
    expect((await move(server, ticket.id, 'paid')).status).toBe(200);
    const closed = await addItems(server, ticket.id, 'late', [{ variant_id: PULPO_MEDIA, qty: 1 }]);
    expect(closed.body.error.code).toBe('ticket_closed');
    for (const res of [
      await edit(server, ticket.id, lineAt(ticket, 0).id, { version: 1, qty: 2 }),
      await remove(server, ticket.id, lineAt(ticket, 0).id, { version: 1 }),
      await send(server, ticket.id),
    ]) {
      expect(res.status).toBe(409);
      expect(res.body.error.code).toBe('ticket_closed');
    }
  });
});
