import { beforeEach, describe, expect, it, vi } from 'vitest';

const state = {
  invoice: {
    invoice_id: 'invoice-1',
    tenant: 'tenant-1',
    client_id: 'client-1',
    status: 'draft',
    finalized_at: null,
    invoice_number: 'INV-1001',
    due_date: '2026-05-20',
    payment_method: 'check',
    billing_profile_id: null,
  } as Record<string, any> | null,
  duplicateInvoice: null as Record<string, any> | null,
  nextInvoiceUpdateError: null as unknown,
  billingProfiles: {} as Record<string, Record<string, any>>,
  updates: [] as Array<{ table: string; payload: Record<string, any> }>,
};

const recalculateInvoiceMock = vi.fn(async () => undefined);
const resolveInvoiceBillingTermsMock = vi.fn();
const clientScopePermitsMock = vi.fn(async () => true);
const createClientScopeContextMock = vi.fn(async () => ({
  narrowing: vi.fn(),
  permits: clientScopePermitsMock,
}));

function normalizeWhereArg(arg1: unknown, arg2?: unknown) {
  if (typeof arg1 === 'string') {
    return { [arg1]: arg2 };
  }

  return (arg1 ?? {}) as Record<string, any>;
}

function createBuilder(table: string) {
  const whereClauses: Array<Record<string, any>> = [];
  const whereNotClauses: Array<Record<string, any>> = [];

  const builder: any = {};

  builder.leftJoin = vi.fn(() => builder);
  builder.join = vi.fn(() => builder);
  builder.andWhere = vi.fn((arg1: unknown, arg2?: unknown) => {
    whereClauses.push(normalizeWhereArg(arg1, arg2));
    return builder;
  });
  builder.where = vi.fn((arg1: unknown, arg2?: unknown) => {
    if (typeof arg1 === 'function') {
      arg1(builder);
      return builder;
    }
    whereClauses.push(normalizeWhereArg(arg1, arg2));
    return builder;
  });
  builder.whereIn = vi.fn(() => builder);
  builder.orWhereIn = vi.fn(() => builder);
  builder.whereNull = vi.fn(() => builder);
  builder.orWhereNull = vi.fn(() => builder);
  builder.whereNot = vi.fn((arg1: unknown, arg2?: unknown) => {
    whereNotClauses.push(normalizeWhereArg(arg1, arg2));
    return builder;
  });
  builder.select = vi.fn(() => builder);
  builder.forUpdate = vi.fn(() => builder);
  builder.delete = vi.fn(async () => 1);
  builder.update = vi.fn(async (payload: Record<string, any>) => {
    if (table === 'invoices' && state.nextInvoiceUpdateError) {
      const error = state.nextInvoiceUpdateError;
      state.nextInvoiceUpdateError = null;
      throw error;
    }
    state.updates.push({ table, payload });
    return 1;
  });
  builder.first = vi.fn(async () => {
    if (table === 'client_billing_profiles') {
      const mergedWhere = Object.assign({}, ...whereClauses);
      return state.billingProfiles[mergedWhere.billing_profile_id as string];
    }

    if (table !== 'invoices') {
      return undefined;
    }

    const mergedWhere = Object.assign({}, ...whereClauses);
    const mergedWhereNot = Object.assign({}, ...whereNotClauses);

    if (mergedWhere.invoice_id && mergedWhere.tenant) {
      return state.invoice;
    }

    if (mergedWhere.invoice_number && mergedWhere.tenant && mergedWhereNot.invoice_id) {
      return state.duplicateInvoice;
    }

    return undefined;
  });
  builder.then = vi.fn((onFulfilled?: any, onRejected?: any) => Promise.resolve([]).then(onFulfilled, onRejected));

  return builder;
}

function createMockTrx() {
  const trx: any = (table: string) => createBuilder(table);
  trx.raw = vi.fn((sql: string, bindings?: unknown[]) => ({ sql, bindings }));
  return trx;
}

vi.mock('@alga-psa/auth', () => ({
  withAuth: (fn: any) => (...args: any[]) =>
    fn({ user_id: 'user-1' }, { tenant: 'tenant-1' }, ...args),
  getSession: vi.fn(async () => ({ user: { id: 'user-1' } })),
}));

vi.mock('@alga-psa/auth/rbac', () => ({
  hasPermission: vi.fn().mockResolvedValue(true),
}));

