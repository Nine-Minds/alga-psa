import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

const mocks = vi.hoisted(() => ({
  getCurrentUser: vi.fn(),
  hasPermission: vi.fn(),
  createDebugStreamClient: vi.fn(),
  tenantDb: vi.fn(),
  where: vi.fn(),
  first: vi.fn(),
}));

vi.mock('@alga-psa/user-composition/actions', () => ({ getCurrentUser: mocks.getCurrentUser }));
vi.mock('server/src/lib/auth/rbac', () => ({ hasPermission: mocks.hasPermission }));
vi.mock('@alga-psa/db', () => ({
  createTenantKnex: async () => ({ knex: {} }),
  tenantDb: mocks.tenantDb,
}));
vi.mock('server/src/lib/extensions/debugStream/redis', () => ({
  createDebugStreamClient: mocks.createDebugStreamClient,
  getDebugStreamPrefix: () => 'ext-debug:',
}));

const { GET, POST } = await import('./route');
const extensionId = '00000000-0000-4000-8000-00000000000a';
const user = { user_id: 'u1', tenant: 'session-tenant', user_type: 'internal' };

function request(id = extensionId) {
  const url = new URL('https://example.test/api/ext-debug/stream');
  url.searchParams.set('extensionId', id);
  url.searchParams.set('tenantId', 'other-tenant');
  return new NextRequest(url, { headers: { 'x-alga-tenant': 'other-tenant' } });
}

describe.each([['SSE', GET], ['poll', POST]] as const)('/api/ext-debug/stream %s', (_, handler) => {
  beforeEach(() => {
    vi.resetAllMocks();
    mocks.getCurrentUser.mockResolvedValue(user);
    mocks.hasPermission.mockResolvedValue(true);
    mocks.tenantDb.mockReturnValue({ table: () => ({ where: mocks.where }) });
    mocks.where.mockReturnValue({ first: mocks.first });
    mocks.first.mockResolvedValue({ id: 'install' });
  });

  it('reads only the authenticated tenant stream and normalizes the extension ID', async () => {
    const xRead = vi.fn().mockImplementation(async (_, options) => {
      if (options.BLOCK) await new Promise(() => {});
      return null;
    });
    const xRevRange = vi.fn().mockResolvedValue([]);
    mocks.createDebugStreamClient.mockResolvedValue({
      xRead, xRevRange, quit: vi.fn().mockResolvedValue(undefined),
    });

    const response = await handler(request(extensionId.toUpperCase()));
    expect(response.status).toBe(200);
    expect(mocks.tenantDb).toHaveBeenCalledWith(expect.anything(), user.tenant);
    expect(mocks.where).toHaveBeenCalledWith({ registry_id: extensionId });
    const key = `ext-debug:${user.tenant}:${extensionId}`;
    if (handler === GET) {
      expect(xRevRange).toHaveBeenCalledWith(key, '+', '-', expect.anything());
      await response.body?.cancel();
    } else {
      expect(xRead).toHaveBeenCalledWith([{ key, id: '0' }], expect.anything());
    }
  });

  it('rejects unauthenticated users before Redis access', async () => {
    mocks.getCurrentUser.mockResolvedValue(null);
    expect((await handler(request())).status).toBe(401);
    expect(mocks.createDebugStreamClient).not.toHaveBeenCalled();
  });

  it('rejects client users and users lacking permission before Redis access', async () => {
    mocks.getCurrentUser.mockResolvedValueOnce({ ...user, user_type: 'client' });
    expect((await handler(request())).status).toBe(403);
    mocks.hasPermission.mockResolvedValue(false);
    expect((await handler(request())).status).toBe(403);
    expect(mocks.createDebugStreamClient).not.toHaveBeenCalled();
  });

  it.each(['tenant:*', '*', 'a'.repeat(37)])('rejects malformed ID %s before lookup', async (id) => {
    expect((await handler(request(id))).status).toBe(400);
    expect(mocks.tenantDb).not.toHaveBeenCalled();
    expect(mocks.createDebugStreamClient).not.toHaveBeenCalled();
  });

  it('rejects missing tenant installations before Redis access', async () => {
    mocks.first.mockResolvedValue(undefined);
    expect((await handler(request())).status).toBe(404);
    expect(mocks.createDebugStreamClient).not.toHaveBeenCalled();
  });
});
