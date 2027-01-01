import { createHash } from 'node:crypto';
import { StripeWireError } from './core';
import { invalidRequest, requireOwned, requireRecord, type Owned, type StoreDeps } from './store';

export type StripeSavedMethodType = 'card' | 'us_bank_account';

/** What confirming a SetupIntent with a method does. */
export type StripeMethodOutcome =
  | { kind: 'succeed' }
  | { kind: 'decline'; code: string; declineCode?: string }
  | { kind: 'authenticate' }
  | { kind: 'microdeposits' };

export interface CardDetailsInput {
  brand?: string;
  last4?: string;
  expMonth?: number;
  expYear?: number;
  funding?: 'credit' | 'debit' | 'prepaid' | 'unknown';
  country?: string;
}

export interface BankDetailsInput {
  bankName?: string;
  accountType?: 'checking' | 'savings';
  accountHolderType?: 'company' | 'individual';
  last4?: string;
  routingNumber?: string;
}

export interface MandateAcceptance {
  type: 'online' | 'offline';
  ipAddress?: string;
  userAgent?: string;
}

export interface MethodSeed {
  id?: string;
  account?: string | null;
  type: StripeSavedMethodType;
  card?: CardDetailsInput;
  bank?: BankDetailsInput;
  outcome?: StripeMethodOutcome['kind'];
  code?: string;
  declineCode?: string;
  metadata?: Record<string, string>;
  allowRedisplay?: 'always' | 'limited' | 'unspecified';
}

export interface StripePaymentMethod {
  id: string;
  object: 'payment_method';
  type: StripeSavedMethodType;
  customer: string | null;
  created: number;
  livemode: false;
  metadata: Record<string, string>;
  [key: string]: unknown;
}

export interface StripeConfirmationToken {
  id: string;
  type: StripeSavedMethodType;
  card?: CardDetailsInput;
  bank?: BankDetailsInput;
  outcome: StripeMethodOutcome;
  mandateAcceptance: MandateAcceptance | null;
  used: boolean;
}

export interface StripeSetupIntent {
  id: string;
  object: 'setup_intent';
  status: 'requires_payment_method' | 'requires_action' | 'succeeded';
  customer: string;
  payment_method: string | null;
  mandate: string | null;
  client_secret: string;
  next_action: Record<string, unknown> | null;
  last_setup_error: Record<string, unknown> | null;
  created: number;
  livemode: false;
  [key: string]: unknown;
}

export interface StripeMandate {
  id: string;
  object: 'mandate';
  payment_method: string;
  [key: string]: unknown;
}

export interface SetupIntentInput {
  customer: string;
  type: StripeSavedMethodType;
  usage: 'off_session' | 'on_session';
  confirmationToken?: string;
  paymentMethod?: string;
  mandateAcceptance?: MandateAcceptance;
  returnUrl?: string;
  metadata: Record<string, string>;
}

interface MethodRecord extends Owned<StripePaymentMethod> {
  outcome: StripeMethodOutcome;
}

interface SetupRecord extends Owned<StripeSetupIntent> {
  returnUrl: string | null;
  mandateAcceptance: MandateAcceptance | null;
}

const DECLINE_MESSAGES: Record<string, string> = {
  card_declined: 'Your card was declined.',
  insufficient_funds: 'Your card has insufficient funds.',
  expired_card: 'Your card has expired.',
};

/** Stripe's documented test methods. Each confirmation yields a new `pm_`. */
const TEST_METHODS: Record<string, { type: StripeSavedMethodType; card?: CardDetailsInput; outcome: StripeMethodOutcome }> = {
  pm_card_visa: { type: 'card', card: { brand: 'visa', last4: '4242' }, outcome: { kind: 'succeed' } },
  pm_card_mastercard: { type: 'card', card: { brand: 'mastercard', last4: '4444' }, outcome: { kind: 'succeed' } },
  pm_card_visa_chargeDeclined: {
    type: 'card',
    card: { brand: 'visa', last4: '0002' },
    outcome: { kind: 'decline', code: 'card_declined', declineCode: 'generic_decline' },
  },
  pm_card_visa_chargeDeclinedInsufficientFunds: {
    type: 'card',
    card: { brand: 'visa', last4: '9995' },
    outcome: { kind: 'decline', code: 'card_declined', declineCode: 'insufficient_funds' },
  },
  pm_card_chargeDeclinedExpiredCard: {
    type: 'card',
    card: { brand: 'visa', last4: '0069' },
    outcome: { kind: 'decline', code: 'expired_card' },
  },
  pm_card_authenticationRequired: { type: 'card', card: { brand: 'visa', last4: '3184' }, outcome: { kind: 'authenticate' } },
  pm_usBankAccount_success: { type: 'us_bank_account', outcome: { kind: 'succeed' } },
};

