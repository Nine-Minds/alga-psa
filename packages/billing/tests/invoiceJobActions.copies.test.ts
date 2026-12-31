import { createHash } from 'node:crypto';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  sendEmail: vi.fn(async () => ({ success: true, queued: false })),
  generateAndStore: vi.fn(async () => ({ file_id: 'file-invoice-1', document_id: 'doc-invoice-1', mime_type: 'application/pdf',
    generation_sha256: createHash('sha256').update('%PDF-test').digest('hex'), })),
  invoiceStatus: 'finalized',
  locale: 'en',
  lookups: [] as Array<{ table: string; name: string; language_code: string }>,
  missing: new Set<string>(),
  recipientEmail: 'billing@example.test',
  copies: [] as any[],
  plan: { active: false } as any,
  delegatedDelivery: vi.fn(async () => ({ acknowledged: true, record: { send_reference: 'ref-1', status: 'acknowledged' } })),
  enqueueImmediateJob: vi.fn(async (_name: string, _data: any) => ({ jobId: 'job-1', scheduledJobId: 'scheduled-1' })),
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
  StorageService: { downloadFile: vi.fn(async () => ({ buffer: Buffer.from('%PDF-test'), metadata: { mime_type: 'application/pdf' } })) },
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
  resolveInvoiceCopyRecipients: vi.fn(async () => ({ source: 'client', copies: mocks.copies })),
}));
vi.mock('../src/lib/adapters/tenantPartyAdapter', () => ({ fetchTenantParty: vi.fn(async () => ({ name: 'Test MSP' })) }));
vi.mock('../src/services/invoiceBillingRecipientService', () => ({
  resolveInvoiceBillingRecipient: vi.fn(async () => ({
    recipientEmail: mocks.recipientEmail, recipientName: 'Billing Contact', recipientSource: 'billing_email',
  })),
}));
vi.mock('../src/services/pdfDeliverySettlement', () => ({
  sendPreparedPdfAttachment: async (_reservation: unknown, send: (observe: () => Promise<void>) => Promise<{ success: boolean }>) => {
    const result = await send(async () => {});

    return result;
  },
}));

vi.mock('../src/services/pdfGenerationService', async (original) => ({
  ...await original<typeof import('../src/services/pdfGenerationService')>(),
  createPDFGenerationService: () => ({ generateAndStore: mocks.generateAndStore }),
  prepareInvoicePdfAttachment: async (tenant: string, invoiceId: string, stored: import('@alga-psa/billing/services').StoredPdfResult) => ({
    buffer: await (await original<typeof import('../src/services/pdfGenerationService')>()).readGeneratedPdfForDelivery(stored),
    identity: { tenant, invoiceId, documentId: stored.document_id, fileId: stored.file_id, sha256: stored.generation_sha256 },
    attemptId: 'fixture-invoice-attempt',
    release: async () => {},
  }),
  publishInvoicePdfAttachment: vi.fn(async () => undefined),
  publishGeneratedDocumentsToClient: vi.fn(async () => undefined),
}));
vi.mock('../src/actions/invoiceQueries', () => ({
  getInvoiceForRendering: vi.fn(async () => ({
    invoice_id: 'invoice-1', invoice_number: 'INV-1', client_id: 'client-1', status: mocks.invoiceStatus,
    finalized_at: '2026-01-01T00:00:00Z', invoice_type: 'standard', total_amount: 10000,
    credit_applied: 0, currencyCode: 'USD', invoice_date: new Date(2026, 0, 1),
    due_date: new Date(2026, 0, 31), payment_method: null,
  })),
}));
vi.mock('../src/services/ensureInvoiceEmailLinks', () => ({
  ensureInvoiceEmailLinks: ({ html, text }: { html: string; text: string }) => ({ html, text }),
}));
vi.mock('../src/actions/invoiceEmailLinkContext', () => ({
  getInvoiceEmailLinkContext: vi.fn(async () => ({ paymentUrl: null, portalUrl: null })),
}));

vi.mock('@alga-psa/core', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@alga-psa/core')>()),
  enqueueImmediateJob: mocks.enqueueImmediateJob,
}));
vi.mock('../src/services/algapay', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/services/algapay')>()),
  resolveInvoiceDeliveryPlan: vi.fn(async () => mocks.plan),
  executeDelegatedInvoiceDelivery: mocks.delegatedDelivery,
  isAlgaPayFlagEnabled: vi.fn(async () => false),
}));

import { getInvoiceEmailRecipientAction, scheduleInvoiceEmailAction, sendInvoiceEmailAction } from '../src/actions/invoiceJobActions';

const copy = (recipientId: string, email: string, skipReason?: string) => ({
  recipientId, kind: 'address', contactNameId: null, name: null, email,
  status: skipReason ? 'skipped' : 'send', ...(skipReason ? { skipReason } : {}),
});
const sent = (): any => (mocks.sendEmail.mock.calls[0] as any[])[0];

