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
import { tenantDb } from '@alga-psa/db';
import { getConnection } from '@alga-psa/db';
import logger from '@alga-psa/core/logger';
import { getSecretProviderInstance } from '@alga-psa/core/secrets';
import { resolvePaymentBillingProfileId } from '@alga-psa/shared/billingClients/billingProfilePayments';
import { offSessionEvidence, toCustomerSnapshot } from './stripeImportSnapshot';
import { evaluateStripeAch, stripeObjectId, supportsStripeAchCurrency } from './stripeAchEligibility';
import type { StripeCustomerSnapshot, StripePaymentMethodSnapshot } from './stripeImportClassifier';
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
  secretKey: string;
  webhookSecret: string;
  publishableKey: string;
}

/**
 * Gets Stripe configuration from tenant-specific settings or environment.
 */
async function getStripePaymentConfig(tenantId: string, includeDisabled = false): Promise<StripePaymentConfig | null> {
  const knex = await getConnection();
  const secretProvider = await getSecretProviderInstance();

  // First check for tenant-specific configuration
  const config = await tenantDb(knex, tenantId).table<IPaymentProviderConfig>('payment_provider_configs')
    .where({
      tenant: tenantId,
      provider_type: 'stripe',
      ...(!includeDisabled ? { is_enabled: true } : {}),
    })
    .first();

  if (config?.credentials_vault_path) {
    // Use tenant-specific credentials from vault
    const secretKey = await secretProvider.getTenantSecret(tenantId, 'stripe_payment_secret_key');
    const publishableKey = config.configuration?.publishable_key as string;

    if (secretKey && publishableKey) {
      // Webhook secret is optional - only needed for verifying incoming webhooks
      const webhookSecret = await secretProvider.getTenantSecret(tenantId, 'stripe_payment_webhook_secret') || '';
      return { secretKey, webhookSecret, publishableKey };
    }
    if (includeDisabled) return null;
  }

  // Fall back to global/environment configuration
  let secretKey = await secretProvider.getAppSecret('stripe_secret_key');
  if (!secretKey && process.env.STRIPE_SECRET_KEY) {
    secretKey = process.env.STRIPE_SECRET_KEY;
  }

  let webhookSecret = await secretProvider.getAppSecret('stripe_payment_webhook_secret');
  // Fall back to the main webhook secret if payment-specific not set
  if (!webhookSecret) {
    webhookSecret = await secretProvider.getAppSecret('stripe_webhook_secret');
  }

  let publishableKey = await secretProvider.getAppSecret('stripe_publishable_key');
  if (!publishableKey && process.env.NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY) {
    publishableKey = process.env.NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY;
  }

  if (!secretKey || !webhookSecret || !publishableKey) {
    return null;
  }

  return { secretKey, webhookSecret, publishableKey };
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

    this.config = await getStripePaymentConfig(this.tenantId);
    if (!this.config) {
      throw new Error('Stripe payment configuration not found for tenant');
    }

    this.stripe = this.createClient(this.config.secretKey);
  }

  private createClient(secretKey: string): Stripe {
    const clientOptions: Stripe.StripeConfig = {
      apiVersion: '2024-12-18.acacia' as any,
      typescript: true,
    };

    // Test-only endpoint override: an explicit STRIPE_API_BASE_URL points the
    // Stripe SDK at a local emulator. With the variable absent, construction is
    // byte-for-byte equivalent to the production path and uses Stripe's normal
    // API endpoint.
    const apiBaseUrl = process.env.STRIPE_API_BASE_URL;
    if (apiBaseUrl) {
      let parsed: URL;
      try {
        parsed = new URL(apiBaseUrl);
      } catch {
        throw new Error(`Invalid STRIPE_API_BASE_URL: ${apiBaseUrl}`);
      }
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        throw new Error(`Invalid STRIPE_API_BASE_URL protocol: ${parsed.protocol}`);
      }
      clientOptions.host = parsed.hostname;
      if (parsed.port) {
        clientOptions.port = Number(parsed.port);
      }
      clientOptions.protocol = parsed.protocol === 'https:' ? 'https' : 'http';
      logger.info('[StripePaymentProvider] Using STRIPE_API_BASE_URL override', {
        tenantId: this.tenantId,
        host: parsed.hostname,
        port: parsed.port,
        protocol: clientOptions.protocol,
      });
    }

    return new Stripe(secretKey, clientOptions);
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

  /**
   * Gets the webhook secret, initializing if needed.
   */
  private async getWebhookSecret(): Promise<string> {
    await this.ensureInitialized();
    if (!this.config?.webhookSecret) {
      throw new Error('Stripe webhook secret not configured');
    }
    return this.config.webhookSecret;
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
    this.reconciliationStripe ??= getStripePaymentConfig(this.tenantId, true).then((config) => {
      if (!config) throw new Error('Restore the Stripe connection to reconcile the submitted bank debit');
      return this.createClient(config.secretKey);
    });
    return this.reconciliationStripe;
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

  async retrieveAttemptPaymentIntent(attemptId: string, paymentIntentId?: string): Promise<Stripe.PaymentIntent | null> {
    const stripe = await this.getStripe();
    if (paymentIntentId) {
      const intent = await stripe.paymentIntents.retrieve(paymentIntentId);
      return intent.metadata.autopay_attempt_id === attemptId ? intent : null;
    }
    return this.searchAttemptPaymentIntent(stripe, attemptId);
  }

  /** Finds a submitted bank debit, including after the tenant has disabled new collections. */
  async retrieveAchAttemptPaymentIntent(attemptId: string): Promise<Stripe.PaymentIntent | null> {
    return this.searchAttemptPaymentIntent(await this.getAutopayReconciliationStripe(), attemptId);
  }

  private async searchAttemptPaymentIntent(stripe: Stripe, attemptId: string): Promise<Stripe.PaymentIntent | null> {
    const result = await stripe.paymentIntents.search({ query: `metadata['autopay_attempt_id']:'${attemptId}'`, limit: 1 });
    return result.data[0] ?? null;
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
  async getOrCreateCustomer(clientId: string, email: string, name: string, requestedBillingProfileId?: string): Promise<string> {
    const stripe = await this.getStripe();
    const knex = await getConnection();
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
        if (!('deleted' in customer) && customer.metadata?.tenant_id === this.tenantId && customer.metadata?.client_id === clientId &&
            (customer.metadata?.billing_profile_id === billingProfileId || (!customer.metadata?.billing_profile_id && existingMapping.billing_profile_id === billingProfileId))) {
          // Legacy default-profile customer mappings predate the profile metadata key.
          // The migrated local mapping is the authority for that one backfilled profile.
          if (!customer.metadata?.billing_profile_id) {
            await stripe.customers.update(existingMapping.external_customer_id, { metadata: {
              ...customer.metadata, tenant_id: this.tenantId, client_id: clientId, billing_profile_id: billingProfileId,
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
      customer.metadata?.client_id === clientId && customer.metadata?.billing_profile_id === billingProfileId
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
          metadata: { name },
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
  async expirePaymentLink(externalLinkId: string): Promise<void> {
    const stripe = await this.getStripe();
    await stripe.checkout.sessions.expire(externalLinkId);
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
    } catch (error) {
      logger.warn('[StripePaymentProvider] Webhook signature verification failed', {
        tenantId: this.tenantId,
        error: error instanceof Error ? error.message : 'Unknown error',
      });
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

  /**
   * Retrieves the current status of a payment link/checkout session.
   */
  async getPaymentLinkStatus(externalLinkId: string): Promise<PaymentDetails | null> {
    const stripe = await this.getStripe();

    try {
      const session = await stripe.checkout.sessions.retrieve(externalLinkId, {
        expand: ['payment_intent'],
      });

      const checkout = {
        sessionId: session.id,
        status: session.status,
        paymentStatus: session.payment_status,
        metadata: session.metadata ?? undefined,
      };
      if (typeof session.payment_intent === 'string') return null;
      if (!session.payment_intent) {
        if (session.amount_total === null || !session.currency) return null;
        // Session exists but no payment yet
        return {
          paymentId: session.id,
          status: session.status === 'expired' ? 'cancelled' : 'pending',
          amount: session.amount_total,
          currency: session.currency.toUpperCase(),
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
