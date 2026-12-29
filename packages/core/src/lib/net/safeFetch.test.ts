import { describe, expect, it, vi } from 'vitest';
import {
  UnsafeUrlError,
  assertPublicHttpsUrl,
  assertPublicUrl,
  fetchPublicBytes,
  isPublicAddress,
  postSafeOutboundForm,
  type SafeRequestFn,
  type SafeResponse,
} from './safeFetch';

const PNG = Buffer.from('89504e470d0a1a0a', 'hex');

function response(over: Partial<SafeResponse> & { chunks?: Buffer[] } = {}): SafeResponse {
  const chunks = over.chunks ?? [PNG];
  return {
    status: 200,
    headers: { 'content-type': 'image/png' },
    body: (async function* () {
      for (const c of chunks) yield c;
    })(),
    destroy: () => undefined,
    ...over,
  };
}

const publicLookup = async () => [{ address: '93.184.216.34', family: 4 }];

describe('isPublicAddress / literal address table', () => {
  const blocked = [
    '127.0.0.1',
    '10.0.0.1',
    '172.16.0.1',
    '172.31.255.255',
    '192.168.1.1',
    '192.0.0.0',
    '192.0.0.255',
    '192.0.2.0',
    '192.0.2.255',
    '169.254.169.254',
    '100.64.0.1',
    '0.0.0.0',
    '255.255.255.255',
    '224.0.0.1',
    '::1',
    '::',
    'fc00::1',
    'fd12:3456::1',
    'fe80::1',
    'ff02::1',
    '::ffff:127.0.0.1',
    '::ffff:7f00:1',
    '::ffff:169.254.169.254',
    '::ffff:10.0.0.1',
    '64:ff9b::7f00:1',
    '2002:7f00:1::1',
    'not-an-ip',
  ];
  it.each(blocked)('%s is not public', (ip) => {
    expect(isPublicAddress(ip)).toBe(false);
  });

  it.each([
    '8.8.8.8',
    '93.184.216.34',
    '172.32.0.1',
    '100.128.0.1',
    '192.0.1.0',
    '192.0.1.255',
    '192.0.3.0',
    '192.0.255.255',
    '2606:4700:4700::1111',
    '::ffff:8.8.8.8',
  ])(
    '%s is public',
    (ip) => {
      expect(isPublicAddress(ip)).toBe(true);
    }
  );

  it.each([...blocked.filter((b) => b !== 'not-an-ip'), '2130706433'])(
    'fetch of http://%s/ is refused before any connect',
    async (ip) => {
      const request = vi.fn();
      const host = ip.includes(':') ? `[${ip}]` : ip;
      await expect(fetchPublicBytes(`http://${host}/x.png`, { request })).rejects.toBeInstanceOf(UnsafeUrlError);
      expect(request).not.toHaveBeenCalled();
    }
  );

  it('rejects non-http schemes and embedded credentials', async () => {
    await expect(assertPublicUrl('file:///etc/passwd')).rejects.toBeInstanceOf(UnsafeUrlError);
    await expect(assertPublicUrl('ftp://example.com/x')).rejects.toBeInstanceOf(UnsafeUrlError);
    await expect(
      assertPublicUrl('http://user:pw@example.com/x', { lookup: publicLookup })
    ).rejects.toBeInstanceOf(UnsafeUrlError);
  });
});

