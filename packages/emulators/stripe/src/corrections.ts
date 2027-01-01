import { computePreviousAttributes } from './connect';
import { bankDetails, cardDetails, type StripeSavedMethodType, type StripePaymentMethod } from './savedMethods';
import { invalidRequest, requireOwned, resourceMissing, requireRecord, type Owned, type StoreDeps } from './store';
import type { StripeEvent, StripeEventObject } from './core';

export type StripeRefundStatus = 'pending' | 'requires_action' | 'succeeded' | 'failed' | 'canceled';

export type StripeDisputeStatus =
  | 'warning_needs_response'
  | 'warning_under_review'
  | 'warning_closed'
  | 'needs_response'
  | 'under_review'
  | 'won'
  | 'lost';

export type AchReturnReason =
  | 'insufficient_funds'
  | 'incorrect_account_details'
  | 'bank_cannot_process'
  | 'debit_not_authorized';

export interface StripeBalanceTransaction {
  id: string;
  object: 'balance_transaction';
  amount: number;
  fee: number;
  net: number;
  currency: string;
  type: string;
  reporting_category: string;
  source: string;
  status: 'available' | 'pending';
  [key: string]: unknown;
}

export interface StripeCharge {
  id: string;
  object: 'charge';
  amount: number;
  amount_refunded: number;
  currency: string;
  status: 'succeeded' | 'pending' | 'failed';
  paid: boolean;
  refunded: boolean;
  disputed: boolean;
  application_fee: string | null;
  application_fee_amount: number | null;
  balance_transaction: string;
  failure_balance_transaction: string | null;
  failure_code: string | null;
  failure_message: string | null;
  payment_intent: string;
  payment_method: string | null;
  payment_method_details: { type: StripeSavedMethodType; [key: string]: unknown };
  metadata: Record<string, string>;
  created: number;
  livemode: false;
  [key: string]: unknown;
}

export interface StripeRefund {
  id: string;
  object: 'refund';
  amount: number;
  charge: string;
  currency: string;
  status: StripeRefundStatus;
  balance_transaction: string;
  failure_balance_transaction?: string;
  failure_reason?: string;
  payment_intent: string;
  metadata: Record<string, string>;
  created: number;
  [key: string]: unknown;
}

export interface StripeDispute {
  id: string;
  object: 'dispute';
  amount: number;
  charge: string;
  currency: string;
  status: StripeDisputeStatus;
  reason: string;
  balance_transactions: StripeBalanceTransaction[];
  evidence: Record<string, unknown>;
  evidence_details: { due_by: number | null; has_evidence: boolean; submission_count: number; [key: string]: unknown };
  is_charge_refundable: boolean;
  metadata: Record<string, string>;
  created: number;
  livemode: false;
  [key: string]: unknown;
}

export interface StripeFeeRefund {
  id: string;
  object: 'fee_refund';
  amount: number;
  currency: string;
  fee: string;
  balance_transaction: string;
  metadata: Record<string, string>;
  created: number;
  [key: string]: unknown;
}

export interface StripeApplicationFee {
  id: string;
  object: 'application_fee';
  /** The connected account that paid the fee. The fee itself belongs to the platform. */
  account: string;
  amount: number;
  amount_refunded: number;
  currency: string;
  charge: string;
  refunded: boolean;
  refunds: { object: 'list'; url: string; has_more: false; data: StripeFeeRefund[] };
  balance_transaction: string;
  created: number;
  livemode: false;
  [key: string]: unknown;
}

export interface ChargeSeed {
  id?: string;
  account?: string | null;
  method?: StripeSavedMethodType;
  amount: number;
  currency?: string;
  applicationFeeAmount?: number;
  processorFee?: number;
  customer?: string;
  paymentMethod?: string;
  metadata?: Record<string, string>;
  created?: number;
  paymentIntentId?: string;
  applicationFeeId?: string;
}

export interface CreateRefundInput {
  chargeId: string;
  id?: string;
  amount?: number;
  status?: 'pending' | 'succeeded';
  reason?: 'duplicate' | 'fraudulent' | 'requested_by_customer';
  metadata?: Record<string, string>;
  processorFee?: number;
}

export interface UpdateRefundInput {
  refundId: string;
  status?: StripeRefundStatus;
  failureReason?: string;
  metadata?: Record<string, string>;
}

export interface CreateDisputeInput {
  chargeId: string;
  id?: string;
  status?: Exclude<StripeDisputeStatus, 'warning_closed' | 'won' | 'lost'>;
  reason?: string;
  amount?: number;
  disputeFee?: number;
  evidenceDueBy?: number;
  metadata?: Record<string, string>;
}

