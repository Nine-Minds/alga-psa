import { NextRequest } from 'next/server';
import { describe, expect, it, vi } from 'vitest';

const fetchStaticAsset = vi.hoisted(() => vi.fn());
vi.mock('@product/ext-proxy/ee/runner-backend', () => ({
  getRunnerBackend: () => ({ fetchStaticAsset }),
  filterHopByHopHeaders: (headers: Headers) => headers,
  RunnerConfigError: class extends Error {},
  RunnerRequestError: class extends Error {},
}));

import { GET } from '@/app/runner/[[...path]]/route';

describe('runner proxy static response isolation', () => {
  it.each([200, 304])('sets the mandatory response policy on HTTP %s', async status => {
    fetchStaticAsset.mockResolvedValue(new Response(status === 200 ? '<html>' : null, {
      status, headers: { 'cache-control': 'public, max-age=31536000, immutable', 'set-cookie': 'fixture=true' },
    }));
    const path = ['ext-ui', 'extension', 'sha256-ui1:hash', 'index.html'];
    const response = await GET(new NextRequest(`https://app.example.test/runner/${path.join('/')}`), { params: { path } });
    expect(response.status).toBe(status);
    expect(response.headers.get('content-security-policy')).toContain('sandbox allow-scripts');
    expect(response.headers.get('content-security-policy')).not.toContain('allow-same-origin');
    expect(response.headers.get('x-content-type-options')).toBe('nosniff');
    expect(response.headers.get('cache-control')).toBe('private, no-cache');
    expect(response.headers.has('set-cookie')).toBe(false);
  });

  it('does not proxy routes outside static delivery', async () => {
    fetchStaticAsset.mockClear();
    expect((await GET(new NextRequest('https://app.example.test/runner/warmup'), { params: { path: ['warmup'] } })).status).toBe(404);
    expect(fetchStaticAsset).not.toHaveBeenCalled();
  });
});