describe('fetchPublicBytes', () => {
  it('fetches a hostname that resolves to a public address', async () => {
    const request = vi.fn<SafeRequestFn>(async () => response());
    const result = await fetchPublicBytes('https://img.example.com/a.png', { lookup: publicLookup, request });
    expect(result.bytes.equals(PNG)).toBe(true);
    expect(result.contentType).toBe('image/png');
    expect(request).toHaveBeenCalledTimes(1);
    expect(request.mock.calls[0][0].address).toBe('93.184.216.34');
  });

  it('refuses a hostname with mixed public and private answers', async () => {
    const request = vi.fn();
    const lookup = async () => [
      { address: '93.184.216.34', family: 4 },
      { address: '10.0.0.5', family: 4 },
    ];
    await expect(fetchPublicBytes('https://mixed.example.com/a.png', { lookup, request })).rejects.toBeInstanceOf(
      UnsafeUrlError
    );
    expect(request).not.toHaveBeenCalled();
  });

  it('refuses mixed DNS answers when one address is in reserved 192.0.2.0/24', async () => {
    const request = vi.fn();
    const lookup = async () => [
      { address: '192.0.1.1', family: 4 },
      { address: '192.0.2.1', family: 4 },
    ];
    await expect(fetchPublicBytes('https://mixed.example.com/a.png', { lookup, request }))
      .rejects.toBeInstanceOf(UnsafeUrlError);
    expect(request).not.toHaveBeenCalled();
  });

  it('refuses localhost-style names resolving to loopback', async () => {
    const request = vi.fn();
    const lookup = async () => [{ address: '127.0.0.1', family: 4 }];
    await expect(fetchPublicBytes('http://localhost/a.png', { lookup, request })).rejects.toBeInstanceOf(
      UnsafeUrlError
    );
    expect(request).not.toHaveBeenCalled();
  });

  it('refuses a redirect from a public URL to 127.0.0.1 before connecting to it', async () => {
    const request = vi.fn<SafeRequestFn>(async () =>
      response({ status: 302, headers: { location: 'http://127.0.0.1:8080/secret' } })
    );
    await expect(
      fetchPublicBytes('https://img.example.com/a.png', { lookup: publicLookup, request })
    ).rejects.toBeInstanceOf(UnsafeUrlError);
    expect(request).toHaveBeenCalledTimes(1);
    expect(request.mock.calls.every(([r]) => r.url.hostname !== '127.0.0.1')).toBe(true);
  });

  it('validates a redirect to a hostname that resolves privately', async () => {
    const lookup = vi.fn(async (host: string) =>
      host === 'internal.example.com'
        ? [{ address: '192.168.0.9', family: 4 }]
        : [{ address: '93.184.216.34', family: 4 }]
    );
    const request = vi.fn<SafeRequestFn>(async () =>
      response({ status: 301, headers: { location: 'https://internal.example.com/x' } })
    );
    await expect(fetchPublicBytes('https://img.example.com/a.png', { lookup, request })).rejects.toBeInstanceOf(
      UnsafeUrlError
    );
    expect(request).toHaveBeenCalledTimes(1);
  });

  it('follows a public redirect and stops after 3 redirects', async () => {
    let n = 0;
    const request = vi.fn<SafeRequestFn>(async () =>
      response({ status: 302, headers: { location: `/hop${++n}` } })
    );
    await expect(
      fetchPublicBytes('https://img.example.com/a.png', { lookup: publicLookup, request })
    ).rejects.toThrow(/redirect/i);
    expect(request).toHaveBeenCalledTimes(4);

    const ok = vi
      .fn<SafeRequestFn>()
      .mockResolvedValueOnce(response({ status: 302, headers: { location: '/b.png' } }))
      .mockResolvedValueOnce(response());
    const result = await fetchPublicBytes('https://img.example.com/a.png', { lookup: publicLookup, request: ok });
    expect(result.finalUrl).toBe('https://img.example.com/b.png');
  });

  it('aborts a body over maxBytes', async () => {
    const destroy = vi.fn();
    const request: SafeRequestFn = async () =>
      response({ chunks: [Buffer.alloc(600), Buffer.alloc(600)], destroy });
    await expect(
      fetchPublicBytes('https://img.example.com/a.png', { lookup: publicLookup, request, maxBytes: 1000 })
    ).rejects.toThrow(/exceeds/);
    expect(destroy).toHaveBeenCalled();
  });

  it('refuses text/html for inlining', async () => {
    const request: SafeRequestFn = async () => response({ headers: { 'content-type': 'text/html; charset=utf-8' } });
    await expect(
      fetchPublicBytes('https://img.example.com/a.png', { lookup: publicLookup, request })
    ).rejects.toBeInstanceOf(UnsafeUrlError);
  });

  it('pins the connection: a second DNS answer is never used (rebinding)', async () => {
    const lookup = vi
      .fn<(h: string) => Promise<{ address: string; family: number }[]>>()
      .mockResolvedValueOnce([{ address: '93.184.216.34', family: 4 }])
      .mockResolvedValue([{ address: '127.0.0.1', family: 4 }]);
    const request = vi.fn<SafeRequestFn>(async () => response());
    await fetchPublicBytes('https://rebind.example.com/a.png', { lookup, request });
    expect(lookup).toHaveBeenCalledTimes(1);
    expect(request).toHaveBeenCalledTimes(1);
    expect(request.mock.calls[0][0].address).toBe('93.184.216.34');
  });
});

