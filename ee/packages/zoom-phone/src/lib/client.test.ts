import { afterEach, expect, it, vi } from 'vitest';
import { fetchPublicBytes, ResponseTooLargeError } from '@alga-psa/core/net/safeFetch';
import { maxMediaBytes, ZoomPhoneClient } from './client';

vi.mock('@alga-psa/core/net/safeFetch', async importActual => {
  const actual = await importActual<typeof import('@alga-psa/core/net/safeFetch')>();
  return { ...actual, fetchPublicBytes: vi.fn(actual.fetchPublicBytes) };
});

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

const redirect = (location?: string) => new Response(null, { status: 302, headers: location ? { location } : {} });

function downloader(id: string, respond: (url: string) => Response) {
  const fetcher = vi.fn(async (url: string, init: RequestInit) => {
    if (url.endsWith('/oauth/token')) return Response.json({ access_token: id });
    expect(new URL(url).hostname).toMatch(/zoom\.us$/);
    expect(new Headers(init.headers).get('authorization')).toBe('Bearer ' + id);
    return respond(url);
  });
  vi.stubGlobal('fetch', fetcher);
  return { fetcher, client: new ZoomPhoneClient({ accountId: id, clientId: 'id', clientSecret: 'secret' }) };
}

it('follows Zoom redirects and drops the token outside Zoom', async () => {
  vi.mocked(fetchPublicBytes).mockClear();
  const { client } = downloader('follow', url => url.endsWith('/stored') ? new Response('audio')
    : redirect(url.endsWith('/relative') ? '/stored' : 'https://files.example.org/signed?key=1'));
  expect((await client.download('https://api.zoom.us/relative')).toString()).toBe('audio');
  expect(fetchPublicBytes).not.toHaveBeenCalled();
  vi.mocked(fetchPublicBytes).mockResolvedValueOnce({ bytes: Buffer.from('stored'), contentType: '', finalUrl: '' });
  expect((await client.download('https://zoom.us/external')).toString()).toBe('stored');
  expect(fetchPublicBytes).toHaveBeenCalledTimes(1);
  const [url, options] = vi.mocked(fetchPublicBytes).mock.calls[0];
  expect(url).toBe('https://files.example.org/signed?key=1');
  expect(JSON.stringify(options)).not.toContain('follow');
});

it.each([
  ['a private address', 'https://127.0.0.1/secret'],
  ['plain HTTP', 'http://files.example.org/audio'],
  ['embedded credentials', 'https://user:pass@zoom.us/audio'],
  ['no destination', undefined],
])('refuses a redirect to %s', async (name, location) => {
  const { client, fetcher } = downloader('refuse ' + name, () => redirect(location));
  await expect(client.download('https://zoom.us/audio')).rejects.toThrow();
  expect(fetcher).toHaveBeenCalledTimes(2);
});

it('stops redirect loops and refuses a sign-in page', async () => {
  const loop = downloader('loop', () => redirect('https://zoom.us/audio'));
  await expect(loop.client.download('https://zoom.us/audio')).rejects.toThrow('requestFailed');
  expect(loop.fetcher).toHaveBeenCalledTimes(5);
  const page = downloader('page', () => new Response('<html>', { headers: { 'content-type': 'text/html; charset=utf-8' } }));
  await expect(page.client.download('https://zoom.us/audio')).rejects.toThrow('requestFailed');
});

it('caps direct and redirected downloads alike', async () => {
  const cancel = vi.fn();
  const chunk = new Uint8Array(64 * 1024 * 1024);
  let sent = 0;
  const pull = vi.fn((controller: ReadableStreamDefaultController) => { sent++; controller.enqueue(chunk); });
  const endless = (length?: number) => new Response(new ReadableStream({ pull, cancel }, { highWaterMark: 0 }), {
    headers: length ? { 'content-length': String(length) } : {},
  });

  // A declared oversize is refused before any of the body is read.
  const declared = downloader('declared', () => endless(maxMediaBytes + 1));
  await expect(declared.client.download('https://zoom.us/audio')).rejects.toThrow('fileTooLarge');
  expect(pull).not.toHaveBeenCalled();
  expect(cancel).toHaveBeenCalledTimes(1);

  // Without a length, or with a false one, reading stops just past the cap.
  for (const length of [undefined, 10]) {
    sent = 0;
    const { client } = downloader('undeclared' + length, () => endless(length));
    await expect(client.download('https://zoom.us/audio')).rejects.toThrow('fileTooLarge');
    expect(sent).toBe(Math.floor(maxMediaBytes / chunk.byteLength) + 1);
  }
  expect(cancel).toHaveBeenCalledTimes(3);

  vi.mocked(fetchPublicBytes).mockRejectedValueOnce(new ResponseTooLargeError(maxMediaBytes));
  const stored = downloader('stored', () => redirect('https://files.example.org/audio'));
  await expect(stored.client.download('https://zoom.us/audio')).rejects.toThrow('fileTooLarge');
  expect(vi.mocked(fetchPublicBytes).mock.lastCall?.[1]?.maxBytes).toBe(maxMediaBytes);
});
