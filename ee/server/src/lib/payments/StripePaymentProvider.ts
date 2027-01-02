/**
 * StripePaymentProvider - Stripe implementation of PaymentProvider interface
 *
 * Handles invoice payments through Stripe Checkout Sessions.
 * This is separate from the existing StripeService which handles license management.
 *
 * Key responsibilities:
 * - Creating Stripe customers for clients
 * - Generating payment links (Checkout Sessions) for invoices
 * - Processing payment webhooks
 * - Retrieving payment status
 */

import Stripe from 'stripe';
import { Knex } from 'knex';
import type { PaymentLinkExpirationOptions, PaymentLinkExpirationResult } from '@alga-psa/types';
import { stripeWebhookSecretName } from '@alga-psa/types';
import { StripeTenantUnconfiguredError, verifyStripeReconciliationConfiguration, verifyStripeTenantConfiguration } from './stripeTenantAccount';
export { StripeTenantAccountMismatchError } from './stripeTenantAccount';
import { tenantDb } from '@alga-psa/db';
import { getConnection } from '@alga-psa/db';
import logger from '@alga-psa/core/logger';
import { getSecretProviderInstance } from '@alga-psa/core/secrets';
import { resolvePaymentBillingProfileId } from '@alga-psa/shared/billingClients/billingProfilePayments';
import { offSessionEvidence, toCustomerSnapshot } from './stripeImportSnapshot';
import { evaluateStripeAch, stripeObjectId, supportsStripeAchCurrency } from './stripeAchEligibility';
import { ownershipOf, type StripeCustomerSnapshot, type StripePaymentMethodSnapshot } from './stripeImportClassifier';
import { StripeAchSubmissionRejected } from './stripeAchPolicy';
import { isPaymentCustomerLinkViolation } from './paymentCustomerLink';
import { buildAutopayPaymentIntentRequest, mapStripeAutopayError, StripeAutopayPreparationError } from './stripeAutopayParams';
import {
  PaymentProvider,
  PaymentProviderCapabilities,
  CreatePaymentLinkRequest,
  PaymentLinkResult,
  PaymentWebhookEvent,
  PaymentDetails,
  PaymentStatus,
  IPaymentProviderConfig,
  IClientPaymentCustomer,
  IInvoicePaymentLink,
  CreatePaymentMethodSetupSessionRequest,
  SavedPaymentMethodDetails,
  ChargeSavedPaymentMethodRequest,
  SavedPaymentMethodChargeResult,
} from 'server/src/interfaces/payment.interfaces';

/** Stripe rejected the Checkout create request before creating a session. */
export class StripeCheckoutRejectedError extends Error {
  constructor(readonly reservationId: string, cause: Error) {
    super(cause.message, { cause });
  }
}

/**
 * Configuration for the Stripe payment provider.
 */
interface StripePaymentConfig {
  webhookSecret: string;
  publishableKey: string;
  accountId: string;
  keyMode?: string;
}

export class StripeTenantAccountUnboundError extends Error {
  readonly code = 'stripe-import/account-unbound';
  constructor() { super('stripe-import/account-unbound'); this.name = 'StripeTenantAccountUnboundError'; }
}

/** The create returned no session and an exhaustive reservation lookup found none. */
export class StripeCheckoutSessionNotObservedError extends Error {
  constructor(cause: unknown) {
    super(cause instanceof Error ? cause.message : 'Stripe Checkout submission failed', { cause });
  }
}

export class StripeCheckoutExpirationUnconfirmedError extends Error {
  constructor(readonly intent: string, readonly paymentStatus: Stripe.Checkout.Session.PaymentStatus) {
    super('Stripe did not confirm expiration of the requested Checkout session');
  }
}

type CheckoutIntentCapture = (session: Stripe.Checkout.Session, exactHistoryMatch?: boolean) => Promise<void | false>;
type PaidCheckoutAmount = Pick<PaymentDetails, 'amount' | 'currency'>;
export type CheckoutHistoryEntry = {
  intent: Stripe.PaymentIntent;
  checkout?: Stripe.Checkout.Session;
  associationVerified: boolean;
};
type CheckoutHistoryAttribution = 'invoice' | 'other' | 'uncertain';
type CheckoutHistoryCapture = (entry: CheckoutHistoryEntry) => Promise<CheckoutHistoryAttribution>;
type CheckoutHistoryOptions = { paid?: PaidCheckoutAmount; capture?: CheckoutHistoryCapture };

export type AutopaySubmissionReservation = {
  request: ChargeSavedPaymentMethodRequest;
  requestFingerprint: string;
  providerScope: string;
  authorizedAt: string;
  reservedAt: string;
  existingPaymentIds?: string[];
};

export type LegacyAutopayHistory = {
  providerScope: string;
  createdAt: string;
  processingStartedAt: string;
  request: Pick<ChargeSavedPaymentMethodRequest,
    'attemptId' | 'invoiceId' | 'amount' | 'currency' | 'customerId' | 'paymentMethodId' | 'clientId' | 'billingProfileId'>;
};

export type AutopayHistoryScope = AutopaySubmissionReservation | LegacyAutopayHistory;

export type AutopayCheckoutEvidence = Pick<Stripe.PaymentIntent, 'id' | 'status' | 'currency' | 'amount_received'> & {
  // Receipts written before nonterminal Checkout recovery have no amount.
  amount?: number;
};

// Leave an hour of margin before Stripe can prune a v1 idempotency key.
export const AUTOPAY_REPLAY_WINDOW_MS = 23 * 60 * 60 * 1000;

const stripeIntentStatuses = new Set<string>([
  'canceled', 'processing', 'requires_action', 'requires_capture', 'requires_confirmation',
  'requires_payment_method', 'succeeded',
]);

export function isStripeIntentStatus(status: unknown): boolean {
  return typeof status === 'string' && stripeIntentStatuses.has(status);
}

export class StripePaymentProvider implements PaymentProvider {
  readonly providerType = 'stripe';

  private stripe: Stripe | null = null;
  private config: StripePaymentConfig | null = null;
  private tenantId: string;
  private initPromise: Promise<void> | null = null;
  private reconciliationStripe?: Promise<Stripe>;

  constructor(tenantId: string) {
    this.tenantId = tenantId;
  }

  /**
   * Initializes the Stripe client with tenant configuration.
   */
  private async initialize(): Promise<void> {
    if (this.stripe) return;

    const knex = await getConnection();
    const row = await tenantDb(knex, this.tenantId).table<IPaymentProviderConfig>('payment_provider_configs')
      .where({ tenant: this.tenantId, provider_type: 'stripe', is_enabled: true }).first();
    if (!row) throw new StripeTenantUnconfiguredError();
    const { stripe, accountId, keyMode } = await verifyStripeTenantConfiguration(knex, this.tenantId, row);
    const secretProvider = await getSecretProviderInstance();
    const webhookSecretName = stripeWebhookSecretName(row);
    const webhookSecret = webhookSecretName ? await secretProvider.getTenantSecret(this.tenantId, webhookSecretName) : null;
    this.config = { accountId, keyMode, publishableKey: String(row.configuration.publishable_key), webhookSecret: webhookSecret || '' };
    this.stripe = stripe;
  }

  /**
   * Ensures the provider is initialized before use.
   */
  private async ensureInitialized(): Promise<void> {
    if (!this.initPromise) {
      this.initPromise = this.initialize();
    }
    await this.initPromise;
  }

  /**
   * Gets the Stripe client, initializing if needed.
   */
  private async getStripe(): Promise<Stripe> {
    await this.ensureInitialized();
    if (!this.stripe) {
      throw new Error('Stripe client not initialized');
    }
    return this.stripe;
  }

  async getVerifiedAccountId(): Promise<string> {
    await this.ensureInitialized();
    if (!this.config?.accountId) throw new StripeTenantAccountUnboundError();
    return this.config.accountId;
  }

  capabilities(): PaymentProviderCapabilities {
    return {
      supportsPaymentLinks: true,
      supportsHostedCheckout: true,
      supportsEmbeddedCheckout: true,
      supportsWebhooks: true,
      supportedCurrencies: ['USD', 'EUR', 'GBP', 'CAD', 'AUD', 'JPY', 'CHF', 'NZD', 'ARS', 'BRL', 'ZAR', 'SEK'],
      supportsPartialPayments: false, // Not implementing partial payments initially
      supportsRefunds: true,
      supportsSavedPaymentMethods: true,
    };
  }

