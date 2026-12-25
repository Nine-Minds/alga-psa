import type { EmulatorCore, HostEnv } from '@alga-psa/emulator-host';
import {
  ACCOUNT_LINK_TTL_SECONDS,
  applyPresetAccountState,
  buildBusinessProfile,
  buildInitialRequirements,
  computePreviousAttributes,
  disabledReasonForReject,
  emptyRequirements,
  normalizeBusinessType,
  normalizeCountry,
  normalizeCurrency,
  parseBoolFlag,
  resolveAccountTypeAndController,
  validateHttpUrl,
  validateRejectReason,
  type CreateAccountInput,
  type HostedOnboardingSession,
  type StoredAccountLink,
  type StripeAccount,
  type StripeAccountLink,
  type StripeAccountLinkType,
  type StripeAccountPresetState,
  type StripeCapability,
  type StripeCapabilityStatus,
  type StripeLoginLink,
  type UpdateAccountInput,
} from './connect';

/** Stripe-shaped error the wire shell serializes. */
export class StripeWireError extends Error {
  constructor(
    public readonly status: number,
    message: string,
    public readonly errorType: 'invalid_request_error' | 'authentication_error' | 'api_error' | 'card_error' = 'invalid_request_error',
    public readonly code?: string,
    public readonly param?: string,
    /** Additional Stripe error fields (decline_code, payment_intent, ...). */
    public readonly details: Record<string, unknown> = {},
  ) {
    super(message);
    this.name = 'StripeWireError';
  }

  toEnvelope(): { error: { type: string; code?: string; param?: string; message: string; [key: string]: unknown } } {
    return {
      error: {
        type: this.errorType,
        ...(this.code ? { code: this.code } : {}),
        ...(this.param ? { param: this.param } : {}),
        message: this.message,
        ...this.details,
      },
    };
  }
}

export interface StripeEmulatorConfig {
  secretKey: string;
  /** Account the secret key belongs to, as reported by `GET /v1/account`. */
  accountId: string;
  webhookSecret: string;
  publishableKey: string;
  webhookTargets: string[];
  hostedBaseUrl: string | null;
}

/** Stripe's Address object; every field is nullable, as Checkout may collect only country and postal code. */
export interface StripeAddress {
  line1: string | null;
  line2: string | null;
  city: string | null;
  state: string | null;
  postal_code: string | null;
  country: string | null;
}

export type StripeAddressInput = Partial<Record<keyof StripeAddress, string | null | undefined>>;

/** Billing details a payer gives on the Checkout page. */
export interface StripeBillingDetailsInput {
  name?: string;
  phone?: string;
  address?: StripeAddressInput;
}

/** Normalizes partial input into a full Address, or null when no field carries a value. */
export function toStripeAddress(input: StripeAddressInput | null | undefined): StripeAddress | null {
  if (!input) return null;
  const pick = (value: string | null | undefined) => (typeof value === 'string' && value.trim() ? value.trim() : null);
  const address: StripeAddress = {
    line1: pick(input.line1),
    line2: pick(input.line2),
    city: pick(input.city),
    state: pick(input.state),
    postal_code: pick(input.postal_code),
    country: pick(input.country)?.toUpperCase() ?? null,
  };
  return Object.values(address).some((value) => value !== null) ? address : null;
}

export interface StripeCustomer {
  id: string;
  object: 'customer';
  email: string;
  name: string;
  address: StripeAddress | null;
  phone: string | null;
  metadata: Record<string, string>;
  invoice_settings: { default_payment_method: string | null };
  currency: string | null;
  created: number;
  livemode: false;
  deleted?: boolean;
  [key: string]: unknown;
}

export interface StripePaymentMethod {
  id: string;
  object: 'payment_method';
  type: 'card';
  customer: string | null;
  created: number;
  card: { brand: string; last4: string; exp_month: number; exp_year: number; fingerprint: string };
  metadata: Record<string, string>;
  allow_redisplay: 'always' | 'limited' | 'unspecified';
  livemode: false;
}

export interface StripeSetupIntent {
  id: string; object: 'setup_intent'; customer: string; payment_method: string;
  status: 'succeeded'; usage: 'off_session'; created: number; livemode: false;
}

export interface StripeLineItemInput {
  price?: string;
  price_data?: {
    currency?: string;
    unit_amount?: number;
    product_data?: { name?: string; description?: string };
  };
  quantity?: number;
  [key: string]: unknown;
}

export interface StripeCheckoutSession {
  id: string;
  object: 'checkout.session';
  mode: 'payment' | 'subscription';
  customer: string;
  line_items: Array<{ price: { currency: string; unit_amount: number; product: { name: string } }; quantity: number }>;
  amount_total: number;
  currency: string;
  success_url: string;
  cancel_url: string;
  expires_at: number;
  /** Null until confirmation, mirroring Stripe apiVersion 2024-12-18.acacia. */
  payment_intent: string | null;
  /** Subscription created on completion for a subscription-mode session. */
  subscription?: string | null;
  ui_mode?: string;
  return_url?: string;
  client_secret?: string;
  url: string;
  status: 'open' | 'complete' | 'expired';
  payment_status: 'unpaid' | 'paid' | 'no_payment_required';
  /** 'auto' collects country and postal code only; 'required' collects the full address. */
  billing_address_collection: 'auto' | 'required' | null;
  /** Null until the payer completes the session, as in Stripe. */
  customer_details: {
    email: string | null;
    name: string | null;
    phone: string | null;
    address: StripeAddress | null;
  } | null;
  metadata: Record<string, string>;
  created: number;
  livemode: false;
  [key: string]: unknown;
}

export interface StripePaymentIntent {
  id: string;
  object: 'payment_intent';
  amount: number;
  currency: string;
  status: 'requires_payment_method' | 'requires_confirmation' | 'requires_action' | 'processing' | 'succeeded' | 'canceled';
  customer: string;
  metadata: Record<string, string>;
  payment_method: string | null;
  setup_future_usage?: 'on_session' | 'off_session' | null;
  created: number;
  last_payment_error?: { type: string; code: string; message: string; decline_code?: string };
  [key: string]: unknown;
}

export interface StripeProduct {
  id: string;
  object: 'product';
  name: string;
  description: string | null;
  active: boolean;
  metadata: Record<string, string>;
  created: number;
  livemode: false;
}

export interface StripePrice {
  id: string;
  object: 'price';
  unit_amount: number;
  currency: string;
  recurring: { interval: 'month' | 'year'; interval_count: number; usage_type: 'licensed' } | null;
  product: string;
  active: boolean;
  livemode: false;
  [key: string]: unknown;
}

export interface StripeSubscriptionItem {
  id: string;
  object: 'subscription_item';
  price: StripePrice;
  quantity: number;
}

export interface StripeSubscription {
  id: string;
  object: 'subscription';
  customer: string;
  status: 'active' | 'trialing' | 'past_due' | 'canceled' | 'incomplete' | 'incomplete_expired';
  items: { object: 'list'; data: StripeSubscriptionItem[] };
  metadata: Record<string, string>;
  cancel_at_period_end: boolean;
  current_period_end: number;
  created: number;
  started_at: number;
  /** Expanded on retrieve; a paid invoice so a co-managed subscription verifies as active. */
  latest_invoice?: StripeInvoice;
  ended_at?: number | null;
  livemode: false;
  [key: string]: unknown;
}

export interface StripeInvoice {
  id: string;
  object: 'invoice';
  customer: string;
  subscription: string | null;
  amount_due: number;
  amount_paid?: number;
  amount_remaining?: number;
  currency: string;
  status: 'draft' | 'open' | 'paid' | 'void';
  [key: string]: unknown;
}

export interface StripeEvent {
  id: string;
  object: 'event';
  account?: string;
  api_version?: string | null;
  type: string;
  created: number;
  livemode: false;
  pending_webhooks: number;
  data: {
    object:
      | StripeCheckoutSession
      | StripePaymentIntent
      | StripeSubscription
      | StripeInvoice
      | StripeAccount
      | StripeCapability;
    previous_attributes?: Record<string, unknown>;
  };
  [key: string]: unknown;
}

export interface WebhookDelivery {
  eventId: string;
  eventType: string;
  target: string;
  /** Webhook endpoint that received the delivery; absent for config-level targets. */
  endpointId?: string;
  attempt: number;
  status: number;
  response: string;
  deliveredAt: string;
}

/**
 * Stripe webhook endpoint (`/v1/webhook_endpoints`). The signing secret is
 * returned only by create, as in Stripe; deliveries to the endpoint are signed
 * with it and follow the endpoint's current URL.
 */
