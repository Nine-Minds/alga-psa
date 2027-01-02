import { describe, expect, it, vi, beforeEach } from 'vitest';

const resolveSyncTargetMock = vi.hoisted(() => vi.fn());
const resolveGuardedMock = vi.hoisted(() => vi.fn());
const tenantDbMock = vi.hoisted(() => vi.fn());
const listErroredMock = vi.hoisted(() => vi.fn());
const enqueueMock = vi.hoisted(() => vi.fn());
const getByIdMock = vi.hoisted(() => vi.fn());
const batchSelectMock = vi.hoisted(() => vi.fn());
const grants = vi.hoisted(() => new Set<string>());

vi.mock('@alga-psa/auth', () => ({ withAuth: (fn: unknown) => fn }));
vi.mock('@alga-psa/auth/rbac', () => ({
  hasPermission: vi.fn(async (_user: unknown, resource: string, action: string) => grants.has(`${resource}:${action}`))
}));
vi.mock('@alga-psa/db', () => ({
  createTenantKnex: vi.fn(async () => ({ knex: (name: string) => builder(currentTables[name] ?? []) })),
  tenantDb: tenantDbMock,
  writeAccountingAudit: vi.fn(async () => undefined)
}));
vi.mock('../services/accountingSync/syncTarget', () => ({
  resolveSyncTarget: resolveSyncTargetMock,
  resolveGuardedSyncTarget: resolveGuardedMock
}));
vi.mock('../services/accountingSync/syncOperationsRepository', () => ({
  SyncOperationsRepository: vi.fn().mockImplementation(function () {
    return { listErrored: listErroredMock, enqueue: enqueueMock, getById: getByIdMock };
  })
}));
vi.mock('@alga-psa/integrations/lib/qbo/qboClientService', () => ({
  getStoredQboCredentialsMap: vi.fn(async () => ({})),
  QboClientService: { create: vi.fn() },
  resolveTenantQboEnvironment: vi.fn()
}));
vi.mock('@alga-psa/integrations/lib/xero/xeroClientService', () => ({ getStoredXeroConnections: vi.fn(async () => ({})) }));
vi.mock('@alga-psa/integrations/lib/providerDisconnect', () => ({ PROVIDER_XERO: 'xero', PROVIDER_QBO: 'qbo' }));

import { getErroredSyncOperations, getInvoiceSyncOutcome, getInvoiceSyncStatuses, queueInvoiceSync } from './accountingSyncActions';

const TENANT = 'tenant-1';
const USER = { user_id: 'u1', roles: [] } as any;
const UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;

function builder(rows: unknown[]): any {
  const b: any = {};
  for (const m of ['where', 'whereIn', 'whereNull', 'whereNot', 'orderBy', 'join', 'orWhere']) b[m] = () => b;
  b.select = (...cols: string[]) => { batchSelectMock(cols); return b; };
  b.first = async () => rows[0];
  b.then = (resolve: (v: unknown[]) => unknown) => Promise.resolve(rows).then(resolve);
  return b;
}

let currentTables: Record<string, unknown[]> = {};
function mockTables(tables: Record<string, unknown[]>) {
  currentTables = tables;
  tenantDbMock.mockImplementation(() => ({
    table: (name: string) => builder(tables[name.split(' ')[0]] ?? []),
    tenantJoin: (b: unknown) => b
  }));
}

const target = { integration: { adapterType: 'quickbooks_online', targetRealm: 'realm-1' }, adapter: {} };

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv('EDITION', 'ee');
  grants.clear();
  for (const action of ['catalog_read', 'connections_manage', 'mappings_manage', 'exports_execute']) {
    grants.add(`accounting_integrations:${action}`);
  }
  resolveSyncTargetMock.mockResolvedValue(target);
  resolveGuardedMock.mockResolvedValue({ status: 'ready', target });
  enqueueMock.mockResolvedValue({ op_id: 'op-1' });
});

describe('queueInvoiceSync status guard', () => {
  it.each(['cancelled', 'paid'])('refuses a %s invoice and enqueues nothing', async (status) => {
    mockTables({ invoices: [{ status }] });
    const result = await (queueInvoiceSync as any)(USER, { tenant: TENANT }, 'inv-1');
    expect(result.queued).toBe(false);
    expect(result.error).toBeTruthy();
    expect(result.reason).toBe(status);
    expect(enqueueMock).not.toHaveBeenCalled();
  });

  it('queues a sent invoice and returns the op id', async () => {
    mockTables({ invoices: [{ status: 'sent' }] });
    const result = await (queueInvoiceSync as any)(USER, { tenant: TENANT }, 'inv-1');
    expect(result).toEqual({ queued: true, opId: 'op-1' });
    expect(enqueueMock).toHaveBeenCalledTimes(1);
  });

  it('refuses a missing invoice', async () => {
    mockTables({ invoices: [] });
    const result = await (queueInvoiceSync as any)(USER, { tenant: TENANT }, 'inv-x');
    expect(result.queued).toBe(false);
    expect(enqueueMock).not.toHaveBeenCalled();
  });
});