  async createPaymentMethodSetupSession(request: CreatePaymentMethodSetupSessionRequest & { bankAccount?: boolean }): Promise<{ externalSessionId: string; url: string }> {
    const stripe = await this.getStripe();
    const metadata = { tenant_id: this.tenantId, client_id: request.clientId, billing_profile_id: request.billingProfileId, purpose: 'autopay_setup' };
    if (request.bankAccount && !supportsStripeAchCurrency(request.currency)) throw new Error('US bank accounts require USD billing');
    const session = await stripe.checkout.sessions.create({
      mode: 'setup', customer: request.customerId, currency: request.currency.toLowerCase(),
      payment_method_types: request.bankAccount ? ['us_bank_account'] : ['card'],
      ...(request.bankAccount ? { payment_method_options: { us_bank_account: { verification_method: 'automatic' as const } } } : {}),
      setup_intent_data: { metadata }, metadata, success_url: request.successUrl, cancel_url: request.cancelUrl,
    });
    if (!session.url) throw new Error('Stripe setup session did not return a URL');
    return { externalSessionId: session.id, url: session.url };
  }

  async retrieveSavedPaymentMethod(externalId: string): Promise<SavedPaymentMethodDetails> {
    const stripe = await this.getStripe();
    const pm = await stripe.paymentMethods.retrieve(externalId);
    if (pm.type !== 'card' || !pm.card || typeof pm.customer !== 'string') throw new Error('Saved payment method is not an attached card');
    return { externalPaymentMethodId: pm.id, externalCustomerId: pm.customer, brand: pm.card.brand, last4: pm.card.last4,
      expMonth: pm.card.exp_month, expYear: pm.card.exp_year, fingerprint: pm.card.fingerprint ?? null };
  }

  /**
   * How Stripe shows a saved card or bank account against one billing profile: 'attached' to its
   * mapped customer, 'unattached' (a bank account awaiting verification), or 'refused'. A request
   * that fails throws, because it says nothing about who owns the method.
   */
  async savedPaymentMethodStanding(
    paymentMethodId: string, customerId: string, clientId: string, billingProfileId: string,
  ): Promise<'attached' | 'unattached' | 'refused'> {
    const stripe = await this.getStripe();
    const accountId = await this.getVerifiedAccountId();
    let method: Stripe.PaymentMethod;
    try {
      method = await stripe.paymentMethods.retrieve(paymentMethodId);
    } catch (error) {
      if ((error as Stripe.errors.StripeError).code === 'resource_missing') return 'refused';
      throw error;
    }
    const supported = (method.type === 'card' && method.card) || (method.type === 'us_bank_account' && method.us_bank_account);
    if (!supported || ownershipOf(method.metadata ?? {}, this.tenantId, accountId, clientId, billingProfileId) === 'claimed-by-other') {
      return 'refused';
    }
    const holder = stripeObjectId(method.customer);
    if (holder === customerId) return 'attached';
    return !holder && method.type === 'us_bank_account' ? 'unattached' : 'refused';
  }

  async assertSavedPaymentMethodOwnership(paymentMethodId: string, customerId: string, clientId: string, billingProfileId: string): Promise<void> {
    if (await this.savedPaymentMethodStanding(paymentMethodId, customerId, clientId, billingProfileId) !== 'attached') {
      throw new Error('Selected payment method is not chargeable for this billing profile');
    }
  }

  async readBankSetup(customerId: string, externalId: string, setup: Stripe.SetupIntent) {
    const stripe = await this.getStripe();
    const method = await stripe.paymentMethods.retrieve(externalId);
    const bank = method.us_bank_account;
    if (method.type !== 'us_bank_account' || !bank?.last4) throw new Error('Stripe setup has no US bank account');
    if (method.customer && stripeObjectId(method.customer) !== customerId) throw new Error('Stripe bank account belongs to a different customer');
    const evidence = await this.evaluateBankAccount(customerId, method, [setup]);
    return { evidence, attached: stripeObjectId(method.customer) === customerId, bankName: bank.bank_name,
      last4: bank.last4, accountType: bank.account_type, fingerprint: bank.fingerprint };
  }

  private async evaluateBankAccount(customerId: string, method: Stripe.PaymentMethod, setups: Stripe.SetupIntent[]) {
    const stripe = await this.getStripe();
    return evaluateStripeAch(customerId, method, setups, async (id) => {
      try {
        return await stripe.mandates.retrieve(id);
      } catch (error) {
        if ((error as Stripe.errors.StripeError).code === 'resource_missing') return null;
        throw error;
      }
    });
  }

  async hasUsableBankMandate(customerId: string, methodId: string, setupId: string, mandateId: string): Promise<boolean> {
    try {
      const setup = await this.getSetupIntent(setupId);
      const method = await (await this.getStripe()).paymentMethods.retrieve(methodId);
      const evidence = await this.evaluateBankAccount(customerId, method, [setup]);
      return evidence.authorization?.mandateId === mandateId;
    } catch (error) {
      if ((error as Stripe.errors.StripeError).code === 'resource_missing') return false;
      throw error;
    }
  }

  private getAutopayReconciliationStripe(): Promise<Stripe> {
    if (this.stripe) return Promise.resolve(this.stripe);
    // The tenant can disable new collections before existing debits settle.
    // Use retained credentials only for these provider reads.
    this.reconciliationStripe ??= this.createReconciliationStripe();
    return this.reconciliationStripe;
  }

  private async createReconciliationStripe(): Promise<Stripe> {
    const knex = await getConnection();
    const row = await tenantDb(knex, this.tenantId).table<IPaymentProviderConfig>('payment_provider_configs')
      .where({ tenant: this.tenantId, provider_type: 'stripe' }).first();
    try {
      return (await verifyStripeReconciliationConfiguration(knex, this.tenantId, row)).stripe;
    } catch (error) {
      if (!(error instanceof StripeTenantUnconfiguredError)) throw error;
      throw new Error('Restore the Stripe connection to reconcile the submitted bank debit', { cause: error });
    }
  }

  async getAutopayIntent(id: string): Promise<Stripe.PaymentIntent> {
    return (await this.getAutopayReconciliationStripe()).paymentIntents.retrieve(id);
  }

  async getAutopayCharge(id: string): Promise<Stripe.Charge> {
    return (await this.getAutopayReconciliationStripe()).charges.retrieve(id);
  }

  async getSetupIntentFromCheckout(sessionId: string): Promise<Stripe.SetupIntent> {
    const session = await (await this.getStripe()).checkout.sessions.retrieve(sessionId, { expand: ['setup_intent'] });
    const setup = session.setup_intent;
    if (!setup || typeof setup === 'string') throw new Error('Stripe Checkout session has no completed SetupIntent');
    return setup as Stripe.SetupIntent;
  }

  async getSetupIntent(setupIntentId: string): Promise<Stripe.SetupIntent> {
    return (await this.getStripe()).setupIntents.retrieve(setupIntentId);
  }

  /**
   * `undefined` means several intents carry this attempt, which protected
   * attempts must keep held. `firstMatch` is for ordinary attempts, which act
   * on the first result Stripe returns.
   */
  async retrieveAttemptPaymentIntent(
    attemptId: string, intentId?: string | null, options?: { firstMatch: true },
  ): Promise<Stripe.PaymentIntent | null | undefined> {
    const stripe = await this.getStripe();
    if (intentId) {
      const intent = await stripe.paymentIntents.retrieve(intentId);
      return intent.metadata?.autopay_attempt_id === attemptId ? intent : null;
    }
    const result = await stripe.paymentIntents.search({ query: `metadata['autopay_attempt_id']:'${attemptId}'`, limit: options?.firstMatch ? 1 : 2 });
    if (!options?.firstMatch && (result.has_more || result.data.length > 1)) return undefined;
    return result.data[0] ?? null;
  }

  /** Finds a submitted bank debit, including after the tenant has disabled new collections. */
  async retrieveAchAttemptPaymentIntent(attemptId: string): Promise<Stripe.PaymentIntent | null> {
    return this.searchAttemptPaymentIntent(await this.getAutopayReconciliationStripe(), attemptId);
  }

  private async searchAttemptPaymentIntent(stripe: Stripe, attemptId: string): Promise<Stripe.PaymentIntent | null> {
    const result = await stripe.paymentIntents.search({ query: `metadata['autopay_attempt_id']:'${attemptId}'`, limit: 1 });
    return result.data[0] ?? null;
  }

