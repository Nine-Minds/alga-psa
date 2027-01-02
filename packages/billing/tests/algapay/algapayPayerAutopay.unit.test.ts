import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import type {
  AlgapayBillingProfileAuthorizationRow,
  AlgapayConnectionRow,
  AlgapayInvoiceCapApprovalRow,
  AlgapayInvoiceDelegationRow,
} from '@alga-psa/db';
import {
  ALGAPAY_OPERATION_AUTHORIZATION_REVOKE,
  AlgaPayPayerServiceError,
  approveAlgaPayAboveCapInvoice,
  buildAlgaPayAuthorizationRevokeIdempotencyKey,
  buildCreatePaymentRequestBody,
  createAlgaPayAuthorizationCreatedEventHandler,
  createAlgaPayAuthorizationRevokeCommandHandler,
  createAlgaPayAuthorizationRevokedEventHandler,
  evaluateAlgaPayConfirmationPreconditions,
  findActiveDefaultAlgaPayConnection,
  registerAlgaPayAuthorizationHandlers,
  createAlgaPaySyncHandlerRegistry,
  revokeAlgaPayPayerConsent,
  startAlgaPayPayerSession,
} from '../../src/services/algapay';

const NOW = new Date('2027-01-15T12:00:00.000Z');

function makeConnection(): AlgapayConnectionRow {
  return {
    tenant: 'tenant-1',
    connection_id: 'conn-1',
    installation_ref: 'inst-1',
    tenant_ref: 'ten-1',
    status: 'ready',
    health: 'healthy',
    terms_ref: 'terms-1',
    grants: { granted: ['customers:write', 'payment_requests:write', 'confirmations:write'] },
    capabilities: {
      enabled: { ach_debit: true, card: true, autopay: true, pdf_transfer: false },
      merchant: { merchant_id: 'm-1', display_name: 'Demo', country: 'US', supported_currencies: ['USD'] },
    },
    last_sync_at: NOW,
    revoked_at: null,
    created_at: NOW,
    updated_at: NOW,
  };
}

function makeDelegation(overrides: Partial<AlgapayInvoiceDelegationRow> = {}): AlgapayInvoiceDelegationRow {
  return {
    tenant: 'tenant-1',
    connection_id: 'conn-1',
    delegation_id: 'del-1',
    invoice_id: 'inv-1',
    mapping_id: 'map-1',
    merchant_ref: 'm-1',
    provider: 'algapay',
    revision: 1,
    state: 'open',
    remote_request_id: 'pr_1',
    hosted_url: 'https://sandbox.pay.algapay.com/r/tok_1',
    authority_expires_at: new Date('2027-01-16T12:00:00.000Z'),
    writer_generation: 1,
    effective_amount_minor: 50_000,
    pending_amount_minor: null,
    coordination_state: null,
    created_at: NOW,
    updated_at: NOW,
    ...overrides,
  };
}

function makeProfileAuthz(
  overrides: Partial<AlgapayBillingProfileAuthorizationRow> = {},
): AlgapayBillingProfileAuthorizationRow {
  return {
    tenant: 'tenant-1',
    connection_id: 'conn-1',
    billing_profile_id: 'bp-1',
    client_id: 'client-1',
    customer_reference: 'cus_bp1',
    authorization_reference: 'authz_bp1',
    method: 'ach_debit',
    masked_label: 'Checking ••••4821',
    consent_status: 'active',
    max_amount_minor: 50_000,
    currency_code: 'USD',
    schedule_timing: 'due_date',
    advance_notice_days: 3,
    next_attempt_at: new Date('2027-01-15T00:00:00.000Z'),
    authorized_at: new Date('2027-01-01T00:00:00.000Z'),
    revoked_at: null,
    revoked_reason: null,
    revoked_by_user_id: null,
    created_at: NOW,
    updated_at: NOW,
    ...overrides,
  };
}

function makeCapApproval(
  overrides: Partial<AlgapayInvoiceCapApprovalRow> = {},
): AlgapayInvoiceCapApprovalRow {
  return {
    tenant: 'tenant-1',
    connection_id: 'conn-1',
    approval_id: 'appr-1',
    delegation_id: 'del-1',
    invoice_id: 'inv-1',
    billing_profile_id: 'bp-1',
    approved_revision: 1,
    approved_amount_minor: 75_000,
    currency_code: 'USD',
    approved_by_user_id: 'user-1',
    approved_at: NOW,
    status: 'active',
    invalidated_at: null,
    invalidation_reason: null,
    created_at: NOW,
    updated_at: NOW,
    ...overrides,
  };
}

