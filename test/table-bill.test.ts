import { BAR_PRAZA_VENUE_ID, expectMatchesOpenApi } from '@barpraza/testing';
import type { RowDataPacket } from 'mysql2';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createTableBillService } from '../src/application/table-bill.service.js';
import { insertLine, insertOrder, type OrderSeed } from './order-fixtures.js';
import {
  BOOKING_REFUSALS,
  MALFORMED_TOKENS,
  OTHER_TABLE,
  OTHER_TOKEN,
  OTHER_VENUE,
  TABLE,
  TOKEN,
  startTableApp,
  type TableApp,
} from './table-app.js';

const EMPTY = { table_label: '4', lines: [], total_cents: 0, paid_cents: 0 };
const GALICIA = { name: 'Estrella Galicia', qty: 2, priceCents: 250 };
const PULPO = { name: 'Pulpo á feira', qty: 1, priceCents: 1100 };

let table: TableApp;
let counter = 0;

beforeAll(async () => {
  table = await startTableApp();
});
afterAll(() => table.stop());
beforeEach(() => table.reset());

type Line = Parameters<typeof insertLine>[2];

async function order(lines: Line[], columns: Record<string, unknown> = {}, seed: Partial<OrderSeed> = {}) {
  counter += 1;
  const totalCents = lines
    .filter((line) => line.voided !== true)
    .reduce((sum, line) => sum + line.qty * (line.priceCents ?? 100), 0);
  const id = await insertOrder(table.pool, {
    venueId: BAR_PRAZA_VENUE_ID,
    number: String(counter),
    date: '2026-11-20',
    placedAt: '2026-11-20T12:00:00.000Z',
    channel: 'table',
    totalCents,
    ...seed,
  });
  await table.pool.query('UPDATE orders SET ? WHERE id = ?', [{ table_id: TABLE.table_id, ...columns }, id]);
  for (const line of lines) await insertLine(table.pool, id, line);
  return id;
}

async function expectBill(expected: object): Promise<void> {
  const res = await table.bill();
  expect(res.status).toBe(200);
  expect(res.body).toEqual({ table_label: '4', ...expected });
  expectMatchesOpenApi(res, 'ordering', 'getQrByTokenBill');
}

