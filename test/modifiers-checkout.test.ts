import { expectMatchesOpenApi } from '@barpraza/testing';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { saveDish, saveMenu } from '../src/infrastructure/catalog-variants.repository.js';
import {
  BACON,
  BURGER,
  BURGER_UNICA,
  EXTRAS,
  HUEVO,
  MENU,
  MUY_HECHA,
  POCO_HECHA,
  PRIMERO_PULPO,
  PRIMERO_TORTILLA,
  PULPO_MEDIA,
  PUNTO,
  QUESO,
  SEGUNDO_BURGER,
  SEGUNDO_TORTILLA,
  TORTILLA_PINCHO,
  burger,
  menuDelDia,
  menuWithoutPulpo,
} from './catalog-fixtures.js';
import { type ModifiersApp, QR_TOKEN, startModifiersApp } from './modifiers-harness.js';

let h: ModifiersApp;

beforeAll(async () => {
  h = await startModifiersApp();
});
beforeEach(async () => {
  await h.reset();
});
afterAll(async () => {
  await h.stop();
});

const burgerLine = (modifiers: unknown[] = [MUY_HECHA, QUESO], qty = 1) => ({
  variant_id: BURGER_UNICA,
  qty,
  modifiers,
});
const menuLine = (modifiers: unknown[] = [PRIMERO_PULPO, SEGUNDO_BURGER], qty = 1) => ({
  variant_id: MENU,
  qty,
  modifiers,
});

const muyHecha = { id: MUY_HECHA, group_name: 'Punto', name: 'Muy hecha', price_delta_cents: 0 };
const queso = { id: QUESO, group_name: 'Extras', name: 'Queso', price_delta_cents: 100 };

const quote = (items: object[], pickup = 'asap') => h.post('/orders/quote', { items, pickup });
const place = (items: object[], pickup = 'asap') => h.post('/orders', { items, pickup, customer_name: 'Ana' });
const placeAtTable = (items: object[]) => h.post(`/qr/${QR_TOKEN}/orders`, { items, customer_name: 'Ana' });

/** The stock lines the saga got, sorted by variant. */
const stockLines = () => {
  const lines = h.startSaga.mock.calls[0]?.[2] as { variant_id: string; qty: number }[];
  return [...lines].sort((a, b) => a.variant_id.localeCompare(b.variant_id));
};

async function expectNothingWritten(): Promise<void> {
  for (const table of ['orders', 'order_items', 'order_item_modifiers', 'outbox', 'idempotency_keys']) {
    expect(await h.count(table), table).toBe(0);
  }
  expect(h.startSaga).not.toHaveBeenCalled();
}

describe('quote with modifiers', () => {
  it('adds the price of each modifier to the unit price, in the order of the menu', async () => {
    const res = await quote([burgerLine([QUESO, MUY_HECHA], 2)]);
    expect(res.status).toBe(200);
    expectMatchesOpenApi(res, 'ordering', 'postOrdersQuote');
    expect(res.body.items).toEqual([
      {
        variant_id: BURGER_UNICA,
        name: 'Hamburguesa',
        qty: 2,
        unit_price_cents: 1000,
        line_cents: 2000,
        note: null,
        modifiers: [muyHecha, queso],
      },
    ]);
    expect(res.body.total_cents).toBe(2000);
  });

  it('keeps two lines of the same dish with different modifiers apart', async () => {
    const res = await quote([burgerLine([MUY_HECHA]), burgerLine([POCO_HECHA, QUESO, BACON])]);
    expect(res.body.items.map((line: { unit_price_cents: number }) => line.unit_price_cents)).toEqual([900, 1150]);
  });

  it('answers an empty list for a dish without modifiers', async () => {
    const res = await quote([{ variant_id: PULPO_MEDIA, qty: 1 }]);
    expect(res.body.items[0].modifiers).toEqual([]);
  });

  it('prices a menú del día with the supplement of its options', async () => {
    const res = await quote([menuLine()]);
    expect(res.status).toBe(200);
    expectMatchesOpenApi(res, 'ordering', 'postOrdersQuote');
    expect(res.body.items).toEqual([
      {
        variant_id: MENU,
        name: 'Menú del día',
        qty: 1,
        unit_price_cents: 1700,
        line_cents: 1700,
        note: null,
        modifiers: [
          { id: PRIMERO_PULPO, group_name: 'Primero', name: 'Pulpo á feira · Media', price_delta_cents: 300 },
          { id: SEGUNDO_BURGER, group_name: 'Segundo', name: 'Hamburguesa', price_delta_cents: 0 },
        ],
      },
    ]);
  });
});

