import type { EmulatorCore, HostEnv } from '@alga-psa/emulator-host';

/** Stripe-shaped error the wire shell serializes. */
export class StripeWireError extends Error {
  constructor(
    public readonly status: number,
    message: string,
    public readonly errorType: 'invalid_request_error' | 'authentication_error' | 'api_error' | 'card_error' = 'invalid_request_error',
    public readonly code?: string,
    /** Additional Stripe error fields (decline_code, payment_intent, ...). */
    public readonly details: Record<string, unknown> = {},
  ) {
    super(message);
    this.name = 'StripeWireError';
  }

  toEnvelope(): { error: { type: string; code?: string; message: string; [key: string]: unknown } } {
    return {
      error: {
        type: this.errorType,
        ...(this.code ? { code: this.code } : {}),
        message: this.message,
        ...this.details,
      },
    };
  }
}

export interface StripeEmulatorConfig {
  secretKey: string;
  accountId: string;
  webhookSecret: string;
  publishableKey: string;
  webhookTargets: string[];
  hostedBaseUrl: string | null;
}

export interface StripeCustomer {
  id: string;
  object: 'customer';
  email: string;
  name: string;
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

export interface StripeWebhookEndpoint {
  id: string;
  object: 'webhook_endpoint';
  url: string;
  enabled_events: string[];
  status: 'enabled' | 'disabled';
  description: string | null;
  metadata: Record<string, string>;
  created: number;
  livemode: false;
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
  currency: string;
  status: 'draft' | 'open' | 'paid';
  [key: string]: unknown;
}

export interface StripeEvent {
  id: string;
  object: 'event';
  type: string;
  created: number;
  livemode: false;
  pending_webhooks: number;
  data: { object: StripeCheckoutSession | StripePaymentIntent | StripeSubscription | StripeInvoice };
  [key: string]: unknown;
}

export interface WebhookDelivery {
  eventId: string;
  eventType: string;
  target: string;
  attempt: number;
  status: number;
  response: string;
  deliveredAt: string;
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
const DEFAULT_ACCOUNT_ID = 'acct_algasim';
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
  private configuredWebhookTargets = new Set<string>();
  hostedBaseUrl: string | null = null;

  readonly customers = new Map<string, StripeCustomer>();
  readonly paymentMethods = new Map<string, StripePaymentMethod>();
  readonly setupIntents = new Map<string, StripeSetupIntent>();
  readonly sessions = new Map<string, StripeCheckoutSession>();
  readonly paymentIntents = new Map<string, StripePaymentIntent>();
  readonly webhookEndpoints = new Map<string, StripeWebhookEndpoint>();
  /** Idempotency-Key -> PaymentIntent id, so retried confirmations replay the first result. */
  private readonly paymentIntentIdempotency = new Map<string, string>();
  readonly products = new Map<string, StripeProduct>();
  readonly prices = new Map<string, StripePrice>();
  readonly subscriptions = new Map<string, StripeSubscription>();
  readonly events = new Map<string, StripeEvent>();
  /** Subscription-mode checkout inputs retained until completion creates the subscription. */
  private readonly checkoutSubscriptions = new Map<string, { priceId: string; quantity: number }>();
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
    this.sessions.clear();
    this.paymentIntents.clear();
    this.paymentIntentIdempotency.clear();
    this.webhookEndpoints.clear();
    this.products.clear();
    this.prices.clear();
    this.subscriptions.clear();
    this.events.clear();
    this.checkoutSubscriptions.clear();
    this.deliveries.length = 0;
    this.operationFaults.clear();
    this.secretKey = DEFAULT_SECRET_KEY;
    this.accountId = DEFAULT_ACCOUNT_ID;
    this.webhookSecret = DEFAULT_WEBHOOK_SECRET;
    this.publishableKey = DEFAULT_PUBLISHABLE_KEY;
    this.configuredWebhookTargets.clear();
    this.hostedBaseUrl = null;
    this.idCounter = 0;
  }

  config(): StripeEmulatorConfig {
    return {
      secretKey: this.secretKey,
      accountId: this.accountId,
      webhookSecret: this.webhookSecret,
      publishableKey: this.publishableKey,
      webhookTargets: this.webhookTargets,
      hostedBaseUrl: this.hostedBaseUrl,
    };
  }

