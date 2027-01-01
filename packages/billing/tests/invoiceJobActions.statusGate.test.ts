import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  sendEmail: vi.fn(async () => ({ success: true, queued: false })),
  generateAndStore: vi.fn(async () => ({ file_id: 'file-invoice-1' })),
  invoiceStatus: 'finalized',
  totalAmount: 10000,
  creditApplied: 0,
  resolveInitialInvoiceEmailBalance: vi.fn<() => Promise<{
    held: false; balanceDueMinor?: number; paidReceiptAmountMinor?: number;
  }>>(
    async () => ({ held: false }),
  ),
  locale: 'en',
  lookups: [] as Array<{ table: string; name: string; language_code: string }>,
  missing: new Set<string>(),
}));

vi.mock('@alga-psa/auth', () => ({
  withAuth: (action: (...args: any[]) => unknown) => (...args: any[]) => action(
    { user_id: 'billing-user' }, { tenant: 'tenant-test' }, ...args,
  ),
}));
vi.mock('@alga-psa/auth/rbac', () => ({ hasPermission: vi.fn(async () => true) }));
vi.mock('@alga-psa/core/logger', () => ({ default: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
vi.mock('@alga-psa/db', () => ({
  createTenantKnex: vi.fn(async () => ({ knex: {} })),
  tenantDb: () => ({
    table: (table: string) => ({
      where: (cond: { name: string; language_code: string }) => ({
        first: async () => {
          mocks.lookups.push({ table, ...cond });
          if (mocks.missing.has(cond.name)) return undefined;
          return {
            subject: `[${cond.name}/${cond.language_code}] {{invoice.number}}`,
            html_content: `<p>${cond.name} ${cond.language_code}</p>`,
            text_content: `${cond.name} ${cond.language_code}`,
          };
        },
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
  StorageService: { downloadFile: vi.fn(async () => ({ buffer: Buffer.from('%PDF-test') })) },
}));
vi.mock('@alga-psa/notifications/notifications/emailLocaleResolver', () => ({
  resolveEmailLocale: vi.fn(async () => mocks.locale),
  getTenantDefaultLocale: vi.fn(async () => 'en'),
}));
vi.mock('@alga-psa/shared/billingClients/clients', () => ({
  getClientById: vi.fn(async () => ({ client_id: 'client-1', client_name: 'Test Client' })),
}));
vi.mock('@alga-psa/shared/billingClients/invoiceCopyRecipients', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@alga-psa/shared/billingClients/invoiceCopyRecipients')>()),
  resolveInvoiceCopyRecipients: vi.fn(async () => ({ source: 'client', copies: [] })),
}));
vi.mock('../src/lib/adapters/tenantPartyAdapter', () => ({ fetchTenantParty: vi.fn(async () => ({ name: 'Test MSP' })) }));
vi.mock('../src/services/invoiceBillingRecipientService', () => ({
  resolveInvoiceBillingRecipient: vi.fn(async () => ({
    recipientEmail: 'billing@example.test', recipientName: 'Billing Contact', recipientSource: 'billing_email',
  })),
}));
vi.mock('../src/services/pdfGenerationService', () => ({
  createPDFGenerationService: () => ({ generateAndStore: mocks.generateAndStore }),
  publishGeneratedDocumentsToClient: vi.fn(async () => undefined),
}));
vi.mock('../src/actions/invoiceQueries', () => ({
  getInvoiceForRendering: vi.fn(async () => ({
    invoice_id: 'invoice-1', invoice_number: 'INV-1', client_id: 'client-1', status: mocks.invoiceStatus,
    finalized_at: '2026-01-01T00:00:00Z', invoice_type: 'standard', total_amount: mocks.totalAmount,
    credit_applied: mocks.creditApplied, currencyCode: 'USD', invoice_date: new Date(2026, 0, 1),
    due_date: new Date(2026, 0, 31), payment_method: null,
  })),
}));
vi.mock('../src/services/algapay/hostedLinkResolver', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/services/algapay/hostedLinkResolver')>()),
  hasAlgaPayRepaymentHold: vi.fn(async () => false),
}));
vi.mock('../src/services/ensureInvoiceEmailLinks', () => ({
  ensureInvoiceEmailLinks: ({ html, text }: { html: string; text: string }) => ({ html, text }),
}));
vi.mock('../src/services/algapay/invoiceDeliveryService', async (importOriginal) => ({
  ...await importOriginal<typeof import('../src/services/algapay/invoiceDeliveryService')>(),
  resolveInitialInvoiceEmailBalance: mocks.resolveInitialInvoiceEmailBalance,
}));
vi.mock('../src/actions/invoiceEmailLinkContext', () => ({
  getInvoiceEmailLinkContext: vi.fn(async () => ({ paymentUrl: null, portalUrl: null })),
}));

import { sendInvoiceEmailAction } from '../src/actions/invoiceJobActions';

describe('sendInvoiceEmailAction status gate', () => {
  beforeEach(() => {
    mocks.sendEmail.mockClear();
    mocks.generateAndStore.mockClear();
    mocks.invoiceStatus = 'finalized';
    mocks.totalAmount = 10000;
    mocks.creditApplied = 0;
    mocks.resolveInitialInvoiceEmailBalance.mockReset().mockResolvedValue({ held: false });
    mocks.locale = 'en';
    mocks.lookups = [];
    mocks.missing = new Set();
  });

  it('refuses a cancelled invoice: typed reason, readable sentence, no PDF and no email', async () => {
    mocks.invoiceStatus = 'cancelled';
    const result: any = await sendInvoiceEmailAction(['invoice-1']);

    expect(result.successCount).toBe(0);
    expect(result.results[0]).toMatchObject({
      success: false,
      ok: false,
      reason: 'invoice-cancelled',
      error: expect.stringContaining('voided'),
    });
    expect(mocks.generateAndStore).not.toHaveBeenCalled();
    expect(mocks.sendEmail).not.toHaveBeenCalled();
  });

  it('sends a paid invoice using the receipt template in the recipient locale', async () => {
    mocks.invoiceStatus = 'paid';
    mocks.locale = 'de';
    const result: any = await sendInvoiceEmailAction(['invoice-1']);

    expect(result).toMatchObject({ successCount: 1, failureCount: 0 });
    expect(mocks.lookups[0]).toMatchObject({ table: 'tenant_email_templates', name: 'invoice-receipt-email', language_code: 'de' });
    expect(mocks.lookups.every((l) => l.name === 'invoice-receipt-email')).toBe(true);
    const sent: any = (mocks.sendEmail.mock.calls[0] as any[])[0];
    expect(sent.subject).toBe('[invoice-receipt-email/de] INV-1');
  });

  it('falls back to the English receipt constant when no receipt template exists', async () => {
    mocks.invoiceStatus = 'paid';
    mocks.missing.add('invoice-receipt-email');
    const result: any = await sendInvoiceEmailAction(['invoice-1']);

    expect(result).toMatchObject({ successCount: 1, failureCount: 0 });
    const sent: any = (mocks.sendEmail.mock.calls[0] as any[])[0];
    expect(sent.subject).toMatch(/^Receipt for paid invoice INV-1/);
    expect(sent.html).toContain('has been paid');
  });

  it('uses committed status and amount when the invoice snapshot predates credit resolution', async () => {
    mocks.totalAmount = 50_000;
    mocks.missing.add('invoice-receipt-email');
    mocks.resolveInitialInvoiceEmailBalance.mockResolvedValue({
      held: false, balanceDueMinor: 0, paidReceiptAmountMinor: 45_000,
    });

    expect(await sendInvoiceEmailAction(['invoice-1'])).toMatchObject({ successCount: 1 });
    const [sent] = mocks.sendEmail.mock.calls[0] as unknown as [{ html: string; text: string }];
    expect(sent.html).toContain('for $450.00 has been paid');
    expect(sent.text).toContain('for $450.00 has been paid');
  });

  it('keeps the normal invoice message for an open invoice', async () => {
    await sendInvoiceEmailAction(['invoice-1']);
    const sent: any = (mocks.sendEmail.mock.calls[0] as any[])[0];
    expect(sent.subject).toBe('[invoice-email/en] INV-1');
  });
});

describe('sendInvoiceEmailAction sender plumbing', () => {
  beforeEach(() => mocks.sendEmail.mockClear());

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
    }));
  });
});