describe('place with modifiers', () => {
  it('answers and stores the chosen modifiers', async () => {
    const res = await place([burgerLine()]);
    expect(res.status).toBe(201);
    expectMatchesOpenApi(res, 'ordering', 'postOrders');
    expect(res.body).toMatchObject({ total_cents: 1000, items: [{ modifiers: [muyHecha, queso] }] });
    expect(await h.count('order_item_modifiers')).toBe(2);
  });

  it.each([
    ['removed', burger({ modifier_groups: [PUNTO] })],
    [
      'repriced and renamed',
      burger({
        modifier_groups: [
          PUNTO,
          { ...EXTRAS, modifiers: [{ id: QUESO, name: 'Queso de Arzúa', price_delta_cents: 250 }] },
        ],
      }),
    ],
    ['gone with its dish', null],
  ])('keeps the order as it was after a modifier is %s', async (_name, change) => {
    const { id } = (await place([burgerLine()])).body;
    await saveDish(h.db.pool, BURGER, change);
    const res = await h.get(`/orders/${String(id)}`);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      total_cents: 1000,
      items: [{ unit_price_cents: 1000, modifiers: [muyHecha, queso] }],
    });
  });

  it('stores the modifiers of an order from a table QR', async () => {
    const res = await placeAtTable([burgerLine()]);
    expect(res.status).toBe(201);
    expectMatchesOpenApi(res, 'ordering', 'postQrByTokenOrders');
    expect(res.body.items[0]).toMatchObject({ unit_price_cents: 1000, modifiers: [muyHecha, queso] });
    expect(await h.count('order_item_modifiers')).toBe(2);
  });
});

describe('the stock lines of the saga', () => {
  it('are the variants of a dish, whatever its modifiers', async () => {
    expect((await place([burgerLine([MUY_HECHA, QUESO], 3)])).status).toBe(201);
    expect(stockLines()).toEqual([{ variant_id: BURGER_UNICA, qty: 3 }]);
  });

  it('are the chosen dishes of a menú del día, never the menú itself', async () => {
    expect((await place([menuLine([PRIMERO_PULPO, SEGUNDO_BURGER], 2)])).status).toBe(201);
    expect(stockLines()).toEqual([
      { variant_id: PULPO_MEDIA, qty: 2 },
      { variant_id: BURGER_UNICA, qty: 2 },
    ]);
  });

  it('add up the same variant across courses and lines', async () => {
    const items = [menuLine([PRIMERO_TORTILLA, SEGUNDO_TORTILLA], 2), { variant_id: TORTILLA_PINCHO, qty: 1 }];
    expect((await place(items)).status).toBe(201);
    expect(stockLines()).toEqual([{ variant_id: TORTILLA_PINCHO, qty: 5 }]);
  });
});

