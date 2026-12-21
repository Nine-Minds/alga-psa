import { beforeEach, describe, expect, it, vi } from 'vitest';

const { getTemporalClientMock, getConnectionMock, createServiceMock, resolveOwnerMock } = vi.hoisted(() => ({
  getTemporalClientMock: vi.fn(),
  getConnectionMock: vi.fn(),
  createServiceMock: vi.fn(),
  resolveOwnerMock: vi.fn(async () => ({ owner: 'direct' })),
}));

vi.mock('@ee/lib/temporal/client', () => ({ getTemporalClient: getTemporalClientMock }));
vi.mock('@alga-psa/db', () => ({ getConnection: getConnectionMock, tenantDb: vi.fn() }));
vi.mock('@ee/lib/payments/AutopayService', () => ({ AutopayService: { create: createServiceMock } }));
vi.mock('@alga-psa/billing/services/invoiceCollectionOwner', () => ({
  resolveInvoiceCollectionOwner: resolveOwnerMock,
  ownerPermitsDirectAutopay: (owner: string) => owner === 'direct' || owner === 'none',
}));

import { listAutopayReconcileWork, startInvoiceAutopayWorkflow } from '../autopay-activities';

describe('listAutopayReconcileWork', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resolveOwnerMock.mockResolvedValue({ owner: 'direct' });
    const candidates = [
      { invoiceId: 'failed', hasOpenAttempt: true },
      { invoiceId: 'running', hasOpenAttempt: true },
      { invoiceId: 'missing', hasOpenAttempt: true },
      { invoiceId: 'cancelled', hasOpenAttempt: true },
      { invoiceId: 'timed-out', hasOpenAttempt: true },
      { invoiceId: 'lost-start', hasOpenAttempt: false },
    ];
    const configQuery: any = {
      whereExists(callback: (this: any) => void) { callback.call({ select() { return this; }, from() { return this; }, whereRaw() { return this; }, where() { return this; } }); return this; },
      select: async () => [{ tenant: 'tenant-1' }],
    };
    const knex: any = Object.assign(() => configQuery, { raw: vi.fn() });
    getConnectionMock.mockResolvedValue(knex);
    createServiceMock.mockReturnValue({ listAutopayReconcileWork: async () => candidates });
    const statuses: Record<string, string> = { failed: 'FAILED', running: 'RUNNING', cancelled: 'CANCELLED', 'timed-out': 'TIMED_OUT' };
    getTemporalClientMock.mockResolvedValue({
      workflow: {
        start: vi.fn(async () => undefined),
        getHandle: (id: string) => ({
          describe: async () => {
            const invoice = id.split(':').at(-1)!;
            if (invoice === 'missing') throw Object.assign(new Error('not found'), { name: 'WorkflowNotFoundError' });
            return { status: { code: 1, name: statuses[invoice] } };
          },
        }),
      },
    });
  });

  it('restarts only open attempts whose workflow is closed or missing, and retains lost starts', async () => {
    await expect(listAutopayReconcileWork()).resolves.toEqual([
      { invoiceId: 'failed', hasOpenAttempt: true, tenantId: 'tenant-1' },
      { invoiceId: 'missing', hasOpenAttempt: true, tenantId: 'tenant-1' },
      { invoiceId: 'cancelled', hasOpenAttempt: true, tenantId: 'tenant-1' },
      { invoiceId: 'timed-out', hasOpenAttempt: true, tenantId: 'tenant-1' },
      { invoiceId: 'lost-start', hasOpenAttempt: false, tenantId: 'tenant-1' },
    ]);
    expect(createServiceMock).toHaveBeenCalledWith('tenant-1');
  });

  it('startInvoiceAutopayWorkflow skips AlgaPay-owned and offline invoices without starting Temporal', async () => {
    const startMock = vi.fn(async () => undefined);
    getTemporalClientMock.mockResolvedValue({ workflow: { start: startMock } });

    resolveOwnerMock.mockResolvedValueOnce({ owner: 'algapay' });
    await startInvoiceAutopayWorkflow({ tenantId: 'tenant-1', invoiceId: 'inv-algapay' });

    resolveOwnerMock.mockResolvedValueOnce({ owner: 'offline' });
    await startInvoiceAutopayWorkflow({ tenantId: 'tenant-1', invoiceId: 'inv-offline' });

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
