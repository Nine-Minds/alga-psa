import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  AlgaPayAuthError, AlgaPayConflictError, AlgaPayNotFoundError, AlgaPayTransportError, type PaymentRequest,
} from '@alga-psa/shared/lib/algapay';
import { closeRepaymentRequest } from '../../src/services/algapay/repaymentRequestClosure';
import { deriveAlgaPayCustomerRef, deriveAlgaPayInvoiceExternalRef } from '../../src/services/algapay/publishPolicy';

const db = vi.hoisted(() => ({ delegation: null as any, releases: [] as any[] }));
vi.mock('@alga-psa/db', async original => ({
  ...await original<object>(),
  algapayTables: () => ({
    invoiceDelegations: () => ({ where: () => ({ forUpdate: () => ({ first: async () => db.delegation }) }) }),
    commandOutbox: () => ({ where: async () => db.releases }),
  }),
}));

const config = { environment: 'sandbox', installationId: 'installation' } as const;
const adjustment = {
  adjustment_id: 'adjustment', source_invoice_id: 'invoice', billing_profile_id: 'profile',
  client_id: 'client', currency_code: 'USD',
} as any;

function request(overrides: Partial<PaymentRequest> = {}): PaymentRequest {
  return {
    request_id: 'request', revision: 2, currency: 'USD', state: 'partially_paid',
    amount: 50000, amount_paid: 30000, amount_remaining: 20000, active_attempt_id: null,
    external_reference: deriveAlgaPayInvoiceExternalRef(config, 'tenant', 'invoice'),
    customer_reference: deriveAlgaPayCustomerRef(config, 'tenant', { billingProfileId: 'profile', clientId: 'client' }),
    collection: { authority_until: '2027-01-02T00:00:00.000Z' }, hosted_url: 'https://pay.example.test/x',
    ...overrides,
  } as PaymentRequest;
}
const withdrawn = () => request({ state: 'withdrawn', revision: 3, amount_remaining: 0 });

function context(grants = ['payment_requests:read', 'payment_requests:write']) {
  const client = {
    getPaymentRequest: vi.fn(async () => request()),
    withdrawPaymentRequest: vi.fn(async () => withdrawn()),
  };
  const tx = {
    knexTx: {},
    getLiveInvoiceState: vi.fn(),
    findCommandById: vi.fn(async () => ({ status: 'in_flight' })),
    updateDelegationReconciliation: vi.fn(async (_t, _c, _d, patch) => { Object.assign(db.delegation, patch); }),
    listActiveAttemptReservationsByDelegation: vi.fn(async () => [] as unknown[]),
  };
  const ctx = {
    tenant: 'tenant', connectionId: 'connection', referenceConfig: config,
    command: { command_id: 'command', idempotency_key: 'leg' },
    route: { writerGeneration: 1, connection: { grants: { granted: grants } }, delegation: { ...db.delegation } },
    store: { connectionTransaction: async (_t: string, _c: string, fn: (value: typeof tx) => unknown) => fn(tx) },
    client, clock: () => new Date('2027-01-01T00:00:00.000Z'),
  } as any;
  return { ctx, client, tx, close: () => closeRepaymentRequest(ctx, adjustment, 'invoice') };
}

const deferred = (errorCode: string, delayMs = 60_000) => ({ outcome: 'defer', errorCode, delayMs });

