/**
 * Mock-based unit tests for qboItemImportActions.
 *
 * Covers the guard chain for both server actions:
 *  - EE edition gate (assertEnterpriseEdition)
 *  - PostHog flag gate (`qbo-item-import`) — typed "not enabled" error, never silent success
 *  - Complete read and mutation permission sets
 *  - Realm resolution (connected company required)
 *  - Delegation to the import service on the happy path
 */

// EE edition must be set before any module reads it at import time.
process.env.EDITION = 'ee';

/* eslint-disable custom-rules/no-feature-to-feature-imports -- mocks the QuickBooks client the import actions bridge to */
import { describe, it, expect, vi, beforeEach } from 'vitest';

// ─── Module mocks (hoisted) ─────────────────────────────────────────────────

const currentUser = { user_id: 'user-1', user_type: 'internal' as string };

vi.mock('@alga-psa/auth', () => ({
  withAuth: (fn: any) => (input?: any) =>
    fn({ ...currentUser }, { tenant: 'tenant-test' }, input)
}));

vi.mock('@alga-psa/auth/rbac', () => ({
  hasPermission: vi.fn(),
  checkMultiplePermissions: vi.fn()
}));

vi.mock('@alga-psa/core/logger', () => ({
  default: { info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: vi.fn() }
}));

vi.mock('@alga-psa/core/server', () => ({
  featureFlags: { isEnabled: vi.fn(async () => true) }
}));

vi.mock('@alga-psa/integrations/lib/qbo/qboClientService', () => ({
  getDefaultQboRealmId: vi.fn(async () => 'realm-1'),
  QboClientService: { create: vi.fn() }
}));

const previewForTenant = vi.fn();
const executeForTenant = vi.fn();

vi.mock('../services/accountingSync/qboItemImportService', () => ({
  previewQboItemImportForTenant: (...args: any[]) => previewForTenant(...args),
  executeQboItemImportForTenant: (...args: any[]) => executeForTenant(...args)
}));

import { previewQboItemImport, executeQboItemImport } from './qboItemImportActions';
import { checkMultiplePermissions, hasPermission } from '@alga-psa/auth/rbac';
import { featureFlags } from '@alga-psa/core/server';
import { getDefaultQboRealmId } from '@alga-psa/integrations/lib/qbo/qboClientService';

const OPTIONS = {
  includeInactive: true,
  defaults: {
    serviceTypeId: 'st-1',
    serviceBillingMethod: 'hourly',
    productBillingMethod: 'fixed',
    unitOfMeasure: 'ea'
  }
};