export interface UpdateDisputeInput {
  disputeId: string;
  status?: StripeDisputeStatus;
  evidence?: Record<string, string>;
  metadata?: Record<string, string>;
}

export interface ReturnAchChargeInput {
  chargeId: string;
  mode?: 'dispute' | 'charge_failed';
  disputeId?: string;
  reason?: AchReturnReason;
  disputeFee?: number;
  failureCode?: string;
  failureMessage?: string;
  returnFee?: number;
  processorFeeRefund?: number;
  metadata?: Record<string, string>;
}

export interface Correction<T> {
  object: T;
  events: StripeEvent[];
}

interface DisputeRecord extends Owned<StripeDispute> {
  disputeFee: number;
}

const APPLICATION_ID = 'ca_algasim';
const DAY = 24 * 60 * 60;
const DEFAULT_DISPUTE_FEE = 1500;

const REFUND_TRANSITIONS: Record<StripeRefundStatus, StripeRefundStatus[]> = {
  pending: ['requires_action', 'succeeded', 'failed', 'canceled'],
  requires_action: ['pending', 'succeeded', 'failed', 'canceled'],
  succeeded: ['failed'],
  failed: [],
  canceled: [],
};

const DISPUTE_TRANSITIONS: Record<StripeDisputeStatus, StripeDisputeStatus[]> = {
  warning_needs_response: ['warning_under_review', 'warning_closed', 'needs_response'],
  warning_under_review: ['warning_needs_response', 'warning_closed', 'needs_response'],
  warning_closed: [],
  needs_response: ['under_review', 'won', 'lost'],
  under_review: ['won', 'lost'],
  // Stripe documents late wins.
  lost: ['won'],
  won: [],
};

const EVIDENCE_FIELDS = [
  'access_activity_log', 'billing_address', 'cancellation_policy', 'cancellation_policy_disclosure',
  'cancellation_rebuttal', 'customer_communication', 'customer_email_address', 'customer_name',
  'customer_purchase_ip', 'customer_signature', 'duplicate_charge_documentation',
  'duplicate_charge_explanation', 'duplicate_charge_id', 'product_description', 'receipt', 'refund_policy',
  'refund_policy_disclosure', 'refund_refusal_explanation', 'service_date', 'service_documentation',
  'shipping_address', 'shipping_carrier', 'shipping_date', 'shipping_documentation',
  'shipping_tracking_number', 'uncategorized_file', 'uncategorized_text',
];

const isInquiry = (status: StripeDisputeStatus) => status.startsWith('warning_');
const isLiveRefund = (status: StripeRefundStatus) => status !== 'failed' && status !== 'canceled';

function defaultProcessorFee(method: StripeSavedMethodType, amount: number): number {
  return method === 'card' ? Math.round(amount * 0.029) + 30 : Math.min(500, Math.round(amount * 0.008));
}

function previous(before: object, after: object): Record<string, unknown> {
  return computePreviousAttributes(before as Record<string, unknown>, after as Record<string, unknown>);
}

/**
 * Charges, refunds, disputes, application fees and their balance transactions.
 * No I/O: actions return the events they emitted and the caller delivers them.
 * Every check runs before the first change.
 */
export class CorrectionStore {
  readonly charges = new Map<string, Owned<StripeCharge>>();
  readonly refunds = new Map<string, Owned<StripeRefund>>();
  readonly disputes = new Map<string, DisputeRecord>();
  readonly applicationFees = new Map<string, Owned<StripeApplicationFee>>();
  readonly balanceTransactions = new Map<string, Owned<StripeBalanceTransaction>>();

  constructor(
    private readonly deps: StoreDeps,
    private readonly findPaymentMethod: (id: string) => Owned<StripePaymentMethod> | undefined,
  ) {}

  reset(): void {
    this.charges.clear();
    this.refunds.clear();
    this.disputes.clear();
    this.applicationFees.clear();
    this.balanceTransactions.clear();
  }

  // ── Reads ─────────────────────────────────────────────────────────────────

  getCharge(id: string, account: string | null): StripeCharge {
    return requireOwned(this.charges, id, account, 'charge').object;
  }

  /** The charges visible to one account scope, like Stripe's list: the scope's own and nothing else. */
  listCharges(account: string | null): StripeCharge[] {
    return [...this.charges.values()].filter((owned) => owned.account === account).map(({ object }) => object);
  }

