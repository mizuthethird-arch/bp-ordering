import { withTransaction } from '@barpraza/service-kit';
import { BAR_PRAZA_VENUE_ID, startMysql, type MysqlHandle, type TestDatabase } from '@barpraza/testing';
import type { RowDataPacket } from 'mysql2';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createOrderPayments, type PaymentEvent } from '../src/application/order-payments.service.js';
import { clearOrders, insertLine, insertOrder } from './order-fixtures.js';

const OTHER_VENUE = '22222222-2222-2222-2222-222222222222';
const PAID_AT = new Date('2026-11-20T12:30:00.000Z');

let mysql: MysqlHandle;
let db: TestDatabase;

beforeAll(async () => {
  mysql = await startMysql();
  db = await mysql.createDatabase({ migrationsDir: 'migrations' });
});
afterAll(async () => {
  await db.drop();
  await mysql.stop();
});
beforeEach(async () => {
  await clearOrders(db.pool, [BAR_PRAZA_VENUE_ID, OTHER_VENUE]);
  await db.pool.query('DELETE FROM outbox');
});

const payments = () => createOrderPayments({ now: () => PAID_AT });

let counter = 0;
const envelope = (type: PaymentEvent['type'], data: unknown, venueId = BAR_PRAZA_VENUE_ID): PaymentEvent =>
  ({
    id: `00000000-0000-4000-8000-${String(++counter).padStart(12, '0')}`,
    type,
    occurred_at: '2026-11-20T12:30:00.000Z',
    producer: 'payments',
    venue_id: venueId,
    data,
  }) as PaymentEvent;

const succeeded = (orderId: string, paymentId: string, cents: number, venueId?: string) =>
  envelope(
    'payment.succeeded',
    { payment_id: paymentId, order_id: orderId, method: 'cash', amount_cents: cents },
    venueId,
  );
const fromOther = (event: PaymentEvent): PaymentEvent => ({ ...event, producer: 'ordering' });
const refunded = (orderId: string, paymentId: string, refundId: string, cents: number) =>
  envelope('payment.refunded', {
    refund_id: refundId,
    payment_id: paymentId,
    order_id: orderId,
    method: 'cash',
    amount_cents: cents,
  });
const comped = (orderId: string, compId: string, cents: number) =>
  envelope('payment.comped', {
    comp_id: compId,
    order_id: orderId,
    kind: 'amount',
    amount_cents: cents,
    reason: 'invitación',
    settled: false,
  });

const apply = (event: PaymentEvent) => withTransaction(db.pool, (tx) => payments().apply(tx, event));

async function order(orderId: string): Promise<RowDataPacket> {
  const [rows] = await db.pool.query<RowDataPacket[]>('SELECT * FROM orders WHERE id = ?', [orderId]);
  return rows[0] as RowDataPacket;
}

const newOrder = (totalCents = 1000, status = 'new') =>
  insertOrder(db.pool, {
    venueId: BAR_PRAZA_VENUE_ID,
    number: String(++counter),
    date: '2026-11-20',
    placedAt: '2026-11-20T12:00:00.000Z',
    totalCents,
    status,
  });

const timeline = async (orderId: string) => {
  const [rows] = await db.pool.query<RowDataPacket[]>(
    'SELECT type, from_status, to_status, actor_kind FROM order_events WHERE order_id = ?',
    [orderId],
  );
  return rows;
};
const outbox = async () => {
  const [rows] = await db.pool.query<RowDataPacket[]>('SELECT type, payload FROM outbox');
  return rows.map((row) => ({ type: row['type'], data: (row['payload'] as { data: unknown }).data }));
};

