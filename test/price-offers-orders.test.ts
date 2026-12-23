import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { findVariants, saveDish } from '../src/infrastructure/catalog-variants.repository.js';
import { BURGER_UNICA, MUY_HECHA, QUESO, TORTILLA, TORTILLA_PINCHO, burger, tortilla } from './catalog-fixtures.js';
import { type ModifiersApp, QR_TOKEN, startModifiersApp } from './modifiers-harness.js';

/** Fridays from 17:00 to 19:00 in Madrid. */
const offer = (price_cents: number, channels: string[]) => ({
  price_cents,
  days: [5],
  starts_at: '17:00',
  ends_at: '19:00',
  channels,
});
const HAPPY = '2026-11-20T16:30:00.000Z';
const LAST_MINUTE = '2026-11-20T17:59:00.000Z';
const AFTER = '2026-11-20T18:01:00.000Z';
const EVENING = '2026-11-20T19:00:00.000Z';

let h: ModifiersApp;

beforeAll(async () => {
  h = await startModifiersApp();
});
beforeEach(async () => {
  await h.reset();
  await saveDish(h.db.pool, TORTILLA, {
    ...tortilla(),
    variants: [
      { id: TORTILLA_PINCHO, name: 'Pincho', price_cents: 350, offers: [offer(280, ['app']), offer(200, ['bar'])] },
    ],
  });
});
afterAll(async () => {
  await h.stop();
});

const items = [{ variant_id: TORTILLA_PINCHO, qty: 2 }];
const at = (time: string) => {
  h.clock.now = new Date(time);
};
const quote = (pickup = 'asap', lines: object[] = items) => h.post('/orders/quote', { items: lines, pickup });
const place = () => h.post('/orders', { items, pickup: 'asap', customer_name: 'Ana' });

async function addTo(channel: string, lines: object[] = items) {
  const ticket = (await h.post('/staff/orders', { channel })).body as { id: string };
  return h.post(`/orders/${ticket.id}/items`, { items: lines });
}

describe('prices by time on orders', () => {
  it('charges the happy hour price at 17:30 and the normal one at 20:00', async () => {
    at(HAPPY);
    expect((await quote()).body).toMatchObject({ items: [{ unit_price_cents: 280 }], total_cents: 560 });
    expect((await place()).body.total_cents).toBe(560);
    at(EVENING);
    expect((await quote()).body.total_cents).toBe(700);
  });

  it('looks at the time of the order, not of the pickup', async () => {
    at(LAST_MINUTE);
    expect((await quote('2026-11-20T18:30:00.000Z')).body.total_cents).toBe(560);
    at('2026-11-20T15:30:00.000Z');
    expect((await quote('2026-11-20T16:30:00.000Z')).body.total_cents).toBe(700);
  });

  it('keeps the price of an order placed at 18:59 when it is read at 19:01', async () => {
    at(LAST_MINUTE);
    const { id } = (await place()).body as { id: string };
    at(AFTER);
    expect((await h.get(`/orders/${id}`)).body).toMatchObject({
      total_cents: 560,
      items: [{ unit_price_cents: 280 }],
    });
    expect((await quote()).body.total_cents).toBe(700);
  });

  it('charges a table QR order as the table channel', async () => {
    at(HAPPY);
    const res = await h.post(`/qr/${QR_TOKEN}/orders`, { items, customer_name: 'Ana' });
    expect(res.status).toBe(201);
    expect(res.body.total_cents).toBe(700);
  });

  it('adds the price of the modifiers on top of the offer', async () => {
    const variants = burger().variants.map((variant) => ({ ...variant, offers: [offer(500, ['app'])] }));
    await saveDish(h.db.pool, burger().id, burger({ variants }));
    at(HAPPY);
    const line = { variant_id: BURGER_UNICA, qty: 1, modifiers: [MUY_HECHA, QUESO] };
    expect((await quote('asap', [line])).body.items[0].unit_price_cents).toBe(600);
  });

  it('repeats an old order at the price of now', async () => {
    at(HAPPY);
    const { id } = (await place()).body as { id: string };
    expect((await h.post(`/me/orders/${id}/repeat`)).body.items[0].unit_price_cents).toBe(280);
    at(EVENING);
    expect((await h.post(`/me/orders/${id}/repeat`)).body.items[0].unit_price_cents).toBe(350);
  });
});

describe('prices by time on staff tickets', () => {
  it.each([
    ['bar', 200],
    ['phone', 350],
  ])('uses the offers of the %s channel', async (channel, price) => {
    at(HAPPY);
    const res = await addTo(channel);
    expect(res.body.lines[0].unit_price_cents).toBe(price);
  });

  it('keeps the price of a line added at 18:59 and charges the normal one from 19:00', async () => {
    at(LAST_MINUTE);
    const ticket = (await addTo('bar')).body as { id: string };
    at(AFTER);
    const res = await h.post(`/orders/${ticket.id}/items`, { items });
    expect(res.body.lines.map((line: { unit_price_cents: number }) => line.unit_price_cents)).toEqual([200, 350]);
    expect(res.body.total_cents).toBe(1100);
  });
});

it('has no offers for a dish stored before this version', async () => {
  await h.db.pool.query('UPDATE catalog_variants SET offers = NULL');
  expect((await findVariants(h.db.pool, [TORTILLA_PINCHO]))[0]?.offers).toEqual([]);
});
