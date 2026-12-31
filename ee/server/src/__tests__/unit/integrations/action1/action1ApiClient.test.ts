import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import axios from 'axios';
import { Action1ApiClient, Action1Throttle, normalizeAction1Origin } from '../../../../lib/integrations/action1/action1ApiClient';
import {
  ACTION1_INLINE_SOFTWARE_LIMIT, ACTION1_REQUESTS_PER_MINUTE_DEFAULT, action1EndpointSchema,
} from '../../../../lib/integrations/action1/contracts';

vi.mock('axios', () => ({ default: { create: vi.fn(), isAxiosError: (error: any) => error?.isAxiosError === true } }));

const request = vi.fn();
const CLIENT_SECRET = 'SYNTHETIC-CLIENT-SECRET';
const TOKEN = 'synthetic.bearer.token';

function makeClient(requestsPerMinute = 30) {
  return new Action1ApiClient({ region: 'na', clientId: 'synthetic-client-id', clientSecret: CLIENT_SECRET, requestsPerMinute });
}

/** The client waits on its own throttle and on 429 backoff, so every call is
 * driven through the fake clock rather than real seconds. */
async function settle<T>(work: Promise<T>): Promise<T> {
  const outcome = work.then(value => ({ value }), (error: unknown) => ({ error }));
  await vi.runAllTimersAsync();
  const result = await outcome;
  if ('error' in result) throw result.error;
  return result.value;
}

const tokenResponse = { data: { access_token: TOKEN, expires_in: 3600, refresh_token: 'IGNORED-REFRESH' } };
const page = (items: unknown[], extra: Record<string, unknown> = {}) => ({ data: { items, total_items: items.length, limit: 100, ...extra } });
const endpoint = (id: string, extra: Record<string, unknown> = {}) => ({ id, name: `PC-${id}`, organization_id: 'org-1', OS: 'Windows 11 Pro', ...extra });
const httpError = (status: number, data?: unknown, headers?: Record<string, unknown>) => ({ isAxiosError: true, response: { status, data, headers } });

/** Route by url so the token grant and the data call can be scripted apart. */
function route(handlers: { token?: () => unknown; data: (config: any) => unknown }) {
  request.mockImplementation(async (config: any) => {
    if (String(config.url).includes('/oauth2/token')) return (handlers.token ?? (() => tokenResponse))();
    return handlers.data(config);
  });
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.clearAllMocks();
  request.mockReset();
  vi.mocked(axios.create).mockReturnValue({ request } as any);
});
afterEach(() => { vi.useRealTimers(); });

describe('Action1 client construction', () => {
  it.each(['https://app.evil.example', 'http://app.action1.com', 'https://app.action1.com/api/3.0',
    'https://action1.com', 'https://app.eu.action1.com.evil.example', '', 'mars'])('refuses the base URL %s', value => {
    expect(() => normalizeAction1Origin(value)).toThrow('region');
    expect(() => new Action1ApiClient({ region: value, clientId: 'id', clientSecret: 'secret' })).toThrow();
    expect(axios.create).not.toHaveBeenCalled();
  });
  it.each([['na', 'https://app.action1.com'], ['na-2', 'https://app.na-2.action1.com'], ['eu', 'https://app.eu.action1.com'],
    ['uk', 'https://app.uk.action1.com'], ['au', 'https://app.au.action1.com']])('maps region %s to %s with redirects disabled', (region, origin) => {
    const client = new Action1ApiClient({ region, clientId: 'id', clientSecret: 'secret' });
    expect(client.regionOrigin).toBe(origin);
    expect(axios.create).toHaveBeenCalledWith(expect.objectContaining({
      baseURL: `${origin}/api/3.0`, maxRedirects: 0, timeout: 30_000,
    }));
  });
  it.each([[100, 30], [1, 5], [20, 20], [Number.NaN, 20]])('clamps %s requests per minute to %s', (configured, expected) => {
    expect(new Action1Throttle(configured).requestsPerMinute).toBe(expected);
  });
});

/**
 * The deployment-level emulator override. It is read from the server
 * environment only, so no tenant value can reach it; with it unset the five
 * fixed https action1.com origins are the only reachable hosts, which the
 * refusal cases above pin.
 */
