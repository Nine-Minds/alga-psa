import { beforeEach, describe, expect, it, vi } from 'vitest';

const { getTemporalClientMock, getConnectionMock, createServiceMock, reconcileAchMock, resolveOwnerMock, heldMock, loggerErrorMock } = vi.hoisted(() => ({
  getTemporalClientMock: vi.fn(),
  getConnectionMock: vi.fn(),
  createServiceMock: vi.fn(),
  reconcileAchMock: vi.fn(async () => undefined),
  resolveOwnerMock: vi.fn<() => Promise<{ owner: string; reason?: string }>>(async () => ({ owner: 'direct' })),
  heldMock: vi.fn(async (_knex: unknown, _tenant: string) => false),
  loggerErrorMock: vi.fn(),
}));
vi.mock('@alga-psa/core/logger', () => ({ default: { error: loggerErrorMock, warn: vi.fn(), info: vi.fn(), debug: vi.fn() } }));

vi.mock('@ee/lib/temporal/client', () => ({ getTemporalClient: getTemporalClientMock }));
vi.mock('@alga-psa/db', () => ({ getConnection: getConnectionMock, tenantDb: vi.fn() }));
vi.mock('@alga-psa/jobs/lib/migrations/tenantHold', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@alga-psa/jobs/lib/migrations/tenantHold')>()),
  isHeldForTenantImport: heldMock,
}));
vi.mock('@ee/lib/payments/AutopayService', () => ({ AutopayService: { create: createServiceMock } }));
vi.mock('@alga-psa/billing/services/invoiceCollectionOwner', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@alga-psa/billing/services/invoiceCollectionOwner')>()),
  resolveInvoiceCollectionOwner: resolveOwnerMock,
}));

import { StripeAutopayPreparationError } from '@ee/lib/payments/stripeAutopayParams';
import {
  StripeAccountRefusalError, StripeTenantAccountMismatchError, StripeTenantUnconfiguredError,
} from '@ee/lib/payments/stripeTenantAccount';
import { executeAutopayAttempt, finishAutopayWithFallback, listAutopayReconcileWork, prepareInvoiceAutopay, startInvoiceAutopayWorkflow } from '../autopay-activities';