describe('GET /api/v1/qr/:token/bill', () => {
  it('lists the open order of the table without a session, and is never cached', async () => {
    await order([GALICIA, PULPO]);
    const res = await table.bill();
    expect(res.status).toBe(200);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.body).toEqual({
      table_label: '4',
      lines: [
        { name: 'Estrella Galicia', qty: 2, total_cents: 500 },
        { name: 'Pulpo á feira', qty: 1, total_cents: 1100 },
      ],
      total_cents: 1600,
      paid_cents: 0,
    });
    expectMatchesOpenApi(res, 'ordering', 'getQrByTokenBill');
    expect(table.resolveQr).toHaveBeenCalledWith(TOKEN);
  });

  it('is empty when nothing is open', async () => {
    await expectBill(EMPTY);
  });

  it('adds the ticket of the staff to the orders of the QR', async () => {
    await order([GALICIA]);
    await order([PULPO], { taken_by: '99999999-9999-4999-8999-999999999999' }, { status: 'open' });
    await expectBill({
      lines: [
        { name: 'Estrella Galicia', qty: 2, total_cents: 500 },
        { name: 'Pulpo á feira', qty: 1, total_cents: 1100 },
      ],
      total_cents: 1600,
      paid_cents: 0,
    });
  });

  it('joins the lines with the same name and price, at the place of the first one', async () => {
    await order([PULPO], {}, { placedAt: '2026-11-20T12:01:00.000Z' });
    await order([GALICIA, PULPO]);
    await order([GALICIA], {}, { placedAt: '2026-11-20T12:01:30.000Z' });
    await expectBill({
      lines: [
        { name: 'Estrella Galicia', qty: 4, total_cents: 1000 },
        { name: 'Pulpo á feira', qty: 2, total_cents: 2200 },
      ],
      total_cents: 3200,
      paid_cents: 0,
    });
  });

  it('keeps apart the same name at two prices', async () => {
    await order([GALICIA, { ...GALICIA, qty: 1, priceCents: 200 }]);
    await expectBill({
      lines: [
        { name: 'Estrella Galicia', qty: 2, total_cents: 500 },
        { name: 'Estrella Galicia', qty: 1, total_cents: 200 },
      ],
      total_cents: 700,
      paid_cents: 0,
    });
  });

  it('leaves out the voided lines', async () => {
    await order([GALICIA, { ...GALICIA, voided: true }, { ...PULPO, voided: true }]);
    await expectBill({
      lines: [{ name: 'Estrella Galicia', qty: 2, total_cents: 500 }],
      total_cents: 500,
      paid_cents: 0,
    });
  });

  it('takes the total of the order, with its discount', async () => {
    await order([PULPO], { discount_cents: 100, total_cents: 1000 });
    await expectBill({
      lines: [{ name: 'Pulpo á feira', qty: 1, total_cents: 1100 }],
      total_cents: 1000,
      paid_cents: 0,
    });
  });

  it.each(['new', 'preparing', 'ready', 'collected', 'open'])('counts an unpaid order that is %s', async (status) => {
    await order([GALICIA], {}, { status });
    expect((await table.bill()).body).toMatchObject({ total_cents: 500 });
  });

  it.each([
    ['cancelled', {}, { status: 'cancelled' }],
    ['paid', { payment_status: 'paid', paid_cents: 500 }, {}],
    ['refunded in full', { payment_status: 'refunded', paid_cents: 500, refunded_cents: 500 }, {}],
    ['of another table', { table_id: OTHER_TABLE.table_id }, {}],
    ['of no table', { table_id: null }, {}],
    ['of another venue', {}, { venueId: OTHER_VENUE }],
    ['of yesterday', {}, { date: '2026-11-19' }],
  ])('leaves out an order that is %s', async (_name, columns, seed) => {
    await order([GALICIA], columns, seed);
    await expectBill(EMPTY);
  });

  it('gives each QR the bill of its own table', async () => {
    await order([GALICIA]);
    await order([PULPO], { table_id: OTHER_TABLE.table_id });
    expect((await table.bill(OTHER_TOKEN)).body).toEqual({
      table_label: '7',
      lines: [{ name: 'Pulpo á feira', qty: 1, total_cents: 1100 }],
      total_cents: 1100,
      paid_cents: 0,
    });
  });

  it('keeps the bill of the evening after midnight and starts a new one at 02:00', async () => {
    await order([GALICIA]);
    table.clock.now = new Date('2026-11-21T00:59:00.000Z');
    expect((await table.bill()).body).toMatchObject({ total_cents: 500 });
    table.clock.now = new Date('2026-11-21T01:00:00.000Z');
    await expectBill(EMPTY);
  });

  it.each([
    ['a part payment', { paid_cents: 200 }, 200],
    ['a part refund', { paid_cents: 500, refunded_cents: 200 }, 300],
    ['a part comp', { comped_cents: 150 }, 150],
    ['a payment, a refund and a comp', { paid_cents: 300, refunded_cents: 100, comped_cents: 50 }, 250],
  ])('says what is settled after %s', async (_name, money, paid) => {
    await order([GALICIA], { payment_status: 'partial', ...money });
    await expectBill({
      lines: [{ name: 'Estrella Galicia', qty: 2, total_cents: 500 }],
      total_cents: 500,
      paid_cents: paid,
    });
  });

  it('never lets the early refund of one order lower what was paid on another', async () => {
    await order([GALICIA], { refunded_cents: 400 });
    await order([PULPO], { payment_status: 'partial', paid_cents: 300 });
    expect((await table.bill()).body).toMatchObject({ total_cents: 1600, paid_cents: 300 });
  });

  it('never shows a name, an email, a note or an id', async () => {
    const id = await order([GALICIA], {
      customer_name: 'Ana Souto',
      customer_email: 'ana@example.test',
      customer_id: '88888888-8888-4888-8888-888888888888',
      notes: 'Alergia a los frutos secos',
    });
    await table.pool.query('UPDATE order_items SET note = ? WHERE order_id = ?', ['Sin espuma', id]);
    const res = await table.bill();
    expect(res.body.lines).toHaveLength(1);
    for (const secret of ['Ana', 'example.test', '88888888', 'Alergia', 'espuma', id, TABLE.table_id, TOKEN])
      expect(res.text).not.toContain(secret);
  });
});

describe('a bill that is refused', () => {
  it.each(BOOKING_REFUSALS)('when booking says %s', async (result, status, code, retryAfter) => {
    table.resolveQr.mockResolvedValue(result);
    const res = await table.bill();
    expect(res.status).toBe(status);
    expect(res.body.error.code).toBe(code);
    expect(res.headers['retry-after']).toBe(retryAfter);
    expectMatchesOpenApi(res, 'ordering', 'getQrByTokenBill');
  });

  it.each(MALFORMED_TOKENS)('for the malformed token %s, without asking booking', async (token) => {
    const res = await table.bill(token);
    expect(res.status).toBe(404);
    expect(res.body.error.code).toBe('not_found');
    expect(table.resolveQr).not.toHaveBeenCalled();
  });

  it('over the limit of its QR, without stopping another table or the calls', async () => {
    table.limits.bill = 1;
    const server = table.app();
    expect((await table.bill(TOKEN, server)).status).toBe(200);
    const stopped = await table.bill(TOKEN, server);
    expect(stopped.status).toBe(429);
    expect(stopped.body.error.code).toBe('rate_limited');
    expectMatchesOpenApi(stopped, 'ordering', 'getQrByTokenBill');
    expect((await table.bill(OTHER_TOKEN, server)).status).toBe(200);
    expect((await table.call({ kind: 'bill' }, TOKEN, server)).status).toBe(204);
  });
});

describe('TableBillService', () => {
  it('uses the clock of the machine by default', async () => {
    await order([GALICIA]);
    const service = createTableBillService({ pool: table.pool, venueId: BAR_PRAZA_VENUE_ID });
    expect(await service.read(TABLE.table_id, '4')).toEqual(EMPTY);
  });

  it('changes nothing', async () => {
    const id = await order([GALICIA]);
    const read = () => table.pool.query<RowDataPacket[]>('SELECT * FROM orders WHERE id = ?', [id]);
    const [before] = await read();
    await table.bill();
    const [after] = await read();
    expect(after).toEqual(before);
  });
});