describe('paying an order', () => {
  it('marks a pickup order paid when the payment covers the total, and leaves its status alone', async () => {
    const id = await newOrder(1000);
    await apply(succeeded(id, 'pay-1', 1000));
    expect(await order(id)).toMatchObject({
      status: 'new',
      payment_status: 'paid',
      paid_cents: 1000,
      refunded_cents: 0,
      comped_cents: 0,
      paid_at: PAID_AT,
    });
    expect(await outbox()).toEqual([]);
  });

  it('shows a partial payment as partial until the rest arrives', async () => {
    const id = await newOrder(1000);
    await apply(succeeded(id, 'pay-1', 400));
    expect(await order(id)).toMatchObject({ payment_status: 'partial', paid_cents: 400, paid_at: null });
    await apply(succeeded(id, 'pay-2', 600));
    expect(await order(id)).toMatchObject({ payment_status: 'paid', paid_cents: 1000, paid_at: PAID_AT });
  });

  it('keeps the first paid time when a later event arrives', async () => {
    const id = await newOrder(1000);
    await apply(succeeded(id, 'pay-1', 1000));
    await withTransaction(db.pool, (tx) =>
      createOrderPayments({ now: () => new Date('2026-11-20T13:00:00.000Z') }).apply(tx, comped(id, 'comp-1', 100)),
    );
    expect((await order(id))['paid_at']).toEqual(PAID_AT);
  });

  it('counts a payment delivered twice once, also under a new event id', async () => {
    const id = await newOrder(1000);
    const first = succeeded(id, 'pay-1', 400);
    await apply(first);
    await apply(first);
    await apply(succeeded(id, 'pay-1', 400));
    expect(await order(id)).toMatchObject({ payment_status: 'partial', paid_cents: 400 });
  });

  it('adds up payments that are stored at the same moment', async () => {
    const id = await newOrder(1000);
    await Promise.all([apply(succeeded(id, 'pay-1', 300)), apply(succeeded(id, 'pay-2', 700))]);
    expect(await order(id)).toMatchObject({ payment_status: 'paid', paid_cents: 1000 });
  });
});

describe('closing tickets', () => {
  it('closes an open ticket once it is paid, with a system entry in its timeline and one event', async () => {
    const id = await newOrder(1000, 'open');
    await apply(succeeded(id, 'pay-1', 1000));
    expect(await order(id)).toMatchObject({ status: 'paid', payment_status: 'paid' });
    expect(await timeline(id)).toEqual([
      expect.objectContaining({ type: 'status_changed', from_status: 'open', to_status: 'paid', actor_kind: 'system' }),
    ]);
    expect(await outbox()).toEqual([
      { type: 'order.status_changed', data: { order_id: id, from: 'open', to: 'paid', actor_kind: 'system' } },
    ]);
  });

  it('keeps a ticket open while it is only partly paid', async () => {
    const id = await newOrder(1000, 'open');
    await apply(succeeded(id, 'pay-1', 999));
    expect(await order(id)).toMatchObject({ status: 'open', payment_status: 'partial' });
    expect(await outbox()).toEqual([]);
  });

  it('closes a ticket whose lines are still in the kitchen, because the money is already taken', async () => {
    const id = await newOrder(1000, 'open');
    const lineId = await insertLine(db.pool, id, { name: 'Pulpo', qty: 1 });
    await db.pool.query('UPDATE order_items SET sent_at = NOW(3) WHERE id = ?', [lineId]);
    await apply(succeeded(id, 'pay-1', 1000));
    expect((await order(id))['status']).toBe('paid');
  });

  it('closes a ticket once, even when a payment arrives after it is closed', async () => {
    const id = await newOrder(1000, 'open');
    await apply(succeeded(id, 'pay-1', 1000));
    await apply(succeeded(id, 'pay-2', 50));
    expect(await timeline(id)).toHaveLength(1);
    expect(await outbox()).toHaveLength(1);
  });

  it('closes an open ticket that is paid by a comp and a payment', async () => {
    const id = await newOrder(1000, 'open');
    await apply(comped(id, 'comp-1', 400));
    expect((await order(id))['status']).toBe('open');
    await apply(succeeded(id, 'pay-1', 600));
    expect(await order(id)).toMatchObject({ status: 'paid', comped_cents: 400, paid_cents: 600 });
  });

  it('does not touch a cancelled order status but still records the money', async () => {
    const id = await newOrder(1000, 'cancelled');
    await apply(succeeded(id, 'pay-1', 1000));
    expect(await order(id)).toMatchObject({ status: 'cancelled', payment_status: 'paid' });
  });
});

describe('comps', () => {
  it('pays an order that is comped in full', async () => {
    const id = await newOrder(1000);
    await apply(comped(id, 'comp-1', 1000));
    expect(await order(id)).toMatchObject({ payment_status: 'paid', comped_cents: 1000, paid_cents: 0 });
  });

  it('shows a part comp as partial and counts a comp delivered twice once', async () => {
    const id = await newOrder(1000);
    await apply(comped(id, 'comp-1', 300));
    await apply(comped(id, 'comp-1', 300));
    expect(await order(id)).toMatchObject({ payment_status: 'partial', comped_cents: 300 });
  });
});