describe('getErroredSyncOperations', () => {
  const op = (over: Record<string, unknown>) => ({
    op_id: 'aaaaaaaa-0000-0000-0000-000000000001', alga_entity_type: 'invoice',
    alga_entity_id: 'bbbbbbbb-0000-0000-0000-000000000001', operation: 'export_invoice', status: 'failed',
    attempts: 1, last_error: 'boom', created_at: '2026-01-01T00:00:00Z', processed_at: null, ...over
  });

  it('scopes to the resolved adapter and realm and returns names, never UUIDs; deleted entities get null', async () => {
    listErroredMock.mockResolvedValue([
      op({}),
      op({ op_id: 'op2', alga_entity_id: 'gone-id', status: 'skipped' }),
      op({ op_id: 'op3', alga_entity_type: 'vendor_bill', alga_entity_id: 'bill-1', operation: 'export_vendor_bill' }),
      op({ op_id: 'op4', alga_entity_type: 'client', alga_entity_id: 'client-1', operation: 'export_invoice' }),
      op({ op_id: 'op5', alga_entity_type: 'invoice_payment', alga_entity_id: 'pay-1', operation: 'record_payment' }),
      op({ op_id: 'op6', alga_entity_type: 'credit_allocation', alga_entity_id: 'alloc-1', operation: 'apply_credit' }),
      op({ op_id: 'op7', alga_entity_type: 'invoice_payment', alga_entity_id: 'pay-gone', operation: 'record_payment' })
    ]);
    mockTables({
      invoices: [{ invoice_id: 'bbbbbbbb-0000-0000-0000-000000000001', invoice_number: 'INV-26-10-000002', invoice_type: 'standard' }],
      vendor_bills: [{ bill_id: 'bill-1', bill_number: 'BILL-9' }],
      accounting_export_lines: [{ document_id: 'bbbbbbbb-0000-0000-0000-000000000001', export_type: 'invoice', batch_id: 'batch-1', queued_at: '2026-01-02' },
        { document_id: 'bill-1', export_type: 'vendor_bill', batch_id: 'batch-2', queued_at: '2026-01-03' }],
      invoice_payments: [{ payment_id: 'pay-1', invoice_number: 'INV-26-10-000007' }],
      credit_allocations: [{ allocation_id: 'alloc-1', invoice_number: 'INV-26-10-000008' }]
    });
    const rows = await (getErroredSyncOperations as any)(USER, { tenant: TENANT }, { preferredAdapterType: 'quickbooks_online' });

    expect(listErroredMock).toHaveBeenCalledWith(TENANT, 'quickbooks_online', 'realm-1', expect.anything());
    expect(rows.map((r: any) => r.displayName)).toEqual([
      'INV-26-10-000002', null, 'BILL-9', null, 'INV-26-10-000007', 'INV-26-10-000008', null
    ]);
    expect(rows.map((r: any) => r.entityKind)).toEqual([
      'invoice', 'invoice', 'vendor_bill', 'other', 'payment', 'credit_application', 'payment'
    ]);
    expect(batchSelectMock).toHaveBeenCalledWith(['payment.payment_id', 'inv.invoice_number']);
    expect(batchSelectMock).toHaveBeenCalledWith(['allocation.allocation_id', 'inv.invoice_number']);
    expect(batchSelectMock).toHaveBeenCalledWith(expect.arrayContaining(['line.document_id']));
    expect(batchSelectMock.mock.calls.flat(2)).not.toContain('line.invoice_id');
    expect(rows[0].batchId).toBe('batch-1');
    expect(rows[1].batchId).toBeNull();
    expect(rows[2].batchId).toBe('batch-2');
    for (const r of rows) {
      expect(r.displayName ?? '').not.toMatch(UUID_RE);
    }
  });

  const grantOnly = (...actions: string[]) => {
    grants.clear();
    for (const action of actions) grants.add(`accounting_integrations:${action}`);
  };
  const list = () => (getErroredSyncOperations as any)(USER, { tenant: TENANT }, {});

  const expectNoRead = () => {
    expect(resolveSyncTargetMock).not.toHaveBeenCalled();
    expect(listErroredMock).not.toHaveBeenCalled();
    expect(tenantDbMock).not.toHaveBeenCalled();
  };

  it('refuses a catalog_read-only user before reading anything', async () => {
    grantOnly('catalog_read');
    listErroredMock.mockResolvedValue([op({})]);
    mockTables({});

    await expect(list()).rejects.toThrow('Forbidden');
    expectNoRead();
  });

  it('returns document numbers, error text and batch ids to an exports_execute-only user', async () => {
    grantOnly('exports_execute');
    listErroredMock.mockResolvedValue([op({})]);
    mockTables({
      invoices: [{ invoice_id: 'bbbbbbbb-0000-0000-0000-000000000001', invoice_number: 'INV-1', invoice_type: 'standard' }],
      accounting_export_lines: [{ document_id: 'bbbbbbbb-0000-0000-0000-000000000001', export_type: 'invoice', batch_id: 'batch-1', queued_at: '2026-01-02' }]
    });

    expect(await list()).toEqual([
      expect.objectContaining({ displayName: 'INV-1', lastError: 'boom', batchId: 'batch-1' })
    ]);
  });

  it('refuses a user with no accounting grants', async () => {
    grantOnly();

    await expect(list()).rejects.toThrow('Forbidden');
    expectNoRead();
  });

  it('returns nothing when no target resolves (badge is 0 too)', async () => {
    resolveSyncTargetMock.mockResolvedValue(null);
    expect(await (getErroredSyncOperations as any)(USER, { tenant: TENANT }, {})).toEqual([]);
    expect(listErroredMock).not.toHaveBeenCalled();
  });
});

