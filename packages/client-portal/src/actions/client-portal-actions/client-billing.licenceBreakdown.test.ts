import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

let currentUser: Record<string, unknown> = {
  user_id: 'portal-user-1',
  user_type: 'client',
  contact_id: 'contact-1',
  tenant: 'tenant-1',
  roles: [],
};

const mocks = vi.hoisted(() => ({
  getConnection: vi.fn(),
  getClientIdFromPortalUser: vi.fn(async (): Promise<string | null> => 'client-1'),
  hasClientBillingReadPermission: vi.fn(async () => true),
  isEnterpriseMarketplaceBuild: vi.fn(() => true),
  isMarketplaceCoreFlagEnabled: vi.fn(async () => true),
  readClientSafeSnapshot: vi.fn(),
}));

let invoiceRow: Record<string, unknown> | undefined;

vi.mock('@alga-psa/auth', () => ({
  withAuth:
    (action: any) =>
    async (...args: any[]) =>
      action(currentUser, { tenant: currentUser.tenant }, ...args),
}));

vi.mock('@alga-psa/db', () => ({
  getConnection: (...args: any[]) => mocks.getConnection(...args),
  withTransaction: (conn: any, handler: (trx: any) => Promise<unknown>) => handler(conn),
  createTenantKnex: vi.fn(async () => ({ knex: await mocks.getConnection() })),
  tenantDb: (conn: any) => ({
    table: (table: string) => conn(table),
    unscoped: (table: string) => conn(table),
    tenantJoin: (query: any) => query,
  }),
}));

vi.mock('./clientBillingPermissions', () => ({
  getClientIdFromPortalUser: mocks.getClientIdFromPortalUser,
  hasClientBillingReadPermission: mocks.hasClientBillingReadPermission,
}));

vi.mock('@alga-psa/billing/services/enterpriseMarketplaceBridge', () => ({
  isEnterpriseMarketplaceBuild: () => mocks.isEnterpriseMarketplaceBuild(),
  isMarketplaceCoreFlagEnabled: (...args: any[]) => mocks.isMarketplaceCoreFlagEnabled(...args),
  readClientSafeInvoiceMarketplaceEvidenceSnapshotBridge: (...args: any[]) =>
    mocks.readClientSafeSnapshot(...args),
}));

vi.mock('@alga-psa/billing/models/invoice', () => ({ default: {} }));
vi.mock('@alga-psa/billing/models/quote', () => ({ default: {} }));
vi.mock('@alga-psa/billing/models/quoteActivity', () => ({ default: {} }));
vi.mock('@alga-psa/billing/services', () => ({
  recalculateQuoteFinancials: vi.fn(),
  createPDFGenerationService: vi.fn(),
  getStoredInvoicePdf: vi.fn(),
}));
vi.mock('@alga-psa/billing/actions/invoiceQueries', () => ({
  fetchInvoicesByClient: vi.fn(),
  getInvoiceLineItems: vi.fn(),
  getInvoiceForRendering: vi.fn(),
  getResolvedInvoiceTemplateId: vi.fn(),
}));
vi.mock('@alga-psa/billing/actions/invoiceTemplates', () => ({ getInvoiceTemplates: vi.fn() }));
vi.mock('@alga-psa/billing/actions/invoiceModification', () => ({
  finalizeInvoice: vi.fn(),
  unfinalizeInvoice: vi.fn(),
}));
vi.mock('@alga-psa/jobs', () => ({ JobService: class {}, JobStatus: {} }));

function makeChain(result: unknown) {
  const chain: any = {};
  let selectedResult = result;
  for (const method of ['where', 'whereNot', 'whereNotNull', 'orderBy', 'select']) {
    chain[method] = vi.fn((criteria?: Record<string, unknown>, value?: unknown) => {
      if (method === 'where' && criteria?.client_id && (result as any)?.client_id !== criteria.client_id) {
        selectedResult = undefined;
      }
      if (method === 'whereNot' && criteria === ('status' as any) && (result as any)?.status === value) {
        selectedResult = undefined;
      }
      return chain;
    });
  }
  chain.first = vi.fn(async () => selectedResult);
  return chain;
}