vi.mock('@alga-psa/authorization/clientScopeAuthorization', () => ({
  createClientScopeContext: createClientScopeContextMock,
}));

vi.mock('@alga-psa/db', async () => {
  const actual = await vi.importActual<any>('@alga-psa/db');
  return {
    ...actual,
    createTenantKnex: vi.fn(async () => ({ knex: {} })),
    withTransaction: vi.fn(async (_knex: any, callback: any) => callback(createMockTrx())),
  };
});

vi.mock('../src/lib/billing/invoiceDueDate', () => ({
  resolveInvoiceBillingTerms: resolveInvoiceBillingTermsMock,
}));

vi.mock('../src/lib/billing/billingEngine', () => ({
  BillingEngine: class BillingEngine {
    recalculateInvoice = recalculateInvoiceMock;
  },
}));

vi.mock('../src/services/invoiceService', () => ({
  persistInvoiceCharges: vi.fn(),
  persistManualInvoiceCharges: vi.fn(),
}));

vi.mock('../src/models/clientContractLine', () => ({
  default: {
    updateClientCredit: vi.fn(async () => undefined),
  },
}));

vi.mock('../src/actions/creditActions', () => ({
  applyCreditToInvoice: vi.fn(),
}));

vi.mock('@alga-psa/billing/models/invoice', () => ({
  default: {
    getFullInvoiceById: vi.fn(async () => undefined),
  },
}));

vi.mock('@alga-psa/event-bus/publishers', () => ({
  publishWorkflowEvent: vi.fn(async () => undefined),
  publishEvent: vi.fn(async () => undefined),
  publishNonCatalogWorkflowEvent: vi.fn(async () => undefined),
  publishStoredWorkflowEvent: vi.fn(async () => undefined),
  publishBuiltWorkflowPayload: vi.fn(async () => undefined),
  publishNonCatalogEventByName: vi.fn(async () => undefined),
  publishUnregisteredEventType: vi.fn(async () => undefined),
}));

vi.mock('../src/actions/taxSourceActions', () => ({
  validateInvoiceFinalization: vi.fn(async () => ({ canFinalize: true })),
}));

