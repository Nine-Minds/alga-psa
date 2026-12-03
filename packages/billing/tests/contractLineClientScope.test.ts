import { describe, expect, it, vi } from 'vitest';
import { assertContractLineClientScope, assertContractConfigurationClientScope } from '../src/lib/billing/contractLineClientScope';

const scope = vi.hoisted(() => ({ permits: vi.fn() }));
vi.mock('@alga-psa/db', () => ({ tenantDb: (db: unknown, tenant: string) => {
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
    first: vi.fn(async () => rows[name]),
    select: vi.fn(async () => rows[name]),
  }));
  return { db: { table } as any, table };
}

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
