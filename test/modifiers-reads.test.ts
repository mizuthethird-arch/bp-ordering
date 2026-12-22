import { expectMatchesOpenApi } from '@barpraza/testing';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { saveDish, saveMenu } from '../src/infrastructure/catalog-variants.repository.js';
import {
  BURGER,
  BURGER_UNICA,
  EXTRAS,
  MENU,
  MUY_HECHA,
  PRIMERO_PULPO,
  PULPO_MEDIA,
  PUNTO,
  QUESO,
  SEGUNDO_BURGER,
  burger,
  menuWithoutPulpo,
} from './catalog-fixtures.js';
import { type ModifiersApp, startModifiersApp } from './modifiers-harness.js';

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

const burgerLine = { variant_id: BURGER_UNICA, qty: 2, modifiers: [MUY_HECHA, QUESO] };
const menuLine = { variant_id: MENU, qty: 1, modifiers: [PRIMERO_PULPO, SEGUNDO_BURGER] };
const muyHecha = { id: MUY_HECHA, group_name: 'Punto', name: 'Muy hecha', price_delta_cents: 0 };
const queso = { id: QUESO, group_name: 'Extras', name: 'Queso', price_delta_cents: 100 };

async function place(items: object[]): Promise<string> {
  const res = await h.post('/orders', { items, pickup: 'asap', customer_name: 'Ana' });
  expect(res.status).toBe(201);
  return res.body.id as string;
}

type Line = { variant_id: string; modifiers: { id: string }[] };
const lineOf = (lines: Line[], variantId: string) => lines.find((line) => line.variant_id === variantId);

describe('order detail', () => {
  it.each([
    ['/orders', 'getOrdersById'],
    ['/me/orders', 'getMeOrder'],
  ])('GET %s/{id} gives each line its own modifiers', async (path, operationId) => {
    const id = await place([burgerLine, { variant_id: PULPO_MEDIA, qty: 1 }]);
    const res = await h.get(`${path}/${id}`);
    expect(res.status).toBe(200);
    expectMatchesOpenApi(res, 'ordering', operationId);
    expect(lineOf(res.body.items, BURGER_UNICA)?.modifiers).toEqual([muyHecha, queso]);
    expect(lineOf(res.body.items, PULPO_MEDIA)?.modifiers).toEqual([]);
  });
});

describe('console board', () => {
  it('shows the modifiers of each line, also after the dish loses them', async () => {
    await place([burgerLine]);
    await place([{ variant_id: PULPO_MEDIA, qty: 1 }]);
    await saveDish(h.db.pool, BURGER, burger({ modifier_groups: [] }));
    const res = await h.get('/console/orders');
    expect(res.status).toBe(200);
    expectMatchesOpenApi(res, 'ordering', 'getConsoleOrders');
    const lines = (res.body.new as { lines: { name: string; modifiers: unknown[] }[] }[]).flatMap((card) => card.lines);
    expect(lines).toHaveLength(2);
    expect(lines).toEqual(
      expect.arrayContaining([
        { name: 'Hamburguesa', qty: 2, note: null, modifiers: [muyHecha, queso] },
        { name: 'Pulpo á feira · Media', qty: 1, note: null, modifiers: [] },
      ]),
    );
  });
});

describe('repeat an order with modifiers', () => {
  const repeat = async (id: string) => {
    const res = await h.post(`/me/orders/${id}/repeat`);
    expect(res.status).toBe(200);
    expectMatchesOpenApi(res, 'ordering', 'postMeOrdersByIdRepeat');
    return res.body as { items: object[]; dropped: object[] };
  };

  it('prices the line again with the current price of its modifiers', async () => {
    const id = await place([burgerLine]);
    const dearer = { ...EXTRAS, modifiers: [{ id: QUESO, name: 'Queso', price_delta_cents: 200 }] };
    await saveDish(h.db.pool, BURGER, burger({ modifier_groups: [PUNTO, dearer] }));
    expect(await repeat(id)).toEqual({
      items: [
        {
          variant_id: BURGER_UNICA,
          name: 'Hamburguesa',
          qty: 2,
          unit_price_cents: 1100,
          line_cents: 2200,
          note: null,
          modifiers: [muyHecha, { ...queso, price_delta_cents: 200 }],
        },
      ],
      dropped: [],
    });
  });

  it.each([
    ['a chosen modifier is gone', [PUNTO]],
    [
      'a new group needs a choice',
      [
        PUNTO,
        EXTRAS,
        { ...PUNTO, id: 'pan', name: 'Pan', modifiers: [{ id: 'centeno', name: 'Centeno', price_delta_cents: 0 }] },
      ],
    ],
  ])('drops the line with modifiers_changed when %s, and keeps the others', async (_name, groups) => {
    const id = await place([burgerLine, { variant_id: PULPO_MEDIA, qty: 1 }]);
    await saveDish(h.db.pool, BURGER, burger({ modifier_groups: groups }));
    const { items, dropped } = await repeat(id);
    expect(dropped).toEqual([{ variant_id: BURGER_UNICA, name: 'Hamburguesa', reason: 'modifiers_changed' }]);
    expect(items).toMatchObject([{ variant_id: PULPO_MEDIA, modifiers: [] }]);
  });

  it('repeats a menú del día with its choices', async () => {
    const { items } = await repeat(await place([menuLine]));
    expect(items).toMatchObject([
      { variant_id: MENU, unit_price_cents: 1700, modifiers: [{ id: PRIMERO_PULPO }, { id: SEGUNDO_BURGER }] },
    ]);
  });

  it('drops a menú del día whose choice is sold out', async () => {
    const id = await place([menuLine]);
    await saveMenu(h.db.pool, [menuWithoutPulpo()]);
    expect(await repeat(id)).toEqual({
      items: [],
      dropped: [{ variant_id: MENU, name: 'Menú del día', reason: 'modifiers_changed' }],
    });
  });

  it('still says sold_out when the dish itself is sold out', async () => {
    const id = await place([burgerLine]);
    await saveDish(h.db.pool, BURGER, burger({ is_available: false, modifier_groups: [] }));
    expect((await repeat(id)).dropped).toEqual([{ variant_id: BURGER_UNICA, name: 'Hamburguesa', reason: 'sold_out' }]);
  });
});
