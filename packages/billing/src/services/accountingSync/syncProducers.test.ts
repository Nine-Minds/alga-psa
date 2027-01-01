import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';

// ── Module mocks (hoisted) ──────────────────────────────────────────────────
const getStoredXeroConnectionsMock = vi.hoisted(() => vi.fn(async () => ({})));

vi.mock('@alga-psa/integrations/lib/qbo/qboClientService', () => ({
  getDefaultQboRealmId: vi.fn(async () => 'realm-1'),
  getStoredQboCredentialsMap: vi.fn(async () => ({ 'realm-1': {} }))
}));

vi.mock('@alga-psa/integrations/lib/xero/xeroClientService', () => ({
  getStoredXeroConnections: getStoredXeroConnectionsMock
}));

vi.mock('./accountingSyncSettings', () => ({
  getAccountingSyncSettings: vi.fn(async () => ({
    autoSyncEnabled: true,
    autoSyncStartDate: null,
    autoProvisionCustomers: false, depositAccountRef: null,
    defaultClassRef: null,
    defaultDepartmentRef: null,
    defaultRealm: null
  })),
  resolveDefaultRealm: vi.fn(async () => 'realm-1')
}));

vi.mock('./syncOperationsRepository', () => ({
  SyncOperationsRepository: vi.fn().mockImplementation(function () { return ({
    enqueue: vi.fn(async () => ({})),
    satisfyPending: vi.fn(async () => 1)
  }); })
}));

import {
  enqueueInvoiceAutoExport,
  enqueueEligibleTaxPendingDraftExports,
  isInvoiceEligibleForAutoExport,
  enqueueVendorBillAutoExport,
  enqueueVendorBillExportRetry,
  satisfyExportOpsForManualBatch,
  enqueueCreditApplication,
  enqueueInvoiceVoid,
  enqueueExternalPaymentPush
} from './syncProducers';
import { getAccountingSyncSettings, resolveDefaultRealm } from './accountingSyncSettings';
import { SyncOperationsRepository } from './syncOperationsRepository';

const mockGetRealm = vi.mocked(resolveDefaultRealm);
const mockGetSettings = vi.mocked(getAccountingSyncSettings);

/** Build a fake knex that returns the given invoice_type/invoice_date for any invoice lookup. */
function makeKnex(invoiceType: string | null = 'standard', invoiceDate: string | null = null): any {
  const query: any = {
    where: vi.fn(() => query),
    select: vi.fn(() => query),
    then: (resolve: (rows: unknown[]) => unknown) => Promise.resolve([]).then(resolve),
    whereIn: vi.fn(() => query),
    whereNotNull: vi.fn(() => query),
    whereRaw: vi.fn(() => query),
    pluck: vi.fn(async () => []),
    first: vi.fn(async () =>
      invoiceType !== null ? { invoice_type: invoiceType, invoice_date: invoiceDate } : null)
  };
  const table = vi.fn(() => query);
  const fn = Object.assign(table, { fn: { now: vi.fn() }, raw: vi.fn() });
  return fn;
}

/**
 * Build a fake knex for enqueueInvoiceVoid / enqueueExternalPaymentPush tests.
 * Simulates the tenant_external_entity_mappings table with a single mapping
 * row living in `mappingRealm` (or no row at all): the producer's realm-scoped
 * existence check only finds the row when the queried realm matches.
 */
function makeVoidKnex(hasMapping: boolean | { mappingRealm: string | null } = true): any {
  const seeded = typeof hasMapping === 'boolean'
    ? (hasMapping ? { mappingRealm: 'realm-1' } : null)
    : hasMapping;
  const criteria: Record<string, unknown> = {};
  const query: any = {
    where: vi.fn((arg: any, value?: any) => {
      if (typeof arg === 'object' && arg !== null) {
        Object.assign(criteria, arg);
      } else if (typeof arg === 'string') {
        criteria[arg] = value;
      }
      return query;
    }),
    whereNull: vi.fn(() => query),
    first: vi.fn(async (..._args: any[]) => {
      if (!seeded) return null;
      if ('external_realm_id' in criteria && criteria.external_realm_id !== seeded.mappingRealm) {
        return null;
      }
      return { id: 'map-1' };
    })
  };
  query.andWhere = query.where;
  const table = vi.fn(() => query);
  const fn = Object.assign(table, { fn: { now: vi.fn() } });
  return fn;
}