  getRefund(id: string, account: string | null): StripeRefund {
    return requireOwned(this.refunds, id, account, 'refund').object;
  }

  getDispute(id: string, account: string | null): StripeDispute {
    return requireOwned(this.disputes, id, account, 'dispute').object;
  }

  getApplicationFee(id: string, account: string | null): StripeApplicationFee {
    return requireOwned(this.applicationFees, id, account, 'application_fee').object;
  }

  getFeeRefund(feeId: string, refundId: string, account: string | null): StripeFeeRefund {
    const fee = this.getApplicationFee(feeId, account);
    const refund = fee.refunds.data.find((item) => item.id === refundId);
    if (!refund) throw resourceMissing('fee_refund', refundId);
    return refund;
  }

  getBalanceTransaction(id: string, account: string | null): StripeBalanceTransaction {
    return requireOwned(this.balanceTransactions, id, account, 'balance_transaction').object;
  }

  /** A charge's refunds, newest first, as Stripe lists them. */
  refundsForCharge(chargeId: string): StripeRefund[] {
    return [...this.refunds.values()]
      .map((record) => record.object)
      .filter((refund) => refund.charge === chargeId)
      .reverse();
  }

  // ── Charge seeder ─────────────────────────────────────────────────────────

  /** Seeds a settled charge. Silent: no event is emitted. */
  seedCharge(seed: ChargeSeed): StripeCharge {
    const account = seed.account ?? null;
    this.deps.assertKnownAccount(account);
    const method = seed.method ?? 'card';
    if (!Number.isInteger(seed.amount) || seed.amount <= 0) {
      throw invalidRequest('amount must be a positive integer.', 'amount');
    }
    const feeAmount = seed.applicationFeeAmount ?? 0;
    if (feeAmount > 0 && !account) {
      throw invalidRequest('An application fee needs a connected account.', 'applicationFeeAmount');
    }
    if (feeAmount > seed.amount) {
      throw invalidRequest('The application fee cannot exceed the charge amount.', 'applicationFeeAmount');
    }
    if (seed.applicationFeeId && feeAmount <= 0) {
      throw invalidRequest('applicationFeeId needs a positive applicationFeeAmount.', 'applicationFeeId');
    }
    if (seed.id && this.charges.has(seed.id)) throw invalidRequest(`Charge ${seed.id} already exists.`, 'id');
    if (seed.applicationFeeId && this.applicationFees.has(seed.applicationFeeId)) {
      throw invalidRequest(`Application fee ${seed.applicationFeeId} already exists.`, 'applicationFeeId');
    }
    if (seed.customer && !this.deps.findCustomer(seed.customer, account)) {
      throw invalidRequest(`No such customer: '${seed.customer}'`, 'customer', 'resource_missing');
    }
    const stored = seed.paymentMethod ? this.findPaymentMethod(seed.paymentMethod) : undefined;
    if (stored && (stored.account !== account || stored.object.type !== method)) {
      throw invalidRequest(`PaymentMethod ${seed.paymentMethod} is not a ${method} of this account.`, 'paymentMethod');
    }

    const created = seed.created ?? this.deps.nowUnix();
    const currency = (seed.currency ?? 'usd').toLowerCase();
    const processorFee = seed.processorFee ?? defaultProcessorFee(method, seed.amount);
    const id = seed.id ?? this.deps.newId(method === 'card' ? 'ch' : 'py');
    const paymentIntent = seed.paymentIntentId ?? this.deps.newId('pi');
    const feeId = feeAmount > 0 ? seed.applicationFeeId ?? this.deps.newId('fee') : null;

    const transaction = this.addBalanceTransaction(account, {
      amount: seed.amount,
      fee: processorFee + feeAmount,
      currency,
      type: method === 'card' ? 'charge' : 'payment',
      reporting_category: 'charge',
      source: id,
      created,
      fee_details: [
        { amount: processorFee, application: null, currency, description: 'Stripe processing fees', type: 'stripe_fee' },
        ...(feeAmount > 0
          ? [{ amount: feeAmount, application: APPLICATION_ID, currency, description: 'Application fee', type: 'application_fee' }]
          : []),
      ],
    });

    const charge: StripeCharge = {
      id,
      object: 'charge',
      amount: seed.amount,
      amount_captured: seed.amount,
      amount_refunded: 0,
      application: feeId ? APPLICATION_ID : null,
      application_fee: feeId,
      application_fee_amount: feeId ? feeAmount : null,
      balance_transaction: transaction.id,
      billing_details: {
        address: { line1: null, line2: null, city: null, state: null, postal_code: null, country: null },
        email: null,
        name: null,
        phone: null,
        tax_id: null,
      },
      calculated_statement_descriptor: null,
      captured: true,
      created,
      currency,
      customer: seed.customer ?? null,
      description: null,
      disputed: false,
      failure_balance_transaction: null,
      failure_code: null,
      failure_message: null,
      fraud_details: {},
      livemode: false,
      metadata: { ...(seed.metadata ?? {}) },
      on_behalf_of: null,
      outcome: {
        advice_code: null,
        network_advice_code: null,
        network_decline_code: null,
        network_status: 'approved_by_network',
        reason: null,
        risk_level: 'normal',
        seller_message: 'Payment complete.',
        type: 'authorized',
      },
      paid: true,
      payment_intent: paymentIntent,
      payment_method: seed.paymentMethod ?? null,
      payment_method_details: this.paymentMethodDetails(method, stored?.object, created),
      receipt_email: null,
      receipt_number: null,
      receipt_url: null,
      refunded: false,
      review: null,
      shipping: null,
      source: null,
      source_transfer: null,
      statement_descriptor: null,
      statement_descriptor_suffix: null,
      status: 'succeeded',
      transfer_data: null,
      transfer_group: null,
    };
    this.charges.set(id, { account, object: charge });

    if (feeId && account) {
      const feeTransaction = this.addBalanceTransaction(null, {
        amount: feeAmount,
        fee: 0,
        currency,
        type: 'application_fee',
        reporting_category: 'platform_earning',
        source: feeId,
        created,
      });
      this.applicationFees.set(feeId, {
        account: null,
        object: {
          id: feeId,
          object: 'application_fee',
          account,
          amount: feeAmount,
          amount_refunded: 0,
          application: APPLICATION_ID,
          balance_transaction: feeTransaction.id,
          charge: id,
          created,
          currency,
          fee_source: { type: 'charge', charge: id },
          livemode: false,
          // Set by Stripe for destination charges only; these are direct charges.
          originating_transaction: null,
          refunded: false,
          refunds: { object: 'list', url: `/v1/application_fees/${feeId}/refunds`, has_more: false, data: [] },
        },
      });
    }
    return charge;
  }

