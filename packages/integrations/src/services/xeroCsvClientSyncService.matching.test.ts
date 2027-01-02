import { beforeEach, describe, expect, it, vi } from 'vitest';

const createTenantKnexMock = vi.fn();
const parseCSVMock = vi.fn();
const unparseCSVMock = vi.fn();
const createClientWithDefaultsMock = vi.fn();
const publishWorkflowEventMock = vi.fn(async (..._args: any[]) => undefined);
const registerAfterCommitMock = vi.fn();
const withSavepointMock = vi.fn();
const canWriteClientBillingMock = vi.fn(async (..._args: any[]) => true);

vi.mock('@alga-psa/db', () => ({
  createTenantKnex: createTenantKnexMock,
  withTransaction: async (knex: any, callback: any) => callback(knex),
  withSavepoint: (...args: any[]) => withSavepointMock(...args),
  registerAfterCommit: (...args: any[]) => registerAfterCommitMock(...args),
  tenantDb: (conn: any, tenant: string) => ({
    table: (table: string) => conn(table).where({ tenant }),
    unscoped: (table: string) => conn(table),
  }),
}));

vi.mock('@alga-psa/core', () => ({
  unparseCSV: unparseCSVMock,
  parseCSV: parseCSVMock,
}));

vi.mock('@alga-psa/core/logger', () => ({
  default: {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  },
}));

vi.mock('@alga-psa/shared/models/clientCreation', () => ({
  createClientWithDefaults: (...args: any[]) => createClientWithDefaultsMock(...args),
}));

vi.mock('@alga-psa/event-bus/publishers', () => ({
  publishWorkflowEvent: (...args: any[]) => publishWorkflowEventMock(...args),
}));

vi.mock('@alga-psa/auth/lib/clientBillingProjection', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@alga-psa/auth/lib/clientBillingProjection')>();
  return {
    ...actual,
    canWriteClientBilling: (...args: any[]) => canWriteClientBillingMock(...args),
  };
});

function createQueryBuilder(rows: unknown[] = [], firstRow: unknown = undefined) {
  const query: any = {
    select: vi.fn(() => query),
    where: vi.fn(() => query),
    whereIn: vi.fn(() => query),
    first: vi.fn(async () => firstRow ?? rows[0]),
    insert: vi.fn(() => query),
    update: vi.fn(() => query),
    returning: vi.fn(async () => rows),
    then: (resolve: (value: unknown[]) => unknown, reject?: (reason?: unknown) => unknown) =>
      Promise.resolve(rows).then(resolve, reject),
  };
  return query;
}

