import { afterEach, expect, it, vi } from 'vitest';
import { ZoomPhoneClient } from './client';

afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); });

it('T004 caches tokens through pagination, refreshes on expiry and retries a 401 once', async () => {
  vi.useFakeTimers();
  let grants = 0;
  const fetcher = vi.fn(async (url: string, init: RequestInit) => {
    const auth = new Headers(init.headers).get('authorization');
    if (url.endsWith('/oauth/token')) {
      expect(auth).toBe('Basic aWQ6c2VjcmV0');
      expect(String(init.body)).toBe('grant_type=account_credentials&account_id=a');
      return Response.json({ access_token: String(++grants), expires_in: 3600 });
    }
    expect(auth).toBe('Bearer ' + grants);
    if (grants === 2) return new Response(null, { status: 401 });
    return Response.json({ users: [{ extension_number: grants }], next_page_token: url.includes('next_page_token') ? '' : 'more' });
  });
  vi.stubGlobal('fetch', fetcher);
  const client = new ZoomPhoneClient({ accountId: 'a', clientId: 'id', clientSecret: 'secret' });
  expect(await client.users()).toHaveLength(2);
  expect(grants).toBe(1);
  vi.advanceTimersByTime(3600000);
  await client.callElement('element');
  expect(grants).toBe(3);
  await expect(client.download('https://zoom.us.example.org/audio')).rejects.toThrow();
});

it('classifies missing scopes and credential failure separately', async () => {
  const client = new ZoomPhoneClient({ accountId: 'b', clientId: 'id', clientSecret: 'secret' });
  vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(new Response(null, { status: 400 }))
    .mockResolvedValueOnce(Response.json({ access_token: 'token' }))
    .mockResolvedValueOnce(Response.json({ code: 4711 }, { status: 400 })));
  await expect(client.testConnection()).rejects.toThrow('badCredentials');
  await expect(client.testConnection()).rejects.toThrow('missingScopes');
});

it('backs off on rate limiting and stops after three retries', async () => {
  const fetcher = vi.fn().mockResolvedValueOnce(Response.json({ access_token: 'limited' }))
    .mockImplementation(async () => new Response(null, { status: 429, headers: { 'retry-after': '0.001' } }));
  vi.stubGlobal('fetch', fetcher);
  const client = new ZoomPhoneClient({ accountId: 'limited', clientId: 'id', clientSecret: 'secret' });
  await expect(client.users()).rejects.toThrow('requestFailed');
  expect(fetcher).toHaveBeenCalledTimes(5);
});
