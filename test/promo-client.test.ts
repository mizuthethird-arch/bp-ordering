import { afterEach, describe, expect, it, vi } from 'vitest';
import { createPromoClient } from '../src/infrastructure/promo-client.js';

const input = { code: 'VERANO10', subtotal_cents: 2000, customer_id: null };
const getServiceToken = vi.fn().mockResolvedValue('service-token');
const client = () => createPromoClient({ growthUrl: 'http://growth:3000', getServiceToken });
const answer = (status: number, body: unknown) =>
  vi.fn().mockResolvedValue(new Response(JSON.stringify(body), { status }));

afterEach(() => vi.unstubAllGlobals());

describe('the promo client', () => {
  it('sends the code with a promotions.evaluate service token and returns the discount', async () => {
    const fetchMock = answer(200, { promotion_id: 'p-1', code: 'VERANO10', discount_cents: 200, total_cents: 1800 });
    vi.stubGlobal('fetch', fetchMock);
    expect(await client()(input)).toEqual({ promotion_id: 'p-1', discount_cents: 200 });
    expect(getServiceToken).toHaveBeenCalledWith('promotions.evaluate');
    const [url, options] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('http://growth:3000/internal/promotions/evaluate');
    expect(options.headers).toMatchObject({ authorization: 'Bearer service-token' });
    expect(JSON.parse(String(options.body))).toEqual(input);
  });

  it('returns the refusal growth gives', async () => {
    vi.stubGlobal('fetch', answer(409, { error: { code: 'promo_expired', message: 'x' } }));
    expect(await client()(input)).toEqual({ refusal: 'promo_expired' });
  });

  it.each([
    ['a 500', () => answer(500, {})],
    ['a 401', () => answer(401, {})],
    ['a 409 with an unknown code', () => answer(409, { error: { code: 'other', message: 'x' } })],
    ['a 409 that is not an error body', () => answer(409, { nope: 1 })],
    ['a 200 with a bad body', () => answer(200, { promotion_id: 1 })],
    ['a network failure', () => vi.fn().mockRejectedValue(new Error('down'))],
  ])('says unavailable on %s', async (_name, make) => {
    vi.stubGlobal('fetch', make());
    expect(await client()(input)).toBe('unavailable');
  });

  it('says unavailable when no service token can be had', async () => {
    getServiceToken.mockRejectedValueOnce(new Error('identity down'));
    expect(await client()(input)).toBe('unavailable');
  });
});
