import { createHash } from 'node:crypto';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  // JobService instance collaborators
  createJobDetail: vi.fn(),
  updateJobDetailRecord: vi.fn(),
  updateJobStatus: vi.fn(),
  jobServiceCreate: vi.fn(),
  resolveInvoiceDeliveryPlan: vi.fn(),
  executeDelegatedInvoiceDelivery: vi.fn(),
  prepareAlgaPayDeliveryRecord: vi.fn(),
  readPreparedPdfDeliveryOutcome: vi.fn(),
  observePreparedPdfDelivery: vi.fn(),
  // Email
  sendInvoiceEmail: vi.fn(),
  // PDF generation
  generateAndStore: vi.fn(),
  createPDFGenerationService: vi.fn(),
  publishGeneratedDocumentsToClient: vi.fn(),
  // Storage
  downloadFile: vi.fn(),
  // Clients
  getClientById: vi.fn(),
  getContactByContactNameId: vi.fn(),
  // DB connection (knex passed through to fetchTenantParty)
  getConnection: vi.fn(),
  // Acting-user resolution (runAsJobActingUser looks the enqueuer up)
  getUserWithRoles: vi.fn(),
  // Tenant party (sender company name lookup)
  fetchTenantParty: vi.fn(),
  // Billing actions
  getInvoiceForRendering: vi.fn(),
  // Shared billing-recipient resolver and invoice-email link context
  resolveInvoiceBillingRecipient: vi.fn(),
  resolveInvoiceCopyRecipients: vi.fn(),
  getInvoiceEmailLinkContext: vi.fn(),
  // Direct DB rows served by the fake tenantDb (the handler reads invoices
  // and clients straight from the database — no withAuth actions in jobs).
  dbRows: {
    invoice: undefined as unknown,
    client: undefined as unknown,
    invoiceQueue: [] as unknown[],
  },
  // logger
  loggerInfo: vi.fn(),
  loggerWarn: vi.fn(),
  loggerError: vi.fn(),
}));

vi.mock('server/src/services/job.service', () => ({
  JobService: { create: mocks.jobServiceCreate },
}));

vi.mock('@alga-psa/billing/services', async () => ({
  prepareInvoicePdfAttachment: async (tenant: string, invoiceId: string, stored: import('@alga-psa/billing/services').StoredPdfResult) => ({
    buffer: await (await import('../../../../../packages/billing/src/services/pdfGenerationService')).readGeneratedPdfForDelivery(stored),
    identity: { tenant, invoiceId, documentId: stored.document_id, fileId: stored.file_id, sha256: stored.generation_sha256 },
    attemptId: 'fixture-invoice-attempt',
    release: async () => {},
  }),
  mapInvoiceDeliveryOutcome: (await import('../../../../../packages/billing/src/services/invoiceDeliveryOutcome')).mapInvoiceDeliveryOutcome,
  sendPreparedPdfAttachment: async (reservation: { attemptId: string }, send: (observe: () => Promise<void>) => Promise<{ success: boolean; queued?: boolean }>) => {
    try {
      const result = await send(async () => {});
      if (result.success && !result.queued) {
        try {
          await mocks.publishGeneratedDocumentsToClient(reservation, reservation.attemptId);
        } catch {
          return { ...result, finalizationPending: true };
        }
      }
      return result;
    } catch (error) {
      return { success: false, error: String(error) };
    }
  },
  publishInvoicePdfAttachment: mocks.publishGeneratedDocumentsToClient,
  publishInvoicePdfAttachmentForRetry: mocks.publishGeneratedDocumentsToClient,
  createPDFGenerationService: mocks.createPDFGenerationService,
  publishGeneratedDocumentsToClient: mocks.publishGeneratedDocumentsToClient,
  PDFGenerationService: class {},
  PendingPdfDeliveryError: class extends Error {},
  readPreparedPdfDeliveryOutcome: mocks.readPreparedPdfDeliveryOutcome,
  observePreparedPdfDelivery: mocks.observePreparedPdfDelivery,
  resolveInvoiceBillingRecipient: mocks.resolveInvoiceBillingRecipient,
}));

vi.mock('@alga-psa/shared/billingClients/invoiceCopyRecipients', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@alga-psa/shared/billingClients/invoiceCopyRecipients')>()),
  resolveInvoiceCopyRecipients: mocks.resolveInvoiceCopyRecipients,
}));

vi.mock('@alga-psa/email', () => ({
  TenantEmailService: { getInstance: vi.fn(() => ({ sendEmail: mocks.sendInvoiceEmail })) },
  StaticTemplateProcessor: class {
    constructor(public subject: string, public html: string, public text?: string) {}
  },
}));

vi.mock('@alga-psa/storage/StorageService', () => ({
  StorageService: { downloadFile: mocks.downloadFile },
}));

