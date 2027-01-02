import { beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  writes: new Map<string, any>(),
  updates: new Map<string, any>(),
  existing: undefined as { client_contract_id: string; contract_id: string } | undefined,
  now: new Date('2026-12-03T12:00:00Z'),
}));
vi.mock('@temporalio/activity', () => ({ Context: { current: () => ({ log: { info: vi.fn() } }) } }));
vi.mock('@alga-psa/db/admin.js', () => ({ getAdminConnection: async () => ({ fn: { now: () => state.now } }) }));
vi.mock('@alga-psa/db', () => ({ tenantDb: (_db: unknown, tenant: string) => ({
  tenantJoin: (query: unknown) => query,
  table: (table: string) => {
    expect(tenant).toBe('tenant-1');
    const query: any = {
      where: () => query,
      whereRaw: () => query,
      first: async () => state.existing,
      insert: async (row: any) => state.writes.set(table, row),
      update: async (row: any) => state.updates.set(table, row),
    };
    return query;
  },
}) }));
vi.mock('../../services/email-service', () => ({ emailService: {} }));
vi.mock('../c4-client', () => ({ c4Post: vi.fn() }));
vi.mock('../appliance-emails', () => ({ renderInstallCodeEmail: vi.fn() }));

import { upsertLicenseContract } from '../appliance-license-activities';

describe('license term cadence', () => {
  beforeEach(() => {
    state.writes.clear();
    state.updates.clear();
    state.existing = undefined;
  });

  it.each([['airgap', 'annually'], ['connected', 'monthly']])('anchors %s licenses to their contract', async (transport, frequency) => {
    await upsertLicenseContract({ tenant: 'tenant-1', clientId: 'client-1', tier: 'pro', transport,
      stripeSubId: 'sub-1', seats: 10, exp: 1827835200 });
    expect(state.writes.get('contract_lines')).toMatchObject({
      cadence_owner: 'contract', billing_frequency: frequency, tenant: 'tenant-1',
    });
    expect(state.writes.get('contracts')).toMatchObject({ billing_frequency: frequency, owner_client_id: 'client-1' });
  });

  it.each([
    ['connected-monthly', 'auto'],
    ['connected-annual', 'auto'],
    ['airgap-annual', 'manual'],
  ])('sets use_tenant_renewal_defaults: false for %s (renewal_mode=%s) on insert', async (transport, renewalMode) => {
    await upsertLicenseContract({
      tenant: 'tenant-1',
      clientId: 'client-1',
      tier: 'pro',
      transport,
      stripeSubId: `sub-${transport}`,
      seats: 10,
      exp: 1827835200,
    });

    expect(state.writes.get('client_contracts')).toMatchObject({
      renewal_mode: renewalMode,
      use_tenant_renewal_defaults: false,
    });
  });

  it.each([
    ['connected-monthly', 'auto'],
    ['connected-annual', 'auto'],
    ['airgap-annual', 'manual'],
  ])('sets use_tenant_renewal_defaults: false for %s (renewal_mode=%s) on renewal update', async (transport, renewalMode) => {
    state.existing = { client_contract_id: 'cc-existing', contract_id: 'c-existing' };

    const result = await upsertLicenseContract({
      tenant: 'tenant-1',
      clientId: 'client-1',
      tier: 'pro',
      transport,
      stripeSubId: `sub-${transport}`,
      seats: 10,
      exp: 1827835200,
    });

    expect(result).toEqual({ contractId: 'c-existing', clientContractId: 'cc-existing' });
    expect(state.updates.get('client_contracts')).toMatchObject({
      renewal_mode: renewalMode,
      use_tenant_renewal_defaults: false,
      is_active: true,
    });
  });
});
