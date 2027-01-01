import { z } from 'zod';
import type { ControlRegistry } from '@alga-psa/emulator-host';
import { ControlError } from '@alga-psa/emulator-host';
import { StripeWireError, type StripeEmulatorCore } from './core';
import type { Correction } from './corrections';
import { deliverEvent } from './notifier';
import { ownedRows } from './store';

const metadata = z.record(z.string(), z.string()).optional();
const cents = z.number().int().nonnegative();
const positiveCents = z.number().int().positive();
const deliver = z.boolean().default(true);
const methodType = z.enum(['card', 'us_bank_account']);

const methodFields = {
  id: z.string().optional(),
  account: z.string().optional(),
  type: methodType,
  card: z.object({
    brand: z.string().optional(),
    last4: z.string().regex(/^\d{4}$/).optional(),
    expMonth: z.number().int().min(1).max(12).optional(),
    expYear: z.number().int().optional(),
    funding: z.enum(['credit', 'debit', 'prepaid', 'unknown']).optional(),
    country: z.string().optional(),
  }).optional(),
  bank: z.object({
    bankName: z.string().optional(),
    accountType: z.enum(['checking', 'savings']).optional(),
    accountHolderType: z.enum(['company', 'individual']).optional(),
    last4: z.string().regex(/^\d{4}$/).optional(),
    routingNumber: z.string().optional(),
  }).optional(),
  outcome: z.enum(['succeed', 'decline', 'authenticate', 'microdeposits']).default('succeed'),
  code: z.string().optional(),
  declineCode: z.string().optional(),
};

/** Control callers get the status and message of a rejection, not a 500. */
function asControl<T>(run: () => T): T {
  try {
    return run();
  } catch (error) {
    if (error instanceof StripeWireError) throw new ControlError(error.status, error.message);
    throw error;
  }
}

export function registerSavedMethodControls(reg: ControlRegistry, core: StripeEmulatorCore): void {
  const store = core.savedMethods;

  reg.seeder({
    name: 'payment-method',
    description: 'Create a card or US bank account payment method with a chosen setup outcome',
    params: z.object({
      ...methodFields,
      customer: z.string().optional(),
      metadata: z.record(z.string(), z.string()).optional(),
      allowRedisplay: z.enum(['always', 'limited', 'unspecified']).optional(),
      offSession: z.boolean().optional(),
      isDefault: z.boolean().optional(),
    }),
    run: (params) => asControl(() => store.seedPaymentMethod(params)),
  });

  reg.seeder({
    name: 'confirmation-token',
    description: 'Create a single-use confirmation token with a chosen setup outcome',
    params: z.object({
      ...methodFields,
      mandateAcceptance: z.object({
        type: z.enum(['online', 'offline']),
        ipAddress: z.string().optional(),
        userAgent: z.string().optional(),
      }).optional(),
    }),
    run: (params) => asControl(() => store.seedConfirmationToken(params)),
  });

  reg.action({
    name: 'complete-setup-intent',
    description: 'Finish card authentication or microdeposit verification without a browser (no webhook)',
    params: z.object({ setupIntentId: z.string(), outcome: z.enum(['success', 'failure']).default('success'), deliver }),
    run: ({ setupIntentId, outcome }) =>
      asControl(() => ({
        object: store.completeSetupIntent(setupIntentId, outcome ?? 'success'),
        eventIds: [] as string[],
      })),
  });

  reg.stateView({
    name: 'payment-methods',
    description: 'Payment methods and their owning accounts',
    get: () => ownedRows(store.paymentMethods),
  });
  reg.stateView({
    name: 'confirmation-tokens',
    description: 'Confirmation tokens, their outcomes and whether they were used',
    get: () => ownedRows(store.confirmationTokens),
  });
  reg.stateView({
    name: 'setup-intents',
    description: 'SetupIntents and their owning accounts',
    get: () => ownedRows(store.setupIntents),
  });
}

