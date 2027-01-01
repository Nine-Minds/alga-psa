import { z } from 'zod';
import type { ControlRegistry } from '@alga-psa/emulator-host';
import { ControlError } from '@alga-psa/emulator-host';
import {
  AlgaPayErrorCodeSchema,
  AlgaPayGrantSchema,
  PaymentMethodTypeSchema,
} from '@alga-psa/shared/lib/algapay';
import { AlgaPayWireError } from './core';
import type { AlgaPayEmulatorCore, SeedConnectionInput } from './core';

type ApproveOnboardingInput = Parameters<AlgaPayEmulatorCore['approveOnboarding']>[0];
type AbandonOnboardingInput = Parameters<AlgaPayEmulatorCore['abandonOnboarding']>[0];
type StartGuestCheckoutInput = Parameters<AlgaPayEmulatorCore['startGuestCheckout']>[0];
type RequestConfirmationInput = Parameters<AlgaPayEmulatorCore['requestAutomaticConfirmation']>[0];
type CompletePayerAuthorizationInput = Parameters<AlgaPayEmulatorCore['completePayerAuthorization']>[0];
type RevokeAuthorizationByControlInput = Parameters<AlgaPayEmulatorCore['revokeAuthorizationByControl']>[0];
type ReturnPaymentInput = Parameters<AlgaPayEmulatorCore['returnPayment']>[0];
type EmitPayoutInput = Parameters<AlgaPayEmulatorCore['emitPayout']>[0];
type EmitDeliveryFeedbackInput = Parameters<AlgaPayEmulatorCore['emitDeliveryFeedback']>[0];
type UnknownSchemaEventInput = Parameters<AlgaPayEmulatorCore['emitUnknownSchemaVersionEvent']>[0];
type LostResponseInput = Parameters<AlgaPayEmulatorCore['armLostResponse']>[0];
type OperationFaultInput = Parameters<AlgaPayEmulatorCore['armOperationFault']>[0];
type RevokeAnomalyInput = Parameters<AlgaPayEmulatorCore['armRevokeAnomaly']>[0];
type EventAnomalyInput = Parameters<AlgaPayEmulatorCore['armEventAnomaly']>[0];

async function control<T>(fn: () => T | Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (error) {
    if (error instanceof AlgaPayWireError) {
      throw new ControlError(error.status, error.message);
    }
    throw error;
  }
}

function mask(value: string): string {
  return value.length <= 10 ? '••••' : `${value.slice(0, 8)}…${value.slice(-4)}`;
}

const CapabilitiesPatchSchema = z.object({
  ach_debit: z.boolean().optional(),
  card: z.boolean().optional(),
  autopay: z.boolean().optional(),
  delegated_delivery: z.boolean().optional(),
  pdf_transfer: z.boolean().optional(),
  refunds: z.boolean().optional(),
});

const MerchantPatchSchema = z.object({
  merchant_id: z.string().min(1).optional(),
  display_name: z.string().min(1).optional(),
  country: z.string().length(2).optional(),
  supported_currencies: z.array(z.string().length(3)).min(1).optional(),
});

