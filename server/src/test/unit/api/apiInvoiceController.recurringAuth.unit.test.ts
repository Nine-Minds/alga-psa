import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

const mocks = vi.hoisted(() => ({
  runWithApiKeyUser: vi.fn((_user: unknown, fn: () => Promise<unknown>) => fn()),
  runWithTenant: vi.fn((_tenant: string, fn: () => Promise<unknown>) => fn()),
  getConnection: vi.fn(async () => ({})),
  hasApiContextPermission: vi.fn(),
  previewInvoiceForSelectionInput: vi.fn(),
  generateInvoiceForSelectionInput: vi.fn(),
  generateInvoiceNumber: vi.fn(),
  previewGroupedInvoicesForSelectionInputs: vi.fn(),
  generateInvoiceForSelectionInputs: vi.fn(),
}));

vi.mock('@alga-psa/auth', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    runWithApiKeyUser: mocks.runWithApiKeyUser,
  };
});

vi.mock('../../../lib/db', () => ({
  runWithTenant: mocks.runWithTenant,
  createTenantKnex: vi.fn(),
}));

vi.mock('../../../lib/db/db', () => ({
  getConnection: mocks.getConnection,
}));

vi.mock('../../../lib/api/middleware/apiContextPermission', () => ({
  hasApiContextPermission: mocks.hasApiContextPermission,
}));

vi.mock('@alga-psa/billing/actions/invoiceGeneration', () => ({
  previewInvoiceForSelectionInput: mocks.previewInvoiceForSelectionInput,
  generateInvoiceForSelectionInput: mocks.generateInvoiceForSelectionInput,
  generateInvoiceNumber: mocks.generateInvoiceNumber,
  previewGroupedInvoicesForSelectionInputs: mocks.previewGroupedInvoicesForSelectionInputs,
  generateInvoiceForSelectionInputs: mocks.generateInvoiceForSelectionInputs,
}));

import { ApiInvoiceController } from '../../../lib/api/controllers/ApiInvoiceController';
import { InvoiceService } from '../../../lib/api/services/InvoiceService';
import { ForbiddenError } from '../../../lib/api/middleware/apiMiddleware';

const selectorInput = {
  clientId: '11111111-1111-4111-8111-111111111111',
  windowStart: '2026-03-01',
  windowEnd: '2026-04-01',
  executionWindow: {
    kind: 'contract_cadence_window' as const,
    identityKey: 'contract:11111111-1111-4111-8111-111111111111:2026-03-01:2026-04-01',
    cadenceOwner: 'contract' as const,
    clientId: '11111111-1111-4111-8111-111111111111',
    contractId: '22222222-2222-4222-8222-222222222222',
    contractLineId: '33333333-3333-4333-8333-333333333333',
    windowStart: '2026-03-01',
    windowEnd: '2026-04-01',
  },
};

function makeAuthenticatedController(contextOverrides: Record<string, unknown> = {}) {
  const controller = new ApiInvoiceController();
  const apiContext = {
    tenant: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    userId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
    user: {
      user_id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
      user_type: 'service',
      email: 'n8n-bot@example.com',
    },
    viaPrincipalUserId: null,
    ...contextOverrides,
  };
  vi.spyOn(controller as any, 'authenticate').mockImplementation(async (req: any) => {
    req.context = apiContext;
    return req;
  });
  return { controller, apiContext };
}