vi.mock('@alga-psa/clients/actions', () => ({
  getClientById: mocks.getClientById,
  getContactByContactNameId: mocks.getContactByContactNameId,
}));

vi.mock('server/src/lib/db/db', () => ({
  getConnection: mocks.getConnection,
}));

vi.mock('@alga-psa/db', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    // runAsJobActingUser resolves the enqueuer before the handler body runs;
    // without a stub this reaches for a real connection in a unit test.
    getUserWithRoles: mocks.getUserWithRoles,
    tenantDb: () => ({
      table: (name: string) => {
        if (name === 'job_details') {
          const details = {
            where: () => details,
            whereRaw: () => details,
            whereIn: () => details,
            orderBy: () => details,
            select: async () => [],
          };
          return details;
        }
        const chain: any = {};
        for (const method of ['where', 'whereNull', 'select', 'orderBy']) {
          chain[method] = () => chain;
        }
        chain.first = async () => {
          if (name.startsWith('invoices')) {
            return mocks.dbRows.invoiceQueue.length > 0
              ? mocks.dbRows.invoiceQueue.shift()
              : mocks.dbRows.invoice;
          }
          return mocks.dbRows.client;
        };
        return chain;
      },
      tenantJoin: (query: unknown) => query,
    }),
  };
});

vi.mock('@alga-psa/billing/services/algapay', async (original) => ({
  ...await original<typeof import('@alga-psa/billing/services/algapay')>(),
  createKnexAlgaPaySyncStore: () => ({ findDelegationByInvoiceId: async () => null }),
  resolveInvoiceDeliveryPlan: mocks.resolveInvoiceDeliveryPlan,
  executeDelegatedInvoiceDelivery: mocks.executeDelegatedInvoiceDelivery,
  prepareAlgaPayDeliveryRecord: mocks.prepareAlgaPayDeliveryRecord,
}));

vi.mock('@alga-psa/billing/actions/invoiceQueries', () => ({
  getInvoiceForRendering: mocks.getInvoiceForRendering,
}));

vi.mock('@alga-psa/billing/actions/invoiceEmailLinkContext', () => ({
  getInvoiceEmailLinkContext: mocks.getInvoiceEmailLinkContext,
}));

vi.mock('@alga-psa/billing/lib/adapters/tenantPartyAdapter', () => ({
  fetchTenantParty: mocks.fetchTenantParty,
}));

vi.mock('@alga-psa/core/logger', () => ({
  default: {
    info: mocks.loggerInfo,
    warn: mocks.loggerWarn,
    error: mocks.loggerError,
  },
}));

import { InvoiceEmailHandler, type InvoiceEmailJobData } from 'server/src/lib/jobs/handlers/invoiceEmailHandler';
import { classifyScheduledDelivery } from 'server/src/lib/jobs/handlers/scheduledInvoiceDeliveryOutcome';
import { JobStatus } from 'server/src/types/job';

const TENANT = 'tenant-1';

function buildJobData(overrides: Partial<InvoiceEmailJobData> = {}): InvoiceEmailJobData {
  return {
    jobServiceId: 'job-service-1',
    tenantId: TENANT,
    invoiceIds: ['invoice-1'],
    steps: [
      { stepName: 'PDF Generation 1', type: 'pdf_generation', metadata: { invoiceId: 'invoice-1', tenantId: TENANT } },
      { stepName: 'Email Sending 1', type: 'email_sending', metadata: { invoiceId: 'invoice-1', tenantId: TENANT } },
    ],
    metadata: { user_id: 'user-1', tenantId: TENANT },
    ...overrides,
  };
}

function buildInvoice(overrides: Record<string, unknown> = {}) {
  return {
    invoice_id: 'invoice-1',
    invoice_number: 'INV-100',
    client_id: 'client-1',
    status: 'sent',
    ...overrides,
  } as any;
}

function buildClient(overrides: Record<string, unknown> = {}) {
  return {
    client_id: 'client-1',
    client_name: 'Acme Corp',
    location_email: 'location@acme.test',
    location_address: '1 Main St',
    billing_contact_id: null,
    billing_email: null,
    ...overrides,
  } as any;
}