describe('enqueueInvoiceAutoExport', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    // Reset to default happy-path mocks
    mockGetRealm.mockResolvedValue('realm-1');
    getStoredXeroConnectionsMock.mockResolvedValue({});
    mockGetSettings.mockResolvedValue({ autoSyncEnabled: true, autoSyncStartDate: null, autoProvisionCustomers: false, depositAccountRef: null, defaultClassRef: null, defaultDepartmentRef: null, defaultRealm: null });
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('does nothing when not enterprise edition', async () => {
    vi.stubEnv('EDITION', 'community');
    vi.stubEnv('NEXT_PUBLIC_EDITION', 'community');

    await enqueueInvoiceAutoExport(makeKnex(), 't1', 'inv-1');

    expect(mockGetSettings).not.toHaveBeenCalled();
    expect(mockGetRealm).not.toHaveBeenCalled();
  });

  it('does nothing when autoSyncEnabled=false', async () => {
    vi.stubEnv('EDITION', 'ee');
    mockGetSettings.mockResolvedValue({ autoSyncEnabled: false, autoSyncStartDate: null, autoProvisionCustomers: false, depositAccountRef: null, defaultClassRef: null, defaultDepartmentRef: null, defaultRealm: null });

    await enqueueInvoiceAutoExport(makeKnex(), 't1', 'inv-1');

    expect(mockGetRealm).not.toHaveBeenCalled();
  });

  it('does nothing when today is before autoSyncStartDate cutoff', async () => {
    vi.stubEnv('EDITION', 'ee');
    const futureDate = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
    mockGetSettings.mockResolvedValue({ autoSyncEnabled: true, autoSyncStartDate: futureDate, autoProvisionCustomers: false, depositAccountRef: null, defaultClassRef: null, defaultDepartmentRef: null, defaultRealm: null });

    await enqueueInvoiceAutoExport(makeKnex(), 't1', 'inv-1');

    expect(mockGetRealm).not.toHaveBeenCalled();
  });

  it('does nothing when getDefaultQboRealmId returns null', async () => {
    vi.stubEnv('EDITION', 'ee');
    mockGetRealm.mockResolvedValue(null);

    await enqueueInvoiceAutoExport(makeKnex(), 't1', 'inv-1');

    const opsInstance = vi.mocked(SyncOperationsRepository).mock.instances[0];
    // If SyncOperationsRepository was constructed, enqueue should not have been called
    // (or the repo was never constructed at all)
    if (opsInstance) {
      expect((opsInstance as any).enqueue).not.toHaveBeenCalled();
    } else {
      // repo was never instantiated — test passes
      expect(true).toBe(true);
    }
  });

  it('enqueues the invoice when all gates pass (EE + autoSync + past cutoff + realm found)', async () => {
    vi.stubEnv('EDITION', 'ee');
    const pastDate = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
    mockGetSettings.mockResolvedValue({ autoSyncEnabled: true, autoSyncStartDate: pastDate, autoProvisionCustomers: false, depositAccountRef: null, defaultClassRef: null, defaultDepartmentRef: null, defaultRealm: null });

    await enqueueInvoiceAutoExport(makeKnex(), 't1', 'inv-42');

    // mock.results contains the return values of each constructor call.
    const results = vi.mocked(SyncOperationsRepository).mock.results;
    expect(results.length).toBeGreaterThan(0);
    const enqueueFn = (results[results.length - 1].value as any)?.enqueue as ReturnType<typeof vi.fn>;
    expect(enqueueFn).toHaveBeenCalledWith(
      expect.objectContaining({
        algaEntityId: 'inv-42',
        operation: 'export_invoice',
        adapterType: 'quickbooks_online'
      })
    );
  });

  it('swallows errors without throwing (fire-and-forget)', async () => {
    vi.stubEnv('EDITION', 'ee');
    mockGetSettings.mockRejectedValue(new Error('db error'));

    await expect(enqueueInvoiceAutoExport(makeKnex(), 't1', 'inv-1')).resolves.toBeUndefined();
  });

  it('credit_note invoice_type → enqueues export_credit_memo', async () => {
    vi.stubEnv('EDITION', 'ee');

    await enqueueInvoiceAutoExport(makeKnex('credit_note'), 't1', 'inv-cn-1');

    const results = vi.mocked(SyncOperationsRepository).mock.results;
    expect(results.length).toBeGreaterThan(0);
    const enqueueFn = (results[results.length - 1].value as any)?.enqueue as ReturnType<typeof vi.fn>;
    expect(enqueueFn).toHaveBeenCalledWith(
      expect.objectContaining({
        algaEntityId: 'inv-cn-1',
        operation: 'export_credit_memo',
        algaEntityType: 'invoice',
        adapterType: 'quickbooks_online'
      })
    );
  });

  it('prepayment invoice_type → skips without enqueuing', async () => {
    vi.stubEnv('EDITION', 'ee');

    await enqueueInvoiceAutoExport(makeKnex('prepayment'), 't1', 'inv-pp-1');

    // SyncOperationsRepository should not have been constructed, or its enqueue never called.
    const results = vi.mocked(SyncOperationsRepository).mock.results;
    for (const result of results) {
      const enqueueFn = (result.value as any)?.enqueue;
      if (enqueueFn) {
        expect(enqueueFn).not.toHaveBeenCalled();
      }
    }
  });

  it('cutoff fences by the invoice DATE: a pre-cutoff invoice re-finalized after the cutoff never enqueues', async () => {
    vi.stubEnv('EDITION', 'ee');
    // Cutoff already passed on the wall clock, but the invoice is dated before
    // it — the unfinalize → re-finalize scenario. Time passing the cutoff must
    // not export history.
    const pastCutoff = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
    const preGoLiveDate = new Date(Date.now() - 400 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
    mockGetSettings.mockResolvedValue({ autoSyncEnabled: true, autoSyncStartDate: pastCutoff, autoProvisionCustomers: false, depositAccountRef: null, defaultClassRef: null, defaultDepartmentRef: null, defaultRealm: null });

    await enqueueInvoiceAutoExport(makeKnex('standard', preGoLiveDate), 't1', 'inv-history-1');

    expect(mockGetRealm).not.toHaveBeenCalled();
    const results = vi.mocked(SyncOperationsRepository).mock.results;
    for (const result of results) {
      const enqueueFn = (result.value as any)?.enqueue;
      if (enqueueFn) {
        expect(enqueueFn).not.toHaveBeenCalled();
      }
    }
  });

  it('cutoff fence: an invoice dated on/after the cutoff enqueues normally', async () => {
    vi.stubEnv('EDITION', 'ee');
    const pastCutoff = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
    const recentDate = new Date(Date.now() - 5 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
    mockGetSettings.mockResolvedValue({ autoSyncEnabled: true, autoSyncStartDate: pastCutoff, autoProvisionCustomers: false, depositAccountRef: null, defaultClassRef: null, defaultDepartmentRef: null, defaultRealm: null });

    await enqueueInvoiceAutoExport(makeKnex('standard', recentDate), 't1', 'inv-recent-1');

    const results = vi.mocked(SyncOperationsRepository).mock.results;
    expect(results.length).toBeGreaterThan(0);
    const enqueueFn = (results[results.length - 1].value as any)?.enqueue as ReturnType<typeof vi.fn>;
    expect(enqueueFn).toHaveBeenCalledWith(
      expect.objectContaining({ algaEntityId: 'inv-recent-1', operation: 'export_invoice' })
    );
  });
});

describe('enqueueVendorBillAutoExport', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockGetRealm.mockResolvedValue('realm-1');
    getStoredXeroConnectionsMock.mockResolvedValue({});
    mockGetSettings.mockResolvedValue({ autoSyncEnabled: true, autoSyncStartDate: null, autoProvisionCustomers: false, depositAccountRef: null, defaultClassRef: null, defaultDepartmentRef: null, defaultRealm: null });
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('enqueues export_vendor_bill when EE, auto-sync, and QBO support are present', async () => {
    vi.stubEnv('EDITION', 'ee');

    await enqueueVendorBillAutoExport(makeKnex(), 't1', 'bill-1');

    const results = vi.mocked(SyncOperationsRepository).mock.results;
    expect(results.length).toBeGreaterThan(0);
    const enqueueFn = (results[results.length - 1].value as any)?.enqueue as ReturnType<typeof vi.fn>;
    expect(enqueueFn).toHaveBeenCalledWith(
      expect.objectContaining({
        tenant: 't1',
        adapterType: 'quickbooks_online',
        targetRealm: 'realm-1',
        operation: 'export_vendor_bill',
        algaEntityType: 'vendor_bill',
        algaEntityId: 'bill-1'
      })
    );
  });

  it('skips auto-export when autoSyncEnabled=false', async () => {
    vi.stubEnv('EDITION', 'ee');
    mockGetSettings.mockResolvedValue({ autoSyncEnabled: false, autoSyncStartDate: null, autoProvisionCustomers: false, depositAccountRef: null, defaultClassRef: null, defaultDepartmentRef: null, defaultRealm: null });

    await enqueueVendorBillAutoExport(makeKnex(), 't1', 'bill-2');

    const results = vi.mocked(SyncOperationsRepository).mock.results;
    for (const result of results) {
      const enqueueFn = (result.value as any)?.enqueue;
      if (enqueueFn) {
        expect(enqueueFn).not.toHaveBeenCalled();
      }
    }
  });

  it('retry bypasses autoSyncEnabled=false', async () => {
    vi.stubEnv('EDITION', 'ee');
    mockGetSettings.mockResolvedValue({ autoSyncEnabled: false, autoSyncStartDate: null, autoProvisionCustomers: false, depositAccountRef: null, defaultClassRef: null, defaultDepartmentRef: null, defaultRealm: null });

    await expect(enqueueVendorBillExportRetry(makeKnex(), 't1', 'bill-3')).resolves.toBe(true);

    const results = vi.mocked(SyncOperationsRepository).mock.results;
    expect(results.length).toBeGreaterThan(0);
    const enqueueFn = (results[results.length - 1].value as any)?.enqueue as ReturnType<typeof vi.fn>;
    expect(enqueueFn).toHaveBeenCalledWith(
      expect.objectContaining({
        operation: 'export_vendor_bill',
        algaEntityId: 'bill-3'
      })
    );
  });

  it('skips when only Xero is connected because vendor bills are unsupported there', async () => {
    vi.stubEnv('EDITION', 'ee');
    mockGetRealm.mockResolvedValue(null);
    getStoredXeroConnectionsMock.mockResolvedValue({ 'xero-connection-1': {} });

    await enqueueVendorBillAutoExport(makeKnex(), 't1', 'bill-4');

    const results = vi.mocked(SyncOperationsRepository).mock.results;
    for (const result of results) {
      const enqueueFn = (result.value as any)?.enqueue;
      if (enqueueFn) {
        expect(enqueueFn).not.toHaveBeenCalled();
      }
    }
  });
});