  // ── Refunds ───────────────────────────────────────────────────────────────

  createRefund(input: CreateRefundInput): Correction<StripeRefund> {
    const { account, object: charge } = requireRecord(this.charges, input.chargeId, 'charge');
    if (charge.status !== 'succeeded') {
      throw invalidRequest(`Charge ${charge.id} is ${charge.status} and cannot be refunded.`, 'chargeId');
    }
    const disputed = [...this.disputes.values()].some(
      ({ object }) => object.charge === charge.id && !object.is_charge_refundable && object.status !== 'won',
    );
    if (disputed) {
      throw invalidRequest(`Charge ${charge.id} has been disputed and cannot be refunded.`, 'chargeId', 'charge_disputed');
    }
    const remaining = charge.amount - charge.amount_refunded;
    const amount = input.amount ?? remaining;
    if (amount <= 0 || amount > remaining) {
      throw invalidRequest(
        `Refund amount (${amount}) is greater than the unrefunded amount on the charge (${remaining}).`,
        'amount',
        remaining === 0 ? 'charge_already_refunded' : 'amount_too_large',
      );
    }
    if (input.id && this.refunds.has(input.id)) throw invalidRequest(`Refund ${input.id} already exists.`, 'id');

    const ach = charge.payment_method_details.type === 'us_bank_account';
    const status = input.status ?? (ach ? 'pending' : 'succeeded');
    const id = input.id ?? this.deps.newId(ach ? 'pyr' : 're');
    const before = structuredClone(charge);
    const transaction = this.addBalanceTransaction(account, {
      amount: -amount,
      fee: input.processorFee ?? 0,
      currency: charge.currency,
      type: ach ? 'payment_refund' : 'refund',
      reporting_category: 'refund',
      source: id,
      status: status === 'succeeded' ? 'available' : 'pending',
    });
    const refund: StripeRefund = {
      id,
      object: 'refund',
      amount,
      balance_transaction: transaction.id,
      charge: charge.id,
      created: this.deps.nowUnix(),
      currency: charge.currency,
      destination_details: ach
        ? { type: 'us_bank_transfer', us_bank_transfer: { reference: null, reference_status: 'pending' } }
        : { type: 'card', card: { reference_status: 'pending', reference_type: 'acquirer_reference_number', type: 'refund' } },
      metadata: { ...(input.metadata ?? {}) },
      payment_intent: charge.payment_intent,
      reason: input.reason ?? null,
      receipt_number: null,
      source_transfer_reversal: null,
      status,
      transfer_reversal: null,
    };
    this.refunds.set(id, { account, object: refund });
    charge.amount_refunded += amount;
    charge.refunded = charge.amount_refunded === charge.amount;

    return {
      object: refund,
      events: [
        this.emit('refund.created', account, refund),
        this.emit('charge.refunded', account, charge, previous(before, charge)),
      ],
    };
  }