function toOutcome(seed: Pick<MethodSeed, 'type' | 'outcome' | 'code' | 'declineCode'>): StripeMethodOutcome {
  const kind = seed.outcome ?? 'succeed';
  if (kind !== 'decline' && (seed.code !== undefined || seed.declineCode !== undefined)) {
    throw invalidRequest('code and declineCode apply to the decline outcome only.', 'outcome');
  }
  if (kind === 'authenticate' && seed.type !== 'card') {
    throw invalidRequest('The authenticate outcome applies to cards only.', 'outcome');
  }
  if (kind === 'microdeposits' && seed.type !== 'us_bank_account') {
    throw invalidRequest('The microdeposits outcome applies to us_bank_account only.', 'outcome');
  }
  if (kind !== 'decline') return { kind };
  return { kind, code: seed.code ?? 'card_declined', ...(seed.declineCode ? { declineCode: seed.declineCode } : {}) };
}

export function cardDetails(input: CardDetailsInput | undefined, nowUnix: number) {
  const brand = input?.brand ?? 'visa';
  const last4 = input?.last4 ?? '4242';
  return {
    brand,
    last4,
    exp_month: input?.expMonth ?? 12,
    exp_year: input?.expYear ?? new Date(nowUnix * 1000).getUTCFullYear() + 3,
    funding: input?.funding ?? 'credit',
    country: input?.country ?? 'US',
    fingerprint: fingerprint('card', brand, last4),
  };
}

export function bankDetails(input: BankDetailsInput | undefined) {
  const last4 = input?.last4 ?? '6789';
  const routingNumber = input?.routingNumber ?? '110000000';
  return {
    bank_name: input?.bankName ?? 'STRIPE TEST BANK',
    account_type: input?.accountType ?? 'checking',
    account_holder_type: input?.accountHolderType ?? 'individual',
    last4,
    routing_number: routingNumber,
    fingerprint: fingerprint('us_bank_account', routingNumber, last4),
  };
}

/** Stable per instrument, and drawn without touching the seeded ID generator. */
function fingerprint(...parts: string[]): string {
  return createHash('sha256').update(parts.join(':')).digest('hex').slice(0, 16);
}

/**
 * Payment methods, confirmation tokens, SetupIntents and mandates.
 * No I/O. Every check runs before the first change.
 */
export class SavedMethodStore {
  readonly paymentMethods = new Map<string, MethodRecord>();
  readonly confirmationTokens = new Map<string, Owned<StripeConfirmationToken>>();
  readonly setupIntents = new Map<string, SetupRecord>();
  readonly mandates = new Map<string, Owned<StripeMandate>>();

  constructor(private readonly deps: StoreDeps) {}

  reset(): void {
    this.paymentMethods.clear();
    this.confirmationTokens.clear();
    this.setupIntents.clear();
    this.mandates.clear();
  }

  // ── Seeders ───────────────────────────────────────────────────────────────

