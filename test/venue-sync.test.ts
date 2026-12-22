import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { randomUUID } from 'node:crypto';
import { createBroker, createOutbox, createRelay, withTransaction, type Broker } from '@barpraza/service-kit';
import {
  BAR_PRAZA_VENUE_ID,
  startMysql,
  startRabbit,
  type MysqlHandle,
  type RabbitHandle,
  type TestDatabase,
} from '@barpraza/testing';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { consumeEvents } from '../src/consumers/events.js';
import { createVenueClient } from '../src/infrastructure/venue-client.js';
import { findRules } from '../src/infrastructure/venue-rules.repository.js';
import { venueRules } from './venue-fixtures.js';

let status = 200;
let body: unknown = venueRules();
let authorization: string | undefined;
let server: Server;
let venueUrl: string;
let mysql: MysqlHandle;
let rabbit: RabbitHandle;
let db: TestDatabase;
let broker: Broker;

beforeAll(async () => {
  server = createServer((req, res) => {
    authorization = req.headers.authorization;
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(body));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  venueUrl = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`;
  mysql = await startMysql();
  db = await mysql.createDatabase({ migrationsDir: 'migrations' });
  rabbit = await startRabbit();
  broker = createBroker(rabbit.url, { declareExchanges: true });
});
afterAll(async () => {
  await broker.close();
  await rabbit.stop();
  await db.drop();
  await mysql.stop();
  await new Promise((resolve) => server.close(resolve));
});

const getServiceToken = vi.fn().mockResolvedValue('service-token');
const read = () => createVenueClient({ venueUrl, getServiceToken })();

describe('venue client', () => {
  it('reads the rules with a venue.rules service token', async () => {
    expect(await read()).toEqual(venueRules());
    expect(getServiceToken).toHaveBeenCalledWith('venue.rules');
    expect(authorization).toBe('Bearer service-token');
  });

  it('fails on an error status and on a body that is not the rules', async () => {
    status = 403;
    await expect(read()).rejects.toThrow('403');
    status = 200;
    body = { ...venueRules(), slot_minutes: 0 };
    await expect(read()).rejects.toThrow();
    body = venueRules();
  });
});

describe('venue events', () => {
  it('refreshes the stored rules when bp-venue announces a change', async () => {
    const onError = vi.fn();
    const consumer = await consumeEvents({
      readDish: () => Promise.resolve(null),
      readMenu: () => Promise.resolve([]),
      broker,
      pool: db.pool,
      venueId: BAR_PRAZA_VENUE_ID,
      readRules: read,
      onError,
    });
    body = venueRules({ read_at: new Date().toISOString(), max_orders_per_slot: 9 });
    const outbox = createOutbox({ producer: 'venue', venueId: BAR_PRAZA_VENUE_ID });
    await withTransaction(db.pool, (tx) =>
      outbox.enqueue(tx, 'venue.hours_changed', { venue_id: BAR_PRAZA_VENUE_ID, weekday: 5, applies_to: randomUUID() }),
    );
    const relay = createRelay({ pool: db.pool, broker, onError });
    relay.start();
    await vi.waitFor(async () => expect((await findRules(db.pool, BAR_PRAZA_VENUE_ID))?.max_orders_per_slot).toBe(9), {
      timeout: 10_000,
    });
    expect(onError).not.toHaveBeenCalled();
    await relay.stop();
    await consumer.stop();
  });
});
