import { describe, expect, it, vi } from 'vitest';
import {
  AlgaPayConflictError,
  AlgaPayValidationError,
  type PaymentRequest,
} from '@alga-psa/shared/lib/algapay';
import {
  ALGAPAY_OPERATION_CUSTOMER_UPSERT,
  ALGAPAY_OPERATION_PAYMENT_REQUEST_PUBLISH,
  createAlgaPaySyncHandlerRegistry,
  getAlgaPaySyncHandlerRegistry,
  registerAlgaPayPublishHandlers,
  type AlgaPayCommandHandlerContext,
  type PaymentRequestPublishCommandPayload,
} from '../../src/services/algapay';

function makePublishPayload(
  overrides: Partial<PaymentRequestPublishCommandPayload> = {},
): PaymentRequestPublishCommandPayload {
  return {
    version: 1,
    invoice_id: 'inv-uuid-1',
    client_id: 'cli-uuid-1',
    billing_profile_id: 'prof-uuid-1',
    external_reference: 'inv_0123456789abcdef0123456789abcdef01234567',
    customer_reference: 'cus_0123456789abcdef0123456789abcdef01234567',
    display_reference: 'INV-0001',
    revision: 1,
    amount: 45000,
    currency: 'EUR',
    due_date: '2027-01-15',
    time_zone: 'Europe/Berlin',
    allowed_methods: ['ach_debit', 'card'],
    authority_until: '2027-01-02T12:00:00.000Z',
    delivery: {
      original: 'psa',
      reminders: 'none',
      receipts: 'none',
    },
    consent: {
      share_contact: false,
      share_description: false,
      share_pdf: false,
    },
    ...overrides,
  };
}

function makePaymentRequestResponse(overrides: Partial<PaymentRequest> = {}): PaymentRequest {
  return {
    request_id: 'pr_001',
    external_reference: 'inv_0123456789abcdef0123456789abcdef01234567',
    customer_reference: 'cus_0123456789abcdef0123456789abcdef01234567',
    display_reference: 'INV-0001',
    revision: 1,
    state: 'open',
    amount: 45000,
    amount_paid: 0,
    amount_remaining: 45000,
    currency: 'EUR',
    due_date: '2027-01-15',
    time_zone: 'Europe/Berlin',
    allowed_methods: ['ach_debit', 'card'],
    collection: {
      mode: 'manual',
      authority_until: '2027-01-02T12:00:00.000Z',
    },
    authorization_reference: null,
    delivery: {
      original: 'psa',
      reminders: 'none',
      receipts: 'none',
    },
    delivery_status: {
      original: 'not_sent',
      last_send_reference: null,
      last_sent_at: null,
    },
    hosted_url: 'https://sandbox.pay.algapay.com/r/prtok_safe_1',
    active_attempt_id: null,
    summary: null,
    contact: null,
    pdf_transfer: null,
    created_at: '2027-01-01T12:00:00.000Z',
    updated_at: '2027-01-01T12:00:00.000Z',
    withdrawn_at: null,
    ...overrides,
  };
}

function makeCtx(
  payload: Record<string, unknown>,
  options: {
    pdfTransferEnabled?: boolean;
    hostedUrl?: string;
    operation?: string;
    idempotencyKey?: string;
  } = {},
) {
  const upsertCustomer = vi.fn(async () => ({ customer_id: 'cust_1' }));
  const createPaymentRequest = vi.fn(async () =>
    makePaymentRequestResponse(
      options.hostedUrl !== undefined ? { hosted_url: options.hostedUrl } : {},
    ),
  );
  const ctx = {
    tenant: 'tenant-1',
    connectionId: 'conn-1',
    command: {
      tenant: 'tenant-1',
      connection_id: 'conn-1',
      command_id: 'cmd-1',
      delegation_id: 'del-1',
      operation: options.operation ?? ALGAPAY_OPERATION_PAYMENT_REQUEST_PUBLISH,
      idempotency_key: options.idempotencyKey ?? 'publish:del-1:rev:1',
      payload,
      status: 'in_flight',
      attempt_count: 0,
      next_attempt_at: new Date('2027-01-01T12:00:00.000Z'),
      last_error_code: null,
      completed_at: null,
      created_at: new Date('2027-01-01T12:00:00.000Z'),
      updated_at: new Date('2027-01-01T12:00:00.000Z'),
    },
    client: {
      upsertCustomer,
      createPaymentRequest,
    },
    route: {
      tenant: 'tenant-1',
      connectionId: 'conn-1',
      mappingId: 'map-1',
      merchantRef: 'mch_1',
      provider: 'algapay',
      writerGeneration: 2,
      connection: {
        capabilities: {
          enabled: {
            ach_debit: true,
            card: true,
            pdf_transfer: options.pdfTransferEnabled ?? false,
          },
        },
      },
    },
    // No database behind these fixtures, so no outside-refund hold to read.
    store: { connectionTransaction: async (_tenant: string, _connectionId: string, run: (tx: object) => unknown) => run({}) },
    clock: () => new Date('2027-01-01T12:00:00.000Z'),
  } as unknown as AlgaPayCommandHandlerContext;

  return { ctx, upsertCustomer, createPaymentRequest };
}