  /** `offSession` also records the succeeded off-session SetupIntent that shows the method was saved for reuse. */
  seedPaymentMethod(seed: MethodSeed & { customer?: string; offSession?: boolean; isDefault?: boolean }): StripePaymentMethod {
    const account = seed.account ?? null;
    this.deps.assertKnownAccount(account);
    if (seed.customer !== undefined) this.requireCustomer(seed.customer, account);
    const outcome = toOutcome(seed);
    const record = this.buildMethod(seed.id ?? this.deps.newId('pm'), account, seed, outcome);
    record.object.customer = seed.customer ?? null;
    record.object.metadata = { ...seed.metadata };
    if (seed.allowRedisplay) record.object.allow_redisplay = seed.allowRedisplay;
    if ((seed.offSession || seed.isDefault) && seed.customer === undefined) {
      throw invalidRequest('offSession and isDefault need a customer.', 'customer', 'parameter_missing');
    }
    this.paymentMethods.set(record.object.id, record);
    if (seed.isDefault) {
      this.deps.findCustomer(seed.customer!, account)!.invoice_settings.default_payment_method = record.object.id;
    }
    if (seed.offSession) {
      const id = this.deps.newId('seti');
      this.setupIntents.set(id, { account, returnUrl: null, mandateAcceptance: null, object: {
        id, object: 'setup_intent', status: 'succeeded', usage: 'off_session', customer: seed.customer!,
        payment_method: record.object.id, payment_method_types: [seed.type], mandate: null, next_action: null,
        last_setup_error: null, client_secret: `${id}_secret`, metadata: {}, created: this.deps.nowUnix(), livemode: false,
      } });
    }
    return record.object;
  }

  seedConfirmationToken(seed: MethodSeed & { mandateAcceptance?: MandateAcceptance }): StripeConfirmationToken {
    const account = seed.account ?? null;
    this.deps.assertKnownAccount(account);
    const outcome = toOutcome(seed);
    const token: StripeConfirmationToken = {
      id: seed.id ?? this.deps.newId('ctoken'),
      type: seed.type,
      ...(seed.type === 'card' ? { card: { ...seed.card } } : { bank: { ...seed.bank } }),
      outcome,
      mandateAcceptance: seed.mandateAcceptance ?? null,
      used: false,
    };
    this.confirmationTokens.set(token.id, { account, object: token });
    return token;
  }

  // ── Reads ─────────────────────────────────────────────────────────────────

  getPaymentMethod(id: string, account: string | null): StripePaymentMethod {
    return requireOwned(this.paymentMethods, id, account, 'payment_method').object;
  }

  getSetupIntent(id: string, account: string | null): StripeSetupIntent {
    return requireOwned(this.setupIntents, id, account, 'setup_intent').object;
  }

  getMandate(id: string, account: string | null): StripeMandate {
    return requireOwned(this.mandates, id, account, 'mandate').object;
  }

  findSetupIntent(id: string): { intent: StripeSetupIntent; returnUrl: string | null } {
    const record = requireRecord(this.setupIntents, id, 'setup_intent');
    return { intent: record.object, returnUrl: record.returnUrl };
  }

  listCustomerPaymentMethods(customerId: string, account: string | null): StripePaymentMethod[] {
    this.requireCustomer(customerId, account);
    return [...this.paymentMethods.values()]
      .filter((record) => record.account === account && record.object.customer === customerId)
      .map((record) => record.object);
  }

  listSetupIntents(account: string | null, customerId?: string): StripeSetupIntent[] {
    return [...this.setupIntents.values()]
      .filter((record) => record.account === account && (!customerId || record.object.customer === customerId))
      .map((record) => record.object);
  }

  updatePaymentMethod(id: string, metadata: Record<string, string>, account: string | null): StripePaymentMethod {
    const method = this.getPaymentMethod(id, account);
    method.metadata = { ...method.metadata, ...metadata };
    return method;
  }

  // ── Confirmation ──────────────────────────────────────────────────────────