  async getAutopayProviderScope(): Promise<string> {
    const stripe = await this.getStripe();
    const mode = this.config!.keyMode;
    if (!mode) throw new Error('Cannot determine Stripe autopay key mode');
    const account = await stripe.accounts.retrieve();
    if (!account.id) throw new Error('Cannot identify Stripe autopay account');
    return JSON.stringify([account.id, mode, process.env.STRIPE_API_BASE_URL ?? 'https://api.stripe.com']);
  }

  async observeReservedAutopayIntent(
    scope: AutopayHistoryScope,
    intentId: string | null,
    isResolvedCheckout?: (intent: Stripe.PaymentIntent) => Promise<boolean>,
    capturePage?: (intents: Stripe.PaymentIntent[], unidentifiedEvidence?: boolean, checkout?: AutopayCheckoutEvidence[]) => Promise<boolean>,
  ): Promise<Stripe.PaymentIntent | null | undefined> {
    if (!scope.providerScope || await this.getAutopayProviderScope() !== scope.providerScope) return undefined;
    const stripe = await this.getStripe();
    const legacy = 'createdAt' in scope;
    const startedAt = Date.parse(legacy ? scope.createdAt : scope.reservedAt);
    if (!Number.isFinite(startedAt)) return undefined;
    const { attemptId, invoiceId, amount, currency, customerId } = scope.request;

    // A legacy attempt has no recorded account or submission deadline.
    // Prove the original customer exists on this account and scan from the
    // earliest persisted attempt timestamp without a reservation cutoff.
    if (legacy) {
      const processingStartedAt = Date.parse(scope.processingStartedAt);
      if (!Number.isFinite(processingStartedAt) || startedAt > processingStartedAt) return undefined;
      const customer = await stripe.customers.retrieve(customerId);
      if (!customer || customer.deleted || customer.id !== customerId || !('created' in customer) ||
          !Number.isSafeInteger(customer.created) || customer.created <= 0 ||
          customer.created > Math.floor(processingStartedAt / 1000)) return undefined;
    }
    const day = 24 * 60 * 60 * 1000;
    const created = {
      gte: Math.floor((startedAt - day) / 1000),
      ...(legacy ? {} : { lte: Math.ceil((startedAt + 2 * day) / 1000) }),
    };
    const seen = new Set<string>();
    const usableId = (intent: Stripe.PaymentIntent) => typeof intent?.id === 'string' && /^pi_.+/.test(intent.id);
    const identifiesAttempt = (intent: Stripe.PaymentIntent) => intent?.metadata?.autopay_attempt_id === attemptId;
    const validEntry = (intent: Stripe.PaymentIntent) => {
      const customer = typeof intent?.customer === 'string' ? intent.customer : intent?.customer?.id;
      return usableId(intent) && customer === customerId && isStripeIntentStatus(intent.status) &&
        Number.isSafeInteger(intent.amount) && intent.amount >= 0 &&
        intent.metadata != null && typeof intent.metadata === 'object' && !Array.isArray(intent.metadata) &&
        typeof intent.currency === 'string' &&
        /^[a-z]{3}$/i.test(intent.currency) && ((!legacy && intent.created === undefined) ||
          (Number.isSafeInteger(intent.created) && intent.created >= created.gte && (created.lte === undefined || intent.created <= created.lte)));
    };
    const attributableCheckout = (intent: Stripe.PaymentIntent) => validEntry(intent) &&
      intent.metadata.invoice_id === invoiceId && !intent.metadata.autopay_attempt_id &&
      (intent.metadata.tenant_id === undefined || intent.metadata.tenant_id === this.tenantId) &&
      intent.currency.toUpperCase() === currency.toUpperCase() &&
      Number.isSafeInteger(intent.amount_received) && intent.amount_received >= 0 && intent.amount_received <= intent.amount &&
      (intent.status !== 'succeeded' || intent.amount_received > 0) &&
      (intent.status !== 'canceled' || intent.amount_received === 0);
    if (intentId) {
      const intent = await stripe.paymentIntents.retrieve(intentId);
      if (legacy && (!validEntry(intent) || intent.id !== intentId)) return undefined;
      if (legacy && await capturePage?.([intent]) === false) return undefined;
      return validEntry(intent) ? intent : undefined;
    }

    let match: Stripe.PaymentIntent | null = null;
    let inconclusive = false;
    let cursor: string | undefined;
    for (;;) {
      const page: Stripe.ApiList<Stripe.PaymentIntent> = await stripe.paymentIntents.list({
        customer: customerId, created, limit: 100, ...(cursor ? { starting_after: cursor } : {}),
      });
      const entries = Array.isArray(page?.data) ? page.data : [];
      const last = entries.at(-1);
      const invalidPage = !Array.isArray(page?.data) || typeof page.has_more !== 'boolean' ||
        (page.has_more && (!last || !usableId(last) || seen.has(last.id)));
      const candidates = entries.filter(identifiesAttempt);
      const checkout = entries.filter(attributableCheckout).map(({ id, status, currency, amount, amount_received }) =>
        ({ id, status, currency, amount, amount_received }));
      const unidentifiedEvidence = invalidPage || candidates.some((intent) => !usableId(intent)) ||
        entries.some((intent) => !identifiesAttempt(intent) && !validEntry(intent));
      // Journal the entire page's attributable identities, including conflicting
      // entries, before making any decision about which payment can be used.
      if (unidentifiedEvidence || candidates.length || checkout.length) {
        const captured = checkout.length
          ? await capturePage?.(candidates, unidentifiedEvidence, checkout)
          : unidentifiedEvidence ? await capturePage?.(candidates, true) : await capturePage?.(candidates);
        if (unidentifiedEvidence || captured === false) inconclusive = true;
      }
      if (invalidPage) return undefined;
      for (const intent of entries) {
        if (seen.has(intent?.id)) {
          await capturePage?.([], true);
          inconclusive = true;
          continue;
        }
        if (usableId(intent)) seen.add(intent.id);
        if (!validEntry(intent)) {
          inconclusive = true;
          continue;
        }
        const metadata = intent.metadata ?? {};
        if (identifiesAttempt(intent)) {
          if (match) inconclusive = true;
          match = intent;
          continue;
        }

        const attributedInvoice = metadata.invoice_id;
        const terminalFailure = intent.status === 'canceled' || intent.status === 'requires_payment_method';
        const ambiguous = (attributedInvoice === invoiceId && (!metadata.autopay_attempt_id || !terminalFailure))
          || (!attributedInvoice && !terminalFailure &&
            (legacy || (intent.amount === amount && intent.currency.toUpperCase() === currency.toUpperCase())));
        if (ambiguous && attributableCheckout(intent)) {
          if (!await isResolvedCheckout?.(intent)) inconclusive = true;
        } else if (ambiguous && (metadata.autopay_attempt_id || (intent.status !== 'succeeded' && intent.status !== 'canceled') ||
            intent.currency.toUpperCase() !== currency.toUpperCase() ||
            (metadata.tenant_id !== undefined && metadata.tenant_id !== this.tenantId) ||
            !await isResolvedCheckout?.(intent).catch(async (error) => {
              await capturePage?.([], true);
              throw error;
            }))) {
          await capturePage?.([], true);
          inconclusive = true;
        }
      }
      if (!page.has_more) return inconclusive ? undefined : match;
      cursor = last!.id;
    }
  }

  async updateSavedPaymentMethodMetadata(externalId: string, metadata: Record<string, string>): Promise<Record<string, string>> {
    const updated = await (await this.getStripe()).paymentMethods.update(externalId, { metadata });
    return (updated.metadata ?? {}) as Record<string, string>;
  }