describe('AlgaPay Slice S13 — payer autopay policy, publish, confirmation & sync handlers', () => {
  it('wires automatic collection mode, authorization_reference, and scheduled_for in publish body', () => {
    const body = buildCreatePaymentRequestBody(
      {
        version: 1,
        invoice_id: 'inv-1',
        client_id: 'client-1',
        billing_profile_id: 'bp-1',
        external_reference: 'inv_ref_1',
        customer_reference: 'cus_bp1',
        display_reference: 'INV-1001',
        revision: 1,
        amount: 40_000,
        currency: 'USD',
        due_date: '2027-01-15',
        time_zone: 'UTC',
        allowed_methods: ['ach_debit', 'card'],
        authority_until: '2027-01-16T12:00:00.000Z',
        collection_mode: 'automatic',
        authorization_reference: 'authz_bp1',
        scheduled_for: '2027-01-15T00:00:00.000Z',
        delivery: { original: 'psa', reminders: 'none', receipts: 'none' },
        consent: { share_contact: false, share_description: false, share_pdf: false },
      },
      { pdfTransferCapabilityEnabled: false },
    );

    expect(body.collection.mode).toBe('automatic');
    expect(body.collection.scheduled_for).toBe('2027-01-15T00:00:00.000Z');
    expect(body.authorization_reference).toBe('authz_bp1');
  });

  it('enforces active authorization, profile match, cap + exact approval, and schedule timing on confirmation', () => {
    const baseInput = {
      now: NOW,
      request: {
        request_id: 'pr_1',
        external_reference: 'inv_ref_1',
        revision: 1,
        amount: 40_000,
        currency: 'USD',
        deadline: '2027-01-15T12:15:00.000Z',
        authorization_reference: 'authz_bp1',
      },
      connection: makeConnection(),
      delegation: makeDelegation({ effective_amount_minor: 40_000 }),
      liveInvoice: {
        invoice_id: 'inv-1',
        client_id: 'client-1',
        billing_profile_id: 'bp-1',
        due_date: '2027-01-15',
        status: 'sent',
        finalized_at: '2027-01-01T12:00:00.000Z',
        invoice_type: 'standard',
        currency_code: 'USD',
        total_amount: 40_000,
        credit_applied: 0,
        total_paid: 0,
        balance_due: 40_000,
      },
      ownerResolution: { owner: 'algapay' as const, reason: 'delegated' as const },
      activeReservations: [],
      openCommands: [],
      profileAuthorization: makeProfileAuthz(),
      enforceProfileAuthorization: true,
    };

    // 1. Active, under cap, due date reached -> approve
    expect(evaluateAlgaPayConfirmationPreconditions(baseInput)).toEqual({ decision: 'approve' });

    // 2. Revoked authorization -> defer immediately
    expect(
      evaluateAlgaPayConfirmationPreconditions({
        ...baseInput,
        profileAuthorization: makeProfileAuthz({ consent_status: 'revoked' }),
      }),
    ).toMatchObject({ decision: 'defer', reason: 'authorization_revoked' });

    // 3. Authorization belongs to a different billing profile -> defer
    expect(
      evaluateAlgaPayConfirmationPreconditions({
        ...baseInput,
        profileAuthorization: makeProfileAuthz({ billing_profile_id: 'bp-other' }),
      }),
    ).toMatchObject({ decision: 'defer', reason: 'authorization_mismatch', recordDiscrepancy: true });

    // 3b. Authorization belongs to a different client -> defer with discrepancy
    expect(
      evaluateAlgaPayConfirmationPreconditions({
        ...baseInput,
        profileAuthorization: makeProfileAuthz({ client_id: 'client-other' }),
      }),
    ).toMatchObject({ decision: 'defer', reason: 'authorization_mismatch', recordDiscrepancy: true });

    // 3c. Invoice missing effective billing_profile_id when matched by reference -> defer with discrepancy
    expect(
      evaluateAlgaPayConfirmationPreconditions({
        ...baseInput,
        liveInvoice: { ...baseInput.liveInvoice, billing_profile_id: null },
      }),
    ).toMatchObject({ decision: 'defer', reason: 'authorization_mismatch', recordDiscrepancy: true });

    // 4. Above cap without payer approval -> defer
    expect(
      evaluateAlgaPayConfirmationPreconditions({
        ...baseInput,
        delegation: makeDelegation({ effective_amount_minor: 75_000 }),
        request: { ...baseInput.request, amount: 75_000 },
        liveInvoice: { ...baseInput.liveInvoice, total_amount: 75_000, balance_due: 75_000 },
      }),
    ).toMatchObject({ decision: 'defer', reason: 'approval_cap_exceeded' });

    // 5. Above cap WITH valid exact-revision approval -> approve
    expect(
      evaluateAlgaPayConfirmationPreconditions({
        ...baseInput,
        delegation: makeDelegation({ effective_amount_minor: 75_000 }),
        request: { ...baseInput.request, amount: 75_000 },
        liveInvoice: { ...baseInput.liveInvoice, total_amount: 75_000, balance_due: 75_000 },
        activeCapApproval: makeCapApproval(),
      }),
    ).toEqual({ decision: 'approve' });

    // 6. Amended revision invalidates prior revision-1 approval -> defer
    expect(
      evaluateAlgaPayConfirmationPreconditions({
        ...baseInput,
        delegation: makeDelegation({ revision: 2, effective_amount_minor: 75_000 }),
        request: { ...baseInput.request, revision: 2, amount: 75_000 },
        liveInvoice: { ...baseInput.liveInvoice, total_amount: 75_000, balance_due: 75_000 },
        activeCapApproval: makeCapApproval({ approved_revision: 1 }),
      }),
    ).toMatchObject({ decision: 'defer', reason: 'approval_cap_exceeded' });

    // 7. Premature before due date / advance notice -> defer schedule_not_due
    expect(
      evaluateAlgaPayConfirmationPreconditions({
        ...baseInput,
        now: new Date('2027-01-10T00:00:00.000Z'),
        request: { ...baseInput.request, deadline: '2027-01-10T00:15:00.000Z' },
      }),
    ).toMatchObject({ decision: 'defer', reason: 'schedule_not_due' });
  });

  it('registers authorization.created, authorization.revoked, and authorization.revoke handlers', async () => {
    const registry = registerAlgaPayAuthorizationHandlers(createAlgaPaySyncHandlerRegistry());
    expect(registry.resolveEventHandler('authorization.created')).toBeDefined();
    expect(registry.resolveEventHandler('authorization.revoked')).toBeDefined();
    expect(registry.getCommandHandler(ALGAPAY_OPERATION_AUTHORIZATION_REVOKE)).toBeDefined();

    const updateProfileAuthorization = vi.fn(async () => makeProfileAuthz());
    const tx: any = {
      findProfileAuthorizationByCustomerRef: vi.fn(async () =>
        makeProfileAuthz({ consent_status: 'pending', authorization_reference: null }),
      ),
      findProfileAuthorizationByReference: vi.fn(async () => null),
      hasDirectAutopayMandateForProfile: vi.fn(async () => false),
      updateProfileAuthorization,
    };

    const createdHandler = createAlgaPayAuthorizationCreatedEventHandler();
    const res = await createdHandler({
      tenant: 'tenant-1',
      connectionId: 'conn-1',
      tx,
      clock: () => NOW,
      event: {
        event_id: 'evt_1',
        sequence: 1,
        schema_version: '1.0',
        occurred_at: NOW.toISOString(),
        type: 'authorization.created',
        external_reference: 'cus_bp1',
        request_id: null,
        revision: null,
        payload: {
          authorization_reference: 'authz_new_1',
          customer_reference: 'cus_bp1',
          method: 'ach_debit',
          masked_label: 'Checking ••••9999',
          max_amount: 60_000,
          currency: 'USD',
          status: 'active',
        },
      },
    });
    expect(res).toEqual({ status: 'applied' });
    expect(updateProfileAuthorization).toHaveBeenCalledWith(
      'tenant-1',
      'conn-1',
      'bp-1',
      expect.objectContaining({
        authorization_reference: 'authz_new_1',
        masked_label: 'Checking ••••9999',
        consent_status: 'active',
        max_amount_minor: 60_000,
      }),
    );

    // Direct mandate conflict -> quarantined, never overlaps
    tx.hasDirectAutopayMandateForProfile.mockResolvedValueOnce(true);
    const conflictRes = await createdHandler({
      tenant: 'tenant-1',
      connectionId: 'conn-1',
      tx,
      clock: () => NOW,
      event: {
        event_id: 'evt_2',
        sequence: 2,
        schema_version: '1.0',
        occurred_at: NOW.toISOString(),
        type: 'authorization.created',
        external_reference: 'cus_bp1',
        request_id: null,
        revision: null,
        payload: {
          authorization_reference: 'authz_new_2',
          customer_reference: 'cus_bp1',
          method: 'card',
          masked_label: 'Visa ••••4242',
          currency: 'USD',
          status: 'active',
        },
      },
    });
    expect(conflictRes).toMatchObject({
      status: 'quarantined',
      discrepancyCode: 'direct_mandate_conflict',
    });

    // Revocation event clears next_attempt_at
    tx.findProfileAuthorizationByReference.mockResolvedValueOnce(
      makeProfileAuthz({ authorization_reference: 'authz_new_1' }),
    );
    const revokedHandler = createAlgaPayAuthorizationRevokedEventHandler();
    const revRes = await revokedHandler({
      tenant: 'tenant-1',
      connectionId: 'conn-1',
      tx,
      clock: () => NOW,
      event: {
        event_id: 'evt_3',
        sequence: 3,
        schema_version: '1.0',
        occurred_at: NOW.toISOString(),
        type: 'authorization.revoked',
        external_reference: 'cus_bp1',
        request_id: null,
        revision: null,
        payload: {
          authorization_reference: 'authz_new_1',
          customer_reference: 'cus_bp1',
          method: 'ach_debit',
          masked_label: 'Checking ••••9999',
          currency: 'USD',
          status: 'revoked',
          revoked_reason: 'Payer revoked',
        },
      },
    });
    expect(revRes).toEqual({ status: 'applied' });
    expect(updateProfileAuthorization).toHaveBeenLastCalledWith(
      'tenant-1',
      'conn-1',
      'bp-1',
      expect.objectContaining({
        consent_status: 'revoked',
        next_attempt_at: null,
      }),
    );

    // Outbound command handler sends POST /authorizations/:ref/revoke
    const revokeCmdHandler = createAlgaPayAuthorizationRevokeCommandHandler();
    const revokeAuthorization = vi.fn(async () => ({ authorization: { status: 'revoked' } }));
    const cmdOutcome = await revokeCmdHandler.execute({
      tenant: 'tenant-1',
      connectionId: 'conn-1',
      command: {
        tenant: 'tenant-1',
        connection_id: 'conn-1',
        command_id: 'cmd-1',
        delegation_id: null,
        operation: ALGAPAY_OPERATION_AUTHORIZATION_REVOKE,
        idempotency_key: buildAlgaPayAuthorizationRevokeIdempotencyKey('bp-1', 'authz_new_1'),
        payload: {
          version: 1,
          billing_profile_id: 'bp-1',
          authorization_reference: 'authz_new_1',
          reason: 'Payer revoked in portal',
        },
        status: 'in_flight',
        attempt_count: 0,
        next_attempt_at: NOW,
        last_error_code: null,
        completed_at: null,
        created_at: NOW,
        updated_at: NOW,
      },
      client: { revokeAuthorization } as any,
      route: {} as any,
      store: {
        connectionTransaction: async (_t: string, _c: string, fn: any) => fn(tx),
      } as any,
      clock: () => NOW,
    });
    expect(cmdOutcome).toEqual({ outcome: 'succeeded' });
    expect(revokeAuthorization).toHaveBeenCalledWith(
      'authz_new_1',
      { reason: 'Payer revoked in portal' },
      { idempotencyKey: 'authz:revoke:bp-1:authz_new_1' },
    );
  });

  it('blocks delayed/replayed authorization.created for a revoked reference even after pending re-enrollment, and does not clobber revoked status on manage_methods', async () => {
    const updateProfileAuthorization = vi.fn(async () => makeProfileAuthz());
    const revokedAt = new Date('2027-01-10T00:00:00.000Z');
    const createdHandler = createAlgaPayAuthorizationCreatedEventHandler();

    // Case 1: Row was revoked (`revoked_at` set, `authorization_reference: 'authz_revoked_1'`),
    // then a new `autopay_authorization` session transitioned `consent_status` to 'pending' while
    // preserving `revoked_at` and the old `authorization_reference`.
    const tx: any = {
      findProfileAuthorizationByCustomerRef: vi.fn(async () =>
        makeProfileAuthz({
          consent_status: 'pending',
          authorization_reference: 'authz_revoked_1',
          revoked_at: revokedAt,
          revoked_reason: 'Payer revoked',
        }),
      ),
      findProfileAuthorizationByReference: vi.fn(async () => null),
      hasDirectAutopayMandateForProfile: vi.fn(async () => false),
      updateProfileAuthorization,
    };

    // Delayed/replayed `authorization.created` for the old revoked reference MUST be ignored!
    const replayRes = await createdHandler({
      tenant: 'tenant-1',
      connectionId: 'conn-1',
      tx,
      clock: () => NOW,
      event: {
        event_id: 'evt_replay_old',
        sequence: 10,
        schema_version: '1.0',
        occurred_at: NOW.toISOString(),
        type: 'authorization.created',
        external_reference: 'cus_bp1',
        request_id: null,
        revision: null,
        payload: {
          authorization_reference: 'authz_revoked_1',
          customer_reference: 'cus_bp1',
          method: 'ach_debit',
          masked_label: 'Checking ••••4821',
          currency: 'USD',
          status: 'active',
        },
      },
    });
    expect(replayRes).toEqual({ status: 'ignored' });
    expect(updateProfileAuthorization).not.toHaveBeenCalled();

    // Late out-of-order `authorization.created` with a DIFFERENT reference whose occurred_at is
    // before or equal to `revoked_at` MUST be ignored even when `consent_status` is 'pending'.
    for (const staleOccurredAt of ['2027-01-09T23:59:59.000Z', revokedAt.toISOString(), 'not-a-date']) {
      const lateRes = await createdHandler({
        tenant: 'tenant-1',
        connectionId: 'conn-1',
        tx,
        clock: () => NOW,
        event: {
          event_id: `evt_late_${staleOccurredAt}`,
          sequence: 10,
          schema_version: '1.0',
          occurred_at: staleOccurredAt,
          type: 'authorization.created',
          external_reference: 'cus_bp1',
          request_id: null,
          revision: null,
          payload: {
            authorization_reference: 'authz_stale_other_ref',
            customer_reference: 'cus_bp1',
            method: 'card',
            masked_label: 'Visa ••••1111',
            currency: 'USD',
            status: 'active',
          },
        },
      });
      expect(lateRes).toEqual({ status: 'ignored' });
    }
    expect(updateProfileAuthorization).not.toHaveBeenCalled();

    // Even with a newer occurred_at and distinct reference, a row still in `consent_status: 'revoked'`
    // (no new pending authorization session started) MUST NOT re-activate.
    tx.findProfileAuthorizationByCustomerRef.mockResolvedValueOnce(
      makeProfileAuthz({
        consent_status: 'revoked',
        authorization_reference: 'authz_revoked_1',
        revoked_at: revokedAt,
      }),
    );
    const noPendingSessionRes = await createdHandler({
      tenant: 'tenant-1',
      connectionId: 'conn-1',
      tx,
      clock: () => NOW,
      event: {
        event_id: 'evt_no_pending_session',
        sequence: 11,
        schema_version: '1.0',
        occurred_at: NOW.toISOString(),
        type: 'authorization.created',
        external_reference: 'cus_bp1',
        request_id: null,
        revision: null,
        payload: {
          authorization_reference: 'authz_unsolicited_new',
          customer_reference: 'cus_bp1',
          method: 'card',
          masked_label: 'Visa ••••4242',
          currency: 'USD',
          status: 'active',
        },
      },
    });
    expect(noPendingSessionRes).toEqual({ status: 'ignored' });
    expect(updateProfileAuthorization).not.toHaveBeenCalled();

    // A distinct NEW authorization_reference with occurred_at > revoked_at after a new pending session
    // DOES activate consent and clears revoked_at!
    const freshRes = await createdHandler({
      tenant: 'tenant-1',
      connectionId: 'conn-1',
      tx,
      clock: () => NOW,
      event: {
        event_id: 'evt_fresh_new',
        sequence: 11,
        schema_version: '1.0',
        occurred_at: NOW.toISOString(),
        type: 'authorization.created',
        external_reference: 'cus_bp1',
        request_id: null,
        revision: null,
        payload: {
          authorization_reference: 'authz_fresh_2',
          customer_reference: 'cus_bp1',
          method: 'card',
          masked_label: 'Visa ••••4242',
          currency: 'USD',
          status: 'active',
        },
      },
    });
    expect(freshRes).toEqual({ status: 'applied' });
    expect(updateProfileAuthorization).toHaveBeenCalledWith(
      'tenant-1',
      'conn-1',
      'bp-1',
      expect.objectContaining({
        authorization_reference: 'authz_fresh_2',
        consent_status: 'active',
        revoked_at: null,
        revoked_reason: null,
        revoked_by_user_id: null,
      }),
    );

    // Case 2: startAlgaPayPayerSession with purpose='manage_methods' on a revoked row must NOT
    // clobber `consent_status: 'revoked'` to `'pending'`, while `autopay_authorization` does
    // transition to `'pending'` without clearing `revoked_at`.
    const authzUpdates: Array<Record<string, unknown>> = [];
    const buildFakeKnex = (authzRow: AlgapayBillingProfileAuthorizationRow) => {
      const makeBuilder = (table: string) => {
        const filters: Record<string, unknown> = {};
        const builder: any = {
          where(arg: any, val?: any) {
            if (typeof arg === 'string') filters[arg] = val;
            else Object.assign(filters, arg);
            return builder;
          },
          whereNull() {
            return builder;
          },
          orderBy() {
            return builder;
          },
          forUpdate() {
            return builder;
          },
          async first() {
            if (table === 'client_billing_profiles') {
              return { billing_profile_id: 'bp-1', name: 'Main', is_default: true };
            }
            if (table === 'algapay_merchant_mappings') {
              return {
                tenant: 'tenant-1',
                mapping_id: 'map-1',
                connection_id: 'conn-1',
                merchant_ref: 'm-1',
                provider: 'algapay',
                is_default: true,
                status: 'active',
                writer_generation: 1,
              };
            }
            if (table === 'algapay_connections') return makeConnection();
            if (table === 'default_billing_settings') return { default_currency_code: 'USD' };
            if (table === 'algapay_billing_profile_authorizations') return authzRow;
            return undefined;
          },
          async update(patch: Record<string, unknown>) {
            if (table === 'algapay_billing_profile_authorizations') {
              authzUpdates.push(patch);
            }
            return 1;
          },
          async insert() {
            return [];
          },
        };
        return builder;
      };
      const knexFn: any = (table: string) => makeBuilder(table);
      knexFn.raw = async () => ({ rows: [{ exists: false }] });
      knexFn.transaction = async (cb: any) => {
        const trx: any = (table: string) => makeBuilder(table);
        trx.raw = knexFn.raw;
        trx.commit = vi.fn();
        trx.rollback = vi.fn();
        return cb(trx);
      };
      return knexFn;
    };

    const fakeGate: any = {
      execute: vi.fn(async (_input: any, fn: any) =>
        fn({
          client: {
            upsertCustomer: vi.fn(async () => ({})),
            createPayerSession: vi.fn(async (body: any) => ({
              session_id: 'psess_1',
              hosted_url: 'https://sandbox.pay.algapay.com/p/pstok_1',
              expires_at: '2027-01-15T12:30:00.000Z',
              purpose: body.purpose,
            })),
          },
        }),
      ),
    };

    const revokedRow = makeProfileAuthz({
      consent_status: 'revoked',
      authorization_reference: 'authz_revoked_1',
      revoked_at: revokedAt,
    });

    await startAlgaPayPayerSession({
      knex: buildFakeKnex(revokedRow),
      tenant: 'tenant-1',
      clientId: 'client-1',
      billingProfileId: 'bp-1',
      purpose: 'manage_methods',
      config: { environment: 'sandbox', installationId: 'inst-secret-1' },
      publishGate: fakeGate,
      now: NOW,
    });
    expect(authzUpdates).toHaveLength(0);

    await startAlgaPayPayerSession({
      knex: buildFakeKnex(revokedRow),
      tenant: 'tenant-1',
      clientId: 'client-1',
      billingProfileId: 'bp-1',
      purpose: 'autopay_authorization',
      config: { environment: 'sandbox', installationId: 'inst-secret-1' },
      publishGate: fakeGate,
      now: NOW,
    });
    expect(authzUpdates).toHaveLength(1);
    expect(authzUpdates[0]).toMatchObject({ consent_status: 'pending' });
    expect(authzUpdates[0]).not.toHaveProperty('revoked_at');
    expect(authzUpdates[0]).not.toHaveProperty('authorization_reference');
  });

  it('fails closed in findActiveDefaultAlgaPayConnection when no default mapping exists or default connection is unusable (S4)', async () => {
    const buildRoutingKnex = (params: {
      defaultMapping: Record<string, unknown> | undefined;
      connectionsById: Record<string, AlgapayConnectionRow>;
      fallbackReady?: AlgapayConnectionRow;
    }) => {
      const knexFn: any = (table: string) => {
        const filters: Record<string, unknown> = {};
        const builder: any = {
          where(arg: any, val?: any) {
            if (typeof arg === 'string') filters[arg] = val;
            else Object.assign(filters, arg);
            return builder;
          },
          whereNull() {
            return builder;
          },
          orderBy() {
            return builder;
          },
          async first() {
            if (table === 'algapay_merchant_mappings') return params.defaultMapping;
            if (table === 'algapay_connections') {
              if (typeof filters.connection_id === 'string') {
                return params.connectionsById[filters.connection_id];
              }
              return params.fallbackReady;
            }
            return undefined;
          },
        };
        return builder;
      };
      return knexFn;
    };

    const otherReadyConn = { ...makeConnection(), connection_id: 'conn-other-ready' };

    // 1. Default mapping exists but its connection is restricted -> MUST fail closed (null),
    //    never fall through to `conn-other-ready`!
    const restrictedDefault = { ...makeConnection(), connection_id: 'conn-default', status: 'restricted' as const };
    expect(
      await findActiveDefaultAlgaPayConnection(
        buildRoutingKnex({
          defaultMapping: { connection_id: 'conn-default', is_default: true, status: 'active', writer_generation: 1 },
          connectionsById: { 'conn-default': restrictedDefault, 'conn-other-ready': otherReadyConn },
          fallbackReady: otherReadyConn,
        }),
        'tenant-1',
      ),
    ).toBeNull();

    // 2. Default mapping exists but its connection is writer-fenced -> MUST fail closed (null)
    const fencedDefault: AlgapayConnectionRow = {
      ...makeConnection(),
      connection_id: 'conn-default',
      capabilities: {
        ...makeConnection().capabilities,
        writer_fenced: {
          reason: 'stale_writer_generation',
          detected_at: NOW.toISOString(),
          local_writer_generation: 1,
        },
      },
    };
    expect(
      await findActiveDefaultAlgaPayConnection(
        buildRoutingKnex({
          defaultMapping: { connection_id: 'conn-default', is_default: true, status: 'active', writer_generation: 1 },
          connectionsById: { 'conn-default': fencedDefault, 'conn-other-ready': otherReadyConn },
          fallbackReady: otherReadyConn,
        }),
        'tenant-1',
      ),
    ).toBeNull();

    // 3. Default mapping exists but connection requires snapshot repair -> MUST fail closed (null)
    const repairDefault: AlgapayConnectionRow = {
      ...makeConnection(),
      connection_id: 'conn-default',
      capabilities: {
        ...makeConnection().capabilities,
        sync: { repair_required: true },
      },
    };
    expect(
      await findActiveDefaultAlgaPayConnection(
        buildRoutingKnex({
          defaultMapping: { connection_id: 'conn-default', is_default: true, status: 'active', writer_generation: 1 },
          connectionsById: { 'conn-default': repairDefault, 'conn-other-ready': otherReadyConn },
          fallbackReady: otherReadyConn,
        }),
        'tenant-1',
      ),
    ).toBeNull();

    // 4. No active default mapping at all (even though a ready connection exists) -> MUST fail closed (null)
    expect(
      await findActiveDefaultAlgaPayConnection(
        buildRoutingKnex({
          defaultMapping: undefined,
          connectionsById: { 'conn-other-ready': otherReadyConn },
          fallbackReady: otherReadyConn,
        }),
        'tenant-1',
      ),
    ).toBeNull();

    // 5. Active default mapping pointing to a healthy ready connection -> returns that exact connection
    const healthyDefault = { ...makeConnection(), connection_id: 'conn-default' };
    const resolved = await findActiveDefaultAlgaPayConnection(
      buildRoutingKnex({
        defaultMapping: { connection_id: 'conn-default', is_default: true, status: 'active', writer_generation: 1 },
        connectionsById: { 'conn-default': healthyDefault, 'conn-other-ready': otherReadyConn },
        fallbackReady: otherReadyConn,
      }),
      'tenant-1',
    );
    expect(resolved?.connection_id).toBe('conn-default');
  });

  it('maintains strict CE independence (zero ee/ or @enterprise imports in all S13 modules)', () => {
    const repoRoot = path.resolve(__dirname, '../../../..');
    const s13Files = [
      'shared/lib/algapay/v1/autopayPolicy.ts',
      'packages/billing/src/services/algapay/authorizationHandlers.ts',
      'packages/billing/src/services/algapay/payerAutopayService.ts',
      'packages/client-portal/src/actions/client-portal-actions/clientAlgaPayActions.ts',
      'packages/client-portal/src/components/billing/AlgaPayPaymentMethodsPanel.tsx',
      'packages/clients/src/lib/algapayProfileHelper.ts',
      'packages/clients/src/actions/algapayBillingProfileActions.ts',
      'packages/clients/src/components/clients/AlgaPayBillingProfileAutopay.tsx',
    ];

    for (const rel of s13Files) {
      const content = readFileSync(path.join(repoRoot, rel), 'utf8');
      expect(content, `${rel} must not import @enterprise`).not.toMatch(/['"]@enterprise\//);
      expect(content, `${rel} must not import ee/`).not.toMatch(/['"](?:\.\.\/)+ee\//);
    }
  });

  it('revokeAlgaPayPayerConsent revokes all non-revoked rows across connections (older active + newer pending), invalidates cap approvals, and enqueues remote revoke for active reference', async () => {
    const connOld: AlgapayConnectionRow = {
      ...makeConnection(),
      connection_id: 'conn-old',
      status: 'offline',
    };
    const connNew: AlgapayConnectionRow = {
      ...makeConnection(),
      connection_id: 'conn-new',
      status: 'ready',
    };
    const authzRows: AlgapayBillingProfileAuthorizationRow[] = [
      makeProfileAuthz({
        connection_id: 'conn-old',
        authorization_reference: 'authz_old_active',
        consent_status: 'active',
        updated_at: new Date('2027-01-05T00:00:00.000Z'),
      }),
      makeProfileAuthz({
        connection_id: 'conn-new',
        authorization_reference: null,
        method: null,
        masked_label: null,
        consent_status: 'pending',
        next_attempt_at: null,
        authorized_at: null,
        updated_at: new Date('2027-01-12T00:00:00.000Z'),
      }),
    ];

    const capApprovalUpdates: Array<{ filters: Record<string, unknown>; patch: Record<string, unknown> }> = [];
    const outboxRows: Array<Record<string, unknown>> = [];

    const makeBuilder = (table: string) => {
      const filters: Record<string, unknown> = {};
      const builder: any = {
        where(arg: any, val?: any) {
          if (typeof arg === 'string') filters[arg] = val;
          else Object.assign(filters, arg);
          return builder;
        },
        orderBy() {
          return builder;
        },
        forUpdate() {
          if (table === 'algapay_billing_profile_authorizations') {
            return Promise.resolve(
              authzRows.filter(
                (r) =>
                  (!filters.billing_profile_id || r.billing_profile_id === filters.billing_profile_id) &&
                  (!filters.client_id || r.client_id === filters.client_id),
              ),
            );
          }
          return builder;
        },
        async first() {
          if (table === 'client_billing_profiles') {
            return { billing_profile_id: 'bp-1', name: 'Main', is_default: true };
          }
          if (table === 'algapay_merchant_mappings') {
            return { connection_id: 'conn-new', is_default: true, status: 'active', writer_generation: 1 };
          }
          if (table === 'algapay_connections') {
            if (filters.connection_id === 'conn-new') return connNew;
            if (filters.connection_id === 'conn-old') return connOld;
          }
          if (table === 'default_billing_settings') {
            return { default_currency_code: 'USD' };
          }
          if (table === 'algapay_command_outbox') {
            return outboxRows.find(
              (r) =>
                r.connection_id === filters.connection_id &&
                r.idempotency_key === filters.idempotency_key,
            );
          }
          return undefined;
        },
        update(patch: Record<string, unknown>) {
          if (table === 'algapay_billing_profile_authorizations') {
            const matched = authzRows.filter(
              (r) =>
                r.connection_id === filters.connection_id &&
                r.billing_profile_id === filters.billing_profile_id,
            );
            const updated = matched.map((r) => {
              Object.assign(r, patch);
              return { ...r };
            });
            return { returning: async () => updated };
          }
          if (table === 'algapay_invoice_cap_approvals') {
            capApprovalUpdates.push({ filters: { ...filters }, patch });
            return Promise.resolve(1);
          }
          return Promise.resolve(1);
        },
        insert(row: Record<string, unknown>) {
          if (table === 'algapay_command_outbox') {
            const inserted = { command_id: `cmd-${outboxRows.length + 1}`, ...row };
            outboxRows.push(inserted);
            return {
              onConflict: () => ({
                ignore: () => ({ returning: async () => [inserted] }),
              }),
            };
          }
          return { returning: async () => [row] };
        },
      };
      return builder;
    };

    const knex: any = (table: string) => makeBuilder(table);
    knex.raw = async () => ({ rows: [{ exists: false }] });
    knex.transaction = async (cb: any) => {
      const trx: any = (table: string) => makeBuilder(table);
      trx.raw = knex.raw;
      trx.commit = vi.fn();
      trx.rollback = vi.fn();
      return cb(trx);
    };

    const view = await revokeAlgaPayPayerConsent({
      knex,
      tenant: 'tenant-1',
      clientId: 'client-1',
      billingProfileId: 'bp-1',
      actorUserId: 'payer-1',
      reason: 'Stopping autopay across connections',
      now: NOW,
    });

    expect(view.consentStatus).toBe('revoked');
    expect(authzRows.every((r) => r.consent_status === 'revoked')).toBe(true);
    expect(authzRows.find((r) => r.connection_id === 'conn-old')?.next_attempt_at).toBeNull();
    expect(capApprovalUpdates.map((u) => u.filters.connection_id).sort()).toEqual(['conn-new', 'conn-old']);
    expect(outboxRows).toHaveLength(1);
    expect(outboxRows[0]).toMatchObject({
      connection_id: 'conn-old',
      operation: ALGAPAY_OPERATION_AUTHORIZATION_REVOKE,
      idempotency_key: buildAlgaPayAuthorizationRevokeIdempotencyKey('bp-1', 'authz_old_active'),
    });
  });

  it('approveAlgaPayAboveCapInvoice rejects without mutating approvals when no cap is set or balanceDue <= cap, and succeeds when balanceDue > cap', async () => {
    const runApproval = async (opts: {
      balanceDueMinor: number;
      maxAmountMinor: number | null;
      expectedAmountMinor?: number;
      expectedRevision?: number;
      delegationOverrides?: Partial<AlgapayInvoiceDelegationRow>;
    }) => {
      const capMutations: Array<{ kind: 'update' | 'insert'; payload: Record<string, unknown> }> = [];
      const makeBuilder = (table: string) => {
        const builder: any = {
          where() {
            return builder;
          },
          whereIn() { return builder; },
          whereRaw() { return builder; },
          select() { return builder; },
          whereNot() { return builder; },
          forUpdate() {
            return builder;
          },
          sum() {
            return builder;
          },
          async first() {
            if (table === 'invoices') {
              return {
                invoice_id: 'inv-1',
                client_id: 'client-1',
                billing_profile_id: 'bp-1',
                status: 'sent',
                finalized_at: '2027-01-01T00:00:00.000Z',
                invoice_type: 'standard',
                total_amount: opts.balanceDueMinor,
                credit_applied: 0,
                currency_code: 'USD',
              };
            }
            if (table === 'invoice_payments') {
              return { total: 0 };
            }
            if (table === 'algapay_invoice_delegations') {
              return makeDelegation({
                revision: 2,
                effective_amount_minor: opts.balanceDueMinor,
                ...(opts.delegationOverrides ?? {}),
              });
            }
            if (table === 'algapay_billing_profile_authorizations') {
              return makeProfileAuthz({
                consent_status: 'active',
                max_amount_minor: opts.maxAmountMinor,
                currency_code: 'USD',
              });
            }
            return undefined;
          },
          async update(patch: Record<string, unknown>) {
            if (table === 'algapay_invoice_cap_approvals') {
              capMutations.push({ kind: 'update', payload: patch });
            }
            return 1;
          },
          insert(row: Record<string, unknown>) {
            if (table === 'algapay_invoice_cap_approvals') {
              capMutations.push({ kind: 'insert', payload: row });
              return {
                returning: async () => [
                  {
                    approval_id: 'appr-created-1',
                    ...row,
                  },
                ],
              };
            }
            return { returning: async () => [row] };
          },
        };
        return builder;
      };

      const knex: any = (table: string) => makeBuilder(table);
      knex.transaction = async (cb: any) => {
        const trx: any = (table: string) => makeBuilder(table);
        trx.commit = vi.fn();
        trx.rollback = vi.fn();
        return cb(trx);
      };

      return {
        capMutations,
        exec: () =>
          approveAlgaPayAboveCapInvoice({
            knex,
            tenant: 'tenant-1',
            clientId: 'client-1',
            invoiceId: 'inv-1',
            expectedAmountMinor: opts.expectedAmountMinor ?? opts.balanceDueMinor,
            expectedRevision: opts.expectedRevision ?? 2,
            expectedCurrencyCode: 'USD',
            actorUserId: 'user-1',
            permittedProfileIds: null,
            now: NOW,
          }),
      };
    };

    const stalePresentation = await runApproval({
      balanceDueMinor: 75_000, maxAmountMinor: 50_000,
      expectedAmountMinor: 60_000, expectedRevision: 1,
    });
    await expect(stalePresentation.exec()).rejects.toThrow(/Refresh the invoice/);
    expect(stalePresentation.capMutations).toHaveLength(0);
    const unknownEffective = await runApproval({
      balanceDueMinor: 75_000, maxAmountMinor: 50_000,
      delegationOverrides: { effective_amount_minor: null },
    });
    await expect(unknownEffective.exec()).rejects.toThrow(/Refresh the invoice/);
    expect(unknownEffective.capMutations).toHaveLength(0);

    // 1. No cap configured -> rejected with cap_not_applicable, zero DB mutations
    const noCap = await runApproval({ balanceDueMinor: 75_000, maxAmountMinor: null });
    await expect(noCap.exec()).rejects.toSatisfy(
      (err: unknown) => err instanceof AlgaPayPayerServiceError && err.code === 'cap_not_applicable',
    );
    expect(noCap.capMutations).toHaveLength(0);

    // 2. Balance strictly below cap -> rejected with cap_not_applicable, zero DB mutations
    const belowCap = await runApproval({ balanceDueMinor: 40_000, maxAmountMinor: 50_000 });
    await expect(belowCap.exec()).rejects.toSatisfy(
      (err: unknown) => err instanceof AlgaPayPayerServiceError && err.code === 'cap_not_applicable',
    );
    expect(belowCap.capMutations).toHaveLength(0);

    // 3. Balance equal to cap -> rejected with cap_not_applicable, zero DB mutations
    const equalCap = await runApproval({ balanceDueMinor: 50_000, maxAmountMinor: 50_000 });
    await expect(equalCap.exec()).rejects.toSatisfy(
      (err: unknown) => err instanceof AlgaPayPayerServiceError && err.code === 'cap_not_applicable',
    );
    expect(equalCap.capMutations).toHaveLength(0);

    // 4. Balance strictly above cap -> supersedes stale approvals and records new approval
    const aboveCap = await runApproval({ balanceDueMinor: 75_000, maxAmountMinor: 50_000 });
    const created = await aboveCap.exec();
    expect(created).toMatchObject({
      approvalId: 'appr-created-1',
      invoiceId: 'inv-1',
      approvedRevision: 2,
      approvedAmountMinor: 75_000,
      currencyCode: 'USD',
    });
    expect(aboveCap.capMutations.map((m) => m.kind)).toEqual(['update', 'insert']);

    // 5. T023: pending in-flight payment or pending balance amendment rejects approval
    const pendingPayment = await runApproval({
      balanceDueMinor: 75_000,
      maxAmountMinor: 50_000,
      delegationOverrides: {
        coordination_state: {
          pending_payment: {
            payment_id: 'pay_other',
            transaction_id: 'txn_other',
            amount_minor: 75_000,
            currency: 'USD',
            method: 'ach_debit',
            started_at: NOW.toISOString(),
          },
        },
      },
    });
    await expect(pendingPayment.exec()).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof AlgaPayPayerServiceError && err.code === 'invoice_not_eligible',
    );
    expect(pendingPayment.capMutations).toHaveLength(0);

    const pendingBalanceDrift = await runApproval({
      balanceDueMinor: 75_000,
      maxAmountMinor: 50_000,
      delegationOverrides: {
        pending_amount_minor: 65_000,
        coordination_state: { pending_action: 'amend_pending' },
      },
    });
    await expect(pendingBalanceDrift.exec()).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof AlgaPayPayerServiceError && err.code === 'invoice_not_eligible',
    );
    expect(pendingBalanceDrift.capMutations).toHaveLength(0);
  });
});
