import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  inserted: [] as any[],
  hasPermission: vi.fn(async () => true),
  // client_id -> owning tenant
  clients: new Map<string, string>(),
  calculateAndDistributeTax: vi.fn(),
  recomputeInvoiceHeaderTotals: vi.fn(),
}));

vi.mock('@alga-psa/billing/services/invoiceService', async (importOriginal) => {
  const actual: any = await importOriginal();
  return {
    ...actual,
    getClientDetails: vi.fn(async () => ({ client_id: 'client-1' })),
    calculateAndDistributeTax: mocks.calculateAndDistributeTax,
    recomputeInvoiceHeaderTotals: mocks.recomputeInvoiceHeaderTotals,
  };
});

vi.mock('@alga-psa/db', async (importOriginal) => {
  const actual: any = await importOriginal();
  const builder = (tenant: string, table: string) => {
    let where: Record<string, unknown> = {};
    const b: any = {
      where: (w: Record<string, unknown>) => {
        where = w;
        return b;
      },
      select: () => b,
      first: async () =>
        table === 'clients' && mocks.clients.get(where.client_id as string) === tenant
          ? { client_id: where.client_id }
          : undefined,
      insert: (row: any) => {
        mocks.inserted.push(row);
        return b;
      },
      returning: async () => [{ ...mocks.inserted[mocks.inserted.length - 1] }],
    };
    return b;
  };
  return {
    ...actual,
    withTransaction: async (_knex: unknown, cb: (trx: unknown) => unknown) => cb((table: string) => builder('tenant-1', table)),
    tenantDb: (_trx: unknown, tenant: string) => ({ table: (table: string) => builder(tenant, table) }),
  };
});

vi.mock('../../../lib/auth/rbac', () => ({ hasPermission: mocks.hasPermission }));
vi.mock('../../../lib/logging/auditLog', () => ({ auditLog: vi.fn() }));
vi.mock('../../../lib/eventBus/publishers', () => ({
  publishEvent: vi.fn(),
  publishUnregisteredEventType: vi.fn(),
  publishWorkflowEvent: vi.fn(),
}));
vi.mock('@alga-psa/billing/actions/invoiceGeneration', async (importOriginal) => {
  const actual: any = await importOriginal();
  return { ...actual, generateInvoiceNumber: async () => 'INV-1' };
});

vi.mock('@alga-psa/billing/lib/billing/invoiceDueDate', async (importOriginal) => {
  const actual: any = await importOriginal();
  const stubTerms = {
    dueDate: '2026-02-01', paymentMethod: null, billingProfileId: null, source: 'profile',
    term: { id: 'net_30', name: 'Net 30', rule: { kind: 'days', days: 30 } },
  };
  return {
    ...actual,
    resolveInvoiceBillingTerms: async () => stubTerms,
    resolveInvoiceDates: async (trx: any, tenant: string, opts: any) =>
      actual.resolveInvoiceDates(trx, tenant, { ...opts, billingTerms: opts?.billingTerms ?? stubTerms }),
  };
});

import { InvoiceService } from '../../../lib/api/services/InvoiceService';

