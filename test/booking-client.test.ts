import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createBookingClient } from '../src/infrastructure/booking-client.js';

const TOKEN = 'a'.repeat(32);
const getServiceToken = vi.fn();
const client = () => createBookingClient({ bookingUrl: 'http://booking:3000', getServiceToken });
const answer = (status: number, body: unknown) =>
  vi.fn().mockResolvedValue(new Response(JSON.stringify(body), { status }));
const refusal = (code: string) => ({ error: { code, message: 'x' } });

beforeEach(() => {
  getServiceToken.mockReset().mockResolvedValue('service-token');
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('the booking client', () => {
  it('asks for the table of a QR with a qr.resolve service token and a 2 s timeout', async () => {
    const timeout = vi.spyOn(AbortSignal, 'timeout');
    const fetchMock = answer(200, { table_id: 't-4', table_label: '4', zone_name: 'Terraza' });
    vi.stubGlobal('fetch', fetchMock);
    expect(await client()(TOKEN)).toMatchObject({ table_id: 't-4', table_label: '4' });
    expect(getServiceToken).toHaveBeenCalledWith('qr.resolve');
    const [url, options] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe(`http://booking:3000/internal/qr/${TOKEN}`);
    expect(options.headers).toMatchObject({ authorization: 'Bearer service-token' });
    expect(timeout).toHaveBeenCalledWith(2000);
    expect(options.signal).toBe(timeout.mock.results[0]?.value);
  });

  it('encodes the token, so it cannot reach another route of booking', async () => {
    const fetchMock = answer(404, refusal('not_found'));
    vi.stubGlobal('fetch', fetchMock);
    await client()('../x?a=1');
    expect(fetchMock.mock.calls[0]?.[0]).toBe('http://booking:3000/internal/qr/..%2Fx%3Fa%3D1');
  });

  it.each([
    [404, 'not_found', 'not_found'],
    [410, 'qr_rotated', 'rotated'],
  ])('turns a %i %s into %s', async (status, code, result) => {
    vi.stubGlobal('fetch', answer(status, refusal(code)));
    expect(await client()(TOKEN)).toBe(result);
  });

  it.each([
    ['a 503', () => answer(503, refusal('venue_unavailable'))],
    ['a 401', () => answer(401, {})],
    ['a 403', () => answer(403, {})],
    ['a 410 with another code', () => answer(410, refusal('other'))],
    ['a 410 that is not an error body', () => answer(410, { nope: 1 })],
    ['a 200 with a bad body', () => answer(200, { table_id: 4 })],
    ['a 200 that is not JSON', () => vi.fn().mockResolvedValue(new Response('<html>'))],
    ['a refused connection', () => vi.fn().mockRejectedValue(new TypeError('fetch failed'))],
    ['a timeout', () => vi.fn().mockRejectedValue(new DOMException('timed out', 'TimeoutError'))],
  ])('says unavailable on %s', async (_name, make) => {
    vi.stubGlobal('fetch', make());
    expect(await client()(TOKEN)).toBe('unavailable');
  });

  it('says unavailable when no service token can be had', async () => {
    getServiceToken.mockRejectedValue(new Error('identity down'));
    expect(await client()(TOKEN)).toBe('unavailable');
  });
});