export interface StripeWebhookEndpoint {
  id: string;
  object: 'webhook_endpoint';
  url: string;
  enabled_events: string[];
  status: 'enabled' | 'disabled';
  description: string | null;
  metadata: Record<string, string>;
  api_version: string | null;
  application: null;
  created: number;
  livemode: false;
  secret?: string;
  [key: string]: unknown;
}

/** One place a signed event is sent: a config-level target or a webhook endpoint. */
export interface WebhookDeliveryTarget {
  url: string;
  secret: string;
  endpointId?: string;
}

export interface OperationFault {
  operation: string;
  status: number;
  code: string;
  message: string;
  remaining: number;
}

export interface StripeList<T> {
  object: 'list';
  url: string;
  has_more: false;
  data: T[];
}

const DEFAULT_SECRET_KEY = 'sk_test_algasim';
const DEFAULT_ACCOUNT_ID = 'acct_platform_algasim';
const DEFAULT_WEBHOOK_SECRET = 'whsec_algasim';
const DEFAULT_PUBLISHABLE_KEY = 'pk_test_algasim';

/**
 * Deterministic Stripe-shaped state machine. No I/O, no wall time
 * (`env.clock`), no `Math.random()` (`env.rng`). The wire shell adapts these
 * operations to Stripe's HTTP surface; the notifier performs webhook I/O.
 */
export class StripeEmulatorCore implements EmulatorCore {
  readonly env: HostEnv;

  secretKey = DEFAULT_SECRET_KEY;
  accountId = DEFAULT_ACCOUNT_ID;
  webhookSecret = DEFAULT_WEBHOOK_SECRET;
  publishableKey = DEFAULT_PUBLISHABLE_KEY;
  webhookTargets: string[] = [];
  hostedBaseUrl: string | null = null;

  readonly customers = new Map<string, StripeCustomer>();
  readonly paymentMethods = new Map<string, StripePaymentMethod>();
  readonly setupIntents = new Map<string, StripeSetupIntent>();
  readonly sessions = new Map<string, StripeCheckoutSession>();
  readonly paymentIntents = new Map<string, StripePaymentIntent>();
  /** Idempotency-Key -> PaymentIntent id, so retried confirmations replay the first result. */
  private readonly paymentIntentIdempotency = new Map<string, string>();
  readonly products = new Map<string, StripeProduct>();
  readonly prices = new Map<string, StripePrice>();
  readonly subscriptions = new Map<string, StripeSubscription>();
  readonly events = new Map<string, StripeEvent>();
  /** Subscription-mode checkout inputs retained until completion creates the subscription. */
  private readonly checkoutSubscriptions = new Map<string, { priceId: string; quantity: number }>();
  readonly webhookEndpoints = new Map<string, StripeWebhookEndpoint>();
  /** Endpoint signing secrets, kept apart so retrieve/list never return them. */
  private readonly endpointSecrets = new Map<string, string>();
  /** Whether an endpoint listens to Connect account events (`connect: true`). */
  private readonly endpointConnectFlags = new Map<string, boolean>();
  readonly accounts = new Map<string, StripeAccount>();
  private readonly accountCapabilityMeta = new Map<string, Map<string, { requested: boolean; requested_at: number | null }>>();
  private readonly accountLinkCreated = new Set<string>();
  readonly accountLinks = new Map<string, StoredAccountLink>();
  readonly onboardingSessions = new Map<string, HostedOnboardingSession>();
  readonly deliveries: WebhookDelivery[] = [];
  readonly operationFaults = new Map<string, OperationFault>();

  private idCounter = 0;

  constructor(env: HostEnv) {
    this.env = env;
  }

  reset(): void {
    this.customers.clear();
    this.paymentMethods.clear();
    this.setupIntents.clear();
    this.paymentIntentIdempotency.clear();
    this.sessions.clear();
    this.paymentIntents.clear();
    this.products.clear();
    this.prices.clear();
    this.subscriptions.clear();
    this.events.clear();
    this.checkoutSubscriptions.clear();
    this.webhookEndpoints.clear();
    this.endpointSecrets.clear();
    this.endpointConnectFlags.clear();
    this.accounts.clear();
    this.accountCapabilityMeta.clear();
    this.accountLinkCreated.clear();
    this.accountLinks.clear();
    this.onboardingSessions.clear();
    this.deliveries.length = 0;
    this.operationFaults.clear();
    this.secretKey = DEFAULT_SECRET_KEY;
    this.accountId = DEFAULT_ACCOUNT_ID;
    this.webhookSecret = DEFAULT_WEBHOOK_SECRET;
    this.publishableKey = DEFAULT_PUBLISHABLE_KEY;
    this.webhookTargets = [];
    this.hostedBaseUrl = null;
    this.idCounter = 0;
  }

  config(): StripeEmulatorConfig {
    return {
      secretKey: this.secretKey,
      accountId: this.accountId,
      webhookSecret: this.webhookSecret,
      publishableKey: this.publishableKey,
      webhookTargets: [...this.webhookTargets],
      hostedBaseUrl: this.hostedBaseUrl,
    };
  }

  configure(config: Partial<StripeEmulatorConfig>): StripeEmulatorConfig {
    if (config.secretKey !== undefined) this.secretKey = config.secretKey;
    if (config.accountId !== undefined) this.accountId = config.accountId;
    if (config.webhookSecret !== undefined) this.webhookSecret = config.webhookSecret;
    if (config.publishableKey !== undefined) this.publishableKey = config.publishableKey;
    if (config.webhookTargets !== undefined) this.webhookTargets = [...config.webhookTargets];
    if (config.hostedBaseUrl !== undefined) this.hostedBaseUrl = config.hostedBaseUrl;
    return this.config();
  }

  private newId(prefix: string): string {
    this.idCounter += 1;
    const entropy = Math.floor(this.env.rng() * 0xffffffff).toString(16).padStart(8, '0');
    return `${prefix}_${this.idCounter.toString(36)}${entropy}`;
  }

  private nowUnix(): number {
    return Math.floor(this.env.clock.now().getTime() / 1000);
  }

  /** Validate a Bearer token against the configured test secret key. */
  authenticate(authorization: string): void {
    const bearer = authorization.replace(/^Bearer\s+/i, '').trim();
    if (!bearer || bearer !== this.secretKey) {
      throw new StripeWireError(401, 'Invalid API Key provided', 'authentication_error');
    }
  }

  // ── Customers ─────────────────────────────────────────────────────────────

  listCustomers(email?: string): StripeList<StripeCustomer> {
    const data = [...this.customers.values()].filter(
      (customer) => !email || customer.email === email,
    );
    return { object: 'list', url: '/v1/customers', has_more: false, data };
  }

  createCustomer(input: {
    id?: string;
    email: string;
    name?: string;
    metadata?: Record<string, string>;
    address?: StripeAddressInput | null;
    phone?: string | null;
    defaultPaymentMethod?: string;
  }): StripeCustomer {
    const id = input.id ?? this.newId('cus');
    const customer: StripeCustomer = {
      id,
      object: 'customer',
      email: input.email,
      name: input.name ?? '',
      address: toStripeAddress(input.address),
      phone: input.phone?.trim() || null,
      metadata: input.metadata ?? {},
      invoice_settings: { default_payment_method: input.defaultPaymentMethod ?? null },
      currency: 'usd',
      created: this.nowUnix(),
      livemode: false,
    };
    this.customers.set(id, customer);
    return customer;
  }

  getCustomer(id: string): StripeCustomer {
    const customer = this.customers.get(id);
    if (!customer) {
      throw new StripeWireError(404, `No such customer: ${id}`);
    }
    return customer;
  }

  updateCustomer(id: string, input: { metadata?: Record<string, string>; invoice_settings?: { default_payment_method?: string | null } }): StripeCustomer {
    const customer = this.getCustomer(id);
    if (input.metadata) customer.metadata = { ...customer.metadata, ...input.metadata };
    if (input.invoice_settings?.default_payment_method !== undefined) {
      customer.invoice_settings.default_payment_method = input.invoice_settings.default_payment_method;
    }
    return customer;
  }

  listCustomerPaymentMethods(customerId: string): StripeList<StripePaymentMethod> {
    this.getCustomer(customerId);
    return { object: 'list', url: `/v1/customers/${customerId}/payment_methods`, has_more: false,
      data: [...this.paymentMethods.values()].filter((method) => method.customer === customerId) };
  }

