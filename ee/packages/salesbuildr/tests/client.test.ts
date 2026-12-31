import { describe, expect, it, vi } from 'vitest';
import { UnsafeUrlError } from '@alga-psa/core/net/safeFetch';
import { SalesbuildrClient, parseResetAt, pinnedTransport, type SalesbuildrClientOptions, type TransportRequest, type TransportResponse } from '../src/lib/client';

const ok = (body: unknown, headers: Record<string, string> = {}): TransportResponse => ({ status: 200, headers, text: JSON.stringify(body) });

/** A client on a fake clock whose sleeps advance it. */
function harness(answers: Array<TransportResponse | Error | ((request: TransportRequest) => TransportResponse)>, options: Partial<SalesbuildrClientOptions> = {}) {
  const clock = { now: 1_000_000 };
  const sleeps: number[] = [];
  const requests: TransportRequest[] = [];
  const client = new SalesbuildrClient({
    base: 'https://acme.salesbuildr.com/public-api',
    apiKey: 'secret-api-key',
    now: () => clock.now,
    sleep: async (ms) => { sleeps.push(ms); clock.now += ms; },
    transport: async (request) => {
      requests.push(request);
      const answer = answers.shift();
      if (!answer) throw new Error('unexpected request');
      if (answer instanceof Error) throw answer;
      return typeof answer === 'function' ? answer(request) : answer;
    },
    ...options,
  });
  return { client, clock, sleeps, requests };
}

describe('requests', () => {
  it('sends the api-key header and never an integration-key', async () => {
    const { client, requests } = harness([ok([])]);
    await client.listCategories();
    expect(requests[0]).toMatchObject({ method: 'GET', url: 'https://acme.salesbuildr.com/public-api/category' });
    expect(requests[0].headers['api-key']).toBe('secret-api-key');
    expect(Object.keys(requests[0].headers)).not.toContain('integration-key');
  });

  it('never puts an unlinked placeholder in a URL', () => {
    const { client, requests } = harness([]);
    expect(() => client.updateCompany('unlinked:1', {})).toThrow(/no Salesbuildr id/);
    expect(requests).toHaveLength(0);
  });

  it('maps failures to codes and keeps the key out of messages', async () => {
    const cases: Array<[number, string]> = [[400, 'rejected'], [401, 'unauthorized'], [403, 'forbidden'], [404, 'not_found'], [409, 'conflict'], [302, 'bad_response']];
    for (const [status, code] of cases) {
      const { client } = harness([{ status, headers: {}, text: JSON.stringify({ message: ['bad secret-api-key\u0007 value'] }) }]);
      const error = await client.getCompany('1').catch((caught) => caught);
      expect(error.code).toBe(code);
      expect(error.message).not.toContain('secret-api-key');
      expect(error.message).not.toMatch(/\u0007/);
    }
  });

  it('keeps only Salesbuildr\'s own reason as the detail shown on screen', async () => {
    const vendor = harness([{ status: 422, headers: {}, text: JSON.stringify({ message: 'name too long' }) }]);
    const refused = await vendor.client.getCompany('1').catch((caught) => caught);
    expect(refused.vendorDetail).toBe('name too long');

    const silent = harness([{ status: 422, headers: {}, text: '' }]);
    const bare = await silent.client.getCompany('1').catch((caught) => caught);
    expect(bare.message).toBe('Salesbuildr returned 422.');
    expect(bare.vendorDetail).toBeUndefined();
  });

  it('refuses plain HTTP and private addresses on the real transport', async () => {
    await expect(pinnedTransport({ method: 'GET', url: 'http://acme.salesbuildr.com/public-api', headers: {} })).rejects.toBeInstanceOf(UnsafeUrlError);
    await expect(pinnedTransport({ method: 'GET', url: 'https://127.0.0.1/public-api', headers: {} })).rejects.toBeInstanceOf(UnsafeUrlError);
    const { client } = harness([new UnsafeUrlError('private')]);
    await expect(client.getCompany('1')).rejects.toMatchObject({ code: 'address_refused' });
  });
});

describe('retries', () => {
  it('repeats an idempotent request after an outage, twice at most', async () => {
    const { client, requests } = harness([new Error('socket'), { status: 502, headers: {}, text: '' }, ok({ id: '1' })]);
    await expect(client.updateCompany('1', {})).resolves.toEqual({ id: '1' });
    expect(requests).toHaveLength(3);
  });

  it('never repeats a batch create whose outcome is unknown', async () => {
    const { client, requests } = harness([new Error('socket hang up')]);
    await expect(client.batchCreateProducts([])).rejects.toMatchObject({ code: 'unavailable', options: { ambiguous: true } });
    expect(requests).toHaveLength(1);
  });

  it('waits out Retry-After and then succeeds', async () => {
    const { client, sleeps } = harness([{ status: 429, headers: { 'retry-after': '7' }, text: '' }, ok({ id: '1' })]);
    await client.getCompany('1');
    expect(sleeps).toEqual([7250]);
  });

  it('stops instead of waiting past its deadline', async () => {
    const { client, sleeps } = harness([{ status: 429, headers: { 'retry-after': '600' }, text: '' }], { deadline: 1_000_000 + 60_000 });
    await expect(client.getCompany('1')).rejects.toMatchObject({ code: 'rate_limited', retryable: true });
    expect(sleeps).toEqual([]);
  });
});

