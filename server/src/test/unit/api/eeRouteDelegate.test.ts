import { afterEach, describe, expect, it, vi } from 'vitest';
import { createEeRouteDelegate } from '@/lib/api/eeRouteDelegate';

describe('createEeRouteDelegate', () => {
  afterEach(() => vi.unstubAllEnvs());

  const edition = (ee: boolean) => {
    vi.stubEnv('EDITION', ee ? 'ee' : 'ce');
    vi.stubEnv('NEXT_PUBLIC_EDITION', ee ? 'enterprise' : 'community');
  };
  const request = new Request('http://localhost/api/v1/appliance-installs/t/extend-pro', { method: 'POST' });
  const context = { params: Promise.resolve({ tenantId: 't' }) };

  it('returns the edition gate in CE without loading the EE route', async () => {
    edition(false);
    const load = vi.fn();
    const response = await createEeRouteDelegate('appliance-installs', 'x', load)('POST')(request, context);
    expect(response.status).toBe(403);
    expect(load).not.toHaveBeenCalled();
  });

  it('passes request and context through and returns the EE response unchanged', async () => {
    edition(true);
    const denied = new Response(null, { status: 403 });
    const POST = vi.fn().mockResolvedValue(denied);
    const response = await createEeRouteDelegate('appliance-installs', 'x', async () => ({ POST }))('POST')(request, context);
    expect(response).toBe(denied);
    expect(POST).toHaveBeenCalledWith(request, context);
  });

  it('fails closed when the EE route cannot load or lacks the method', async () => {
    edition(true);
    const broken = createEeRouteDelegate('appliance-installs', 'x', async () => { throw new Error('boom'); });
    await expect(broken('POST')(request, context)).rejects.toThrow('boom');
    const missing = createEeRouteDelegate('appliance-installs', 'x', async () => ({}));
    await expect(missing('POST')(request, context)).rejects.toThrow('does not export POST');
  });
});
