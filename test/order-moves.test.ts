import { BAR_PRAZA_VENUE_ID, startMysql, type MysqlHandle, type TestDatabase } from '@barpraza/testing';
import type { RowDataPacket } from 'mysql2';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createCheckoutService, type PlacedOrder } from '../src/application/checkout.service.js';
import { createOrderMovesService } from '../src/application/order-moves.service.js';
import { createSlotsService } from '../src/application/slots.service.js';
import { OrderError } from '../src/domain/order-state.js';
import { saveMenu } from '../src/infrastructure/catalog-variants.repository.js';
import { saveRules } from '../src/infrastructure/venue-rules.repository.js';
import { withTransaction } from '@barpraza/service-kit';
import { PULPO_MEDIA, dish } from './catalog-fixtures.js';
import { insertLine } from './order-fixtures.js';
import { venueRules } from './venue-fixtures.js';

const OTHER_VENUE = '22222222-2222-2222-2222-222222222222';
const STAFF = { userId: 'staff-1', venueId: BAR_PRAZA_VENUE_ID, role: 'owner', permissions: [] };
const now = () => new Date('2026-11-20T12:02:00.000Z');

const startSaga = vi.fn().mockResolvedValue(undefined);
let mysql: MysqlHandle;
let db: TestDatabase;
let placed: PlacedOrder;

beforeAll(async () => {
  mysql = await startMysql();
  db = await mysql.createDatabase({ migrationsDir: 'migrations' });
});
afterAll(async () => {
  await db.drop();
  await mysql.stop();
});
async function place(): Promise<PlacedOrder> {
  const slots = createSlotsService({ pool: db.pool, venueId: BAR_PRAZA_VENUE_ID, readRules: vi.fn(), now });
  const checkout = createCheckoutService({
    pool: db.pool,
    venueId: BAR_PRAZA_VENUE_ID,
    saga: { start: startSaga },
    slots,
    readMenu: vi.fn(),
    now,
  });
  return withTransaction(db.pool, (tx) =>
    checkout.place(tx, { items: [{ variant_id: PULPO_MEDIA, qty: 2 }], pickup: 'asap', customer_name: 'Ana' }),
  );
}

beforeEach(async () => {
  for (const table of [
    'order_events',
    'order_items',
    'orders',
    'order_counters',
    'pickup_slots',
    'outbox',
    'venue_rules',
  ]) {
    await db.pool.query(`DELETE FROM ${table}`);
  }
  await saveRules(db.pool, BAR_PRAZA_VENUE_ID, venueRules());
  await saveMenu(db.pool, [dish()]);
  placed = await place();
  await db.pool.query('DELETE FROM outbox');
});

const moves = () => createOrderMovesService({ pool: db.pool, now });

async function refusal(promise: Promise<unknown>): Promise<OrderError> {
  const error = await promise.catch((caught: unknown) => caught);
  expect(error).toBeInstanceOf(OrderError);
  return error as OrderError;
}

const events = async () => {
  const [rows] = await db.pool.query<RowDataPacket[]>('SELECT type, payload FROM outbox ORDER BY occurred_at, type');
  return rows.map((row) => ({ type: row['type'], data: (row['payload'] as { data: unknown }).data }));
};

describe('reading an order', () => {
  it('shows the order to the holder of its tracking token', async () => {
    const order = await moves().byToken(placed.id, placed.tracking_token);
    expect(order).toEqual({
      id: placed.id,
      number: '1',
      status: 'new',
      channel: 'app',
      customer_name: 'Ana',
      pickup_at: placed.pickup_at,
      placed_at: placed.placed_at,
      total_cents: 2200,
      items: [
        {
          variant_id: PULPO_MEDIA,
          name: 'Pulpo á feira · Media',
          qty: 2,
          unit_price_cents: 1100,
          line_cents: 2200,
          note: null,
          modifiers: [],
        },
      ],
    });
  });

  it('answers not found for a wrong token or an unknown id', async () => {
    expect((await refusal(moves().byToken(placed.id, 'f'.repeat(32)))).status).toBe(404);
    expect((await refusal(moves().byToken('unknown', placed.tracking_token))).code).toBe('not_found');
  });

  it('shows the order to staff of its venue only', async () => {
    expect((await moves().forStaff(placed.id, BAR_PRAZA_VENUE_ID)).number).toBe('1');
    expect((await refusal(moves().forStaff(placed.id, OTHER_VENUE))).status).toBe(404);
  });
});