describe('qboItemImportActions', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    process.env.EDITION = 'ee';
    currentUser.user_type = 'internal';
    vi.mocked(checkMultiplePermissions).mockImplementation(async (_user, checks) =>
      checks.map(check => ({ ...check, granted: true })));
    vi.mocked(hasPermission).mockResolvedValue(true);
    (featureFlags.isEnabled as any).mockResolvedValue(true);
    (getDefaultQboRealmId as any).mockResolvedValue('realm-1');
  });

  it('preview: returns the service preview on the happy path', async () => {
    const fieldChanges = [{ field: 'default_rate', from: 1500, to: 1700 }];
    previewForTenant.mockResolvedValue({
      realm: 'realm-1', summary: { create: 0, update: 1, link: 0, skip: 0 },
      rows: [{ fieldChanges }],
    });
    const result = await previewQboItemImport(OPTIONS as any);
    expect(result.realm).toBe('realm-1');
    expect(result.rows[0].fieldChanges).toEqual(fieldChanges);
    expect(previewForTenant).toHaveBeenCalledWith({
      tenant: 'tenant-test', realm: 'realm-1', options: OPTIONS, includeCost: true
    });
  });

  it('execute: returns the service result on the happy path', async () => {
    executeForTenant.mockResolvedValue({ created: 1, updated: 0, linked: 0, skipped: 0, errors: [] });
    const result = await executeQboItemImport(OPTIONS as any);
    expect(result.created).toBe(1);
    expect(executeForTenant).toHaveBeenCalledWith({
      tenant: 'tenant-test', realm: 'realm-1', options: OPTIONS, userId: 'user-1'
    });
  });

  it.each([false, true])('serializes cost fields only with service:update (%s)', async (granted) => {
    vi.mocked(hasPermission).mockResolvedValue(granted);
    const rateChange = { field: 'default_rate', from: 1500, to: 1700 };
    const costChange = { field: 'cost', from: 875, to: 0 };
    const fields = { service_name: 'Widget', default_rate: 1700, cost: 0 };
    previewForTenant.mockResolvedValue({
      realm: 'realm-1',
      rows: [
        { action: 'update', fields, fieldChanges: [rateChange, costChange] },
        { action: 'create', fields: { service_name: 'Cable', cost: 925 }, fieldChanges: null },
      ],
    });

    const response = JSON.parse(JSON.stringify(await previewQboItemImport(OPTIONS as any)));
    expect(hasPermission).toHaveBeenCalledWith({ user_id: 'user-1', user_type: 'internal' }, 'service', 'update');
    expect(previewForTenant).toHaveBeenCalledWith({
      tenant: 'tenant-test', realm: 'realm-1', options: OPTIONS, includeCost: granted,
    });
    expect(response.costsHidden).toBe(granted ? undefined : true);
    expect(response.rows).toEqual([
      {
        action: 'update',
        fields: granted ? fields : { service_name: 'Widget', default_rate: 1700 },
        fieldChanges: granted ? [rateChange, costChange] : [rateChange],
      },
      {
        action: 'create',
        fields: granted ? { service_name: 'Cable', cost: 925 } : { service_name: 'Cable' },
        fieldChanges: null,
      },
    ]);
  });

  it('rejects non-MSP principals before checking flags, realms, or services', async () => {
    currentUser.user_type = 'client';
    await expect(previewQboItemImport(OPTIONS as any)).rejects.toThrow('Forbidden');
    await expect(executeQboItemImport(OPTIONS as any)).rejects.toThrow('Forbidden');
    expect(checkMultiplePermissions).not.toHaveBeenCalled();
    expect(featureFlags.isEnabled).not.toHaveBeenCalled();
    expect(getDefaultQboRealmId).not.toHaveBeenCalled();
    expect(previewForTenant).not.toHaveBeenCalled();
    expect(executeForTenant).not.toHaveBeenCalled();
  });

  it('throws the typed "not enabled" error when the flag is off (never silent success)', async () => {
    (featureFlags.isEnabled as any).mockResolvedValue(false);
    await expect(previewQboItemImport(OPTIONS as any)).rejects.toThrow(/not enabled/i);
    await expect(executeQboItemImport(OPTIONS as any)).rejects.toThrow(/not enabled/i);
    expect(previewForTenant).not.toHaveBeenCalled();
    expect(executeForTenant).not.toHaveBeenCalled();
  });

  it('scopes the flag check to the user and tenant', async () => {
    previewForTenant.mockResolvedValue({ realm: 'realm-1', summary: { create: 0, update: 0, link: 0, skip: 0 }, rows: [] });
    await previewQboItemImport(OPTIONS as any);
    expect(featureFlags.isEnabled).toHaveBeenCalledWith('qbo-item-import', { userId: 'user-1', tenantId: 'tenant-test' });
  });

  it('rejects non-EE editions before any other work', async () => {
    process.env.EDITION = 'community';
    await expect(previewQboItemImport(OPTIONS as any)).rejects.toThrow(/Enterprise Edition/i);
    await expect(executeQboItemImport(OPTIONS as any)).rejects.toThrow(/Enterprise Edition/i);
    expect(featureFlags.isEnabled).not.toHaveBeenCalled();
    expect(previewForTenant).not.toHaveBeenCalled();
  });

  it.each(['accounting_integrations:catalog_read', 'service:read'])(
    'denies preview without %s before looking up the realm or local catalog', async (missing) => {
      vi.mocked(checkMultiplePermissions).mockImplementation(async (_user, checks) =>
        checks.map(check => ({ ...check, granted: `${check.resource}:${check.action}` !== missing })));
      await expect(previewQboItemImport(OPTIONS as any)).rejects.toThrow('Forbidden');
      expect(getDefaultQboRealmId).not.toHaveBeenCalled();
      expect(previewForTenant).not.toHaveBeenCalled();
    }
  );

  it.each([
    'accounting_integrations:exports_execute', 'billing:read', 'service:create',
    'service:update', 'accounting_integrations:mappings_manage',
  ])('denies execution without %s before resolving or mutating anything', async (missing) => {
    vi.mocked(checkMultiplePermissions).mockImplementation(async (_user, checks) =>
      checks.map(check => ({ ...check, granted: `${check.resource}:${check.action}` !== missing })));
    await expect(executeQboItemImport(OPTIONS as any)).rejects.toThrow('Forbidden');
    expect(featureFlags.isEnabled).not.toHaveBeenCalled();
    expect(getDefaultQboRealmId).not.toHaveBeenCalled();
    expect(executeForTenant).not.toHaveBeenCalled();
  });

  it('fails cleanly when no QuickBooks company is connected', async () => {
    (getDefaultQboRealmId as any).mockResolvedValue(null);
    await expect(previewQboItemImport(OPTIONS as any)).rejects.toThrow(/No QuickBooks company is connected/i);
    await expect(executeQboItemImport(OPTIONS as any)).rejects.toThrow(/No QuickBooks company is connected/i);
    expect(previewForTenant).not.toHaveBeenCalled();
    expect(executeForTenant).not.toHaveBeenCalled();
  });

  it('wraps service failures in a friendly message (and logs, not leaks)', async () => {
    previewForTenant.mockRejectedValue(new Error('qbo api 429'));
    await expect(previewQboItemImport(OPTIONS as any)).rejects.toThrow(/Failed to load QuickBooks/i);
    executeForTenant.mockRejectedValue(new Error('db boom'));
    await expect(executeQboItemImport(OPTIONS as any)).rejects.toThrow(/import failed/i);
  });
});
