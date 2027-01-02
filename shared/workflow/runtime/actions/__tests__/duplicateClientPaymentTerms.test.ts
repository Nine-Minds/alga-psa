import { beforeAll, expect, it, vi } from 'vitest';
import { getActionRegistryV2 } from '../../registries/actionRegistry';
import { registerClientActions } from '../businessOperations/clients';

vi.mock('../businessOperations/shared', async importOriginal => ({
  ...await importOriginal<typeof import('../businessOperations/shared')>(),
  withTenantTransaction: (tx: unknown, run: (tx: unknown) => unknown) => run(tx),
  requirePermission: vi.fn(),
  hasPermissionByUserId: vi.fn(async () => true),
  writeRunAudit: vi.fn(),
}));
vi.mock('@alga-psa/event-bus/publishers', () => ({ publishWorkflowEvent: vi.fn() }));
vi.mock('../../../../billingClients/billingProfiles', () => ({ ensureClientDefaultBillingProfile: vi.fn() }));
vi.mock('../../../../billingClients/defaultContract', () => ({ ensureDefaultContractForClientIfBillingConfigured: vi.fn() }));
vi.mock('../../../../billingClients/defaultTaxRate', () => ({ initializeClientDefaultTax: vi.fn() }));

const tenantId = '10000000-0000-4000-8000-000000000001';
const customId = '10000000-0000-4000-8000-000000000002';
const sourceId = '10000000-0000-4000-8000-000000000003';
const registry = getActionRegistryV2();

beforeAll(() => {
  if (!registry.get('clients.duplicate', 1)) registerClientActions();
});

it.each([
  ['built-in', 'net_14', undefined, 'net_14'],
  ['active', customId, true, customId],
  ['legacy', 'By agreement', undefined, null],
  ['archived', customId, false, null],
  ['missing', customId, undefined, null],
] as const)('duplicates clients with %s terms, copying only assignable terms', async (_, payment_terms, active, expected) => {
  const source = { client_id: sourceId, client_name: 'Source', payment_terms, default_currency_code: 'USD' };
  let inserted: Record<string, unknown> | undefined;
  const trx = (name: string) => {
    if (name === 'information_schema.columns') {
      return { select: () => ({ where: () => Object.keys(source).map(column_name => ({ column_name })) }) };
    }
    if (name === 'clients') return {
      where(column: string, id: string) {
        if (column === 'client_id') return { first: () => id === sourceId ? source : inserted };
        return this;
      },
      insert(row: Record<string, unknown>) {
        inserted = row;
        return { returning: () => [row] };
      },
    };
    if (name === 'tenant_payment_terms') return {
      where() { return this; },
      first: () => active === undefined ? undefined : { is_active: active },
    };
    if (name === 'tenants') return { where() { return this; }, first: () => ({ product_code: 'psa' }) };
    throw new Error(`Unexpected table ${name}`);
  };

  const result = await registry.get('clients.duplicate', 1)!.handler(
    { source_client_id: sourceId, client_name: 'Duplicate', copy_tags: false, copy_locations: false },
    { trx, tenantId, actorUserId: tenantId } as any,
  );

  expect(result.duplicate_client.client_id).toBe(inserted?.client_id);
  expect(inserted).toMatchObject({ client_name: 'Duplicate', payment_terms: expected });
  expect(source.payment_terms).toBe(payment_terms);
});