  configure(config: Partial<StripeEmulatorConfig>): StripeEmulatorConfig {
    if (config.secretKey !== undefined) this.secretKey = config.secretKey;
    if (config.accountId !== undefined) this.accountId = config.accountId;
    if (config.webhookSecret !== undefined) this.webhookSecret = config.webhookSecret;
    if (config.publishableKey !== undefined) this.publishableKey = config.publishableKey;
    if (config.webhookTargets !== undefined) this.configuredWebhookTargets = new Set(config.webhookTargets);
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

  retrieveAccount(): Record<string, unknown> {
    return {
      id: this.accountId, object: 'account', business_type: 'company', charges_enabled: true,
      country: 'US', default_currency: 'usd', details_submitted: true,
      email: 'billing@example.invalid', payouts_enabled: true, type: 'standard', livemode: false,
    };
  }

  // ── Customers ─────────────────────────────────────────────────────────────

  listCustomers(email?: string): StripeList<StripeCustomer> {
    const data = [...this.customers.values()].filter(
      (customer) => !email || customer.email === email,
    );
    return { object: 'list', url: '/v1/customers', has_more: false, data };
  }

  createCustomer(input: { id?: string; email: string; name?: string; metadata?: Record<string, string>; defaultPaymentMethod?: string }): StripeCustomer {
    const id = input.id ?? this.newId('cus');
    const customer: StripeCustomer = {
      id,
      object: 'customer',
      email: input.email,
      name: input.name ?? '',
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
      throw new StripeWireError(402, error.message, 'card_error', error.code, {
        ...(error.decline_code ? { decline_code: error.decline_code } : {}),
        payment_intent: { ...intent },
      });
    }
    return { ...intent };
  }

  // ── Webhook endpoints ─────────────────────────────────────────────────────

  get webhookTargets(): string[] {
    const targets = new Set(this.configuredWebhookTargets);
    for (const endpoint of this.webhookEndpoints.values()) {
      if (endpoint.status === 'enabled') targets.add(endpoint.url);
    }
    return [...targets];
  }

  addWebhookTarget(url: string): void {
    this.configuredWebhookTargets.add(url);
  }

  /**
   * Registers a webhook endpoint. Its URL joins the delivery targets, and the create response
   * carries the emulator's signing secret, which is the secret deliveries are actually signed with.
   */
  createWebhookEndpoint(input: { id?: string; url: string; enabled_events?: string[]; description?: string; metadata?: Record<string, string> }): StripeWebhookEndpoint & { secret: string } {
    if (!input.url) throw new StripeWireError(400, 'Missing required param: url.', 'invalid_request_error', 'parameter_missing');
    const endpoint: StripeWebhookEndpoint = {
      id: input.id ?? this.newId('we'), object: 'webhook_endpoint', url: input.url, enabled_events: input.enabled_events ?? ['*'],
      status: 'enabled', description: input.description ?? null, metadata: input.metadata ?? {}, created: this.nowUnix(), livemode: false,
    };
    this.webhookEndpoints.set(endpoint.id, endpoint);
    return { ...endpoint, secret: this.webhookSecret };
  }

  getWebhookEndpoint(id: string): StripeWebhookEndpoint {
    const endpoint = this.webhookEndpoints.get(id);
    if (!endpoint) throw new StripeWireError(404, `No such webhook endpoint: '${id}'`, 'invalid_request_error', 'resource_missing');
    return endpoint;
  }

  updateWebhookEndpoint(id: string, input: { url?: string; enabled_events?: string[]; disabled?: boolean }): StripeWebhookEndpoint {
    const endpoint = this.getWebhookEndpoint(id);
    if (input.url) endpoint.url = input.url;
    if (input.enabled_events) endpoint.enabled_events = input.enabled_events;
    if (input.disabled !== undefined) endpoint.status = input.disabled ? 'disabled' : 'enabled';
    return { ...endpoint };
  }

  deleteWebhookEndpoint(id: string): { id: string; object: 'webhook_endpoint'; deleted: true } {
    this.getWebhookEndpoint(id);
    this.webhookEndpoints.delete(id);
    return { id, object: 'webhook_endpoint', deleted: true };
  }

  listWebhookEndpoints(): StripeList<StripeWebhookEndpoint> {
    return { object: 'list', url: '/v1/webhook_endpoints', has_more: false, data: [...this.webhookEndpoints.values()].map((endpoint) => ({ ...endpoint })) };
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
      amount_due: input.price.unit_amount * input.quantity, currency: input.price.currency, status: input.status,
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

  /** Complete a session and its payment intent; emits checkout.session.completed. */
  completeSession(sessionId: string): StripeEvent {
    const session = this.getCheckoutSession(sessionId);
    if (session.status === 'expired') {
      // Stripe rejects completion of an expired Checkout Session; an expired
      // session must never become payable again.
      throw new StripeWireError(400, 'This Checkout Session has expired and cannot be completed.');
    }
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

  // ── Events & webhook deliveries ───────────────────────────────────────────

  emitEvent(type: string, object: StripeCheckoutSession | StripePaymentIntent | StripeSubscription | StripeInvoice): StripeEvent {
    const event: StripeEvent = {
      id: this.newId('evt'),
      object: 'event',
      type,
      created: this.nowUnix(),
      livemode: false,
      pending_webhooks: this.webhookTargets.length,
      // Snapshot v1 event data at emission. Retries must retain the original
      // state even when the live PaymentIntent or Checkout Session changes.
      data: { object: structuredClone(object) },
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
