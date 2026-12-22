import { expectEventMatches, expectMatchesOpenApi } from '@barpraza/testing';
import type { RowDataPacket } from 'mysql2';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { saveDish } from '../src/infrastructure/catalog-variants.repository.js';
import {
  BURGER,
  BURGER_UNICA,
  MENU,
  MUY_HECHA,
  POCO_HECHA,
  PRIMERO_PULPO,
  PUNTO,
  QUESO,
  SEGUNDO_BURGER,
  TORTILLA_PINCHO,
  burger,
} from './catalog-fixtures.js';
import { type ModifiersApp, startModifiersApp } from './modifiers-harness.js';

let h: ModifiersApp;
let ticketId: string;

beforeAll(async () => {
  h = await startModifiersApp();
});
beforeEach(async () => {
  await h.reset();
  ticketId = (await h.post('/staff/orders', { channel: 'bar' })).body.id as string;
});
afterAll(async () => {
  await h.stop();
});

const burgerLine = { variant_id: BURGER_UNICA, qty: 2, modifiers: [QUESO, MUY_HECHA] };
const menuLine = { variant_id: MENU, qty: 1, modifiers: [PRIMERO_PULPO, SEGUNDO_BURGER] };
const tortillaLine = { variant_id: TORTILLA_PINCHO, qty: 1 };
const muyHecha = { id: MUY_HECHA, group_name: 'Punto', name: 'Muy hecha', price_delta_cents: 0 };
const queso = { id: QUESO, group_name: 'Extras', name: 'Queso', price_delta_cents: 100 };

const addItems = (items: object[]) => h.post(`/orders/${ticketId}/items`, { items });
const send = () => h.post(`/orders/${ticketId}/send-to-kitchen`);

describe('ticket lines with modifiers', () => {
  it('prices the line with its modifiers and shows them on the ticket', async () => {
    const res = await addItems([burgerLine, tortillaLine]);
    expect(res.status).toBe(201);
    expectMatchesOpenApi(res, 'ordering', 'postOrdersByIdItems');
    expect(res.body.lines).toMatchObject([
      { name: 'Hamburguesa', unit_price_cents: 1000, line_cents: 2000, modifiers: [muyHecha, queso] },
      { name: 'Tortilla de patatas', unit_price_cents: 350, modifiers: [] },
    ]);
    expect(res.body.total_cents).toBe(2350);
  });

  it('keeps the modifiers in the list of open tickets after the dish loses them', async () => {
    await addItems([burgerLine]);
    await saveDish(h.db.pool, BURGER, burger({ modifier_groups: [PUNTO] }));
    const res = await h.get('/staff/orders');
    expectMatchesOpenApi(res, 'ordering', 'getStaffOrders');
    expect(res.body.tickets[0].lines[0]).toMatchObject({ unit_price_cents: 1000, modifiers: [muyHecha, queso] });
  });

  it.each([
    ['a missing choice', { ...burgerLine, modifiers: [] }, 'modifier_choices'],
    ['too many choices', { ...burgerLine, modifiers: [MUY_HECHA, POCO_HECHA] }, 'modifier_choices'],
    ['an unknown modifier', { ...burgerLine, modifiers: [MUY_HECHA, 'nope'] }, 'modifier_unavailable'],
  ])('refuses %s with 409 and adds no line of the request', async (_name, line, code) => {
    const res = await addItems([tortillaLine, line]);
    expect([res.status, res.body.error.code]).toEqual([409, code]);
    expectMatchesOpenApi(res, 'ordering', 'postOrdersByIdItems');
    expect(await h.count('order_items')).toBe(0);
    expect(await h.count('order_item_modifiers')).toBe(0);
  });

  it.each([
    ['a price', { ...burgerLine, unit_price_cents: 1 }],
    ['a modifier with its price', { ...burgerLine, modifiers: [{ id: QUESO, price_delta_cents: 0 }] }],
    ['the same modifier twice', { ...burgerLine, modifiers: [QUESO, QUESO] }],
  ])('refuses %s sent by the client with 400', async (_name, line) => {
    expect((await addItems([line])).status).toBe(400);
    expect(await h.count('order_items')).toBe(0);
  });

  it('removes the modifiers with a line that was not sent, and only those', async () => {
    const { lines } = (await addItems([burgerLine, { ...burgerLine, modifiers: [POCO_HECHA] }])).body;
    const res = await h.remove(`/orders/${ticketId}/items/${String(lines[0].id)}`, { version: 1 });
    expect(res.status).toBe(200);
    expect(res.body.lines).toMatchObject([{ id: lines[1].id, modifiers: [{ id: POCO_HECHA }] }]);
    expect(await h.count('order_item_modifiers')).toBe(1);
  });

  it('keeps the modifiers of a sent line that is voided', async () => {
    const { lines } = (await addItems([burgerLine])).body;
    await send();
    const res = await h.remove(`/orders/${ticketId}/items/${String(lines[0].id)}`, { version: 1, reason: 'Error' });
    expect(res.status).toBe(200);
    expect(res.body.lines[0].modifiers).toEqual([muyHecha, queso]);
  });
});

describe('order.items_sent', () => {
  it('names the modifiers of a line, and leaves the field out of a line without any', async () => {
    await addItems([burgerLine, tortillaLine, menuLine]);
    const res = await send();
    expect(res.status).toBe(200);
    expectMatchesOpenApi(res, 'ordering', 'postOrdersByIdSendToKitchen');
    const [rows] = await h.db.pool.query<RowDataPacket[]>("SELECT payload FROM outbox WHERE type = 'order.items_sent'");
    const event = rows[0]?.['payload'];
    expectEventMatches(event, 'order.items_sent');
    const [burgerItem, tortillaItem, menuItem] = event.data.ticket.items;
    expect(burgerItem).toMatchObject({ name: 'Hamburguesa', qty: 2, modifiers: ['Muy hecha', 'Queso'] });
    expect(tortillaItem).not.toHaveProperty('modifiers');
    expect(menuItem).toMatchObject({ name: 'Menú del día', modifiers: ['Pulpo á feira · Media', 'Hamburguesa'] });
  });
});

describe('a menú del día on a ticket', () => {
  it.each([
    ['at the start of its hours', '2026-11-20T12:00:00.000Z', 201],
    ['at the end of its hours', '2026-11-20T15:00:00.000Z', 201],
    ['one minute before', '2026-11-20T11:59:00.000Z', 409],
    ['one minute after', '2026-11-20T15:01:00.000Z', 409],
    ['on a Saturday', '2026-11-21T12:30:00.000Z', 409],
  ])('looks at the time of now: %s', async (_name, at, status) => {
    h.clock.now = new Date(at);
    const res = await addItems([menuLine]);
    expect(res.status).toBe(status);
    expectMatchesOpenApi(res, 'ordering', 'postOrdersByIdItems');
    if (status === 409) expect(res.body.error.code).toBe('bundle_not_served');
    expect(await h.count('order_items')).toBe(status === 201 ? 1 : 0);
  });
});
