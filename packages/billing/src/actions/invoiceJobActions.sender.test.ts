import { createHash } from 'node:crypto';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  sendEmail: vi.fn(async () => ({ success: true, queued: false })),
  hasPermission: vi.fn(async (_user: unknown, _resource: string, _action: string) => true),
  enqueueImmediateJob: vi.fn(async () => ({ jobId: 'job-1', scheduledJobId: 'scheduled-1' })),
  generateAndStore: vi.fn(async () => ({
    file_id: 'file-invoice-1', document_id: 'document-invoice-1', mime_type: 'application/pdf',
    generation_sha256: createHash('sha256').update('%PDF-test').digest('hex'),
  })),
  downloadFile: vi.fn(async () => ({
    buffer: Buffer.from('%PDF-test'), metadata: { mime_type: 'application/pdf' },
  })),
  publish: vi.fn(async () => undefined),
}));

vi.mock('@alga-psa/auth', () => ({
  withAuth: (action: (...args: any[]) => unknown) => (...args: any[]) => action(
    { user_id: 'billing-user' }, { tenant: 'tenant-test' }, ...args,
  ),
}));
vi.mock('@alga-psa/auth/rbac', () => ({ hasPermission: mocks.hasPermission }));
vi.mock('@alga-psa/core', () => ({
  enqueueImmediateJob: mocks.enqueueImmediateJob,
  formatCurrency: () => '$100.00',
  formatLocalizedCalendarDate: () => 'Jan 1, 2026',
  isValidEmail: () => true,
}));
vi.mock('@alga-psa/core/logger', () => ({ default: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
vi.mock('@alga-psa/db', () => ({
  createTenantKnex: vi.fn(async () => ({ knex: {} })),
  tenantDb: () => ({
    table: () => ({
      where: () => ({
        first: async () => ({
          subject: 'Invoice {{invoice.number}}',
          html_content: '<p>Invoice {{invoice.number}}</p>',
          text_content: 'Invoice {{invoice.number}}',
        }),
      }),
    }),
  }),
}));
vi.mock('@alga-psa/email', () => ({
  StaticTemplateProcessor: class {
    constructor(public subject: string, public html: string, public text: string) {}
  },
  TenantEmailService: {
    getInstance: vi.fn(() => ({ sendEmail: mocks.sendEmail })),
  },
}));
vi.mock('@alga-psa/storage/StorageService', () => ({
  StorageService: { downloadFile: mocks.downloadFile },
}));
vi.mock('@alga-psa/notifications/notifications/emailLocaleResolver', () => ({
  resolveEmailLocale: vi.fn(async () => 'en'),
  getTenantDefaultLocale: vi.fn(async () => 'en'),
}));
vi.mock('@alga-psa/shared/billingClients/clients', () => ({
  getClientById: vi.fn(async () => ({ client_id: 'client-1', client_name: 'Test Client' })),
}));
vi.mock('@alga-psa/shared/billingClients/invoiceCopyRecipients', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@alga-psa/shared/billingClients/invoiceCopyRecipients')>()),
  resolveInvoiceCopyRecipients: vi.fn(async () => ({ source: 'client', copies: [] })),
}));
vi.mock('../lib/adapters/tenantPartyAdapter', () => ({ fetchTenantParty: vi.fn(async () => ({ name: 'Test MSP' })) }));
vi.mock('../services/invoiceBillingRecipientService', () => ({
  resolveInvoiceBillingRecipient: vi.fn(async () => ({
    recipientEmail: 'billing@example.test', recipientName: 'Billing Contact', recipientSource: 'billing_email',
  })),
}));
vi.mock('../services/pdfDeliverySettlement', () => ({
  sendPreparedPdfAttachment: async (_reservation: unknown, send: (observe: () => Promise<void>) => Promise<{ success: boolean }>) => {
    const result = await send(async () => {});
    if (result.success) { try { await mocks.publish(); } catch { return { ...result, finalizationPending: true }; } }
    return result;
  },
}));

vi.mock('../services/pdfGenerationService', async (original) => ({
  ...await original<typeof import('../services/pdfGenerationService')>(),
  createPDFGenerationService: () => ({ generateAndStore: mocks.generateAndStore }),
  prepareInvoicePdfAttachment: async (tenant: string, invoiceId: string, stored: import('@alga-psa/billing/services').StoredPdfResult) => ({
    buffer: await (await original<typeof import('../services/pdfGenerationService')>()).readGeneratedPdfForDelivery(stored),
    identity: { tenant, invoiceId, documentId: stored.document_id, fileId: stored.file_id, sha256: stored.generation_sha256 },
    attemptId: 'fixture-invoice-attempt',
    release: async () => {},
  }),
  publishInvoicePdfAttachment: mocks.publish,
  publishGeneratedDocumentsToClient: mocks.publish,
}));
vi.mock('./invoiceQueries', () => ({
  getInvoiceForRendering: vi.fn(async () => ({
    invoice_id: 'invoice-1', invoice_number: 'INV-1', client_id: 'client-1', status: 'finalized',
    finalized_at: '2026-01-01T00:00:00Z', invoice_type: 'standard', total_amount: 10000,
    credit_applied: 0, currencyCode: 'USD', invoice_date: new Date(2026, 0, 1),
    due_date: new Date(2026, 0, 31), payment_method: null,
  })),
}));
vi.mock('../services/ensureInvoiceEmailLinks', () => ({
  ensureInvoiceEmailLinks: ({ html, text }: { html: string; text: string }) => ({ html, text }),
}));
vi.mock('./invoiceEmailLinkContext', () => ({
  getInvoiceEmailLinkContext: vi.fn(async () => ({ paymentUrl: null, portalUrl: null })),
}));

import { scheduleInvoiceEmailAction, sendInvoiceEmailAction } from './invoiceJobActions';

describe('sendInvoiceEmailAction sender plumbing', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.hasPermission.mockResolvedValue(true);
    mocks.enqueueImmediateJob.mockResolvedValue({ jobId: 'job-1', scheduledJobId: 'scheduled-1' });
  });

  it('reports a publication mismatch without treating an acknowledged email as unsent', async () => {
    mocks.publish.mockRejectedValueOnce(new Error('The emailed invoice PDF could not be matched for publication.'));

    const result = await sendInvoiceEmailAction(['invoice-1']);

    expect(result).toMatchObject({
      successCount: 1,
      failureCount: 0,
      results: [{ success: true, finalizationPending: true }],
    });
    expect(mocks.sendEmail).toHaveBeenCalledOnce();
  });

  it('sends the billing class and selected sender with only the PDF attachment', async () => {
    const senderId = 'sender-invoices';
    const result = await sendInvoiceEmailAction(['invoice-1'], undefined, senderId);

    expect(result).toMatchObject({ successCount: 1, failureCount: 0 });
    expect(mocks.sendEmail).toHaveBeenCalledTimes(1);
    expect(mocks.sendEmail).toHaveBeenCalledWith(expect.objectContaining({
      mailClass: 'billing',
      senderId,
      attachments: [expect.objectContaining({
        filename: 'Invoice_INV-1.pdf',
        content: Buffer.from('%PDF-test'),
        contentType: 'application/pdf',
      })],
    }), undefined, expect.any(Function));
    expect(mocks.hasPermission).toHaveBeenCalledWith(expect.anything(), 'invoice', 'send');
  });

  it('does not send an invoice if the delivery read returns different PDF bytes', async () => {
    mocks.downloadFile.mockResolvedValueOnce({
      buffer: Buffer.from('%PDF-changed'), metadata: { mime_type: 'application/pdf' },
    });

    await expect(sendInvoiceEmailAction(['invoice-1'])).resolves.toMatchObject({ successCount: 0, failureCount: 1 });
    expect(mocks.sendEmail).not.toHaveBeenCalled();
    expect(mocks.publish).not.toHaveBeenCalled();
  });

  it.each([
    ['schedule', () => scheduleInvoiceEmailAction(['invoice-1'])],
    ['immediate send', () => sendInvoiceEmailAction(['invoice-1'])],
  ])('denies %s with billing create/read but without invoice send before side effects', async (_label, invoke) => {
    mocks.hasPermission.mockImplementation(async (_user: unknown, resource: string, action: string) =>
      resource === 'billing' && (action === 'create' || action === 'read'));

    const result = await invoke();

    expect(result).toMatchObject({ permissionError: 'Permission denied: invoice send required' });
    expect(mocks.hasPermission).toHaveBeenCalledWith(expect.anything(), 'invoice', 'send');
    expect(mocks.enqueueImmediateJob).not.toHaveBeenCalled();
    expect(mocks.generateAndStore).not.toHaveBeenCalled();
    expect(mocks.sendEmail).not.toHaveBeenCalled();
    expect(mocks.publish).not.toHaveBeenCalled();
  });

  it('allows invoice:send to schedule the invoice email job', async () => {
    await expect(scheduleInvoiceEmailAction(['invoice-1'])).resolves.toMatchObject({ jobId: 'job-1' });
    expect(mocks.enqueueImmediateJob).toHaveBeenCalledWith('invoice_email', {
      invoiceIds: ['invoice-1'],
      tenantId: 'tenant-test',
      user_id: 'billing-user',
      steps: [
        {
          stepName: 'PDF Generation for Invoice #INV-1 (Test Client)',
          type: 'pdf_generation',
          metadata: { invoiceId: 'invoice-1', tenantId: 'tenant-test' },
        },
        {
          stepName: 'Email Sending for Invoice #INV-1 (Test Client)',
          type: 'email_sending',
          metadata: { invoiceId: 'invoice-1', tenantId: 'tenant-test' },
        },
      ],
      metadata: { user_id: 'billing-user', invoice_count: 1, tenantId: 'tenant-test' },
    });
  });
});