describe('refunds', () => {
  it('shows a part refund of a paid order as partial and keeps a closed ticket closed', async () => {
    const id = await newOrder(1000, 'open');
    await apply(succeeded(id, 'pay-1', 1000));
    await apply(refunded(id, 'pay-1', 'ref-1', 300));
    expect(await order(id)).toMatchObject({ status: 'paid', payment_status: 'partial', refunded_cents: 300 });
  });

  it('shows a full refund as refunded', async () => {
    const id = await newOrder(1000);
    await apply(succeeded(id, 'pay-1', 1000));
    await apply(refunded(id, 'pay-1', 'ref-1', 600));
    await apply(refunded(id, 'pay-1', 'ref-2', 400));
    expect(await order(id)).toMatchObject({ payment_status: 'refunded', refunded_cents: 1000 });
  });

  it('pays the order again when the customer pays after a refund', async () => {
    const id = await newOrder(1000);
    await apply(succeeded(id, 'pay-1', 1000));
    await apply(refunded(id, 'pay-1', 'ref-1', 1000));
    await apply(succeeded(id, 'pay-2', 1000));
    expect(await order(id)).toMatchObject({ payment_status: 'paid', paid_cents: 2000, refunded_cents: 1000 });
  });

  it('counts a refund delivered twice once', async () => {
    const id = await newOrder(1000);
    await apply(succeeded(id, 'pay-1', 1000));
    await apply(refunded(id, 'pay-1', 'ref-1', 300));
    await apply(refunded(id, 'pay-1', 'ref-1', 300));
    expect((await order(id))['refunded_cents']).toBe(300);
  });

  it('gives the same result when the refund arrives before its payment', async () => {
    const early = await newOrder(1000);
    await apply(refunded(early, 'pay-1', 'ref-1', 400));
    expect(await order(early)).toMatchObject({ payment_status: 'unpaid', refunded_cents: 400 });
    await apply(succeeded(early, 'pay-1', 1000));
    const inOrder = await newOrder(1000);
    await apply(succeeded(inOrder, 'pay-2', 1000));
    await apply(refunded(inOrder, 'pay-2', 'ref-2', 400));
    const pick = async (id: string) => {
      const { payment_status, paid_cents, refunded_cents } = await order(id);
      return { payment_status, paid_cents, refunded_cents };
    };
    expect(await pick(early)).toEqual(await pick(inOrder));
  });
});

describe('events that are refused or change nothing', () => {
  it('fails for an event that payments did not publish, so a forged one is parked and changes nothing', async () => {
    const id = await newOrder();
    await expect(apply(fromOther(succeeded(id, 'forged-1', 1000)))).rejects.toThrow('payment.succeeded from ordering');
    expect((await order(id))['paid_cents']).toBe(0);
  });

  it('fails for an unknown order, so the consumer can park the event', async () => {
    const unknown = '00000000-0000-4000-8000-0000000000aa';
    await expect(apply(succeeded(unknown, 'pay-1', 1000))).rejects.toThrow(
      `payment.succeeded for unknown order ${unknown}`,
    );
    const [rows] = await db.pool.query<RowDataPacket[]>('SELECT COUNT(*) AS n FROM order_payment_facts');
    expect(rows[0]?.['n']).toBe(0);
  });

  it('fails for an event of another venue for an order that exists, and changes nothing', async () => {
    const id = await newOrder(1000);
    await expect(apply(succeeded(id, 'pay-1', 1000, OTHER_VENUE))).rejects.toThrow('unknown order');
    expect(await order(id)).toMatchObject({ payment_status: 'unpaid', paid_cents: 0 });
  });

  it.each([0, -500, 12.5])('ignores an amount of %d', async (cents) => {
    const id = await newOrder(1000);
    await apply(succeeded(id, 'pay-1', cents));
    expect(await order(id)).toMatchObject({ payment_status: 'unpaid', paid_cents: 0 });
  });

  it('keeps the money of an order that is rolled back with its transaction', async () => {
    const id = await newOrder(1000);
    await expect(
      withTransaction(db.pool, async (tx) => {
        await payments().apply(tx, succeeded(id, 'pay-1', 1000));
        throw new Error('boom');
      }),
    ).rejects.toThrow('boom');
    expect(await order(id)).toMatchObject({ payment_status: 'unpaid', paid_cents: 0 });
  });
});
