import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

// Community Edition must not reach the EE publishing routes.
vi.mock('@enterprise/app/api/ext-bundles/upload-proxy/route', () => { throw new Error('EE route loaded in CE'); });
vi.mock('@enterprise/app/api/ext-bundles/finalize/route', () => { throw new Error('EE route loaded in CE'); });
vi.mock('@enterprise/app/api/ext-bundles/abort/route', () => { throw new Error('EE route loaded in CE'); });

describe('ext-bundles routes in the CE build', () => {
  beforeAll(() => {
    vi.stubEnv('EDITION', 'community');
    vi.stubEnv('NEXT_PUBLIC_EDITION', 'community');
    vi.resetModules();
  });
  afterAll(() => vi.unstubAllEnvs());

  it.each(['upload-proxy', 'finalize', 'abort'])('%s returns 501', async (name) => {
    const routes: Record<string, () => Promise<{ POST: (req: Request) => Promise<Response> }>> = {
      'upload-proxy': () => import('../../../../../server/src/app/api/ext-bundles/upload-proxy/route'),
      finalize: () => import('../../../../../server/src/app/api/ext-bundles/finalize/route'),
      abort: () => import('../../../../../server/src/app/api/ext-bundles/abort/route'),
    };
    const { POST } = await routes[name]();
    const response = await POST(new Request(`http://localhost/api/ext-bundles/${name}`, { method: 'POST' }));
    expect(response.status).toBe(501);
  });
});