describe('listAutopayReconcileWork', () => {
  const candidates = [
    { invoiceId: 'failed', hasOpenAttempt: true },
    { invoiceId: 'completed', hasOpenAttempt: true },
    { invoiceId: 'running', hasOpenAttempt: true },
    { invoiceId: 'older-completed', hasOpenAttempt: true, resumeProtectedAttempt: true },
    { invoiceId: 'ordinary-completed', hasOpenAttempt: true },
    { invoiceId: 'missing', hasOpenAttempt: true },
    { invoiceId: 'cancelled', hasOpenAttempt: true },
    { invoiceId: 'timed-out', hasOpenAttempt: true },
    { invoiceId: 'lost-start', hasOpenAttempt: false },
  ];
  // Rows each tenant read returns, and the reads that were made.
  let rows: Record<string, Array<{ tenant: string }>>;
  let protectedRows: Array<{ tenant: string }>;
  let reads: string[];
  let existing: string[];

  beforeEach(() => {
    vi.clearAllMocks();
    resolveOwnerMock.mockResolvedValue({ owner: 'direct' });
    heldMock.mockResolvedValue(false);
    rows = { payment_provider_configs: [{ tenant: 'tenant-1' }], invoice_autopay_attempts: [] };
    protectedRows = [];
    reads = [];
    existing = [];
    const knex: any = (table: string) => {
      reads.push(table);
      // Only the protected-attempt reads alias their root table.
      const result = () => table.endsWith(' as aa') ? protectedRows : rows[table];
      const query: any = {
        where: () => query,
        whereRaw: () => query,
        whereNotNull: () => query,
        join: () => query,
        distinct: () => query,
        then: (resolve: (value: unknown) => unknown, reject: (error: unknown) => unknown) => Promise.resolve(result()).then(resolve, reject),
        whereIn: (_column: string, ids: string[]) => { existing = ids; return { select: async () => existing.map((tenant) => ({ tenant })) }; },
      };
      return query;
    };
    getConnectionMock.mockResolvedValue(knex);
    createServiceMock.mockReturnValue({ reconcileStripeAchWork: reconcileAchMock, listAutopayReconcileWork: async () => candidates });
    const statuses: Record<string, string> = { 'older-completed': 'COMPLETED', 'ordinary-completed': 'COMPLETED', completed: 'COMPLETED', failed: 'FAILED', running: 'RUNNING', cancelled: 'CANCELLED', 'timed-out': 'TIMED_OUT' };
    getTemporalClientMock.mockResolvedValue({
      workflow: {
        start: vi.fn(async () => undefined),
        getHandle: (id: string) => ({
          describe: async () => {
            const invoice = id.split(':').at(-1)!;
            if (invoice === 'missing') throw Object.assign(new Error('not found'), { name: 'WorkflowNotFoundError' });
            if (invoice === 'unavailable') throw new Error('Temporal is unavailable');
            return { status: { code: 1, name: statuses[invoice] } };
          },
        }),
      },
    });
  });

  const service = (overrides: Record<string, unknown> = {}) => ({
    reconcileStripeAchWork: reconcileAchMock,
    listAutopayReconcileWork: async () => [{ invoiceId: 'inv', hasOpenAttempt: false }],
    ...overrides,
  });
  const boom = () => Promise.reject(Object.assign(new Error('boom'), { code: '0A000' }));

  it('reads each source table on its own and processes every tenant once', async () => {
    rows = { payment_provider_configs: [{ tenant: 'a' }, { tenant: 'b' }], invoice_autopay_attempts: [{ tenant: 'b' }, { tenant: 'c' }] };
    createServiceMock.mockImplementation(() => service());

    await listAutopayReconcileWork();

    expect(reads).toEqual(['payment_provider_configs', 'invoice_autopay_attempts', 'tenants',
      'invoice_autopay_attempts as aa', 'invoice_autopay_attempts as aa', 'invoice_autopay_attempts as aa']);
    expect(createServiceMock.mock.calls.map(([tenant]) => tenant)).toEqual(['a', 'b', 'c']);
  });

  it('takes only protected attempts from a tenant with auto-pay off, without ACH work', async () => {
    rows = { payment_provider_configs: [], invoice_autopay_attempts: [] };
    protectedRows = [{ tenant: 'disabled' }];
    createServiceMock.mockImplementation(() => service({ listAutopayReconcileWork: async () => [
      { invoiceId: 'missing', hasOpenAttempt: true, resumeProtectedAttempt: true }, { invoiceId: 'cancelled', hasOpenAttempt: false },
    ] }));

    await expect(listAutopayReconcileWork()).resolves.toEqual([
      { invoiceId: 'missing', hasOpenAttempt: true, resumeProtectedAttempt: true, tenantId: 'disabled' },
    ]);
    expect(reconcileAchMock).not.toHaveBeenCalled();
  });

  it('does nothing when no tenant qualifies', async () => {
    rows = { payment_provider_configs: [], invoice_autopay_attempts: [] };

    await expect(listAutopayReconcileWork()).resolves.toEqual([]);

    expect(reads).not.toContain('tenants');
    expect(createServiceMock).not.toHaveBeenCalled();
  });

  it.each([
    ['setup', { create: true }],
    ['ach', { reconcileStripeAchWork: boom }],
    ['list', { listAutopayReconcileWork: boom }],
  ] as const)('keeps the other tenants when one fails at the %s stage', async (stage, failure) => {
    rows.payment_provider_configs = [{ tenant: 'a' }, { tenant: 'b' }, { tenant: 'c' }];
    createServiceMock.mockImplementation((tenant: string) => {
      if (tenant !== 'b') return service();
      return 'create' in failure ? boom() : service(failure);
    });

    const work = await listAutopayReconcileWork() as Array<{ tenantId: string }>;

    // An ACH failure alone keeps that tenant's invoices.
    expect(work.map((item) => item.tenantId)).toEqual(stage === 'ach' ? ['a', 'b', 'c'] : ['a', 'c']);
    expect(loggerErrorMock).toHaveBeenCalledExactlyOnceWith(expect.any(String),
      { tenantId: 'b', stage, errorCode: '0A000', errorMessage: 'boom' });
  });

  it('fails when every attempted tenant fails, not counting held tenants', async () => {
    rows.payment_provider_configs = [{ tenant: 'a' }, { tenant: 'held' }];
    heldMock.mockImplementation(async (_knex, tenant) => tenant === 'held');
    createServiceMock.mockImplementation(() => service({ listAutopayReconcileWork: boom }));

    await expect(listAutopayReconcileWork()).rejects.toMatchObject({
      message: expect.stringContaining('every attempted tenant'), cause: expect.objectContaining({ code: '0A000' }),
    });
    expect(loggerErrorMock).toHaveBeenCalledTimes(1);
  });

  it('does not count an ACH failure as a tenant failure', async () => {
    createServiceMock.mockImplementation(() => service({ reconcileStripeAchWork: boom }));

    await expect(listAutopayReconcileWork()).resolves.toEqual([{ invoiceId: 'inv', hasOpenAttempt: false, tenantId: 'tenant-1' }]);
  });

  it('drops only the item whose workflow cannot be described', async () => {
    createServiceMock.mockReturnValue(service({ listAutopayReconcileWork: async () => [
      { invoiceId: 'unavailable', hasOpenAttempt: true }, { invoiceId: 'failed', hasOpenAttempt: true },
    ] }));

    await expect(listAutopayReconcileWork()).resolves.toEqual([{ invoiceId: 'failed', hasOpenAttempt: true, tenantId: 'tenant-1' }]);

    expect(loggerErrorMock).toHaveBeenCalledExactlyOnceWith(expect.any(String),
      expect.objectContaining({ tenantId: 'tenant-1', invoiceId: 'unavailable', errorMessage: 'Temporal is unavailable' }));
  });

  it('restarts only open attempts whose workflow is closed or missing, and retains lost starts', async () => {
    await expect(listAutopayReconcileWork()).resolves.toEqual([
      { invoiceId: 'failed', hasOpenAttempt: true, tenantId: 'tenant-1' },
      { invoiceId: 'older-completed', hasOpenAttempt: true, resumeProtectedAttempt: true, tenantId: 'tenant-1' },
      { invoiceId: 'missing', hasOpenAttempt: true, tenantId: 'tenant-1' },
      { invoiceId: 'cancelled', hasOpenAttempt: true, tenantId: 'tenant-1' },
      { invoiceId: 'timed-out', hasOpenAttempt: true, tenantId: 'tenant-1' },
      { invoiceId: 'lost-start', hasOpenAttempt: false, tenantId: 'tenant-1' },
    ]);
    expect(createServiceMock).toHaveBeenCalledWith('tenant-1');
    expect(reconcileAchMock).toHaveBeenCalledTimes(1);
  });

  it('charges nothing while a full import holds the tenant, and fails so that the reconcile starts it again', async () => {
    heldMock.mockResolvedValue(true);
    try {
      const input = { tenantId: 'tenant-1', invoiceId: 'inv-1' };
      await expect(prepareInvoiceAutopay(input)).rejects.toMatchObject({ code: 'TENANT_IMPORT_ACTIVE' });
      await expect(executeAutopayAttempt({ ...input, attemptId: 'attempt-1' })).rejects.toMatchObject({ code: 'TENANT_IMPORT_ACTIVE' });
      await expect(finishAutopayWithFallback({ ...input, reason: 'payment_failed' })).rejects.toMatchObject({ code: 'TENANT_IMPORT_ACTIVE' });
      await expect(listAutopayReconcileWork()).resolves.toEqual([]);
      expect(createServiceMock).not.toHaveBeenCalled();
    } finally {
      heldMock.mockResolvedValue(false);
    }
    await expect(listAutopayReconcileWork()).resolves.toContainEqual({ invoiceId: 'failed', hasOpenAttempt: true, tenantId: 'tenant-1' });
  });

  it.each(['algapay', 'offline', 'none'])('startInvoiceAutopayWorkflow skips owner %s', async (owner) => {
    const startMock = vi.fn(async () => undefined);
    getTemporalClientMock.mockResolvedValue({ workflow: { start: startMock } });
    resolveOwnerMock.mockResolvedValueOnce({ owner });

    await startInvoiceAutopayWorkflow({ tenantId: 'tenant-1', invoiceId: 'inv-not-direct' });

    resolveOwnerMock.mockResolvedValueOnce({ owner: 'none', reason: 'algapay-collection-conflict' });
    await startInvoiceAutopayWorkflow({ tenantId: 'tenant-1', invoiceId: 'inv-repayment' });

    expect(getTemporalClientMock).not.toHaveBeenCalled();
    expect(startMock).not.toHaveBeenCalled();
  });

  it('startInvoiceAutopayWorkflow starts Temporal workflow for direct-owned invoices', async () => {
    const startMock = vi.fn(async () => undefined);
    getTemporalClientMock.mockResolvedValue({ workflow: { start: startMock } });
    resolveOwnerMock.mockResolvedValueOnce({ owner: 'direct' });

    await startInvoiceAutopayWorkflow({ tenantId: 'tenant-1', invoiceId: 'inv-direct' });

    expect(startMock).toHaveBeenCalledWith(
      'invoiceAutopayWorkflow',
      expect.objectContaining({
        workflowId: 'invoice-autopay:tenant-1:inv-direct',
        args: [{ tenantId: 'tenant-1', invoiceId: 'inv-direct' }],
      }),
    );
  });
});