describe('moving an order', () => {
  it('walks new → preparing → ready → collected with one event per move and the times stamped', async () => {
    expect((await moves().move(placed.id, 'preparing', STAFF)).status).toBe('preparing');
    await moves().move(placed.id, 'ready', STAFF);
    const collected = await moves().move(placed.id, 'collected', STAFF);
    expect(collected.status).toBe('collected');
    expect(await events()).toEqual([
      {
        type: 'order.status_changed',
        data: { order_id: placed.id, from: 'new', to: 'preparing', actor_kind: 'staff' },
      },
      {
        type: 'order.status_changed',
        data: { order_id: placed.id, from: 'preparing', to: 'ready', actor_kind: 'staff' },
      },
      {
        type: 'order.collected',
        data: {
          order_id: placed.id,
          customer_id: null,
          total_cents: 2200,
          vat_lines: [{ vat_rate_bp: 1000, total_cents: 2200 }],
        },
      },
      {
        type: 'order.status_changed',
        data: { order_id: placed.id, from: 'ready', to: 'collected', actor_kind: 'staff' },
      },
    ]);
    const [[order]] = await db.pool.query<RowDataPacket[]>('SELECT ready_at, collected_at FROM orders WHERE id = ?', [
      placed.id,
    ]);
    expect(order?.['ready_at']).toEqual(now());
    expect(order?.['collected_at']).toEqual(now());
    const [history] = await db.pool.query<RowDataPacket[]>(
      "SELECT from_status, to_status, staff_id FROM order_events WHERE type = 'status_changed' ORDER BY id",
    );
    expect(history).toEqual([
      { from_status: 'new', to_status: 'preparing', staff_id: 'staff-1' },
      { from_status: 'preparing', to_status: 'ready', staff_id: 'staff-1' },
      { from_status: 'ready', to_status: 'collected', staff_id: 'staff-1' },
    ]);
  });

  it('sends the total by VAT rate, with the rates of the moment of the order and the discount shared out', async () => {
    const rate = (vat_rate_bp: number) =>
      dish({ variants: [{ id: PULPO_MEDIA, name: 'Media', price_cents: 1100, vat_rate_bp }] });
    await saveMenu(db.pool, [rate(2100)]);
    const order = await place();
    await saveMenu(db.pool, [rate(1000)]);
    await insertLine(db.pool, order.id, { name: 'Pan', qty: 1, priceCents: 1100 });
    await insertLine(db.pool, order.id, { name: 'Anulado', qty: 1, priceCents: 900, voided: true });
    await db.pool.query('UPDATE orders SET total_cents = 3000 WHERE id = ?', [order.id]);
    for (const to of ['preparing', 'ready', 'collected'] as const) await moves().move(order.id, to, STAFF);
    const collected = (await events()).find((event) => event.type === 'order.collected');
    expect(collected?.data).toMatchObject({
      total_cents: 3000,
      vat_lines: [
        { vat_rate_bp: 1000, total_cents: 1000 },
        { vat_rate_bp: 2100, total_cents: 2000 },
      ],
    });
  });

  it('refuses a move the state machine does not allow with 409 invalid_transition', async () => {
    const error = await refusal(moves().move(placed.id, 'ready', STAFF));
    expect(error.body()).toEqual({
      error: {
        code: 'invalid_transition',
        message: 'Cannot move the order from new to ready',
        from: 'new',
        to: 'ready',
      },
    });
    expect(await events()).toEqual([]);
  });

  it('answers not found for an order of another venue', async () => {
    expect((await refusal(moves().move(placed.id, 'preparing', { ...STAFF, venueId: OTHER_VENUE }))).status).toBe(404);
  });
});