  updateRefund(input: UpdateRefundInput): Correction<StripeRefund> {
    const { account, object: refund } = requireRecord(this.refunds, input.refundId, 'refund');
    const charge = requireRecord(this.charges, refund.charge, 'charge').object;
    const status = input.status;
    if (status === undefined && input.metadata === undefined) {
      throw invalidRequest('Provide a status or metadata to update.');
    }
    if (status !== undefined && !REFUND_TRANSITIONS[refund.status].includes(status)) {
      throw invalidRequest(`A ${refund.status} refund cannot become ${status}.`, 'status');
    }
    if (status === 'canceled' && charge.payment_method_details.type === 'us_bank_account') {
      throw invalidRequest('ACH refunds cannot be canceled.', 'status');
    }
    if (input.failureReason !== undefined && status !== 'failed') {
      throw invalidRequest('failureReason applies to the failed status only.', 'failureReason');
    }

    const before = structuredClone(refund);
    if (input.metadata !== undefined) refund.metadata = { ...refund.metadata, ...input.metadata };
    if (status !== undefined) {
      refund.status = status;
      const original = requireRecord(this.balanceTransactions, refund.balance_transaction, 'balance_transaction').object;
      if (status === 'succeeded') original.status = 'available';
      if (!isLiveRefund(status)) {
        refund.failure_reason = status === 'canceled' ? 'merchant_request' : input.failureReason ?? 'unknown';
        refund.failure_balance_transaction = this.addBalanceTransaction(account, {
          amount: refund.amount,
          fee: 0,
          currency: refund.currency,
          type: 'refund_failure',
          reporting_category: 'refund_failure',
          source: refund.id,
        }).id;
        charge.amount_refunded -= refund.amount;
        charge.refunded = false;
      }
    }

    const changed = previous(before, refund);
    const events = [
      this.emit('refund.updated', account, refund, changed),
      this.emit('charge.refund.updated', account, refund, changed),
    ];
    if (status === 'failed') events.push(this.emit('refund.failed', account, refund, changed));
    return { object: refund, events };
  }

  // ── Disputes ──────────────────────────────────────────────────────────────

  createDispute(input: CreateDisputeInput): Correction<StripeDispute> {
    const { account, object: charge } = this.requireDisputable(input.chargeId);
    const amount = input.amount ?? charge.amount;
    if (amount <= 0 || amount > charge.amount) {
      throw invalidRequest(`The disputed amount must be between 1 and ${charge.amount}.`, 'amount');
    }
    if (input.id && this.disputes.has(input.id)) throw invalidRequest(`Dispute ${input.id} already exists.`, 'id');

    const ach = charge.payment_method_details.type === 'us_bank_account';
    const record = this.addDispute(account, charge, {
      id: input.id,
      amount,
      status: input.status ?? 'needs_response',
      reason: input.reason ?? (ach ? 'debit_not_authorized' : 'fraudulent'),
      disputeFee: input.disputeFee ?? DEFAULT_DISPUTE_FEE,
      evidenceDueBy: input.evidenceDueBy,
      metadata: input.metadata,
    });
    const dispute = record.object;
    const inquiry = isInquiry(dispute.status);
    if (!inquiry) this.withdraw(record);

    const events = [this.emit('charge.dispute.created', account, dispute)];
    if (!inquiry) events.push(this.emit('charge.dispute.funds_withdrawn', account, dispute));
    return { object: dispute, events };
  }