describe('XeroCsvClientSyncService Citus 23505 savepoint fallback and email matching edge cases', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    withSavepointMock.mockImplementation(async (trx: any, callback: any) => callback(trx));
    canWriteClientBillingMock.mockResolvedValue(true);
  });

  it('translates Citus shard-suffixed 23505 client name unique violation inside withSavepoint and continues subsequent rows', async () => {
    let uuidCounter = 0;
    const insertedLocations: unknown[] = [];

    const trxMock: any = vi.fn((table: string) => {
      if (table === 'default_billing_settings') return createQueryBuilder([], { default_currency_code: 'USD' });
      if (table === 'tenants') return createQueryBuilder([], { product_code: 'psa' });
      if (table === 'clients') return createQueryBuilder([]);
      if (table === 'client_locations') {
        const q = createQueryBuilder([{ location_id: 'loc-2', client_id: 'client-2', is_default: true }]);
        q.insert = vi.fn((payload: unknown) => {
          insertedLocations.push(payload);
          return q;
        });
        return q;
      }
      if (table === 'tenant_external_entity_mappings') return createQueryBuilder([]);
      if (table === 'users') return createQueryBuilder([], { user_id: 'user-1' });
      throw new Error(`Unexpected table: ${table}`);
    });
    trxMock.raw = vi.fn(async () => ({ rows: [{ id: `gen-id-${++uuidCounter}` }] }));

    createTenantKnexMock.mockResolvedValue({ knex: trxMock, tenant: 'tenant-1' });
    parseCSVMock.mockReturnValue([
      { '*ContactName': 'Shard Collision Corp', EmailAddress: 'race@example.com' },
      { '*ContactName': 'Next Clean Corp', EmailAddress: 'clean@example.com' },
    ]);

    const citusUniqueErr = Object.assign(
      new Error('insert into "clients_102040" ... duplicate key value violates unique constraint "clients_tenant_client_name_unique_102040"'),
      { code: '23505', constraint: 'clients_tenant_client_name_unique_102040' },
    );

    createClientWithDefaultsMock
      .mockRejectedValueOnce(citusUniqueErr)
      .mockResolvedValueOnce({
        client_id: 'gen-id-2',
        client_name: 'Next Clean Corp',
        billing_email: 'clean@example.com',
        is_inactive: false,
        created_at: new Date().toISOString(),
      });

    const { XeroCsvClientSyncService } = await import('./xeroCsvClientSyncService');
    const service = new XeroCsvClientSyncService();
    const result = await service.importClients(
      'csv',
      { matchBy: 'email', createNewClients: true, updateExistingClients: true },
      'user-1',
    );

    expect(withSavepointMock).toHaveBeenCalledTimes(2);
    expect(result.created).toBe(1);
    expect(result.errors).toHaveLength(1);
    expect(result.errors[0]).toMatchObject({
      rowIndex: 2,
      contactName: 'Shard Collision Corp',
    });
    expect(result.errors[0].error).toMatch(/already exists/i);
    expect(result.errors[0].error).not.toMatch(/clients_tenant_client_name_unique|102040|insert into/i);

    // Only the successful row published CLIENT_CREATED and inserted a location.
    expect(insertedLocations).toHaveLength(1);
    expect(publishWorkflowEventMock).toHaveBeenCalledTimes(1);
    expect(publishWorkflowEventMock.mock.calls[0]?.[0]?.payload?.clientName).toBe('Next Clean Corp');
  });

  it('does not misclassify an unrelated 23505 constraint error as a duplicate client name', async () => {
    let uuidCounter = 0;
    const trxMock: any = vi.fn((table: string) => {
      if (table === 'default_billing_settings') return createQueryBuilder([], { default_currency_code: 'USD' });
      if (table === 'tenants') return createQueryBuilder([], { product_code: 'psa' });
      if (table === 'clients') return createQueryBuilder([]);
      if (table === 'client_locations') return createQueryBuilder([]);
      if (table === 'tenant_external_entity_mappings') return createQueryBuilder([]);
      if (table === 'users') return createQueryBuilder([], { user_id: 'user-1' });
      throw new Error(`Unexpected table: ${table}`);
    });
    trxMock.raw = vi.fn(async () => ({ rows: [{ id: `gen-id-${++uuidCounter}` }] }));

    createTenantKnexMock.mockResolvedValue({ knex: trxMock, tenant: 'tenant-1' });
    parseCSVMock.mockReturnValue([
      { '*ContactName': 'Other Constraint Corp', EmailAddress: 'other@example.com' },
    ]);

    const otherUniqueErr = Object.assign(
      new Error('duplicate key value violates unique constraint "other_unrelated_unique"'),
      { code: '23505', constraint: 'other_unrelated_unique' },
    );
    createClientWithDefaultsMock.mockRejectedValueOnce(otherUniqueErr);

    const { XeroCsvClientSyncService } = await import('./xeroCsvClientSyncService');
    const service = new XeroCsvClientSyncService();
    const result = await service.importClients(
      'csv',
      { matchBy: 'email', createNewClients: true, updateExistingClients: true },
      'user-1',
    );

    expect(result.created).toBe(0);
    expect(result.errors).toHaveLength(1);
    expect(result.errors[0].error).toContain('other_unrelated_unique');
  });

  it('deduplicates multiple default location rows for the same client_id and ignores blank emails during preview', async () => {
    const trxMock: any = vi.fn((table: string) => {
      if (table === 'clients') {
        return createQueryBuilder([
          { client_id: 'c-1', client_name: 'Dedup Corp', billing_email: '   ' },
          { client_id: 'c-2', client_name: 'Blank Email Corp', billing_email: '' },
        ]);
      }
      if (table === 'client_locations') {
        return createQueryBuilder([
          { client_id: 'c-1', email: '  DEDUP@Example.com  ' },
          { client_id: 'c-1', email: 'dedup@example.com' },
          { client_id: 'c-2', email: '   ' },
        ]);
      }
      if (table === 'tenant_external_entity_mappings') return createQueryBuilder([]);
      throw new Error(`Unexpected table: ${table}`);
    });

    createTenantKnexMock.mockResolvedValue({ knex: trxMock, tenant: 'tenant-1' });
    parseCSVMock.mockReturnValue([
      { '*ContactName': 'Dedup Corp', EmailAddress: 'dedup@example.com' },
      { '*ContactName': 'No Email Contact', EmailAddress: '   ' },
    ]);

    const { XeroCsvClientSyncService } = await import('./xeroCsvClientSyncService');
    const service = new XeroCsvClientSyncService();
    const preview = await service.previewClientImport('csv', {
      matchBy: 'email',
      createNewClients: true,
      updateExistingClients: true,
    });

    expect(preview.warnings).toEqual([]);
    expect(preview.toUpdate).toBe(1);
    expect(preview.toCreate).toBe(1);
    expect(preview.rows[0]).toMatchObject({ action: 'update', matchedClientId: 'c-1' });
    expect(preview.rows[1]).toMatchObject({ action: 'create', matchedClientId: null });
  });
});