describe('AlgaPay S7 publish handlers', () => {
  it('auto-registers customer.upsert and payment_request.publish on the default server registry', () => {
    const registry = getAlgaPaySyncHandlerRegistry();
    expect(registry.getCommandHandler(ALGAPAY_OPERATION_CUSTOMER_UPSERT)).toBeDefined();
    expect(registry.getCommandHandler(ALGAPAY_OPERATION_PAYMENT_REQUEST_PUBLISH)).toBeDefined();
  });

  it('omits contact, summary, and pdf_transfer by default and persists hosted_url in delegationPatch', async () => {
    const resolvePdfTransfer = vi.fn(async () => ({
      sha256: 'a'.repeat(64),
      content_type: 'application/pdf' as const,
      byte_length: 1024,
      filename: 'INV-0001.pdf',
    }));
    const registry = registerAlgaPayPublishHandlers(createAlgaPaySyncHandlerRegistry(), {
      resolvePdfTransfer,
    });
    const handler = registry.getCommandHandler(ALGAPAY_OPERATION_PAYMENT_REQUEST_PUBLISH)!;

    const payload = makePublishPayload({
      customer_display_name: 'Should Be Omitted',
      contact: { name: 'Alice', email: 'alice@example.com' },
      summary: { title: 'Should Be Omitted' },
    });
    const { ctx, upsertCustomer, createPaymentRequest } = makeCtx(
      payload as unknown as Record<string, unknown>,
      { pdfTransferEnabled: true },
    );

    const result = await handler.execute(ctx);

    expect(upsertCustomer).toHaveBeenCalledWith(
      { external_reference: payload.customer_reference },
      { idempotencyKey: 'publish:del-1:rev:1:customer' },
    );
    expect(createPaymentRequest).toHaveBeenCalledWith(
      expect.not.objectContaining({
        summary: expect.anything(),
        contact: expect.anything(),
        pdf_transfer: expect.anything(),
      }),
      { idempotencyKey: 'publish:del-1:rev:1' },
    );
    expect(resolvePdfTransfer).not.toHaveBeenCalled();
    expect(result).toEqual({
      delegationPatch: {
        remote_request_id: 'pr_001',
        hosted_url: 'https://sandbox.pay.algapay.com/r/prtok_safe_1',
        revision: 1,
        state: 'open',
        authority_expires_at: new Date('2027-01-02T12:00:00.000Z'),
        writer_generation: 2,
        effective_amount_minor: 45000,
        pending_amount_minor: null,
        coordination_state: {
          pending_action: null,
          blocked_reason: null,
          reconciliation_required: false,
          remote_amount_paid_minor: 0,
          remote_amount_remaining_minor: 45000,
          last_reconciled_at: '2027-01-01T12:00:00.000Z',
        },
      },
    });
  });

  it('includes contact, summary, and pdf_transfer only when separately consented AND supported', async () => {
    const pdfArtifact = {
      sha256: 'b'.repeat(64),
      content_type: 'application/pdf' as const,
      byte_length: 2048,
      filename: 'INV-0001.pdf',
      content_base64: Buffer.from('%PDF-1.4 test').toString('base64'),
    };
    const resolvePdfTransfer = vi.fn(async () => pdfArtifact);
    const registry = registerAlgaPayPublishHandlers(createAlgaPaySyncHandlerRegistry(), {
      resolvePdfTransfer,
    });
    const handler = registry.getCommandHandler(ALGAPAY_OPERATION_PAYMENT_REQUEST_PUBLISH)!;

    const payload = makePublishPayload({
      consent: { share_contact: true, share_description: true, share_pdf: true },
      customer_display_name: 'Acme Corp',
      contact: { name: 'AP Team', email: 'ap@acme.example' },
      summary: { title: 'Invoice INV-0001', description: 'Managed IT Services' },
    });

    // 1. When capability pdf_transfer is false, pdf_transfer must still be omitted.
    const capDisabled = makeCtx(payload as unknown as Record<string, unknown>, {
      pdfTransferEnabled: false,
    });
    await handler.execute(capDisabled.ctx);
    expect(resolvePdfTransfer).not.toHaveBeenCalled();
    expect(capDisabled.upsertCustomer).toHaveBeenCalledWith(
      {
        external_reference: payload.customer_reference,
        display_name: 'Acme Corp',
        contact: { name: 'AP Team', email: 'ap@acme.example' },
      },
      { idempotencyKey: 'publish:del-1:rev:1:customer' },
    );
    expect(capDisabled.createPaymentRequest).toHaveBeenCalledWith(
      expect.objectContaining({
        summary: { title: 'Invoice INV-0001', description: 'Managed IT Services' },
        contact: { name: 'AP Team', email: 'ap@acme.example' },
      }),
      { idempotencyKey: 'publish:del-1:rev:1' },
    );
    expect(capDisabled.createPaymentRequest.mock.calls[0][0]).not.toHaveProperty('pdf_transfer');

    // 2. When capability pdf_transfer is true, pdf_transfer is resolved and sent.
    const capEnabled = makeCtx(payload as unknown as Record<string, unknown>, {
      pdfTransferEnabled: true,
    });
    await handler.execute(capEnabled.ctx);
    expect(resolvePdfTransfer).toHaveBeenCalledTimes(1);
    expect(capEnabled.createPaymentRequest).toHaveBeenCalledWith(
      expect.objectContaining({
        pdf_transfer: pdfArtifact,
      }),
      { idempotencyKey: 'publish:del-1:rev:1' },
    );
  });

  it('rejects an unsafe hosted_url returned by the remote service', async () => {
    const registry = registerAlgaPayPublishHandlers(createAlgaPaySyncHandlerRegistry());
    const handler = registry.getCommandHandler(ALGAPAY_OPERATION_PAYMENT_REQUEST_PUBLISH)!;
    const { ctx } = makeCtx(makePublishPayload() as unknown as Record<string, unknown>, {
      hostedUrl: 'https://sandbox.pay.algapay.com/r/tok?email=leak@example.com',
    });

    await expect(handler.execute(ctx)).rejects.toBeInstanceOf(AlgaPayValidationError);
  });

  it('reconciles matching canonical state on 409 conflict and parks mismatched conflicts', async () => {
    const registry = registerAlgaPayPublishHandlers(createAlgaPaySyncHandlerRegistry());
    const handler = registry.getCommandHandler(ALGAPAY_OPERATION_PAYMENT_REQUEST_PUBLISH)!;
    const payload = makePublishPayload();
    const { ctx } = makeCtx(payload as unknown as Record<string, unknown>);
    const conflictErr = new AlgaPayConflictError({
      status: 409,
      code: 'idempotency_conflict',
      message: 'Already published',
    });

    const resolved = await handler.onConflict!(ctx, conflictErr, makePaymentRequestResponse());
    expect(resolved).toEqual({
      outcome: 'succeeded',
      delegationPatch: {
        remote_request_id: 'pr_001',
        hosted_url: 'https://sandbox.pay.algapay.com/r/prtok_safe_1',
        revision: 1,
        state: 'open',
        authority_expires_at: new Date('2027-01-02T12:00:00.000Z'),
        writer_generation: 2,
        effective_amount_minor: 45000,
        pending_amount_minor: null,
        coordination_state: {
          pending_action: null,
          blocked_reason: null,
          reconciliation_required: false,
          remote_amount_paid_minor: 0,
          remote_amount_remaining_minor: 45000,
          last_reconciled_at: '2027-01-01T12:00:00.000Z',
        },
      },
    });

    const mismatched = await handler.onConflict!(
      ctx,
      conflictErr,
      makePaymentRequestResponse({ external_reference: 'inv_different' }),
    );
    expect(mismatched).toMatchObject({
      outcome: 'park',
      errorCode: 'idempotency_conflict',
    });
  });

  it('customer.upsert handler respects share_contact consent', async () => {
    const registry = registerAlgaPayPublishHandlers(createAlgaPaySyncHandlerRegistry());
    const handler = registry.getCommandHandler(ALGAPAY_OPERATION_CUSTOMER_UPSERT)!;

    const noConsent = makeCtx(
      {
        external_reference: 'cus_abc',
        share_contact: false,
        display_name: 'Hidden Name',
        contact: { email: 'hidden@example.com' },
      },
      { operation: ALGAPAY_OPERATION_CUSTOMER_UPSERT, idempotencyKey: 'idem-cust-1' },
    );
    await handler.execute(noConsent.ctx);
    expect(noConsent.upsertCustomer).toHaveBeenCalledWith(
      { external_reference: 'cus_abc' },
      { idempotencyKey: 'idem-cust-1' },
    );

    const consented = makeCtx(
      {
        external_reference: 'cus_abc',
        share_contact: true,
        display_name: 'Visible Co',
        contact: { email: 'ap@visible.example' },
      },
      { operation: ALGAPAY_OPERATION_CUSTOMER_UPSERT, idempotencyKey: 'idem-cust-2' },
    );
    await handler.execute(consented.ctx);
    expect(consented.upsertCustomer).toHaveBeenCalledWith(
      {
        external_reference: 'cus_abc',
        display_name: 'Visible Co',
        contact: { email: 'ap@visible.example' },
      },
      { idempotencyKey: 'idem-cust-2' },
    );
  });
});