  createPaymentMethod(input: { id: string; customer: string; brand?: string; last4?: string; expMonth?: number; expYear?: number; fingerprint?: string; metadata?: Record<string, string>; allowRedisplay?: StripePaymentMethod['allow_redisplay']; offSession?: boolean; isDefault?: boolean }): StripePaymentMethod {
    this.getCustomer(input.customer);
    const method: StripePaymentMethod = {
      id: input.id, object: 'payment_method', type: 'card', customer: input.customer, created: this.nowUnix(),
      card: { brand: input.brand ?? 'visa', last4: input.last4 ?? '4242', exp_month: input.expMonth ?? 12,
        exp_year: input.expYear ?? 2030, fingerprint: input.fingerprint ?? `fp_${input.id}` },
      metadata: input.metadata ?? {}, allow_redisplay: input.allowRedisplay ?? 'always', livemode: false,
    };
    this.paymentMethods.set(method.id, method);
    if (input.isDefault) this.updateCustomer(input.customer, { invoice_settings: { default_payment_method: method.id } });
    if (input.offSession !== false) {
      const intentId = `seti_${input.id.replace(/^pm_/, '')}`;
      this.setupIntents.set(intentId, { id: intentId, object: 'setup_intent', customer: input.customer,
        payment_method: method.id, status: 'succeeded', usage: 'off_session', created: this.nowUnix(), livemode: false });
    }
    return method;
  }

  getPaymentMethod(id: string): StripePaymentMethod {
    const method = this.paymentMethods.get(id);
    if (!method) throw new StripeWireError(404, `No such payment_method: ${id}`, 'invalid_request_error', 'resource_missing');
    return method;
  }

  updatePaymentMethod(id: string, metadata: Record<string, string>): StripePaymentMethod {
    const method = this.getPaymentMethod(id);
    method.metadata = { ...method.metadata, ...metadata };
    return method;
  }

  listSetupIntents(customerId?: string): StripeList<StripeSetupIntent> {
    const data = [...this.setupIntents.values()].filter((intent) => !customerId || intent.customer === customerId);
    return { object: 'list', url: '/v1/setup_intents', has_more: false, data };
  }

  listPaymentIntents(customerId?: string): StripeList<Record<string, unknown>> {
    const data = [...this.paymentIntents.values()].filter((intent) => !customerId || intent.customer === customerId)
      .map((intent) => ({ ...intent }));
    return { object: 'list', url: '/v1/payment_intents', has_more: false, data };
  }

  /**
   * Creates and confirms an off-session PaymentIntent against a saved card, as autopay does.
   * Stripe test-card semantics: a card ending 0002 is declined (402 card_error) and one ending
   * 3184 needs authentication (402 authentication_required); any other attached card succeeds.
   * A repeated Idempotency-Key replays the original intent, or its original decline.
   */
  createPaymentIntent(input: {
    amount: number; currency: string; customer: string; payment_method: string; confirm?: boolean;
    off_session?: boolean; metadata?: Record<string, string>; description?: string; idempotencyKey?: string;
  }): StripePaymentIntent {
    const replayId = input.idempotencyKey ? this.paymentIntentIdempotency.get(input.idempotencyKey) : undefined;
    const replay = replayId ? this.paymentIntents.get(replayId) : undefined;
    if (replay) return this.settleConfirmation(replay);

    if (!Number.isInteger(input.amount) || input.amount <= 0) {
      throw new StripeWireError(400, 'Invalid positive integer', 'invalid_request_error', 'parameter_invalid_integer');
    }
    this.getCustomer(input.customer);
    const method = this.getPaymentMethod(input.payment_method);
    if (method.customer !== input.customer) {
      throw new StripeWireError(400, `The payment method ${method.id} does not belong to customer ${input.customer}.`,
        'invalid_request_error', 'payment_method_invalid_parameter');
    }
    const intent: StripePaymentIntent = {
      id: this.newId('pi'), object: 'payment_intent', amount: input.amount, currency: input.currency.toLowerCase(),
      status: 'requires_confirmation', customer: input.customer,
      metadata: input.metadata ?? {}, payment_method: method.id, description: input.description ?? null,
      off_session: input.off_session === true, created: this.nowUnix(), livemode: false,
    };
    if (input.confirm) {
      const last4 = method.card.last4;
      if (last4 === '0002') {
        intent.status = 'requires_payment_method';
        intent.last_payment_error = { type: 'card_error', code: 'card_declined', message: 'Your card was declined.', decline_code: 'generic_decline' };
      } else if (last4 === '3184') {
        intent.status = 'requires_action';
        intent.last_payment_error = { type: 'card_error', code: 'authentication_required', message: 'This payment requires authentication.' };
      } else {
        intent.status = 'succeeded';
      }
    }
    this.paymentIntents.set(intent.id, intent);
    if (input.idempotencyKey) this.paymentIntentIdempotency.set(input.idempotencyKey, intent.id);
    return this.settleConfirmation(intent);
  }

  /** Stripe reports a failed off-session confirmation as a 402 carrying the intent. */
  private settleConfirmation(intent: StripePaymentIntent): StripePaymentIntent {
    const error = intent.last_payment_error;
    if (error && intent.status !== 'succeeded') {
      throw new StripeWireError(402, error.message, 'card_error', error.code, undefined, {
        ...(error.decline_code ? { decline_code: error.decline_code } : {}),
        payment_intent: { ...intent },
      });
    }
    return { ...intent };
  }

  // ── Products ──────────────────────────────────────────────────────────────

  /** Creates (or, for an existing id, updates) a product. Every price references one, as in Stripe. */
  createProduct(input: { id?: string; name?: string; description?: string | null; metadata?: Record<string, string> }): StripeProduct {
    const id = input.id ?? this.newId('prod');
    const existing = this.products.get(id);
    const product: StripeProduct = {
      id,
      object: 'product',
      name: input.name ?? existing?.name ?? id,
      description: input.description ?? existing?.description ?? null,
      active: true,
      metadata: input.metadata ?? existing?.metadata ?? {},
      created: existing?.created ?? Math.floor(Date.now() / 1000),
      livemode: false,
    };
    this.products.set(id, product);
    return product;
  }

  getProduct(id: string): StripeProduct {
    const product = this.products.get(id);
    if (!product) throw new StripeWireError(404, `No such product: ${id}`);
    return product;
  }

  // ── Prices ────────────────────────────────────────────────────────────────

  listPrices(): StripeList<StripePrice> {
    return { object: 'list', url: '/v1/prices', has_more: false, data: [...this.prices.values()] };
  }

  createPrice(input: { id?: string; unitAmount: number; currency?: string; interval?: 'month' | 'year'; product?: string }): StripePrice {
    const id = input.id ?? this.newId('price');
    // A price's product is retrievable, so callers that resolve `price.product` by id work.
    const product = input.product && this.products.has(input.product)
      ? this.getProduct(input.product)
      : this.createProduct({ id: input.product });
    const price: StripePrice = {
      id,
      object: 'price',
      unit_amount: Math.round(input.unitAmount),
      currency: (input.currency ?? 'usd').toLowerCase(),
      type: input.interval ? 'recurring' : 'one_time',
      billing_scheme: 'per_unit',
      recurring: input.interval ? { interval: input.interval, interval_count: 1, usage_type: 'licensed' } : null,
      product: product.id,
      active: true,
      livemode: false,
    };
    this.prices.set(id, price);
    return price;
  }

  getPrice(id: string): StripePrice {
    const price = this.prices.get(id);
    if (!price) throw new StripeWireError(404, `No such price: ${id}`);
    return price;
  }

  // ── Subscriptions ─────────────────────────────────────────────────────────

  listSubscriptions(customer?: string, status?: string): StripeList<StripeSubscription> {
    const data = [...this.subscriptions.values()].filter((subscription) => {
      if (customer && subscription.customer !== customer) return false;
      if (status && status !== 'all' && subscription.status !== status) return false;
      return true;
    });
    return { object: 'list', url: '/v1/subscriptions', has_more: false, data };
  }

  getSubscription(id: string): StripeSubscription {
    const subscription = this.subscriptions.get(id);
    if (!subscription) throw new StripeWireError(404, `No such subscription: ${id}`);
    return subscription;
  }