export function registerCorrectionControls(reg: ControlRegistry, core: StripeEmulatorCore): void {
  const store = core.corrections;

  /** Runs a correction, then delivers its events in order unless `deliver` is false. */
  async function apply<T>(send: boolean | undefined, run: () => Correction<T>) {
    const { object, events } = asControl(run);
    // Snapshot before delivery: a webhook receiver may trigger further changes.
    const result = { object: structuredClone(object), eventIds: events.map((event) => event.id) };
    if (send !== false) {
      for (const event of events) await deliverEvent(core, event, core.env);
    }
    return result;
  }

  reg.seeder({
    name: 'charge',
    description: 'Create a settled charge, its balance transaction and an optional application fee (no webhook)',
    params: z.object({
      id: z.string().optional(),
      account: z.string().optional(),
      method: methodType.default('card'),
      amount: positiveCents,
      currency: z.string().length(3).optional(),
      applicationFeeAmount: cents.optional(),
      processorFee: cents.optional(),
      customer: z.string().optional(),
      paymentMethod: z.string().optional(),
      metadata,
      created: cents.optional(),
      paymentIntentId: z.string().optional(),
      applicationFeeId: z.string().optional(),
    }),
    run: (params) => asControl(() => store.seedCharge(params)),
  });

  reg.action({
    name: 'create-refund',
    description: 'Refund a charge and send refund.created and charge.refunded',
    params: z.object({
      chargeId: z.string(),
      id: z.string().optional(),
      amount: positiveCents.optional(),
      status: z.enum(['pending', 'succeeded']).optional(),
      reason: z.enum(['duplicate', 'fraudulent', 'requested_by_customer']).optional(),
      metadata,
      processorFee: z.number().int().optional(),
      deliver,
    }),
    run: ({ deliver: send, ...input }) => apply(send, () => store.createRefund(input)),
  });

  reg.action({
    name: 'update-refund',
    description: 'Change a refund status or metadata and send the refund webhooks',
    params: z.object({
      refundId: z.string(),
      status: z.enum(['pending', 'requires_action', 'succeeded', 'failed', 'canceled']).optional(),
      failureReason: z.string().optional(),
      metadata,
      deliver,
    }),
    run: ({ deliver: send, ...input }) => apply(send, () => store.updateRefund(input)),
  });

  reg.action({
    name: 'create-dispute',
    description: 'Open a dispute or inquiry on a charge and send the dispute webhooks',
    params: z.object({
      chargeId: z.string(),
      id: z.string().optional(),
      status: z.enum(['needs_response', 'under_review', 'warning_needs_response', 'warning_under_review']).optional(),
      reason: z.string().optional(),
      amount: positiveCents.optional(),
      disputeFee: cents.optional(),
      evidenceDueBy: cents.optional(),
      metadata,
      deliver,
    }),
    run: ({ deliver: send, ...input }) => apply(send, () => store.createDispute(input)),
  });

  reg.action({
    name: 'update-dispute',
    description: 'Move a dispute to another status or add evidence, and send the dispute webhooks',
    params: z.object({
      disputeId: z.string(),
      status: z.enum([
        'warning_needs_response', 'warning_under_review', 'warning_closed',
        'needs_response', 'under_review', 'won', 'lost',
      ]).optional(),
      evidence: z.record(z.string(), z.string()).optional(),
      metadata,
      deliver,
    }),
    run: ({ deliver: send, ...input }) => apply(send, () => store.updateDispute(input)),
  });

  reg.action({
    name: 'return-ach-charge',
    description: 'Return a settled ACH charge late, as a lost dispute (default) or as charge.failed',
    params: z.object({
      chargeId: z.string(),
      mode: z.enum(['dispute', 'charge_failed']).default('dispute'),
      disputeId: z.string().optional(),
      reason: z.enum([
        'insufficient_funds', 'incorrect_account_details', 'bank_cannot_process', 'debit_not_authorized',
      ]).optional(),
      disputeFee: cents.optional(),
      failureCode: z.string().optional(),
      failureMessage: z.string().optional(),
      returnFee: cents.optional(),
      processorFeeRefund: cents.optional(),
      metadata,
      deliver,
    }),
    run: ({ deliver: send, ...input }) => apply(send, () => store.returnAchCharge(input)),
  });

  reg.action({
    name: 'refund-application-fee',
    description: 'Refund part or all of an application fee and send application_fee.refunded',
    params: z.object({
      feeId: z.string(),
      id: z.string().optional(),
      amount: positiveCents.optional(),
      metadata,
      deliver,
    }),
    run: ({ deliver: send, ...input }) => apply(send, () => store.refundApplicationFee(input)),
  });

  reg.action({
    name: 'update-application-fee-refund',
    description: 'Change fee refund metadata and send application_fee.refund.updated',
    params: z.object({
      feeId: z.string(),
      feeRefundId: z.string(),
      metadata: z.record(z.string(), z.string()),
      deliver,
    }),
    run: ({ deliver: send, ...input }) => apply(send, () => store.updateApplicationFeeRefund(input)),
  });

  reg.stateView({ name: 'charges', description: 'Charges and their owning accounts', get: () => ownedRows(store.charges) });
  reg.stateView({ name: 'refunds', description: 'Refunds and their owning accounts', get: () => ownedRows(store.refunds) });
  reg.stateView({ name: 'disputes', description: 'Disputes and their owning accounts', get: () => ownedRows(store.disputes) });
  reg.stateView({
    name: 'application-fees',
    description: 'Application fees, owned by the platform (owningAccount is null)',
    get: () => ownedRows(store.applicationFees),
  });
  reg.stateView({
    name: 'balance-transactions',
    description: 'Balance transactions and their owning accounts',
    get: () => ownedRows(store.balanceTransactions),
  });
}
