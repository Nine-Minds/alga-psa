import { parseCSV } from '@alga-psa/core/csvParser';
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
});


it('neutralizes invoice text and retains signed amounts in the REST CSV export', async () => {
  const labels = ['=', '+', '-', '@', '\t', '\r'].map(prefix => `${prefix}Invoice, "North"`);
  const { controller } = makeAuthenticatedController();
  mocks.hasApiContextPermission.mockResolvedValue(true);
  vi.spyOn(InvoiceService.prototype, 'list').mockResolvedValueOnce({
    data: labels.map(invoice_number => ({ invoice_number, total_amount: -250 })),
    total: labels.length,
  } as Awaited<ReturnType<InvoiceService['list']>>);
  const response = await controller.export()(new NextRequest('http://localhost/api/v1/invoices/export?format=csv'));
  expect(response.status).toBe(200);
  expect(parseCSV(await response.text(), { header: true })).toEqual(
    labels.map(label => ({ invoice_number: `'${label}`, total_amount: '-250' })),
  );
});