describe('ApiInvoiceController recurring auth context & permission enforcement', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    // The service checks the permission itself, on its own connection.
    vi.spyOn(InvoiceService.prototype as any, 'getKnex').mockResolvedValue({ knex: {} });
  });

  it('wraps generateRecurringInvoice in runWithApiKeyContext (establishing API-key user + tenant) and allows invoice:generate', async () => {
    const { controller, apiContext } = makeAuthenticatedController();
    const runWithApiKeyContextSpy = vi.spyOn(controller as any, 'runWithApiKeyContext');
    mocks.hasApiContextPermission.mockImplementation(
      async (_ctx: unknown, resource: string, action: string) => resource === 'invoice' && action === 'generate',
    );
    mocks.generateInvoiceForSelectionInput.mockResolvedValue({
      invoice_id: '33333333-3333-4333-8333-333333333333',
      invoice_number: 'INV-1001',
    });

    const req = new NextRequest('http://localhost/api/v1/invoices/generate', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ selector_input: selectorInput }),
    });
    const res = await controller.generateRecurringInvoice()(req);

    expect(res.status).toBe(201);
    expect(runWithApiKeyContextSpy).toHaveBeenCalledTimes(1);
    expect(mocks.runWithApiKeyUser).toHaveBeenCalledWith(apiContext.user, expect.any(Function));
    expect(mocks.runWithTenant).toHaveBeenCalledWith(apiContext.tenant, expect.any(Function));
    expect(mocks.hasApiContextPermission).toHaveBeenCalledWith(apiContext, 'invoice', 'create', expect.anything());
    expect(mocks.hasApiContextPermission).toHaveBeenCalledWith(apiContext, 'invoice', 'generate', expect.anything());
  });

  it('wraps previewRecurringInvoice in runWithApiKeyContext and enforces invoice:create or invoice:generate', async () => {
    const { controller, apiContext } = makeAuthenticatedController();
    const runWithApiKeyContextSpy = vi.spyOn(controller as any, 'runWithApiKeyContext');
    mocks.hasApiContextPermission.mockImplementation(
      async (_ctx: unknown, resource: string, action: string) => resource === 'invoice' && action === 'create',
    );
    mocks.previewInvoiceForSelectionInput.mockResolvedValue({
      success: true,
      data: { invoiceNumber: 'PREVIEW-1001' },
    });

    const req = new NextRequest('http://localhost/api/v1/invoices/preview', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ selector_input: selectorInput }),
    });
    const res = await controller.previewRecurringInvoice()(req);
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body.data?.success).toBe(true);
    expect(runWithApiKeyContextSpy).toHaveBeenCalledTimes(1);
    expect(mocks.runWithApiKeyUser).toHaveBeenCalledWith(apiContext.user, expect.any(Function));
    expect(mocks.runWithTenant).toHaveBeenCalledWith(apiContext.tenant, expect.any(Function));
    expect(mocks.hasApiContextPermission).toHaveBeenCalledWith(apiContext, 'invoice', 'create', expect.anything());
  });

  it('returns 403 FORBIDDEN on previewRecurringInvoice and generateRecurringInvoice when caller only holds invoice:read', async () => {
    const { controller } = makeAuthenticatedController();
    mocks.hasApiContextPermission.mockImplementation(
      async (_ctx: unknown, resource: string, action: string) => resource === 'invoice' && action === 'read',
    );

    const previewReq = new NextRequest('http://localhost/api/v1/invoices/preview', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ selector_input: selectorInput }),
    });
    const previewRes = await controller.previewRecurringInvoice()(previewReq);
    expect(previewRes.status).toBe(403);
    expect(mocks.previewInvoiceForSelectionInput).not.toHaveBeenCalled();

    const generateReq = new NextRequest('http://localhost/api/v1/invoices/generate', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ selector_input: selectorInput }),
    });
    const generateRes = await controller.generateRecurringInvoice()(generateReq);
    expect(generateRes.status).toBe(403);
    expect(mocks.generateInvoiceForSelectionInput).not.toHaveBeenCalled();
  });

  it('maps permission denial returned by previewInvoiceForSelectionInput into ForbiddenError (403)', async () => {
    const service = new InvoiceService();
    mocks.previewInvoiceForSelectionInput.mockResolvedValue({
      success: false,
      error: 'Permission denied: Cannot preview invoices',
    });

    await expect(
      service.generatePreview(
        { selector_input: selectorInput },
        { tenant: 'tenant-1', userId: 'user-1' } as any,
      ),
    ).rejects.toThrow(ForbiddenError);
  });

  it('previews and generates selector_inputs as one selection, and leaves the single form on its own path', async () => {
    const { controller } = makeAuthenticatedController();
    mocks.hasApiContextPermission.mockResolvedValue(true);
    mocks.previewGroupedInvoicesForSelectionInputs.mockResolvedValue({
      success: true, previews: [{ previewGroupKey: 'selection', selectorInputs: [], data: { invoiceNumber: 'PREVIEW-1' } }],
    });
    mocks.generateInvoiceForSelectionInputs.mockResolvedValue({ invoice_id: '33333333-3333-4333-8333-333333333333' });
    const post = (path: string) => new NextRequest(`http://localhost/api/v1/invoices/${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ selector_inputs: [selectorInput, selectorInput] }),
    });

    const preview = await controller.previewRecurringInvoice()(post('preview'));
    expect(preview.status).toBe(200);
    expect((await preview.json()).data).toEqual({ success: true, data: { invoiceNumber: 'PREVIEW-1' } });
    expect(mocks.previewGroupedInvoicesForSelectionInputs.mock.calls[0][0][0].selectorInputs).toHaveLength(2);

    expect((await controller.generateRecurringInvoice()(post('generate'))).status).toBe(201);
    expect(mocks.generateInvoiceForSelectionInputs.mock.calls[0][0]).toHaveLength(2);
    expect(mocks.previewInvoiceForSelectionInput).not.toHaveBeenCalled();
    expect(mocks.generateInvoiceForSelectionInput).not.toHaveBeenCalled();
  });

  it('answers 400 with the reason when a selection combines billing profiles', async () => {
    const { controller } = makeAuthenticatedController();
    mocks.hasApiContextPermission.mockResolvedValue(true);
    const reason = 'A recurring invoice selection cannot combine lines billed to different billing profiles.';
    mocks.generateInvoiceForSelectionInputs.mockRejectedValue(new Error(reason));

    const response = await controller.generateRecurringInvoice()(new NextRequest('http://localhost/api/v1/invoices/generate', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ selector_inputs: [selectorInput] }),
    }));

    expect(response.status).toBe(400);
    expect((await response.json()).error.message).toBe(reason);
  });

  it('lists billable periods inside runWithApiKeyContext, and only with billing:read', async () => {
    const { controller } = makeAuthenticatedController();
    const runWithApiKeyContextSpy = vi.spyOn(controller as any, 'runWithApiKeyContext');
    const listSpy = vi.spyOn(InvoiceService.prototype, 'listBillablePeriods')
      .mockResolvedValue({ data: [], total: 0, blockedPeriods: [] });
    const get = () => new NextRequest(`http://localhost/api/v1/invoices/billable-periods?client_id=${selectorInput.clientId}`);

    mocks.hasApiContextPermission.mockImplementation(async (_ctx: unknown, resource: string) => resource === 'invoice');
    expect((await controller.listBillablePeriods()(get())).status).toBe(403);
    expect(listSpy).not.toHaveBeenCalled();

    mocks.hasApiContextPermission.mockImplementation(
      async (_ctx: unknown, resource: string, action: string) => resource === 'billing' && action === 'read',
    );
    const response = await controller.listBillablePeriods()(get());
    expect(response.status).toBe(200);
    expect((await response.json()).meta).toMatchObject({ blocked_periods: [] });
    expect(runWithApiKeyContextSpy).toHaveBeenCalledTimes(2);
  });
});