describe('updateDraftInvoiceProperties', () => {
  beforeEach(() => {
    state.invoice = {
      invoice_id: 'invoice-1',
      tenant: 'tenant-1',
      client_id: 'client-1',
      status: 'draft',
      finalized_at: null,
      invoice_number: 'INV-1001',
      due_date: '2026-05-20',
      payment_method: 'check',
      billing_profile_id: 'profile-a',
    };
    state.duplicateInvoice = null;
    state.nextInvoiceUpdateError = null;
    state.billingProfiles = {
      'profile-default': { client_id: 'client-1', is_active: true, name: 'Default office' },
      'profile-a': { client_id: 'client-1', is_active: true, name: 'Head office' },
      'profile-b': { client_id: 'client-1', is_active: true, name: 'Northern branch' },
      'profile-elsewhere': { client_id: 'client-2', is_active: true, name: 'Another customer' },
    };
    state.updates = [];
    recalculateInvoiceMock.mockClear();
    createClientScopeContextMock.mockClear();
    clientScopePermitsMock.mockReset();
    clientScopePermitsMock.mockResolvedValue(true);
    resolveInvoiceBillingTermsMock.mockReset();
    resolveInvoiceBillingTermsMock.mockImplementation(
      async (_trx: unknown, _tenant: string, _clientId: string, _invoiceDate: string, profileId?: string | null) => {
        if (profileId === 'profile-b') {
          return {
            billingProfileId: 'profile-b',
            term: { id: 'net_15', name: 'Net 15', rule: { kind: 'days', days: 15 } },
            source: 'profile',
            dueDate: '2026-05-05',
            paymentMethod: 'credit_card',
          };
        }
        return {
          billingProfileId: 'profile-default',
          term: { id: 'net_30', name: 'Net 30', rule: { kind: 'days', days: 30 } },
          source: 'system',
          dueDate: '2026-05-20',
          paymentMethod: 'bank_transfer',
        };
      },
    );
  });

  it('reports a stale payment term without updating the draft', async () => {
    const { InvalidPaymentTermError } = await import('@alga-psa/shared/billingClients/paymentTermValidation');
    const { updateDraftInvoiceProperties } = await import('../src/actions/invoiceModification.ts');
    resolveInvoiceBillingTermsMock.mockRejectedValueOnce(new InvalidPaymentTermError());
    await expect(updateDraftInvoiceProperties('invoice-1', {
      invoiceNumber: 'INV-1001', invoiceDate: '2026-04-20', paymentTermId: 'net_14',
    })).resolves.toMatchObject({ messageKey: 'msp/invoicing:manualInvoices.errors.INVALID_PAYMENT_TERM' });
    // The header update precedes term resolution. Rejecting the transaction
    // rolls it back before the action converts the error for the editor.
    const { withTransaction } = await import('@alga-psa/db');
    await expect(vi.mocked(withTransaction).mock.results.at(-1)?.value).rejects.toBeInstanceOf(InvalidPaymentTermError);
  });

  it('keeps an echoed inherited term and matching date calculated on draft save', async () => {
    const { updateDraftInvoiceProperties } = await import('../src/actions/invoiceModification.ts');
    Object.assign(state.invoice!, {
      payment_term_id: 'net_30', payment_term_source: 'client', payment_term_rule: { kind: 'days', days: 30 },
    });
    await updateDraftInvoiceProperties('invoice-1', {
      invoiceNumber: 'INV-1001', invoiceDate: '2026-04-20', dueDate: '2026-05-20', paymentTermId: 'net_30',
    });
    expect(resolveInvoiceBillingTermsMock).not.toHaveBeenCalled();
    expect(state.updates.at(-1)?.payload).toEqual({ due_date: '2026-05-20', due_date_overridden: false });
  });

  it('updates invoice number and dates for draft invoices', async () => {
    const { updateDraftInvoiceProperties } = await import('../src/actions/invoiceModification.ts');

    await expect(
      updateDraftInvoiceProperties('invoice-1', {
        invoiceNumber: ' INV-2001 ',
        invoiceDate: '2026-04-20',
        dueDate: null,
      })
    ).resolves.toEqual({
      invoiceId: 'invoice-1',
      invoiceNumber: 'INV-2001',
      invoiceDate: '2026-04-20',
      dueDate: null,
      paymentMethod: 'check',
      billingProfileId: 'profile-a',
      billingProfileName: 'Head office',
    });

    expect(state.updates).toEqual([
      {
        table: 'invoices',
        payload: expect.objectContaining({
          invoice_number: 'INV-2001',
          invoice_date: '2026-04-20',
          due_date: null,
        }),
      },
    ]);
    expect(recalculateInvoiceMock).not.toHaveBeenCalled();
  });

  it('preserves existing due_date when dueDate is undefined and profile does not change', async () => {
    const { updateDraftInvoiceProperties } = await import('../src/actions/invoiceModification.ts');

    await expect(
      updateDraftInvoiceProperties('invoice-1', {
        invoiceNumber: 'INV-2002',
        invoiceDate: '2026-04-20',
      })
    ).resolves.toEqual({
      invoiceId: 'invoice-1',
      invoiceNumber: 'INV-2002',
      invoiceDate: '2026-04-20',
      dueDate: '2026-05-20',
      paymentMethod: 'check',
      billingProfileId: 'profile-a',
      billingProfileName: 'Head office',
    });

    expect(state.updates).toHaveLength(1);
    expect(state.updates[0].payload).not.toHaveProperty('due_date');
    expect(state.updates[0].payload).not.toHaveProperty('payment_method');
    expect(resolveInvoiceBillingTermsMock).not.toHaveBeenCalled();
  });

  it('rejects duplicate invoice numbers before updating', async () => {
    state.duplicateInvoice = { invoice_id: 'invoice-2' };
    const { updateDraftInvoiceProperties } = await import('../src/actions/invoiceModification.ts');

    await expect(
      updateDraftInvoiceProperties('invoice-1', {
        invoiceNumber: 'INV-0001',
        invoiceDate: '2026-04-20',
        dueDate: '2026-05-20',
      })
    ).resolves.toEqual({
      actionError: 'Invoice number already exists. Choose a different number.',
      messageKey: 'msp/invoicing:errors.invoice.numberExists',
    });

    expect(state.updates).toHaveLength(0);
  });

  it('rejects edits for finalized invoices', async () => {
    state.invoice = {
      ...state.invoice,
      status: 'sent',
      finalized_at: '2026-04-10',
    };
    const { updateDraftInvoiceProperties } = await import('../src/actions/invoiceModification.ts');

    await expect(
      updateDraftInvoiceProperties('invoice-1', {
        invoiceNumber: 'INV-2002',
        invoiceDate: '2026-04-21',
        dueDate: '2026-05-21',
      })
    ).resolves.toEqual({
      actionError: 'Only draft invoices can be edited',
      messageKey: 'msp/invoicing:errors.invoice.onlyDraftEditable',
    });

    expect(state.updates).toHaveLength(0);
  });

  it('re-resolves due_date and payment_method and re-points charges when billingProfileId changes with dueDate omitted', async () => {
    const { updateDraftInvoiceProperties } = await import('../src/actions/invoiceModification.ts');

    await expect(
      updateDraftInvoiceProperties('invoice-1', {
        invoiceNumber: 'INV-1001',
        invoiceDate: '2026-04-20',
        billingProfileId: 'profile-b',
      })
    ).resolves.toEqual({
      invoiceId: 'invoice-1',
      invoiceNumber: 'INV-1001',
      invoiceDate: '2026-04-20',
      dueDate: '2026-05-05',
      paymentMethod: 'credit_card',
      billingProfileId: 'profile-b',
      billingProfileName: 'Northern branch',
    });

    expect(state.updates).toEqual([
      {
        table: 'invoices',
        payload: expect.objectContaining({ invoice_number: 'INV-1001', invoice_date: '2026-04-20' }),
      },
      {
        table: 'invoice_charges',
        payload: expect.objectContaining({
          billing_profile_id: 'profile-b',
          billing_profile_source: expect.objectContaining({ bindings: ['explicit'] }),
        }),
      },
      {
        table: 'invoices',
        payload: {
          billing_profile_id: 'profile-b',
          payment_term_source: 'profile',
          payment_term_id: 'net_15',
          payment_term_name: 'Net 15',
          payment_term_rule: { kind: 'days', days: 15 },
          due_date_overridden: false,
          due_date: '2026-05-05',
          payment_method: 'credit_card',
        },
      },
    ]);
  });

  it('preserves explicit dueDate (including null) and explicit paymentMethod when billingProfileId changes', async () => {
    const { updateDraftInvoiceProperties } = await import('../src/actions/invoiceModification.ts');

    await expect(
      updateDraftInvoiceProperties('invoice-1', {
        invoiceNumber: 'INV-1001',
        invoiceDate: '2026-04-20',
        dueDate: null,
        paymentMethod: 'bank_transfer',
        billingProfileId: 'profile-b',
      })
    ).resolves.toEqual({
      invoiceId: 'invoice-1',
      invoiceNumber: 'INV-1001',
      invoiceDate: '2026-04-20',
      dueDate: null,
      paymentMethod: 'bank_transfer',
      billingProfileId: 'profile-b',
      billingProfileName: 'Northern branch',
    });

    // The number/date edit lands first: its own duplicate-number failure must
    // not leave a moved profile behind in a transaction that then commits.
    expect(state.updates).toEqual([
      {
        table: 'invoices',
        payload: expect.objectContaining({
          invoice_number: 'INV-1001',
          due_date: null,
          payment_method: 'bank_transfer',
        }),
      },
      {
        table: 'invoice_charges',
        payload: expect.objectContaining({
          billing_profile_id: 'profile-b',
          billing_profile_source: expect.objectContaining({ bindings: ['explicit'] }),
        }),
      },
      { table: 'invoices', payload: {
        billing_profile_id: 'profile-b', payment_term_source: 'profile',
        payment_term_id: 'net_15', payment_term_name: 'Net 15',
        payment_term_rule: { kind: 'days', days: 15 }, due_date_overridden: true, due_date: null,
      } },
    ]);
  });

  it('moves nothing when the invoice number is rejected by pre-check or unique-constraint race', async () => {
    state.duplicateInvoice = { invoice_id: 'invoice-2' };
    const { updateDraftInvoiceProperties } = await import('../src/actions/invoiceModification.ts');

    await expect(
      updateDraftInvoiceProperties('invoice-1', {
        invoiceNumber: 'INV-0001',
        invoiceDate: '2026-04-20',
        billingProfileId: 'profile-b',
      })
    ).resolves.toEqual({
      actionError: 'Invoice number already exists. Choose a different number.',
      messageKey: 'msp/invoicing:errors.invoice.numberExists',
    });

    expect(state.updates).toHaveLength(0);
    expect(resolveInvoiceBillingTermsMock).not.toHaveBeenCalled();

    // Simulate a concurrent 23505 race on the invoices update.
    state.duplicateInvoice = null;
    state.nextInvoiceUpdateError = Object.assign(new Error('duplicate key'), {
      code: '23505',
      constraint: 'unique_invoice_number_per_tenant',
    });

    await expect(
      updateDraftInvoiceProperties('invoice-1', {
        invoiceNumber: 'INV-RACE',
        invoiceDate: '2026-04-20',
        billingProfileId: 'profile-b',
      })
    ).resolves.toEqual({
      actionError: 'Invoice number already exists. Choose a different number.',
      messageKey: 'msp/invoicing:errors.invoice.numberExists',
    });

    expect(state.updates).toHaveLength(0);
    expect(resolveInvoiceBillingTermsMock).not.toHaveBeenCalled();
  });

  it('unassigns a draft back to the client default profile and re-resolves terms', async () => {
    const { updateDraftInvoiceProperties } = await import('../src/actions/invoiceModification.ts');

    await expect(
      updateDraftInvoiceProperties('invoice-1', {
        invoiceNumber: 'INV-1001',
        invoiceDate: '2026-04-20',
        billingProfileId: null,
      })
    ).resolves.toEqual({
      invoiceId: 'invoice-1',
      invoiceNumber: 'INV-1001',
      invoiceDate: '2026-04-20',
      dueDate: '2026-05-20',
      paymentMethod: 'bank_transfer',
      billingProfileId: 'profile-default',
      billingProfileName: 'Default office',
    });

    expect(state.updates).toContainEqual({
      table: 'invoice_charges',
      payload: expect.objectContaining({
        billing_profile_id: 'profile-default',
        billing_profile_source: expect.objectContaining({ bindings: ['client_default'] }),
      }),
    });
    expect(state.updates).toContainEqual({
      table: 'invoices',
      payload: {
        billing_profile_id: 'profile-default',
        payment_term_source: 'system',
        payment_term_id: 'net_30',
        payment_term_name: 'Net 30',
        payment_term_rule: { kind: 'days', days: 30 },
        due_date_overridden: false,
        due_date: '2026-05-20',
        payment_method: 'bank_transfer',
      },
    });
  });

  it('rejects a profile belonging to another client', async () => {
    const { updateDraftInvoiceProperties } = await import('../src/actions/invoiceModification.ts');

    await expect(
      updateDraftInvoiceProperties('invoice-1', {
        invoiceNumber: 'INV-1001',
        invoiceDate: '2026-04-20',
        dueDate: null,
        billingProfileId: 'profile-elsewhere',
      })
    ).resolves.toEqual({
      actionError: 'The selected billing profile is not available for this client',
      messageKey: 'msp/invoicing:errors.invoice.billingProfileUnavailable',
    });

    expect(state.updates).toHaveLength(0);
  });

  it('rejects edits when client scope denies access to the invoice client', async () => {
    clientScopePermitsMock.mockResolvedValueOnce(false);
    const { updateDraftInvoiceProperties } = await import('../src/actions/invoiceModification.ts');

    await expect(
      updateDraftInvoiceProperties('invoice-1', {
        invoiceNumber: 'INV-BLOCKED',
        invoiceDate: '2026-04-20',
        billingProfileId: 'profile-b',
      })
    ).resolves.toEqual({
      permissionError: 'Permission denied: you do not have access to this client’s billing.',
      messageKey: 'msp/billing:errors.permissions.clientBillingAccess',
    });

    expect(createClientScopeContextMock).toHaveBeenCalledWith(
      expect.anything(),
      'tenant-1',
      expect.objectContaining({ user_id: 'user-1' }),
    );
    expect(clientScopePermitsMock).toHaveBeenCalledWith('client', 'client-1');
    expect(state.updates).toHaveLength(0);
    expect(resolveInvoiceBillingTermsMock).not.toHaveBeenCalled();
  });

  it('leaves the attribution alone when no profile is supplied', async () => {
    const { updateDraftInvoiceProperties } = await import('../src/actions/invoiceModification.ts');

    await updateDraftInvoiceProperties('invoice-1', {
      invoiceNumber: 'INV-1001',
      invoiceDate: '2026-04-20',
      dueDate: null,
    });

    expect(state.updates.filter((update) => 'billing_profile_id' in update.payload)).toHaveLength(0);
  });
});
