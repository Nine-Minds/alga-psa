import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { GET, PATCH } from '@/app/api/v1/mcp/subscriptions/route';

const mocks = vi.hoisted(() => ({
  ee: vi.fn(), current: vi.fn(), list: vi.fn(), manage: vi.fn(),
}));
vi.mock('@/lib/features', () => ({ isEnterpriseEdition: mocks.ee }));
vi.mock('@/lib/auth/session', () => ({ getCurrentUser: mocks.current }));
vi.mock('@product/mcp/entry', () => ({
  listSubscriptions: mocks.list, manageSubscription: mocks.manage,
}));

describe('MCP event subscriptions', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mocks.ee.mockReturnValue(true);
    mocks.current.mockResolvedValue({ tenant: 'tenant-a', user_id: 'owner-a', user_type: 'internal' });
  });
  it('limits list and pause to the authenticated owner, regardless of supplied tenant', async () => {
    const id = 'sub_' + 'a'.repeat(64);
    mocks.list.mockResolvedValue([]);
    mocks.manage.mockResolvedValue(1);
    expect((await GET()).status).toBe(200);
    expect(mocks.list).toHaveBeenCalledWith('tenant-a', 'owner-a', false);
    const update = (action: string) => PATCH(new NextRequest('https://psa.example.org/api/v1/mcp/subscriptions', {
      method: 'PATCH', body: JSON.stringify({ tenant: 'tenant-b', userId: 'someone', action, id }),
    }));
    expect((await update('pause')).status).toBe(200);
    expect(mocks.manage).toHaveBeenCalledWith('tenant-a', 'owner-a', id, 'pause', false);
    expect((await update('invalid')).status).toBe(400);
    mocks.current.mockResolvedValue(null);
    expect((await update('resume')).status).toBe(401);
    expect(mocks.manage).toHaveBeenCalledTimes(1);
  });
  it('gates event settings in community builds', async () => {
    mocks.ee.mockReturnValue(false);
    expect((await GET()).status).toBe(403);
    expect((await PATCH(new NextRequest('https://psa.example.org/api/v1/mcp/subscriptions', { method: 'PATCH' }))).status).toBe(403);
    expect(mocks.current).not.toHaveBeenCalled();
  });
});
