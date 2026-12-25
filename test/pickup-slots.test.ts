import { createAuth, createLogger, type Broker } from '@barpraza/service-kit';
import {
  BAR_PRAZA_VENUE_ID,
  expectMatchesOpenApi,
  startMysql,
  type MysqlHandle,
  type TestDatabase,
} from '@barpraza/testing';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildApp } from '../src/app.js';
import { createSlotsService } from '../src/application/slots.service.js';
import { businessDate, madridInstant } from '../src/domain/business-clock.js';
import { saveRules } from '../src/infrastructure/venue-rules.repository.js';
import { venueRules } from './venue-fixtures.js';

const NOW = madridInstant('2026-11-20', '13:02');

let mysql: MysqlHandle;
let db: TestDatabase;
const readRules = vi.fn();

beforeAll(async () => {
  mysql = await startMysql();
  db = await mysql.createDatabase({ migrationsDir: 'migrations' });
});
beforeEach(async () => {
  for (const table of ['venue_rules', 'pickup_slots']) await db.pool.query(`DELETE FROM ${table}`);
  readRules.mockReset().mockResolvedValue(venueRules());
});
afterAll(async () => {
  await db.drop();
  await mysql.stop();
});

const service = () => createSlotsService({ pool: db.pool, venueId: BAR_PRAZA_VENUE_ID, readRules, now: () => NOW });

async function reserve(hhmm: string, reserved: number) {
  await db.pool.query('INSERT INTO pickup_slots (venue_id, starts_at, capacity, reserved) VALUES (?, ?, 4, ?)', [
    BAR_PRAZA_VENUE_ID,
    madridInstant('2026-11-20', hhmm),
    reserved,
  ]);
}

describe('free pickup slots', () => {
  it('leaves out a full slot and counts what is left in the others', async () => {
    await reserve('13:30', 4);
    await reserve('13:45', 3);
    const result = await service().free();
    const first = { starts_at: madridInstant('2026-11-20', '13:45').toISOString(), remaining: 1 };
    expect(result.date).toBe('2026-11-20');
    expect(result.asap).toEqual(first);
    expect(result.slots[0]).toEqual(first);
    expect(result.slots[1]?.remaining).toBe(4);
  });

  it('offers no asap slot for another day or when nothing is free', async () => {
    expect((await service().free('2026-11-21')).asap).toBeNull();
    expect(await service().free('2026-11-19')).toEqual({ date: '2026-11-19', asap: null, slots: [] });
    readRules.mockResolvedValue(venueRules({ accepting_orders: false }));
    await db.pool.query('DELETE FROM venue_rules');
    expect((await service().free()).asap).toBeNull();
  });

  it('asks bp-venue only while it has no copy of the rules', async () => {
    await service().free();
    await service().free();
    expect(readRules).toHaveBeenCalledTimes(1);
  });

  it('keeps the newer copy when an older read arrives late', async () => {
    await saveRules(db.pool, BAR_PRAZA_VENUE_ID, venueRules({ read_at: '2026-11-20T10:00:00.000Z' }));
    await saveRules(db.pool, BAR_PRAZA_VENUE_ID, venueRules({ accepting_orders: false }));
    expect((await service().free()).slots.length).toBeGreaterThan(0);
    expect(readRules).not.toHaveBeenCalled();
  });
});

describe('GET /api/v1/pickup-slots', () => {
  const app = () =>
    buildApp({
      serviceName: 'bp-ordering',
      display: { ready: vi.fn() },
      pool: db.pool,
      logger: createLogger('silent'),
      broker: {} as Broker,
      orders: { list: vi.fn() },
      slots: service(),
      checkout: { quote: vi.fn(), place: vi.fn() },
      moves: { byToken: vi.fn(), forStaff: vi.fn(), forCustomer: vi.fn(), move: vi.fn(), cancel: vi.fn() },
      tracking: {
        currentStatus: vi.fn(),
        changesAfter: vi.fn(),
        timeline: vi.fn(),
        myOrders: vi.fn(),
        repeat: vi.fn(),
      },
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
      auth: createAuth({ jwksUrl: 'http://127.0.0.1:1/jwks', issuer: 'x' }),
    });

  it('answers anyone with the contract body, never cached', async () => {
    const res = await request(app()).get('/api/v1/pickup-slots');
    expect(res.status).toBe(200);
    expect(res.headers['cache-control']).toBe('no-store');
    expectMatchesOpenApi(res, 'ordering', 'getPickupSlots');
  });

  it.each(['date=tomorrow', 'date=2026-02-30', 'date=2999-01-01', 'date=2026-11-20&date=2026-11-21'])(
    'answers 400 to %s without reading anything',
    async (query) => {
      const res = await request(app()).get(`/api/v1/pickup-slots?${query}`);
      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('validation_error');
      expect(readRules).not.toHaveBeenCalled();
    },
  );

  it('answers 500 without details when bp-venue cannot be asked', async () => {
    readRules.mockRejectedValue(new Error('venue at 10.0.0.2 refused'));
    const res = await request(app()).get('/api/v1/pickup-slots');
    expect(res.status).toBe(500);
    expect(JSON.stringify(res.body)).not.toContain('10.0.0.2');
  });
});

describe('the default clock', () => {
  it('reads today from the system time', async () => {
    const result = await createSlotsService({ pool: db.pool, venueId: BAR_PRAZA_VENUE_ID, readRules }).free();
    expect(result.date).toBe(businessDate(new Date()));
  });
});