export function register(reg: ControlRegistry, core: AlgaPayEmulatorCore): void {
  // ── Seeders ──────────────────────────────────────────────────────────────

  reg.seeder({
    name: 'connection',
    description: 'Seed an active AlgaPay sandbox connection and bearer/refresh credentials',
    params: z.object({
      connection_id: z.string().min(1).optional(),
      installation_reference: z.string().min(1).optional(),
      tenant_reference: z.string().min(1).optional(),
      merchant: MerchantPatchSchema.optional(),
      status: z.enum(['active', 'pending_verification', 'restricted', 'revoked']).optional(),
      verification_state: z.enum(['unverified', 'pending', 'verified', 'restricted', 'rejected']).optional(),
      pending_requirements: z.array(z.string().min(1)).optional(),
      grants: z.array(AlgaPayGrantSchema).optional(),
      enabled_capabilities: CapabilitiesPatchSchema.optional(),
      writer_generation: z.number().int().positive().optional(),
      access_token: z.string().min(1).optional(),
      refresh_token: z.string().min(1).optional(),
    }),
    run: (input) => control(() => core.seedConnection(input as SeedConnectionInput)),
  });

  reg.seeder({
    name: 'fixture-dataset',
    description: 'Seed the canonical v1 sandbox connection, demo-profile customer, and demo-invoice payment request from shared fixtures',
    params: z.object({}),
    run: () => control(() => core.seedFixtureDataset()),
  });

  // ── Connection & Onboarding Actions ──────────────────────────────────────

  reg.action({
    name: 'approve-onboarding',
    description: 'Simulate merchant administrator approval of a pending onboarding flow',
    params: z.object({
      onboardingId: z.string().min(1).optional(),
      pollHandle: z.string().min(1).optional(),
      merchant: MerchantPatchSchema.optional(),
      grants: z.array(AlgaPayGrantSchema).optional(),
      enabledCapabilities: CapabilitiesPatchSchema.optional(),
    }),
    run: (input) => control(() => ({ onboarding: core.approveOnboarding(input as ApproveOnboardingInput) })),
  });

  reg.action({
    name: 'abandon-onboarding',
    description: 'Mark a pending onboarding flow as abandoned so exchange returns 409 and caller must restart',
    params: z.object({
      onboardingId: z.string().min(1).optional(),
      pollHandle: z.string().min(1).optional(),
    }),
    run: (input) => control(() => ({ onboarding: core.abandonOnboarding(input as AbandonOnboardingInput) })),
  });

  reg.action({
    name: 'resolve-hosted-verification',
    description: 'Resolve a submitted sandbox provider review without re-approving the connection',
    params: z.object({
      onboardingId: z.string().min(1),
      decision: z.enum(['ready', 'restricted']),
    }),
    run: ({ onboardingId, decision }) => control(() => {
      const record = core.onboardings.get(onboardingId);
      if (core.environment !== 'sandbox' || record?.hosted?.verification !== 'review') {
        throw new ControlError(409, 'No sandbox provider review is pending.');
      }
      core.setHostedVerification(record, decision);
      return { verification: record.hosted.verification };
    }),
  });

  reg.action({
    name: 'revoke-connection',
    description: 'Revoke a connection immediately (blocks writes, preserves financial history, emits connection.revoked)',
    params: z.object({
      connectionId: z.string().min(1),
      reason: z.string().min(1).optional(),
    }),
    run: ({ connectionId, reason }) =>
      control(() => ({ connection: core.revokeConnectionByControl(connectionId, reason) })),
  });

  reg.action({
    name: 'set-fee-schedule',
    description: 'Change the connection fee rates (minor units; card percentage in basis points). Applies to the advertised schedule and later charges',
    params: z.object({
      connectionId: z.string().min(1),
      cardPercentageBasisPoints: z.number().int().min(0).max(10_000).optional(),
      cardFixedAmount: z.number().int().min(0).optional(),
      achFlatAmount: z.number().int().min(0).optional(),
      returnFee: z.number().int().min(0).optional(),
      disputeFee: z.number().int().min(0).optional(),
    }),
    run: ({ connectionId, cardPercentageBasisPoints, cardFixedAmount, achFlatAmount, returnFee, disputeFee }) =>
      control(() => ({
        connection: core.setFeeSchedule(connectionId, {
          ...(cardPercentageBasisPoints !== undefined && { card_percentage_basis_points: cardPercentageBasisPoints }),
          ...(cardFixedAmount !== undefined && { card_fixed_amount: cardFixedAmount }),
          ...(achFlatAmount !== undefined && { ach_flat_amount: achFlatAmount }),
          ...(returnFee !== undefined && { return_fee: returnFee }),
          ...(disputeFee !== undefined && { dispute_fee: disputeFee }),
        }),
      })),
  });

  reg.action({
    name: 'rotate-writer-generation',
    description: 'Advance writer_generation for a connection so prior writer copies are fenced with 403',
    params: z.object({
      connectionId: z.string().min(1),
      installationReference: z.string().min(1).optional(),
    }),
    run: ({ connectionId, installationReference }) =>
      control(() => core.rotateWriterGeneration(connectionId, installationReference)),
  });

  // ── Checkout, Confirmation & Payment Lifecycle Actions ───────────────────

  reg.action({
    name: 'start-guest-checkout',
    description: 'Start an exclusive guest checkout attempt on a payment request (enforces authority_until and serialization)',
    params: z.object({
      connectionId: z.string().min(1),
      requestId: z.string().min(1),
      method: PaymentMethodTypeSchema.optional(),
      amount: z.number().int().positive().optional(),
    }),
    run: (input) => control(() => core.startGuestCheckout(input as StartGuestCheckoutInput)),
  });

  reg.action({
    name: 'complete-collection-attempt',
    description: 'Complete an in-flight guest or automatic collection attempt (succeeds even after authority expiry)',
    params: z.object({
      connectionId: z.string().min(1),
      attemptId: z.string().min(1),
    }),
    run: ({ connectionId, attemptId }) =>
      control(() => core.completeCollectionAttempt({ connectionId, attemptId })),
  });

  reg.action({
    name: 'fail-collection-attempt',
    description: 'Fail an in-flight collection attempt and release active_attempt_id',
    params: z.object({
      connectionId: z.string().min(1),
      attemptId: z.string().min(1),
      failureCode: z.string().min(1).optional(),
      failureMessage: z.string().min(1).optional(),
    }),
    run: ({ connectionId, attemptId, failureCode, failureMessage }) =>
      control(() => core.failCollectionAttempt({ connectionId, attemptId, failureCode, failureMessage })),
  });

  reg.action({
    name: 'request-confirmation',
    description: 'Emit collection.confirmation_requested for an automatic debit attempt with deadline, revision, amount, currency',
    params: z.object({
      connectionId: z.string().min(1),
      requestId: z.string().min(1),
      revision: z.number().int().positive().optional(),
      amount: z.number().int().positive().optional(),
      deadlineMsFromNow: z.number().int().positive().optional(),
      authorizationReference: z.string().min(1).optional(),
    }),
    run: (input) => control(() => ({ attempt: core.requestAutomaticConfirmation(input as RequestConfirmationInput) })),
  });

  reg.action({
    name: 'complete-payer-authorization',
    description: 'Simulate a payer completing saved-method or autopay authorization on the hosted surface and emit authorization.created',
    params: z.object({
      connectionId: z.string().min(1),
      sessionId: z.string().min(1).optional(),
      customerReference: z.string().min(1).optional(),
      authorizationReference: z.string().min(1).optional(),
      method: PaymentMethodTypeSchema.optional(),
      maskedLabel: z.string().min(1).max(120).optional(),
      maxAmount: z.number().int().positive().nullable().optional(),
      currency: z.string().length(3).optional(),
    }),
    run: (input) =>
      control(() => ({
        authorization: core.completePayerAuthorization(input as CompletePayerAuthorizationInput),
      })),
  });

  reg.action({
    name: 'revoke-authorization',
    description: 'Simulate a payer revoking a saved-method / autopay authorization on the hosted surface and emit authorization.revoked',
    params: z.object({
      connectionId: z.string().min(1),
      authorizationReference: z.string().min(1),
      reason: z.string().min(1).max(500).optional(),
    }),
    run: (input) =>
      control(() => ({
        authorization: core.revokeAuthorizationByControl(input as RevokeAuthorizationByControlInput),
      })),
  });

  reg.action({
    name: 'return-payment',
    description: 'Emit a late return for a settled payment referencing original_transaction_id without mutating prior history',
    params: z.object({
      connectionId: z.string().min(1),
      paymentId: z.string().min(1),
      returnCode: z.string().min(1).optional(),
      returnReason: z.string().min(1).optional(),
      returnFeeAmount: z.number().int().nonnegative().optional(),
    }),
    run: (input) => control(() => core.returnPayment(input as ReturnPaymentInput)),
  });

  reg.action({
    name: 'emit-payout',
    description: 'Generate a payout summarizing settled payments and emit payout.paid or payout.failed',
    params: z.object({
      connectionId: z.string().min(1),
      paymentIds: z.array(z.string().min(1)).optional(),
      status: z.enum(['paid', 'failed']).optional(),
      failureReason: z.string().min(1).optional(),
    }),
    run: (input) => control(() => ({ payout: core.emitPayout(input as EmitPayoutInput) })),
  });

  reg.action({
    name: 'emit-delivery-feedback',
    description: 'Emit delivery.delivered, delivery.bounced, or delivery.delayed for a recorded send_reference',
    params: z.object({
      connectionId: z.string().min(1),
      sendReference: z.string().min(1),
      status: z.enum(['delivered', 'bounced', 'delayed']),
      reason: z.string().min(1).optional(),
    }),
    run: (input) => control(() => ({ delivery: core.emitDeliveryFeedback(input as EmitDeliveryFeedbackInput) })),
  });

  reg.action({
    name: 'expire-event-cursor',
    description: 'Advance event retention floor so older cursors answer 410 cursor_expired and trigger snapshot recovery',
    params: z.object({
      connectionId: z.string().min(1),
      minValidSequence: z.number().int().nonnegative().optional(),
    }),
    run: ({ connectionId, minValidSequence }) =>
      control(() => core.expireEventCursor(connectionId, minValidSequence)),
  });

  reg.action({
    name: 'emit-unknown-schema-event',
    description: 'Emit a financial event carrying an unknown schema_version (default "2.0") to exercise stop-and-snapshot-repair',
    params: z.object({
      connectionId: z.string().min(1),
      schemaVersion: z.string().min(1).optional(),
      type: z.string().min(1).optional(),
      requestId: z.string().nullable().optional(),
      externalReference: z.string().nullable().optional(),
    }),
    run: (input) =>
      control(() => ({ event: core.emitUnknownSchemaVersionEvent(input as UnknownSchemaEventInput) })),
  });

  // ── Faults ───────────────────────────────────────────────────────────────

  reg.fault({
    name: 'lost-response',
    description: 'Commit a mutation server-side, then destroy the HTTP connection or return 502 so ambiguous writes are exercised',
    params: z.object({
      operation: z.string().min(1),
      mode: z.enum(['destroy', '502']).default('destroy'),
      remaining: z.number().int().positive().default(1),
    }),
    arm: (input) => void core.armLostResponse(input as LostResponseInput),
    disarm: () => core.disarmLostResponse(),
  });

  reg.fault({
    name: 'operation-fault',
    description: 'Inject 409, 429 (with Retry-After seconds or HTTP-date), or 5xx for a named operation for N calls',
    params: z.object({
      operation: z.string().min(1),
      status: z.number().int().min(400).max(599).default(503),
      code: AlgaPayErrorCodeSchema.optional(),
      message: z.string().min(1).optional(),
      retryAfter: z.union([z.string(), z.number().int().nonnegative()]).nullable().optional(),
      currentState: z.record(z.string(), z.unknown()).nullable().optional(),
      remaining: z.number().int().positive().default(1),
    }),
    arm: (input) => void core.armOperationFault(input as OperationFaultInput),
    disarm: () => core.disarmOperationFaults(),
  });

  reg.fault({
    name: 'revoke-response-anomaly',
    description: 'Apply the revoke, then answer POST /connections/current/revoke with 200 and a tampered body: not_revoked (status active), wrong_connection_id, wrong_environment, or malformed',
    params: z.object({
      kind: z.enum(['not_revoked', 'wrong_connection_id', 'wrong_environment', 'malformed']),
      remaining: z.number().int().positive().default(1),
    }),
    arm: (input) => void core.armRevokeAnomaly(input as RevokeAnomalyInput),
    disarm: () => core.disarmRevokeAnomalies(),
  });

  reg.fault({
    name: 'event-anomaly',
    description: 'Inject gap, reorder, or duplicate anomalies into GET /v1/events responses for N calls',
    params: z.object({
      kind: z.enum(['gap', 'reorder', 'duplicate']),
      remaining: z.number().int().positive().default(1),
    }),
    arm: (input) => void core.armEventAnomaly(input as EventAnomalyInput),
    disarm: () => core.disarmEventAnomalies(),
  });

  // ── State Views ──────────────────────────────────────────────────────────

  reg.stateView({
    name: 'connections',
    description: 'All AlgaPay connections and masked credential counts',
    get: () =>
      [...core.scopes.values()].map((scope) => ({
        ...scope.connection,
        active_tokens: [...core.tokensByAccess.values()]
          .filter((t) => t.connection_id === scope.connection.connection_id && !t.revoked)
          .map((t) => ({
            access_token: mask(t.access_token),
            writer_generation: t.writer_generation,
            expires_at: new Date(t.expires_at_ms).toISOString(),
          })),
      })),
  });

  reg.stateView({
    name: 'customers',
    description: 'All upserted billing profile customers across connections',
    get: () =>
      [...core.scopes.values()].flatMap((scope) =>
        Object.values(scope.customers).map((customer) => ({
          connection_id: scope.connection.connection_id,
          ...customer,
        })),
      ),
  });

  reg.stateView({
    name: 'payer-sessions',
    description: 'All hosted payer saved-method and autopay authorization sessions across connections',
    get: () =>
      [...core.scopes.values()].flatMap((scope) =>
        Object.values(scope.payerSessions).map((session) => ({
          connection_id: scope.connection.connection_id,
          ...session,
        })),
      ),
  });

  reg.stateView({
    name: 'authorizations',
    description: 'All payer saved-method and autopay authorizations across connections',
    get: () =>
      [...core.scopes.values()].flatMap((scope) =>
        Object.values(scope.authorizations).map((authz) => ({
          connection_id: scope.connection.connection_id,
          ...authz,
        })),
      ),
  });

  reg.stateView({
    name: 'payment-requests',
    description: 'All payment requests across connections',
    get: () =>
      [...core.scopes.values()].flatMap((scope) =>
        Object.values(scope.paymentRequests).map((pr) => ({
          connection_id: scope.connection.connection_id,
          ...pr,
        })),
      ),
  });

  reg.stateView({
    name: 'deliveries',
    description: 'All recorded invoice delivery attempts and acknowledgements',
    get: () =>
      [...core.scopes.values()].flatMap((scope) =>
        Object.values(scope.deliveries).map((delivery) => ({
          connection_id: scope.connection.connection_id,
          ...delivery,
        })),
      ),
  });

  reg.stateView({
    name: 'confirmations',
    description: 'All automatic debit confirmation attempts and resolutions',
    get: () =>
      [...core.scopes.values()].flatMap((scope) =>
        Object.values(scope.confirmations).map((conf) => ({ ...conf })),
      ),
  });

  reg.stateView({
    name: 'events',
    description: 'Canonical ordered event log per connection',
    get: () =>
      [...core.scopes.values()].map((scope) => ({
        connection_id: scope.connection.connection_id,
        event_seq: scope.eventSeq,
        min_valid_sequence: scope.minValidSequence,
        events: scope.events,
      })),
  });

  reg.stateView({
    name: 'payments',
    description: 'All recorded payments across connections',
    get: () =>
      [...core.scopes.values()].flatMap((scope) =>
        Object.values(scope.payments).map((payment) => ({
          connection_id: scope.connection.connection_id,
          ...payment,
        })),
      ),
  });

  reg.stateView({
    name: 'payouts',
    description: 'All generated payouts across connections',
    get: () =>
      [...core.scopes.values()].flatMap((scope) =>
        Object.values(scope.payouts).map((payout) => ({
          connection_id: scope.connection.connection_id,
          ...payout,
        })),
      ),
  });

  reg.stateView({
    name: 'refunds',
    description: 'All recorded refunds across connections',
    get: () =>
      [...core.scopes.values()].flatMap((scope) =>
        Object.values(scope.refunds).map((refund) => ({
          connection_id: scope.connection.connection_id,
          ...refund,
        })),
      ),
  });

  reg.stateView({
    name: 'faults',
    description: 'Currently armed lost-response, operation, and event-anomaly faults',
    get: () => ({
      lostResponse: core.lostResponseFaults,
      operation: core.operationFaults,
      eventAnomaly: core.eventAnomalyFaults,
      revokeAnomaly: core.revokeAnomalyFaults,
    }),
  });
}