describe('InvoiceEmailHandler', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.spyOn(console, 'log').mockImplementation(() => {});

    mocks.getUserWithRoles.mockResolvedValue({
      user_id: 'user-1',
      tenant: TENANT,
      is_inactive: false,
      roles: [],
    });

    mocks.jobServiceCreate.mockResolvedValue({
      createJobDetail: mocks.createJobDetail,
      updateJobDetailRecord: mocks.updateJobDetailRecord,
      updateJobStatus: mocks.updateJobStatus,
    });
    mocks.createJobDetail.mockReset()
      .mockResolvedValueOnce('pdf-detail-1')
      .mockResolvedValueOnce('email-detail-1');
    mocks.updateJobDetailRecord.mockReset().mockResolvedValue(undefined);
    mocks.updateJobStatus.mockReset().mockResolvedValue(undefined);

    mocks.resolveInvoiceDeliveryPlan.mockResolvedValue({ active: false });
    mocks.readPreparedPdfDeliveryOutcome.mockReset().mockResolvedValue(undefined);
    mocks.observePreparedPdfDelivery.mockReset().mockResolvedValue(undefined);
    mocks.sendInvoiceEmail.mockResolvedValue({ success: true, messageId: 'invoice-message-1' });

    mocks.createPDFGenerationService.mockReturnValue({ generateAndStore: mocks.generateAndStore });
    mocks.generateAndStore.mockResolvedValue({
      file_id: 'file-1', document_id: 'doc-1', mime_type: 'application/pdf',
      generation_sha256: createHash('sha256').update('%PDF-1.4 test').digest('hex'),
    });
    mocks.publishGeneratedDocumentsToClient.mockResolvedValue(1);

    mocks.downloadFile.mockResolvedValue({ buffer: Buffer.from('%PDF-1.4 test'), metadata: { mime_type: 'application/pdf' } });

    mocks.dbRows.invoice = buildInvoice();
    mocks.dbRows.client = buildClient();
    mocks.dbRows.invoiceQueue = [];
    mocks.getContactByContactNameId.mockResolvedValue(null);
    mocks.resolveInvoiceBillingRecipient.mockResolvedValue({
      clientId: 'client-1',
      clientName: 'Acme Corp',
      recipientEmail: 'location@acme.test',
      recipientName: 'Acme Corp',
      recipientSource: 'billing_location',
    });
    mocks.resolveInvoiceCopyRecipients.mockResolvedValue({ source: 'client', copies: [] });
    mocks.getInvoiceEmailLinkContext.mockResolvedValue({
      paymentUrl: 'https://pay.example/invoice-1',
      portalUrl: 'https://portal.example/client-portal/billing?tab=invoices&invoiceId=invoice-1',
    });

    // Sender company name comes from the tenant party adapter
    mocks.getConnection.mockResolvedValue(vi.fn());
    mocks.fetchTenantParty.mockResolvedValue({
      name: 'MSP Co',
      address: null,
      email: null,
      phone: null,
      logo_url: null,
    });
  });

  it.each(['sent', 'pending'] as const)('replays a %s attempt before creating work', async (status) => {
    const attempt = { success: status === 'sent', queued: status === 'pending', deliveryAttemptId: 'attempt-1' };
    mocks.readPreparedPdfDeliveryOutcome.mockResolvedValueOnce(attempt);
    mocks.observePreparedPdfDelivery.mockResolvedValueOnce(attempt);
    const job = buildJobData();

    await expect(InvoiceEmailHandler.handle('pg-replay', job)).resolves.toMatchObject({
      results: [{ invoiceId: 'invoice-1', status, deliveryAttemptId: 'attempt-1' }],
    });
    expect(mocks.observePreparedPdfDelivery).toHaveBeenCalledWith(TENANT, 'attempt-1', 'job:pg-replay:invoice-1',
      expect.objectContaining({ id: job.jobServiceId }), false, attempt);
    expect(mocks.createJobDetail).not.toHaveBeenCalled();
    expect(mocks.updateJobDetailRecord).not.toHaveBeenCalled();
    expect(mocks.generateAndStore).not.toHaveBeenCalled();
    expect(mocks.sendInvoiceEmail).not.toHaveBeenCalled();
  });

  it.each([
    ['algapay', 'detail'], ['algapay', 'progress'], ['psa', 'detail'], ['psa', 'progress'],
  ] as const)('preserves an acknowledged %s delivery when the %s write fails', async (owner, write) => {
    const record = { send_reference: 'send-acknowledged', acknowledged_at: new Date(), status: 'sent' };
    mocks.resolveInvoiceDeliveryPlan.mockResolvedValue({
      active: true, decision: { ok: true, owner }, delegation: { connection_id: 'connection', delegation_id: 'delegation' },
    });
    mocks.executeDelegatedInvoiceDelivery.mockResolvedValue({ acknowledged: true, record });
    mocks.prepareAlgaPayDeliveryRecord.mockResolvedValue({ created: false, resent: false, record });
    if (write === 'detail') {
      mocks.updateJobDetailRecord.mockImplementation(async (_id, _status, details) => {
        if (details.deliveryOutcome === 'sent') throw new Error('Acknowledged detail write failed');
      });
    } else {
      mocks.updateJobStatus.mockImplementation(async (_id, _status, updates) => {
        if (updates.stepResult?.deliveryOutcome === 'sent') throw new Error('Acknowledged progress write failed');
      });
    }
    await expect(InvoiceEmailHandler.handle('pg-ack', buildJobData())).resolves.toMatchObject({
      successCount: 1, failureCount: 0,
      results: [{ invoiceId: 'invoice-1', status: 'sent', progressRecordingFailed: true }],
    });
    expect(mocks.sendInvoiceEmail).not.toHaveBeenCalled();
    expect(mocks.updateJobStatus).toHaveBeenLastCalledWith('job-service-1', JobStatus.Completed, expect.anything());
  });

  describe('input validation', () => {
    it('should throw when jobServiceId is missing', async () => {
      await expect(
        InvoiceEmailHandler.handle('pg-1', buildJobData({ jobServiceId: '' as any })),
      ).rejects.toThrow('jobServiceId is required in job data');
      expect(mocks.jobServiceCreate).not.toHaveBeenCalled();
    });

    it('should throw when tenantId is missing', async () => {
      await expect(
        InvoiceEmailHandler.handle('pg-1', buildJobData({ tenantId: '' as any })),
      ).rejects.toThrow('Tenant ID is required');
    });

    it('should throw when no invoice IDs are provided', async () => {
      await expect(
        InvoiceEmailHandler.handle('pg-1', buildJobData({ invoiceIds: [] })),
      ).rejects.toThrow('No invoice IDs provided');
    });
  });

  describe('acting user', () => {
    it('should run as the enqueuing user so the withAuth actions resolve an identity', async () => {
      await InvoiceEmailHandler.handle('pg-1', buildJobData());

      expect(mocks.getUserWithRoles).toHaveBeenCalledWith('user-1', TENANT);
    });

    it('should refuse to run when the enqueuer is inactive', async () => {
      mocks.getUserWithRoles.mockResolvedValue({ user_id: 'user-1', tenant: TENANT, is_inactive: true });

      await expect(
        InvoiceEmailHandler.handle('pg-1', buildJobData()),
      ).rejects.toThrow('could not resolve an active acting user');
      expect(mocks.jobServiceCreate).not.toHaveBeenCalled();
    });

    it('should refuse to run when job data carries no user_id', async () => {
      await expect(
        InvoiceEmailHandler.handle('pg-1', buildJobData({ metadata: { tenantId: TENANT } as any })),
      ).rejects.toThrow('requires user_id in job data');
      expect(mocks.getUserWithRoles).not.toHaveBeenCalled();
    });
  });

  describe('copies', () => {
    const copy = (recipientId: string, email: string, skipReason?: string) => ({
      recipientId, kind: 'address', contactNameId: null, name: null, email,
      status: skipReason ? 'skipped' : 'send', ...(skipReason ? { skipReason } : {}),
    });
    const sent = () => mocks.sendInvoiceEmail.mock.calls[0][0];

    beforeEach(() => {
      mocks.resolveInvoiceCopyRecipients.mockResolvedValue({
        source: 'client',
        copies: [copy('r1', 'accountant@acme.test'), copy('r2', 'owner@acme.test'), copy('r3', 'gone@acme.test', 'inactive_contact')],
      });
    });

    it('sends one message with the list as Cc, which an automatic top-up invoice gets too', async () => {
      await InvoiceEmailHandler.handle('pg-1', buildJobData());

      expect(mocks.resolveInvoiceCopyRecipients).toHaveBeenCalledWith(expect.objectContaining({
        tenantId: TENANT, clientId: 'client-1', billingProfileId: null, toEmail: 'location@acme.test',
      }));
      expect(mocks.sendInvoiceEmail).toHaveBeenCalledTimes(1);
      expect(sent().to).toEqual({ email: 'location@acme.test', name: 'Acme Corp' });
      expect(sent().cc).toEqual([{ email: 'accountant@acme.test' }, { email: 'owner@acme.test' }]);
      expect(mocks.updateJobDetailRecord).toHaveBeenCalledWith('email-detail-1', 'completed', expect.objectContaining({
        ccEmails: ['accountant@acme.test', 'owner@acme.test'],
      }));
    });

    it('honours what the sender dropped and added when scheduling', async () => {
      await InvoiceEmailHandler.handle('pg-1', buildJobData({
        copyOverrides: { 'invoice-1': { excludeRecipientIds: ['r2'], extra: [{ email: 'once@acme.test' }] } },
      }));
      expect(sent().cc).toEqual([{ email: 'accountant@acme.test' }, { email: 'once@acme.test' }]);
    });

    it('sends no copies for a client portal resend', async () => {
      await InvoiceEmailHandler.handle('pg-1', buildJobData({ includeCopies: false }));
      expect(sent()).not.toHaveProperty('cc');
    });

    it('keeps the message unchanged apart from reservation metadata when nobody is on the list', async () => {
      mocks.resolveInvoiceCopyRecipients.mockResolvedValue({ source: 'client', copies: [] });
      await InvoiceEmailHandler.handle('pg-1', buildJobData());
      expect(Object.keys(sent()).sort()).toEqual([
        'attachments', 'entityId', 'entityType', 'invoicePdfReservation', 'mailClass', 'senderId', 'templateProcessor', 'tenantId', 'to', 'userId',
      ]);
      expect(sent().invoicePdfReservation).toMatchObject({ invoiceId: 'invoice-1', attemptId: 'fixture-invoice-attempt' });
    });

    it('does not send to the copies alone when there is no main recipient', async () => {
      mocks.resolveInvoiceBillingRecipient.mockResolvedValue({ recipientEmail: '', recipientName: '', recipientSource: 'none' });
      await expect(InvoiceEmailHandler.handle('pg-1', buildJobData())).rejects.toThrow('No valid email address found');
      expect(mocks.sendInvoiceEmail).not.toHaveBeenCalled();
    });
  });

  describe('happy path', () => {
    it('should generate a PDF, send the email with payment link, and complete the job', async () => {
      await InvoiceEmailHandler.handle('pg-1', buildJobData());

      // PDF generated for the right tenant/invoice with the acting user
      expect(mocks.createPDFGenerationService).toHaveBeenCalledWith(TENANT);
      expect(mocks.generateAndStore).toHaveBeenCalledTimes(1);
      expect(mocks.generateAndStore).toHaveBeenCalledWith({
        forEmailDelivery: true,
        invoiceId: 'invoice-1',
        invoiceNumber: 'INV-100',
        version: 1,
        userId: 'user-1',
        renderAsService: false,
      });

      // Stored PDF is downloaded and attached without a temporary path.
      expect(mocks.downloadFile).toHaveBeenCalledWith('file-1');

      // Email sent exactly once with recipient + payment/portal links + tenant company name
      expect(mocks.sendInvoiceEmail).toHaveBeenCalledTimes(1);
      const emailParams = mocks.sendInvoiceEmail.mock.calls[0][0];
      expect(emailParams).toMatchObject({
        mailClass: 'billing',
        tenantId: TENANT,
        to: { email: 'location@acme.test', name: 'Acme Corp' },
        entityType: 'invoice',
        entityId: 'invoice-1',
      });
      expect(emailParams.attachments[0]).toMatchObject({ filename: 'invoice_INV-100.pdf', contentType: 'application/pdf', content: Buffer.from('%PDF-1.4 test') });
      expect(emailParams.templateProcessor.html).toContain('https://pay.example/invoice-1');
      expect(emailParams.templateProcessor.html).toContain('https://portal.example/client-portal/billing?tab=invoices&invoiceId=invoice-1');


      // Job lifecycle: both steps tracked, then completed
      expect(mocks.createJobDetail).toHaveBeenCalledTimes(2);
      expect(mocks.updateJobDetailRecord).toHaveBeenCalledWith('pdf-detail-1', 'completed', expect.objectContaining({ file_id: 'file-1' }));
      expect(mocks.updateJobDetailRecord).toHaveBeenCalledWith('email-detail-1', 'completed', expect.objectContaining({ recipientEmail: 'location@acme.test' }));
      const finalStatusCall = mocks.updateJobStatus.mock.calls.at(-1)!;
      expect(finalStatusCall[0]).toBe('job-service-1');
      expect(finalStatusCall[1]).toBe(JobStatus.Completed);
      expect(mocks.updateJobStatus).not.toHaveBeenCalledWith('job-service-1', JobStatus.Failed, expect.anything());
    });

    it('should attach the stored document and publish it to the client only after a successful send', async () => {
      await InvoiceEmailHandler.handle('pg-1', buildJobData());

      // One render per send: generateAndStore reuses the filed document.
      expect(mocks.generateAndStore).toHaveBeenCalledTimes(1);
      expect(mocks.generateAndStore.mock.calls[0][0]).not.toHaveProperty('regenerate', true);
      expect(mocks.downloadFile).toHaveBeenCalledWith('file-1');

      expect(mocks.publishGeneratedDocumentsToClient).toHaveBeenCalledWith(expect.objectContaining({ tenant: TENANT, invoiceId: 'invoice-1', fileId: 'file-1' }), 'fixture-invoice-attempt');
      const publishOrder = mocks.publishGeneratedDocumentsToClient.mock.invocationCallOrder[0];
      const sendOrder = mocks.sendInvoiceEmail.mock.invocationCallOrder[0];
      expect(publishOrder).toBeGreaterThan(sendOrder);
    });

    it('records a publication failure as part of an acknowledged email', async () => {
      mocks.publishGeneratedDocumentsToClient.mockRejectedValueOnce(new Error('Invoice attachment mismatch'));

      await InvoiceEmailHandler.handle('pg-1', buildJobData());

      expect(mocks.sendInvoiceEmail).toHaveBeenCalledOnce();
      expect(mocks.updateJobDetailRecord).toHaveBeenCalledWith(expect.anything(), 'completed', expect.objectContaining({
        finalizationPending: true,
      }));
    });

    it.each(['changed bytes', 'non-PDF storage MIME', 'missing file', 'filing failure'])(
      'delivers once after recovery from %s', async (failure) => {
        if (failure === 'filing failure') {
          mocks.generateAndStore.mockRejectedValueOnce(new Error('fixture: PDF rendered, document filing refused'));
        } else if (failure === 'missing file') {
          mocks.downloadFile.mockRejectedValueOnce(Object.assign(new Error('File not found'), { code: 'NOT_FOUND' }));
        } else {
          mocks.downloadFile.mockResolvedValueOnce({
            buffer: Buffer.from(failure === 'changed bytes' ? '%PDF-replaced' : '%PDF-1.4 test'),
            metadata: { mime_type: failure === 'non-PDF storage MIME' ? 'text/plain' : 'application/pdf' },
          });
        }
        await expect(InvoiceEmailHandler.handle('pg-1', buildJobData())).rejects.toThrow(
          failure === 'filing failure' ? 'fixture: PDF rendered, document filing refused' : 'The filed PDF could not be verified for delivery',
        );
        expect(mocks.sendInvoiceEmail).not.toHaveBeenCalled();
        expect(mocks.publishGeneratedDocumentsToClient).not.toHaveBeenCalled();
        expect(mocks.updateJobStatus).toHaveBeenCalledWith('job-service-1', JobStatus.Failed, expect.objectContaining({
          error: expect.stringContaining('Failed to process Invoice #INV-100 for Acme Corp:'),
        }));
        expect(mocks.updateJobStatus).not.toHaveBeenCalledWith('job-service-1', JobStatus.Completed, expect.anything());

        mocks.createJobDetail.mockResolvedValueOnce('pdf-detail-2').mockResolvedValueOnce('email-detail-2');
        await InvoiceEmailHandler.handle('pg-2', buildJobData());
        expect(mocks.sendInvoiceEmail).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
          attachments: [{ filename: 'invoice_INV-100.pdf', content: Buffer.from('%PDF-1.4 test'), contentType: 'application/pdf' }],
        }), undefined, expect.any(Function));
        expect(mocks.publishGeneratedDocumentsToClient).toHaveBeenCalledOnce();
      },
    );

    it('should leave the generated document MSP-only when the send fails', async () => {
      mocks.sendInvoiceEmail.mockResolvedValue({ success: false, metadata: { definitelyNotSent: true } });

      await expect(InvoiceEmailHandler.handle('pg-1', buildJobData())).rejects.toThrow(
        'Failed to send invoice email',
      );

      expect(mocks.publishGeneratedDocumentsToClient).not.toHaveBeenCalled();
    });

    it('should use the shared billing-recipient resolver result (billing contact preferred)', async () => {
      mocks.resolveInvoiceBillingRecipient.mockResolvedValue({
        clientId: 'client-1',
        clientName: 'Acme Corp',
        recipientEmail: 'contact@acme.test',
        recipientName: 'Jane Contact',
        recipientSource: 'billing_contact',
      });

      await InvoiceEmailHandler.handle('pg-1', buildJobData());

      expect(mocks.resolveInvoiceBillingRecipient).toHaveBeenCalledWith({
        knexOrTrx: expect.anything(),
        tenantId: TENANT,
        clientId: 'client-1',
        // An invoice with no profile asks the resolver nothing extra.
        billingProfileId: null,
      });
      expect(mocks.sendInvoiceEmail.mock.calls[0][0].to).toEqual({ email: 'contact@acme.test', name: 'Jane Contact' });
    });

    it('resolves the recipient against the billing profile the invoice bills', async () => {
      // A segmented client's invoice is addressed by its profile, not by the
      // parent it was merged under — the resolver has to be told which one.
      mocks.dbRows.invoice = buildInvoice({ billing_profile_id: 'profile-merged' });
      mocks.resolveInvoiceBillingRecipient.mockResolvedValue({
        clientId: 'client-1',
        clientName: 'Acme Corp',
        recipientEmail: 'ap@site.test',
        recipientName: 'Site AP',
        recipientSource: 'profile_billing_email',
      });

      await InvoiceEmailHandler.handle('pg-1', buildJobData());

      expect(mocks.resolveInvoiceBillingRecipient).toHaveBeenCalledWith({
        knexOrTrx: expect.anything(),
        tenantId: TENANT,
        clientId: 'client-1',
        billingProfileId: 'profile-merged',
      });
      expect(mocks.sendInvoiceEmail.mock.calls[0][0].to).toEqual({ email: 'ap@site.test', name: 'Site AP' });
    });

    it('should pass through the billing_email fallback from the shared resolver', async () => {
      mocks.resolveInvoiceBillingRecipient.mockResolvedValue({
        clientId: 'client-1',
        clientName: 'Acme Corp',
        recipientEmail: 'billing@acme.test',
        recipientName: 'Acme Corp',
        recipientSource: 'billing_email',
      });

      await InvoiceEmailHandler.handle('pg-1', buildJobData());

      expect(mocks.getContactByContactNameId).not.toHaveBeenCalled();
      expect(mocks.sendInvoiceEmail.mock.calls[0][0].to.email).toBe('billing@acme.test');
    });

    it('refuses a cancelled invoice: no PDF, no email, job fails with a readable reason', async () => {
      mocks.dbRows.invoice = buildInvoice({ status: 'cancelled' });

      await expect(InvoiceEmailHandler.handle('pg-1', buildJobData())).rejects.toThrow(/voided, so it cannot be emailed/);

      expect(mocks.generateAndStore).not.toHaveBeenCalled();
      expect(mocks.sendInvoiceEmail).not.toHaveBeenCalled();
      expect(mocks.publishGeneratedDocumentsToClient).not.toHaveBeenCalled();
      expect(mocks.updateJobStatus).toHaveBeenCalledWith('job-service-1', JobStatus.Failed, expect.objectContaining({
        error: expect.stringContaining('voided'),
      }));
    });

    it('still sends a paid invoice and an autopay/replenishment-style open invoice unchanged', async () => {
      for (const status of ['paid', 'sent', 'open']) {
        mocks.sendInvoiceEmail.mockClear();
        mocks.createJobDetail.mockResolvedValueOnce('pdf-detail-1').mockResolvedValueOnce('email-detail-1');
        mocks.dbRows.invoice = buildInvoice({ status });
        await InvoiceEmailHandler.handle('pg-1', buildJobData());
        expect(mocks.sendInvoiceEmail).toHaveBeenCalledTimes(1);
      }
    });

    it('should not request a payment link for paid invoices', async () => {
      mocks.dbRows.invoice = buildInvoice({ status: 'paid' });
      mocks.getInvoiceEmailLinkContext.mockResolvedValue({});

      await InvoiceEmailHandler.handle('pg-1', buildJobData());

      // The handler passes the invoice's eligibility fields through so the
      // shared link-context helper can gate on status; the helper returns no
      // URLs for a paid invoice and the email is sent without any CTA links.
      expect(mocks.getInvoiceEmailLinkContext).toHaveBeenCalledWith(
        TENANT,
        expect.objectContaining({ status: 'paid' }),
      );
      expect(mocks.sendInvoiceEmail.mock.calls[0][0].templateProcessor.html).not.toContain('Pay invoice');
    });

    it('should still send the email when payment link generation fails', async () => {
      mocks.getInvoiceEmailLinkContext.mockResolvedValue({
        paymentError: new Error('payment provider down'),
        portalUrl: 'https://portal.example/client-portal/billing?tab=invoices&invoiceId=invoice-1',
      });

      await InvoiceEmailHandler.handle('pg-1', buildJobData());

      expect(mocks.loggerWarn).toHaveBeenCalledWith(
        '[InvoiceEmailHandler] Failed to generate payment link',
        expect.objectContaining({ error: expect.any(Error) }),
      );
      expect(mocks.sendInvoiceEmail).toHaveBeenCalledTimes(1);
      expect(mocks.sendInvoiceEmail.mock.calls[0][0].templateProcessor.html).not.toContain('Pay invoice');
      // The portal fallback is still forwarded on creation failure.
      expect(mocks.sendInvoiceEmail.mock.calls[0][0].templateProcessor.html).toContain('https://portal.example/client-portal/billing?tab=invoices&invoiceId=invoice-1');
      const finalStatusCall = mocks.updateJobStatus.mock.calls.at(-1)!;
      expect(finalStatusCall[1]).toBe(JobStatus.Completed);
    });
  });

  describe('error paths', () => {
    it('should mark the job failed and re-throw when no recipient email can be resolved', async () => {
      mocks.resolveInvoiceBillingRecipient.mockResolvedValue({
        clientId: 'client-1',
        clientName: 'Acme Corp',
        recipientEmail: '',
        recipientName: 'Acme Corp',
        recipientSource: 'none',
      });

      await expect(
        InvoiceEmailHandler.handle('pg-1', buildJobData()),
      ).rejects.toThrow('No valid email address found for Acme Corp (Invoice #INV-100)');

      expect(mocks.sendInvoiceEmail).not.toHaveBeenCalled();
      expect(mocks.generateAndStore).not.toHaveBeenCalled();
      expect(mocks.updateJobStatus).toHaveBeenCalledWith('job-service-1', JobStatus.Failed, expect.objectContaining({
        tenantId: TENANT,
        pgBossJobId: 'pg-1',
        error: expect.stringContaining('No valid email address found'),
      }));
    });

    it('keeps the PDF step complete when the email transport reports failure', async () => {
      mocks.sendInvoiceEmail.mockResolvedValue({ success: false, metadata: { definitelyNotSent: true } });

      await expect(
        InvoiceEmailHandler.handle('pg-1', buildJobData()),
      ).rejects.toThrow('Failed to send invoice email');

      // Only one email attempt: no duplicate sends after the failure.
      expect(mocks.sendInvoiceEmail).toHaveBeenCalledTimes(1);

      const contextualError = 'Failed to process Invoice #INV-100 for Acme Corp: Failed to send invoice email';
      expect(mocks.updateJobDetailRecord).not.toHaveBeenCalledWith('pdf-detail-1', 'failed', expect.anything());
      expect(mocks.updateJobDetailRecord).toHaveBeenCalledWith('email-detail-1', 'failed', expect.objectContaining({ error: contextualError }));
      expect(mocks.updateJobStatus).toHaveBeenCalledWith('job-service-1', JobStatus.Failed, expect.objectContaining({
        error: contextualError,
      }));
      // The handler must never report completion for a failed run.
      expect(mocks.updateJobStatus).not.toHaveBeenCalledWith('job-service-1', JobStatus.Completed, expect.anything());

      // Attachments travel as buffers; no temporary file is created.
    });

    it('should surface PDF generation failures with invoice context', async () => {
      mocks.generateAndStore.mockRejectedValue(new Error('pdf renderer crashed'));

      await expect(
        InvoiceEmailHandler.handle('pg-1', buildJobData()),
      ).rejects.toThrow('pdf renderer crashed');

      expect(mocks.sendInvoiceEmail).not.toHaveBeenCalled();
      expect(mocks.updateJobDetailRecord).toHaveBeenCalledWith('pdf-detail-1', 'failed', expect.objectContaining({
        error: 'Failed to process Invoice #INV-100 for Acme Corp: pdf renderer crashed',
      }));
      expect(mocks.updateJobStatus).toHaveBeenCalledWith('job-service-1', JobStatus.Failed, expect.anything());
    });

    it('should not overwrite a completed invoice\'s step details when a later invoice fails early', async () => {
      mocks.dbRows.invoiceQueue = [
        buildInvoice(), // invoice-1 succeeds
        null, // invoice-2 fails before job details are created
        null, // catch-block re-fetch for error context
      ];
      mocks.createJobDetail.mockReset();
      mocks.createJobDetail
        .mockResolvedValueOnce('pdf-detail-1')
        .mockResolvedValueOnce('email-detail-1');

      const data = buildJobData({
        invoiceIds: ['invoice-1', 'invoice-2'],
        steps: [
          { stepName: 'PDF 1', type: 'pdf_generation', metadata: { invoiceId: 'invoice-1', tenantId: TENANT } },
          { stepName: 'Email 1', type: 'email_sending', metadata: { invoiceId: 'invoice-1', tenantId: TENANT } },
          { stepName: 'PDF 2', type: 'pdf_generation', metadata: { invoiceId: 'invoice-2', tenantId: TENANT } },
          { stepName: 'Email 2', type: 'email_sending', metadata: { invoiceId: 'invoice-2', tenantId: TENANT } },
        ],
      });

      await expect(InvoiceEmailHandler.handle('pg-1', data)).resolves.toMatchObject({
        successCount: 1, pendingCount: 0, failureCount: 1,
      });

      // Invoice 1 completed; its detail records must not be flipped back to 'failed'.
      expect(mocks.updateJobDetailRecord).not.toHaveBeenCalledWith('pdf-detail-1', 'failed', expect.anything());
      expect(mocks.updateJobDetailRecord).not.toHaveBeenCalledWith('email-detail-1', 'failed', expect.anything());
    });
  });
});


describe('scheduled resend replay', () => {
  it.each([true, false])('ignores an unrelated settled alias (accepted=%s)', (success) => {
    const input = {
      invoiceId: 'invoice-1',
      intent: { isResend: true, sendReference: 'new-send' },
      alias: { success, deliveryAttemptId: 'unrelated-attempt', metadata: { definitelyNotSent: !success } },
    };
    expect(classifyScheduledDelivery(input)).toBeUndefined();

    const previous = { invoiceId: input.invoiceId, status: 'pending' as const, deliveryAttemptId: 'prior-attempt' };
    expect(classifyScheduledDelivery({ ...input, previous })).toEqual({ result: previous });
  });
});