describe('closeRepaymentRequest', () => {
  beforeEach(() => {
    db.releases = [];
    db.delegation = {
      delegation_id: 'delegation', invoice_id: 'invoice', remote_request_id: 'request', revision: 2,
      coordination_state: null, pending_amount_minor: null, effective_amount_minor: 20000,
    };
  });

  it('holds, withdraws with a revision-scoped key and saves the verified state', async () => {
    const { client, tx, close } = context();
    await expect(close()).resolves.toBeNull();
    expect(tx.updateDelegationReconciliation.mock.calls[0][3]).toMatchObject({
      hosted_url: null,
      coordination_state: { repayment_hold_adjustment_id: 'adjustment', pending_local_change_version: 1 },
    });
    expect(tx.updateDelegationReconciliation.mock.invocationCallOrder[0])
      .toBeLessThan(client.withdrawPaymentRequest.mock.invocationCallOrder[0]);
    expect(client.withdrawPaymentRequest).toHaveBeenCalledWith('request', { reason: 'repayment_collection_hold' }, {
      ifMatch: 2, idempotencyKey: 'leg:close:2', writerGeneration: 1,
    });
    expect(db.delegation.coordination_state.repayment_remote_status).toMatchObject({
      adjustment_id: 'adjustment', state: 'withdrawn', amount_remaining: 0,
    });
  });

  it('leaves an earlier repayment hold in place', async () => {
    db.delegation.coordination_state = { repayment_hold_adjustment_id: 'earlier' };
    const { close } = context();
    await expect(close()).resolves.toBeNull();
    expect(db.delegation.coordination_state.repayment_hold_adjustment_id).toBe('earlier');
  });

  it.each(['paid', 'withdrawn'] as const)('continues without withdrawing a settled %s request', async state => {
    const { client, close } = context();
    client.getPaymentRequest.mockResolvedValue(request({ state, amount_remaining: 0 }));
    await expect(close()).resolves.toBeNull();
    expect(client.withdrawPaymentRequest).not.toHaveBeenCalled();
  });

  it('checks both grants before any remote read', async () => {
    for (const grants of [['payment_requests:read'], ['payment_requests:write']]) {
      const { client, close } = context(grants);
      await expect(close()).resolves.toEqual(deferred('repayment_close_not_permitted'));
      expect(client.getPaymentRequest).not.toHaveBeenCalled();
    }
  });

  it.each([
    { request_id: 'other' }, { revision: 1 }, { currency: 'EUR' },
    { external_reference: 'other' }, { customer_reference: 'other' },
  ])('never holds or withdraws on a mismatch %o', async mismatch => {
    const { client, tx, close } = context();
    client.getPaymentRequest.mockResolvedValue(request(mismatch as Partial<PaymentRequest>));
    await expect(close()).resolves.toEqual(deferred('repayment_request_mismatch'));
    expect(tx.updateDelegationReconciliation).not.toHaveBeenCalled();
    expect(client.withdrawPaymentRequest).not.toHaveBeenCalled();
  });

  it.each(['attempt', 'collection_pending', 'reservation'] as const)('waits for a payment in progress (%s)', async kind => {
    const { client, tx, close } = context();
    if (kind === 'attempt') client.getPaymentRequest.mockResolvedValue(request({ active_attempt_id: 'attempt' }));
    if (kind === 'collection_pending') client.getPaymentRequest.mockResolvedValue(request({ state: 'collection_pending' }));
    if (kind === 'reservation') tx.listActiveAttemptReservationsByDelegation.mockResolvedValue([{}]);
    await expect(close()).resolves.toEqual(deferred('repayment_waiting_active_payment'));
    expect(client.withdrawPaymentRequest).not.toHaveBeenCalled();
    expect(db.delegation.coordination_state.repayment_remote_status).toBeTruthy();
  });

  it.each([
    ['active_collection_attempt', deferred('repayment_waiting_active_payment')],
    ['revision_conflict', deferred('repayment_closing_request', 0)],
    ['conflict', deferred('repayment_closing_request')],
  ] as const)('defers rather than parks on a %s withdrawal conflict', async (code, expected) => {
    const { client, close } = context();
    client.withdrawPaymentRequest.mockRejectedValue(new AlgaPayConflictError({ code, message: 'conflict' }));
    await expect(close()).resolves.toEqual(expected);
  });

  it('reports a refused withdrawal and leaves transient failures to backoff', async () => {
    const refused = context();
    refused.client.withdrawPaymentRequest.mockRejectedValue(
      new AlgaPayAuthError({ status: 403, code: 'missing_grant', message: 'no' }));
    await expect(refused.close()).resolves.toEqual(deferred('repayment_close_not_permitted'));

    const missing = context();
    missing.client.getPaymentRequest.mockRejectedValue(new AlgaPayNotFoundError({ message: 'gone' }));
    await expect(missing.close()).resolves.toEqual(deferred('repayment_request_mismatch'));

    const lost = context();
    lost.client.withdrawPaymentRequest.mockRejectedValue(new AlgaPayTransportError({ message: 'reset' }));
    await expect(lost.close()).rejects.toBeInstanceOf(AlgaPayTransportError);
  });

  it('does not continue until the withdrawal is verified closed', async () => {
    const { client, close } = context();
    client.withdrawPaymentRequest.mockResolvedValue(request({ state: 'partially_paid' }));
    await expect(close()).resolves.toEqual(deferred('repayment_closing_request'));
  });

  it.each([
    [{ status: 'pending', payload: {} }, 'repayment_closing_request'],
    [{ status: 'failed', payload: { body: {} } }, 'repayment_release_unresolved'],
  ])('waits behind a release that may still have issued a request', async (release, code) => {
    db.releases = [release];
    const { client, close } = context();
    await expect(close()).resolves.toEqual(deferred(code));
    expect(client.withdrawPaymentRequest).not.toHaveBeenCalled();
  });
});