  /** Stripe customer + all attached payment methods + off-session evidence, for the existing-customer import. */
  async getCustomerImportSnapshot(customerId: string): Promise<StripeCustomerSnapshot | null> {
    const stripe = await this.getStripe();
    let customer: Stripe.Customer | Stripe.DeletedCustomer;
    try {
      customer = await stripe.customers.retrieve(customerId);
    } catch (error) {
      if ((error as Stripe.errors.StripeError).code === 'resource_missing') return null;
      throw error;
    }
    if ('deleted' in customer && customer.deleted) return toCustomerSnapshot(customer, [], new Set());
    const [methods, setupIntents, paymentIntents] = await Promise.all([
      stripe.customers.listPaymentMethods(customerId, { limit: 100 }).autoPagingToArray({ limit: 500 }),
      stripe.setupIntents.list({ customer: customerId, limit: 100 }).autoPagingToArray({ limit: 500 }),
      stripe.paymentIntents.list({ customer: customerId, limit: 100 }).autoPagingToArray({ limit: 500 }),
    ]);
    const byId = new Map(methods.map((method) => [method.id, method]));
    // During microdeposit verification Stripe can leave the method unattached.
    // Include only pending SetupIntents scoped to the customer, for display.
    for (const setup of setupIntents) {
      const methodId = stripeObjectId(setup.payment_method);
      if (!methodId || byId.has(methodId) || stripeObjectId(setup.customer) !== customerId
          || setup.status !== 'requires_action' || setup.next_action?.type !== 'verify_with_microdeposits'
          || !setup.payment_method_types.includes('us_bank_account')) continue;
      try {
        byId.set(methodId, await stripe.paymentMethods.retrieve(methodId));
      } catch (error) {
        if ((error as Stripe.errors.StripeError).code !== 'resource_missing') throw error;
      }
    }
    const banks = new Map<string, StripePaymentMethodSnapshot['bank']>();
    for (const method of byId.values()) {
      const bank = method.us_bank_account;
      if (method.type !== 'us_bank_account' || !bank) continue;
      banks.set(method.id, {
        customerId: stripeObjectId(method.customer), name: bank.bank_name, last4: bank.last4,
        accountType: bank.account_type, fingerprint: bank.fingerprint,
        evidence: await this.evaluateBankAccount(customerId, method, setupIntents),
      });
    }
    return toCustomerSnapshot(customer, [...byId.values()], offSessionEvidence(setupIntents, paymentIntents), banks);
  }

  /** Lists the account's customers (without payment methods) for assisted matching. */
  async listCustomersForImport(maxCustomers = 5000): Promise<{ customers: StripeCustomerSnapshot[]; truncated: boolean }> {
    const stripe = await this.getStripe();
    const list = await stripe.customers.list({ limit: 100 }).autoPagingToArray({ limit: maxCustomers + 1 });
    return { customers: list.slice(0, maxCustomers).map((customer) => toCustomerSnapshot(customer, [], new Set())), truncated: list.length > maxCustomers };
  }

  async updateCustomerMetadata(customerId: string, metadata: Record<string, string>, idempotencyKey: string): Promise<Record<string, string>> {
    const updated = await (await this.getStripe()).customers.update(customerId, { metadata }, { idempotencyKey });
    return (updated.metadata ?? {}) as Record<string, string>;
  }

  async detachPaymentMethod(externalId: string): Promise<void> {
    const stripe = await this.getStripe();
    try {
      await stripe.paymentMethods.detach(externalId);
    } catch (error) {
      const stripeError = error as Stripe.errors.StripeError;
      const rawError = stripeError.raw as any;
      const code = stripeError.code ?? rawError?.code;
      if (code === 'resource_missing') {
        logger.warn('[StripePaymentProvider] Payment method already missing during detach', {
          tenantId: this.tenantId,
          externalId,
        });
        return;
      }
      throw error;
    }
  }

  async prepareSavedPaymentMethodCharge(request: ChargeSavedPaymentMethodRequest): Promise<(replayDeadline?: number) => Promise<SavedPaymentMethodChargeResult>> {
    const stripe = await this.getStripe();
    const charge = buildAutopayPaymentIntentRequest(this.tenantId, request);
    return async (replayDeadline) => {
      if (replayDeadline !== undefined && Date.now() >= replayDeadline) {
        throw new Error('Stripe autopay submission window closed');
      }
      try {
        const options = replayDeadline === undefined ? charge.options
          : { ...charge.options, maxNetworkRetries: 0, timeout: 30_000 };
        const intent = await stripe.paymentIntents.create(charge.params, options);
        const pending = intent.status === 'processing'
          || (replayDeadline !== undefined && (intent.status === 'requires_capture' || intent.status === 'requires_confirmation'));
        return { status: intent.status === 'succeeded' ? 'succeeded' : pending ? 'processing' : intent.status === 'requires_action' ? 'requires_action' : 'failed',
          paymentIntentId: intent.id, failureCode: intent.last_payment_error?.code, declineCode: intent.last_payment_error?.decline_code,
          message: intent.last_payment_error?.message };
      } catch (error) {
        const stripeError = error as Stripe.errors.StripeError;
        const rawError = stripeError.raw as any;
        const code = stripeError.code ?? rawError?.code;
        const mapped = mapStripeAutopayError({ type: stripeError.type, code, declineCode: rawError?.decline_code, message: stripeError.message,
          paymentIntentId: stripeError.payment_intent?.id });
        if (mapped) return mapped;
        throw error;
      }
    };
  }

  chargeSavedPaymentMethod(request: ChargeSavedPaymentMethodRequest & { achMandateId?: string }): Promise<SavedPaymentMethodChargeResult>;
  chargeSavedPaymentMethod(
    request: ChargeSavedPaymentMethodRequest,
    verifyAmount: () => Promise<number | null>,
  ): Promise<SavedPaymentMethodChargeResult | null>;
  async chargeSavedPaymentMethod(
    request: ChargeSavedPaymentMethodRequest & { achMandateId?: string },
    verifyAmount?: () => Promise<number | null>,
  ): Promise<SavedPaymentMethodChargeResult | null> {
    let stripe: Stripe | undefined;
    let charge: ReturnType<typeof buildAutopayPaymentIntentRequest>;
    try {
      stripe = await this.getStripe();
      // Complete asynchronous provider setup before the final collection check.
      // A refused amount means the Stripe submission has not started.
      const amount = verifyAmount ? await verifyAmount() : request.amount;
      if (amount === null) return null;
      charge = buildAutopayPaymentIntentRequest(this.tenantId, { ...request, amount });
    } catch (error) {
      // Nothing reached Stripe, so a bank debit is rejected rather than left ambiguous.
      if (request.achMandateId) {
        throw new StripeAchSubmissionRejected(stripe ? 'stripe_invalid_debit_request' : 'stripe_configuration_unavailable');
      }
      throw new StripeAutopayPreparationError(error);
    }
    try {
      const intent = await stripe.paymentIntents.create(charge.params,
        request.achMandateId ? { ...charge.options, maxNetworkRetries: 0 } : charge.options);
      return { status: intent.status === 'succeeded' ? 'succeeded' : intent.status === 'processing' ? 'processing' : intent.status === 'requires_action' ? 'requires_action' : 'failed',
        paymentIntentId: intent.id, failureCode: intent.last_payment_error?.code, declineCode: intent.last_payment_error?.decline_code,
        message: intent.last_payment_error?.message };
    } catch (error) {
      const stripeError = error as Stripe.errors.StripeError;
      const rawError = stripeError.raw as any;
      const code = stripeError.code ?? rawError?.code;
      const mapped = mapStripeAutopayError({ type: stripeError.type, code, declineCode: rawError?.decline_code, message: stripeError.message,
        paymentIntentId: stripeError.payment_intent?.id });
      if (request.achMandateId) {
        const intentId = stripeObjectId(stripeError.payment_intent ?? rawError?.payment_intent);
        if (intentId) return { status: 'failed', paymentIntentId: intentId };
      } else if (mapped) return mapped;
      throw error;
    }
  }