describe('getInvoiceSyncOutcome', () => {
  const run = (op: Record<string, unknown> | undefined) => {
    getByIdMock.mockResolvedValue(op);
    return (getInvoiceSyncOutcome as any)(USER, { tenant: TENANT }, 'inv-1', 'op-1');
  };
  const base = { alga_entity_type: 'invoice', alga_entity_id: 'inv-1', attempts: 0, last_error: null };

  it('maps op status to outcome', async () => {
    expect(await run({ ...base, status: 'done' })).toEqual({ outcome: 'synced' });
    expect(await run({ ...base, status: 'failed', last_error: 'nope' })).toEqual({ outcome: 'failed', reason: 'nope' });
    expect(await run({ ...base, status: 'skipped', last_error: 'cap' })).toEqual({ outcome: 'skipped', reason: 'cap' });
    expect(await run({ ...base, status: 'pending' })).toEqual({ outcome: 'pending' });
    expect(await run({ ...base, status: 'pending', attempts: 1, last_error: 'retry' })).toEqual({ outcome: 'failed', reason: 'retry' });
    expect(await run({ ...base, status: 'in_progress' })).toEqual({ outcome: 'pending' });
  });

  it('is unknown for a missing or foreign op', async () => {
    expect(await run(undefined)).toEqual({ outcome: 'unknown' });
    expect(await run({ ...base, alga_entity_id: 'other', status: 'done' })).toEqual({ outcome: 'unknown' });
  });
});