  updateDispute(input: UpdateDisputeInput): Correction<StripeDispute> {
    const record = requireRecord(this.disputes, input.disputeId, 'dispute');
    const { account, object: dispute } = record;
    const status = input.status;
    if (status === undefined && input.evidence === undefined && input.metadata === undefined) {
      throw invalidRequest('Provide a status, evidence or metadata to update.');
    }
    if (status !== undefined && !DISPUTE_TRANSITIONS[dispute.status].includes(status)) {
      throw invalidRequest(`A ${dispute.status} dispute cannot become ${status}.`, 'status');
    }
    if (input.evidence !== undefined) {
      if (['won', 'lost', 'warning_closed'].includes(dispute.status)) {
        throw invalidRequest(`Evidence cannot be added to a ${dispute.status} dispute.`, 'evidence');
      }
      const unknown = Object.keys(input.evidence).find((key) => !EVIDENCE_FIELDS.includes(key));
      if (unknown) throw invalidRequest(`Received unknown parameter: evidence[${unknown}]`, 'evidence');
    }

    const before = structuredClone(dispute);
    const escalates = status !== undefined && isInquiry(dispute.status) && !isInquiry(status);
    if (input.metadata !== undefined) dispute.metadata = { ...dispute.metadata, ...input.metadata };
    if (input.evidence !== undefined) {
      dispute.evidence = { ...dispute.evidence, ...input.evidence };
      dispute.evidence_details = {
        ...dispute.evidence_details,
        has_evidence: true,
        submission_count: dispute.evidence_details.submission_count + 1,
      };
    }
    if (status !== undefined) {
      dispute.status = status;
      dispute.is_charge_refundable = isInquiry(status);
    }
    if (escalates) {
      const details = dispute.payment_method_details as { type: string; card: Record<string, unknown> } | undefined;
      if (details) dispute.payment_method_details = { ...details, card: { ...details.card, case_type: 'chargeback' } };
      this.withdraw(record);
    }
    // An inquiry never withdrew funds, so there is nothing to give back.
    const reinstates = status === 'won' && dispute.balance_transactions.some((transaction) => transaction.amount < 0);
    if (reinstates) {
      dispute.balance_transactions.push(this.addBalanceTransaction(account, {
        amount: dispute.amount,
        fee: 0,
        currency: dispute.currency,
        type: 'adjustment',
        reporting_category: 'dispute_reversal',
        source: dispute.id,
      }));
    }

    const changed = previous(before, dispute);
    const events: StripeEvent[] = [];
    if (status === 'won' || status === 'lost' || status === 'warning_closed') {
      if (reinstates) events.push(this.emit('charge.dispute.funds_reinstated', account, dispute, changed));
      events.push(this.emit('charge.dispute.closed', account, dispute, changed));
    } else {
      events.push(this.emit('charge.dispute.updated', account, dispute, changed));
      if (escalates) events.push(this.emit('charge.dispute.funds_withdrawn', account, dispute, changed));
    }
    return { object: dispute, events };
  }

  // ── Late ACH returns ──────────────────────────────────────────────────────

  returnAchCharge(input: ReturnAchChargeInput): Correction<StripeDispute | StripeCharge> {
    const mode = input.mode ?? 'dispute';
    const { account, object: charge } = this.requireDisputable(input.chargeId);
    if (charge.payment_method_details.type !== 'us_bank_account') {
      throw invalidRequest(`Charge ${charge.id} is not an ACH charge.`, 'chargeId');
    }
    const foreign = mode === 'dispute'
      ? (['failureCode', 'failureMessage', 'returnFee', 'processorFeeRefund'] as const)
      : (['disputeId', 'reason', 'disputeFee'] as const);
    const misplaced = foreign.find((key) => input[key] !== undefined);
    if (misplaced) throw invalidRequest(`${misplaced} does not apply to the ${mode} mode.`, misplaced);

    if (mode === 'dispute') {
      if (input.disputeId && this.disputes.has(input.disputeId)) {
        throw invalidRequest(`Dispute ${input.disputeId} already exists.`, 'disputeId');
      }
      const record = this.addDispute(account, charge, {
        id: input.disputeId,
        amount: charge.amount,
        status: 'lost',
        reason: input.reason ?? 'insufficient_funds',
        disputeFee: input.disputeFee ?? DEFAULT_DISPUTE_FEE,
        metadata: input.metadata,
      });
      this.withdraw(record);
      const dispute = record.object;
      return {
        object: dispute,
        events: ['charge.dispute.created', 'charge.dispute.funds_withdrawn', 'charge.dispute.closed']
          .map((type) => this.emit(type, account, dispute)),
      };
    }

    if ([...this.disputes.values()].some(({ object }) => object.charge === charge.id)) {
      throw invalidRequest(`Charge ${charge.id} already has a dispute.`, 'chargeId');
    }
    if (input.returnFee !== undefined && input.processorFeeRefund !== undefined) {
      throw invalidRequest('returnFee and processorFeeRefund are mutually exclusive.', 'returnFee');
    }
    const before = structuredClone(charge);
    const transaction = this.addBalanceTransaction(account, {
      amount: -charge.amount,
      fee: input.returnFee ?? (input.processorFeeRefund ? -input.processorFeeRefund : 0),
      currency: charge.currency,
      type: 'payment_failure_refund',
      reporting_category: 'charge_failure',
      source: charge.id,
    });
    charge.status = 'failed';
    charge.paid = false;
    charge.failure_code = input.failureCode ?? 'insufficient_funds';
    charge.failure_message = input.failureMessage ?? 'The ACH debit was returned by the bank.';
    charge.failure_balance_transaction = transaction.id;
    charge.metadata = { ...charge.metadata, ...(input.metadata ?? {}) };
    return { object: charge, events: [this.emit('charge.failed', account, charge, previous(before, charge))] };
  }

