import { describe, expect, it, vi } from 'vitest';
import { AvataxClient, avataxClientHeader, encodeAvataxCode, type AvataxClientOptions, type AvataxLogEntry } from '../src/lib/client';
import { resolveAvataxBaseUrl } from '../src/lib/contracts';

const KEY = 'secret-license-key';
function harness(answer: () => Response | Promise<Response>, options: Partial<AvataxClientOptions> = {}) {
  const fetchFn = vi.fn(async (_url: URL | RequestInfo, _init?: RequestInit) => answer());
  const logs: AvataxLogEntry[] = [];
  const client = new AvataxClient({
    accountId: '1', licenseKey: KEY, environment: 'sandbox', appVersion: '1.2.3', baseUrl: 'https://sandbox-rest.avatax.com',
    fetch: fetchFn as unknown as typeof fetch, onLog: (entry) => logs.push(entry), ...options,
  });
  return { client, fetchFn, logs };
}
const json = (body: unknown, status = 200, headers: Record<string, string> = {}) => () => new Response(JSON.stringify(body), { status, headers });
const input = { code: 'INV-1', companyCode: 'DEFAULT', date: '2026-06-26', customerCode: 'C', lines: [{ number: '1', amount: 1 }] };

describe('requests', () => {
  it('picks the host from the environment, unless the deployment overrides it', () => {
    expect(resolveAvataxBaseUrl('sandbox', undefined)).toBe('https://sandbox-rest.avatax.com');
    expect(resolveAvataxBaseUrl('production', '')).toBe('https://rest.avatax.com');
    expect(resolveAvataxBaseUrl('production', 'http://localhost:4160/')).toBe('http://localhost:4160');
  });

  it('signs in with the account ID and license key, names itself, and follows no redirect', async () => {
    const { client, fetchFn } = harness(json({ authenticated: true }));
    await client.testConnection();
    const [url, init] = fetchFn.mock.calls[0];
    expect(String(url)).toBe('https://sandbox-rest.avatax.com/api/v2/utilities/ping');
    expect(init).toMatchObject({ redirect: 'manual', headers: { authorization: `Basic ${btoa(`1:${KEY}`)}`, 'x-avalara-client': 'AlgaPSA; 1.2.3; AlgaPSA AvaTax; 1.2.3; server' } });
  });

  it('keeps separators and control characters out of the client header', () => {
    expect(avataxClientHeader('1;2', 'a\r\nb')).toBe('AlgaPSA; 1 2; AlgaPSA AvaTax; 1 2; a  b');
  });

  it('escapes codes the way Avalara documents', () => {
    expect(encodeAvataxCode('A/B+C?D%E#F G')).toBe('A_-ava2f-_B_-ava2b-_C_-ava3f-_D_-ava25-_E_-ava23-_F%20G');
  });
});

describe('failures', () => {
  it('reports a timeout on a write as ambiguous', async () => {
    const { client } = harness(() => new Promise<Response>(() => {}), {
      timeoutMs: 20,
      fetch: ((_url: unknown, init: RequestInit) => new Promise((_resolve, reject) => {
        init.signal!.addEventListener('abort', () => reject(init.signal!.reason));
      })) as unknown as typeof fetch,
    });
    await expect(client.createOrAdjust(input)).rejects.toMatchObject({ code: 'timeout', retryable: true, ambiguous: true });
    await expect(client.estimate(input)).rejects.toMatchObject({ code: 'timeout', retryable: true, ambiguous: false });
  });

  it('reads Retry-After from a 429', async () => {
    const { client } = harness(json({}, 429, { 'retry-after': '7' }));
    await expect(client.estimate(input)).rejects.toMatchObject({ code: 'rate_limited', retryable: true, options: { retryAfterMs: 7000 } });
  });

  it('refuses an answer without the tax amount, HTML, and a redirect', async () => {
    await expect(harness(json({ code: 'x', type: 'SalesOrder', status: 'Temporary', totalAmount: 1 })).client.estimate(input)).rejects.toMatchObject({ code: 'bad_response' });
    await expect(harness(() => new Response('<html>')).client.estimate(input)).rejects.toMatchObject({ code: 'bad_response' });
    await expect(harness(() => new Response(null, { status: 302, headers: { location: 'https://example.com' } })).client.estimate(input)).rejects.toMatchObject({ status: 302 });
  });

  it('never shows the license key in an error or a log entry', async () => {
    const { client, logs } = harness(json({ error: { code: 'AuthenticationException', message: `Bad key ${KEY}` } }, 401));
    const error = await client.listCompanies().catch((caught: Error) => caught);
    expect((error as Error).message).toBe('Bad key ***');
    expect(logs).toHaveLength(1);
    expect(logs[0]).toMatchObject({ method: 'GET', path: '/companies', status: 401, errorCode: 'unauthorized', vendorCode: 'AuthenticationException' });
    expect(JSON.stringify(logs)).not.toContain(KEY);
    expect(JSON.stringify(logs)).not.toContain(btoa(`1:${KEY}`));
  });
});
