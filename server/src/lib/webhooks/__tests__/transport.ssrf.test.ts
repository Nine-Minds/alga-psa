import { describe, expect, it, vi } from 'vitest';

const fetchMock = vi.hoisted(() => vi.fn());

vi.mock('undici', async (importOriginal) => {
  const actual = await importOriginal<typeof import('undici')>();
  return { ...actual, fetch: fetchMock };
});

import { sendWithValidatedRedirects } from '../transport';

const request = (url: string) => ({
  url,
  method: 'POST',
  headers: {},
  body: '{}',
  verifySsl: true,
  signal: new AbortController().signal,
});

describe('webhook transport address policy', () => {
  it.each(['fec0::1', '100::1', '2001::1', '2002:7f00:1::1'])(
    'refuses non-global IPv6 literal %s before transport fetch',
    async (address) => {
      fetchMock.mockClear();

      await expect(sendWithValidatedRedirects(request(`http://[${address}]/hook`))).rejects.toMatchObject({
        name: 'UnsafeWebhookTargetError',
      });
      expect(fetchMock).not.toHaveBeenCalled();
    },
  );
});

describe('strict callback delivery', () => {
  it('rejects redirects without following even the same origin', async () => {
    fetchMock.mockReset();
    fetchMock.mockResolvedValueOnce(new Response(null, { status: 307, headers: { location: '/redirect' } }));

    await expect(sendWithValidatedRedirects({ ...request('https://example.org/hook'), strictCallback: true }))
      .rejects.toThrow('redirects are forbidden');
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('cannot use the private-target override or insecure TLS', async () => {
    vi.stubEnv('WEBHOOK_SSRF_ALLOW_PRIVATE', 'true');
    fetchMock.mockReset();
    try {
      for (const input of [
        request('https://127.0.0.1'),
        request('http://example.org'),
        request('https://user:pass@example.org'),
        request('https://example.org/#fragment'),
        { ...request('https://example.org'), verifySsl: false },
      ]) {
        await expect(sendWithValidatedRedirects({ ...input, strictCallback: true }))
          .rejects.toMatchObject({ name: 'UnsafeWebhookTargetError' });
      }
      expect(fetchMock).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllEnvs();
    }
  });
});