  createSubscription(input: {
    customer: string; priceId: string; quantity: number; metadata?: Record<string, string>;
    status?: StripeSubscription['status']; cancelAtPeriodEnd?: boolean; invoiceStatus?: StripeInvoice['status'];
  }): StripeSubscription {
    const price = this.getPrice(input.priceId);
    const now = this.nowUnix();
    const periodEnd = price.recurring?.interval === 'year' ? now + 365 * 24 * 60 * 60 : now + 30 * 24 * 60 * 60;
    const subscription: StripeSubscription = {
      id: this.newId('sub'),
      object: 'subscription',
      customer: input.customer,
      status: input.status ?? 'active',
      items: { object: 'list', data: [{ id: this.newId('si'), object: 'subscription_item', price, quantity: input.quantity }] },
      metadata: { ...(input.metadata ?? {}) },
      cancel_at_period_end: input.cancelAtPeriodEnd ?? false,
      current_period_end: periodEnd,
      created: now,
      started_at: now,
      latest_invoice: this.buildInvoice({ customer: input.customer, price, quantity: input.quantity,
        metadata: input.metadata ?? {}, status: input.invoiceStatus ?? 'paid' }),
      livemode: false,
    };
    if (subscription.latest_invoice) subscription.latest_invoice.subscription = subscription.id;
    this.subscriptions.set(subscription.id, subscription);
    return subscription;
  }

  /** Invoice amount and currency come from the price object; nothing is a constant of the emulator. */
  private buildInvoice(input: { customer: string; price: StripePrice; quantity: number;
    metadata: Record<string, string>; status: StripeInvoice['status'] }): StripeInvoice {
    return { id: this.newId('in'), object: 'invoice', customer: input.customer, subscription: null,
      amount_due: input.price.unit_amount * input.quantity,
      amount_paid: input.status === 'paid' ? input.price.unit_amount * input.quantity : 0,
      amount_remaining: input.status === 'paid' || input.status === 'void' ? 0 : input.price.unit_amount * input.quantity,
      currency: input.price.currency, status: input.status,
      subscription_details: { metadata: { ...input.metadata } },
      lines: { object: 'list', data: [{ price: { id: input.price.id }, quantity: input.quantity }] } };
  }

  updateSubscription(id: string, input: {
    itemId?: string; quantity?: number; cancelAtPeriodEnd?: boolean; metadata?: Record<string, string>;
  }): StripeSubscription {
    const subscription = this.getSubscription(id);
    const item = subscription.items.data[0];
    if (!item) throw new StripeWireError(400, `Subscription ${id} has no items.`);
    if (input.quantity !== undefined) item.quantity = input.quantity;
    if (input.cancelAtPeriodEnd !== undefined) subscription.cancel_at_period_end = input.cancelAtPeriodEnd;
    if (input.metadata !== undefined) subscription.metadata = { ...subscription.metadata, ...input.metadata };
    return subscription;
  }

  cancelSubscription(id: string): StripeSubscription {
    const subscription = this.getSubscription(id);
    subscription.status = 'canceled';
    return subscription;
  }

  /** Proration preview: the difference between the current and requested item quantity. */
  createInvoicePreview(input: { customer: string; subscription?: string; quantity?: number; cancelAt?: number }): StripeInvoice {
    let amountDue = 0;
    let currency = 'usd';
    if (input.subscription) {
      const subscription = this.getSubscription(input.subscription);
      const item = subscription.items.data[0];
      if (item) {
        currency = item.price.currency;
        if (!input.cancelAt && input.quantity !== undefined) {
          amountDue = Math.max(0, (input.quantity - item.quantity) * item.price.unit_amount);
        }
      }
    }
    return { id: this.newId('in'), object: 'invoice', customer: input.customer, subscription: input.subscription ?? null,
      amount_due: Math.round(amountDue), currency, status: 'draft' };
  }

  // ── Checkout sessions ─────────────────────────────────────────────────────

  createCheckoutSession(
    input: {
      mode: 'payment' | 'subscription';
      customer?: string;
      line_items: StripeLineItemInput[];
      success_url?: string;
      cancel_url?: string;
      return_url?: string;
      ui_mode?: string;
      metadata: Record<string, string>;
      subscription_data?: { metadata?: Record<string, string> };
      expires_at?: number;
      currency?: string;
      amount?: number;
      billing_address_collection?: 'auto' | 'required';
    },
    hostedBaseUrl: string,
  ): StripeCheckoutSession {
    const sessionId = this.newId('cs');

    const firstItem = input.line_items[0] ?? {};
    const subscriptionPrice = input.mode === 'subscription' && firstItem.price ? this.getPrice(String(firstItem.price)) : null;
    const currency = (subscriptionPrice?.currency ?? input.currency ?? firstItem.price_data?.currency ?? 'usd').toLowerCase();
    const unitAmount = subscriptionPrice?.unit_amount ?? input.amount ?? firstItem.price_data?.unit_amount ?? 0;
    const quantity = Number(firstItem.quantity ?? 1);
    const amountTotal = Math.round(unitAmount * quantity);
    const productName = subscriptionPrice?.product ?? firstItem.price_data?.product_data?.name ?? 'Invoice payment';

    const defaultExpiry = this.nowUnix() + 24 * 60 * 60;
    const expiresAt = input.expires_at ?? defaultExpiry;

    const session: StripeCheckoutSession = {
      id: sessionId,
      object: 'checkout.session',
      mode: input.mode,
      customer: input.customer ?? '',
      line_items: [
        {
          price: { currency, unit_amount: unitAmount, product: { name: productName } },
          quantity,
        },
      ],
      amount_total: amountTotal,
      currency,
      success_url: input.success_url ?? input.return_url ?? '',
      cancel_url: input.cancel_url ?? '',
      expires_at: expiresAt,
      // Mirrors Stripe apiVersion 2024-12-18.acacia: payment-mode Checkout
      // Sessions defer PaymentIntent creation until confirmation, so an open
      // session carries no payment_intent yet.
      payment_intent: null,
      subscription: null,
      ui_mode: input.ui_mode,
      return_url: input.return_url,
      client_secret: `${sessionId}_secret_${this.newId('cs')}`,
      url: `${hostedBaseUrl}/checkout/sessions/${sessionId}`,
      status: 'open',
      payment_status: input.mode === 'subscription' ? 'no_payment_required' : 'unpaid',
      billing_address_collection: input.billing_address_collection ?? null,
      customer_details: null,
      metadata: { ...input.metadata, ...(input.subscription_data?.metadata ?? {}) },
      created: this.nowUnix(),
      livemode: false,
    };
    if (subscriptionPrice) this.checkoutSubscriptions.set(sessionId, { priceId: subscriptionPrice.id, quantity });
    this.sessions.set(sessionId, session);
    return session;
  }

  getCheckoutSession(id: string): StripeCheckoutSession {
    const session = this.sessions.get(id);
    if (!session) {
      throw new StripeWireError(404, `No such checkout session: ${id}`);
    }
    return session;
  }

  listCheckoutSessions(customer?: string): StripeList<StripeCheckoutSession> {
    const data = [...this.sessions.values()].filter((session) => !customer || session.customer === customer);
    return { object: 'list', url: '/v1/checkout/sessions', has_more: false, data };
  }

  /**
   * Creates the PaymentIntent for a session on first confirmation, mirroring
   * 2024-12-18.acacia: Checkout Sessions defer PI creation until the customer
   * submits the payment form.
   */
  private ensurePaymentIntent(session: StripeCheckoutSession): StripePaymentIntent {
    if (session.payment_intent) {
      const existing = this.paymentIntents.get(session.payment_intent);
      if (existing) return existing;
    }

    const intentId = this.newId('pi');
    const intent: StripePaymentIntent = {
      id: intentId,
      object: 'payment_intent',
      amount: session.amount_total,
      currency: session.currency,
      status: 'requires_payment_method',
      customer: session.customer,
      metadata: { ...session.metadata },
      payment_method: null,
      created: this.nowUnix(),
    };
    this.paymentIntents.set(intentId, intent);
    session.payment_intent = intentId;
    return intent;
  }

