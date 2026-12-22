import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  ALGAPAY_V1_FIXTURES,
  ConnectionCurrentSchema,
  CreatePaymentRequestRequestSchema,
  FeeScheduleSchema,
  RevokeConnectionResponseSchema,
  HostedUrlSchema,
  loadAlgaPayV1Fixtures,
} from '../index';

function collectSourceFiles(dir: string): string[] {
  const entries = readdirSync(dir);
  const files: string[] = [];
  for (const entry of entries) {
    if (entry === '__tests__') continue;
    const full = path.join(dir, entry);
    if (statSync(full).isDirectory()) {
      files.push(...collectSourceFiles(full));
    } else if (entry.endsWith('.ts')) {
      files.push(full);
    }
  }
  return files;
}

describe('AlgaPay v1 frozen fixtures and schemas', () => {
  it('fee_schedule follows the contract: example, explicit zeros, bounds, strictness, optional and nullable', () => {
    const example = {
      version: 'v1-demo-2', reference: 'fees_demo_2', currency: 'USD', effective_at: '2026-12-13T00:00:00Z',
      card: { percentage_basis_points: 290, fixed_amount: 30 }, ach_debit: { flat_amount: 100 },
      return_fee: 500, dispute_fee: 1500,
    };
    expect(FeeScheduleSchema.parse(example)).toEqual(example);
    expect(FeeScheduleSchema.safeParse({ ...example, card: { percentage_basis_points: 0, fixed_amount: 0 }, ach_debit: { flat_amount: 0 }, return_fee: 0, dispute_fee: 0 }).success).toBe(true);
    expect(FeeScheduleSchema.safeParse({ ...example, card: { percentage_basis_points: 10_000, fixed_amount: 0 } }).success).toBe(true);
    for (const bad of [
      { ...example, card: { percentage_basis_points: 10_001, fixed_amount: 30 } },
      { ...example, card: { percentage_basis_points: 2.5, fixed_amount: 30 } },
      { ...example, return_fee: -1 },
      { ...example, dispute_fee: 1.5 },
      { ...example, currency: 'usd' },
      { ...example, version: '' },
      { ...example, version: 'v'.repeat(65) },
      { ...example, reference: 'r'.repeat(129) },
      { ...example, effective_at: 'yesterday' },
      { ...example, extra: 1 },
    ]) expect(FeeScheduleSchema.safeParse(bad).success).toBe(false);
    const cur = ALGAPAY_V1_FIXTURES.connections.currentResponse;
    const { fee_schedule: _omit, ...omitted } = cur;
    expect(ConnectionCurrentSchema.safeParse(omitted).success).toBe(true);
    expect(ConnectionCurrentSchema.safeParse({ ...cur, fee_schedule: null }).success).toBe(true);
    expect(ConnectionCurrentSchema.safeParse({ ...cur, fee_schedule: example }).success).toBe(true);
  });

  it('revoke response is {connection}, strict, and a missing revoked_at is schema-valid but unconfirmable', () => {
    const r = ALGAPAY_V1_FIXTURES.connections.revokeResponse;
    expect(RevokeConnectionResponseSchema.safeParse({ ...r, extra: 1 }).success).toBe(false);
    expect(RevokeConnectionResponseSchema.safeParse({}).success).toBe(false);
    expect(RevokeConnectionResponseSchema.safeParse({ connection: { ...r.connection, revoked_at: null } }).success).toBe(true);
  });

  it('has a revoke confirmation, an already-revoked replay with the original revoked_at, and negative samples', () => {
    const c = ALGAPAY_V1_FIXTURES.connections;
    expect(c.revokeResponse.connection).toMatchObject({ status: 'revoked' });
    expect(c.revokeResponse.connection.revoked_at).toBeTruthy();
    expect(c.revokeAlreadyRevokedResponse.connection.revoked_at).toBe(c.revokeResponse.connection.revoked_at);
    expect(c.revokeNotRevokedResponse.connection.status).toBe('active');
    expect(c.revokeMismatchedConnectionResponse.connection.connection_id).not.toBe(
      c.revokeResponse.connection.connection_id,
    );
  });

  it('validates every fixture file through strict Zod v4 schemas', () => {
    const manifest = loadAlgaPayV1Fixtures();
    expect(manifest).toEqual(ALGAPAY_V1_FIXTURES);
  });

  it('includes the exact synthetic sandbox invoice example from CONTRACT.md', () => {
    expect(ALGAPAY_V1_FIXTURES.paymentRequests.createSandboxInvoiceRequest).toEqual({
      external_reference: 'demo-invoice',
      revision: 1,
      customer_reference: 'demo-profile',
      display_reference: 'Demo',
      amount: 345000,
      currency: 'USD',
      due_date: '2027-01-15',
      time_zone: 'America/New_York',
      allowed_methods: ['ach_debit', 'card'],
      collection: {
        mode: 'manual',
        authority_until: '2027-01-02T12:00:00Z',
      },
      delivery: {
        original: 'psa',
        reminders: 'algapay',
        receipts: 'algapay',
      },
    });
  });

  it('rejects structured line_items and PII/credentials in hosted URLs', () => {
    const withLineItems = {
      ...ALGAPAY_V1_FIXTURES.paymentRequests.createSandboxInvoiceRequest,
      line_items: [{ description: 'Managed workstations', quantity: 10, unit_price: 34500 }],
    };
    expect(CreatePaymentRequestRequestSchema.safeParse(withLineItems).success).toBe(false);

    expect(HostedUrlSchema.safeParse('https://sandbox.pay.algapay.com/r/prtok_12345').success).toBe(true);
    expect(HostedUrlSchema.safeParse('https://user:pass@sandbox.pay.algapay.com/r/prtok_12345').success).toBe(false);
    expect(HostedUrlSchema.safeParse('https://sandbox.pay.algapay.com/r/prtok_12345?email=ap@acme.example').success).toBe(false);
    expect(HostedUrlSchema.safeParse('https://sandbox.pay.algapay.com/r/prtok_12345?api_key=secret').success).toBe(false);
  });

  it('covers every event family and unknown financial schema version', () => {
    const eventTypes = new Set<string>(Object.values(ALGAPAY_V1_FIXTURES.events.families).map((e) => e.type));
    for (const requiredType of [
      'connection.updated',
      'connection.capability_changed',
      'connection.revoked',
      'connection.writer_rotated',
      'payment_request.created',
      'payment_request.amended',
      'payment_request.authority_renewed',
      'payment_request.authority_expired',
      'payment_request.withdrawn',
      'collection.confirmation_requested',
      'collection.confirmation_resolved',
      'delivery.sent',
      'delivery.delivered',
      'delivery.bounced',
      'delivery.delayed',
      'authorization.created',
      'authorization.revoked',
      'payment.processing',
      'payment.succeeded',
      'payment.failed',
      'payment.returned',
      'refund.succeeded',
      'refund.failed',
      'dispute.opened',
      'dispute.resolved',
      'payout.paid',
      'payout.failed',
    ]) {
      expect(eventTypes.has(requiredType)).toBe(true);
    }

    expect(ALGAPAY_V1_FIXTURES.events.unknownFinancialSchemaVersion.schema_version).toBe('2.0');
  });

  it('covers every error status/code from CONTRACT.md with current_state on 409 conflicts', () => {
    const { errors } = ALGAPAY_V1_FIXTURES;
    expect(errors.badRequest400.status).toBe(400);
    expect(errors.validation422.status).toBe(422);
    expect(errors.unauthorized401InvalidCredentials.status).toBe(401);
    expect(errors.unauthorized401TokenExpired.status).toBe(401);
    expect(errors.forbidden403MissingGrant.status).toBe(403);
    expect(errors.forbidden403CapabilityDisabled.status).toBe(403);
    expect(errors.forbidden403ConnectionRevoked.status).toBe(403);
    expect(errors.forbidden403StaleWriterGeneration.status).toBe(403);
    expect(errors.notFound404.status).toBe(404);
    expect(errors.gone410CursorExpired.status).toBe(410);
    expect(errors.rateLimited429DeltaSeconds.headers['Retry-After']).toBe('2');
    expect(errors.rateLimited429HttpDate.headers['Retry-After']).toContain('GMT');
    expect(errors.serverError500.status).toBe(500);
    expect(errors.badGateway502.status).toBe(502);
    expect(errors.serviceUnavailable503.status).toBe(503);
    expect(errors.gatewayTimeout504.status).toBe(504);

    for (const conflictKey of [
      'conflict409StaleRevision',
      'conflict409IdempotencyMismatch',
      'conflict409ActiveCollectionAttempt',
      'conflict409AuthorityExpired',
      'conflict409ConfirmationConflict',
    ] as const) {
      expect(errors[conflictKey].status).toBe(409);
      expect(errors[conflictKey].body.error.current_state).toBeDefined();
    }
  });

  it('contains zero EE imports inside shared/lib/algapay', () => {
    const algapayDir = path.resolve(__dirname, '..');
    const files = collectSourceFiles(algapayDir);
    expect(files.length).toBeGreaterThan(0);

    const forbidden = /(?:from|import)\s+['"](?:@enterprise|@ee|.*\/ee\/|ee\/)/;
    for (const file of files) {
      const content = readFileSync(file, 'utf8');
      expect(content, `Unexpected EE import in ${file}`).not.toMatch(forbidden);
    }
  });
});