describe('ACTION1_API_BASE_URL override', () => {
  const previous = process.env.ACTION1_API_BASE_URL;
  afterEach(() => {
    if (previous === undefined) delete process.env.ACTION1_API_BASE_URL;
    else process.env.ACTION1_API_BASE_URL = previous;
  });

  it('with the variable unset, every non-region host is still refused', () => {
    delete process.env.ACTION1_API_BASE_URL;
    for (const value of ['http://127.0.0.1:4110', 'https://app.evil.example', 'http://app.action1.com', 'mars', '']) {
      expect(() => normalizeAction1Origin(value)).toThrow('region');
    }
    expect(normalizeAction1Origin('https://app.eu.action1.com')).toBe('https://app.eu.action1.com');
  });

  it('sends the token call and every API call to the override origin, plain http included', async () => {
    process.env.ACTION1_API_BASE_URL = 'http://127.0.0.1:4110/ignored/path';
    route({ data: () => page([]) });
    const client = new Action1ApiClient({ region: 'eu', clientId: 'id', clientSecret: 'secret' });
    expect(client.regionOrigin).toBe('http://127.0.0.1:4110');
    expect(axios.create).toHaveBeenCalledWith(expect.objectContaining({
      baseURL: 'http://127.0.0.1:4110/api/3.0', maxRedirects: 0,
    }));
    await settle(client.listOrganizations());
    expect(request.mock.calls.some(call => String(call[0].url).includes('/oauth2/token'))).toBe(true);
  });

  it('ignores a value that is not an http(s) URL rather than widening the allowlist', () => {
    for (const value of ['not a url', 'ftp://example.test', 'javascript:alert(1)']) {
      process.env.ACTION1_API_BASE_URL = value;
      expect(() => normalizeAction1Origin('http://127.0.0.1:4110')).toThrow('region');
    }
  });
});

describe('Action1 bearer token', () => {
  it('fetches one token for two sequential requests and a second after expiry', async () => {
    route({ data: () => page([]) });
    const client = makeClient();
    await settle(client.listOrganizations());
    await settle(client.listOrganizations());
    const tokenCalls = () => request.mock.calls.filter(call => String(call[0].url).includes('/oauth2/token')).length;
    expect(tokenCalls()).toBe(1);
    vi.setSystemTime(Date.now() + 3600_000);
    await settle(client.listOrganizations());
    expect(tokenCalls()).toBe(2);
  });
  it('posts the documented client-credentials grant and ignores the refresh token', async () => {
    route({ data: () => page([]) });
    await settle(makeClient().listOrganizations());
    const tokenCall = request.mock.calls.find(call => String(call[0].url).includes('/oauth2/token'))?.[0];
    expect(tokenCall).toMatchObject({ method: 'post', headers: { 'Content-Type': 'application/x-www-form-urlencoded' } });
    expect(String(tokenCall.data)).toContain(`client_secret=${CLIENT_SECRET}`);
    const dataCall = request.mock.calls.find(call => String(call[0].url).includes('/organizations'))?.[0];
    expect(dataCall.headers.Authorization).toBe(`Bearer ${TOKEN}`);
  });
  it('retries the token grant as JSON when the form body is rejected', async () => {
    let tokenAttempts = 0;
    route({
      token: () => { tokenAttempts++; if (tokenAttempts === 1) throw httpError(415); return tokenResponse; },
      data: () => page([]),
    });
    await settle(makeClient().listOrganizations());
    expect(tokenAttempts).toBe(2);
    const second = request.mock.calls.filter(call => String(call[0].url).includes('/oauth2/token'))[1][0];
    expect(second.headers['Content-Type']).toBe('application/json');
    expect(second.data).toMatchObject({ client_secret: CLIENT_SECRET });
  });
  it.each([401, 403])('reports rejected credentials on HTTP %s from the token grant', async status => {
    route({ token: () => { throw httpError(status, 'CUSTOMER-DATA'); }, data: () => page([]) });
    await expect(settle(makeClient().listOrganizations())).rejects.toThrow('rejected the client ID or secret');
  });
  it('drops only the failed token, refreshes once and retries the request once', async () => {
    let dataCalls = 0;
    route({ data: () => { dataCalls++; if (dataCalls === 1) throw httpError(401); return page([{ id: 'org-1', name: 'Synthetic' }]); } });
    const organizations = await settle(makeClient().listOrganizations());
    expect(organizations).toHaveLength(1);
    expect(dataCalls).toBe(2);
    expect(request.mock.calls.filter(call => String(call[0].url).includes('/oauth2/token'))).toHaveLength(2);
  });
  it('surfaces an authentication error on two consecutive 401s without looping', async () => {
    let dataCalls = 0;
    route({ data: () => { dataCalls++; throw httpError(401); } });
    await expect(settle(makeClient().listOrganizations())).rejects.toThrow('Action1 rejected the request');
    expect(dataCalls).toBe(2);
  });
  it('never puts the client secret, the token or the response body in a thrown error', async () => {
    route({ data: () => { throw { ...httpError(500, 'CUSTOMER-DATA'), config: { secret: CLIENT_SECRET } }; } });
    const error: Error = await settle(makeClient().listOrganizations()).then(
      () => { throw new Error('expected the request to fail'); }, (thrown: unknown) => thrown as Error);
    expect(error).toBeInstanceOf(Error);
    for (const probe of [CLIENT_SECRET, TOKEN, 'CUSTOMER-DATA']) {
      expect(error.message).not.toContain(probe);
      expect(JSON.stringify(error)).not.toContain(probe);
    }
  });
});

