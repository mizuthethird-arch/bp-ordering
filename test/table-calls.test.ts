import { BAR_PRAZA_VENUE_ID, expectEventMatches, expectMatchesOpenApi } from '@barpraza/testing';
import type { RowDataPacket } from 'mysql2';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { saveRules } from '../src/infrastructure/venue-rules.repository.js';
import {
  BOOKING_REFUSALS,
  MALFORMED_TOKENS,
  OTHER_TOKEN,
  TABLE,
  TOKEN,
  startTableApp,
  type TableApp,
} from './table-app.js';
import { venueRules } from './venue-fixtures.js';

let table: TableApp;

beforeAll(async () => {
  table = await startTableApp();
});
afterAll(() => table.stop());
beforeEach(() => table.reset());

async function outbox(): Promise<RowDataPacket[]> {
  const [rows] = await table.pool.query<RowDataPacket[]>('SELECT type, payload FROM outbox ORDER BY occurred_at');
  return rows;
}

describe('POST /api/v1/qr/:token/calls', () => {
  it.each(['waiter', 'bill'])('tells the bar about a call of the kind %s', async (kind) => {
    const res = await table.call({ kind });
    expect(res.status).toBe(204);
    expect(res.text).toBe('');
    expectMatchesOpenApi(res, 'ordering', 'postQrByTokenCalls');
    const events = await outbox();
    expect(events).toEqual([{ type: 'table.called', payload: expect.any(Object) }]);
    expect(events[0]?.['payload']).toMatchObject({
      type: 'table.called',
      producer: 'ordering',
      venue_id: BAR_PRAZA_VENUE_ID,
    });
    expect(events[0]?.['payload'].data).toEqual({ ...TABLE, kind });
    expectEventMatches(events[0]?.['payload'], 'table.called');
  });

  it('works while the bar takes no orders', async () => {
    await saveRules(table.pool, BAR_PRAZA_VENUE_ID, venueRules({ paused: true, accepting_orders: false }));
    expect((await table.call({ kind: 'waiter' })).status).toBe(204);
    expect(await outbox()).toHaveLength(1);
  });
});

describe('a call that is refused tells the bar nothing', () => {
  it.each(BOOKING_REFUSALS)('when booking says %s', async (result, status, code, retryAfter) => {
    table.resolveQr.mockResolvedValue(result);
    const res = await table.call({ kind: 'waiter' });
    expect(res.status).toBe(status);
    expect(res.body.error.code).toBe(code);
    expect(res.headers['retry-after']).toBe(retryAfter);
    expectMatchesOpenApi(res, 'ordering', 'postQrByTokenCalls');
    expect(await outbox()).toEqual([]);
  });

  it.each(MALFORMED_TOKENS)('for the malformed token %s, without asking booking', async (token) => {
    const res = await table.call({ kind: 'waiter' }, token);
    expect(res.status).toBe(404);
    expect(res.body.error.code).toBe('not_found');
    expect(table.resolveQr).not.toHaveBeenCalled();
    expect(await outbox()).toEqual([]);
  });

  it.each([
    ['no kind', {}],
    ['an unknown kind', { kind: 'manager' }],
    ['a kind that is not text', { kind: ['waiter'] }],
    ['a table', { kind: 'waiter', table_id: TABLE.table_id }],
    ['a label', { kind: 'waiter', table_label: '9' }],
    ['a list', [{ kind: 'waiter' }]],
  ])('for a body with %s', async (_name, body) => {
    const res = await table.call(body);
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('validation_error');
    expectMatchesOpenApi(res, 'ordering', 'postQrByTokenCalls');
    expect(await outbox()).toEqual([]);
  });

  it('over the limit of its QR, without stopping another table or the bill', async () => {
    table.limits.call = 1;
    const server = table.app();
    expect((await table.call({ kind: 'waiter' }, TOKEN, server)).status).toBe(204);
    const stopped = await table.call({ kind: 'bill' }, TOKEN, server);
    expect(stopped.status).toBe(429);
    expect(stopped.body.error.code).toBe('rate_limited');
    expectMatchesOpenApi(stopped, 'ordering', 'postQrByTokenCalls');
    expect(await outbox()).toHaveLength(1);
    expect((await table.call({ kind: 'waiter' }, OTHER_TOKEN, server)).status).toBe(204);
    expect((await table.bill(TOKEN, server)).status).toBe(200);
  });
});