  /**
   * Complete a session and its payment intent; emits checkout.session.completed.
   * `billing` is what the payer typed on the Checkout page; it becomes the
   * session's customer_details. The Stripe customer record is not changed.
   */
  completeSession(sessionId: string, billing?: StripeBillingDetailsInput): StripeEvent {
    const session = this.getCheckoutSession(sessionId);
    if (session.status === 'expired') {
      // Stripe rejects completion of an expired Checkout Session; an expired
      // session must never become payable again.
      throw new StripeWireError(400, 'This Checkout Session has expired and cannot be completed.');
    }
    const customer = session.customer ? this.customers.get(session.customer) : undefined;
    session.customer_details = {
      email: customer?.email ?? null,
      name: billing?.name?.trim() || customer?.name || null,
      phone: billing?.phone?.trim() || null,
      address: toStripeAddress(billing?.address),
    };
    session.status = 'complete';
    session.payment_status = session.mode === 'subscription' ? 'no_payment_required' : 'paid';

    if (session.mode === 'subscription') {
      // Subscription-mode Checkout creates the subscription on completion and
      // stamps the session's metadata (including subscription_data metadata).
      const input = this.checkoutSubscriptions.get(sessionId);
      if (input && !session.subscription) {
        const subscription = this.createSubscription({
          customer: session.customer,
          priceId: input.priceId,
          quantity: input.quantity,
          metadata: { ...session.metadata },
        });
        session.subscription = subscription.id;
        this.emitEvent('customer.subscription.created', subscription);
        if (subscription.latest_invoice) this.emitEvent('invoice.paid', subscription.latest_invoice);
      }
    } else {
      const intent = this.ensurePaymentIntent(session);
      intent.status = 'succeeded';
      intent.payment_method = 'pm_simulated';
    }

    return this.emitEvent('checkout.session.completed', session);
  }

  /** Record a failed attempt; emits payment_intent.payment_failed. */
  failSession(sessionId: string): StripeEvent {
    const session = this.getCheckoutSession(sessionId);
    if (session.status !== 'open') {
      throw new StripeWireError(400, 'This Checkout Session is no longer open.');
    }
    const intent = this.ensurePaymentIntent(session);
    intent.status = 'requires_payment_method';
    intent.last_payment_error = {
      type: 'card_error',
      code: 'card_declined',
      message: 'Your card was declined.',
    };
    return this.emitEvent('payment_intent.payment_failed', intent);
  }

  /**
   * Checkout expiry (session open but past expires_at) without payment.
   * Emits checkout.session.expired and returns the event. A completed session
   * cannot be expired; an already-expired session is idempotent.
   */
  expireSession(sessionId: string): StripeEvent {
    const session = this.getCheckoutSession(sessionId);
    if (session.status === 'complete') {
      throw new StripeWireError(400, 'A completed Checkout Session cannot be expired.');
    }
    if (session.status === 'open') {
      session.status = 'expired';
      if (session.payment_intent) {
        const intent = this.paymentIntents.get(session.payment_intent);
        if (intent && intent.status === 'requires_payment_method') {
          intent.status = 'canceled';
        }
      }
    }
    return this.emitEvent('checkout.session.expired', session);
  }

  // ── Connected accounts & Account Links ───────────────────────────────────

  private cloneAccount(account: StripeAccount): StripeAccount {
    return structuredClone(account);
  }

  private getCapabilityMetaMap(accountId: string): Map<string, { requested: boolean; requested_at: number | null }> {
    let map = this.accountCapabilityMeta.get(accountId);
    if (!map) {
      map = new Map();
      this.accountCapabilityMeta.set(accountId, map);
    }
    return map;
  }

  private buildCapabilityObject(account: StripeAccount, capId: string): StripeCapability {
    const meta = this.getCapabilityMetaMap(account.id).get(capId);
    const status = account.capabilities[capId];
    return {
      id: capId,
      object: 'capability',
      account: account.id,
      future_requirements: emptyRequirements(),
      requested: meta?.requested ?? Boolean(status),
      requested_at: meta?.requested_at ?? (status ? account.created : null),
      requirements: status === 'active' ? emptyRequirements() : structuredClone(account.requirements),
      status: status ?? 'unrequested',
    };
  }

  private emitAccountUpdateEvents(before: StripeAccount, after: StripeAccount): StripeEvent[] {
    const events: StripeEvent[] = [];
    const capNames = new Set([
      ...Object.keys(before.capabilities),
      ...Object.keys(after.capabilities),
    ]);
    for (const cap of capNames) {
      if (before.capabilities[cap] !== after.capabilities[cap]) {
        const capObj = this.buildCapabilityObject(after, cap);
        const capPrev = {
          status: before.capabilities[cap] ?? 'unrequested',
        };
        events.push(
          this.emitEvent('capability.updated', capObj, {
            account: after.id,
            previous_attributes: capPrev,
          }),
        );
      }
    }
    const previousAttributes = computePreviousAttributes(
      before as unknown as Record<string, unknown>,
      after as unknown as Record<string, unknown>,
    );
    events.push(
      this.emitEvent('account.updated', after, {
        account: after.id,
        previous_attributes: Object.keys(previousAttributes).length > 0 ? previousAttributes : undefined,
      }),
    );
    return events;
  }

  private requireAccount(id: string): StripeAccount {
    const account = this.accounts.get(id);
    if (!account) {
      throw new StripeWireError(
        404,
        `No such account: '${id}'`,
        'invalid_request_error',
        'resource_missing',
        'account',
      );
    }
    return account;
  }

  createAccount(input: CreateAccountInput & { presetState?: StripeAccountPresetState }): StripeAccount {
    const { type, controller } = resolveAccountTypeAndController(input.type, input.controller);
    const country = normalizeCountry(input.country);
    const defaultCurrency = normalizeCurrency(input.default_currency, country);
    const businessType = normalizeBusinessType(input.business_type);
    const now = this.nowUnix();
    const id = input.id ?? this.newId('acct');

    const capabilities: Record<string, StripeCapabilityStatus> = {};
    const metaMap = new Map<string, { requested: boolean; requested_at: number | null }>();
    if (input.capabilities && typeof input.capabilities === 'object') {
      for (const [name, cfg] of Object.entries(input.capabilities)) {
        const requested = parseBoolFlag(cfg?.requested);
        if (requested) {
          capabilities[name] = 'inactive';
          metaMap.set(name, { requested: true, requested_at: now });
        }
      }
    }

    const tosDateRaw = input.tos_acceptance?.date;
    const tosDate = tosDateRaw !== undefined && tosDateRaw !== null && tosDateRaw !== ''
      ? Number(tosDateRaw)
      : null;

    const account: StripeAccount = {
      id,
      object: 'account',
      business_profile: buildBusinessProfile(input.business_profile),
      business_type: businessType,
      capabilities,
      charges_enabled: false,
      controller,
      country,
      created: now,
      default_currency: defaultCurrency,
      details_submitted: false,
      email: input.email?.trim() || null,
      future_requirements: emptyRequirements(),
      metadata: { ...(input.metadata ?? {}) },
      payouts_enabled: false,
      requirements: emptyRequirements(),
      settings: {
        branding: { icon: null, logo: null, primary_color: null, secondary_color: null },
        card_payments: {
          statement_descriptor_prefix: input.settings?.card_payments?.statement_descriptor_prefix ?? null,
          statement_descriptor_prefix_kana: null,
          statement_descriptor_prefix_kanji: null,
        },
        dashboard: {
          display_name: input.settings?.dashboard?.display_name ?? input.business_profile?.name ?? null,
          timezone: input.settings?.dashboard?.timezone ?? 'Etc/UTC',
        },
        payments: {
          statement_descriptor: input.settings?.payments?.statement_descriptor ?? null,
          statement_descriptor_kana: null,
          statement_descriptor_kanji: null,
        },
        payouts: {
          debit_negative_balances: controller.requirement_collection !== 'application',
          schedule: { delay_days: 2, interval: 'daily' },
          statement_descriptor: input.settings?.payouts?.statement_descriptor ?? null,
        },
      },
      tos_acceptance: {
        date: tosDate !== null && Number.isFinite(tosDate) ? tosDate : null,
        ip: input.tos_acceptance?.ip?.trim() || null,
        ...(input.tos_acceptance?.service_agreement ? { service_agreement: input.tos_acceptance.service_agreement } : {}),
        user_agent: input.tos_acceptance?.user_agent?.trim() || null,
      },
      type,
    };

    account.requirements = buildInitialRequirements(account);
    if (input.presetState && input.presetState !== 'unverified') {
      applyPresetAccountState(account, input.presetState);
    }

    this.accounts.set(id, account);
    this.accountCapabilityMeta.set(id, metaMap);
    return this.cloneAccount(account);
  }

  getAccount(id: string): StripeAccount {
    return this.cloneAccount(this.requireAccount(id));
  }