describe('Action1 rate limiting', () => {
  it('does not dispatch 25 queued requests within the first minute at 20 per minute', async () => {
    const throttle = new Action1Throttle(20);
    let released = 0;
    for (let index = 0; index < 25; index++) void throttle.acquire('background').then(() => { released++; });
    await vi.advanceTimersByTimeAsync(59_000);
    expect(released).toBeLessThanOrEqual(20);
    expect(released).toBeGreaterThan(0);
    await vi.runAllTimersAsync();
    expect(released).toBe(25);
  });
  it('dispatches an interactive request ahead of ten queued background requests', async () => {
    const throttle = new Action1Throttle(20);
    const order: string[] = [];
    for (let index = 0; index < 10; index++) void throttle.acquire('background').then(() => order.push(`background-${index}`));
    void throttle.acquire('interactive').then(() => order.push('interactive'));
    await vi.runAllTimersAsync();
    // The first slot was already handed out; the interactive call takes the next.
    expect(order[1]).toBe('interactive');
    expect(order).toHaveLength(11);
  });
  it.each([
    { body: { details: { retry_after: 30 } }, headers: undefined },
    { body: undefined, headers: { 'retry-after': '30' } },
  ])('waits for retry_after and then succeeds: %s', async ({ body, headers }) => {
    let dataCalls = 0;
    const times: number[] = [];
    route({ data: () => {
      dataCalls++; times.push(Date.now());
      if (dataCalls === 1) throw httpError(429, body, headers);
      return page([{ id: 'org-1', name: 'Synthetic' }]);
    } });
    expect(await settle(makeClient().listOrganizations())).toHaveLength(1);
    expect(dataCalls).toBe(2);
    expect(times[1] - times[0]).toBeGreaterThanOrEqual(30_000);
  });
  it('stops after the retry bound and surfaces a rate-limit error', async () => {
    let dataCalls = 0;
    route({ data: () => { dataCalls++; throw httpError(429, { details: { retry_after: 1 } }); } });
    await expect(settle(makeClient().listOrganizations())).rejects.toThrow('rate limited');
    expect(dataCalls).toBe(4);
  });
});

