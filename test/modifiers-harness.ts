import { createAuth, createLogger, type Broker } from '@barpraza/service-kit';
import { BAR_PRAZA_VENUE_ID, startMysql, startTestJwks } from '@barpraza/testing';
import type { RowDataPacket } from 'mysql2';
import request from 'supertest';
import { vi } from 'vitest';
import { buildApp } from '../src/app.js';
import { createChannelOrdersService } from '../src/application/channel-orders.service.js';
import { createCheckoutService } from '../src/application/checkout.service.js';
import { createConsoleBoardService } from '../src/application/console-board.service.js';
import { createOrderExport } from '../src/application/order-export.service.js';
import { createOrderMovesService } from '../src/application/order-moves.service.js';
import { createSlotsService } from '../src/application/slots.service.js';
import { createTicketsService } from '../src/application/tickets.service.js';
import { createTrackingService } from '../src/application/tracking.service.js';
import { saveMenu } from '../src/infrastructure/catalog-variants.repository.js';
import { saveRules } from '../src/infrastructure/venue-rules.repository.js';
import { burger, dish, menuDelDia, tortilla } from './catalog-fixtures.js';
import { venueRules } from './venue-fixtures.js';

/** Friday 20 November 2026 at 13:02 in Madrid, inside the hours of the menú del día. */
export const LUNCH = '2026-11-20T12:02:00.000Z';
export const QR_TOKEN = 'a'.repeat(32);

const broker = { channel: () => Promise.resolve({ close: () => Promise.resolve() }) } as unknown as Broker;
const TABLES = [
  'order_events',
  'order_items',
  'orders',
  'order_counters',
  'pickup_slots',
  'outbox',
  'idempotency_keys',
  'catalog_variants',
  'venue_rules',
];

/** Starts MySQL and the app with the real order services, a clock the test moves and a saga that only records its calls. */
export async function startModifiersApp() {
  const mysql = await startMysql();
  const db = await mysql.createDatabase({ migrationsDir: 'migrations' });
  const jwks = await startTestJwks();
  const { pool } = db;
  const venueId = BAR_PRAZA_VENUE_ID;
  const clock = { now: new Date(LUNCH) };
  const now = () => clock.now;
  const startSaga = vi.fn().mockResolvedValue(undefined);
  const readMenu = vi.fn().mockResolvedValue([]);
  const slots = createSlotsService({ pool, venueId, readRules: vi.fn(), now });
  const app = buildApp({
    serviceName: 'bp-ordering',
    display: { ready: vi.fn() },
    pool,
    logger: createLogger('silent'),
    broker,
    orders: { list: vi.fn() },
    slots,
    consoleBoard: createConsoleBoardService({ pool, now }),
    checkout: createCheckoutService({ pool, venueId, saga: { start: startSaga }, slots, readMenu, now }),
    moves: createOrderMovesService({ pool, now }),
    tracking: createTrackingService({ pool, now }),
    tickets: createTicketsService({ pool, readMenu, readTableLabel: () => Promise.resolve(null), now }),
    history: { page: vi.fn() },
    customerData: { ordersOf: vi.fn(), erase: vi.fn() },
    totals: { find: vi.fn() },
    channelOrders: createChannelOrdersService({ pool, venueId, saga: { start: startSaga }, slots, readMenu, now }),
    orderExport: createOrderExport({ pool, venueId }),
    stream: { pollMs: 100, heartbeatMs: 25_000, maxPerIp: 5 },
    placeLimit: (_req, _res, next) => next(),
    resolveQr: () => Promise.resolve({ table_id: '44444444-4444-4444-8444-444444444444', table_label: '4' }),
    qrLimit: (_req, _res, next) => next(),
    qrBillLimit: (_req, _res, next) => next(),
    qrCallLimit: (_req, _res, next) => next(),
    tableBill: { read: vi.fn() },
    auth: createAuth({ jwksUrl: `${jwks.url}/jwks`, issuer: jwks.issuer }),
    staffCookie: 'bp_staff',
    customerCookie: 'bp_customer',
  });
  const staff = await jwks.signStaffToken({
    role: 'owner',
    perms: ['orders.view', 'orders.take', 'console.status', 'orders.cancel'],
  });
  const customer = await jwks.signCustomerToken({ sub: 'customer-anna' });
  const cookies = `bp_staff=${staff}; bp_customer=${customer}`;
  let keys = 0;

  return {
    db,
    clock,
    startSaga,
    get: (path: string) => request(app).get(`/api/v1${path}`).set('Cookie', cookies),
    /** Posts as the staff member and the customer of the tests, with a new Idempotency-Key. */
    post: (path: string, body: object = {}) => {
      keys += 1;
      return request(app)
        .post(`/api/v1${path}`)
        .set('Cookie', cookies)
        .set('Idempotency-Key', `key-${String(keys)}`)
        .send(body);
    },
    /** Calls a route for other services with a token of one scope. */
    async asService(scope: string, method: 'get' | 'post', path: string, body?: object, key?: string) {
      const token = await jwks.signServiceToken({ sub: 'channels', scope });
      const call = request(app)[method](path).set('Authorization', `Bearer ${token}`);
      if (key !== undefined) call.set('Idempotency-Key', key);
      return body === undefined ? call : call.send(body);
    },
    remove: (path: string, body: object) => request(app).delete(`/api/v1${path}`).set('Cookie', cookies).send(body),
    async count(table: string): Promise<number> {
      const [rows] = await pool.query<RowDataPacket[]>(`SELECT COUNT(*) AS n FROM ${table}`);
      return Number(rows[0]?.['n']);
    },
    /** Empties the tables, puts the clock back at LUNCH and stores the four dishes of the fixtures. */
    async reset() {
      clock.now = new Date(LUNCH);
      startSaga.mockClear();
      for (const table of TABLES) await pool.query(`DELETE FROM ${table}`);
      await saveRules(pool, venueId, venueRules());
      await saveMenu(pool, [dish(), tortilla(), burger(), menuDelDia()]);
    },
    async stop() {
      await jwks.close();
      await db.drop();
      await mysql.stop();
    },
  };
}

export type ModifiersApp = Awaited<ReturnType<typeof startModifiersApp>>;