describe('postSafeOutboundForm', () => {
  const body = new URLSearchParams({ refresh_token: 'refresh-secret', client_secret: 'client-secret' });

  it('posts a form only to the validated, pinned HTTPS destination', async () => {
    const request = vi.fn<SafeRequestFn>(async () => response({
      chunks: [Buffer.from(JSON.stringify({ access_token: 'fresh-token', expires_in: 3600 }))],
    }));
    const result = await postSafeOutboundForm<{ access_token: string }>(
      'https://idp.example.test/oauth/token',
      body,
      { lookup: publicLookup, request },
    );

    expect(result.data.access_token).toBe('fresh-token');
    expect(request).toHaveBeenCalledTimes(1);
    expect(request.mock.calls[0][0]).toMatchObject({
      address: '93.184.216.34', family: 4, method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: body.toString(),
    });
  });

  it('pins credential-bearing form posts to the single public DNS answer it validated', async () => {
    const lookup = vi
      .fn<(hostname: string) => Promise<{ address: string; family: number }[]>>()
      .mockResolvedValueOnce([{ address: '93.184.216.34', family: 4 }])
      .mockResolvedValue([{ address: '127.0.0.1', family: 4 }]);
    const request = vi.fn<SafeRequestFn>(async () => response({
      chunks: [Buffer.from(JSON.stringify({ access_token: 'fresh-token' }))],
    }));

    const result = await postSafeOutboundForm<{ access_token: string }>(
      'https://rebind.example.test/token',
      body,
      { lookup, request },
    );

    expect(result.data.access_token).toBe('fresh-token');
    expect(lookup).toHaveBeenCalledTimes(1);
    expect(request).toHaveBeenCalledTimes(1);
    expect(request.mock.calls[0][0]).toMatchObject({ address: '93.184.216.34', method: 'POST' });
  });

  it.each([
    'http://idp.example.test/token',
    'https://127.0.0.1/token',
    'https://169.254.169.254/latest/token',
    'https://192.0.0.8/token',
  ])('refuses unsafe destinations before sending credentials to %s', async (url) => {
    const request = vi.fn<SafeRequestFn>(async () => response());
    await expect(postSafeOutboundForm(url, body, { lookup: publicLookup, request }))
      .rejects.toBeInstanceOf(UnsafeUrlError);
    expect(request).not.toHaveBeenCalled();
  });

  it('allows a public 192.0/16 destination for mailbox token renewal and withholds credentials from a reserved one', async () => {
    const body = new URLSearchParams({ grant_type: 'refresh_token', refresh_token: 'mailbox-refresh-secret' });
    const request = vi.fn<SafeRequestFn>(async () => response({
      chunks: [Buffer.from(JSON.stringify({ access_token: 'renewed-access-token' }))],
    }));
    const lookup = async () => [{ address: '192.0.1.25', family: 4 }];

    const result = await postSafeOutboundForm<{ access_token: string }>(
      'https://idp.example.test/token',
      body,
      { lookup, request },
    );

    expect(result.data.access_token).toBe('renewed-access-token');
    expect(request).toHaveBeenCalledTimes(1);
    expect(request.mock.calls[0][0]).toMatchObject({
      address: '192.0.1.25',
      method: 'POST',
      body: body.toString(),
    });

    const unsafeRequest = vi.fn<SafeRequestFn>(async () => response());
    await expect(postSafeOutboundForm('https://192.0.2.255/token', body, { request: unsafeRequest }))
      .rejects.toBeInstanceOf(UnsafeUrlError);
    expect(unsafeRequest).not.toHaveBeenCalled();
  });

  it('rejects private DNS answers before sending credentials', async () => {
    const request = vi.fn<SafeRequestFn>(async () => response());
    const lookup = async () => [
      { address: '93.184.216.34', family: 4 },
      { address: '10.0.0.7', family: 4 },
    ];
    await expect(postSafeOutboundForm('https://idp.example.test/token', body, { lookup, request }))
      .rejects.toBeInstanceOf(UnsafeUrlError);
    expect(request).not.toHaveBeenCalled();
  });

  it('does not follow redirects and does not leak response details through errors', async () => {
    const destroy = vi.fn();
    const request = vi.fn<SafeRequestFn>(async () => response({
      status: 302,
      headers: { location: 'https://127.0.0.1/steal' },
      destroy,
    }));
    await expect(postSafeOutboundForm('https://idp.example.test/token', body, { lookup: publicLookup, request }))
      .rejects.toBeInstanceOf(UnsafeUrlError);
    expect(request).toHaveBeenCalledTimes(1);
    expect(destroy).toHaveBeenCalledTimes(1);
  });

  it('sanitizes unsuccessful token responses', async () => {
    const request = vi.fn<SafeRequestFn>(async () => response({
      status: 400,
      chunks: [Buffer.from('client_secret=do-not-surface')],
    }));
    await expect(postSafeOutboundForm('https://idp.example.test/token', body, { lookup: publicLookup, request }))
      .rejects.toThrow('Outbound token request failed with HTTP 400');
  });

  it('requires a publicly resolvable HTTPS URL before reading any form response', async () => {
    await expect(assertPublicHttpsUrl('http://idp.example.test/token', { lookup: publicLookup }))
      .rejects.toBeInstanceOf(UnsafeUrlError);
  });
});

