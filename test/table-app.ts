import { createAuth, createLogger, createMemoryStore, rateLimit, type Broker } from '@barpraza/service-kit';
import { BAR_PRAZA_VENUE_ID, startMysql, startTestJwks } from '@barpraza/testing';
import request from 'supertest';
import { vi } from 'vitest';
import { buildApp } from '../src/app.js';
import { createTableBillService } from '../src/application/table-bill.service.js';
import type { createBookingClient } from '../src/infrastructure/booking-client.js';
import { clearOrders } from './order-fixtures.js';

export const TOKEN = 'a'.repeat(32);
export const OTHER_TOKEN = 'b'.repeat(32);
export const TABLE = { table_id: '44444444-4444-4444-8444-444444444444', table_label: '4' };
export const OTHER_TABLE = { table_id: '55555555-5555-4555-8555-555555555555', table_label: '7' };
export const OTHER_VENUE = '22222222-2222-2222-2222-222222222222';
export const NOON = '2026-11-20T12:02:00.000Z';

export const MALFORMED_TOKENS = [
  'a',
  'a'.repeat(33),
  'A'.repeat(32),
  'g'.repeat(32),
  `${TOKEN}%0A`,
  encodeURIComponent("' OR '1'='1"),
  encodeURIComponent('../internal/qr'),
];
export const BOOKING_REFUSALS = [
  ['not_found', 404, 'not_found', undefined],
  ['rotated', 410, 'qr_rotated', undefined],
  ['unavailable', 503, 'booking_unavailable', '5'],
] as const;

const broker = { channel: () => Promise.resolve({ close: () => Promise.resolve() }) } as unknown as Broker;
const limit = (name: string, max: number) =>
  rateLimit(createMemoryStore(), [{ name, limit: max, windowMs: 60_000, key: (req) => String(req.params['token']) }]);

/** Starts MySQL and the app with the real bill of a table and two known QR tokens. */
export async function startTableApp() {
  const mysql = await startMysql();
  const db = await mysql.createDatabase({ migrationsDir: 'migrations' });
  const jwks = await startTestJwks();
  const clock = { now: new Date(NOON) };
  const limits = { bill: 100, call: 100 };
  const resolveQr = vi.fn<ReturnType<typeof createBookingClient>>();

  const app = () =>
    buildApp({
      serviceName: 'bp-ordering',
      pool: db.pool,
      logger: createLogger('silent'),
      broker,
      orders: { list: vi.fn() },
      slots: { free: vi.fn() } as never,
      consoleBoard: { board: vi.fn() },
      display: { ready: vi.fn() },
      checkout: {} as never,
      moves: {} as never,
      tracking: {} as never,
      tickets: {} as never,
      history: { page: vi.fn() },
      customerData: { ordersOf: vi.fn(), erase: vi.fn() },
      totals: { find: vi.fn() },
      channelOrders: {} as never,
      orderExport: {} as never,
      stream: { pollMs: 100, heartbeatMs: 25_000, maxPerIp: 5 },
      staffCookie: 'bp_staff',
      customerCookie: 'bp_customer',
      placeLimit: (_req, _res, next) => next(),
      resolveQr,
      qrLimit: (_req, _res, next) => next(),
      qrBillLimit: limit('qr-bill', limits.bill),
      qrCallLimit: limit('qr-call', limits.call),
      tableBill: createTableBillService({ pool: db.pool, venueId: BAR_PRAZA_VENUE_ID, now: () => clock.now }),
      auth: createAuth({ jwksUrl: `${jwks.url}/jwks`, issuer: jwks.issuer }),
    });

  return {
    pool: db.pool,
    clock,
    limits,
    resolveQr,
    app,
    bill: (token = TOKEN, server = app()) => request(server).get(`/api/v1/qr/${token}/bill`),
    call: (body: object, token = TOKEN, server = app()) => request(server).post(`/api/v1/qr/${token}/calls`).send(body),
    async reset() {
      clock.now = new Date(NOON);
      Object.assign(limits, { bill: 100, call: 100 });
      resolveQr.mockReset().mockImplementation((token) => {
        const tables: Record<string, typeof TABLE> = { [TOKEN]: TABLE, [OTHER_TOKEN]: OTHER_TABLE };
        return Promise.resolve(tables[token] ?? 'not_found');
      });
      await clearOrders(db.pool, [BAR_PRAZA_VENUE_ID, OTHER_VENUE]);
      for (const table of ['outbox', 'venue_rules']) await db.pool.query(`DELETE FROM ${table}`);
    },
    async stop() {
      await jwks.close();
      await db.drop();
      await mysql.stop();
    },
  };
}

export type TableApp = Awaited<ReturnType<typeof startTableApp>>;