const FORBIDDEN_BUY_SIDE_KEY_PATTERN =
  /(cost|wholesale|margin|supplier|policy|version|residual|observation|share|bindingId|snapshotId|segmentId|contractLineId|clientContractId)/i;

function collectAllObjectKeys(value: unknown, keys: string[] = []): string[] {
  if (Array.isArray(value)) {
    value.forEach((entry) => collectAllObjectKeys(entry, keys));
  } else if (value && typeof value === 'object') {
    for (const [key, nested] of Object.entries(value as Record<string, unknown>)) {
      keys.push(key);
      collectAllObjectKeys(nested, keys);
    }
  }
  return keys;
}

const CLIENT_SAFE_SNAPSHOT = {
  invoiceId: 'inv-1',
  invoiceNumber: 'INV-100',
  currencyCode: 'EUR',
  billingPeriodStart: '2026-01-27',
  billingPeriodEnd: '2026-02-26',
  finalizedAt: '2026-02-27T00:00:00.000Z',
  segments: [
    {
      productName: 'Microsoft 365 E3',
      productSku: 'M365-E3',
      unitOfMeasure: 'seat',
      lineDescription: 'Monthly subscription',
      segmentStart: '2026-01-27',
      segmentEnd: '2026-02-26',
      quantity: '20.000000',
      isProrated: false,
      coveredDays: 30,
      periodDays: 30,
      segmentKind: 'recurring' as const,
      sellUnitRateMinorUnits: 3600,
      sellNetAmountMinorUnits: 72000,
      currencyCode: 'EUR',
    },
  ],
};