  /**
   * Gets or creates a Stripe customer for a client.
   */
  async getOrCreateCustomer(
    clientId: string, email: string, name: string, requestedBillingProfileId?: string, connection?: Knex,
  ): Promise<string> {
    const stripe = await this.getStripe();
    const knex = connection ?? await getConnection();
    // Clients created before any profile was authored have no profile row yet;
    // the shared resolver provisions their default instead of failing the link.
    const billingProfileId = await resolvePaymentBillingProfileId(knex, this.tenantId, clientId, requestedBillingProfileId);

    // Check if we already have a mapping
    const existingMapping = await tenantDb(knex, this.tenantId).table<IClientPaymentCustomer>('client_payment_customers')
      .where({
        tenant: this.tenantId,
        client_id: clientId,
        billing_profile_id: billingProfileId,
        provider_type: 'stripe',
      })
      .first();

    if (existingMapping) {
      // Verify the customer still exists in Stripe
      try {
        const customer = await stripe.customers.retrieve(existingMapping.external_customer_id);
        if (!('deleted' in customer) && customer.metadata?.tenant_id === this.tenantId &&
            (customer.metadata?.stripe_account_id === undefined || customer.metadata.stripe_account_id === this.config?.accountId) &&
            customer.metadata?.client_id === clientId &&
            (customer.metadata?.billing_profile_id === billingProfileId || (!customer.metadata?.billing_profile_id && existingMapping.billing_profile_id === billingProfileId))) {
          // Legacy mappings may omit account/profile stamps; this provider is already confined to its verified account.
          if (!customer.metadata?.billing_profile_id || customer.metadata?.stripe_account_id === undefined) {
            await stripe.customers.update(existingMapping.external_customer_id, { metadata: {
              ...customer.metadata, tenant_id: this.tenantId, client_id: clientId, billing_profile_id: billingProfileId,
              stripe_account_id: this.config?.accountId ?? '',
            } });
          }
          return existingMapping.external_customer_id;
        }
      } catch (error) {
        logger.warn('[StripePaymentProvider] Existing customer not found in Stripe, creating new', {
          tenantId: this.tenantId,
          clientId,
          oldCustomerId: existingMapping.external_customer_id,
        });
      }
    }

    // Search for existing customer by email in Stripe
    const existingCustomers = await stripe.customers.list({
      email,
      limit: 100,
    });
    const matchedCustomer = existingCustomers.data.find((customer) =>
      (customer as any).deleted !== true && customer.metadata?.tenant_id === this.tenantId &&
      customer.metadata?.stripe_account_id === this.config?.accountId && customer.metadata?.client_id === clientId &&
      customer.metadata?.billing_profile_id === billingProfileId
    );

    const createCustomer = async () => {
      // Create new customer in Stripe
      const customer = await stripe.customers.create({
        email,
        name,
        metadata: {
          tenant_id: this.tenantId,
          client_id: clientId,
          billing_profile_id: billingProfileId,
          stripe_account_id: this.config?.accountId ?? '',
          source: 'alga_psa_invoice_payment',
        },
      });
      logger.info('[StripePaymentProvider] Created new Stripe customer', {
        tenantId: this.tenantId,
        clientId,
        customerId: customer.id,
        email,
      });
      return customer.id;
    };

    let customerId: string;

    if (matchedCustomer) {
      customerId = matchedCustomer.id;
      logger.info('[StripePaymentProvider] Found existing Stripe customer by email', {
        tenantId: this.tenantId,
        clientId,
        customerId,
        email,
      });
    } else {
      customerId = await createCustomer();
    }

    // Store or update the mapping. Its own transaction, so a refused write does not abort a caller's.
    const saveMapping = () => knex.transaction(async (trx) => {
      await tenantDb(trx, this.tenantId).table<IClientPaymentCustomer>('client_payment_customers')
        .insert({
          tenant: this.tenantId,
          client_id: clientId,
          billing_profile_id: billingProfileId,
          provider_type: 'stripe',
          external_customer_id: customerId,
          email,
          metadata: { name, stripe_account_id: this.config?.accountId ?? '' },
          updated_at: trx.fn.now(),
        } as any)
        .onConflict(['tenant', 'client_id', 'billing_profile_id', 'provider_type'])
        .merge(['external_customer_id', 'email', 'metadata', 'updated_at']);
    });
    try {
      await saveMapping();
    } catch (error) {
      if (!isPaymentCustomerLinkViolation(error)) throw error;
      // The conflict target is the profile key, so a simultaneous request for this same profile can land here too.
      const holder = await tenantDb(knex, this.tenantId).table<IClientPaymentCustomer>('client_payment_customers')
        .where({ provider_type: 'stripe', external_customer_id: customerId })
        .first('client_id', 'billing_profile_id');
      if (holder?.client_id === clientId && holder.billing_profile_id === billingProfileId) return customerId;
      // That customer belongs to another profile, so this one needs its own.
      logger.warn('[StripePaymentProvider] Stripe customer is linked to another billing profile, creating a new one', {
        tenantId: this.tenantId,
        clientId,
        linkedCustomerId: customerId,
      });
      customerId = await createCustomer();
      await saveMapping();
    }

    return customerId;
  }

  /**
   * Creates a payment link (Stripe Checkout Session) for an invoice.
   */
  async prepareCheckoutSession(request: CreatePaymentLinkRequest): Promise<Stripe.Checkout.SessionCreateParams> {
    const knex = await getConnection();

    // Get or create customer
    const invoice = await tenantDb(knex, this.tenantId).table('invoices').where({ invoice_id: request.invoiceId }).first();
    const billingProfileId = request.billingProfileId ?? (invoice as any)?.billing_profile_id;
    const customerId = await this.getOrCreateCustomer(
      request.clientId,
      request.clientEmail,
      request.clientName,
      billingProfileId
    );

    // Calculate expiration (default 24 hours, max 24 hours for Stripe Checkout)
    const expiresAt = request.expiresAt || new Date(Date.now() + 24 * 60 * 60 * 1000);
    const expiresAtUnix = Math.floor(expiresAt.getTime() / 1000);

    return {
      mode: 'payment',
      customer: customerId,
      line_items: [
        {
          price_data: {
            currency: request.currency.toLowerCase(),
            product_data: {
              name: request.description,
              description: `Payment for Invoice`,
            },
            unit_amount: request.amount, // Already in cents
          },
          quantity: 1,
        },
      ],
      metadata: {
        ...request.metadata,
        tenant_id: this.tenantId,
        invoice_id: request.invoiceId,
        client_id: request.clientId,
      },
      success_url: request.successUrl,
      cancel_url: request.cancelUrl || request.successUrl.replace('/payment-success', ''),
      expires_at: expiresAtUnix,
      payment_intent_data: {
        metadata: {
          ...request.metadata,
          tenant_id: this.tenantId,
          invoice_id: request.invoiceId,
          client_id: request.clientId,
        },
      },
    };
  }

  /**
   * Recover the exact session reserved by PSA. The fixed expiry bounds how
   * long any in-flight request can create a session, even after Stripe prunes
   * the idempotency key. Search the reserved customer before releasing it.
   */
  async submitReservedCheckout(
    params: Stripe.Checkout.SessionCreateParams,
    reservationId: string,
    reconcileOnly = false,
    observeMatch?: (session: Stripe.Checkout.Session) => Promise<void>,
  ): Promise<Stripe.Checkout.Session | null> {
    const stripe = await this.getStripe();
    const { customer: customerId, expires_at: expiresAt } = params;
    if (!customerId || typeof expiresAt !== 'number' || !Number.isSafeInteger(expiresAt)) {
      throw new Error('Stripe Checkout reservation has no customer or fixed expiry');
    }
    const expiryReached = () => Date.now() >= expiresAt * 1000;
    const lookup = async () => {
      const customer = await stripe.customers.retrieve(customerId);
      if (customer.deleted || customer.id !== customerId) throw new Error('Reserved Checkout customer could not be verified');

      // Only an explicit terminal page proves absence. An incomplete response
      // or a cursor that fails to advance must leave the reservation protected.
      let cursor: string | undefined;
      let match: Stripe.Checkout.Session | null = null;
      const cursors = new Set<string>();
      for (;;) {
        const page: Stripe.ApiList<Stripe.Checkout.Session> = await stripe.checkout.sessions.list({
          customer: customerId, limit: 100, ...(cursor ? { starting_after: cursor } : {}),
        });
        if (!Array.isArray(page.data)) throw new Error('Incomplete Stripe Checkout reservation lookup');
        let pageError: string | undefined;
        for (const [index, session] of page.data.entries()) {
          if (typeof session?.id !== 'string' || !session.id) {
            pageError ??= 'Incomplete Stripe Checkout reservation lookup';
            continue;
          }
          const reservation = session.metadata?.psa_checkout_reservation;
          const linkId = session.metadata?.payment_link_id;
          if (reservation !== reservationId && linkId !== reservationId) continue;
          const sessionCustomer = typeof session.customer === 'string' ? session.customer : session.customer?.id;
          if (sessionCustomer !== customerId ||
              (reservation !== undefined && reservation !== reservationId) ||
              (linkId !== undefined && linkId !== reservationId)) {
            pageError ??= 'Stripe Checkout session does not match the reservation';
            continue;
          }
          // Save positive evidence before any later page or candidate can
          // interrupt the search. The caller still needs the exhaustive result.
          if (page.has_more !== false || index < page.data.length - 1 || match || pageError) await observeMatch?.(session);
          if (match) pageError ??= 'Ambiguous Stripe Checkout reservation lookup';
          match = session;
        }
        if (pageError || typeof page.has_more !== 'boolean') {
          throw new Error(pageError ?? 'Incomplete Stripe Checkout reservation lookup');
        }
        if (!page.has_more) return match;
        cursor = page.data.at(-1)?.id;
        if (!cursor || cursors.has(cursor)) throw new Error('Incomplete Stripe Checkout reservation lookup');
        cursors.add(cursor);
      }
    };
    if (expiryReached()) return lookup();
    if (reconcileOnly) {
      const found = await lookup();
      if (found) return found;
      throw new Error('Stripe Checkout creation is still pending');
    }
    let created: Stripe.Checkout.Session;
    try {
      created = await stripe.checkout.sessions.create(params, { idempotencyKey: `invoice-checkout:${reservationId}` });
    } catch (error) {
      const found = await lookup();
      if (found) return found;
      // Keep the reservation if this lookup started before the fixed expiry.
      throw new StripeCheckoutSessionNotObservedError(error);
    }
    // A replay can return the original snapshot. Save any payment it named
    // before asking for a newer snapshot or scanning the reservation history.
    if (created.payment_intent) await observeMatch?.(created);
    try {
      const session = await stripe.checkout.sessions.retrieve(created.id);
      if (session.id !== created.id) throw new Error('Stripe returned a different Checkout session');
      return session;
    } catch (error) {
      const found = await lookup();
      if (found) return found;
      throw error;
    }
  }

