import { describe, expect, it, vi } from 'vitest';
import { createUniFiAlertFetcher, resolveOfflineGraceMinutes } from '../../../lib/integrations/unifi/alerts/reconciliationFetcher';

describe('UniFi offline alert configuration', () => {
  it('uses the default grace and accepts a configured zero-minute grace', () => {
    expect(resolveOfflineGraceMinutes({})).toBe(5);
    expect(resolveOfflineGraceMinutes({ offlineGraceMinutes: 0 })).toBe(0);
    expect(resolveOfflineGraceMinutes({ offlineGraceMinutes: '12' })).toBe(12);
    expect(resolveOfflineGraceMinutes({ offlineGraceMinutes: 'invalid' })).toBe(5);
  });
});


const assertEntitlement = vi.hoisted(() => vi.fn());
vi.mock('@alga-psa/licensing', () => ({ assertTenantTierAccess: assertEntitlement }));

it('T011 rejects alert reconciliation before any provider client is created', async () => {
  const createClient = vi.fn();
  const denial = new Error('Tenant tier denied');
  assertEntitlement.mockRejectedValue(denial);
  const getKnex = vi.fn();
  const fetcher = createUniFiAlertFetcher({ createClient, getKnex });
  await expect(fetcher.fetchActiveAlertSnapshot!({ tenantId: 't1', integrationId: 'i1' })).rejects.toBe(denial);
  expect(createClient).not.toHaveBeenCalled();
  expect(getKnex).not.toHaveBeenCalled();
});