describe('getClientInvoiceLicenceBreakdown server action (S18 F036)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    currentUser = {
      user_id: 'portal-user-1',
      user_type: 'client',
      contact_id: 'contact-1',
      tenant: 'tenant-1',
      roles: [],
    };
    invoiceRow = { invoice_id: 'inv-1', client_id: 'client-1', status: 'sent' };
    mocks.isEnterpriseMarketplaceBuild.mockReturnValue(true);
    mocks.isMarketplaceCoreFlagEnabled.mockResolvedValue(true);
    mocks.getClientIdFromPortalUser.mockResolvedValue('client-1');
    mocks.hasClientBillingReadPermission.mockResolvedValue(true);
    mocks.readClientSafeSnapshot.mockResolvedValue(CLIENT_SAFE_SNAPSHOT);
    mocks.getConnection.mockResolvedValue((table: string) => {
      if (table === 'invoices') return makeChain(invoiceRow);
      throw new Error(`Unexpected table: ${table}`);
    });
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('returns null with zero DB or snapshot calls when marketplace-core flag is OFF', async () => {
    mocks.isMarketplaceCoreFlagEnabled.mockResolvedValue(false);
    const { getClientInvoiceLicenceBreakdown } = await import('./client-billing');

    const result = await getClientInvoiceLicenceBreakdown('inv-1');
    expect(result).toBeNull();
    expect(mocks.getConnection).not.toHaveBeenCalled();
    expect(mocks.readClientSafeSnapshot).not.toHaveBeenCalled();
  });

  it('returns null with zero DB or snapshot calls on Community Edition even when flag is ON', async () => {
    mocks.isEnterpriseMarketplaceBuild.mockReturnValue(false);
    mocks.isMarketplaceCoreFlagEnabled.mockResolvedValue(true);
    const { getClientInvoiceLicenceBreakdown } = await import('./client-billing');

    const result = await getClientInvoiceLicenceBreakdown('inv-1');
    expect(result).toBeNull();
    expect(mocks.getConnection).not.toHaveBeenCalled();
    expect(mocks.readClientSafeSnapshot).not.toHaveBeenCalled();
  });

  it('returns strict client-safe snapshot with allowDraftPreviewForInternal=false and zero buy-side keys when flag is ON', async () => {
    const { getClientInvoiceLicenceBreakdown } = await import('./client-billing');

    const result = await getClientInvoiceLicenceBreakdown('inv-1');
    expect(result).toEqual(CLIENT_SAFE_SNAPSHOT);
    expect(mocks.readClientSafeSnapshot).toHaveBeenCalledWith(
      expect.any(Function),
      'tenant-1',
      {
        invoiceId: 'inv-1',
        user: {
          user_id: 'portal-user-1',
          tenant: 'tenant-1',
          user_type: 'client',
          contact_id: 'contact-1',
        },
        allowDraftPreviewForInternal: false,
      }
    );

    const allKeys = collectAllObjectKeys(result);
    for (const key of allKeys) {
      expect(key).not.toMatch(FORBIDDEN_BUY_SIDE_KEY_PATTERN);
    }
  });

  it('returns null for unbound/legacy invoices with no snapshot or empty segments', async () => {
    mocks.readClientSafeSnapshot.mockResolvedValueOnce(null);
    const { getClientInvoiceLicenceBreakdown } = await import('./client-billing');
    expect(await getClientInvoiceLicenceBreakdown('inv-1')).toBeNull();

    mocks.readClientSafeSnapshot.mockResolvedValueOnce({ ...CLIENT_SAFE_SNAPSHOT, segments: [] });
    expect(await getClientInvoiceLicenceBreakdown('inv-1')).toBeNull();
  });

  it('denies cross-client, draft, unauthorized, and internal-user requests without leaking data', async () => {
    const { getClientInvoiceLicenceBreakdown } = await import('./client-billing');

    // Cross-client invoice
    invoiceRow = { invoice_id: 'inv-other', client_id: 'client-2', status: 'sent' };
    expect(await getClientInvoiceLicenceBreakdown('inv-other')).toMatchObject({
      actionError: 'Invoice not found or access denied',
    });
    expect(mocks.readClientSafeSnapshot).not.toHaveBeenCalled();

    // Draft invoice
    invoiceRow = { invoice_id: 'inv-draft', client_id: 'client-1', status: 'draft' };
    expect(await getClientInvoiceLicenceBreakdown('inv-draft')).toMatchObject({
      actionError: 'Invoice not found or access denied',
    });
    expect(mocks.readClientSafeSnapshot).not.toHaveBeenCalled();

    // Missing billing read permission
    invoiceRow = { invoice_id: 'inv-1', client_id: 'client-1', status: 'sent' };
    mocks.hasClientBillingReadPermission.mockResolvedValueOnce(false);
    expect(await getClientInvoiceLicenceBreakdown('inv-1')).toMatchObject({
      permissionError: 'Unauthorized to access invoice data',
    });
    expect(mocks.readClientSafeSnapshot).not.toHaveBeenCalled();

    // Internal MSP user rejected at portal action
    currentUser = { ...currentUser, user_type: 'internal' };
    expect(await getClientInvoiceLicenceBreakdown('inv-1')).toMatchObject({
      permissionError: 'Unauthorized',
    });
    expect(mocks.readClientSafeSnapshot).not.toHaveBeenCalled();
  });

  it('maps S12 forbidden, unauthorized, and not_finalized errors cleanly to standard action error shapes', async () => {
    const { getClientInvoiceLicenceBreakdown } = await import('./client-billing');

    mocks.readClientSafeSnapshot.mockRejectedValueOnce(
      Object.assign(new Error('billing profile denied'), { code: 'forbidden' })
    );
    expect(await getClientInvoiceLicenceBreakdown('inv-1')).toEqual({
      permissionError: 'Unauthorized to access invoice data',
      messageKey: 'client-portal:errors.access.invoiceData',
    });

    mocks.readClientSafeSnapshot.mockRejectedValueOnce(
      Object.assign(new Error('not signed in'), { code: 'unauthorized' })
    );
    expect(await getClientInvoiceLicenceBreakdown('inv-1')).toEqual({
      permissionError: 'Unauthorized',
      messageKey: 'client-portal:errors.access.unauthorized',
    });

    mocks.readClientSafeSnapshot.mockRejectedValueOnce(
      Object.assign(new Error('snapshot draft'), { code: 'not_finalized' })
    );
    expect(await getClientInvoiceLicenceBreakdown('inv-1')).toEqual({
      actionError: 'Invoice not found or access denied',
      messageKey: 'client-portal:errors.billing.invoiceNotFound',
    });
  });
});