  getPlatformOrConnectedAccount(stripeAccountHeader?: string): StripeAccount {
    const target = stripeAccountHeader?.trim();
    if (target) {
      return this.getAccount(target);
    }
    return {
      id: this.accountId,
      object: 'account',
      business_profile: buildBusinessProfile({ name: 'AlgaSim Platform' }),
      business_type: 'company',
      capabilities: { card_payments: 'active', transfers: 'active' },
      charges_enabled: true,
      controller: { type: 'account', is_controller: false },
      country: 'US',
      created: this.nowUnix(),
      default_currency: 'usd',
      details_submitted: true,
      email: 'platform@algasim.invalid',
      future_requirements: emptyRequirements(),
      metadata: {},
      payouts_enabled: true,
      requirements: emptyRequirements(),
      settings: {
        branding: { icon: null, logo: null, primary_color: null, secondary_color: null },
        card_payments: {
          statement_descriptor_prefix: null,
          statement_descriptor_prefix_kana: null,
          statement_descriptor_prefix_kanji: null,
        },
        dashboard: { display_name: 'AlgaSim Platform', timezone: 'Etc/UTC' },
        payments: { statement_descriptor: null, statement_descriptor_kana: null, statement_descriptor_kanji: null },
        payouts: {
          debit_negative_balances: true,
          schedule: { delay_days: 2, interval: 'daily' },
          statement_descriptor: null,
        },
      },
      tos_acceptance: { date: this.nowUnix(), ip: '127.0.0.1', user_agent: null },
      type: 'standard',
    };
  }

  listAccounts(limit?: number): StripeList<StripeAccount> {
    const all = [...this.accounts.values()].map((account) => this.cloneAccount(account));
    const data = limit !== undefined && limit > 0 ? all.slice(0, limit) : all;
    return { object: 'list', url: '/v1/accounts', has_more: false, data };
  }

  updateAccount(id: string, input: UpdateAccountInput): { account: StripeAccount; events: StripeEvent[] } {
    const account = this.requireAccount(id);
    if (
      this.accountLinkCreated.has(id) &&
      account.controller.requirement_collection === 'stripe'
    ) {
      const restrictedParams: Array<[keyof UpdateAccountInput, string]> = [
        ['business_type', 'business_type'],
        ['company', 'company'],
        ['individual', 'individual'],
        ['tos_acceptance', 'tos_acceptance'],
        ['external_account', 'external_account'],
      ];
      for (const [key, paramName] of restrictedParams) {
        if (input[key] !== undefined) {
          throw new StripeWireError(
            400,
            `Cannot update \`${paramName}\` for an account where \`controller.requirement_collection\` is \`stripe\` after an Account Link has been created.`,
            'invalid_request_error',
            'parameter_invalid_empty',
            paramName,
          );
        }
      }
    }

    const before = this.cloneAccount(account);
    const now = this.nowUnix();

    if (input.email !== undefined) account.email = input.email?.trim() || null;
    if (input.default_currency !== undefined) {
      account.default_currency = normalizeCurrency(input.default_currency, account.country);
    }
    if (input.business_type !== undefined) {
      account.business_type = normalizeBusinessType(input.business_type);
    }
    if (input.business_profile) {
      const bp = input.business_profile;
      if (bp.name !== undefined) account.business_profile.name = bp.name?.trim() || null;
      if (bp.url !== undefined) account.business_profile.url = bp.url?.trim() || null;
      if (bp.mcc !== undefined) account.business_profile.mcc = bp.mcc?.trim() || null;
      if (bp.product_description !== undefined) {
        account.business_profile.product_description = bp.product_description?.trim() || null;
      }
      if (bp.support_email !== undefined) account.business_profile.support_email = bp.support_email?.trim() || null;
      if (bp.support_phone !== undefined) account.business_profile.support_phone = bp.support_phone?.trim() || null;
      if (bp.support_url !== undefined) account.business_profile.support_url = bp.support_url?.trim() || null;
      if (bp.support_address !== undefined) {
        account.business_profile.support_address = toStripeAddress(bp.support_address);
      }
    }
    if (input.metadata !== undefined) {
      if (input.metadata === '') {
        account.metadata = {};
      } else if (typeof input.metadata === 'object' && input.metadata !== null) {
        for (const [k, v] of Object.entries(input.metadata)) {
          if (v === '') delete account.metadata[k];
          else account.metadata[k] = String(v);
        }
      }
    }
    if (input.settings?.dashboard) {
      if (input.settings.dashboard.display_name !== undefined) {
        account.settings.dashboard.display_name = input.settings.dashboard.display_name?.trim() || null;
      }
      if (input.settings.dashboard.timezone !== undefined) {
        account.settings.dashboard.timezone = input.settings.dashboard.timezone?.trim() || null;
      }
    }
    if (input.settings?.payments?.statement_descriptor !== undefined) {
      account.settings.payments.statement_descriptor =
        input.settings.payments.statement_descriptor?.trim() || null;
    }
    if (input.settings?.card_payments?.statement_descriptor_prefix !== undefined) {
      account.settings.card_payments.statement_descriptor_prefix =
        input.settings.card_payments.statement_descriptor_prefix?.trim() || null;
    }
    if (input.settings?.payouts?.statement_descriptor !== undefined) {
      account.settings.payouts.statement_descriptor =
        input.settings.payouts.statement_descriptor?.trim() || null;
    }
    if (input.tos_acceptance) {
      if (input.tos_acceptance.date !== undefined) {
        const parsed = input.tos_acceptance.date === null ? null : Number(input.tos_acceptance.date);
        account.tos_acceptance.date = parsed !== null && Number.isFinite(parsed) ? parsed : null;
      }
      if (input.tos_acceptance.ip !== undefined) {
        account.tos_acceptance.ip = input.tos_acceptance.ip?.trim() || null;
      }
      if (input.tos_acceptance.user_agent !== undefined) {
        account.tos_acceptance.user_agent = input.tos_acceptance.user_agent?.trim() || null;
      }
    }
    if (input.capabilities) {
      const metaMap = this.getCapabilityMetaMap(id);
      for (const [cap, cfg] of Object.entries(input.capabilities)) {
        const requested = parseBoolFlag(cfg?.requested);
        if (requested === true) {
          metaMap.set(cap, { requested: true, requested_at: metaMap.get(cap)?.requested_at ?? now });
          if (!(cap in account.capabilities)) {
            account.capabilities[cap] = account.charges_enabled && !account.requirements.disabled_reason
              ? 'active'
              : 'inactive';
          }
        } else if (requested === false) {
          delete account.capabilities[cap];
          metaMap.delete(cap);
        }
      }
    }

    const events = this.emitAccountUpdateEvents(before, account);
    return { account: this.cloneAccount(account), events };
  }

  deleteAccount(id: string): { id: string; object: 'account'; deleted: true } {
    this.requireAccount(id);
    this.accounts.delete(id);
    this.accountCapabilityMeta.delete(id);
    this.accountLinkCreated.delete(id);
    return { id, object: 'account', deleted: true };
  }

  rejectAccount(id: string, reasonInput: unknown): { account: StripeAccount; events: StripeEvent[] } {
    const account = this.requireAccount(id);
    if (account.controller.losses?.payments !== 'application' && account.type === 'standard') {
      throw new StripeWireError(
        400,
        'Only accounts where your platform is liable for negative balances can be rejected.',
        'invalid_request_error',
        undefined,
        'account',
      );
    }
    const reason = validateRejectReason(reasonInput);
    const before = this.cloneAccount(account);
    applyPresetAccountState(account, 'rejected', {
      disabledReason: disabledReasonForReject(reason),
    });
    const events = this.emitAccountUpdateEvents(before, account);
    return { account: this.cloneAccount(account), events };
  }

  listAccountCapabilities(accountId: string): StripeList<StripeCapability> {
    const account = this.requireAccount(accountId);
    const data = Object.keys(account.capabilities).map((capId) =>
      this.buildCapabilityObject(account, capId),
    );
    return { object: 'list', url: `/v1/accounts/${accountId}/capabilities`, has_more: false, data };
  }

  getAccountCapability(accountId: string, capId: string): StripeCapability {
    const account = this.requireAccount(accountId);
    if (!(capId in account.capabilities)) {
      throw new StripeWireError(
        404,
        `No such capability: '${capId}'`,
        'invalid_request_error',
        'resource_missing',
        'capability',
      );
    }
    return this.buildCapabilityObject(account, capId);
  }