describe('getInvoiceSyncStatuses', () => {
  it('surfaces failed ops, export_credit_memo ops, manual batch missing_tax_mapping errors, and structured unmappedTaxRegions', async () => {
    resolveSyncTargetMock.mockResolvedValue({
      integration: { adapterType: 'xero', targetRealm: 'xero-conn-1' },
      adapter: {}
    });

    mockTables({
      tenant_external_entity_mappings: [
        {
          alga_entity_id: 'inv-synced',
          external_entity_id: 'xero-inv-9',
          sync_status: 'synced',
          last_synced_at: '2026-06-02T00:00:00Z',
          metadata: { doc_number: 'INV-9' }
        }
      ],
      accounting_sync_operations: [
        {
          alga_entity_id: 'inv-failed-op',
          operation: 'export_credit_memo',
          status: 'failed',
          attempts: 1,
          last_error:
            'Export validation failed: Invoice CN-100 line "Credit" cannot be exported to Xero: tax region California (US-CA) is not mapped to a Xero tax type. Map it in Settings → Integrations → Accounting → Xero → Tax codes, or mark the line explicitly non-taxable.',
          created_at: '2026-06-01T12:00:00Z'
        }
      ],
      accounting_export_errors: [
        {
          document_id: 'inv-manual-batch',
          code: 'missing_tax_mapping',
          message:
            'Invoice INV-200 line "Support" cannot be exported to Xero: tax region New York (US-NY) is not mapped to a Xero tax type.',
          metadata: {
            invoice_id: 'inv-manual-batch',
            tax_region: 'US-NY',
            tax_region_name: 'New York'
          },
          created_at: '2026-06-01T15:00:00Z',
          batch_id: 'batch-manual-1',
          batch_created_at: '2026-06-01T14:59:00Z'
        },
        {
          document_id: 'inv-synced',
          code: 'missing_tax_mapping',
          message: 'Old batch error before sync',
          metadata: { tax_region: 'US-TX', tax_region_name: 'Texas' },
          created_at: '2026-06-01T00:00:00Z',
          batch_id: 'batch-old',
          batch_created_at: '2026-06-01T00:00:00Z'
        }
      ]
    });

    const statuses = await (getInvoiceSyncStatuses as any)(
      USER,
      { tenant: TENANT },
      ['inv-failed-op', 'inv-manual-batch', 'inv-synced']
    );

    expect(statuses['inv-failed-op']).toEqual(expect.objectContaining({
      state: 'error',
      provider: 'xero',
      errorCode: 'missing_tax_mapping',
      unmappedTaxRegions: [{ code: 'US-CA', name: 'California' }]
    }));

    expect(statuses['inv-manual-batch']).toEqual(expect.objectContaining({
      state: 'error',
      provider: 'xero',
      errorCode: 'missing_tax_mapping',
      unmappedTaxRegions: [{ code: 'US-NY', name: 'New York' }],
      error: expect.stringContaining('New York (US-NY)')
    }));

    // Older manual batch error predates mapping.last_synced_at, so synced wins.
    expect(statuses['inv-synced']).toEqual(expect.objectContaining({
      state: 'synced',
      provider: 'xero'
    }));
    expect(statuses['inv-synced'].errorCode).toBeUndefined();
    expect(statuses['inv-synced'].unmappedTaxRegions).toBeUndefined();
  });

  it('compares JS Date timestamps numerically (including processed_at) instead of lexicographical Date.toString()', async () => {
    resolveSyncTargetMock.mockResolvedValue({
      integration: { adapterType: 'xero', targetRealm: 'xero-conn-1' },
      adapter: {}
    });

    // 2026-06-01 is a Monday ("Mon ...") and 2026-06-05 is a Friday ("Fri ...").
    // Lexicographical String(Date) comparison wrongly treats "Mon" > "Fri".
    const monday = new Date('2026-06-01T12:00:00Z');
    const friday = new Date('2026-06-05T12:00:00Z');
    const tuesdaySynced = new Date('2026-06-02T12:00:00Z');
    const wednesdayProcessed = new Date('2026-06-03T12:00:00Z');

    mockTables({
      tenant_external_entity_mappings: [
        {
          alga_entity_id: 'inv-processed-after-sync',
          external_entity_id: 'xero-inv-2',
          sync_status: 'synced',
          last_synced_at: tuesdaySynced,
          updated_at: tuesdaySynced,
          created_at: tuesdaySynced,
          metadata: { doc_number: 'INV-2' }
        }
      ],
      accounting_sync_operations: [
        {
          alga_entity_id: 'inv-date-order',
          operation: 'export_invoice',
          status: 'failed',
          attempts: 1,
          last_error: 'Older Monday error',
          created_at: monday,
          processed_at: monday
        },
        {
          alga_entity_id: 'inv-date-order',
          operation: 'export_invoice',
          status: 'failed',
          attempts: 1,
          last_error: 'Newer Friday error',
          created_at: friday,
          processed_at: friday
        },
        // Created before mapping sync, but failed afterward (processed_at > last_synced_at).
        {
          alga_entity_id: 'inv-processed-after-sync',
          operation: 'export_invoice',
          status: 'failed',
          attempts: 1,
          last_error: 'Failed after sync',
          created_at: monday,
          processed_at: wednesdayProcessed
        }
      ],
      accounting_export_errors: []
    });

    const statuses = await (getInvoiceSyncStatuses as any)(
      USER,
      { tenant: TENANT },
      ['inv-date-order', 'inv-processed-after-sync']
    );

    expect(statuses['inv-date-order']).toEqual(expect.objectContaining({
      state: 'error',
      error: 'Newer Friday error'
    }));
    expect(statuses['inv-processed-after-sync']).toEqual(expect.objectContaining({
      state: 'error',
      error: 'Failed after sync'
    }));
  });

  it('lets a newer pending op override an older terminal failed/skipped op both with and without an existing mapping', async () => {
    resolveSyncTargetMock.mockResolvedValue({
      integration: { adapterType: 'xero', targetRealm: 'xero-conn-1' },
      adapter: {}
    });

    const t1 = new Date('2026-06-01T10:00:00Z');
    const t2 = new Date('2026-06-02T10:00:00Z');
    const t3 = new Date('2026-06-03T10:00:00Z');

    mockTables({
      tenant_external_entity_mappings: [
        {
          alga_entity_id: 'inv-requeued-with-mapping',
          external_entity_id: 'xero-inv-10',
          sync_status: 'synced',
          last_synced_at: t2,
          updated_at: t2,
          created_at: t2,
          metadata: { doc_number: 'INV-10' }
        }
      ],
      accounting_sync_operations: [
        // Case (a): failed at T1, synced at T2, re-queued pending at T3 > T2
        {
          alga_entity_id: 'inv-requeued-with-mapping',
          operation: 'export_invoice',
          status: 'failed',
          attempts: 1,
          last_error: 'Stale failure before sync',
          created_at: t1,
          processed_at: t1
        },
        {
          alga_entity_id: 'inv-requeued-with-mapping',
          operation: 'export_invoice',
          status: 'pending',
          attempts: 0,
          last_error: null,
          created_at: t3,
          processed_at: null
        },
        // Case (b): no mapping yet, failed at T1, re-queued pending at T2 > T1
        {
          alga_entity_id: 'inv-requeued-no-mapping',
          operation: 'export_invoice',
          status: 'skipped',
          attempts: 3,
          last_error: 'Old skipped error',
          created_at: t1,
          processed_at: t1
        },
        {
          alga_entity_id: 'inv-requeued-no-mapping',
          operation: 'export_invoice',
          status: 'pending',
          attempts: 0,
          last_error: null,
          created_at: t2,
          processed_at: null
        }
      ],
      accounting_export_errors: []
    });

    const statuses = await (getInvoiceSyncStatuses as any)(
      USER,
      { tenant: TENANT },
      ['inv-requeued-with-mapping', 'inv-requeued-no-mapping']
    );

    expect(statuses['inv-requeued-with-mapping']).toEqual(expect.objectContaining({
      state: 'queued',
      error: null
    }));
    expect(statuses['inv-requeued-no-mapping']).toEqual(expect.objectContaining({
      state: 'queued',
      error: null
    }));
  });

  it('does not attach stale pre-sync missing_tax_mapping batch diagnostics to a newer unrelated active op error', async () => {
    resolveSyncTargetMock.mockResolvedValue({
      integration: { adapterType: 'xero', targetRealm: 'xero-conn-1' },
      adapter: {}
    });

    const t1BatchError = new Date('2026-06-01T10:00:00Z');
    const t2Synced = new Date('2026-06-02T10:00:00Z');
    const t3UnrelatedOpError = new Date('2026-06-03T10:00:00Z');

    mockTables({
      tenant_external_entity_mappings: [
        {
          alga_entity_id: 'inv-stale-batch-new-503',
          external_entity_id: 'xero-inv-55',
          sync_status: 'synced',
          last_synced_at: t2Synced,
          updated_at: t2Synced,
          created_at: t2Synced,
          metadata: { doc_number: 'INV-55' }
        }
      ],
      accounting_sync_operations: [
        {
          alga_entity_id: 'inv-stale-batch-new-503',
          operation: 'export_invoice',
          status: 'pending',
          attempts: 1,
          last_error: 'Xero API returned HTTP 503 Service Unavailable',
          created_at: t3UnrelatedOpError,
          processed_at: t3UnrelatedOpError
        }
      ],
      accounting_export_errors: [
        {
          document_id: 'inv-stale-batch-new-503',
          code: 'missing_tax_mapping',
          message:
            'Invoice INV-55 line "Support" cannot be exported to Xero: tax region New York (US-NY) is not mapped to a Xero tax type.',
          metadata: {
            invoice_id: 'inv-stale-batch-new-503',
            tax_region: 'US-NY',
            tax_region_name: 'New York'
          },
          created_at: t1BatchError,
          batch_id: 'batch-stale-1',
          batch_created_at: t1BatchError
        }
      ]
    });

    const statuses = await (getInvoiceSyncStatuses as any)(
      USER,
      { tenant: TENANT },
      ['inv-stale-batch-new-503']
    );

    expect(statuses['inv-stale-batch-new-503']).toEqual(expect.objectContaining({
      state: 'error',
      provider: 'xero',
      error: 'Xero API returned HTTP 503 Service Unavailable'
    }));
    expect(statuses['inv-stale-batch-new-503'].errorCode).toBeUndefined();
    expect(statuses['inv-stale-batch-new-503'].unmappedTaxRegions).toBeUndefined();
  });
});
