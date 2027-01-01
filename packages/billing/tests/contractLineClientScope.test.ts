import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { assertContractLineClientScope, assertContractConfigurationClientScope } from '../src/lib/billing/contractLineClientScope';

const scope = vi.hoisted(() => ({ permits: vi.fn(), db: null as any, boundary: vi.fn(), transition: vi.fn() }));
vi.mock('@alga-psa/db/models/user', () => ({
  default: {
    getUserRolesWithPermissions: async () => [{
      msp: true, client: false,
      permissions: (['billing:update']).map((grant) => {
        const [resource, action] = grant.split(':');
        return { resource, action, msp: true, client: false };
      }),
    }],
  },
}));
vi.mock('@alga-psa/db', () => ({
  runWithTenant: async (_tenant: string, callback: () => unknown) => callback(),
  createTenantKnex: async () => ({ knex: scope.db }),
  withTransaction: async (db: any, callback: any) => callback(db),
  tenantDb: (db: unknown, tenant: string) => {
  expect(tenant).toBe('tenant-1');
  return db;
} }));
vi.mock('@alga-psa/authorization/clientScopeAuthorization', () => ({
  createClientScopeContext: vi.fn(async () => scope),
}));

function fixture(owner = 'owner', assigned = 'assigned') {
  const rows: Record<string, unknown> = {
    contract_lines: { contract_id: 'contract-1' },
    contracts: { owner_client_id: owner },
    client_contracts: [{ client_id: assigned }],
    contract_line_service_configuration: { contract_line_id: 'line-1' },
  };
  const table = vi.fn((name: string) => ({
    where: vi.fn().mockReturnThis(),
    forUpdate: vi.fn().mockReturnThis(),
    first: vi.fn(async () => rows[name]),
    select: vi.fn(async () => rows[name]),
  }));
  const db = { table, raw: vi.fn(), transaction: async (callback: any): Promise<any> => callback(db) };
  return { db: db as any, table };
}

vi.mock('@alga-psa/auth', () => ({
  withAuth: (fn: any) => async (...args: any[]) => {
    const { localizeActionError } = await import('../../auth/src/lib/localizeActionError');
    return localizeActionError(await fn(...args));
  },
}));
// The locale file is READ, never imported: importing it from this package would
// make nx see @alga-psa/billing -> server and report a new dependency cycle, so
// this follows the other localization tests here and resolves it with fs.
function readLocale(relativePath: string): any {
  return JSON.parse(fs.readFileSync(path.resolve(__dirname, relativePath), 'utf8'));
}
vi.mock('@alga-psa/ui/lib/i18n/serverOnly', () => ({
  getServerTranslation: async () => {
    const resources = readLocale('../../../server/public/locales/fr/msp/contracts.json');
    return { t: (key: string, options: any) => key === 'errors.contract.lineClientScopeDenied'
      ? resources.errors.contract.lineClientScopeDenied : options.defaultValue };
  },
}));
vi.mock('@alga-psa/auth/rbac', () => ({ hasPermission: async () => true }));
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }));
vi.mock('../src/lib/billing/seatRevisions', () => ({ resolveNextUnbilledSeatBoundary: scope.boundary }));
vi.mock('../src/lib/billing/usageMeasurementTransitions', () => ({ setUsageMeasurementModeInTransaction: scope.transition }));
vi.mock('../src/services/contractLineServiceConfigurationService', () => ({ ContractLineServiceConfigurationService: class {} }));
vi.mock('../src/actions/bucketOverlayActions', () => ({ upsertBucketOverlayInTransaction: vi.fn() }));

const user = { user_id: 'user-1', tenant: 'tenant-1', user_type: 'internal' } as any;
describe('client scope before line calendar reads', () => {
  it('checks both the owner and every assignment', async () => {
    scope.permits.mockReset().mockResolvedValue(true);
    await assertContractLineClientScope(fixture().db, 'tenant-1', user, 'line-1');
    expect(scope.permits.mock.calls).toEqual([['client', 'assigned'], ['client', 'owner']]);
  });
  it('refuses an out-of-scope calendar before reading clients', async () => {
    scope.permits.mockReset().mockResolvedValue(false);
    const { db, table } = fixture();
    await expect(assertContractConfigurationClientScope(db, 'tenant-1', user, 'config-1'))
      .rejects.toThrow('Permission denied: Contract line is outside your client scope.');
    expect(table.mock.calls.flat()).not.toContain('clients');
  });
});


describe('client-scope action errors', () => {
  it.each(['boundary', 'measurement', 'configuration', 'service', 'unit pricing'])('returns a localized permission denial from %s without calendar reads or writes', async (action) => {
    scope.db = fixture().db;
    scope.permits.mockReset().mockResolvedValue(false);
    scope.boundary.mockClear();
    scope.transition.mockClear();
    let result;
    if (action === 'boundary' || action === 'measurement') {
      const actions = await import('../src/actions/contractLineSemanticsActions');
      result = action === 'boundary'
        ? await (actions.getNextContractServiceBoundary as any)(user, { tenant: 'tenant-1' }, 'line-1')
        : await (actions.setUsageMeasurementMode as any)(user, { tenant: 'tenant-1' }, {
          contract_line_id: 'line-1', config_id: 'config-1', service_id: 'service-1', measurement_mode: 'period_total',
        });
    } else if (action === 'configuration') {
      const { updateConfiguration } = await import('../src/actions/contractLineServiceConfigurationActions');
      result = await (updateConfiguration as any)(user, { tenant: 'tenant-1' }, 'config-1', {}, {});
    } else if (action === 'service') {
      const { updateContractLineService } = await import('../src/actions/contractLineServiceActions');
      result = await (updateContractLineService as any)(user, { tenant: 'tenant-1' }, 'line-1', 'service-1', {});
    } else {
      const { scheduleRecurringUnitPricingRevision } = await import('../src/actions/contractLineUnitPricingActions');
      result = await (scheduleRecurringUnitPricingRevision as any)(user, { tenant: 'tenant-1' }, {
        contract_line_id: 'line-1', config_id: 'config-1', service_id: 'service-1', kind: 'product',
        quantity: 1, unit_rate_cents: 90000, price_policy: 'override', effective_period_start: '2027-01-01',
      });
    }
    expect(result).toEqual({
      permissionError: 'Accès refusé : La ligne de contrat est hors de votre périmètre client.',
      messageKey: 'msp/contracts:errors.contract.lineClientScopeDenied',
    });
    if (action !== 'boundary') {
      expect(scope.db.raw).toHaveBeenCalledWith(expect.stringContaining('pg_advisory_xact_lock'), ['tenant-1']);
      expect(scope.db.raw).toHaveBeenCalledBefore(scope.db.table);
    }
    expect(scope.boundary).not.toHaveBeenCalled();
    expect(scope.transition).not.toHaveBeenCalled();
  });
});