describe('render image response limits', () => {
  it.each(['text/html', 'application/json', 'image/svg+xml'])('refuses %s under the raster image policy', async (contentType) => {
    const destroy = vi.fn();
    await expect(fetchPublicBytes('https://assets.example/image', {
      allowedContentTypes: ['image/png', 'image/jpeg', 'image/gif', 'image/webp'],
      lookup: publicLookup,
      request: async () => response({ headers: { 'content-type': contentType }, destroy }),
    })).rejects.toThrow(/Content type not allowed/);
    expect(destroy).toHaveBeenCalledOnce();
  });

  it.each(['169.254.10.1', '169.254.169.254', '[fd00:ec2::254]'])('blocks private rendering targets before transport', async (host) => {
    const request = vi.fn(async () => response());
    await expect(fetchPublicBytes(`http://${host}/image`, { request })).rejects.toBeInstanceOf(UnsafeUrlError);
    expect(request).not.toHaveBeenCalled();
  });

  it('charges a streamed over-limit response and aborts the body', async () => {
    const destroy = vi.fn();
    const onDownload = vi.fn();
    await expect(fetchPublicBytes('https://assets.example/image', {
      lookup: publicLookup, maxBytes: 8, onDownload,
      request: async () => response({ destroy, chunks: [PNG, PNG] }),
    })).rejects.toThrow(/exceeds 8 bytes/);
    expect(onDownload.mock.calls).toEqual([[8], [8]]);
    expect(destroy).toHaveBeenCalledOnce();
  });
});

it.each(['127.0.0.1', '10.1.2.3', '169.254.10.1', '169.254.169.254', '[fd00:ec2::254]'])(
  'rechecks the public network policy before following a redirect to %s',
  async (host) => {
    const request = vi.fn<SafeRequestFn>()
      .mockResolvedValueOnce(response({ status: 302, headers: { location: 'https://assets.example/second' } }))
      .mockResolvedValueOnce(response({ status: 302, headers: { location: `http://${host}/sample.png` } }));
    await expect(fetchPublicBytes('https://assets.example/first', { request, lookup: publicLookup }))
      .rejects.toBeInstanceOf(UnsafeUrlError);
    expect(request).toHaveBeenCalledTimes(2);
  },
);

describe('public byte acquisition cancellation', () => {
  it('destroys a late response without reading its body', async () => {
    let release!: (response: Awaited<ReturnType<SafeRequestFn>>) => void;
    const request = vi.fn<SafeRequestFn>(() => new Promise((resolve) => { release = resolve; }));
    const controller = new AbortController();
    const pending = fetchPublicBytes('https://93.184.216.34/image', { request, signal: controller.signal });
    await vi.waitFor(() => expect(request).toHaveBeenCalledOnce());
    controller.abort();
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    const destroy = vi.fn();
    const next = vi.fn();
    release({ status: 200, headers: { 'content-type': 'image/png' }, body: {
      [Symbol.asyncIterator]: () => ({ next }),
    }, destroy });
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(destroy).toHaveBeenCalledOnce();
    expect(next).not.toHaveBeenCalled();
  });

  it('stops a stalled read, destroys the body and ignores late bytes', async () => {
    let release!: (value: IteratorResult<Uint8Array>) => void;
    const next = vi.fn(() => new Promise<IteratorResult<Uint8Array>>((resolve) => { release = resolve; }));
    const close = vi.fn(async () => ({ done: true as const, value: undefined }));
    const destroy = vi.fn();
    const onDownload = vi.fn();
    const controller = new AbortController();
    const pending = fetchPublicBytes('https://93.184.216.34/image', {
      signal: controller.signal, onDownload,
      request: async () => ({ status: 200, headers: { 'content-type': 'image/png' },
        body: { [Symbol.asyncIterator]: () => ({ next, return: close }) }, destroy }),
    });
    await vi.waitFor(() => expect(next).toHaveBeenCalledOnce());
    controller.abort();
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    release({ done: false, value: Buffer.from('late chunk') });
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(onDownload).not.toHaveBeenCalled();
    expect(next).toHaveBeenCalledOnce();
    expect(destroy).toHaveBeenCalledOnce();
    expect(close).toHaveBeenCalledOnce();
  });
});