  // ── Application fees ──────────────────────────────────────────────────────

  refundApplicationFee(input: {
    feeId: string;
    id?: string;
    amount?: number;
    metadata?: Record<string, string>;
  }): Correction<StripeApplicationFee> {
    const fee = requireRecord(this.applicationFees, input.feeId, 'application_fee').object;
    const remaining = fee.amount - fee.amount_refunded;
    const amount = input.amount ?? remaining;
    if (amount <= 0 || amount > remaining) {
      throw invalidRequest(
        `Refund amount (${amount}) is greater than the unrefunded amount on the application fee (${remaining}).`,
        'amount',
      );
    }
    if (input.id && [...this.applicationFees.values()].some(({ object }) => object.refunds.data.some((r) => r.id === input.id))) {
      throw invalidRequest(`Fee refund ${input.id} already exists.`, 'id');
    }

    const before = structuredClone(fee);
    const id = input.id ?? this.deps.newId('fr');
    const transaction = this.addBalanceTransaction(null, {
      amount: -amount,
      fee: 0,
      currency: fee.currency,
      type: 'application_fee_refund',
      reporting_category: 'platform_earning_refund',
      source: id,
    });
    fee.refunds.data.unshift({
      id,
      object: 'fee_refund',
      amount,
      balance_transaction: transaction.id,
      created: this.deps.nowUnix(),
      currency: fee.currency,
      fee: fee.id,
      metadata: { ...(input.metadata ?? {}) },
    });
    fee.amount_refunded += amount;
    fee.refunded = fee.amount_refunded === fee.amount;
    return { object: fee, events: [this.emit('application_fee.refunded', null, fee, previous(before, fee))] };
  }

  updateApplicationFeeRefund(input: {
    feeId: string;
    feeRefundId: string;
    metadata: Record<string, string>;
  }): Correction<StripeFeeRefund> {
    const refund = this.getFeeRefund(input.feeId, input.feeRefundId, null);
    const before = structuredClone(refund);
    const metadata = { ...refund.metadata, ...input.metadata };
    const changed = previous(before, { ...refund, metadata });
    if (Object.keys(changed).length === 0) throw invalidRequest('The metadata is unchanged.', 'metadata');
    refund.metadata = metadata;
    return { object: refund, events: [this.emit('application_fee.refund.updated', null, refund, changed)] };
  }

  // ── Internals ─────────────────────────────────────────────────────────────

  private emit(
    type: string,
    account: string | null,
    object: StripeEventObject,
    previousAttributes?: Record<string, unknown>,
  ): StripeEvent {
    return this.deps.emitEvent(type, object, {
      ...(account ? { account } : {}),
      ...(previousAttributes ? { previous_attributes: previousAttributes } : {}),
    });
  }

  private requireDisputable(chargeId: string): Owned<StripeCharge> {
    const record = requireRecord(this.charges, chargeId, 'charge');
    const charge = record.object;
    if (charge.status !== 'succeeded') {
      throw invalidRequest(`Charge ${charge.id} is ${charge.status} and cannot be disputed.`, 'chargeId');
    }
    const ach = charge.payment_method_details.type === 'us_bank_account';
    if (ach && [...this.disputes.values()].some(({ object }) => object.charge === chargeId)) {
      throw invalidRequest('An ACH charge accepts only one dispute.', 'chargeId');
    }
    return record;
  }