describe('Action1 paging', () => {
  const ids = (from: number, count: number) => Array.from({ length: count }, (_, index) => endpoint(`endpoint-${from + index}`));
  it('walks three pages and stops when next_page is empty', async () => {
    const pages = [
      { data: { items: ids(0, 100), total_items: 250, limit: 100, next_page: '/API/3.0/endpoints/managed/all?from=100' } },
      { data: { items: ids(100, 100), total_items: 250, limit: 100, next_page: '/API/3.0/endpoints/managed/all?from=200' } },
      { data: { items: ids(200, 50), total_items: 250, limit: 100, next_page: '' } },
    ];
    let index = 0;
    route({ data: () => pages[index++] });
    const endpoints = await settle(makeClient().listEndpoints('all'));
    expect(endpoints).toHaveLength(250);
    expect(index).toBe(3);
    const walk = request.mock.calls.filter(call => String(call[0].url).includes('/endpoints/managed/all'));
    expect(walk.map(call => call[0].params.from)).toEqual([0, 100, 200]);
  });
  /** Action1's real maximum `limit` is undocumented. A server that serves 40
   * when 100 was asked for must still be walked in full: `from` advances by
   * what arrived, not by the requested page size. */
  it('walks a server that serves fewer items than the requested limit', async () => {
    const pages = [
      { data: { items: ids(0, 40), total_items: 100, limit: 40, next_page: '/API/3.0/endpoints/managed/all?from=40' } },
      { data: { items: ids(40, 40), total_items: 100, limit: 40, next_page: '/API/3.0/endpoints/managed/all?from=80' } },
      { data: { items: ids(80, 20), total_items: 100, limit: 40, next_page: '' } },
    ];
    let index = 0;
    route({ data: () => pages[index++] });
    const endpoints = await settle(makeClient().listEndpoints('all'));
    expect(endpoints).toHaveLength(100);
    const walk = request.mock.calls.filter(call => String(call[0].url).includes('/endpoints/managed/all'));
    expect(walk.map(call => call[0].params.from)).toEqual([0, 40, 80]);
  });
  /**
   * What a request-bound "Sync endpoints now" costs on the biggest estate the
   * PRD budgets for: ten listing pages plus the inline software cap. The
   * uncapped rotation of 50 would be 150 seconds of software calls on its own,
   * which is why the manual path passes ACTION1_INLINE_SOFTWARE_LIMIT.
   */
  it('keeps a 1,000-endpoint listing plus the inline software cap inside a minute at the default rate', async () => {
    let pageIndex = 0;
    route({ data: (config: any) => {
      if (String(config.url).includes('/installed-software')) return page([{ Name: 'Synthetic App' }]);
      const from = pageIndex++ * 100;
      return { data: { items: ids(from, 100), total_items: 1000, limit: 100,
        next_page: from + 100 < 1000 ? `/API/3.0/endpoints/managed/all?from=${from + 100}` : '' } };
    } });
    const client = new Action1ApiClient({
      region: 'na', clientId: 'synthetic-client-id', clientSecret: CLIENT_SECRET,
      requestsPerMinute: ACTION1_REQUESTS_PER_MINUTE_DEFAULT,
    });
    const started = Date.now();
    const endpoints = await settle((async () => {
      const listed = await client.listEndpoints('all');
      for (let index = 0; index < ACTION1_INLINE_SOFTWARE_LIMIT; index++) {
        await client.getInstalledSoftware('org-1', `endpoint-${index}`);
      }
      return listed;
    })());
    expect(endpoints).toHaveLength(1000);
    expect(Date.now() - started).toBeLessThan(60_000);
  });
  it('stops on an empty page rather than paging forever', async () => {
    const pages = [
      { data: { items: ids(0, 40), limit: 100, next_page: 'next' } },
      { data: { items: [], limit: 100, next_page: 'next' } },
    ];
    let index = 0;
    route({ data: () => pages[Math.min(index++, 1)] });
    expect(await settle(makeClient().listEndpoints('all'))).toHaveLength(40);
    expect(index).toBe(2);
  });
  it('rejects a walk whose total_items changes between pages', async () => {
    const pages = [
      { data: { items: ids(0, 100), total_items: 200, limit: 100, next_page: 'next' } },
      { data: { items: ids(100, 100), total_items: 300, limit: 100, next_page: 'next' } },
    ];
    let index = 0;
    route({ data: () => pages[index++] });
    await expect(settle(makeClient().listEndpoints('all'))).rejects.toThrow('changed its item count');
  });
  it('rejects a walk containing a repeated endpoint id', async () => {
    const pages = [
      { data: { items: ids(0, 100), total_items: 200, limit: 100, next_page: 'next' } },
      { data: { items: [endpoint('endpoint-0'), ...ids(101, 99)], total_items: 200, limit: 100, next_page: '' } },
    ];
    let index = 0;
    route({ data: () => pages[index++] });
    await expect(settle(makeClient().listEndpoints('all'))).rejects.toThrow('repeated an item');
  });
  it('rejects a walk whose page fails to parse', async () => {
    route({ data: () => ({ data: { items: [{ name: 'no id' }], total_items: 1, limit: 100 } }) });
    await expect(settle(makeClient().listEndpoints('all'))).rejects.toThrow('could not read');
  });
  it('rejects a short last page that does not add up to total_items', async () => {
    route({ data: () => ({ data: { items: ids(0, 10), total_items: 250, limit: 100, next_page: '' } }) });
    await expect(settle(makeClient().listEndpoints('all'))).rejects.toThrow('incomplete listing');
  });
  it('requests the count fields only when asked', async () => {
    route({ data: () => page([]) });
    const client = makeClient();
    await settle(client.listEndpoints('all', { includePatchCounts: true }));
    expect(request.mock.lastCall![0].params).toMatchObject({ fields: '*' });
    await settle(client.listEndpoints('all'));
    expect(request.mock.lastCall![0].params.fields).toBeUndefined();
  });
  it('asks for a single organization on a connection test', async () => {
    route({ data: () => page([{ id: 'org-1', name: 'Synthetic' }]) });
    expect(await settle(makeClient().listOrganizations({ limit: 1, priority: 'interactive' }))).toHaveLength(1);
    expect(request.mock.lastCall![0].params).toMatchObject({ from: 0, limit: 1 });
  });
  it.each(['../../etc/passwd', 'org 1/../all', '', 'org;id', 'all'])('refuses the unsafe organization identifier %s', async value => {
    route({ data: () => page([]) });
    await expect(settle(makeClient().getEndpoint(value, 'endpoint-1'))).rejects.toThrow('identifier');
    expect(request).not.toHaveBeenCalled();
  });
});