  /**
   * Creates and immediately confirms a SetupIntent. A declined method still
   * creates the intent and then throws Stripe's 402 `card_error`.
   */
  createSetupIntent(input: SetupIntentInput, account: string | null, hostedBaseUrl: string): StripeSetupIntent {
    if (!this.deps.findCustomer(input.customer, account)) {
      throw invalidRequest(`No such customer: '${input.customer}'`, 'customer', 'resource_missing');
    }
    const source = this.resolveMethod(input, account);
    const param = input.confirmationToken ? 'confirmation_token' : 'payment_method';
    if (source.type !== input.type) {
      throw invalidRequest(
        `The PaymentMethod type ${source.type} is not in payment_method_types (${input.type}).`,
        param,
      );
    }
    if (source.existing?.object.customer && source.existing.object.customer !== input.customer) {
      throw invalidRequest('This PaymentMethod is attached to another customer.', param);
    }
    const mandateAcceptance = input.mandateAcceptance ?? source.token?.mandateAcceptance ?? null;
    if (input.type === 'us_bank_account' && !mandateAcceptance) {
      throw invalidRequest('A us_bank_account SetupIntent requires mandate_data.', 'mandate_data', 'parameter_missing');
    }

    if (source.token) source.token.used = true;
    const method = source.existing ?? this.buildMethod(this.deps.newId('pm'), account, source, source.outcome);
    this.paymentMethods.set(method.object.id, method);

    const id = this.deps.newId('seti');
    const intent: StripeSetupIntent = {
      id,
      object: 'setup_intent',
      application: null,
      automatic_payment_methods: null,
      cancellation_reason: null,
      client_secret: `${id}_secret_${this.deps.newId('sec')}`,
      created: this.deps.nowUnix(),
      customer: input.customer,
      description: null,
      excluded_payment_method_types: null,
      flow_directions: null,
      last_setup_error: null,
      latest_attempt: this.deps.newId('setatt'),
      livemode: false,
      mandate: null,
      metadata: { ...input.metadata },
      next_action: null,
      on_behalf_of: null,
      payment_method: method.object.id,
      payment_method_configuration_details: null,
      payment_method_options: null,
      payment_method_types: [input.type],
      single_use_mandate: null,
      status: 'requires_action',
      usage: input.usage,
    };
    const record: SetupRecord = { account, object: intent, returnUrl: input.returnUrl ?? null, mandateAcceptance };
    this.setupIntents.set(id, record);

    const outcome = method.outcome;
    const hostedUrl = `${hostedBaseUrl}/setup_intents/${id}`;
    switch (outcome.kind) {
      case 'succeed':
        this.succeed(record, method);
        break;
      case 'decline': {
        const message = DECLINE_MESSAGES[outcome.declineCode ?? outcome.code] ?? DECLINE_MESSAGES.card_declined;
        this.fail(record, { code: outcome.code, declineCode: outcome.declineCode, message }, method);
        throw new StripeWireError(402, message, 'card_error', outcome.code, undefined, {
          declineCode: outcome.declineCode,
          setupIntent: structuredClone(intent),
        });
      }
      case 'authenticate':
        intent.next_action = input.returnUrl
          ? { type: 'redirect_to_url', redirect_to_url: { url: hostedUrl, return_url: input.returnUrl } }
          : { type: 'use_stripe_sdk', use_stripe_sdk: { type: 'three_d_secure_redirect', stripe_js: hostedUrl } };
        break;
      case 'microdeposits':
        intent.next_action = {
          type: 'verify_with_microdeposits',
          verify_with_microdeposits: {
            arrival_date: this.deps.nowUnix() + 2 * 24 * 60 * 60,
            hosted_verification_url: hostedUrl,
            microdeposit_type: 'descriptor_code',
          },
        };
        break;
    }
    return intent;
  }

  /** Finishes the hosted authentication or microdeposit step. */
  completeSetupIntent(id: string, outcome: 'success' | 'failure'): StripeSetupIntent {
    const record = requireRecord(this.setupIntents, id, 'setup_intent');
    const intent = record.object;
    if (intent.status !== 'requires_action') {
      throw invalidRequest(
        `SetupIntent ${id} is ${intent.status}; only requires_action can be completed.`,
        undefined,
        'setup_intent_unexpected_state',
      );
    }
    const method = requireRecord(this.paymentMethods, intent.payment_method!, 'payment_method');
    if (outcome === 'success') {
      if (method.object.customer && method.object.customer !== intent.customer) {
        throw invalidRequest('This PaymentMethod is attached to another customer.', 'payment_method');
      }
      this.succeed(record, method);
    } else {
      const microdeposits = intent.next_action?.type === 'verify_with_microdeposits';
      this.fail(
        record,
        microdeposits
          ? { code: 'payment_method_microdeposit_failed', message: 'Microdeposit verification failed.' }
          : { code: 'setup_intent_authentication_failure', message: 'The provided PaymentMethod has failed authentication.' },
        method,
      );
    }
    return intent;
  }

  private succeed(record: SetupRecord, method: MethodRecord): void {
    const intent = record.object;
    intent.status = 'succeeded';
    intent.next_action = null;
    method.object.customer = intent.customer;
    if (method.object.type === 'us_bank_account') {
      const mandate = this.buildMandate(method.object.id, record.mandateAcceptance!);
      this.mandates.set(mandate.id, { account: record.account, object: mandate });
      intent.mandate = mandate.id;
    }
  }