describe('Stripe refusals and retries', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    heldMock.mockResolvedValue(false);
    getConnectionMock.mockResolvedValue({});
  });

  const fail = (error: Error) => {
    createServiceMock.mockReturnValue({ executeAttempt: async () => { throw error; } });
    return executeAutopayAttempt({ tenantId: 'tenant-1', invoiceId: 'invoice-1', attemptId: 'attempt-1' }).catch((thrown) => thrown);
  };

  it.each([
    ['no tenant connection', new StripeTenantUnconfiguredError()],
    ['a missing platform account ID', new StripeAccountRefusalError('stripe-payment/platform-identity-unavailable', 'set it')],
    ['a different account', new StripeTenantAccountMismatchError()],
    ['a wrapped refusal', new StripeAutopayPreparationError(new StripeTenantUnconfiguredError())],
  ])('does not retry %s', async (_name, error) => {
    expect(await fail(error)).toMatchObject({ nonRetryable: true, type: 'AutopayValidationError' });
  });

  it.each([
    ['a failed Stripe request', Object.assign(new Error('An error occurred with our connection to Stripe.'), { type: 'StripeConnectionError' })],
    ['a wrapped failed request', new StripeAutopayPreparationError(new Error('Request aborted'))],
  ])('retries %s', async (_name, error) => {
    expect(await fail(error)).toBe(error);
  });
});
