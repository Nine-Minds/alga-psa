import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import Quote from '../../src/models/quote';
import QuoteActivity from '../../src/models/quoteActivity';
import QuoteItem from '../../src/models/quoteItem';

const USER_ID = '11111111-1111-4111-8111-111111111111';
const TENANT_ID = '22222222-2222-4222-8222-222222222222';
const QUOTE_ID = '33333333-3333-4333-8333-333333333333';
const SERVICE_ID = '44444444-4444-4444-8444-444444444444';
const QUOTE_ITEM_ID = '55555555-5555-4555-8555-555555555555';
const CLIENT_ID = '66666666-6666-4666-8666-666666666666';

const convertQuoteMock = vi.fn();
const convertQuoteInvoiceMock = vi.fn();
const quoteBundleRulesMock = vi.fn();


const currentUser = {
  id: USER_ID,
  user_id: USER_ID,
  user_type: 'internal',
  tenant: TENANT_ID,
  roles: [],
};

const mockKnex: any = vi.fn();
// Callable so authorization lookups can run table queries on the transaction.
const mockTrx: any = Object.assign((table: string) => mockKnex(table), { scope: 'trx', commit: () => undefined });
mockKnex.transaction = async (handler: (trx: typeof mockTrx) => Promise<unknown>) => handler(mockTrx);
const createTenantKnex = vi.fn();
const hasPermissionMock = vi.fn();
const sendEmailMock = vi.fn();
const recalculateQuoteFinancialsMock = vi.fn();
const getTenantEmailServiceInstance = vi.fn(() => ({ sendEmail: (...args: any[]) => sendEmailMock(...args) }));
const generatePDFMock = vi.fn();
const generateAndStoreMock = vi.fn();
const approvalSettingsMock = vi.fn();
const emailLinkReviewSettingsMock = vi.fn();
const mintLinkMock = vi.fn();
const revokeLinkMock = vi.fn();
const documentInsertMock = vi.fn();
const documentAssociationCreateMock = vi.fn();
const fetchTenantPartyMock = vi.fn();
const resolveEmailLocaleMock = vi.fn();
const buildTenantPortalUrlMock = vi.fn();
// Rows returned by the quote email template lookup, keyed by table so tests
// can exercise the tenant-override-before-system-template precedence.
const emailTemplateRows: Record<string, any> = {};
// Filters the email template lookups ran with, so tests can assert the
// recipient's locale reaches the query rather than a hard-coded 'en'.
const emailTemplateLookups: Array<{ table: string; filter: any }> = [];
// Locations the quote client owns, as returned by the `client_locations`
// lookup. Create-from-template nulls any item location outside this set.
let clientLocationRows: Array<{ location_id: string }> = [];
let lockedQuote: Record<string, unknown> | null = null;

const makeQuery = (result: any) => {
  const chain: any = {};
  chain.select = vi.fn(() => chain);
  chain.where = vi.fn(() => chain);
  chain.orderBy = vi.fn(() => chain);
  chain.first = vi.fn(async () => result);
  return chain;
};

// Awaitable list query for the authorization-subject lookups in quoteActions
// (user_roles/team_members/users), which await the chain directly.
const makeListQuery = (rows: any[]) => {
  const chain: any = {};
  chain.select = vi.fn(() => chain);
  chain.where = vi.fn(() => chain);
  chain.orderBy = vi.fn(() => chain);
  chain.first = vi.fn(async () => rows[0]);
  chain.then = (onFulfilled: any, onRejected: any) => Promise.resolve(rows).then(onFulfilled, onRejected);
  chain.catch = (onRejected: any) => Promise.resolve(rows).catch(onRejected);
  return chain;
};

// Covered on real Postgres in server/src/test/integration/quoteLineImages.integration.test.ts.
vi.mock('../../src/services/quoteLineImageService', () => ({
  attachQuoteLineImages: vi.fn(),
  generatePendingQuoteImagePreviews: vi.fn(),
  loadQuoteLineThumbnails: vi.fn(async () => ({})),
}));
vi.mock('@alga-psa/db', () => ({
  createTenantKnex: (...args: any[]) => createTenantKnex(...args),
  withTransaction: (_conn: any, handler: (trx: typeof mockTrx) => Promise<unknown>) => handler(mockTrx),
  tenantDb: (conn: any, _tenant: string) => ({
    table: (table: string) => conn(table),
    unscoped: (table: string) => conn(table),
    tenantJoin: (builder: any, table: string, left: string, right: string, options: any = {}) =>
      options.type === 'left'
        ? builder.leftJoin(table, left, right)
        : builder.join(table, left, right),
  }),
}));

vi.mock('@alga-psa/auth/withAuth', () => ({
  withOptionalAuth:
    (fn: any) =>
    (...args: any[]) =>
      fn(currentUser, { tenant: TENANT_ID }, ...args),
  withAuth:
    (fn: any) =>
    (...args: any[]) =>
      fn(currentUser, { tenant: TENANT_ID }, ...args),
}));

vi.mock('@alga-psa/authorization/subject', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@alga-psa/authorization/subject')>()),
  resolveAuthorizationSubject: async (_trx: unknown, { tenant, user }: any) => ({
    tenant, userId: user.user_id, userType: user.user_type,
  }),
}));
vi.mock('@alga-psa/authorization/bundles/service', () => ({
  resolveBundleNarrowingRulesForEvaluation: (...args: unknown[]) => quoteBundleRulesMock(...args),
}));

vi.mock('@alga-psa/auth/rbac', () => ({
  hasPermission: (...args: any[]) => hasPermissionMock(...args),
}));

vi.mock('@alga-psa/email', () => ({
  TenantEmailService: {
    getInstance: (...args: any[]) => getTenantEmailServiceInstance(...args),
  },
}));

vi.mock('../../src/lib/adapters/tenantPartyAdapter', () => ({
  fetchTenantParty: (...args: any[]) => fetchTenantPartyMock(...args),
}));

vi.mock('@alga-psa/tenancy/server', () => ({
  buildTenantPortalUrl: (...args: any[]) => buildTenantPortalUrlMock(...args),
}));

vi.mock('@alga-psa/notifications/notifications/emailLocaleResolver', () => ({
  resolveEmailLocale: (...args: any[]) => resolveEmailLocaleMock(...args),
}));

vi.mock('../../src/lib/quoteApprovalSettings', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/lib/quoteApprovalSettings')>();
  return {
    ...actual,
    getQuoteApprovalWorkflowSettings: (...args: any[]) => approvalSettingsMock(...args),
    getQuoteEmailLinkReviewSettings: (...args: any[]) => emailLinkReviewSettingsMock(...args),
  };
});

vi.mock('../../src/services/quoteAccessLinks', () => ({
  replaceLiveQuoteAccessLink: async (_conn: any, tenant: string, input: any) => {
    await revokeLinkMock(mockTrx, tenant, { quoteId: input.quote.quote_id, recipientEmail: input.recipient.email }, 'superseded');
    return mintLinkMock(mockTrx, tenant, input);
  },
  revoke: (...args: any[]) => revokeLinkMock(...args),
}));

vi.mock('../../src/services/quoteCalculationService', () => ({
  recalculateQuoteFinancials: (...args: any[]) => recalculateQuoteFinancialsMock(...args),
}));

const decideQuoteMock = vi.fn();
vi.mock('../../src/services/quoteDecisionService', () => ({
  decideQuote: (...args: any[]) => decideQuoteMock(...args),
}));

vi.mock('../../src/services', () => ({
  buildQuoteConversionPreview: vi.fn(),
  convertQuoteToDraftContract: (...args: any[]) => convertQuoteMock(...args),
  convertQuoteToDraftContractAndInvoice: vi.fn(),
  convertQuoteToDraftInvoice: (...args: unknown[]) => convertQuoteInvoiceMock(...args),
  createPDFGenerationService: vi.fn(() => ({
    generatePDF: (...args: any[]) => generatePDFMock(...args),
    generateAndStore: (...args: any[]) => generateAndStoreMock(...args),
  })),
}));

vi.mock('@alga-psa/documents/models', () => ({
  Document: {
    insert: (...args: any[]) => documentInsertMock(...args),
  },
  DocumentAssociation: {
    create: (...args: any[]) => documentAssociationCreateMock(...args),
  },
}));

vi.mock('../../src/lib/documentsHelpers', () => ({
  getStorageProviderFactoryAsync: vi.fn(),
  getFileStoreModelAsync: vi.fn(),
  getDocumentModelAsync: vi.fn(async () => ({
    insert: (...args: any[]) => documentInsertMock(...args),
  })),
  getDocumentAssociationModelAsync: vi.fn(async () => ({
    create: (...args: any[]) => documentAssociationCreateMock(...args),
  })),
}));

const baseQuoteInput = {
  client_id: '66666666-6666-4666-8666-666666666666',
  title: 'Managed Services Proposal',
  quote_date: '2026-03-13T00:00:00.000Z',
  valid_until: '2026-03-20T00:00:00.000Z',
  subtotal: 0,
  discount_total: 0,
  tax: 0,
  total_amount: 0,
  currency_code: 'USD',
  is_template: false,
};

const baseItemInput = {
  quote_id: QUOTE_ID,
  description: 'Endpoint monitoring',
  quantity: 2,
  unit_price: 1500,
  is_optional: false,
  is_selected: true,
  is_recurring: false,
  is_taxable: true,
};

const templateQuote = {
  quote_id: '77777777-7777-4777-8777-777777777777',
  quote_number: null,
  title: 'Template quote',
  description: 'Template description',
  internal_notes: 'Internal template note',
  client_notes: 'Template note',
  terms_and_conditions: 'Template terms',
  currency_code: 'USD',
  is_template: true,
  quote_items: [
    {
      quote_item_id: '88888888-8888-4888-8888-888888888888',
      quote_id: '77777777-7777-4777-8777-777777777777',
      service_id: SERVICE_ID,
      description: 'Managed Endpoint',
      quantity: 3,
      unit_price: 1200,
      total_price: 3600,
      net_amount: 3600,
      tax_amount: 0,
      display_order: 0,
      is_optional: true,
      is_selected: true,
      is_recurring: true,
      billing_frequency: 'monthly',
      is_taxable: true,
      billing_method: 'fixed',
    },
    {
      quote_item_id: '99999999-9999-4999-8999-999999999999',
      quote_id: '77777777-7777-4777-8777-777777777777',
      service_id: null,
      description: 'Onboarding',
      quantity: 1,
      unit_price: 5000,
      total_price: 5000,
      net_amount: 5000,
      tax_amount: 0,
      display_order: 1,
      is_optional: false,
      is_selected: true,
      is_recurring: false,
      billing_frequency: null,
      is_taxable: true,
      billing_method: 'fixed',
    },
  ],
};

// Compiling the quoteActions module graph takes seconds, and every test below
// reaches it through `await import(...)`. Left to the first test, that whole
// compile is charged to one test's timeout — which is how T042 (the first one)
// hit "Test timed out in 20000ms" on a loaded CI runner while the other fifty
// finished in single-digit milliseconds. Warm the module cache here, during
// file evaluation, which is not on the test clock; the per-test imports below
// then resolve from cache. The mock factories above are already defined at
// this point, so they still intercept the graph.
await import('../../src/actions/quoteActions');