  updateAccountCapability(
    accountId: string,
    capId: string,
    requestedInput: unknown,
  ): { capability: StripeCapability; events: StripeEvent[] } {
    const account = this.requireAccount(accountId);
    const requested = parseBoolFlag(requestedInput);
    if (requested === undefined) {
      throw new StripeWireError(
        400,
        'Missing or invalid param: requested.',
        'invalid_request_error',
        'parameter_missing',
        'requested',
      );
    }
    const before = this.cloneAccount(account);
    const metaMap = this.getCapabilityMetaMap(accountId);
    const now = this.nowUnix();
    if (requested) {
      metaMap.set(capId, { requested: true, requested_at: metaMap.get(capId)?.requested_at ?? now });
      if (!(capId in account.capabilities)) {
        account.capabilities[capId] = account.charges_enabled && !account.requirements.disabled_reason
          ? 'active'
          : 'inactive';
      }
    } else {
      delete account.capabilities[capId];
      metaMap.set(capId, { requested: false, requested_at: metaMap.get(capId)?.requested_at ?? null });
    }
    const capability = this.buildCapabilityObject(account, capId);
    const events = this.emitAccountUpdateEvents(before, account);
    return { capability, events };
  }

  createLoginLink(accountId: string, hostedBaseUrl: string): StripeLoginLink {
    const account = this.requireAccount(accountId);
    if (account.controller.stripe_dashboard?.type !== 'express') {
      throw new StripeWireError(
        400,
        'Cannot create a login link for an account that does not have access to the Express Dashboard.',
        'invalid_request_error',
        undefined,
        'account',
      );
    }
    const token = this.newId('ll');
    return {
      object: 'login_link',
      created: this.nowUnix(),
      url: `${hostedBaseUrl}/connect/express/${account.id}/${token}`,
    };
  }

  createAccountLink(
    input: {
      account?: string;
      type?: string;
      return_url?: string;
      refresh_url?: string;
      collection_options?: { fields?: string; future_requirements?: string };
    },
    hostedBaseUrl: string,
  ): StripeAccountLink {
    if (!input.account) {
      throw new StripeWireError(400, 'Missing required param: account.', 'invalid_request_error', 'parameter_missing', 'account');
    }
    const account = this.requireAccount(input.account);

    if (!input.type) {
      throw new StripeWireError(400, 'Missing required param: type.', 'invalid_request_error', 'parameter_missing', 'type');
    }
    if (input.type !== 'account_onboarding' && input.type !== 'account_update') {
      throw new StripeWireError(
        400,
        `Invalid account_link type: ${input.type}. Must be 'account_onboarding' or 'account_update'.`,
        'invalid_request_error',
        'parameter_invalid_string_empty',
        'type',
      );
    }
    if (input.type === 'account_update' && account.controller.requirement_collection !== 'application') {
      throw new StripeWireError(
        400,
        'You cannot create an account link of type `account_update` for an account where `controller.requirement_collection` is `stripe`.',
        'invalid_request_error',
        undefined,
        'type',
      );
    }

    const refreshUrl = validateHttpUrl(input.refresh_url, 'refresh_url');
    const returnUrl = validateHttpUrl(input.return_url, 'return_url');

    const created = this.nowUnix();
    const expiresAt = created + ACCOUNT_LINK_TTL_SECONDS;
    const token = this.newId('al');
    const url = `${hostedBaseUrl}/connect/setup/c/${account.id}/${token}`;

    const stored: StoredAccountLink = {
      token,
      accountId: account.id,
      type: input.type as StripeAccountLinkType,
      return_url: returnUrl,
      refresh_url: refreshUrl,
      ...(input.collection_options ? {
        collection_options: {
          ...(input.collection_options.fields === 'currently_due' || input.collection_options.fields === 'eventually_due'
            ? { fields: input.collection_options.fields }
            : {}),
          ...(input.collection_options.future_requirements === 'include' || input.collection_options.future_requirements === 'omit'
            ? { future_requirements: input.collection_options.future_requirements }
            : {}),
        },
      } : {}),
      created,
      expires_at: expiresAt,
      url,
      used: false,
    };

    this.accountLinkCreated.add(account.id);
    this.accountLinks.set(token, stored);

    return {
      object: 'account_link',
      created,
      expires_at: expiresAt,
      url,
    };
  }

  /**
   * Opens a single-use hosted AccountLink. Expired or previously-visited links
   * redirect to `refresh_url`, matching Stripe Connect AccountLink semantics.
   */
  openAccountLink(
    accountId: string,
    token: string,
  ):
    | { status: 'redirect_refresh'; redirectUrl: string }
    | { status: 'ready'; session: HostedOnboardingSession; account: StripeAccount; link: StoredAccountLink } {
    const link = this.accountLinks.get(token);
    if (!link || link.accountId !== accountId) {
      throw new StripeWireError(404, `No such account link: ${token}`, 'invalid_request_error', 'resource_missing');
    }
    const account = this.requireAccount(accountId);
    if (link.used || this.nowUnix() >= link.expires_at) {
      return { status: 'redirect_refresh', redirectUrl: link.refresh_url };
    }
    link.used = true;
    const sessionToken = this.newId('obs');
    const session: HostedOnboardingSession = {
      token: sessionToken,
      linkToken: link.token,
      accountId: account.id,
      return_url: link.return_url,
      refresh_url: link.refresh_url,
      completed: false,
    };
    this.onboardingSessions.set(sessionToken, session);
    return { status: 'ready', session, account: this.cloneAccount(account), link };
  }

  submitOnboardingSession(
    sessionToken: string,
    outcome: 'complete' | 'card-only' | 'pending' | 'exit' | 'reject' | 'refresh',
    details?: {
      email?: string;
      business_name?: string;
      business_url?: string;
      mcc?: string;
      reject_reason?: string;
    },
  ): { redirectUrl: string; events: StripeEvent[]; account: StripeAccount } {
    const session = this.onboardingSessions.get(sessionToken);
    if (!session) {
      throw new StripeWireError(404, `No such onboarding session: ${sessionToken}`, 'invalid_request_error', 'resource_missing');
    }
    const account = this.requireAccount(session.accountId);
    if (session.completed) {
      return { redirectUrl: session.return_url, events: [], account: this.cloneAccount(account) };
    }
    session.completed = true;
    if (outcome === 'refresh') {
      return { redirectUrl: session.refresh_url, events: [], account: this.cloneAccount(account) };
    }

    const before = this.cloneAccount(account);
    if (details?.email?.trim()) account.email = details.email.trim();
    if (details?.business_name?.trim()) {
      account.business_profile.name = details.business_name.trim();
      account.settings.dashboard.display_name = details.business_name.trim();
    }
    if (details?.business_url?.trim()) account.business_profile.url = details.business_url.trim();
    if (details?.mcc?.trim()) account.business_profile.mcc = details.mcc.trim();

    if (outcome === 'complete') {
      account.tos_acceptance = {
        date: account.tos_acceptance.date ?? this.nowUnix(),
        ip: account.tos_acceptance.ip ?? '127.0.0.1',
        user_agent: account.tos_acceptance.user_agent ?? 'algasim-hosted-onboarding',
      };
      applyPresetAccountState(account, 'ready');
    } else if (outcome === 'card-only') {
      account.tos_acceptance = {
        date: account.tos_acceptance.date ?? this.nowUnix(),
        ip: account.tos_acceptance.ip ?? '127.0.0.1',
        user_agent: account.tos_acceptance.user_agent ?? 'algasim-hosted-onboarding',
      };
      applyPresetAccountState(account, 'card-only');
    } else if (outcome === 'pending') {
      account.tos_acceptance = {
        date: account.tos_acceptance.date ?? this.nowUnix(),
        ip: account.tos_acceptance.ip ?? '127.0.0.1',
        user_agent: account.tos_acceptance.user_agent ?? 'algasim-hosted-onboarding',
      };
      applyPresetAccountState(account, 'pending');
    } else if (outcome === 'reject') {
      const reason = details?.reject_reason?.trim() || 'rejected.fraud';
      applyPresetAccountState(account, 'rejected', { disabledReason: reason });
    }

    const hasChanges = JSON.stringify(before) !== JSON.stringify(account);
    const events = hasChanges ? this.emitAccountUpdateEvents(before, account) : [];
    return { redirectUrl: session.return_url, events, account: this.cloneAccount(account) };
  }

  /** Direct control-plane account state transition; emits account.updated. */
  setAccountState(
    accountId: string,
    state: StripeAccountPresetState,
    overrides?: {
      disabledReason?: string | null;
      currentlyDue?: string[];
      pastDue?: string[];
      pendingVerification?: string[];
      capabilities?: Record<string, StripeCapabilityStatus>;
      chargesEnabled?: boolean;
      payoutsEnabled?: boolean;
      detailsSubmitted?: boolean;
    },
  ): { account: StripeAccount; events: StripeEvent[] } {
    const account = this.requireAccount(accountId);
    const before = this.cloneAccount(account);
    applyPresetAccountState(account, state, overrides);
    const events = this.emitAccountUpdateEvents(before, account);
    return { account: this.cloneAccount(account), events };
  }