describe('InvoiceService.create is draft-only', () => {
  const context = { tenant: 'tenant-1', userId: 'user-1', user: { user_id: 'user-1', user_type: 'internal' } } as any;
  let service: InvoiceService;

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.inserted.length = 0;
    mocks.hasPermission.mockResolvedValue(true);
    mocks.clients.clear();
    mocks.clients.set('client-1', 'tenant-1');
    mocks.clients.set('client-other', 'tenant-2');
    service = new InvoiceService();
    vi.spyOn(service as any, 'getKnex').mockResolvedValue({ knex: {} });
    vi.spyOn(service as any, 'filterAuditFields').mockImplementation(async (_t: any, d: any) => d);
    vi.spyOn(service as any, 'createInvoiceLineItems').mockResolvedValue(undefined);
    vi.spyOn(service as any, 'assertBillingProfileBelongsToClient').mockResolvedValue(undefined);
    vi.spyOn(service as any, 'loadInvoice').mockResolvedValue({ invoice_id: 'x' } as any);
  });

  it('persists the effective rule and distinguishes omitted from manual dates', async () => {
    await service.create({ client_id: 'client-1', invoice_date: '2026-01-02' } as any, context);
    expect(mocks.inserted[0]).toMatchObject({
      due_date: '2026-02-01', due_date_overridden: false, payment_term_id: 'net_30',
      payment_term_source: 'profile', payment_term_rule: { kind: 'days', days: 30 },
    });
    await service.create({ client_id: 'client-1', due_date: '2026-01-02' } as any, context);
    expect(mocks.inserted[1]).toMatchObject({ due_date: '2026-01-02', due_date_overridden: true });
  });

  it.each([
    [{ status: 'sent' }, 'status'],
    [{ status: 'paid' }, 'status'],
    [{ status: 'cancelled' }, 'status'],
    [{ finalized_at: '2026-01-01' }, 'finalized_at'],
    [{ amount_paid: 10 }, 'amount_paid'],
    [{ total_paid: 10 }, 'total_paid'],
    [{ credit_applied: 25 }, 'credit_applied'],
    [{ billing_cycle_id: '11111111-1111-4111-8111-111111111111' }, 'billing_cycle_id'],
    [{ is_manual: true }, 'is_manual'],
    [{ is_prepayment: true }, 'is_prepayment'],
  ])('rejects %j with a 400 naming %s and writes nothing', async (body, field) => {
    await expect(service.create({ client_id: 'client-1', ...body } as any, context)).rejects.toMatchObject({
      statusCode: 400,
      message: expect.stringContaining(field),
    });
    expect(mocks.inserted).toHaveLength(0);
  });

  it.each([
    [{ status: 'draft', credit_applied: 0 }],
    [{ status: 'draft' }],
    [{ credit_applied: 0 }],
    [{ is_manual: false, is_prepayment: false }],
    [{}],
  ])('accepts %j', async (body) => {
    await service.create({ client_id: 'client-1', due_date: '2026-01-01', ...body } as any, context);
    expect(mocks.inserted).toHaveLength(1);
    expect(mocks.inserted[0]).toMatchObject({
      status: 'draft', finalized_at: null, credit_applied: 0, tenant: 'tenant-1', is_manual: false, is_prepayment: false,
    });
  });

  it('keeps unknown fields outside the insert projection', async () => {
    await service.create({ client_id: 'client-1', unknown_field: 42 } as any, context);
    expect(mocks.inserted[0]).not.toHaveProperty('unknown_field');
  });

  it.each(['subtotal', 'tax', 'total_amount'])('rejects supplied %s before inserting', async (field) => {
    await expect(service.create(
      { client_id: 'client-1', due_date: '2026-01-01', [field]: 0 } as any,
      context,
    )).rejects.toMatchObject({ statusCode: 400, message: expect.stringContaining(field) });
    expect(mocks.inserted).toHaveLength(0);
  });

  it('derives totals through the billing engine helpers when items are present', async () => {
    await service.create(
      { client_id: 'client-1', due_date: '2026-01-01', items: [{ description: 'x', quantity: 1, unit_price: 100 }] } as any,
      context,
    );
    expect(mocks.calculateAndDistributeTax).toHaveBeenCalledTimes(1);
    expect(mocks.recomputeInvoiceHeaderTotals).toHaveBeenCalledTimes(1);
  });
});

describe('InvoiceService.create authorization', () => {
  const user = { user_id: 'user-1', user_type: 'internal', tenant: 'tenant-1' };
  const context = { tenant: 'tenant-1', userId: 'user-1', user } as any;
  let service: InvoiceService;

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.inserted.length = 0;
    mocks.hasPermission.mockResolvedValue(true);
    mocks.clients.clear();
    mocks.clients.set('client-1', 'tenant-1');
    mocks.clients.set('client-other', 'tenant-2');
    service = new InvoiceService();
    vi.spyOn(service as any, 'getKnex').mockResolvedValue({ knex: {} });
    vi.spyOn(service as any, 'filterAuditFields').mockImplementation(async (_t: any, d: any) => d);
    vi.spyOn(service as any, 'createInvoiceLineItems').mockResolvedValue(undefined);
    vi.spyOn(service as any, 'loadInvoice').mockResolvedValue({ invoice_id: 'x' } as any);
  });

  it('an authorized caller creates an invoice for a client in its own tenant', async () => {
    await service.create({ client_id: 'client-1', due_date: '2026-01-01' } as any, context);
    expect(mocks.hasPermission).toHaveBeenCalledWith(user, 'invoice', 'create', expect.anything());
    expect(mocks.inserted).toHaveLength(1);
    expect(mocks.inserted[0]).toMatchObject({ client_id: 'client-1', tenant: 'tenant-1', status: 'draft' });
  });

  it('a caller without invoice:create is refused with a 403 and nothing is written', async () => {
    mocks.hasPermission.mockResolvedValue(false);
    await expect(
      service.create({ client_id: 'client-1', due_date: '2026-01-01' } as any, context),
    ).rejects.toMatchObject({ statusCode: 403 });
    expect(mocks.inserted).toHaveLength(0);
  });

  it('a context without a user is refused with a 403 (a bare userId is not enough)', async () => {
    await expect(
      service.create({ client_id: 'client-1', due_date: '2026-01-01' } as any, { tenant: 'tenant-1', userId: 'user-1' } as any),
    ).rejects.toMatchObject({ statusCode: 403 });
    expect(mocks.inserted).toHaveLength(0);
  });

  it.each([['client-other'], ['client-missing']])(
    "naming a client outside the caller's tenant (%s) is a 400 and nothing is written",
    async (clientId) => {
      await expect(
        service.create({ client_id: clientId, due_date: '2026-01-01' } as any, context),
      ).rejects.toMatchObject({ statusCode: 400, message: expect.stringContaining('client') });
      expect(mocks.inserted).toHaveLength(0);
    },
  );
});
