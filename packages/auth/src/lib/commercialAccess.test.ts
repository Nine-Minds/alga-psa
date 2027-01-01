import { beforeEach, describe, expect, it, vi } from 'vitest';

const hasPermission = vi.hoisted(() => vi.fn());
vi.mock('./rbac', () => ({ hasPermission }));

import { hasCommercialReadPermission } from './commercialAccess';

const internal = { user_id: 'u', user_type: 'internal', tenant: 't' } as any;
const portal = { user_id: 'p', user_type: 'client', tenant: 't' } as any;
const grant = (...grants: string[]) =>
  hasPermission.mockImplementation(async (_u: unknown, resource: string, action: string) =>
    grants.includes(`${resource}:${action}`));

describe('commercial catalog access', () => {
  beforeEach(() => hasPermission.mockReset());

  it('refuses a portal user even when every permission check passes', async () => {
    hasPermission.mockResolvedValue(true);
    expect(await hasCommercialReadPermission(portal)).toBe(false);
  });

  it('refuses an internal user with no grants', async () => {
    grant();
    expect(await hasCommercialReadPermission(internal)).toBe(false);
  });

  it('lets billing:read alone read', async () => {
    grant('billing:read');
    expect(await hasCommercialReadPermission(internal)).toBe(true);
  });
});