  /**
   * Consumes an open AccountLink (by link URL or latest open link for accountId)
   * and applies the requested onboarding outcome, honoring single-use and expiry.
   */
  completeAccountLink(input: {
    url?: string;
    accountId?: string;
    outcome?: 'complete' | 'card-only' | 'pending' | 'exit' | 'reject' | 'refresh';
  }):
    | { status: 'redirect_refresh'; redirectUrl: string; accountId: string }
    | { status: 'completed'; redirectUrl: string; account: StripeAccount; events: StripeEvent[] } {
    let link: StoredAccountLink | undefined;
    if (input.url) {
      const match = /\/connect\/setup\/c\/(acct_[^/]+)\/([^/?#]+)/.exec(input.url);
      if (!match) {
        throw new StripeWireError(400, `Invalid AccountLink URL: ${input.url}`);
      }
      const [, accountId, token] = match;
      const found = this.accountLinks.get(token);
      if (!found || found.accountId !== accountId) {
        throw new StripeWireError(404, `No such account link: ${token}`);
      }
      link = found;
    } else if (input.accountId) {
      const candidates = [...this.accountLinks.values()].filter((l) => l.accountId === input.accountId);
      link = candidates.at(-1);
      if (!link) {
        throw new StripeWireError(404, `No account link found for account: ${input.accountId}`);
      }
    } else {
      throw new StripeWireError(400, 'Provide either url or accountId');
    }

    const opened = this.openAccountLink(link.accountId, link.token);
    if (opened.status === 'redirect_refresh') {
      return { status: 'redirect_refresh', redirectUrl: opened.redirectUrl, accountId: link.accountId };
    }
    const result = this.submitOnboardingSession(opened.session.token, input.outcome ?? 'complete');
    return { status: 'completed', ...result };
  }

  // ── Webhook endpoints ─────────────────────────────────────────────────────

  createWebhookEndpoint(input: {
    id?: string;
    url: string;
    enabled_events: string[];
    connect?: boolean;
    description?: string | null;
    metadata?: Record<string, string>;
    api_version?: string | null;
    secret?: string;
  }): StripeWebhookEndpoint {
    if (!input.url) throw new StripeWireError(400, 'Missing required param: url.');
    if (!input.enabled_events?.length) throw new StripeWireError(400, 'Missing required param: enabled_events.');
    const id = input.id ?? this.newId('we');
    const endpoint: StripeWebhookEndpoint = {
      id,
      object: 'webhook_endpoint',
      url: input.url,
      enabled_events: [...input.enabled_events],
      status: 'enabled',
      description: input.description ?? null,
      metadata: { ...(input.metadata ?? {}) },
      api_version: input.api_version ?? null,
      application: null,
      created: this.nowUnix(),
      livemode: false,
    };
    const secret = input.secret ?? `whsec_${this.newId('sim')}`;
    this.webhookEndpoints.set(id, endpoint);
    this.endpointSecrets.set(id, secret);
    this.endpointConnectFlags.set(id, Boolean(input.connect));
    return { ...endpoint, enabled_events: [...endpoint.enabled_events], secret };
  }

  private requireWebhookEndpoint(id: string): StripeWebhookEndpoint {
    const endpoint = this.webhookEndpoints.get(id);
    if (!endpoint) {
      throw new StripeWireError(404, `No such webhook endpoint: '${id}'`, 'invalid_request_error', 'resource_missing');
    }
    return endpoint;
  }

  getWebhookEndpoint(id: string): StripeWebhookEndpoint {
    const endpoint = this.requireWebhookEndpoint(id);
    return { ...endpoint, enabled_events: [...endpoint.enabled_events], metadata: { ...endpoint.metadata } };
  }

  listWebhookEndpoints(): StripeList<StripeWebhookEndpoint> {
    const data = [...this.webhookEndpoints.keys()].map((id) => this.getWebhookEndpoint(id));
    return { object: 'list', url: '/v1/webhook_endpoints', has_more: false, data };
  }

  /** Stripe update semantics: only supplied fields change; the signing secret is kept. */
  updateWebhookEndpoint(id: string, input: {
    url?: string;
    enabled_events?: string[];
    disabled?: boolean;
    description?: string | null;
    metadata?: Record<string, string>;
  }): StripeWebhookEndpoint {
    const target = this.requireWebhookEndpoint(id);
    if (input.url !== undefined) target.url = input.url;
    if (input.enabled_events !== undefined) {
      if (!input.enabled_events.length) throw new StripeWireError(400, 'enabled_events cannot be empty.');
      target.enabled_events = [...input.enabled_events];
    }
    if (input.disabled !== undefined) target.status = input.disabled ? 'disabled' : 'enabled';
    if (input.description !== undefined) target.description = input.description;
    if (input.metadata !== undefined) target.metadata = { ...target.metadata, ...input.metadata };
    return this.getWebhookEndpoint(id);
  }

  deleteWebhookEndpoint(id: string): { id: string; object: 'webhook_endpoint'; deleted: true } {
    this.requireWebhookEndpoint(id);
    this.webhookEndpoints.delete(id);
    this.endpointSecrets.delete(id);
    this.endpointConnectFlags.delete(id);
    return { id, object: 'webhook_endpoint', deleted: true };
  }

  /**
   * Where an event of this type is delivered: every config-level target
   * (signed with the account webhook secret) plus every enabled endpoint
   * subscribed to the type or to '*' and matching the Connect/platform scope.
   */
  webhookDeliveryTargets(eventType: string, options?: { isConnectEvent?: boolean }): WebhookDeliveryTarget[] {
    const isConnectEvent = Boolean(options?.isConnectEvent);
    const targets: WebhookDeliveryTarget[] = this.webhookTargets.map((url) => ({ url, secret: this.webhookSecret }));
    for (const endpoint of this.webhookEndpoints.values()) {
      if (endpoint.status !== 'enabled') continue;
      const endpointIsConnect = this.endpointConnectFlags.get(endpoint.id) ?? false;
      if (endpointIsConnect !== isConnectEvent) continue;
      if (!endpoint.enabled_events.includes('*') && !endpoint.enabled_events.includes(eventType)) continue;
      targets.push({ url: endpoint.url, secret: this.endpointSecrets.get(endpoint.id) ?? '', endpointId: endpoint.id });
    }
    return targets;
  }

  // ── Events & webhook deliveries ───────────────────────────────────────────

  emitEvent(
    type: string,
    object:
      | StripeCheckoutSession
      | StripePaymentIntent
      | StripeSubscription
      | StripeInvoice
      | StripeAccount
      | StripeCapability,
    options?: {
      account?: string;
      api_version?: string | null;
      previous_attributes?: Record<string, unknown>;
    },
  ): StripeEvent {
    const isConnectEvent = Boolean(options?.account);
    const event: StripeEvent = {
      id: this.newId('evt'),
      object: 'event',
      ...(options?.account ? { account: options.account } : {}),
      ...(options?.api_version !== undefined ? { api_version: options.api_version } : {}),
      type,
      created: this.nowUnix(),
      livemode: false,
      pending_webhooks: this.webhookDeliveryTargets(type, { isConnectEvent }).length,
      // Snapshot v1 event data at emission. Retries must retain the original
      // state even when the live PaymentIntent or Checkout Session changes.
      data: {
        object: structuredClone(object),
        ...(options?.previous_attributes !== undefined
          ? { previous_attributes: structuredClone(options.previous_attributes) }
          : {}),
      },
    };
    this.events.set(event.id, event);
    return event;
  }

  listEvents(): StripeEvent[] {
    return [...this.events.values()];
  }

  recordDelivery(delivery: Omit<WebhookDelivery, 'deliveredAt'>): void {
    this.deliveries.push({
      ...delivery,
      deliveredAt: this.env.clock.now().toISOString(),
    });
  }

  // ── Operation faults ──────────────────────────────────────────────────────

  armOperationFault(fault: OperationFault): void {
    this.operationFaults.set(fault.operation, { ...fault });
  }

  disarmOperationFaults(): void {
    this.operationFaults.clear();
  }

  operationFaultList(): OperationFault[] {
    return [...this.operationFaults.values()];
  }

  /** Returns and consumes a fault for an operation, or null when none armed. */
  consumeOperationFault(operation: string): OperationFault | null {
    const fault = this.operationFaults.get(operation);
    if (!fault) return null;
    fault.remaining -= 1;
    if (fault.remaining <= 0) {
      this.operationFaults.delete(operation);
    }
    return { ...fault, remaining: fault.remaining };
  }
}