beforeEach(() => {
  vi.clearAllMocks();
  mocks.recipientEmail = 'billing@example.test';
  mocks.plan = { active: false };
  mocks.copies = [copy('r1', 'accountant@example.test'), copy('r2', 'owner@example.test'), copy('r3', 'gone@example.test', 'inactive_contact')];
});

describe('copies of an invoice email', () => {
  it('sends one message to the billing recipient with the list as Cc', async () => {
    const result: any = await sendInvoiceEmailAction(['invoice-1']);
    expect(mocks.sendEmail).toHaveBeenCalledTimes(1);
    expect(sent().to).toEqual({ email: 'billing@example.test', name: 'Billing Contact' });
    expect(sent().cc).toEqual([{ email: 'accountant@example.test' }, { email: 'owner@example.test' }]);
    expect(result.results[0].ccEmails).toEqual(['accountant@example.test', 'owner@example.test']);
  });

  it('drops who the sender removed and adds the one-off address, never repeating the To address', async () => {
    await sendInvoiceEmailAction(['invoice-1'], undefined, undefined, undefined, {
      'invoice-1': { excludeRecipientIds: ['r1'], extra: [{ email: 'once@example.test' }, { email: 'Billing@Example.test' }] },
    });
    expect(sent().cc).toEqual([{ email: 'owner@example.test' }, { email: 'once@example.test' }]);
  });

  it('keeps the message unchanged apart from reservation metadata when nobody is on the list', async () => {
    mocks.copies = [];
    const result: any = await sendInvoiceEmailAction(['invoice-1']);
    expect(Object.keys(sent()).sort()).toEqual([
      'attachments', 'entityId', 'entityType', 'html', 'invoicePdfReservation', 'mailClass', 'senderId', 'subject', 'templateProcessor', 'tenantId',
      'text', 'to', 'userId',
    ]);
    expect(sent().invoicePdfReservation).toMatchObject({ invoiceId: 'invoice-1', attemptId: 'fixture-invoice-attempt' });
    expect(sent().to).toEqual({ email: 'billing@example.test', name: 'Billing Contact' });
    expect(Object.keys(result.results[0]).sort()).toEqual(['invoiceNumber', 'recipientEmail', 'success']);
  });

  it('is not made sendable by copies when there is no billing recipient', async () => {
    mocks.recipientEmail = '';
    const result: any = await sendInvoiceEmailAction(['invoice-1'], undefined, undefined, undefined, {
      'invoice-1': { extra: [{ email: 'once@example.test' }] },
    });
    expect(result).toMatchObject({ successCount: 0, failureCount: 1 });
    expect(mocks.sendEmail).not.toHaveBeenCalled();
  });

  it('sends no copies when AlgaPay delivers the invoice', async () => {
    mocks.plan = {
      active: true, delegation: {}, communicationKind: 'original', communicationKey: 'original',
      decision: { ok: true, owner: 'algapay', shareContactWithAlgaPay: true },
    };
    const result: any = await sendInvoiceEmailAction(['invoice-1']);
    expect(mocks.delegatedDelivery).toHaveBeenCalledWith(expect.objectContaining({ recipientEmail: 'billing@example.test' }));
    expect(mocks.sendEmail).not.toHaveBeenCalled();
    expect(result.results[0]).not.toHaveProperty('ccEmails');
  });

  it.each([
    ['a malformed address', [{ email: 'nope' }], 'msp/invoicing:errors.copies.invalidEmail'],
    ['a sixth address', Array.from({ length: 6 }, (_, i) => ({ email: `p${i}@example.test` })), 'msp/invoicing:errors.copies.limit'],
  ])('refuses %s before anything is sent or queued', async (_label, extra, messageKey) => {
    const options = { 'invoice-1': { extra } };
    expect(await sendInvoiceEmailAction(['invoice-1'], undefined, undefined, undefined, options)).toMatchObject({ messageKey });
    expect(await scheduleInvoiceEmailAction(['invoice-1'], undefined, undefined, options)).toMatchObject({ messageKey });
    expect(mocks.sendEmail).not.toHaveBeenCalled();
    expect(mocks.enqueueImmediateJob).not.toHaveBeenCalled();
  });

  it('hands the sender\'s changes to the scheduled job', async () => {
    const options = { 'invoice-1': { excludeRecipientIds: ['r2'], extra: [{ email: 'once@example.test' }] } };
    await scheduleInvoiceEmailAction(['invoice-1'], undefined, undefined, options);
    expect(mocks.enqueueImmediateJob.mock.calls[0][1]).toMatchObject({ copyOverrides: options });
    await scheduleInvoiceEmailAction(['invoice-1']);
    expect(mocks.enqueueImmediateJob.mock.calls[1][1]).not.toHaveProperty('copyOverrides');
  });

  it('shows every copy in the dialog\'s preview, with the reason for a skipped one', async () => {
    const result: any = await getInvoiceEmailRecipientAction(['invoice-1']);
    expect(result.recipients[0]).toMatchObject({ copiesSource: 'client', copies: mocks.copies });
  });
});