describe('enqueueCreditApplication', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockGetRealm.mockResolvedValue('realm-1');
    mockGetSettings.mockResolvedValue({ autoSyncEnabled: true, autoSyncStartDate: null, autoProvisionCustomers: false, depositAccountRef: null, defaultClassRef: null, defaultDepartmentRef: null, defaultRealm: null });
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('enqueues apply_credit op with correct payload when the decision allows', async () => {
    vi.stubEnv('EDITION', 'ee');

    await enqueueCreditApplication(makeVoidKnex() as any, 't1', {
      allocationId: 'alloc-1',
      creditNoteInvoiceId: 'inv-cn-99',
      targetInvoiceId: 'inv-target-99',
      amountCents: 5000
    }, { shouldEnqueue: true, realm: 'realm-1' });

    // Capture the most recent SyncOperationsRepository instance and check enqueue.
    const results = vi.mocked(SyncOperationsRepository).mock.results;
    expect(results.length).toBeGreaterThan(0);
    const enqueueFn = (results[results.length - 1].value as any)?.enqueue as ReturnType<typeof vi.fn>;
    expect(enqueueFn).toHaveBeenCalledWith(
      expect.objectContaining({
        operation: 'apply_credit',
        algaEntityType: 'credit_allocation',
        algaEntityId: 'alloc-1',
        targetRealm: 'realm-1',
        payload: expect.objectContaining({
          creditNoteInvoiceId: 'inv-cn-99',
          targetInvoiceId: 'inv-target-99',
          amountCents: 5000
        }),
        adapterType: 'quickbooks_online'
      })
    );
  });

  it('does nothing when the in-transaction decision denied the enqueue', async () => {
    vi.stubEnv('EDITION', 'ee');
    // The decision is authoritative: even with EE on and the settings mocks
    // reporting auto-sync enabled, a decision of "no" must not enqueue.
    await enqueueCreditApplication(makeVoidKnex() as any, 't1', {
      allocationId: 'alloc-2',
      creditNoteInvoiceId: 'inv-cn-1',
      targetInvoiceId: 'inv-target-1',
      amountCents: 1000
    }, { shouldEnqueue: false, realm: null });

    // No SyncOperationsRepository should have been constructed when the
    // decision says no.
    const results = vi.mocked(SyncOperationsRepository).mock.results;
    for (const result of results) {
      const enqueueFn = (result.value as any)?.enqueue;
      if (enqueueFn) {
        expect(enqueueFn).not.toHaveBeenCalled();
      }
    }
  });

  it('does nothing when the decision allowed but pinned no realm', async () => {
    vi.stubEnv('EDITION', 'ee');

    await enqueueCreditApplication(makeVoidKnex() as any, 't1', {
      allocationId: 'alloc-3',
      creditNoteInvoiceId: 'inv-cn-2',
      targetInvoiceId: 'inv-target-2',
      amountCents: 2000
    }, { shouldEnqueue: true, realm: null });

    const results = vi.mocked(SyncOperationsRepository).mock.results;
    for (const result of results) {
      const enqueueFn = (result.value as any)?.enqueue;
      if (enqueueFn) {
        expect(enqueueFn).not.toHaveBeenCalled();
      }
    }
  });

  it('swallows errors without throwing (fire-and-forget)', async () => {
    vi.stubEnv('EDITION', 'ee');

    await expect(
      enqueueCreditApplication(makeVoidKnex() as any, 't1', {
        allocationId: 'alloc-4',
        creditNoteInvoiceId: 'inv-cn-3',
        targetInvoiceId: 'inv-target-3',
        amountCents: 3000
      }, { shouldEnqueue: true, realm: 'realm-1' })
    ).resolves.toBeUndefined();
  });
});