describe('refused choices', () => {
  it.each([
    ['no choice in a required group', 'modifier_choices', { variant_id: BURGER_UNICA, qty: 1 }],
    ['two choices where one is allowed', 'modifier_choices', burgerLine([MUY_HECHA, POCO_HECHA])],
    ['three extras where two are allowed', 'modifier_choices', burgerLine([MUY_HECHA, QUESO, BACON, HUEVO])],
    ['a menú without its second course', 'modifier_choices', menuLine([PRIMERO_PULPO])],
    ['a modifier that does not exist', 'modifier_unavailable', burgerLine([MUY_HECHA, 'nope'])],
    ['a modifier of another dish', 'modifier_unavailable', { variant_id: PULPO_MEDIA, qty: 1, modifiers: [QUESO] }],
  ])('answers 409 to %s and writes nothing', async (_name, code, line) => {
    const quoted = await quote([line]);
    expect([quoted.status, quoted.body.error.code]).toEqual([409, code]);
    expectMatchesOpenApi(quoted, 'ordering', 'postOrdersQuote');
    const placed = await place([line]);
    expect([placed.status, placed.body.error.code]).toEqual([409, code]);
    expectMatchesOpenApi(placed, 'ordering', 'postOrders');
    const atTable = await placeAtTable([line]);
    expect([atTable.status, atTable.body.error.code]).toEqual([409, code]);
    await expectNothingWritten();
  });

  it('answers 409 to a sold-out option of a menú del día, and takes another one', async () => {
    await saveMenu(h.db.pool, [menuWithoutPulpo()]);
    const refused = await quote([menuLine()]);
    expect([refused.status, refused.body.error.code]).toEqual([409, 'modifier_unavailable']);
    expect((await quote([menuLine([PRIMERO_TORTILLA, SEGUNDO_BURGER])])).status).toBe(200);
  });

  it.each([
    ['a price in the line', { ...burgerLine(), unit_price_cents: 1 }],
    ['a name in the line', { ...burgerLine(), name: 'Gratis' }],
    ['a modifier with its price', burgerLine([{ id: QUESO, price_delta_cents: 0 }])],
    ['a modifier with its name', burgerLine([{ id: QUESO, name: 'Gratis' }])],
    ['the same modifier twice', burgerLine([MUY_HECHA, QUESO, QUESO])],
    ['an id over 36 characters', burgerLine(['x'.repeat(37)])],
    ['more than 50 modifiers', burgerLine(Array.from({ length: 51 }, (_, index) => `id-${String(index)}`))],
    ['modifiers that are not a list', { ...burgerLine(), modifiers: QUESO }],
  ])('answers 400 to %s and writes nothing', async (_name, line) => {
    for (const res of [await quote([line]), await place([line]), await placeAtTable([line])]) {
      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('validation_error');
    }
    await expectNothingWritten();
  });
});

describe('the hours of a menú del día', () => {
  it.each([
    ['at the end of its hours', '2026-11-20T15:00:00.000Z', 200],
    ['after its hours', '2026-11-20T15:15:00.000Z', 409],
    ['in the evening', '2026-11-20T20:00:00.000Z', 409],
  ])('looks at the pickup time: %s', async (_name, pickup, status) => {
    const res = await quote([menuLine()], pickup);
    expect(res.status).toBe(status);
    if (status === 409) expect(res.body.error.code).toBe('bundle_not_served');
  });

  it.each([
    ['before its first day', { starts_on: '2026-11-21', ends_on: null }, 409],
    ['on its only day', { starts_on: '2026-11-20', ends_on: '2026-11-20' }, 200],
    ['after its last day', { starts_on: null, ends_on: '2026-11-19' }, 409],
  ])('looks at the dates of the bundle: %s', async (_name, dates, status) => {
    const hours = { days: [1, 2, 3, 4, 5], starts_at: '13:00', ends_at: '16:00', ...dates };
    await saveMenu(h.db.pool, [menuDelDia({ sale_hours: hours })]);
    const res = await quote([menuLine()]);
    expect(res.status).toBe(status);
    expectMatchesOpenApi(res, 'ordering', 'postOrdersQuote');
    if (status === 409) expect(res.body.error.code).toBe('bundle_not_served');
  });

  it('can be ordered in the morning for lunch', async () => {
    h.clock.now = new Date('2026-11-20T09:00:00.000Z');
    expect((await place([menuLine()], '2026-11-20T13:00:00.000Z')).status).toBe(201);
  });

  it('is refused on a Saturday, while the other dishes are not', async () => {
    h.clock.now = new Date('2026-11-21T12:02:00.000Z');
    const res = await place([burgerLine(), menuLine()]);
    expect([res.status, res.body.error.code]).toEqual([409, 'bundle_not_served']);
    expectMatchesOpenApi(res, 'ordering', 'postOrders');
    await expectNothingWritten();
    expect((await place([burgerLine()])).status).toBe(201);
  });

  it('is refused at a table once lunch is over', async () => {
    h.clock.now = new Date('2026-11-20T19:00:00.000Z');
    const res = await placeAtTable([menuLine()]);
    expect([res.status, res.body.error.code]).toEqual([409, 'bundle_not_served']);
    expectMatchesOpenApi(res, 'ordering', 'postQrByTokenOrders');
    await expectNothingWritten();
  });
});