  private addDispute(
    account: string | null,
    charge: StripeCharge,
    input: {
      id?: string;
      amount: number;
      status: StripeDisputeStatus;
      reason: string;
      disputeFee: number;
      evidenceDueBy?: number;
      metadata?: Record<string, string>;
    },
  ): DisputeRecord {
    const now = this.deps.nowUnix();
    const card = charge.payment_method_details.card as { brand: string } | undefined;
    const dispute: StripeDispute = {
      id: input.id ?? this.deps.newId('dp'),
      object: 'dispute',
      amount: input.amount,
      balance_transactions: [],
      charge: charge.id,
      created: now,
      currency: charge.currency,
      enhanced_eligibility_types: [],
      evidence: { ...Object.fromEntries(EVIDENCE_FIELDS.map((field) => [field, null])), enhanced_evidence: {} },
      evidence_details: {
        due_by: input.evidenceDueBy ?? now + 7 * DAY,
        enhanced_eligibility: {},
        has_evidence: false,
        past_due: false,
        submission_count: 0,
      },
      is_charge_refundable: isInquiry(input.status),
      livemode: false,
      metadata: { ...(input.metadata ?? {}) },
      payment_intent: charge.payment_intent,
      // The SDK has no ACH variant of this field.
      ...(card
        ? {
            payment_method_details: {
              type: 'card',
              card: {
                brand: card.brand,
                case_type: isInquiry(input.status) ? 'inquiry' : 'chargeback',
                network_reason_code: null,
              },
            },
          }
        : {}),
      reason: input.reason,
      status: input.status,
    };
    const record = { account, object: dispute, disputeFee: input.disputeFee };
    this.disputes.set(dispute.id, record);
    charge.disputed = true;
    return record;
  }

  private withdraw({ account, object: dispute, disputeFee }: DisputeRecord): void {
    dispute.balance_transactions.push(this.addBalanceTransaction(account, {
      amount: -dispute.amount,
      fee: disputeFee,
      currency: dispute.currency,
      type: 'adjustment',
      reporting_category: 'dispute',
      source: dispute.id,
      fee_details: [
        { amount: disputeFee, application: null, currency: dispute.currency, description: 'Dispute fee', type: 'stripe_fee' },
      ],
    }));
  }

  private paymentMethodDetails(
    method: StripeSavedMethodType,
    stored: StripePaymentMethod | undefined,
    created: number,
  ): StripeCharge['payment_method_details'] {
    if (method === 'us_bank_account') {
      const bank = (stored?.us_bank_account as ReturnType<typeof bankDetails> | undefined) ?? bankDetails(undefined);
      return {
        type: method,
        us_bank_account: {
          account_holder_type: bank.account_holder_type,
          account_type: bank.account_type,
          bank_name: bank.bank_name,
          fingerprint: bank.fingerprint,
          last4: bank.last4,
          payment_reference: null,
          routing_number: bank.routing_number,
        },
      };
    }
    const card = (stored?.card as ReturnType<typeof cardDetails> | undefined) ?? cardDetails(undefined, created);
    return {
      type: method,
      card: {
        amount_authorized: null,
        authorization_code: null,
        brand: card.brand,
        checks: { address_line1_check: null, address_postal_code_check: null, cvc_check: 'pass' },
        country: card.country,
        exp_month: card.exp_month,
        exp_year: card.exp_year,
        fingerprint: card.fingerprint,
        funding: card.funding,
        installments: null,
        last4: card.last4,
        mandate: null,
        network: card.brand,
        network_transaction_id: null,
        regulated_status: null,
        three_d_secure: null,
        wallet: null,
      },
    };
  }

  private addBalanceTransaction(
    account: string | null,
    input: {
      amount: number;
      fee: number;
      currency: string;
      type: string;
      reporting_category: string;
      source: string;
      status?: 'available' | 'pending';
      created?: number;
      fee_details?: unknown[];
    },
  ): StripeBalanceTransaction {
    const created = input.created ?? this.deps.nowUnix();
    const transaction: StripeBalanceTransaction = {
      id: this.deps.newId('txn'),
      object: 'balance_transaction',
      amount: input.amount,
      available_on: created + 2 * DAY,
      balance_type: 'payments',
      created,
      currency: input.currency,
      description: null,
      exchange_rate: null,
      fee: input.fee,
      fee_details: input.fee_details ?? (input.fee === 0
        ? []
        : [{ amount: input.fee, application: null, currency: input.currency, description: null, type: 'stripe_fee' }]),
      net: input.amount - input.fee,
      reporting_category: input.reporting_category,
      source: input.source,
      status: input.status ?? 'available',
      type: input.type,
    };
    this.balanceTransactions.set(transaction.id, { account, object: transaction });
    return transaction;
  }
}