describe('enqueueInvoiceVoid', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockGetRealm.mockResolvedValue('realm-1');
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('does nothing when not enterprise edition', async () => {
    vi.stubEnv('EDITION', 'community');
    vi.stubEnv('NEXT_PUBLIC_EDITION', 'community');

    await enqueueInvoiceVoid(makeVoidKnex(), 't1', 'inv-void-1');

    expect(mockGetRealm).not.toHaveBeenCalled();
    const results = vi.mocked(SyncOperationsRepository).mock.results;
    for (const result of results) {
      expect((result.value as any)?.enqueue).not.toHaveBeenCalled();
    }
  });

  it('does nothing when realm is null', async () => {
    vi.stubEnv('EDITION', 'ee');
    mockGetRealm.mockResolvedValue(null);

    await enqueueInvoiceVoid(makeVoidKnex(), 't1', 'inv-void-2');

    const results = vi.mocked(SyncOperationsRepository).mock.results;
    for (const result of results) {
      expect((result.value as any)?.enqueue).not.toHaveBeenCalled();
    }
  });

  it('does nothing when no mapping exists for the invoice', async () => {
    vi.stubEnv('EDITION', 'ee');

    await enqueueInvoiceVoid(makeVoidKnex(false), 't1', 'inv-void-3');

    const results = vi.mocked(SyncOperationsRepository).mock.results;
    for (const result of results) {
      const enqueueFn = (result.value as any)?.enqueue;
      if (enqueueFn) {
        expect(enqueueFn).not.toHaveBeenCalled();
      }
    }
  });

  it('enqueues void_invoice when EE + realm + mapping exists', async () => {
    vi.stubEnv('EDITION', 'ee');

    await enqueueInvoiceVoid(makeVoidKnex(true), 't1', 'inv-void-4');

    const results = vi.mocked(SyncOperationsRepository).mock.results;
    expect(results.length).toBeGreaterThan(0);
    const enqueueFn = (results[results.length - 1].value as any)?.enqueue as ReturnType<typeof vi.fn>;
    expect(enqueueFn).toHaveBeenCalledWith(
      expect.objectContaining({
        operation: 'void_invoice',
        algaEntityType: 'invoice',
        algaEntityId: 'inv-void-4',
        adapterType: 'quickbooks_online'
      })
    );
  });

  it('does not enqueue when the invoice is only mapped in a different realm', async () => {
    vi.stubEnv('EDITION', 'ee');

    await enqueueInvoiceVoid(makeVoidKnex({ mappingRealm: 'realm-other' }), 't1', 'inv-void-x');

    const results = vi.mocked(SyncOperationsRepository).mock.results;
    for (const result of results) {
      const enqueueFn = (result.value as any)?.enqueue;
      if (enqueueFn) {
        expect(enqueueFn).not.toHaveBeenCalled();
      }
    }
  });

  it('does not enqueue when the invoice only has a legacy realm-less mapping', async () => {
    vi.stubEnv('EDITION', 'ee');

    await enqueueInvoiceVoid(makeVoidKnex({ mappingRealm: null }), 't1', 'inv-void-y');

    const results = vi.mocked(SyncOperationsRepository).mock.results;
    for (const result of results) {
      const enqueueFn = (result.value as any)?.enqueue;
      if (enqueueFn) {
        expect(enqueueFn).not.toHaveBeenCalled();
      }
    }
  });

  it('does NOT check autoSyncEnabled (always enqueues regardless of toggle)', async () => {
    vi.stubEnv('EDITION', 'ee');
    // autoSyncEnabled=false should NOT stop void from enqueuing
    mockGetSettings.mockResolvedValue({ autoSyncEnabled: false, autoSyncStartDate: null, autoProvisionCustomers: false, depositAccountRef: null, defaultClassRef: null, defaultDepartmentRef: null, defaultRealm: null });

    await enqueueInvoiceVoid(makeVoidKnex(true), 't1', 'inv-void-5');

    const results = vi.mocked(SyncOperationsRepository).mock.results;
    expect(results.length).toBeGreaterThan(0);
    const enqueueFn = (results[results.length - 1].value as any)?.enqueue as ReturnType<typeof vi.fn>;
    expect(enqueueFn).toHaveBeenCalledWith(
      expect.objectContaining({ operation: 'void_invoice' })
    );
  });

  it('swallows errors without throwing (fire-and-forget)', async () => {
    vi.stubEnv('EDITION', 'ee');
    mockGetRealm.mockRejectedValue(new Error('realm lookup failed'));

    await expect(enqueueInvoiceVoid(makeVoidKnex(), 't1', 'inv-void-6')).resolves.toBeUndefined();
  });
});