describe('cancelling an order', () => {
  it('gives back the stock the order holds, and only when it is cancelled', async () => {
    const release = vi.fn().mockResolvedValue(undefined);
    const stock = { reserve: vi.fn(), release };
    await createOrderMovesService({ pool: db.pool, now, stock }).move(placed.id, 'preparing', STAFF);
    expect(release).not.toHaveBeenCalled();
    await createOrderMovesService({ pool: db.pool, now, stock }).cancel(placed.id, 'Sin stock', STAFF);
    expect(release).toHaveBeenCalledOnce();
    expect(release.mock.calls[0]?.[1]).toBe(placed.id);
  });

  it('cancels with a reason, frees the pickup place and publishes both events', async () => {
    const cancelled = await moves().cancel(placed.id, 'Cliente no viene', STAFF);
    expect(cancelled.status).toBe('cancelled');
    const [[order]] = await db.pool.query<RowDataPacket[]>(
      'SELECT cancel_reason, cancelled_by, cancelled_at FROM orders WHERE id = ?',
      [placed.id],
    );
    expect(order).toEqual({ cancel_reason: 'Cliente no viene', cancelled_by: 'staff-1', cancelled_at: now() });
    const [[slot]] = await db.pool.query<RowDataPacket[]>('SELECT reserved FROM pickup_slots');
    expect(slot?.['reserved']).toBe(0);
    expect(await events()).toEqual([
      { type: 'order.cancelled', data: { order_id: placed.id, reason: 'Cliente no viene', cancelled_by: 'staff-1' } },
      {
        type: 'order.status_changed',
        data: { order_id: placed.id, from: 'new', to: 'cancelled', actor_kind: 'staff' },
      },
    ]);
  });

  it('refuses to cancel a collected or already cancelled order', async () => {
    await moves().cancel(placed.id, 'once', STAFF);
    expect((await refusal(moves().cancel(placed.id, 'twice', STAFF))).code).toBe('invalid_transition');
    const [[slot]] = await db.pool.query<RowDataPacket[]>('SELECT reserved FROM pickup_slots');
    expect(slot?.['reserved']).toBe(0);
  });

  it.each(['table', 'glovo', 'uber_eats', 'just_eat'])(
    'frees no pickup place when it cancels a %s order of the same instant',
    async (channel) => {
      await db.pool.query('UPDATE orders SET channel = ? WHERE id = ?', [channel, placed.id]);
      expect((await moves().cancel(placed.id, 'reason', STAFF)).status).toBe('cancelled');
      const [[slot]] = await db.pool.query<RowDataPacket[]>('SELECT reserved FROM pickup_slots');
      expect(slot?.['reserved']).toBe(1);
    },
  );

  it('never takes the slot below zero for an order without a pickup place', async () => {
    await db.pool.query('UPDATE pickup_slots SET reserved = 0');
    await moves().cancel(placed.id, 'reason', STAFF);
    const [[slot]] = await db.pool.query<RowDataPacket[]>('SELECT reserved FROM pickup_slots');
    expect(slot?.['reserved']).toBe(0);
  });

  it('cancels a ticket without a pickup time only when the state machine allows it', async () => {
    await db.pool.query("UPDATE orders SET status = 'open', pickup_at = NULL WHERE id = ?", [placed.id]);
    expect((await refusal(moves().cancel(placed.id, 'r', STAFF))).code).toBe('invalid_transition');
    expect((await moves().move(placed.id, 'paid', STAFF)).status).toBe('paid');
  });

  it('cancels an order with no pickup time without touching any slot, on the real clock', async () => {
    await db.pool.query('UPDATE orders SET pickup_at = NULL WHERE id = ?', [placed.id]);
    const cancelled = await createOrderMovesService({ pool: db.pool }).cancel(placed.id, 'r', STAFF);
    expect(cancelled.pickup_at).toBeNull();
    const [[slot]] = await db.pool.query<RowDataPacket[]>('SELECT reserved FROM pickup_slots');
    expect(slot?.['reserved']).toBe(1);
  });
});
