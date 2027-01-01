import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

const mocks = vi.hoisted(() => ({
  authenticateMcpAdmin: vi.fn(),
  listConnectedClients: vi.fn(),
  resolvePublicBaseUrl: vi.fn(),
  mcpResource: (base: string) => `${base}/api/mcp`,
}));
const getCurrentUser = vi.hoisted(() => vi.fn());

vi.mock('@/lib/features', () => ({ isEnterpriseEdition: () => true }));
vi.mock('@/lib/auth/session', () => ({ getCurrentUser }));
vi.mock('@product/mcp/entry', () => mocks);

describe('GET /api/v1/mcp/connections', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.listConnectedClients.mockResolvedValue([]);
    mocks.resolvePublicBaseUrl.mockResolvedValue('https://psa.example.com');
  });

  async function get() {
    const { GET } = await import('@/app/api/v1/mcp/connections/route');
    const req = new NextRequest('http://internal-host/api/v1/mcp/connections');
    return { req, response: await GET(req) };
  }

  it('gives a user who is not an admin the public server address with their own connections', async () => {
    getCurrentUser.mockResolvedValue({
      tenant: 'tenant-1', user_id: 'user-1', user_type: 'internal', roles: [{ role_name: 'Technician' }],
    });

    const { req, response } = await get();

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ data: [], serverUrl: 'https://psa.example.com/api/mcp' });
    expect(mocks.listConnectedClients).toHaveBeenCalledWith('tenant-1', 'user-1');
    expect(mocks.resolvePublicBaseUrl).toHaveBeenCalledWith(req);
    expect(mocks.authenticateMcpAdmin).not.toHaveBeenCalled();
  });

  it('answers 401 without a signed-in user', async () => {
    getCurrentUser.mockResolvedValue(null);

    const { response } = await get();

    expect(response.status).toBe(401);
    expect(mocks.listConnectedClients).not.toHaveBeenCalled();
  });
});