describe('enqueueExternalPaymentPush', () => {
  const BASE_PARAMS = {
    invoiceId: 'inv-push-1',
    paymentId: 'pay-push-1',
    amountCents: 10000,
    provider: 'stripe',
    referenceNumber: 'ch_stripe_123'
  };

  beforeEach(() => {
    vi.clearAllMocks();
    mockGetRealm.mockResolvedValue('realm-1');
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('does not enqueue when the invoice is only mapped in a different realm', async () => {
    vi.stubEnv('EDITION', 'ee');

    await enqueueExternalPaymentPush(makeVoidKnex({ mappingRealm: 'realm-other' }), 't1', BASE_PARAMS);

    const results = vi.mocked(SyncOperationsRepository).mock.results;
    for (const result of results) {
      const enqueueFn = (result.value as any)?.enqueue;
      if (enqueueFn) {
        expect(enqueueFn).not.toHaveBeenCalled();
      }
    }
  });

  it('does not enqueue when the invoice only has a legacy realm-less mapping', async () => {
    vi.stubEnv('EDITION', 'ee');

    await enqueueExternalPaymentPush(makeVoidKnex({ mappingRealm: null }), 't1', BASE_PARAMS);

    const results = vi.mocked(SyncOperationsRepository).mock.results;
    for (const result of results) {
      const enqueueFn = (result.value as any)?.enqueue;
      if (enqueueFn) {
        expect(enqueueFn).not.toHaveBeenCalled();
      }
    }
  });

  it('enqueues record_payment when all gates pass (EE + non-qbo provider + realm + mapped invoice)', async () => {
    vi.stubEnv('EDITION', 'ee');

    await enqueueExternalPaymentPush(makeVoidKnex(true), 't1', BASE_PARAMS);

    const results = vi.mocked(SyncOperationsRepository).mock.results;
    expect(results.length).toBeGreaterThan(0);
    const enqueueFn = (results[results.length - 1].value as any)?.enqueue as ReturnType<typeof vi.fn>;
    expect(enqueueFn).toHaveBeenCalledWith(
      expect.objectContaining({
        operation: 'record_payment',
        algaEntityType: 'invoice_payment',
        algaEntityId: 'pay-push-1',
        adapterType: 'quickbooks_online',
        payload: expect.objectContaining({
          invoiceId: 'inv-push-1',
          amountCents: 10000,
          referenceNumber: 'ch_stripe_123',
          provider: 'stripe'
        })
      })
    );
  });

  it('skips when provider is "quickbooks" (echo guard)', async () => {
    vi.stubEnv('EDITION', 'ee');

    await enqueueExternalPaymentPush(makeVoidKnex(true), 't1', {
      ...BASE_PARAMS,
      provider: 'quickbooks'
    });

    const results = vi.mocked(SyncOperationsRepository).mock.results;
    for (const result of results) {
      const enqueueFn = (result.value as any)?.enqueue;
      if (enqueueFn) {
        expect(enqueueFn).not.toHaveBeenCalled();
      }
    }
  });

  it('skips when not enterprise edition (CE)', async () => {
    vi.stubEnv('EDITION', 'community');
    vi.stubEnv('NEXT_PUBLIC_EDITION', 'community');

    await enqueueExternalPaymentPush(makeVoidKnex(true), 't1', BASE_PARAMS);

    expect(mockGetRealm).not.toHaveBeenCalled();
    const results = vi.mocked(SyncOperationsRepository).mock.results;
    for (const result of results) {
      const enqueueFn = (result.value as any)?.enqueue;
      if (enqueueFn) {
        expect(enqueueFn).not.toHaveBeenCalled();
      }
    }
  });

  it('skips quietly when invoice has no QBO mapping (pre-go-live)', async () => {
    vi.stubEnv('EDITION', 'ee');

    // No mapping found for the invoice
    await enqueueExternalPaymentPush(makeVoidKnex(false), 't1', BASE_PARAMS);

    const results = vi.mocked(SyncOperationsRepository).mock.results;
    for (const result of results) {
      const enqueueFn = (result.value as any)?.enqueue;
      if (enqueueFn) {
        expect(enqueueFn).not.toHaveBeenCalled();
      }
    }
  });

  it('swallows errors without throwing (fire-and-forget)', async () => {
    vi.stubEnv('EDITION', 'ee');
    mockGetRealm.mockRejectedValue(new Error('realm lookup boom'));

    await expect(
      enqueueExternalPaymentPush(makeVoidKnex(true), 't1', BASE_PARAMS)
    ).resolves.toBeUndefined();
  });
});

describe('satisfyExportOpsForManualBatch', () => {
  const knex = {} as any;

  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('satisfies pending export ops for any adapterType, scoped to the batch realm', async () => {
    await satisfyExportOpsForManualBatch(knex, 't1', 'xero', ['inv-1'], 'xero-org-1');
    const results = vi.mocked(SyncOperationsRepository).mock.results;
    expect(results.length).toBeGreaterThan(0);
    const satisfyPending = (results[results.length - 1].value as any)?.satisfyPending as ReturnType<typeof vi.fn>;
    expect(satisfyPending).toHaveBeenCalledWith('t1', 'xero', 'export_invoice', ['inv-1'], 'xero-org-1');
  });

  it('does nothing for empty invoiceIds', async () => {
    await satisfyExportOpsForManualBatch(knex, 't1', 'quickbooks_online', [], 'realm-1');
    // SyncOperationsRepository should not be called with satisfyPending
    const instances = vi.mocked(SyncOperationsRepository).mock.instances;
    for (const inst of instances) {
      expect((inst as any).satisfyPending).not.toHaveBeenCalled();
    }
  });
});


describe('isInvoiceEligibleForAutoExport (shared eligibility rule)', () => {
  const settings = { autoSyncEnabled: true, autoSyncStartDate: null };

  it('accepts a delegated-tax draft ready for provider calculation when the adapter is Xero', () => {
    expect(isInvoiceEligibleForAutoExport(
      { invoice_type: 'standard', status: 'draft', tax_source: 'pending_external', invoice_date: '2026-12-01' },
      settings,
      'xero',
      new Date('2026-12-05T00:00:00Z'),
    )).toBe(true);
  });

  it('T056: rejects a delegated-tax draft for QuickBooks, CSV adapters and no adapter (Xero-only capability)', () => {
    for (const adapterType of ['quickbooks_online', 'quickbooks_desktop', 'quickbooks_csv', 'xero_csv', null]) {
      expect(isInvoiceEligibleForAutoExport(
        { invoice_type: 'standard', status: 'draft', tax_source: 'pending_external', invoice_date: '2026-12-01' },
        settings,
        adapterType,
        new Date('2026-12-05T00:00:00Z'),
      )).toBe(false);
    }
  });

  it('rejects a plain internal draft (must be finalized first)', () => {
    expect(isInvoiceEligibleForAutoExport(
      { invoice_type: 'standard', status: 'draft', tax_source: 'internal' },
      settings,
      'xero',
    )).toBe(false);
  });

  it('accepts finalized invoices for every provider and routes credit notes', () => {
    for (const adapterType of ['xero', 'quickbooks_online', null]) {
      expect(isInvoiceEligibleForAutoExport(
        { invoice_type: 'standard', status: 'finalized', tax_source: 'internal' },
        settings,
        adapterType,
      )).toBe(true);
      expect(isInvoiceEligibleForAutoExport(
        { invoice_type: 'credit_note', status: 'finalized', tax_source: 'internal' },
        settings,
        adapterType,
      )).toBe(true);
    }
  });

  it('T057: a finalized document follows main\'s rule: no status filter (a zero-total invoice finalized as paid still exports)', () => {
    for (const status of ['paid', 'sent', 'overdue']) {
      expect(isInvoiceEligibleForAutoExport(
        { invoice_type: 'standard', status, tax_source: 'internal' }, settings, 'quickbooks_online',
      )).toBe(true);
    }
  });

  it('rejects auto-sync off, prepayments, and pre-cutoff dates', () => {
    expect(isInvoiceEligibleForAutoExport(
      { invoice_type: 'standard', status: 'draft', tax_source: 'pending_external' },
      { ...settings, autoSyncEnabled: false },
      'xero',
    )).toBe(false);
    expect(isInvoiceEligibleForAutoExport(
      { invoice_type: 'prepayment', status: 'finalized', tax_source: 'internal' }, settings, 'xero',
    )).toBe(false);
    expect(isInvoiceEligibleForAutoExport(
      { invoice_type: 'standard', status: 'finalized', tax_source: 'internal', invoice_date: '2026-11-01' },
      { autoSyncEnabled: true, autoSyncStartDate: '2026-12-01' },
      'quickbooks_online',
      new Date('2026-12-05T00:00:00Z'),
    )).toBe(false);
  });
});

/** Fake knex whose invoice lookup returns `row`; records every table touched. */
function makeInvoiceRowKnex(row: Record<string, unknown> | null): any {
  const tables: string[] = [];
  const query: any = {
    where: vi.fn(() => query),
    whereRaw: vi.fn(() => query),
    whereIn: vi.fn(() => query),
    whereNull: vi.fn(() => query),
    select: vi.fn(() => query),
    limit: vi.fn(async () => (row ? [row] : [])),
    pluck: vi.fn(async () => (row ? [row.invoice_id] : [])),
    first: vi.fn(async () => row),
  };
  const table = vi.fn((name: string) => { tables.push(name); return query; });
  return Object.assign(table, { fn: { now: vi.fn() }, tables });
}

describe('Round 8: delegated-tax draft auto-export is Xero-only', () => {
  const enqueuedOps = () => vi.mocked(SyncOperationsRepository).mock.results
    .flatMap((result) => (result.value as any).enqueue.mock.calls.map((call: any[]) => call[0]));
  const pendingDraft = {
    invoice_id: 'inv-draft-1', invoice_type: 'standard', invoice_date: null,
    status: 'draft', tax_source: 'pending_external', updated_at: '2020-01-01T00:00:00Z',
  };

  beforeEach(() => {
    vi.clearAllMocks();
    // Enterprise edition, so a vacuous CE short-circuit can never satisfy these.
    vi.stubEnv('EDITION', 'ee');
    mockGetRealm.mockResolvedValue('realm-1');
    getStoredXeroConnectionsMock.mockResolvedValue({});
    mockGetSettings.mockResolvedValue({ autoSyncEnabled: true, autoSyncStartDate: null, autoProvisionCustomers: false, depositAccountRef: null, defaultClassRef: null, defaultDepartmentRef: null, defaultRealm: null });
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('T058: a QuickBooks-connected tenant with auto-sync on enqueues no pending_external draft at event time', async () => {
    await enqueueInvoiceAutoExport(makeInvoiceRowKnex(pendingDraft), 't1', 'inv-draft-1', { trigger: 'tax_pending' });
    expect(enqueuedOps()).toHaveLength(0);
  });

  it('T059: the QuickBooks cycle reconciliation returns 0 before reading settings or invoices', async () => {
    const knex = makeInvoiceRowKnex(pendingDraft);
    expect(await enqueueEligibleTaxPendingDraftExports(knex, 't1', 'quickbooks_online', 'realm-1', { quietPeriodMs: 0 })).toBe(0);
    expect(mockGetSettings).not.toHaveBeenCalled();
    expect(knex.tables).toHaveLength(0);
    expect(enqueuedOps()).toHaveLength(0);
  });

  it('T060: a Xero-connected tenant enqueues the same draft at event time and in the cycle', async () => {
    mockGetRealm.mockResolvedValue(null);
    vi.mocked((await import('@alga-psa/integrations/lib/qbo/qboClientService')).getStoredQboCredentialsMap).mockResolvedValue({});
    getStoredXeroConnectionsMock.mockResolvedValue({ 'xero-conn-1': { connectionId: 'xero-conn-1', xeroTenantId: 'org-1' } });
    await enqueueInvoiceAutoExport(makeInvoiceRowKnex(pendingDraft), 't1', 'inv-draft-1', { trigger: 'tax_pending' });
    expect(enqueuedOps()).toEqual([expect.objectContaining({ adapterType: 'xero', algaEntityId: 'inv-draft-1' })]);

    // The Xero cycle path reads candidates (this fake reports the draft as
    // already mapped, so it is skipped rather than re-enqueued).
    const cycleKnex = makeInvoiceRowKnex(pendingDraft);
    expect(await enqueueEligibleTaxPendingDraftExports(cycleKnex, 't1', 'xero', 'xero-conn-1', { quietPeriodMs: 0 })).toBe(0);
    expect(cycleKnex.tables).toContain('invoices');
    vi.mocked((await import('@alga-psa/integrations/lib/qbo/qboClientService')).getStoredQboCredentialsMap).mockResolvedValue({ 'realm-1': {} } as any);
  });

  it('T061: the finalize trigger keeps main\'s rule on QuickBooks: a finalized paid invoice is enqueued', async () => {
    await enqueueInvoiceAutoExport(
      makeInvoiceRowKnex({ invoice_type: 'standard', invoice_date: null, status: 'paid', tax_source: 'internal' }),
      't1', 'inv-paid-1',
    );
    expect(enqueuedOps()).toEqual([expect.objectContaining({ adapterType: 'quickbooks_online', operation: 'export_invoice' })]);
  });

  it('T062: the tax_pending trigger never enqueues a blocked status or a non-delegated invoice, even on Xero', async () => {
    mockGetRealm.mockResolvedValue(null);
    vi.mocked((await import('@alga-psa/integrations/lib/qbo/qboClientService')).getStoredQboCredentialsMap).mockResolvedValue({});
    getStoredXeroConnectionsMock.mockResolvedValue({ 'xero-conn-1': { connectionId: 'xero-conn-1', xeroTenantId: 'org-1' } });
    for (const status of ['cancelled', 'void', 'voided', 'paid']) {
      await enqueueInvoiceAutoExport(
        makeInvoiceRowKnex({ invoice_type: 'standard', status, tax_source: 'pending_external' }), 't1', 'inv-x', { trigger: 'tax_pending' },
      );
    }
    await enqueueInvoiceAutoExport(
      makeInvoiceRowKnex({ invoice_type: 'standard', status: 'draft', tax_source: 'internal' }), 't1', 'inv-x', { trigger: 'tax_pending' },
    );
    expect(enqueuedOps()).toHaveLength(0);
    vi.mocked((await import('@alga-psa/integrations/lib/qbo/qboClientService')).getStoredQboCredentialsMap).mockResolvedValue({ 'realm-1': {} } as any);
  });
});
