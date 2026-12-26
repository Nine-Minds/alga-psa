import { beforeEach, describe, expect, it, vi } from 'vitest';

const hasPermission = vi.hoisted(() => vi.fn());
vi.mock('./rbac', () => ({ hasPermission }));

import { canViewCatalogCost, hasCommercialReadPermission, maskCatalogCost } from './commercialAccess';

const internal = { user_id: 'u', user_type: 'internal', tenant: 't' } as any;
const portal = { user_id: 'p', user_type: 'client', tenant: 't' } as any;
const grant = (...grants: string[]) =>
  hasPermission.mockImplementation(async (_u: unknown, resource: string, action: string) =>
    grants.includes(`${resource}:${action}`));

describe('commercial catalog access', () => {
  beforeEach(() => hasPermission.mockReset());

  it('refuses a portal user for read and cost even when every permission check passes', async () => {
    hasPermission.mockResolvedValue(true);
    expect(await hasCommercialReadPermission(portal)).toBe(false);
    expect(await canViewCatalogCost(portal)).toBe(false);
  });

  it('refuses an internal user with no grants', async () => {
    grant();
    expect(await hasCommercialReadPermission(internal)).toBe(false);
    expect(await canViewCatalogCost(internal)).toBe(false);
  });

  it('lets billing:read alone read, without seeing cost', async () => {
    grant('billing:read');
    expect(await hasCommercialReadPermission(internal)).toBe(true);
    expect(await canViewCatalogCost(internal)).toBe(false);
  });

  it('shows cost with service:update', async () => {
    grant('service:update');
    expect(await canViewCatalogCost(internal)).toBe(true);
  });

  it('masks only the cost fields and keeps their keys', () => {
    const rows = [{ service_id: 's', default_rate: 100, cost: 70, cost_currency: 'USD' }];
    expect(maskCatalogCost(rows, false)).toEqual([{ service_id: 's', default_rate: 100, cost: null, cost_currency: null }]);
    expect(maskCatalogCost(rows, true)).toEqual(rows);
    expect(rows[0].cost).toBe(70);
  });
});