  async createPaymentLink(request: CreatePaymentLinkRequest): Promise<PaymentLinkResult> {
    const stripe = await this.getStripe();
    const knex = await getConnection();

    // Get or create customer
    const invoice = await tenantDb(knex, this.tenantId).table('invoices').where({ invoice_id: request.invoiceId }).first();
    const billingProfileId = request.billingProfileId ?? (invoice as any)?.billing_profile_id;
    const customerId = await this.getOrCreateCustomer(
      request.clientId,
      request.clientEmail,
      request.clientName,
      billingProfileId
    );

    // Calculate expiration (default 24 hours, max 24 hours for Stripe Checkout)
    const expiresAt = request.expiresAt || new Date(Date.now() + 24 * 60 * 60 * 1000);
    const expiresAtUnix = Math.floor(expiresAt.getTime() / 1000);

    const reservationId = await request.reserveCheckout?.();
    const metadata = {
      ...request.metadata,
      ...(reservationId ? { payment_link_id: reservationId } : {}),
      tenant_id: this.tenantId,
      invoice_id: request.invoiceId,
      client_id: request.clientId,
    };

    const idempotencyKey = reservationId ? `checkout:${this.tenantId}:${reservationId}` : undefined;
    let submissions = 0;
    const trackSubmission = (event: Stripe.RequestEvent) => {
      if (event.idempotency_key === idempotencyKey) submissions += 1;
    };
    if (idempotencyKey) stripe.on('request', trackSubmission);

    // Create Stripe Checkout Session
    let session: Stripe.Checkout.Session;
    try {
      session = await stripe.checkout.sessions.create({
        mode: 'payment',
        customer: customerId,
        line_items: [
          {
            price_data: {
              currency: request.currency.toLowerCase(),
              product_data: {
                name: request.description,
                description: `Payment for Invoice`,
              },
              unit_amount: request.amount, // Already in cents
            },
            quantity: 1,
          },
        ],
        metadata,
        success_url: request.successUrl,
        cancel_url: request.cancelUrl || request.successUrl.replace('/payment-success', ''),
        expires_at: expiresAtUnix,
        payment_intent_data: {
          metadata,
        },
      }, idempotencyKey ? { idempotencyKey, maxNetworkRetries: 0 } : undefined);
    } catch (error) {
      // The SDK can retry a closed socket even with maxNetworkRetries: 0.
      // A rejection after an ambiguous attempt is not proof of non-creation.
      if (reservationId && submissions === 1 && error instanceof Stripe.errors.StripeInvalidRequestError &&
          error.statusCode === 400 && error.rawType === 'invalid_request_error' &&
          error.code !== 'idempotency_key_in_use') {
        throw new StripeCheckoutRejectedError(reservationId, error);
      }
      throw error;
    } finally {
      if (idempotencyKey) stripe.off('request', trackSubmission);
    }

    // Store the payment link
    const linkRecord: Partial<IInvoicePaymentLink> = {
      tenant: this.tenantId,
      invoice_id: request.invoiceId,
      provider_type: 'stripe',
      external_link_id: session.id,
      url: session.url!,
      amount: request.amount,
      currency: request.currency.toUpperCase(),
      status: 'active',
      expires_at: expiresAt.toISOString(),
      metadata: {
        stripe_customer_id: customerId,
        payment_intent: typeof session.payment_intent === 'string' ? session.payment_intent : session.payment_intent?.id ?? null,
        collection_guarded: Boolean(reservationId),
      },
    };

    if (reservationId) {
      const updated = await tenantDb(knex, this.tenantId).table('invoice_payment_links')
        .where({ invoice_id: request.invoiceId, link_id: reservationId, status: 'checkout_creating' })
        .update(linkRecord);
      if (updated !== 1) throw new Error('Unable to associate the Stripe session with its checkout reservation');
    } else {
      // Legacy replacement behavior for tenants with the collection guard disabled.
      await tenantDb(knex, this.tenantId).table('invoice_payment_links')
        .where({
          tenant: this.tenantId,
          invoice_id: request.invoiceId,
          provider_type: 'stripe',
          status: 'active',
        })
        .update({
          status: 'cancelled',
          metadata: knex.raw(`metadata || '{"replaced": true}'::jsonb`),
        });

      await tenantDb(knex, this.tenantId).table<IInvoicePaymentLink>('invoice_payment_links').insert(linkRecord as any);
    }

    logger.info('[StripePaymentProvider] Created payment link', {
      tenantId: this.tenantId,
      invoiceId: request.invoiceId,
      sessionId: session.id,
      amount: request.amount,
      currency: request.currency,
    });

    return {
      paymentLinkId: reservationId ?? session.id,
      externalLinkId: session.id,
      url: session.url!,
      expiresAt,
      provider: 'stripe',
    };
  }

  /**
   * Expires a Checkout Session that no longer matches the invoice balance.
   */
  async expirePaymentLink(
    externalLinkId: string,
    options?: PaymentLinkExpirationOptions,
  ): Promise<PaymentLinkExpirationResult | void> {
    const stripe = await this.getStripe();
    const session = await stripe.checkout.sessions.expire(externalLinkId);
    const intent = typeof session.payment_intent === 'string' ? session.payment_intent : session.payment_intent?.id;
    if (session.id !== externalLinkId || session.status !== 'expired') {
      if (options?.requirePaymentVerification && session.id === externalLinkId && intent) {
        throw new StripeCheckoutExpirationUnconfirmedError(intent, session.payment_status);
      }
      if (options?.requirePaymentVerification) {
        throw new Error('Stripe did not confirm expiration of the requested Checkout session');
      }
      return;
    }
    // A protected collection must establish the outcome of any associated payment.
    if (options?.requirePaymentVerification &&
        (session.payment_status !== 'unpaid' || session.payment_intent || options.expectedPaymentIntentId)) {
      return { paymentIntentId: intent };
    }
  }

