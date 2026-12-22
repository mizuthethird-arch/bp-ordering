import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createTableLabelReader } from '../src/infrastructure/venue-client.js';

const TABLE = { id: 't-4', label: '4', zone_name: 'Terraza', is_active: true };
const getServiceToken = vi.fn();
const readLabel = (tableId: string) =>
  createTableLabelReader({ venueUrl: 'http://venue:3000', getServiceToken })(tableId);
const answer = (status: number, body: unknown) =>
  vi.fn().mockResolvedValue(new Response(JSON.stringify(body), { status }));

beforeEach(() => {
  getServiceToken.mockReset().mockResolvedValue('service-token');
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('the table label reader', () => {
  it('asks venue for the table with a venue.tables service token and a 2 s timeout', async () => {
    const timeout = vi.spyOn(AbortSignal, 'timeout');
    const fetchMock = answer(200, TABLE);
    vi.stubGlobal('fetch', fetchMock);
    expect(await readLabel('t-4')).toBe('4');
    expect(getServiceToken).toHaveBeenCalledWith('venue.tables');
    const [url, options] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('http://venue:3000/internal/venue/tables/t-4');
    expect(options.headers).toMatchObject({ authorization: 'Bearer service-token' });
    expect(timeout).toHaveBeenCalledWith(2000);
    expect(options.signal).toBe(timeout.mock.results[0]?.value);
  });

  it('encodes the id, so it cannot reach another route of venue', async () => {
    const fetchMock = answer(404, {});
    vi.stubGlobal('fetch', fetchMock);
    await readLabel('../rules?a=1');
    expect(fetchMock.mock.calls[0]?.[0]).toBe('http://venue:3000/internal/venue/tables/..%2Frules%3Fa%3D1');
  });

  it.each([
    ['a 404', () => answer(404, { error: { code: 'not_found', message: 'x' } })],
    ['a 500', () => answer(500, {})],
    ['a 200 without a label', () => answer(200, { id: 't-4' })],
    ['a 200 with a label that is not text', () => answer(200, { ...TABLE, label: 4 })],
    ['a 200 that is not JSON', () => vi.fn().mockResolvedValue(new Response('<html>'))],
    ['a refused connection', () => vi.fn().mockRejectedValue(new TypeError('fetch failed'))],
    ['a timeout', () => vi.fn().mockRejectedValue(new DOMException('timed out', 'TimeoutError'))],
  ])('has no label on %s', async (_name, make) => {
    vi.stubGlobal('fetch', make());
    expect(await readLabel('t-4')).toBeNull();
  });

  it('has no label when no service token can be had', async () => {
    const fetchMock = answer(200, TABLE);
    vi.stubGlobal('fetch', fetchMock);
    getServiceToken.mockRejectedValue(new Error('identity down'));
    expect(await readLabel('t-4')).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