describe('Action1 endpoint contract', () => {
  it.each([['Yes', true], ['yes', true], ['No', false], ['no', false], [true, true], [false, false]])('parses reboot_required %s', (input, expected) => {
    const parsed = action1EndpointSchema.parse({ id: 'endpoint-1', reboot_required: input });
    expect(parsed.reboot_required).toBe(expected);
  });
  it('drops unknown fields and unusable optional values without losing the endpoint', () => {
    const parsed = action1EndpointSchema.parse({
      id: 'endpoint-1', name: 'PC-1', self: '/API/3.0/endpoints/managed/org-1/endpoint-1',
      subscription_status: 'Active', AD_security_groups: ['Domain Users'], serial: '',
      missing_updates: { critical: '3', other: 1 },
    });
    expect(parsed).toMatchObject({ id: 'endpoint-1', name: 'PC-1', missing_updates: { critical: 3, other: 1 } });
    expect(parsed.serial).toBeUndefined();
    expect(JSON.stringify(parsed)).not.toMatch(/AD_security_groups|subscription_status|self/);
  });
});

describe('Action1 remote sessions', () => {
  it('starts a session with connection_type assistance and reads it back', async () => {
    route({ data: (config: any) => config.method === 'post'
      ? { data: { id: 'session-1', connected: 'no' } }
      : { data: { id: 'session-1', connected: 'yes', remote_session: 'https://remote.action1.com/remote?id=a~b~c' } } });
    const client = makeClient();
    const started = await settle(client.startRemoteSession('org-1', 'endpoint-1'));
    expect(started).toMatchObject({ id: 'session-1', connected: false });
    expect(request.mock.lastCall![0]).toMatchObject({
      method: 'post', url: '/endpoints/managed/org-1/endpoint-1/remote-sessions', data: { connection_type: 'assistance' },
    });
    const polled = await settle(client.getRemoteSession('org-1', 'endpoint-1', 'session-1'));
    expect(polled).toMatchObject({ connected: true, remote_session: 'https://remote.action1.com/remote?id=a~b~c' });
  });
});