  /**
   * Verifies the signature of a Stripe webhook payload.
   */
  verifyWebhookSignature(payload: string, signature: string): boolean {
    // Note: This is synchronous but we need the webhook secret
    // In practice, this should be called after initialization
    if (!this.config?.webhookSecret) {
      throw new Error('Stripe webhook secret not configured');
    }

    try {
      // Stripe's constructEvent throws if signature is invalid
      Stripe.webhooks.constructEvent(payload, signature, this.config.webhookSecret);
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Parses a Stripe webhook payload into a PaymentWebhookEvent.
   */
  parseWebhookEvent(payload: string): PaymentWebhookEvent {
    const event = JSON.parse(payload) as Stripe.Event;

    let invoiceId: string | undefined;
    let amount: number | undefined;
    let currency: string | undefined;
    let status: PaymentStatus = 'pending';
    let externalLinkId: string | undefined;
    let paymentIntentId: string | undefined;
    let customerId: string | undefined;
    let billingProfileId: string | undefined;
    let autopayAttemptId: string | undefined;
    let externalPaymentMethodId: string | undefined;
    let setupIntentId: string | undefined;

    // Extract data based on event type
    switch (event.type) {
      case 'checkout.session.async_payment_failed':
      case 'checkout.session.async_payment_succeeded':
      case 'checkout.session.completed': {
        const session = event.data.object as Stripe.Checkout.Session;
        if (session.mode === 'setup') {
          billingProfileId = session.metadata?.billing_profile_id;
          setupIntentId = session.setup_intent as string;
          customerId = session.customer as string;
          externalLinkId = session.id;
          status = 'succeeded';
          break;
        }
        invoiceId = session.metadata?.invoice_id;
        amount = session.amount_total || undefined;
        currency = session.currency?.toUpperCase();
        customerId = session.customer as string;
        // The Checkout Session id is always known (unlike payment_intent, which
        // is null until confirmation under apiVersion 2024-12-18.acacia).
        externalLinkId = session.id;
        paymentIntentId = typeof session.payment_intent === 'string' ? session.payment_intent : session.payment_intent?.id;

        if (event.type === 'checkout.session.async_payment_failed') {
          status = 'failed';
        } else if (session.payment_status === 'paid') {
          status = 'succeeded';
        } else if (session.payment_status === 'unpaid') {
          status = 'pending';
        }
        break;
      }

      case 'payment_intent.processing':
      case 'payment_intent.canceled':
      case 'payment_intent.succeeded': {
        const paymentIntent = event.data.object as Stripe.PaymentIntent;
        invoiceId = paymentIntent.metadata?.invoice_id;
        billingProfileId = paymentIntent.metadata?.billing_profile_id;
        autopayAttemptId = paymentIntent.metadata?.autopay_attempt_id;
        amount = paymentIntent.amount;
        currency = paymentIntent.currency?.toUpperCase();
        customerId = paymentIntent.customer as string;
        paymentIntentId = paymentIntent.id;
        status = this.mapPaymentIntentStatus(paymentIntent.status);
        break;
      }

      case 'payment_intent.payment_failed': {
        const paymentIntent = event.data.object as Stripe.PaymentIntent;
        invoiceId = paymentIntent.metadata?.invoice_id;
        billingProfileId = paymentIntent.metadata?.billing_profile_id;
        autopayAttemptId = paymentIntent.metadata?.autopay_attempt_id;
        amount = paymentIntent.amount;
        currency = paymentIntent.currency?.toUpperCase();
        customerId = paymentIntent.customer as string;
        paymentIntentId = paymentIntent.id;
        status = 'failed';
        break;
      }

      case 'checkout.session.expired': {
        const session = event.data.object as Stripe.Checkout.Session;
        invoiceId = session.metadata?.invoice_id;
        customerId = session.customer as string;
        externalLinkId = session.id;
        paymentIntentId = typeof session.payment_intent === 'string'
          ? session.payment_intent : session.payment_intent?.id;
        status = 'cancelled';
        break;
      }

      case 'charge.refunded': {
        const charge = event.data.object as Stripe.Charge;
        invoiceId = charge.metadata?.invoice_id;
        // Use amount_refunded to get the refunded amount
        amount = charge.amount_refunded;
        currency = charge.currency?.toUpperCase();
        customerId = charge.customer as string;
        paymentIntentId = typeof charge.payment_intent === 'string' ? charge.payment_intent : charge.payment_intent?.id;
        status = charge.refunded ? 'refunded' : 'partially_refunded';
        break;
      }

      case 'setup_intent.succeeded':
      case 'setup_intent.requires_action':
      case 'setup_intent.canceled':
      case 'setup_intent.setup_failed': {
        const setup = event.data.object as Stripe.SetupIntent;
        billingProfileId = setup.metadata?.billing_profile_id;
        setupIntentId = setup.id;
        customerId = setup.customer as string;
        externalPaymentMethodId = setup.payment_method as string;
        status = event.type.endsWith('.succeeded') ? 'succeeded' : 'failed';
        break;
      }

      case 'payment_method.detached':
      case 'payment_method.updated':
      case 'payment_method.automatically_updated': {
        const method = event.data.object as Stripe.PaymentMethod;
        externalPaymentMethodId = method.id;
        customerId = method.customer as string;
        billingProfileId = method.metadata?.billing_profile_id;
        status = 'pending';
        break;
      }

      default:
        // For other events, try to extract common fields
        const obj = event.data.object as any;
        invoiceId = obj.metadata?.invoice_id;
        customerId = obj.customer;
        break;
    }

    return {
      eventId: event.id,
      eventType: event.type,
      provider: 'stripe',
      payload: event,
      invoiceId,
      amount,
      currency,
      status,
      externalLinkId,
      paymentIntentId,
      customerId,
      billingProfileId,
      autopayAttemptId,
      externalPaymentMethodId,
      setupIntentId,
    };
  }

  /**
   * Retrieves details about a specific payment.
   */
  async getPaymentDetails(paymentId: string): Promise<PaymentDetails> {
    const stripe = await this.getStripe();

    // paymentId could be a PaymentIntent ID or Charge ID
    let paymentIntent: Stripe.PaymentIntent;

    if (paymentId.startsWith('pi_')) {
      paymentIntent = await stripe.paymentIntents.retrieve(paymentId, {
        expand: ['latest_charge'],
      });
    } else if (paymentId.startsWith('ch_')) {
      const charge = await stripe.charges.retrieve(paymentId);
      if (!charge.payment_intent) {
        throw new Error('Charge has no associated payment intent');
      }
      paymentIntent = await stripe.paymentIntents.retrieve(charge.payment_intent as string, {
        expand: ['latest_charge'],
      });
    } else {
      throw new Error(`Invalid payment ID format: ${paymentId}`);
    }

    const charge = paymentIntent.latest_charge as Stripe.Charge | null;

    return {
      paymentId: paymentIntent.id,
      status: this.mapPaymentIntentStatus(paymentIntent.status),
      amount: paymentIntent.amount,
      currency: paymentIntent.currency.toUpperCase(),
      createdAt: new Date(paymentIntent.created * 1000),
      completedAt: paymentIntent.status === 'succeeded'
        ? new Date(paymentIntent.created * 1000)
        : undefined,
      paymentMethodType: charge?.payment_method_details?.type,
      cardLast4: charge?.payment_method_details?.card?.last4 ?? undefined,
      cardBrand: charge?.payment_method_details?.card?.brand ?? undefined,
      receiptUrl: charge?.receipt_url || undefined,
      metadata: paymentIntent.metadata,
    };
  }

  /** Corroborate closure against complete customer history when resolving an interrupted read. */
  async getVerifiedUnusedCheckout(
    externalLinkId: string,
    capture?: CheckoutIntentCapture,
    onHistoryExhausted?: () => void,
    history?: CheckoutHistoryOptions,
  ): Promise<PaymentDetails | null> {
    return this.readCheckoutStatus(externalLinkId, true, capture, onHistoryExhausted, history);
  }

  async getProtectedCheckoutStatus(
    externalLinkId: string,
    capture: CheckoutIntentCapture,
  ): Promise<PaymentDetails | null> {
    return this.readCheckoutStatus(externalLinkId, false, capture);
  }

  private async verifyCheckoutPaymentHistory(
    stripe: Stripe, session: Stripe.Checkout.Session, customer: string,
    capture?: CheckoutIntentCapture,
    onHistoryExhausted?: () => void,
    captureHistory?: CheckoutHistoryCapture,
    paidIntent?: Stripe.PaymentIntent,
  ): Promise<Stripe.Checkout.Session | null> {
    // Stripe timestamps have second precision. Include both boundaries so a
    // payment at expiry cannot be missed, but later invoices cannot block recovery.
    if (!Number.isSafeInteger(session.created) || session.created <= 0 ||
        !Number.isSafeInteger(session.expires_at) || session.expires_at < session.created) return null;
    const created = { gte: session.created, lte: session.expires_at };
    const seen = new Set<string>();
    let cursor: string | undefined;
    let associated: Stripe.Checkout.Session | undefined;
    let conflict = false;
    let paidIntentFound = false;
    let uncertain = false;
    for (;;) {
      const page: Stripe.ApiList<Stripe.PaymentIntent> = await stripe.paymentIntents.list({
        customer, created, limit: 100, ...(cursor ? { starting_after: cursor } : {}),
      });
      if (!Array.isArray(page.data) || typeof page.has_more !== 'boolean' ||
          (page.has_more && !page.data.length)) return null;
      for (const intent of page.data) {
        if (!intent?.id?.startsWith('pi_') || seen.has(intent.id) || intent.customer !== customer ||
            (intent.created !== undefined && (!Number.isSafeInteger(intent.created) ||
              intent.created < created.gte || intent.created > created.lte))) return null;
        seen.add(intent.id);

        let matches: Stripe.ApiList<Stripe.Checkout.Session>;
        try {
          matches = await stripe.checkout.sessions.list({ payment_intent: intent.id, limit: 1 });
        } catch (error) {
          await captureHistory?.({ intent, associationVerified: false });
          throw error;
        }
        const [other] = Array.isArray(matches.data) ? matches.data : [];
        const associationVerified = Array.isArray(matches.data) && matches.has_more === false &&
          (matches.data.length === 0 || (matches.data.length === 1 && Boolean(other?.id) &&
            other.customer === customer && other.payment_intent === intent.id));
        const exact = associationVerified && other?.id === session.id;
        const validIntent = Boolean(intent.status && Number.isSafeInteger(intent.amount) &&
          intent.amount > 0 && /^[a-z]{3}$/i.test(intent.currency));
        const validCheckout = other?.mode === 'payment' && Boolean(other.status && other.payment_status);
        const observed = exact ? { ...other, payment_intent: intent } : undefined;
        const attribution = captureHistory
          ? await captureHistory({
              intent, checkout: associationVerified ? other : undefined,
              associationVerified: associationVerified && validIntent && (!other || validCheckout),
            })
          : undefined;

        if (!associationVerified || (!captureHistory && !exact)) return null;
        if (attribution === 'uncertain') {
          uncertain = true;
        } else if (observed) {
          const valid = validCheckout && validIntent;
          const captured = captureHistory ? undefined : await capture?.(observed, valid);
          if (!valid || (paidIntent && (captured === false || attribution === 'other'))) return null;
          if (paidIntent && intent.id === paidIntent.id) {
            if (other.status !== 'complete' || other.payment_status !== 'paid' ||
                intent.status !== 'succeeded' || intent.amount !== paidIntent.amount ||
                intent.currency.toUpperCase() !== paidIntent.currency.toUpperCase() ||
                other.amount_total !== paidIntent.amount ||
                other.currency?.toUpperCase() !== paidIntent.currency.toUpperCase()) return null;
            paidIntentFound = true;
          }
          if (associated) conflict = true;
          associated = observed;
        } else if (attribution === 'invoice' && !paidIntent) {
          // A payment for this invoice outside the exact session cannot prove
          // the session unused. Its observation is already durable.
          uncertain = true;
        }
        cursor = intent.id;
      }
      if (!page.has_more) {
        if (uncertain || (paidIntent && !paidIntentFound)) return null;
        onHistoryExhausted?.();
        if (paidIntent) return session;
        return conflict ? null : associated ?? session;
      }
    }
  }

  /** Retrieves the current status of a payment link/Checkout session. */
  async getPaymentLinkStatus(externalLinkId: string): Promise<PaymentDetails | null> {
    return this.readCheckoutStatus(externalLinkId, false);
  }

  private async readCheckoutStatus(
    externalLinkId: string,
    verifyClosure: boolean,
    capture?: CheckoutIntentCapture,
    onHistoryExhausted?: () => void,
    history?: CheckoutHistoryOptions,
  ): Promise<PaymentDetails | null> {
    const { paid, capture: captureHistory } = history ?? {};
    if (paid && !capture) return null;
    let captureFailed = false;
    const journal = capture && (async (session: Stripe.Checkout.Session, exactHistoryMatch?: boolean) => {
      try {
        return await capture(session, exactHistoryMatch);
      } catch (error) {
        captureFailed = true;
        throw error;
      }
    });
    const stripe = await this.getStripe();

    try {
      let session: Stripe.Checkout.Session = await stripe.checkout.sessions.retrieve(externalLinkId, {
        expand: verifyClosure ? ['payment_intent', 'customer'] : ['payment_intent'],
      });
      if ((capture || verifyClosure) && session.id !== externalLinkId) return null;
      if ((capture || verifyClosure) && session.mode && session.mode !== 'payment') {
        await journal?.(session);
        return null;
      }
      const intent = session.payment_intent;
      if (typeof intent === 'string' || ((capture || verifyClosure) && intent &&
          (!Number.isSafeInteger(intent.amount) || !intent.currency ||
           (session.status === 'open' &&
            (session.amount_total !== intent.amount || session.currency !== intent.currency))))) {
        await journal?.(session);
        return null;
      }

      if (verifyClosure) {
        const customer = session.customer;
        if (session.mode !== 'payment') {
          await journal?.(session);
          return null;
        }
        if (paid || intent === null || intent?.status === 'canceled') {
          const captured = intent ? await journal?.(session) : undefined;
          const closed = paid
            ? session.status === 'complete' && session.payment_status === 'paid' &&
              intent?.id?.startsWith('pi_') && intent.status === 'succeeded' &&
              intent.amount === paid.amount && intent.currency?.toUpperCase() === paid.currency &&
              session.amount_total === paid.amount && session.currency?.toUpperCase() === paid.currency &&
              captured !== false
            : (session.status === 'expired' || (session.status === 'complete' && intent !== null)) &&
              session.payment_status === 'unpaid';
          if (!closed || !customer || typeof customer === 'string' || customer.deleted ||
              !customer.id?.startsWith('cus_') ||
              ('metadata' in customer && customer.metadata?.tenant_id !== undefined &&
                customer.metadata.tenant_id !== this.tenantId) ||
              (intent?.customer != null && intent.customer !== customer.id)) return null;
          const verified = await this.verifyCheckoutPaymentHistory(
            stripe, session, customer.id, journal, onHistoryExhausted,
            captureHistory && (async (entry) => {
              try {
                return await captureHistory(entry);
              } catch (error) {
                captureFailed = true;
                throw error;
              }
            }), paid ? intent ?? undefined : undefined,
          );
          if (!verified) return null;
          session = verified;
        } else if (!intent) {
          return null;
        }
      }

      const checkout = {
        sessionId: session.id,
        url: session.url,
        status: session.status,
        paymentStatus: session.payment_status,
        metadata: session.metadata ?? undefined,
      };
      if (typeof session.payment_intent === 'string') return null;
      if (!session.payment_intent) {
        // Recovery journals incomplete sessions; ordinary status reads refuse them.
        if (!capture && !verifyClosure && (session.amount_total === null || !session.currency)) return null;
        // Session exists but no payment yet
        return {
          paymentId: session.id,
          status: session.status === 'expired' ? 'cancelled' : 'pending',
          amount: session.amount_total || 0,
          currency: session.currency?.toUpperCase() ?? '',
          createdAt: new Date(session.created * 1000),
          metadata: session.metadata || undefined,
          checkout,
        };
      }

      const paymentIntent = session.payment_intent as Stripe.PaymentIntent;
      return {
        paymentId: paymentIntent.id,
        status: this.mapPaymentIntentStatus(paymentIntent.status),
        amount: paymentIntent.amount,
        currency: paymentIntent.currency.toUpperCase(),
        createdAt: new Date(paymentIntent.created * 1000),
        completedAt: paymentIntent.status === 'succeeded'
          ? new Date(paymentIntent.created * 1000)
          : undefined,
        metadata: paymentIntent.metadata,
        checkout: { ...checkout, intentStatus: paymentIntent.status, intentHasFailure: Boolean(paymentIntent.last_payment_error) },
      };
    } catch (error) {
      if (captureFailed) throw error;
      logger.warn('[StripePaymentProvider] Failed to get payment link status', {
        tenantId: this.tenantId,
        externalLinkId,
        error: error instanceof Error ? error.message : 'Unknown error',
      });
      return null;
    }
  }

  /**
   * Maps Stripe PaymentIntent status to our PaymentStatus.
   */
  private mapPaymentIntentStatus(status: Stripe.PaymentIntent.Status): PaymentStatus {
    switch (status) {
      case 'succeeded':
        return 'succeeded';
      case 'processing':
        return 'processing';
      case 'requires_action':
      case 'requires_confirmation':
      case 'requires_payment_method':
        return 'requires_action';
      case 'canceled':
        return 'cancelled';
      default:
        return 'pending';
    }
  }

  /**
   * Creates a static instance for webhook verification (before tenant is known).
   */
  static async createForWebhookVerification(): Promise<StripePaymentProvider> {
    // For initial webhook verification, we use a temporary instance
    // The actual tenant will be determined from the event payload
    const provider = new StripePaymentProvider('system');
    await provider.ensureInitialized();
    return provider;
  }

  /**
   * Gets the publishable key for client-side Stripe initialization.
   */
  async getPublishableKey(): Promise<string> {
    await this.ensureInitialized();
    if (!this.config?.publishableKey) {
      throw new Error('Stripe publishable key not configured');
    }
    return this.config.publishableKey;
  }
}

/**
 * Factory function to create a StripePaymentProvider for a tenant.
 */
export function createStripePaymentProvider(tenantId: string): StripePaymentProvider {
  return new StripePaymentProvider(tenantId);
}