  private fail(
    record: SetupRecord,
    error: { code: string; declineCode?: string; message: string },
    method: MethodRecord,
  ): void {
    const intent = record.object;
    intent.status = 'requires_payment_method';
    intent.next_action = null;
    intent.payment_method = null;
    intent.last_setup_error = {
      type: 'card_error',
      code: error.code,
      ...(error.declineCode ? { decline_code: error.declineCode } : {}),
      message: error.message,
      payment_method: structuredClone(method.object),
    };
  }

  private resolveMethod(input: SetupIntentInput, account: string | null) {
    if (input.confirmationToken) {
      const entry = this.confirmationTokens.get(input.confirmationToken);
      if (!entry || entry.account !== account) {
        throw invalidRequest(
          `No such confirmation_token: '${input.confirmationToken}'`,
          'confirmation_token',
          'resource_missing',
        );
      }
      if (entry.object.used) {
        throw invalidRequest('This ConfirmationToken has already been used.', 'confirmation_token');
      }
      const { type, card, bank, outcome } = entry.object;
      return { type, card, bank, outcome, token: entry.object, existing: undefined };
    }
    const id = input.paymentMethod!;
    const existing = this.paymentMethods.get(id);
    if (existing && existing.account === account) {
      return { type: existing.object.type, outcome: existing.outcome, existing, token: undefined };
    }
    const test = !existing && Object.hasOwn(TEST_METHODS, id) ? TEST_METHODS[id] : undefined;
    if (!test) {
      throw invalidRequest(`No such payment_method: '${id}'`, 'payment_method', 'resource_missing');
    }
    return { ...test, bank: undefined, existing: undefined, token: undefined };
  }

  private requireCustomer(id: string, account: string | null): void {
    if (!this.deps.findCustomer(id, account)) {
      throw invalidRequest(`No such customer: '${id}'`, 'customer', 'resource_missing');
    }
  }

  private buildMethod(
    id: string,
    account: string | null,
    source: { type: StripeSavedMethodType; card?: CardDetailsInput; bank?: BankDetailsInput },
    outcome: StripeMethodOutcome,
  ): MethodRecord {
    const now = this.deps.nowUnix();
    const base = {
      id,
      object: 'payment_method' as const,
      allow_redisplay: 'unspecified',
      billing_details: {
        address: { line1: null, line2: null, city: null, state: null, postal_code: null, country: null },
        email: null,
        name: null,
        phone: null,
        tax_id: null,
      },
      created: now,
      customer: null,
      livemode: false as const,
      metadata: {},
    };
    let object: StripePaymentMethod;
    if (source.type === 'card') {
      const card = cardDetails(source.card, now);
      object = {
        ...base,
        type: 'card',
        card: {
          ...card,
          checks: { address_line1_check: null, address_postal_code_check: null, cvc_check: 'pass' },
          display_brand: card.brand,
          generated_from: null,
          networks: { available: [card.brand], preferred: null },
          regulated_status: null,
          three_d_secure_usage: { supported: true },
          wallet: null,
        },
      };
    } else {
      object = {
        ...base,
        type: 'us_bank_account',
        us_bank_account: {
          ...bankDetails(source.bank),
          financial_connections_account: null,
          networks: { preferred: 'ach', supported: ['ach'] },
          status_details: null,
        },
      };
    }
    return { account, object, outcome };
  }

  private buildMandate(paymentMethod: string, acceptance: MandateAcceptance): StripeMandate {
    return {
      id: this.deps.newId('mandate'),
      object: 'mandate',
      customer_acceptance: {
        type: acceptance.type,
        accepted_at: this.deps.nowUnix(),
        ...(acceptance.type === 'online'
          ? { online: { ip_address: acceptance.ipAddress ?? null, user_agent: acceptance.userAgent ?? null } }
          : { offline: {} }),
      },
      livemode: false,
      multi_use: {},
      payment_method: paymentMethod,
      payment_method_details: { type: 'us_bank_account', us_bank_account: {} },
      status: 'active',
      type: 'multi_use',
    };
  }
}