describe('quoteActions', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    vi.clearAllMocks();
    quoteBundleRulesMock.mockReset().mockResolvedValue([]);
    convertQuoteInvoiceMock.mockReset();
    lockedQuote = null;
    mockKnex.mockImplementation((table: string) => {
      if (table === 'quotes') {
        const chain: any = makeQuery(null);
        chain.where = ({ quote_id }: { quote_id: string }) => {
          chain.first = async () => {
            lockedQuote = await Quote.getById(mockTrx, TENANT_ID, quote_id);
            return lockedQuote;
          };
          return chain;
        };
        chain.forUpdate = () => chain;
        return chain;
      }
      if (table === 'tenants') {
        return makeQuery({ client_name: 'Acme MSP' });
      }
      if (table === 'tenant_email_templates' || table === 'system_email_templates') {
        const chain = makeQuery(emailTemplateRows[table]);
        chain.where = vi.fn((filter: any) => {
          emailTemplateLookups.push({ table, filter });
          return chain;
        });
        return chain;
      }
      if (table === 'clients') {
        return makeQuery({ client_id: 'client-1', client_name: 'Acme', billing_contact_id: null, billing_email: null });
      }
      if (table === 'contacts') {
        return makeQuery({ email: null });
      }
      if (table === 'client_locations') {
        return makeListQuery(clientLocationRows);
      }
      if (table === 'user_roles' || table === 'team_members' || table === 'users') {
        return makeListQuery([]);
      }
      throw new Error(`Unexpected mockKnex table access: ${table}`);
    });
    createTenantKnex.mockResolvedValue({ knex: mockKnex, tenant: TENANT_ID });
    recalculateQuoteFinancialsMock.mockResolvedValue(undefined);
    delete emailTemplateRows.tenant_email_templates;
    delete emailTemplateRows.system_email_templates;
    emailTemplateLookups.length = 0;
    clientLocationRows = [];
    resolveEmailLocaleMock.mockResolvedValue('en');
    buildTenantPortalUrlMock.mockImplementation(async (_tenant: string, path: string) => `https://helpdesk.digitalchk.com${path}`);
    fetchTenantPartyMock.mockResolvedValue({
      name: 'Acme MSP',
      address: null,
      email: null,
      phone: null,
      logo_url: null,
    });
    hasPermissionMock.mockResolvedValue(true);
    generatePDFMock.mockResolvedValue(Buffer.from('pdf-content'));
    generateAndStoreMock.mockResolvedValue({ file_id: 'stored-file-1', storage_path: 'tenant/pdfs/Q-0001.pdf', file_size: 1024 });
    documentInsertMock.mockResolvedValue({ document_id: 'doc-1' });
    documentAssociationCreateMock.mockResolvedValue({ association_id: 'assoc-1' });
    sendEmailMock.mockResolvedValue({ success: true, messageId: 'message-1' });
    approvalSettingsMock.mockResolvedValue({ approvalRequired: false });
    // Email-link review is off by default in this file so the legacy single-send path is what
    // the existing tests exercise; the per-recipient path has its own test file.
    emailLinkReviewSettingsMock.mockResolvedValue({ enabled: false, linkLifetimeHours: null });
    mintLinkMock.mockReset();
    revokeLinkMock.mockReset();
    vi.spyOn(Quote, 'create').mockResolvedValue({ quote_id: QUOTE_ID } as any);
    vi.spyOn(Quote, 'update').mockImplementation(async (_trx, _tenant, id, patch) => ({ ...lockedQuote, ...patch, quote_id: id }) as any);
    vi.spyOn(Quote, 'getById').mockResolvedValue({ quote_id: QUOTE_ID, quote_number: 'Q-0001' } as any);
    vi.spyOn(Quote, 'listByTenant').mockResolvedValue({ data: [], total: 0, page: 1, pageSize: 25, totalPages: 1 } as any);
    vi.spyOn(Quote, 'delete').mockResolvedValue(undefined as any);
    vi.spyOn(QuoteActivity, 'create').mockResolvedValue({ activity_id: 'activity-1' } as any);
    vi.spyOn(QuoteItem, 'create').mockImplementation(async (_knex, _tenant, input) => ({
      quote_item_id: QUOTE_ITEM_ID,
      ...input,
      total_price: Number(input.quantity) * Number(input.unit_price),
      net_amount: Number(input.quantity) * Number(input.unit_price),
      tax_amount: 0,
      display_order: input.display_order ?? 0,
    }) as any);
    vi.spyOn(QuoteItem, 'update').mockImplementation(async (_knex, _tenant, quoteItemId, input) => ({
      quote_item_id: quoteItemId,
      ...baseItemInput,
      ...input,
      total_price: Number(input.quantity ?? baseItemInput.quantity) * Number(input.unit_price ?? baseItemInput.unit_price),
      net_amount: Number(input.quantity ?? baseItemInput.quantity) * Number(input.unit_price ?? baseItemInput.unit_price),
      tax_amount: 0,
      display_order: 0,
    }) as any);
    vi.spyOn(QuoteItem, 'delete').mockResolvedValue(true);
    vi.spyOn(QuoteItem, 'reorder').mockResolvedValue([] as any);
  });

  it.each([false, true])('projects every reordered item (service update = %s)', async (canUpdateService) => {
    const { reorderQuoteItems } = await import('../../src/actions/quoteActions');
    hasPermissionMock.mockImplementation(async (_user, resource, action) =>
      resource !== 'service' || (action === 'update' && canUpdateService));
    const reordered = [
      { quote_item_id: '99999999-9999-4999-8999-999999999999', display_order: 0, cost: 1200, cost_currency: 'EUR' },
      { quote_item_id: QUOTE_ITEM_ID, display_order: 1, cost: 2400, cost_currency: 'USD' },
    ];
    const order = reordered.map((line) => line.quote_item_id);
    vi.mocked(QuoteItem.reorder).mockResolvedValue(reordered as Awaited<ReturnType<typeof QuoteItem.reorder>>);

    const result = await reorderQuoteItems(QUOTE_ID, order);

    expect(QuoteItem.reorder).toHaveBeenCalledWith(mockTrx, TENANT_ID, QUOTE_ID, order);
    expect(result).toStrictEqual(canUpdateService ? reordered : reordered.map(({ quote_item_id, display_order }) => ({
      quote_item_id, display_order,
    })));
    expect(hasPermissionMock.mock.calls.filter(([, resource, action]) =>
      resource === 'service' && action === 'update')).toHaveLength(1);
  });

  it('denies reordering without billing update or access to the quote', async () => {
    const { reorderQuoteItems } = await import('../../src/actions/quoteActions');
    hasPermissionMock.mockResolvedValueOnce(false);
    expect(await reorderQuoteItems(QUOTE_ID, [QUOTE_ITEM_ID])).toMatchObject({
      permissionError: 'Permission denied: Cannot update quotes',
    });
    vi.mocked(Quote.getById).mockResolvedValueOnce(null);
    expect(await reorderQuoteItems(QUOTE_ID, [QUOTE_ITEM_ID])).toMatchObject({
      messageKey: 'msp/quotes:errors.quote.notFoundRefresh',
    });

    const bundles = await import('@alga-psa/authorization/bundles/service');
    vi.spyOn(bundles, 'resolveBundleNarrowingRulesForEvaluation').mockResolvedValueOnce([{
      id: 'hide-quote',
      resource: 'billing',
      action: 'read',
      templateKey: 'selected_clients',
      selectedClientIds: [CLIENT_ID],
    }]);
    vi.mocked(Quote.getById).mockResolvedValueOnce({
      quote_id: QUOTE_ID, client_id: '99999999-9999-4999-8999-999999999999',
    } as Awaited<ReturnType<typeof Quote.getById>>);
    expect(await reorderQuoteItems(QUOTE_ID, [QUOTE_ITEM_ID])).toMatchObject({
      permissionError: 'Permission denied for quote action',
    });
    expect(QuoteItem.reorder).not.toHaveBeenCalled();
  });

  it.each([false, true])('projects costs on revisions, every version and acceptance (service update = %s)', async (canUpdateService) => {
    const { createQuoteRevision, listQuoteVersions, markQuoteAccepted } = await import('../../src/actions/quoteActions');
    hasPermissionMock.mockImplementation(async (_user, resource, action) =>
      resource !== 'service' || (action === 'update' && canUpdateService));
    const cost = { cost: 2400, cost_currency: 'USD' };
    const sent = {
      quote_id: QUOTE_ID, tenant: TENANT_ID, client_id: CLIENT_ID, status: 'sent' as const,
      quote_items: [{ quote_item_id: QUOTE_ITEM_ID, ...cost }],
    } as Awaited<ReturnType<typeof Quote.createRevision>>;
    const revised = { ...sent, version: 2, status: 'draft' as const };
    const original = { ...sent, version: 1 };
    vi.mocked(Quote.getById).mockResolvedValue(sent);
    vi.spyOn(Quote, 'createRevision').mockResolvedValue(revised);
    vi.spyOn(Quote, 'listVersions').mockResolvedValue([revised, original]);
    decideQuoteMock.mockResolvedValue({ status: 'decided', quote: { ...sent, status: 'accepted' } });

    const revision = await createQuoteRevision(QUOTE_ID);
    const versions = await listQuoteVersions(QUOTE_ID);
    const accepted = await markQuoteAccepted(QUOTE_ID);
    expect(versions).toMatchObject([{ version: 2 }, { version: 1 }]);
    expect(accepted).toMatchObject({ status: 'accepted' });
    for (const result of [revision, ...(Array.isArray(versions) ? versions : []), accepted]) {
      expect(result).toHaveProperty('quote_items.0.quote_item_id', QUOTE_ITEM_ID);
      if (canUpdateService) {
        expect(result).toMatchObject({ quote_items: [cost] });
      } else {
        expect(result).not.toHaveProperty('quote_items.0.cost');
        expect(result).not.toHaveProperty('quote_items.0.cost_currency');
      }
    }
    expect(sent.quote_items?.[0]).toMatchObject(cost);
  });

  it.each(['unrestricted', 'source redacted', 'result redacted', 'result denied'])(
    'limits the invoice conversion response when access is %s',
    async (access) => {
      const { convertQuoteToInvoice } = await import('../../src/actions/quoteActions');
      const accepted = { quote_id: QUOTE_ID, client_id: CLIENT_ID, status: 'accepted' };
      const quote = { ...accepted, status: 'converted', converted_invoice_id: 'invoice-1' };
      const invoice = {
        invoice_id: 'invoice-1', invoice_number: 'INV-1', subtotal: 2400, total_amount: 2400,
        invoice_charges: [{ unit_price: 1200, net_amount: 2400, total_price: 2400 }],
      };
      vi.mocked(Quote.getById).mockResolvedValue(accepted as any);
      convertQuoteInvoiceMock.mockResolvedValue({ quote, invoice });
      quoteBundleRulesMock.mockImplementation(async (_conn, input) => {
        const { action } = input.resource;
        if (action !== 'read') return [];
        const status = input.record.status;
        if ((access === 'source redacted' && status === 'accepted') || (access === 'result redacted' && status === 'converted')) {
          return [{ id: 'margin', resource: 'billing', action, templateKey: 'selected_clients',
            selectedClientIds: [CLIENT_ID], redactedFields: ['margin', 'converted_invoice_id'] }];
        }
        if (access === 'result denied' && status === 'converted') {
          return [{ id: 'foreign', resource: 'billing', action, templateKey: 'selected_clients',
            selectedClientIds: ['another-client'] }];
        }
        return [];
      });

      const response = await convertQuoteToInvoice(QUOTE_ID);
      expect(convertQuoteInvoiceMock).toHaveBeenCalledTimes(1);
      expect(response).toEqual(access === 'unrestricted' ? { quote, invoice } : { converted: true });
    },
  );

  it('drops caller-supplied actors from both item schemas', async () => {
    const { createQuoteItemSchema, updateQuoteItemSchema } = await import('../../src/schemas/quoteSchemas');
    const parsedCreate = createQuoteItemSchema.parse({
      ...baseItemInput, created_by: USER_ID, updated_by: USER_ID,
    });
    const parsedUpdate = updateQuoteItemSchema.parse({
      description: 'Edited', created_by: USER_ID, updated_by: USER_ID,
    });
    expect(parsedCreate).not.toHaveProperty('created_by');
    expect(parsedCreate).not.toHaveProperty('updated_by');
    expect(parsedUpdate).toEqual({ description: 'Edited' });
  });

  it('returns typed quote frequency refusals through the localized action-error channel', async () => {
    const { ClientCadenceFrequencyNotAllowedError } = await import('../../../../shared/billingClients/clientCadenceFrequencyRule');
    convertQuoteMock.mockRejectedValue(new ClientCadenceFrequencyNotAllowedError({
      authoredFrequency: 'weekly', clientBillingCycle: 'monthly',
    }));
    vi.mocked(Quote.getById).mockResolvedValue({ quote_id: QUOTE_ID, tenant: TENANT_ID, client_id: CLIENT_ID } as any);
    const { convertQuoteToContract } = await import('../../src/actions/quoteActions');
    const result = await convertQuoteToContract(QUOTE_ID);
    expect(convertQuoteMock, JSON.stringify(result)).toHaveBeenCalled();
    expect(result).toMatchObject({
      messageKey: 'msp/contract-lines:errors.line.clientCadenceFrequencyUnsupported',
      messageParams: {
        cycle: { messageKey: 'features/billing:enums.billingFrequency.monthly' },
        frequency: { messageKey: 'features/billing:enums.billingFrequency.weekly' },
      },
    });
  });

  it('returns the rate to fix when converting to an invoice is refused for tax', async () => {
    const { ManualInvoiceError } = await import('../../src/errors/manualInvoiceErrors');
    const params = { rate: 'New York Tax 8.875% (US-NY)', rateProblem: 'ended', rateDate: '2026-12-01' };
    convertQuoteInvoiceMock.mockRejectedValue(new ManualInvoiceError('INVALID_DEFAULT_TAX_RATE',
      'The default tax rate New York Tax 8.875% (US-NY) ended on 2026-12-01.', params));
    vi.mocked(Quote.getById).mockResolvedValue({ quote_id: QUOTE_ID, tenant: TENANT_ID, client_id: CLIENT_ID } as any);
    const { convertQuoteToInvoice } = await import('../../src/actions/quoteActions');

    expect(await convertQuoteToInvoice(QUOTE_ID)).toMatchObject({
      actionError: 'The default tax rate New York Tax 8.875% (US-NY) ended on 2026-12-01.',
      messageKey: 'msp/invoicing:manualInvoices.errors.INVALID_DEFAULT_TAX_RATE_ENDED',
      messageParams: params,
    });
  });

  it('T042: createQuote requires billing:create permission', async () => {
    hasPermissionMock.mockResolvedValue(false);

    const { createQuote } = await import('../../src/actions/quoteActions');
    const result = await createQuote(baseQuoteInput as any);

    expect(result).toEqual({
      permissionError: 'Permission denied: Cannot create quotes',
      messageKey: 'msp/quotes:errors.permissions.create',
    });
    expect(Quote.create).not.toHaveBeenCalled();
  });

  it('T043: createQuote returns the created quote with generated number', async () => {
    vi.spyOn(Quote, 'getById').mockResolvedValue({ quote_id: QUOTE_ID, quote_number: 'Q-0007', title: baseQuoteInput.title } as any);

    const { createQuote } = await import('../../src/actions/quoteActions');
    const result = await createQuote(baseQuoteInput as any);

    expect(Quote.create).toHaveBeenCalledWith(
      mockTrx,
      TENANT_ID,
      expect.objectContaining({
        title: baseQuoteInput.title,
        created_by: USER_ID,
      })
    );
    expect(result).toMatchObject({ quote_id: QUOTE_ID, quote_number: 'Q-0007' });
  });

  it('T009: createQuote resolves omitted currency as client default, then tenant default, then USD, with explicit currency winning', async () => {
    const baseImpl = mockKnex.getMockImplementation();
    const withCurrency = (clientCurrency: string | null, tenantCurrency: string | null) => {
      mockKnex.mockImplementation((table: string) => {
        if (table === 'clients') {
          return makeQuery(clientCurrency ? { default_currency_code: clientCurrency } : null);
        }
        if (table === 'default_billing_settings') {
          return makeQuery(tenantCurrency ? { default_currency_code: tenantCurrency } : null);
        }
        return baseImpl!(table);
      });
    };

    const { createQuote } = await import('../../src/actions/quoteActions');
    const withoutCurrency = { ...baseQuoteInput, currency_code: undefined };

    withCurrency('EUR', 'AUD');
    await createQuote(withoutCurrency as any);
    expect(Quote.create).toHaveBeenLastCalledWith(
      mockTrx,
      TENANT_ID,
      expect.objectContaining({ currency_code: 'EUR' })
    );

    withCurrency(null, 'AUD');
    await createQuote(withoutCurrency as any);
    expect(Quote.create).toHaveBeenLastCalledWith(
      mockTrx,
      TENANT_ID,
      expect.objectContaining({ currency_code: 'AUD' })
    );

    withCurrency(null, null);
    await createQuote(withoutCurrency as any);
    expect(Quote.create).toHaveBeenLastCalledWith(
      mockTrx,
      TENANT_ID,
      expect.objectContaining({ currency_code: 'USD' })
    );

    // An explicit currency always wins over both defaults.
    withCurrency('EUR', 'AUD');
    await createQuote({ ...baseQuoteInput, currency_code: 'GBP' } as any);
    expect(Quote.create).toHaveBeenLastCalledWith(
      mockTrx,
      TENANT_ID,
      expect.objectContaining({ currency_code: 'GBP' })
    );
  });

  it('T044: updateQuote enforces status transition rules', async () => {
    decideQuoteMock.mockResolvedValue({ status: 'not_pending', currentStatus: 'draft' });

    const { updateQuote } = await import('../../src/actions/quoteActions');

    expect(await updateQuote(QUOTE_ID, { status: 'accepted' } as any)).toHaveProperty('actionError');
  });

  it('T045: deleteQuote rejects deletion of sent or accepted quotes', async () => {
    vi.spyOn(Quote, 'delete').mockRejectedValue(new Error('Quote with business history cannot be deleted; archive it instead'));

    const { deleteQuote } = await import('../../src/actions/quoteActions');

    await expect(deleteQuote(QUOTE_ID)).rejects.toThrow(
      'Quote with business history cannot be deleted; archive it instead'
    );
  });

  it('T046: addQuoteItem with service_id returns catalog-populated defaults', async () => {
    vi.spyOn(QuoteItem, 'create').mockResolvedValue({
      quote_item_id: QUOTE_ITEM_ID,
      ...baseItemInput,
      service_id: SERVICE_ID,
      service_name: 'Managed Endpoint',
      service_sku: 'ME-100',
      billing_method: 'fixed',
      unit_of_measure: 'device',
      total_price: 3000,
      net_amount: 3000,
      tax_amount: 0,
      display_order: 0,
    });

    const { addQuoteItem } = await import('../../src/actions/quoteActions');
    const result = await addQuoteItem({ ...baseItemInput, service_id: SERVICE_ID } as any);

    expect(QuoteItem.create).toHaveBeenCalledWith(
      mockTrx,
      TENANT_ID,
      expect.objectContaining({ service_id: SERVICE_ID, created_by: USER_ID })
    );
    expect(result).toMatchObject({
      service_name: 'Managed Endpoint',
      service_sku: 'ME-100',
      unit_price: 1500,
      billing_method: 'fixed',
    });
  });

  it('T047: addQuoteItem accepts all billing methods', async () => {
    const { addQuoteItem } = await import('../../src/actions/quoteActions');
    const billingMethods = ['fixed', 'hourly', 'usage'] as const;

    for (const billingMethod of billingMethods) {
      const result = await addQuoteItem({
        ...baseItemInput,
        billing_method: billingMethod,
      } as any);

      expect(result).toMatchObject({ billing_method: billingMethod });
    }
  });

  it('T048: addQuoteItem allows rate overrides different from catalog default', async () => {
    const { addQuoteItem } = await import('../../src/actions/quoteActions');
    const result = await addQuoteItem({
      ...baseItemInput,
      service_id: SERVICE_ID,
      unit_price: 2750,
    } as any);

    expect(QuoteItem.create).toHaveBeenCalledWith(
      mockTrx,
      TENANT_ID,
      expect.objectContaining({ service_id: SERVICE_ID, unit_price: 2750 })
    );
    expect(result).toMatchObject({ unit_price: 2750 });
  });

  it('T049: addQuoteItem stores is_optional when flagged', async () => {
    const { addQuoteItem } = await import('../../src/actions/quoteActions');
    const result = await addQuoteItem({
      ...baseItemInput,
      is_optional: true,
    } as any);

    expect(QuoteItem.create).toHaveBeenCalledWith(
      mockTrx,
      TENANT_ID,
      expect.objectContaining({ is_optional: true })
    );
    expect(result).toMatchObject({ is_optional: true });
  });

  it('T050: addQuoteItem stores recurring billing metadata', async () => {
    const { addQuoteItem } = await import('../../src/actions/quoteActions');
    const result = await addQuoteItem({
      ...baseItemInput,
      is_recurring: true,
      billing_frequency: 'monthly',
    } as any);

    expect(QuoteItem.create).toHaveBeenCalledWith(
      mockTrx,
      TENANT_ID,
      expect.objectContaining({ is_recurring: true, billing_frequency: 'monthly' })
    );
    expect(result).toMatchObject({ is_recurring: true, billing_frequency: 'monthly' });
  });

  it('T050a: creating a quote template keeps is_template=true and omits numbering', async () => {
    vi.spyOn(Quote, 'getById').mockResolvedValue({
      quote_id: QUOTE_ID,
      is_template: true,
      quote_number: null,
      title: 'Template quote',
    } as any);

    const { createQuote } = await import('../../src/actions/quoteActions');
    const result = await createQuote({
      ...baseQuoteInput,
      client_id: null,
      is_template: true,
    } as any);

    expect(Quote.create).toHaveBeenCalledWith(
      mockTrx,
      TENANT_ID,
      expect.objectContaining({ is_template: true })
    );
    expect(result).toMatchObject({ is_template: true, quote_number: null });
  });

  it('T050b: createQuoteFromTemplate copies all template items into a new draft quote', async () => {
    vi.spyOn(Quote, 'getById')
      .mockResolvedValueOnce(templateQuote as any)
      .mockResolvedValueOnce({
        quote_id: QUOTE_ID,
        quote_number: 'Q-0099',
        is_template: false,
        quote_items: templateQuote.quote_items,
      } as any);

    const { createQuoteFromTemplate } = await import('../../src/actions/quoteActions');
    const result = await createQuoteFromTemplate(templateQuote.quote_id, {
      client_id: baseQuoteInput.client_id,
      quote_date: baseQuoteInput.quote_date,
      valid_until: baseQuoteInput.valid_until,
    } as any);

    expect(QuoteItem.create).toHaveBeenCalledTimes(2);
    expect(QuoteItem.create).toHaveBeenNthCalledWith(
      1,
      mockTrx,
      TENANT_ID,
      expect.objectContaining({
        quote_id: QUOTE_ID,
        description: 'Managed Endpoint',
        is_optional: true,
        is_recurring: true,
        billing_frequency: 'monthly',
      }),
      { catalogDescriptionSnapshot: null, catalogDescriptionEdited: false, imageSnapshot: undefined }
    );
    expect(QuoteItem.create).toHaveBeenNthCalledWith(
      2,
      mockTrx,
      TENANT_ID,
      expect.objectContaining({
        quote_id: QUOTE_ID,
        description: 'Onboarding',
        is_optional: false,
        is_recurring: false,
      }),
      { catalogDescriptionSnapshot: null, catalogDescriptionEdited: false, costSnapshot: { cost: null, cost_currency: null }, imageSnapshot: undefined }
    );
    expect(result).toMatchObject({ quote_id: QUOTE_ID, quote_items: templateQuote.quote_items });
  });

  it('refuses a missing applicable quote price but persists an explicitly entered zero', async () => {
    const { createQuoteFromTemplate } = await import('../../src/actions/quoteActions');
    const base = {
      client_id: baseQuoteInput.client_id,
      quote_date: baseQuoteInput.quote_date,
      valid_until: baseQuoteInput.valid_until,
    };
    for (const [localId, label] of [['retired-rate', 'Retired catalog item'], ['foreign-rate', 'Foreign-only item']] as const) {
      vi.spyOn(Quote, 'getById')
        .mockResolvedValueOnce(templateQuote as any)
        .mockResolvedValue({ quote_id: QUOTE_ID, quote_number: `Q-${localId}`, is_template: false, quote_items: [] } as any);
      const missing = await createQuoteFromTemplate(templateQuote.quote_id, {
        ...base,
        items: [{ local_id: localId, description: label, quantity: 1, unit_price: 0, service_name: label, needs_price: true }],
      } as any);
      expect(JSON.stringify(missing)).toMatch(new RegExp(`Set an explicit ${label} price.*Enter 0 if zero is intentional`, 'i'));
      expect(QuoteItem.create).not.toHaveBeenCalled();
    }

    vi.spyOn(Quote, 'getById')
      .mockResolvedValueOnce(templateQuote as any)
      .mockResolvedValue({ quote_id: QUOTE_ID, quote_number: 'Q-0103', is_template: false, quote_items: [] } as any);
    const explicitResult = await createQuoteFromTemplate(templateQuote.quote_id, {
      ...base,
      items: [{ local_id: 'explicit-zero', description: 'Foreign-only item', quantity: 1, unit_price: 0, service_name: 'Foreign-only item', needs_price: false }],
    } as any);
    expect(explicitResult).toHaveProperty('quote_id');
    expect(explicitResult).not.toHaveProperty('actionError');
    expect(QuoteItem.create).toHaveBeenCalledWith(
      mockTrx, TENANT_ID, expect.objectContaining({ unit_price: 0 }), { costSnapshot: undefined },
    );
  });

  it('T008: createQuoteFromTemplate carries template-owned fields through to Quote.create', async () => {
    vi.spyOn(Quote, 'getById')
      .mockResolvedValueOnce(templateQuote as any)
      .mockResolvedValueOnce({
        quote_id: QUOTE_ID,
        quote_number: 'Q-0100',
        is_template: false,
        quote_items: templateQuote.quote_items,
      } as any);

    const { createQuoteFromTemplate } = await import('../../src/actions/quoteActions');
    await createQuoteFromTemplate(templateQuote.quote_id, {
      client_id: baseQuoteInput.client_id,
      quote_date: baseQuoteInput.quote_date,
      valid_until: baseQuoteInput.valid_until,
    } as any);

    expect(Quote.create).toHaveBeenCalledWith(
      mockTrx,
      TENANT_ID,
      expect.objectContaining({
        title: 'Template quote',
        description: 'Template description',
        client_notes: 'Template note',
        terms_and_conditions: 'Template terms',
        currency_code: 'USD',
      })
    );
  });

  describe('createQuoteFromTemplate document layout (alga-2026-0002902)', () => {
    const CALLER_LAYOUT_ID = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
    const TEMPLATE_LAYOUT_ID = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';

    const stubLayoutTemplateLoad = () => {
      vi.spyOn(Quote, 'getById')
        .mockResolvedValueOnce({ ...templateQuote, template_id: TEMPLATE_LAYOUT_ID } as any)
        .mockResolvedValueOnce({ quote_id: QUOTE_ID, quote_number: 'Q-0300', is_template: false, quote_items: [] } as any);
    };

    const createdLayoutId = () => (Quote.create as any).mock.calls[0][2].template_id;

    it('T902d: keeps the layout the caller picked', async () => {
      stubLayoutTemplateLoad();

      const { createQuoteFromTemplate } = await import('../../src/actions/quoteActions');
      await createQuoteFromTemplate(templateQuote.quote_id, {
        client_id: baseQuoteInput.client_id,
        quote_date: baseQuoteInput.quote_date,
        valid_until: baseQuoteInput.valid_until,
        template_id: CALLER_LAYOUT_ID,
      } as any);

      expect(createdLayoutId()).toBe(CALLER_LAYOUT_ID);
    });

    it('T902e: honours an explicit "use default layout" over the template layout', async () => {
      stubLayoutTemplateLoad();

      const { createQuoteFromTemplate } = await import('../../src/actions/quoteActions');
      await createQuoteFromTemplate(templateQuote.quote_id, {
        client_id: baseQuoteInput.client_id,
        quote_date: baseQuoteInput.quote_date,
        valid_until: baseQuoteInput.valid_until,
        template_id: null,
      } as any);

      expect(createdLayoutId()).toBeNull();
    });

    it('T902f: inherits the template layout when the caller supplies none', async () => {
      stubLayoutTemplateLoad();

      const { createQuoteFromTemplate } = await import('../../src/actions/quoteActions');
      await createQuoteFromTemplate(templateQuote.quote_id, {
        client_id: baseQuoteInput.client_id,
        quote_date: baseQuoteInput.quote_date,
        valid_until: baseQuoteInput.valid_until,
      } as any);

      expect(createdLayoutId()).toBe(TEMPLATE_LAYOUT_ID);
    });
  });

  it('T050c: createQuoteFromTemplate returns a newly numbered draft quote', async () => {
    vi.spyOn(Quote, 'getById')
      .mockResolvedValueOnce(templateQuote as any)
      .mockResolvedValueOnce({
        quote_id: QUOTE_ID,
        quote_number: 'Q-0042',
        is_template: false,
        quote_items: [],
      } as any);

    const { createQuoteFromTemplate } = await import('../../src/actions/quoteActions');
    const result = await createQuoteFromTemplate(templateQuote.quote_id, {
      client_id: baseQuoteInput.client_id,
      quote_date: baseQuoteInput.quote_date,
      valid_until: baseQuoteInput.valid_until,
    } as any);

    expect(result).toMatchObject({ quote_number: 'Q-0042', is_template: false });
  });

  const TEMPLATE_TERMS_BLOCK = [
    {
      type: 'paragraph',
      content: [
        { type: 'text', text: 'Template terms' },
        { type: 'link', href: 'https://example.com/template', content: [{ type: 'text', text: 'here' }] },
      ],
    },
  ];
  const TEMPLATE_TERMS_TEXT = 'Template terms here';

  const createTemplateWithTerms = (overrides: Record<string, unknown> = {}) => ({
    ...templateQuote,
    terms_and_conditions: TEMPLATE_TERMS_TEXT,
    terms_and_conditions_block: TEMPLATE_TERMS_BLOCK,
    quote_items: [],
    ...overrides,
  });

  const invokeCreateFromTemplate = async (input: Record<string, unknown>) => {
    vi.spyOn(Quote, 'getById')
      .mockResolvedValueOnce(createTemplateWithTerms() as any)
      .mockResolvedValueOnce({ quote_id: QUOTE_ID, quote_number: 'Q-0099', is_template: false, quote_items: [] } as any);

    const { createQuoteFromTemplate } = await import('../../src/actions/quoteActions');
    await createQuoteFromTemplate(templateQuote.quote_id, {
      client_id: baseQuoteInput.client_id,
      quote_date: baseQuoteInput.quote_date,
      valid_until: baseQuoteInput.valid_until,
      ...input,
    } as any);
  };

  it('T022: createQuoteFromTemplate inherits template terms only when neither field is supplied', async () => {
    await invokeCreateFromTemplate({});

    expect(Quote.create).toHaveBeenCalledWith(
      expect.anything(),
      TENANT_ID,
      expect.objectContaining({
        terms_and_conditions: TEMPLATE_TERMS_TEXT,
        terms_and_conditions_block: TEMPLATE_TERMS_BLOCK,
      })
    );
  });

  it('T022: a rich override replaces the template terms without inheriting its text', async () => {
    const overrideBlock = [{ type: 'paragraph', content: [{ type: 'text', text: 'Override' }] }];
    await invokeCreateFromTemplate({ terms_and_conditions_block: overrideBlock });

    expect(Quote.create).toHaveBeenCalledWith(
      expect.anything(),
      TENANT_ID,
      expect.objectContaining({
        terms_and_conditions_block: overrideBlock,
        terms_and_conditions: null,
      })
    );
  });

  it('T022: a plain-text override replaces the template terms without inheriting its block', async () => {
    await invokeCreateFromTemplate({ terms_and_conditions: 'Plain override' });

    expect(Quote.create).toHaveBeenCalledWith(
      expect.anything(),
      TENANT_ID,
      expect.objectContaining({
        terms_and_conditions: 'Plain override',
        terms_and_conditions_block: null,
      })
    );
  });

  it('T022: explicitly clearing terms does not restore the template terms', async () => {
    await invokeCreateFromTemplate({ terms_and_conditions: null, terms_and_conditions_block: null });

    expect(Quote.create).toHaveBeenCalledWith(
      expect.anything(),
      TENANT_ID,
      expect.objectContaining({
        terms_and_conditions: null,
        terms_and_conditions_block: null,
      })
    );
  });

  it('T050d: listQuotes separates template and non-template views with is_template filtering', async () => {
    const { listQuotes } = await import('../../src/actions/quoteActions');

    await listQuotes({ is_template: true });
    await listQuotes();

    expect(Quote.listByTenant).toHaveBeenNthCalledWith(
      1,
      mockKnex,
      TENANT_ID,
      expect.objectContaining({ is_template: true })
    );
    expect(Quote.listByTenant).toHaveBeenNthCalledWith(
      2,
      mockKnex,
      TENANT_ID,
      expect.not.objectContaining({ is_template: expect.anything() })
    );
  });

  it('T050e: quote templates are excluded from the normal status lifecycle', async () => {
    vi.spyOn(Quote, 'update').mockRejectedValue(new Error('Quote templates do not participate in status transitions'));

    const { updateQuote } = await import('../../src/actions/quoteActions');

    expect(await updateQuote(QUOTE_ID, { status: 'sent' } as any)).toHaveProperty('actionError');
  });


  it('T119: submitQuoteForApproval changes status from draft to pending_approval', async () => {
    vi.spyOn(Quote, 'getById').mockResolvedValueOnce({
      quote_id: QUOTE_ID,
      status: 'draft',
      is_template: false,
    } as any);
    vi.spyOn(Quote, 'update').mockResolvedValueOnce({
      quote_id: QUOTE_ID,
      status: 'pending_approval',
    } as any);

    const { submitQuoteForApproval } = await import('../../src/actions/quoteActions');
    const result = await submitQuoteForApproval(QUOTE_ID);

    expect(Quote.update).toHaveBeenCalledWith(
      mockTrx,
      TENANT_ID,
      QUOTE_ID,
      expect.objectContaining({
        status: 'pending_approval',
        updated_by: USER_ID,
      })
    );
    expect(result).toMatchObject({ quote_id: QUOTE_ID, status: 'pending_approval' });
  });


  it('T120: approveQuote changes status from pending_approval to approved', async () => {
    vi.spyOn(Quote, 'getById').mockResolvedValueOnce({
      quote_id: QUOTE_ID,
      status: 'pending_approval',
      is_template: false,
    } as any);
    vi.spyOn(Quote, 'update').mockResolvedValueOnce({
      quote_id: QUOTE_ID,
      status: 'approved',
    } as any);

    const { approveQuote } = await import('../../src/actions/quoteActions');
    const result = await approveQuote(QUOTE_ID, 'Looks good');

    expect(Quote.update).toHaveBeenCalledWith(
      mockTrx,
      TENANT_ID,
      QUOTE_ID,
      expect.objectContaining({
        status: 'approved',
        updated_by: USER_ID,
      })
    );
    expect(QuoteActivity.create).toHaveBeenCalledWith(
      mockTrx,
      TENANT_ID,
      expect.objectContaining({
        quote_id: QUOTE_ID,
        activity_type: 'approved',
        description: 'Quote approved: Looks good',
        metadata: { comment: 'Looks good' },
      })
    );
    expect(result).toMatchObject({ quote_id: QUOTE_ID, status: 'approved' });
  });


  it('T121: requestQuoteApprovalChanges returns a pending quote to draft with comment', async () => {
    vi.spyOn(Quote, 'getById').mockResolvedValueOnce({
      quote_id: QUOTE_ID,
      status: 'pending_approval',
      is_template: false,
    } as any);
    vi.spyOn(Quote, 'update').mockResolvedValueOnce({
      quote_id: QUOTE_ID,
      status: 'draft',
    } as any);

    const { requestQuoteApprovalChanges } = await import('../../src/actions/quoteActions');
    const result = await requestQuoteApprovalChanges(QUOTE_ID, 'Please revise pricing');

    expect(Quote.update).toHaveBeenCalledWith(
      mockTrx,
      TENANT_ID,
      QUOTE_ID,
      expect.objectContaining({
        status: 'draft',
        updated_by: USER_ID,
      })
    );
    expect(QuoteActivity.create).toHaveBeenCalledWith(
      mockTrx,
      TENANT_ID,
      expect.objectContaining({
        quote_id: QUOTE_ID,
        activity_type: 'approval_changes_requested',
        description: 'Approval changes requested: Please revise pricing',
        metadata: { comment: 'Please revise pricing' },
      })
    );
    expect(result).toMatchObject({ quote_id: QUOTE_ID, status: 'draft' });
  });


  it('requestQuoteApprovalChanges rejects a blank comment without touching the quote', async () => {
    const { requestQuoteApprovalChanges } = await import('../../src/actions/quoteActions');
    const result = await requestQuoteApprovalChanges(QUOTE_ID, '   ');

    expect(result).toMatchObject({ actionError: 'A comment is required when requesting quote changes' });
    expect(Quote.update).not.toHaveBeenCalled();
    expect(QuoteActivity.create).not.toHaveBeenCalled();
  });

  it('requestQuoteApprovalChanges requires quotes:approve permission', async () => {
    hasPermissionMock.mockImplementation(async (_user: unknown, resource: string, action: string) => (
      !(resource === 'quotes' && action === 'approve')
    ));
    const { requestQuoteApprovalChanges } = await import('../../src/actions/quoteActions');
    const result = await requestQuoteApprovalChanges(QUOTE_ID, 'Please revise');

    expect(result).toMatchObject({ permissionError: expect.stringMatching(/Permission denied/) });
    expect(Quote.update).not.toHaveBeenCalled();
  });

  it('T122: approveQuote requires quotes:approve permission', async () => {
    hasPermissionMock.mockImplementation(async (_user: unknown, resource: string, action: string) => (
      !(resource === 'quotes' && action === 'approve')
    ));

    const { approveQuote } = await import('../../src/actions/quoteActions');
    const result = await approveQuote(QUOTE_ID, 'Denied');

    expect(result).toEqual({
      permissionError: 'Permission denied: Cannot approve quotes',
      messageKey: 'msp/quotes:errors.permissions.approve',
    });
    expect(Quote.update).not.toHaveBeenCalled();
    expect(QuoteActivity.create).not.toHaveBeenCalled();
  });


  it('T123: sendQuote allows draft quotes to be sent directly when approval is disabled', async () => {
    approvalSettingsMock.mockResolvedValueOnce({ approvalRequired: false });
    const draftQuote = {
      quote_id: QUOTE_ID,
      quote_number: 'Q-0001',
      title: 'Quote',
      total_amount: 5000,
      currency_code: 'USD',
      valid_until: '2026-03-20T00:00:00.000Z',
      status: 'draft',
      is_template: false,
      client_id: null,
      contact_id: null,
    };
    vi.spyOn(Quote, 'getById')
      .mockResolvedValueOnce(draftQuote as any)
      .mockResolvedValueOnce({ ...draftQuote, status: 'sent' } as any);

    const { sendQuote } = await import('../../src/actions/quoteActions');
    const result = await sendQuote(QUOTE_ID, { email_addresses: ['client@example.com'] });

    expect(approvalSettingsMock).toHaveBeenCalledWith(mockTrx, TENANT_ID);
    expect(Quote.update).toHaveBeenCalledWith(
      mockTrx,
      TENANT_ID,
      QUOTE_ID,
      expect.objectContaining({ status: 'sent' })
    );
    expect(result).toMatchObject({ status: 'sent' });
  });


  it('T124: duplicateQuote creates a draft copy with a new quote number and copied items', async () => {
    const duplicatedQuoteId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    const duplicatedQuote = {
      quote_id: duplicatedQuoteId,
      quote_number: 'Q-0099',
      status: 'draft',
      is_template: false,
      quote_items: [
        { quote_item_id: 'dup-item-1', description: templateQuote.quote_items[0].description },
        { quote_item_id: 'dup-item-2', description: templateQuote.quote_items[1].description },
      ],
    };

    vi.spyOn(Quote, 'getById')
      .mockResolvedValueOnce({
        ...templateQuote,
        quote_id: QUOTE_ID,
        quote_number: 'Q-0007',
        is_template: false,
        client_id: baseQuoteInput.client_id,
        contact_id: 'contact-1',
        quote_date: baseQuoteInput.quote_date,
        valid_until: baseQuoteInput.valid_until,
      } as any)
      .mockResolvedValueOnce(duplicatedQuote as any);
    vi.spyOn(Quote, 'create').mockResolvedValueOnce({ quote_id: duplicatedQuoteId } as any);

    const { duplicateQuote } = await import('../../src/actions/quoteActions');
    const result = await duplicateQuote(QUOTE_ID);

    expect(Quote.create).toHaveBeenCalledWith(
      mockTrx,
      TENANT_ID,
      expect.objectContaining({
        title: templateQuote.title,
        is_template: false,
        created_by: USER_ID,
      })
    );
    expect(QuoteItem.create).toHaveBeenCalledTimes(templateQuote.quote_items.length);
    expect(result).toMatchObject({
      quote_id: duplicatedQuoteId,
      quote_number: 'Q-0099',
      status: 'draft',
      quote_items: expect.arrayContaining([
        expect.objectContaining({ description: 'Managed Endpoint' }),
        expect.objectContaining({ description: 'Onboarding' }),
      ]),
    });
  });


  it('T125: duplicateQuote gives duplicated items fresh item IDs', async () => {
    const duplicatedQuoteId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
    const duplicatedItemIds = ['new-item-1', 'new-item-2'];

    vi.spyOn(Quote, 'getById')
      .mockResolvedValueOnce({
        ...templateQuote,
        quote_id: QUOTE_ID,
        quote_number: 'Q-0008',
        is_template: false,
      } as any)
      .mockResolvedValueOnce({
        quote_id: duplicatedQuoteId,
        quote_number: 'Q-0100',
        status: 'draft',
        is_template: false,
        quote_items: [
          { ...templateQuote.quote_items[0], quote_item_id: duplicatedItemIds[0] },
          { ...templateQuote.quote_items[1], quote_item_id: duplicatedItemIds[1] },
        ],
      } as any);
    vi.spyOn(Quote, 'create').mockResolvedValueOnce({ quote_id: duplicatedQuoteId } as any);
    vi.spyOn(QuoteItem, 'create')
      .mockResolvedValueOnce({ ...templateQuote.quote_items[0], quote_item_id: duplicatedItemIds[0] } as any)
      .mockResolvedValueOnce({ ...templateQuote.quote_items[1], quote_item_id: duplicatedItemIds[1] } as any);

    const { duplicateQuote } = await import('../../src/actions/quoteActions');
    const result = await duplicateQuote(QUOTE_ID);

    expect(result).toMatchObject({
      quote_items: [
        expect.objectContaining({ quote_item_id: duplicatedItemIds[0] }),
        expect.objectContaining({ quote_item_id: duplicatedItemIds[1] }),
      ],
    });
    expect(result.quote_items?.map((item: any) => item.quote_item_id)).not.toEqual(
      templateQuote.quote_items.map((item) => item.quote_item_id)
    );
  });


  it('T127: saveQuoteAsTemplate creates a business template and copies items', async () => {
    const templateQuoteId = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
    vi.spyOn(Quote, 'getById')
      .mockResolvedValueOnce({
        ...templateQuote,
        quote_id: QUOTE_ID,
        quote_number: 'Q-0012',
        is_template: false,
        client_id: baseQuoteInput.client_id,
        contact_id: 'contact-1',
        quote_date: baseQuoteInput.quote_date,
        valid_until: baseQuoteInput.valid_until,
        status: 'sent',
      } as any)
      .mockResolvedValueOnce({
        quote_id: templateQuoteId,
        quote_number: null,
        title: 'Template quote Template',
        is_template: true,
        quote_items: templateQuote.quote_items,
      } as any);
    vi.spyOn(Quote, 'create').mockResolvedValueOnce({ quote_id: templateQuoteId } as any);

    const { saveQuoteAsTemplate } = await import('../../src/actions/quoteActions');
    const result = await saveQuoteAsTemplate(QUOTE_ID);

    expect(Quote.create).toHaveBeenCalledWith(
      mockTrx,
      TENANT_ID,
      expect.objectContaining({
        is_template: true,
        title: 'Template quote Template',
        created_by: USER_ID,
      })
    );
    expect(QuoteItem.create).toHaveBeenCalledTimes(templateQuote.quote_items.length);
    expect(result).toMatchObject({
      quote_id: templateQuoteId,
      quote_number: null,
      is_template: true,
    });
  });


  it('T128: saveQuoteAsTemplate strips client-specific fields from the new template', async () => {
    const templateQuoteId = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
    vi.spyOn(Quote, 'getById').mockResolvedValueOnce({
      ...templateQuote,
      quote_id: QUOTE_ID,
      quote_number: 'Q-0013',
      is_template: false,
      client_id: baseQuoteInput.client_id,
      contact_id: 'contact-2',
      quote_date: baseQuoteInput.quote_date,
      valid_until: baseQuoteInput.valid_until,
      status: 'accepted',
    } as any);
    vi.spyOn(Quote, 'create').mockResolvedValueOnce({ quote_id: templateQuoteId } as any);
    vi.spyOn(Quote, 'getById').mockResolvedValueOnce({
      quote_id: templateQuoteId,
      quote_number: null,
      is_template: true,
      client_id: null,
      contact_id: null,
      quote_date: null,
      valid_until: null,
      status: 'draft',
    } as any);

    const { saveQuoteAsTemplate } = await import('../../src/actions/quoteActions');
    const result = await saveQuoteAsTemplate(QUOTE_ID);

    expect(Quote.create).toHaveBeenCalledWith(
      mockTrx,
      TENANT_ID,
      expect.objectContaining({
        client_id: null,
        contact_id: null,
        quote_date: null,
        valid_until: null,
        is_template: true,
      })
    );
    expect(result).toMatchObject({
      client_id: null,
      contact_id: null,
      quote_date: null,
      valid_until: null,
      is_template: true,
    });
  });

  const targetedItems = (displayDiscountFirst = true): any[] => {
    const base = {
      quote_item_id: 'base-old-id',
      quote_id: QUOTE_ID,
      description: 'Target base item',
      quantity: 1,
      unit_price: 2500,
      total_price: 2500,
      net_amount: 2500,
      tax_amount: 0,
      display_order: displayDiscountFirst ? 1 : 0,
      is_optional: false,
      is_selected: true,
      is_recurring: false,
      billing_frequency: null,
      is_taxable: true,
      billing_method: 'fixed',
    };
    const discount = {
      quote_item_id: 'disc-old-id',
      quote_id: QUOTE_ID,
      description: 'Item-targeted discount',
      quantity: 1,
      unit_price: 500,
      total_price: 500,
      net_amount: 500,
      tax_amount: 0,
      display_order: displayDiscountFirst ? 0 : 1,
      is_optional: false,
      is_selected: true,
      is_recurring: false,
      billing_frequency: null,
      is_discount: true,
      discount_type: 'fixed',
      applies_to_item_id: 'base-old-id',
      applies_to_service_id: null,
      is_taxable: false,
      billing_method: 'fixed',
    };
    return displayDiscountFirst ? [discount, base] : [base, discount];
  };

  const stubItemCreateWithSequentialIds = (ids: string[]) => {
    let index = 0;
    vi.spyOn(QuoteItem, 'create').mockImplementation(async (_knex, _tenant, input: any) => ({
      quote_item_id: ids[Math.min(index++, ids.length - 1)],
      ...input,
    }) as any);
  };

  it('T140: createQuoteFromTemplate remaps item-targeted discounts even when stored before their target', async () => {
    vi.spyOn(Quote, 'getById')
      .mockResolvedValueOnce({ ...templateQuote, is_template: true, quote_items: targetedItems(true) } as any)
      .mockResolvedValueOnce({ quote_id: QUOTE_ID, quote_number: 'Q-0101', is_template: false, quote_items: [] } as any);
    vi.spyOn(Quote, 'create').mockResolvedValueOnce({ quote_id: QUOTE_ID } as any);
    stubItemCreateWithSequentialIds(['new-base-1', 'new-disc-1']);

    const { createQuoteFromTemplate } = await import('../../src/actions/quoteActions');
    await createQuoteFromTemplate(templateQuote.quote_id, {
      client_id: baseQuoteInput.client_id,
      quote_date: baseQuoteInput.quote_date,
      valid_until: baseQuoteInput.valid_until,
    } as any);

    const discountCall = QuoteItem.create.mock.calls.find((call: any[]) => (call[2] as any)?.is_discount === true);
    expect(discountCall).toBeTruthy();
    expect((discountCall![2] as any).applies_to_item_id).toBe('new-base-1');
  });

  describe('createQuoteFromTemplate locations (alga-2026-0002902)', () => {
    const OWNED_LOCATION_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    const FOREIGN_LOCATION_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';

    const stubTemplateLoad = (quoteItems: any[]) => {
      vi.spyOn(Quote, 'getById')
        .mockResolvedValueOnce({ ...templateQuote, is_template: true, quote_items: quoteItems } as any)
        .mockResolvedValueOnce({ quote_id: QUOTE_ID, quote_number: 'Q-0200', is_template: false, quote_items: [] } as any);
      vi.spyOn(Quote, 'create').mockResolvedValueOnce({ quote_id: QUOTE_ID } as any);
    };

    const locationOfCreatedItem = (description: string) =>
      (QuoteItem.create as any).mock.calls
        .map((call: any[]) => call[2])
        .find((input: any) => input.description === description)?.location_id;

    it('T902a: nulls a template item location the quote client does not own and keeps one it does', async () => {
      clientLocationRows = [{ location_id: OWNED_LOCATION_ID }];
      stubTemplateLoad([
        { ...templateQuote.quote_items[0], location_id: FOREIGN_LOCATION_ID },
        { ...templateQuote.quote_items[1], location_id: OWNED_LOCATION_ID },
      ]);

      const { createQuoteFromTemplate } = await import('../../src/actions/quoteActions');
      await createQuoteFromTemplate(templateQuote.quote_id, {
        client_id: baseQuoteInput.client_id,
        quote_date: baseQuoteInput.quote_date,
        valid_until: baseQuoteInput.valid_until,
      } as any);

      expect(locationOfCreatedItem('Managed Endpoint')).toBeNull();
      expect(locationOfCreatedItem('Onboarding')).toBe(OWNED_LOCATION_ID);
    });

    it('T902b: honours the item override, remapping discount local ids and preserving the supplied location', async () => {
      clientLocationRows = [{ location_id: OWNED_LOCATION_ID }];
      stubTemplateLoad(templateQuote.quote_items);
      stubItemCreateWithSequentialIds(['new-site-a', 'new-site-b', 'new-discount']);

      const { createQuoteFromTemplate } = await import('../../src/actions/quoteActions');
      await createQuoteFromTemplate(templateQuote.quote_id, {
        client_id: baseQuoteInput.client_id,
        quote_date: baseQuoteInput.quote_date,
        valid_until: baseQuoteInput.valid_until,
        items: [
          {
            local_id: 'local-a',
            description: 'Site A monitoring',
            quantity: 1,
            unit_price: 2500,
            location_id: OWNED_LOCATION_ID,
          },
          {
            local_id: 'local-b',
            description: 'Site B monitoring',
            quantity: 2,
            unit_price: 1500,
            location_id: null,
          },
          {
            local_id: 'local-discount',
            description: 'Loyalty discount',
            quantity: 1,
            unit_price: 0,
            is_discount: true,
            discount_type: 'percentage',
            discount_percentage: 10,
            applies_to_item_id: 'local-a',
          },
        ],
      } as any);

      // The template's own rows are not copied when drafts are supplied.
      const createdDescriptions = (QuoteItem.create as any).mock.calls.map((call: any[]) => call[2].description);
      expect(createdDescriptions).toEqual(['Site A monitoring', 'Site B monitoring', 'Loyalty discount']);
      expect(locationOfCreatedItem('Site A monitoring')).toBe(OWNED_LOCATION_ID);
      expect(locationOfCreatedItem('Site B monitoring')).toBeNull();

      const discountCall = (QuoteItem.create as any).mock.calls
        .map((call: any[]) => call[2])
        .find((input: any) => input.is_discount === true);
      expect(discountCall.applies_to_item_id).toBe('new-site-a');
      // Draft order is preserved regardless of the base-then-discount phases.
      expect(discountCall.display_order).toBe(2);
    });

    it('T902c: nulls every item location when the quote client owns none', async () => {
      clientLocationRows = [];
      stubTemplateLoad([{ ...templateQuote.quote_items[0], location_id: FOREIGN_LOCATION_ID }]);

      const { createQuoteFromTemplate } = await import('../../src/actions/quoteActions');
      await createQuoteFromTemplate(templateQuote.quote_id, {
        client_id: baseQuoteInput.client_id,
        quote_date: baseQuoteInput.quote_date,
        valid_until: baseQuoteInput.valid_until,
      } as any);

      expect(locationOfCreatedItem('Managed Endpoint')).toBeNull();
    });
  });

  it('T141: duplicateQuote remaps item-targeted discounts onto the copied base item', async () => {
    vi.spyOn(Quote, 'getById')
      .mockResolvedValueOnce({ ...templateQuote, quote_id: QUOTE_ID, quote_number: 'Q-0102', is_template: false, quote_items: targetedItems(false) } as any)
      .mockResolvedValueOnce({ quote_id: 'dup-target', quote_number: 'Q-0103', is_template: false, quote_items: [] } as any);
    vi.spyOn(Quote, 'create').mockResolvedValueOnce({ quote_id: 'dup-target' } as any);
    stubItemCreateWithSequentialIds(['new-base-2', 'new-disc-2']);

    const { duplicateQuote } = await import('../../src/actions/quoteActions');
    await duplicateQuote(QUOTE_ID);

    const discountCall = QuoteItem.create.mock.calls.find((call: any[]) => (call[2] as any)?.is_discount === true);
    expect(discountCall).toBeTruthy();
    expect((discountCall![2] as any).applies_to_item_id).toBe('new-base-2');
  });

  it('T142: saveQuoteAsTemplate remaps item-targeted discounts and forces selection', async () => {
    vi.spyOn(Quote, 'getById')
      .mockResolvedValueOnce({ ...templateQuote, quote_id: QUOTE_ID, quote_number: 'Q-0104', is_template: false, quote_items: targetedItems(true) } as any)
      .mockResolvedValueOnce({ quote_id: 'template-target', quote_number: null, is_template: true, quote_items: [] } as any);
    vi.spyOn(Quote, 'create').mockResolvedValueOnce({ quote_id: 'template-target' } as any);
    stubItemCreateWithSequentialIds(['new-base-3', 'new-disc-3']);

    const { saveQuoteAsTemplate } = await import('../../src/actions/quoteActions');
    await saveQuoteAsTemplate(QUOTE_ID);

    const discountCall = QuoteItem.create.mock.calls.find((call: any[]) => (call[2] as any)?.is_discount === true);
    expect(discountCall).toBeTruthy();
    expect((discountCall![2] as any).applies_to_item_id).toBe('new-base-3');
    expect((discountCall![2] as any).is_selected).toBe(true);
  });

  it('T089: repeated send returns the sent quote without repeating delivery', async () => {
    vi.spyOn(Quote, 'getById')
      .mockResolvedValueOnce({
        quote_id: QUOTE_ID,
        quote_number: 'Q-0001',
        title: 'Quote',
        total_amount: 5000,
        currency_code: 'USD',
        valid_until: '2026-03-20T00:00:00.000Z',
        status: 'sent',
        is_template: false,
        client_id: null,
        contact_id: null,
      } as any);

    const { sendQuote } = await import('../../src/actions/quoteActions');

    await expect(sendQuote(QUOTE_ID, { email_addresses: ['client@example.com'] })).resolves.toMatchObject({
      status: 'sent',
    });
    expect(Quote.update).not.toHaveBeenCalled();
    expect(sendEmailMock).not.toHaveBeenCalled();
  });

  it('T090: sendQuote generates PDF, sends email, and updates status to sent', async () => {
    const sendableQuote = {
      quote_id: QUOTE_ID,
      quote_number: 'Q-0001',
      title: 'Quote',
      total_amount: 5000,
      currency_code: 'USD',
      valid_until: '2026-03-20T00:00:00.000Z',
      status: 'draft',
      is_template: false,
      client_id: null,
      contact_id: null,
    };
    vi.spyOn(Quote, 'getById')
      .mockResolvedValueOnce(sendableQuote as any)
      .mockResolvedValueOnce({ ...sendableQuote, status: 'sent', sent_at: '2026-03-13T12:00:00.000Z' } as any);

    const { sendQuote } = await import('../../src/actions/quoteActions');
    const result = await sendQuote(QUOTE_ID, { email_addresses: ['client@example.com'] });

    expect(generatePDFMock).toHaveBeenCalledWith({ quoteId: QUOTE_ID, userId: USER_ID });
    expect(sendEmailMock).toHaveBeenCalled();
    expect(Quote.update).toHaveBeenCalledWith(
      mockTrx,
      TENANT_ID,
      QUOTE_ID,
      expect.objectContaining({ status: 'sent', updated_by: USER_ID, sent_at: expect.any(String) })
    );
    expect(result).toMatchObject({ status: 'sent' });
  });

  it('T090a: sendQuote sends to all provided email addresses', async () => {
    const sendableQuote = {
      quote_id: QUOTE_ID,
      quote_number: 'Q-0001',
      title: 'Quote',
      total_amount: 5000,
      currency_code: 'USD',
      valid_until: '2026-03-20T00:00:00.000Z',
      status: 'draft',
      is_template: false,
      client_id: null,
      contact_id: null,
    };
    vi.spyOn(Quote, 'getById')
      .mockResolvedValueOnce(sendableQuote as any)
      .mockResolvedValueOnce({ ...sendableQuote, status: 'sent' } as any);

    const { sendQuote } = await import('../../src/actions/quoteActions');
    await sendQuote(QUOTE_ID, { email_addresses: ['one@example.com', 'two@example.com'] });

    expect(sendEmailMock).toHaveBeenCalledWith(expect.objectContaining({
      to: ['one@example.com', 'two@example.com'],
    }));
  });

  it('T091: sendQuote logs a sent activity', async () => {
    const sendableQuote = {
      quote_id: QUOTE_ID,
      quote_number: 'Q-0001',
      title: 'Quote',
      total_amount: 5000,
      currency_code: 'USD',
      valid_until: '2026-03-20T00:00:00.000Z',
      status: 'draft',
      is_template: false,
      client_id: null,
      contact_id: null,
    };
    vi.spyOn(Quote, 'getById')
      .mockResolvedValueOnce(sendableQuote as any)
      .mockResolvedValueOnce({ ...sendableQuote, status: 'sent' } as any);

    const { sendQuote } = await import('../../src/actions/quoteActions');
    await sendQuote(QUOTE_ID, { email_addresses: ['client@example.com'] });

    expect(QuoteActivity.create).toHaveBeenCalledWith(
      mockKnex,
      TENANT_ID,
      expect.objectContaining({
        quote_id: QUOTE_ID,
        activity_type: 'sent',
        metadata: expect.objectContaining({ recipients: ['client@example.com'], message_id: 'message-1' }),
      })
    );
  });

  it('T092: quote sent email includes summary details and PDF attachment', async () => {
    const sendableQuote = {
      quote_id: QUOTE_ID,
      quote_number: 'Q-0001',
      title: 'Estimate',
      total_amount: 5000,
      currency_code: 'USD',
      valid_until: '2026-03-20T00:00:00.000Z',
      status: 'draft',
      is_template: false,
      client_id: null,
      contact_id: null,
    };
    vi.spyOn(Quote, 'getById')
      .mockResolvedValueOnce(sendableQuote as any)
      .mockResolvedValueOnce({ ...sendableQuote, status: 'sent' } as any);

    const { sendQuote } = await import('../../src/actions/quoteActions');
    await sendQuote(QUOTE_ID, { email_addresses: ['client@example.com'] });

    expect(sendEmailMock).toHaveBeenCalledWith(expect.objectContaining({
      subject: 'Quote Q-0001 from Acme MSP',
      html: expect.stringContaining('Q-0001'),
      text: expect.stringContaining('Valid Until:'),
      attachments: [expect.objectContaining({ filename: 'Estimate.pdf', content: Buffer.from('pdf-content') })],
    }));
  });

  it('uses the quote number fallback for a blank-title email attachment', async () => {
    const blankTitleQuote = {
      quote_id: QUOTE_ID,
      quote_number: 'Q-0001',
      title: '   ',
      total_amount: 5000,
      currency_code: 'USD',
      valid_until: '2026-03-20T00:00:00.000Z',
      status: 'draft',
      is_template: false,
      client_id: null,
      contact_id: null,
    };
    vi.spyOn(Quote, 'getById')
      .mockResolvedValueOnce(blankTitleQuote as any)
      .mockResolvedValueOnce({ ...blankTitleQuote, status: 'sent' } as any);

    const { sendQuote } = await import('../../src/actions/quoteActions');
    await sendQuote(QUOTE_ID, { email_addresses: ['client@example.com'] });

    expect(sendEmailMock).toHaveBeenCalledWith(expect.objectContaining({
      attachments: [expect.objectContaining({ filename: 'Quote_Q-0001.pdf' })],
    }));
  });

  it('T092a: quote email prefers a tenant template override over the system template', async () => {
    emailTemplateRows.tenant_email_templates = {
      subject: 'Tenant quote {{quote.number}} from {{company.name}}',
      html_content: '<p>{{quote.amount}} until {{quote.validUntil}}</p>',
      text_content: 'Tenant quote {{quote.number}}',
    };
    emailTemplateRows.system_email_templates = {
      subject: 'System quote {{quote.number}}',
      html_content: '<p>system</p>',
      text_content: 'system',
    };
    const sendableQuote = {
      quote_id: QUOTE_ID,
      quote_number: 'Q-0001',
      title: 'Quote',
      total_amount: 5000,
      currency_code: 'USD',
      valid_until: '2026-03-20T00:00:00.000Z',
      status: 'draft',
      is_template: false,
      client_id: null,
      contact_id: null,
    };
    vi.spyOn(Quote, 'getById')
      .mockResolvedValueOnce(sendableQuote as any)
      .mockResolvedValueOnce({ ...sendableQuote, status: 'sent' } as any);

    const { sendQuote } = await import('../../src/actions/quoteActions');
    await sendQuote(QUOTE_ID, { email_addresses: ['client@example.com'] });

    expect(sendEmailMock).toHaveBeenCalledWith(expect.objectContaining({
      subject: 'Tenant quote Q-0001 from Acme MSP',
      html: expect.stringContaining('$50.00 until '),
      text: 'Tenant quote Q-0001',
    }));
  });

  it('T092b: quote email falls back to the system template and the tenant default company name', async () => {
    emailTemplateRows.system_email_templates = {
      subject: 'System quote {{quote.number}} from {{company.name}}',
      html_content: '<p>{{quote.amount}}</p>',
      text_content: 'System quote {{quote.number}}',
    };
    fetchTenantPartyMock.mockResolvedValue({
      name: 'Contoso IT Services',
      address: null,
      email: null,
      phone: null,
      logo_url: null,
    });
    const sendableQuote = {
      quote_id: QUOTE_ID,
      quote_number: 'Q-0001',
      title: 'Quote',
      total_amount: 5000,
      currency_code: 'USD',
      valid_until: '2026-03-20T00:00:00.000Z',
      status: 'draft',
      is_template: false,
      client_id: null,
      contact_id: null,
    };
    vi.spyOn(Quote, 'getById')
      .mockResolvedValueOnce(sendableQuote as any)
      .mockResolvedValueOnce({ ...sendableQuote, status: 'sent' } as any);

    const { sendQuote } = await import('../../src/actions/quoteActions');
    await sendQuote(QUOTE_ID, { email_addresses: ['client@example.com'] });

    expect(fetchTenantPartyMock).toHaveBeenCalledWith(mockKnex, TENANT_ID);
    expect(sendEmailMock).toHaveBeenCalledWith(expect.objectContaining({
      subject: 'System quote Q-0001 from Contoso IT Services',
    }));
  });

  it("T092c: quote email looks the template up in the recipient's resolved locale", async () => {
    resolveEmailLocaleMock.mockResolvedValue('fr');
    emailTemplateRows.system_email_templates = {
      subject: 'Devis {{quote.number}}',
      html_content: '<p>{{quote.amount}}</p>',
      text_content: 'Devis {{quote.number}}',
    };
    const sendableQuote = {
      quote_id: QUOTE_ID,
      quote_number: 'Q-0001',
      title: 'Quote',
      total_amount: 5000,
      currency_code: 'USD',
      valid_until: '2026-03-20T00:00:00.000Z',
      status: 'draft',
      is_template: false,
      client_id: CLIENT_ID,
      contact_id: null,
    };
    vi.spyOn(Quote, 'getById')
      .mockResolvedValueOnce(sendableQuote as any)
      .mockResolvedValueOnce({ ...sendableQuote, status: 'sent' } as any);

    const { sendQuote } = await import('../../src/actions/quoteActions');
    await sendQuote(QUOTE_ID, { email_addresses: ['client@example.com'] });

    expect(resolveEmailLocaleMock).toHaveBeenCalledWith(TENANT_ID, {
      email: 'client@example.com',
      userType: 'client',
      clientId: CLIENT_ID,
    });
    expect(emailTemplateLookups).toContainEqual({
      table: 'tenant_email_templates',
      filter: { name: 'quote-email', language_code: 'fr' },
    });
    expect(sendEmailMock).toHaveBeenCalledWith(expect.objectContaining({
      subject: 'Devis Q-0001',
    }));
  });

  it('T093: sendQuote passes quote entity metadata for email logging', async () => {
    const sendableQuote = {
      quote_id: QUOTE_ID,
      quote_number: 'Q-0001',
      title: 'Quote',
      total_amount: 5000,
      currency_code: 'USD',
      valid_until: '2026-03-20T00:00:00.000Z',
      status: 'draft',
      is_template: false,
      client_id: null,
      contact_id: null,
    };
    vi.spyOn(Quote, 'getById')
      .mockResolvedValueOnce(sendableQuote as any)
      .mockResolvedValueOnce({ ...sendableQuote, status: 'sent' } as any);

    const { sendQuote } = await import('../../src/actions/quoteActions');
    await sendQuote(QUOTE_ID, { email_addresses: ['client@example.com'] });

    expect(sendEmailMock).toHaveBeenCalledWith(expect.objectContaining({
      entityType: 'quote',
      entityId: QUOTE_ID,
    }));
  });

  // Filing (documents row + quote association) moved into the PDF service; see
  // quotePdfGenerationService.test.ts T084b. The action's job is to delegate.
  it('T129: sendQuote delegates PDF storage to the generation service', async () => {
    const sendableQuote = {
      quote_id: QUOTE_ID,
      quote_number: 'Q-0001',
      title: 'Quote',
      total_amount: 5000,
      currency_code: 'USD',
      valid_until: '2026-03-20T00:00:00.000Z',
      status: 'draft',
      is_template: false,
      client_id: null,
      contact_id: null,
    };
    vi.spyOn(Quote, 'getById')
      .mockResolvedValueOnce(sendableQuote as any)
      .mockResolvedValueOnce({ ...sendableQuote, status: 'sent' } as any);

    const { sendQuote } = await import('../../src/actions/quoteActions');
    await sendQuote(QUOTE_ID, { email_addresses: ['client@example.com'] });

    expect(generateAndStoreMock).toHaveBeenCalledWith(
      expect.objectContaining({
        quoteId: QUOTE_ID,
        quoteNumber: 'Q-0001',
        userId: USER_ID,
      })
    );
    expect(documentInsertMock).not.toHaveBeenCalled();
  });

  it('T130: sendQuote succeeds even if PDF storage fails', async () => {
    generateAndStoreMock.mockRejectedValueOnce(new Error('Storage unavailable'));

    const sendableQuote = {
      quote_id: QUOTE_ID,
      quote_number: 'Q-0001',
      title: 'Quote',
      total_amount: 5000,
      currency_code: 'USD',
      valid_until: '2026-03-20T00:00:00.000Z',
      status: 'draft',
      is_template: false,
      client_id: null,
      contact_id: null,
    };
    vi.spyOn(Quote, 'getById')
      .mockResolvedValueOnce(sendableQuote as any)
      .mockResolvedValueOnce({ ...sendableQuote, status: 'sent' } as any);

    const { sendQuote } = await import('../../src/actions/quoteActions');
    const result = await sendQuote(QUOTE_ID, { email_addresses: ['client@example.com'] });

    // Email was sent successfully
    expect(sendEmailMock).toHaveBeenCalled();
    // Status was updated to sent despite storage failure
    expect(Quote.update).toHaveBeenCalledWith(
      mockTrx,
      TENANT_ID,
      QUOTE_ID,
      expect.objectContaining({ status: 'sent' })
    );
    expect(result).toMatchObject({ status: 'sent' });
  });

  it('T131: getQuotePdfFileId returns the stored file_id for a quote with a PDF', async () => {
    const docQuery = makeQuery({ file_id: 'stored-file-42' });
    docQuery.join = vi.fn(() => docQuery);
    docQuery.whereNotNull = vi.fn(() => docQuery);
    docQuery.orderBy = vi.fn(() => docQuery);
    mockKnex.mockImplementation((table: string) => {
      if (table === 'document_associations as da') {
        return docQuery;
      }
      if (table === 'tenants') {
        return makeQuery({ client_name: 'Acme MSP' });
      }
      if (table === 'user_roles' || table === 'team_members' || table === 'users') {
        return makeListQuery([]);
      }
      throw new Error(`Unexpected mockKnex table access: ${table}`);
    });

    const { getQuotePdfFileId } = await import('../../src/actions/quoteActions');
    const result = await getQuotePdfFileId(QUOTE_ID);

    expect(result).toBe('stored-file-42');
    expect(docQuery.where).toHaveBeenCalledWith(
      expect.objectContaining({
        'da.entity_id': QUOTE_ID,
        'da.entity_type': 'quote',
        'da.tenant': TENANT_ID,
      })
    );
  });

  it('lets a user without service:update convert a quote, find its stored PDF and regenerate it', async () => {
    const { convertQuoteToInvoice, getQuotePdfFileId, regenerateQuotePdf } = await import('../../src/actions/quoteActions');
    hasPermissionMock.mockImplementation(async (_user, resource, action) => !(resource === 'service' && action === 'update'));
    const line = { quote_item_id: QUOTE_ITEM_ID, unit_price: 1200, cost: 700, cost_currency: 'USD' };
    const accepted = { quote_id: QUOTE_ID, client_id: CLIENT_ID, status: 'accepted' as const, quote_items: [line] };
    vi.mocked(Quote.getById).mockResolvedValue(accepted as any);
    convertQuoteInvoiceMock.mockResolvedValue({
      quote: { ...accepted, status: 'converted', converted_invoice_id: 'invoice-1' },
      invoice: { invoice_id: 'invoice-1' },
    });
    const docQuery = makeQuery({ file_id: 'stored-file-42' });
    docQuery.join = vi.fn(() => docQuery);
    docQuery.whereNotNull = vi.fn(() => docQuery);
    docQuery.orderBy = vi.fn(() => docQuery);
    const tables = mockKnex.getMockImplementation()!;
    mockKnex.mockImplementation((table: string) => (table === 'document_associations as da' ? docQuery : tables(table)));

    const converted: any = await convertQuoteToInvoice(QUOTE_ID);
    expect(converted).toMatchObject({ invoice: { invoice_id: 'invoice-1' } });
    expect(converted.quote.quote_items).toEqual([{ quote_item_id: QUOTE_ITEM_ID, unit_price: 1200 }]);
    expect(await getQuotePdfFileId(QUOTE_ID)).toBe('stored-file-42');
    expect(await regenerateQuotePdf(QUOTE_ID)).toBe('stored-file-1');
  });

  it('T132: getQuotePdfFileId returns null when no PDF is stored', async () => {
    const docQuery = makeQuery(undefined);
    docQuery.join = vi.fn(() => docQuery);
    docQuery.whereNotNull = vi.fn(() => docQuery);
    docQuery.orderBy = vi.fn(() => docQuery);
    mockKnex.mockImplementation((table: string) => {
      if (table === 'document_associations as da') {
        return docQuery;
      }
      if (table === 'tenants') {
        return makeQuery({ client_name: 'Acme MSP' });
      }
      if (table === 'user_roles' || table === 'team_members' || table === 'users') {
        return makeListQuery([]);
      }
      throw new Error(`Unexpected mockKnex table access: ${table}`);
    });

    const { getQuotePdfFileId } = await import('../../src/actions/quoteActions');
    const result = await getQuotePdfFileId(QUOTE_ID);

    expect(result).toBeNull();
  });

  it('T133: regenerateQuotePdf generates a new PDF through the generation service', async () => {
    vi.spyOn(Quote, 'getById').mockResolvedValueOnce({
      quote_id: QUOTE_ID,
      quote_number: 'Q-0001',
      created_by: USER_ID,
    } as any);

    const { regenerateQuotePdf } = await import('../../src/actions/quoteActions');
    const result = await regenerateQuotePdf(QUOTE_ID);

    expect(generateAndStoreMock).toHaveBeenCalledWith(
      expect.objectContaining({
        quoteId: QUOTE_ID,
        quoteNumber: 'Q-0001',
        userId: USER_ID,
      })
    );
    expect(result).toBe('stored-file-1');
  });

  it('T134: regenerateQuotePdf returns an action error when quote does not exist', async () => {
    vi.spyOn(Quote, 'getById').mockResolvedValueOnce(null);

    const { regenerateQuotePdf } = await import('../../src/actions/quoteActions');

    await expect(regenerateQuotePdf(QUOTE_ID)).resolves.toEqual({
      actionError: 'Quote not found. It may have been updated or deleted. Please refresh and try again.',
      messageKey: 'msp/quotes:errors.quote.notFoundRefresh',
    });
  });

  it('T135: regenerateQuotePdf requires billing:update permission', async () => {
    hasPermissionMock.mockImplementation(async (_user: unknown, resource: string, action: string) => (
      !(resource === 'billing' && action === 'update')
    ));

    const { regenerateQuotePdf } = await import('../../src/actions/quoteActions');
    const result = await regenerateQuotePdf(QUOTE_ID);

    expect(result).toEqual({
      permissionError: 'Permission denied: Cannot update quotes',
      messageKey: 'msp/quotes:errors.permissions.update',
    });
    expect(generateAndStoreMock).not.toHaveBeenCalled();
  });

  describe('quote email portal links (alga-2026-0002724)', () => {
    const portalQuote = {
      quote_id: QUOTE_ID,
      quote_number: 'Q-0001',
      title: 'Quote',
      total_amount: 5000,
      currency_code: 'USD',
      valid_until: '2099-03-20',
      status: 'sent',
      is_template: false,
      client_id: null,
      contact_id: null,
    };
    const deepLink = `https://helpdesk.digitalchk.com/client-portal/billing/quotes/${QUOTE_ID}`;
    const emailBody = () => JSON.stringify(sendEmailMock.mock.calls[0][0]);

    it.each([
      ['sendQuote', 'draft'],
      ['resendQuote', 'sent'],
      ['sendQuoteReminder', 'sent'],
    ])('%s links to the quote on the tenant portal origin', async (action, status) => {
      vi.spyOn(Quote, 'getById').mockResolvedValue({ ...portalQuote, status } as any);

      const actions = await import('../../src/actions/quoteActions');
      await (actions as any)[action](QUOTE_ID, { email_addresses: ['client@example.com'] });

      expect(buildTenantPortalUrlMock).toHaveBeenCalledWith(TENANT_ID, `/client-portal/billing/quotes/${QUOTE_ID}`);
      expect(sendEmailMock).toHaveBeenCalledTimes(1);
      expect(emailBody()).toContain(deepLink);
      expect(emailBody()).not.toContain('localhost');
    });

    it.each(['sendQuote', 'resendQuote', 'sendQuoteReminder'])(
      '%s sends without a link when no public origin exists',
      async (action) => {
        buildTenantPortalUrlMock.mockResolvedValue(null);
        vi.spyOn(Quote, 'getById').mockResolvedValue({ ...portalQuote, status: action === 'sendQuote' ? 'draft' : 'sent' } as any);

        const actions = await import('../../src/actions/quoteActions');
        await (actions as any)[action](QUOTE_ID, { email_addresses: ['client@example.com'] });

        expect(sendEmailMock).toHaveBeenCalledTimes(1);
        expect(emailBody()).not.toMatch(/client-portal|localhost|href=/);
      },
    );
  });
  describe('per-recipient quote review links (alga-2026-0002820)', () => {
    const reviewQuote = {
      quote_id: QUOTE_ID,
      quote_number: 'Q-0001',
      title: 'Quote',
      total_amount: 5000,
      currency_code: 'USD',
      valid_until: '2099-03-20',
      status: 'sent',
      is_template: false,
      client_id: 'client-1',
      contact_id: null,
    };
    const originalBaseUrl = process.env.NEXT_PUBLIC_BASE_URL;
    let linkCounter = 0;
    let usersWithPortalAccess: string[] = [];
    // email (lowercase) -> contact id, for the "contacts" lookup
    let contactsByEmail: Record<string, string> = {};
    const activityMetadata = () => (QuoteActivity.create as any).mock.calls.at(-1)[2].metadata;
    const bodyOf = (call: number) => JSON.stringify(sendEmailMock.mock.calls[call][0]);

    beforeEach(() => {
      process.env.NEXT_PUBLIC_BASE_URL = 'https://app.example.com';
      linkCounter = 0;
      usersWithPortalAccess = [];
      contactsByEmail = {};
      emailLinkReviewSettingsMock.mockResolvedValue({ enabled: true, linkLifetimeHours: null });
      mintLinkMock.mockImplementation(async (_trx: any, _tenant: string, input: any) => {
        linkCounter += 1;
        return { link: { link_id: `link-${linkCounter}`, recipient_email: input.recipient.email }, token: `token-${linkCounter}-secretvalue` };
      });
      revokeLinkMock.mockResolvedValue(1);
      const base = mockKnex.getMockImplementation()!;
      mockKnex.mockImplementation((table: string) => {
        if (table === 'contacts') {
          let looked: string | undefined;
          const chain: any = {};
          chain.select = vi.fn(() => chain);
          chain.where = vi.fn(() => chain);
          chain.whereRaw = vi.fn((_sql: string, params: string[]) => { looked = params[0]; return chain; });
          chain.first = vi.fn(async () => (looked && contactsByEmail[looked] ? { contact_name_id: contactsByEmail[looked] } : (looked ? undefined : { email: null })));
          return chain;
        }
        if (table === 'users') {
          // Authorization lookups use this table too; only the portal-access query
          // (filtered by contact_id) is answered here.
          const baseChain = base(table);
          const originalWhere = baseChain.where;
          baseChain.where = vi.fn((filter: any) => {
            if (filter && 'contact_id' in filter) {
              const chain: any = {};
              chain.select = vi.fn(() => chain);
              chain.first = vi.fn(async () => (usersWithPortalAccess.includes(filter.contact_id) ? { user_id: 'u1' } : undefined));
              return chain;
            }
            return originalWhere(filter);
          });
          return baseChain;
        }
        return base(table);
      });
      vi.spyOn(Quote, 'getById').mockResolvedValue(reviewQuote as any);
    });

    afterEach(() => {
      if (originalBaseUrl === undefined) delete process.env.NEXT_PUBLIC_BASE_URL;
      else process.env.NEXT_PUBLIC_BASE_URL = originalBaseUrl;
    });

    describe.each([
      ['sendQuote', 'draft'],
      ['resendQuote', 'sent'],
      ['sendQuoteReminder', 'sent'],
    ] as const)('%s delivery response', (action, status) => {
      const recipients = ['first@example.test', 'second@example.test'];

      it.each(
        ['success', 'failure', 'mixed'].flatMap(outcome =>
          [
            'quotes.client_id', 'values.contact_id', 'clients.billing_contact_id',
            'clients.billing_email', 'fields.values.contacts.email', 'fields.billing.billing_address',
            'client_locations.email', 'denied', 'unrestricted',
          ].map(access => ({ outcome, access }))),
      )('projects the entire $outcome response when read access is $access', async ({ outcome, access }) => {
        vi.mocked(Quote.getById)
          .mockResolvedValue({ ...reviewQuote, client_id: CLIENT_ID } as any)
          .mockResolvedValueOnce({ ...reviewQuote, client_id: CLIENT_ID, status } as any);
        quoteBundleRulesMock.mockResolvedValueOnce([]).mockResolvedValueOnce([]);
        if (access !== 'unrestricted') {
          quoteBundleRulesMock.mockResolvedValue([{
            id: 'result-read', resource: 'billing', action: 'read', templateKey: 'selected_clients',
            selectedClientIds: access === 'denied' ? ['another-client'] : [CLIENT_ID],
            redactedFields: access === 'denied' ? [] : [access],
          }]);
        }
        const sent = outcome === 'success' ? recipients : outcome === 'mixed' ? recipients.slice(0, 1) : [];
        const errorFor = (email: string) => `Mail provider refused ${email}`;
        const failed = recipients.filter(email => !sent.includes(email)).map(email => ({ email, error: errorFor(email) }));
        for (const email of recipients) {
          sendEmailMock.mockResolvedValueOnce(sent.includes(email)
            ? { success: true, messageId: 'message-1' }
            : { success: false, error: errorFor(email) });
        }

        const actions = await import('../../src/actions/quoteActions');
        const response = await actions[action](QUOTE_ID, { email_addresses: recipients });
        expect(sendEmailMock).toHaveBeenCalledTimes(recipients.length);
        expect(activityMetadata().recipients).toEqual(recipients);
        const serialized = JSON.stringify(response);
        if (access === 'unrestricted') {
          expect(response).toMatchObject({ email_delivery: { sent, failed } });
          for (const email of recipients) expect(serialized).toContain(email);
        } else {
          for (const email of recipients) expect(serialized).not.toContain(email);
          expect(response).not.toHaveProperty('email_delivery');
          if (access === 'denied') expect(response).toEqual({});
        }
      });
    });

    it('setting on: one email, one distinct link per recipient; duplicates differing in case collapse', async () => {
      contactsByEmail = { 'known@example.com': 'contact-1' };
      const { resendQuote } = await import('../../src/actions/quoteActions');
      await resendQuote(QUOTE_ID, { email_addresses: ['Known@Example.com', 'known@example.com ', 'other@example.com'] });

      expect(sendEmailMock).toHaveBeenCalledTimes(2);
      expect(mintLinkMock).toHaveBeenCalledTimes(2);
      const [first, second] = mintLinkMock.mock.calls.map((c) => c[2]);
      expect(first.recipient).toEqual({ contactId: 'contact-1', email: 'known@example.com' });
      expect(second.recipient).toEqual({ contactId: null, email: 'other@example.com' });

      expect(sendEmailMock.mock.calls[0][0].to).toEqual(['known@example.com']);
      expect(sendEmailMock.mock.calls[1][0].to).toEqual(['other@example.com']);
      expect(bodyOf(0)).toContain('https://helpdesk.digitalchk.com/quote/token-1-secretvalue');
      expect(bodyOf(0)).not.toContain('token-2-secretvalue');
      expect(bodyOf(1)).toContain('https://helpdesk.digitalchk.com/quote/token-2-secretvalue');
      expect(bodyOf(1)).not.toContain('token-1-secretvalue');
    });

    it('setting on: portal link is secondary and only for recipients with portal access', async () => {
      contactsByEmail = { 'portal@example.com': 'contact-p' };
      usersWithPortalAccess = ['contact-p'];
      const { resendQuote } = await import('../../src/actions/quoteActions');
      await resendQuote(QUOTE_ID, { email_addresses: ['portal@example.com', 'nologin@example.com'] });

      const portalUrl = `/client-portal/billing/quotes/${QUOTE_ID}`;
      expect(bodyOf(0)).toContain(portalUrl);
      expect(bodyOf(1)).not.toContain(portalUrl);
      expect(bodyOf(1)).toContain('/quote/token-2-secretvalue');
    });

    it.each([
      ['sendQuote', 'draft'],
      ['resendQuote', 'sent'],
      ['sendQuoteReminder', 'sent'],
    ])('%s supersedes only that recipient\'s links before minting, in one transaction', async (action, status) => {
      vi.spyOn(Quote, 'getById').mockResolvedValue({ ...reviewQuote, status } as any);
      const { [action]: run } = (await import('../../src/actions/quoteActions')) as any;
      await run(QUOTE_ID, { email_addresses: ['A@example.com', 'b@example.com'] });

      expect(revokeLinkMock.mock.calls.map((c) => [c[0], c[2], c[3]])).toEqual([
        [mockTrx, { quoteId: QUOTE_ID, recipientEmail: 'a@example.com' }, 'superseded'],
        [mockTrx, { quoteId: QUOTE_ID, recipientEmail: 'b@example.com' }, 'superseded'],
      ]);
      expect(mintLinkMock.mock.calls.every((c) => c[0] === mockTrx)).toBe(true);
      expect(revokeLinkMock.mock.invocationCallOrder[0]).toBeLessThan(mintLinkMock.mock.invocationCallOrder[0]);
    });

    it('setting on: honours the configured link lifetime', async () => {
      emailLinkReviewSettingsMock.mockResolvedValue({ enabled: true, linkLifetimeHours: 48 });
      const { resendQuote } = await import('../../src/actions/quoteActions');
      await resendQuote(QUOTE_ID, { email_addresses: ['a@example.com'] });
      expect(mintLinkMock.mock.calls[0][2].lifetimeHours).toBe(48);
    });

    it('partial failure: successful emails stay sent, the failed recipient link is revoked and recorded, status is not touched', async () => {
      sendEmailMock
        .mockResolvedValueOnce({ success: true, messageId: 'm-a' })
        .mockResolvedValueOnce({ success: false, error: 'mailbox full' });
      const { resendQuote } = await import('../../src/actions/quoteActions');
      const result: any = await resendQuote(QUOTE_ID, { email_addresses: ['a@example.com', 'b@example.com'] });

      expect(revokeLinkMock).toHaveBeenCalledWith(expect.anything(), TENANT_ID, { linkId: 'link-2' }, 'manual');
      expect(result.email_delivery).toEqual({
        sent: ['a@example.com'],
        failed: [{ email: 'b@example.com', error: 'mailbox full' }],
      });
      const metadata = activityMetadata();
      expect(metadata.failed_recipients).toEqual(['b@example.com']);
      expect(metadata.deliveries).toEqual([
        { email: 'a@example.com', success: true, message_id: 'm-a', link_id: 'link-1' },
        { email: 'b@example.com', success: false, message_id: null, link_id: null, error: 'mailbox full' },
      ]);
      expect(QuoteActivity.create).toHaveBeenCalledTimes(1);
      expect(Quote.update).not.toHaveBeenCalled();
    });

    it('sendQuote transitions the quote to sent once, regardless of recipient count', async () => {
      vi.spyOn(Quote, 'getById').mockResolvedValue({ ...reviewQuote, status: 'draft' } as any);
      const { sendQuote } = await import('../../src/actions/quoteActions');
      await sendQuote(QUOTE_ID, { email_addresses: ['a@example.com', 'b@example.com'] });
      expect(Quote.update).toHaveBeenCalledTimes(1);
      expect(QuoteActivity.create).toHaveBeenCalledTimes(1);
    });

    it('never writes the raw token to the activity log or message metadata', async () => {
      const { resendQuote } = await import('../../src/actions/quoteActions');
      await resendQuote(QUOTE_ID, { email_addresses: ['a@example.com', 'b@example.com'] });
      expect(JSON.stringify((QuoteActivity.create as any).mock.calls)).not.toContain('secretvalue');
      for (const [payload] of sendEmailMock.mock.calls) {
        const { html, text, attachments, ...meta } = payload;
        expect(JSON.stringify(meta)).not.toContain('secretvalue');
      }
    });

    describe('tenant template overrides (F1)', () => {
      const portalUrl = `/client-portal/billing/quotes/${QUOTE_ID}`;
      const setOverride = (html: string, text: string) => {
        emailTemplateRows.tenant_email_templates = { subject: 'Quote {{quote.number}}', html_content: html, text_content: text };
      };

      it('override without {{quoteReviewLink}}: nothing minted or revoked, portal link kept, skip recorded', async () => {
        // The variable only appears in a comment and in plain text, which must not count.
        setOverride('<p>{{!-- {{quoteReviewLink}} --}}quoteReviewLink <a href="{{portalLink}}">Open</a></p>', 'See {{portalLink}}');
        const { resendQuote } = await import('../../src/actions/quoteActions');
        await resendQuote(QUOTE_ID, { email_addresses: ['nologin@example.com'] });

        expect(mintLinkMock).not.toHaveBeenCalled();
        expect(revokeLinkMock).not.toHaveBeenCalled();
        const payload = sendEmailMock.mock.calls[0][0];
        expect(payload.html).toContain(`https://helpdesk.digitalchk.com${portalUrl}`);
        expect(payload.text).toContain(`https://helpdesk.digitalchk.com${portalUrl}`);
        expect(activityMetadata().deliveries).toEqual([
          expect.objectContaining({ email: 'nologin@example.com', success: true, link_id: null, review_link: 'not_rendered' }),
        ]);
        expect(JSON.stringify(activityMetadata())).not.toMatch(/\/quote\/|secretvalue/);
      });

      it('override with the variable: minted; portal link blanked for non-portal recipient, kept for portal recipient', async () => {
        setOverride('<p><a href="{{quoteReviewLink}}">Review</a> <a href="{{portalLink}}">Portal</a></p>', '{{quoteReviewLink}} | portal:{{portalLink}}');
        contactsByEmail = { 'portal@example.com': 'contact-p' };
        usersWithPortalAccess = ['contact-p'];
        const { resendQuote } = await import('../../src/actions/quoteActions');
        await resendQuote(QUOTE_ID, { email_addresses: ['portal@example.com', 'nologin@example.com'] });

        expect(mintLinkMock).toHaveBeenCalledTimes(2);
        const [portal, nologin] = [0, 1].map((i) => sendEmailMock.mock.calls[i][0]);
        expect(portal.html).toContain(portalUrl);
        expect(portal.text).toContain(`portal:https://helpdesk.digitalchk.com${portalUrl}`);
        expect(nologin.html).toContain('/quote/token-2-secretvalue');
        expect(nologin.html).not.toContain(portalUrl);
        expect(nologin.text).toContain('portal:');
        expect(nologin.text).not.toContain(portalUrl);
        expect(activityMetadata().deliveries[1].review_link).toBeUndefined();
      });

      it('variable only in html: token minted, html blanks the portal link, text keeps it', async () => {
        setOverride('<a href="{{quoteReviewLink}}">Review</a> {{portalLink}}', 'Quote {{quote.number}} {{portalLink}}');
        const { resendQuote } = await import('../../src/actions/quoteActions');
        await resendQuote(QUOTE_ID, { email_addresses: ['nologin@example.com'] });

        expect(mintLinkMock).toHaveBeenCalledTimes(1);
        const payload = sendEmailMock.mock.calls[0][0];
        expect(payload.html).toContain('/quote/token-1-secretvalue');
        expect(payload.html).not.toContain(portalUrl);
        expect(payload.text).toContain(portalUrl);
        expect(payload.text).not.toContain('secretvalue');
      });

      it('resend with an override lacking the variable does not revoke earlier links', async () => {
        setOverride('<p>{{portalLink}}</p>', '{{portalLink}}');
        const { sendQuoteReminder } = await import('../../src/actions/quoteActions');
        await sendQuoteReminder(QUOTE_ID, { email_addresses: ['a@example.com', 'b@example.com'] });
        expect(revokeLinkMock).not.toHaveBeenCalled();
        expect(mintLinkMock).not.toHaveBeenCalled();
        expect(sendEmailMock).toHaveBeenCalledTimes(2);
      });

      it('resolves the template before any token is touched', async () => {
        const { resendQuote } = await import('../../src/actions/quoteActions');
        await resendQuote(QUOTE_ID, { email_addresses: ['a@example.com'] });
        expect(emailTemplateLookups.length).toBeGreaterThan(0);
        expect(mintLinkMock).toHaveBeenCalledTimes(1);
      });
    });

    describe('review link host (buildTenantPortalUrl)', () => {
      it('uses the tenant custom domain, not NEXT_PUBLIC_BASE_URL', async () => {
        const { resendQuote } = await import('../../src/actions/quoteActions');
        await resendQuote(QUOTE_ID, { email_addresses: ['a@example.com'] });
        expect(buildTenantPortalUrlMock).toHaveBeenCalledWith(TENANT_ID, '/quote/token-1-secretvalue');
        expect(bodyOf(0)).toContain('https://helpdesk.digitalchk.com/quote/token-1-secretvalue');
        expect(bodyOf(0)).not.toContain('app.example.com');
      });

      it('builder returning null: nothing is minted or revoked, the email still goes out with the portal link', async () => {
        buildTenantPortalUrlMock.mockResolvedValue(null);
        const { resendQuote } = await import('../../src/actions/quoteActions');
        await resendQuote(QUOTE_ID, { email_addresses: ['a@example.com'] });
        expect(mintLinkMock).not.toHaveBeenCalled();
        expect(revokeLinkMock).not.toHaveBeenCalled();
        expect(sendEmailMock).toHaveBeenCalledTimes(1);
      });
    });

    it.each([
      ['sendQuote', 'draft'],
      ['resendQuote', 'sent'],
      ['sendQuoteReminder', 'sent'],
    ])('setting OFF (%s): no mint, no revoke, one combined send with no review link - identical to before', async (action, status) => {
      emailLinkReviewSettingsMock.mockResolvedValue({ enabled: false, linkLifetimeHours: null });
      vi.spyOn(Quote, 'getById').mockResolvedValue({ ...reviewQuote, status } as any);
      const { [action]: run } = (await import('../../src/actions/quoteActions')) as any;
      const result = await run(QUOTE_ID, { email_addresses: ['One@example.com', 'two@example.com'] });

      expect(mintLinkMock).not.toHaveBeenCalled();
      expect(revokeLinkMock).not.toHaveBeenCalled();
      expect(sendEmailMock).toHaveBeenCalledTimes(1);
      const payload = sendEmailMock.mock.calls[0][0];
      expect(payload.to).toEqual(['One@example.com', 'two@example.com']);
      expect(JSON.stringify(payload)).not.toMatch(/quoteReviewLink|\/quote\/|Review and approve/);
      expect(payload.html).toContain(`/client-portal/billing/quotes/${QUOTE_ID}`);
      expect(result.email_delivery).toBeUndefined();
      expect(Object.keys(activityMetadata()).sort()).toEqual(['email_sent', 'message_id', 'recipients']);
    });
  });
});