describe('pacing', () => {
  const limited = (remaining: number) => ok({ id: '1' }, { 'x-ratelimit-limit': '500', 'x-ratelimit-remaining': String(remaining), 'x-ratelimit-reset': '300' });

  it('runs freely while plenty is left', async () => {
    const { client, sleeps } = harness([limited(400), limited(399)]);
    await client.getCompany('1');
    await client.getCompany('1');
    expect(sleeps).toEqual([]);
  });

  it('spreads the last requests over the rest of the window', async () => {
    const { client, sleeps } = harness([limited(75), limited(74)]);
    await client.getCompany('1');
    await client.getCompany('1');
    expect(sleeps).toEqual([6000]);
  });

  it('keeps a reserve for admin actions by waiting for the window to reset', async () => {
    const { client, sleeps } = harness([limited(25), limited(499)]);
    await client.getCompany('1');
    await client.getCompany('1');
    expect(sleeps).toEqual([300_250]);
  });

  it('reads the reset header as seconds from now, epoch seconds or epoch milliseconds', () => {
    expect(parseResetAt('30', 1000)).toBe(31_000);
    expect(parseResetAt('1700000000', 0)).toBe(1_700_000_000_000);
    expect(parseResetAt('1700000000000', 0)).toBe(1_700_000_000_000);
    expect(parseResetAt(undefined, 0)).toBeNull();
  });
});

describe('lists', () => {
  const server = (rows: string[], pageSize: number, wrap: boolean) => (request: TransportRequest) => {
    const from = Number(new URL(request.url).searchParams.get('from'));
    const page = rows.slice(from, from + pageSize).map((id) => ({ id }));
    return ok(wrap ? { results: page, total: rows.length } : page);
  };

  it.each([true, false])('reads short pages to the end (wrapped: %s)', async (wrap) => {
    const rows = ['a', 'b', 'c', 'd', 'e'];
    const { client, requests } = harness(Array(6).fill(server(rows, 2, wrap)));
    expect((await client.listCompanies()).map((row) => row.id)).toEqual(rows);
    expect(new URL(requests[1].url).searchParams.get('from')).toBe('2');
    expect(requests).toHaveLength(wrap ? 3 : 4);
  });

  it('refuses a walk that ends short of the reported total', async () => {
    const { client } = harness([ok({ results: [{ id: 'a' }, { id: 'a' }], total: 2 })]);
    await expect(client.listProducts()).rejects.toMatchObject({ code: 'bad_response' });
  });

  it('refuses something that is not a list', async () => {
    const { client } = harness([ok({ nope: true })]);
    await expect(client.listProducts()).rejects.toMatchObject({ code: 'bad_response' });
  });
});

it('stops waiting when the run is cancelled', async () => {
  const controller = new AbortController();
  const client = new SalesbuildrClient({
    base: 'https://acme.salesbuildr.com/public-api', apiKey: 'secret-api-key', signal: controller.signal,
    transport: vi.fn(async () => ({ status: 429, headers: { 'retry-after': '60' }, text: '' })),
  });
  setTimeout(() => controller.abort(), 20);
  await expect(client.getCompany('1')).rejects.toMatchObject({ code: 'cancelled' });
});

describe('opportunities and quotes', () => {
  it('reads one page of opportunities, newest change first', async () => {
    const { client, requests } = harness([ok({ results: [{ id: 'o1' }, { name: 'no id' }], total: 1 })]);
    await expect(client.listOpportunityPage(100)).resolves.toEqual([{ id: 'o1' }]);
    const url = new URL(requests[0].url);
    expect([url.pathname, url.searchParams.get('sort'), url.searchParams.get('from')]).toEqual(['/public-api/opportunity', '-updatedDate', '100']);
  });

  it('wins and loses by our identifier, without a body', async () => {
    const { client, requests } = harness([ok(null), ok(null)]);
    await client.closeOpportunityByExt('alga-1', 'won');
    await client.closeOpportunityByExt('alga-1', 'lost');
    expect(requests.map(({ method, url, body }) => [method, new URL(url).pathname, body])).toEqual([
      ['POST', '/public-api/opportunity/ext/alga-1/win', undefined], ['POST', '/public-api/opportunity/ext/alga-1/lose', undefined],
    ]);
  });

  it('reads approved quotes in a window, from a bare list, and stops when nothing new comes', async () => {
    const page = Array.from({ length: 100 }, (_, index) => ({ id: `q${index}` }));
    const { client, requests } = harness([ok(page), ok(page)]);
    await expect(client.listApprovedQuotes(new Date('2026-12-01T00:00:00Z'), new Date('2026-12-02T00:00:00Z'))).resolves.toHaveLength(100);
    expect(new URL(requests[0].url).searchParams.get('filters')).toBe('approvedAt:2026-12-01T00:00:00.000Z|2026-12-02T00:00:00.000Z');
    expect(requests).toHaveLength(2);
  });

  it('reports an order on its quote', async () => {
    const { client, requests } = harness([ok(null)]);
    await client.reportQuoteState('q1', { state: 'ok', error: '', externalIdentifier: 'alga-1' });
    expect(requests[0]).toMatchObject({ method: 'PUT', url: 'https://acme.salesbuildr.com/public-api/sync-state/quote/q1' });
  });
});
