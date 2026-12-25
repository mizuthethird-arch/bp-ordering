import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { createAuth, createLogger, type Broker, type DbPool } from '@barpraza/service-kit';
import type { Request } from 'express';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildApp } from '../src/app.js';
import { actorNames } from '../src/http/cookies.js';

const servers: Server[] = [];
afterEach(() => {
  for (const server of servers.splice(0)) server.close();
});

const tracking = {
  customerStatus: vi.fn(),
  currentStatus: vi.fn().mockResolvedValue({ id: 3, status: 'preparing', at: '2026-11-20T12:00:00.000Z' }),
  changesAfter: vi.fn().mockRejectedValue(new Error('database gone')),
  timeline: vi.fn(),
  myOrders: vi.fn(),
  repeat: vi.fn(),
};

function listen(): string {
  const app = buildApp({
    serviceName: 'bp-ordering',
    display: { ready: vi.fn() },
    pool: {} as DbPool,
    logger: createLogger('silent'),
    broker: {} as Broker,
    orders: { list: vi.fn() },
    slots: { free: vi.fn() },
    checkout: { quote: vi.fn(), place: vi.fn() },
    moves: { byToken: vi.fn(), forStaff: vi.fn(), forCustomer: vi.fn(), move: vi.fn(), cancel: vi.fn() },
    tracking,
    history: { page: vi.fn() },
    customerData: { ordersOf: vi.fn(), erase: vi.fn() },
    totals: { find: vi.fn() },
    stream: { pollMs: 20, heartbeatMs: 25_000, maxPerIp: 5 },
    placeLimit: (_req, _res, next) => next(),
    resolveQr: vi.fn(),
    qrLimit: (_req, _res, next) => next(),
    qrBillLimit: (_req, _res, next) => next(),
    qrCallLimit: (_req, _res, next) => next(),
    tableBill: { read: vi.fn() },
    auth: createAuth({ jwksUrl: 'http://127.0.0.1:1/jwks', issuer: 'x' }),
    staffCookie: 'bp_staff',
    customerCookie: 'bp_customer',
  });
  const server = app.listen(0);
  servers.push(server);
  return `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`;
}

describe('the tracking stream', () => {
  it('ends the stream when reading the changes fails', async () => {
    const res = await fetch(`${listen()}/api/v1/orders/o-1/events`, {
      headers: { Cookie: `bp_track=${'c'.repeat(32)}` },
    });
    expect(res.status).toBe(200);
    expect(await res.text()).toContain('"preparing"');
  });
});

describe('actorNames', () => {
  const withCookie = (cookie: string | undefined) => ({ headers: { cookie } }) as unknown as Request;
  const token = (claims: object) => `h.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.s`;

  it('reads the staff and device names, cut to 80 characters', () => {
    const names = actorNames(
      withCookie(`a=1; bp_staff=${token({ name: 'x'.repeat(90), device_name: 'Barra' })}`),
      'bp_staff',
    );
    expect(names).toEqual({ staffName: 'x'.repeat(80), deviceName: 'Barra' });
  });

  it.each([undefined, 'bp_staff=not-a-token', `bp_staff=${token({ name: 7 })}`])(
    'gives null names for %s',
    (cookie) => {
      expect(actorNames(withCookie(cookie), 'bp_staff')).toEqual({ staffName: null, deviceName: null });
    },
  );
});
