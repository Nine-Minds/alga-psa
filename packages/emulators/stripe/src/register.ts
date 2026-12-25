import { z } from 'zod';
import type { ControlRegistry } from '@alga-psa/emulator-host';
import { ControlError } from '@alga-psa/emulator-host';
import type { StripeEmulatorConfig, StripeEmulatorCore } from './core';
import { deliverEvent } from './notifier';

const addressSchema = z.object({
  line1: z.string().optional(),
  line2: z.string().optional(),
  city: z.string().optional(),
  state: z.string().optional(),
  postal_code: z.string().optional(),
  country: z.string().optional(),
});

/**
 * Masks a credential for control-plane responses. The raw value stays internal
 * to the core (auth checks, webhook signing); only masked forms round-trip.
 */
function redactCredential(value: string): string {
  if (!value) return '';
  return value.length <= 8 ? '••••' : `${value.slice(0, 5)}…${value.slice(-4)}`;
}

/** Control-plane view of the configuration with credentials masked. */
function redactedConfig(config: StripeEmulatorConfig) {
  return {
    ...config,
    secretKey: redactCredential(config.secretKey),
    webhookSecret: redactCredential(config.webhookSecret),
  };
}

export function register(reg: ControlRegistry, core: StripeEmulatorCore): void {
  reg.action({
    name: 'redeliver-event',
    description: 'Redeliver an existing event with the same ID and payload and a fresh webhook signature',
    params: z.object({ eventId: z.string() }),
    run: async ({ eventId }) => {
      const event = core.events.get(eventId);
      if (!event) throw new ControlError(404, 'Unknown Stripe event');
      await deliverEvent(core, event, core.env);
      return { eventId: event.id, eventType: event.type };
    },
  });

  reg.seeder({
    name: 'config',
    description: 'Configure test credentials, webhook targets, and the public hosted checkout base URL',
    params: z.object({
      secretKey: z.string().optional(),
      accountId: z.string().regex(/^acct_[A-Za-z0-9_]+$/).optional(),
      webhookSecret: z.string().optional(),
      publishableKey: z.string().optional(),
      webhookTarget: z.string().optional(),
      hostedBaseUrl: z.string().optional(),
    }),
    run: ({ secretKey, accountId, webhookSecret, publishableKey, webhookTarget, hostedBaseUrl }) => {
      if (webhookTarget !== undefined) {
        const targets = core.webhookTargets;
        if (!targets.includes(webhookTarget)) targets.push(webhookTarget);
      }
      return redactedConfig(
        core.configure({
          secretKey,
          accountId,
          webhookSecret,
          publishableKey,
          hostedBaseUrl: hostedBaseUrl ?? null,
        })
      );
    },
  });

  reg.seeder({
    name: 'webhook-endpoint',
    description:
      'Create a webhook endpoint with a fixed id and signing secret (deterministic test setup); events are delivered to its current URL signed with that secret',
    params: z.object({
      id: z.string().optional(),
      url: z.string(),
      enabledEvents: z.array(z.string()).min(1).default(['*']),
      connect: z.boolean().default(false),
      secret: z.string().optional(),
      description: z.string().optional(),
    }),
    run: ({ id, url, enabledEvents, connect, secret, description }) => {
      if (id && core.webhookEndpoints.has(id)) core.deleteWebhookEndpoint(id);
      const created = core.createWebhookEndpoint({
        id,
        url,
        enabled_events: enabledEvents ?? ['*'],
        connect,
        secret,
        description,
      });
      return { ...created, secret: redactCredential(created.secret ?? '') };
    },
  });

  reg.seeder({
    name: 'account',
    description: 'Create a connected Stripe account directly (deterministic test setup)',
    params: z.object({
      id: z.string().optional(),
      type: z.enum(['express', 'standard', 'custom']).default('express'),
      country: z.string().default('US'),
      email: z.string().email().optional(),
      businessName: z.string().optional(),
      capabilities: z.array(z.string()).default(['card_payments', 'transfers']),
      state: z.enum(['unverified', 'pending', 'ready', 'card-only', 'restricted', 'rejected']).default('unverified'),
      metadata: z.record(z.string(), z.string()).optional(),
    }),
    run: ({ id, type, country, email, businessName, capabilities, state, metadata }) => {
      const capInput: Record<string, { requested: boolean }> = {};
      for (const cap of capabilities ?? ['card_payments', 'transfers']) {
        capInput[cap] = { requested: true };
      }
      return core.createAccount({
        id,
        type: type ?? 'express',
        country: country ?? 'US',
        email,
        business_profile: businessName ? { name: businessName } : undefined,
        capabilities: capInput,
        metadata,
        presetState: state ?? 'unverified',
      });
    },
  });

  reg.seeder({
    name: 'customer',
    description: 'Create a Stripe customer directly (deterministic test setup)',
    params: z.object({
      email: z.string().email(),
      name: z.string().optional(),
      id: z.string().optional(),
      address: addressSchema.optional(),
      phone: z.string().optional(),
      metadata: z.record(z.string(), z.string()).optional(),
      defaultPaymentMethod: z.string().optional(),
    }),
    run: ({ email, name, id, address, phone, metadata, defaultPaymentMethod }) =>
      core.createCustomer({ id, email, name, address, phone, metadata, defaultPaymentMethod }),
  });

  reg.seeder({
    name: 'payment-method',
    description: 'Seed an attached test card and successful off-session SetupIntent for Stripe import review',
    params: z.object({
      id: z.string().regex(/^pm_[A-Za-z0-9_]+$/), customer: z.string().regex(/^cus_[A-Za-z0-9_]+$/),
      brand: z.string().optional(), last4: z.string().regex(/^\d{4}$/).optional(), expMonth: z.number().int().min(1).max(12).optional(),
      expYear: z.number().int().optional(), fingerprint: z.string().optional(), metadata: z.record(z.string(), z.string()).optional(),
      allowRedisplay: z.enum(['always', 'limited', 'unspecified']).optional(), offSession: z.boolean().optional(), isDefault: z.boolean().optional(),
    }),
    run: (input) => core.createPaymentMethod(input),
  });

  reg.seeder({
    name: 'product',
    description: 'Create or update a product that prices reference (deterministic test setup)',
    params: z.object({
      id: z.string().optional(),
      name: z.string().optional(),
      description: z.string().optional(),
      metadata: z.record(z.string(), z.string()).optional(),
    }),
    run: ({ id, name, description, metadata }) => core.createProduct({ id, name, description, metadata }),
  });

  reg.seeder({
    name: 'price',
    description: 'Create a recurring or one-time price for subscription checkout (deterministic test setup)',
    params: z.object({
      id: z.string().optional(),
      unitAmount: z.number().int().nonnegative(),
      currency: z.string().optional(),
      interval: z.enum(['month', 'year']).optional(),
      product: z.string().optional(),
    }),
    run: ({ id, unitAmount, currency, interval, product }) => core.createPrice({ id, unitAmount, currency, interval, product }),
  });

  reg.seeder({
    name: 'subscription',
    description: 'Create a subscription directly for a customer (deterministic test setup)',
    params: z.object({
      customer: z.string(),
      priceId: z.string(),
      quantity: z.number().int().positive().default(1),
      metadata: z.record(z.string(), z.string()).optional(),
      status: z.enum(['active', 'trialing', 'past_due', 'canceled', 'incomplete', 'incomplete_expired']).optional(),
      cancelAtPeriodEnd: z.boolean().optional(),
    }),
    run: ({ customer, priceId, quantity, metadata, status, cancelAtPeriodEnd }) =>
      core.createSubscription({ customer, priceId, quantity, metadata, status, cancelAtPeriodEnd }),
  });

  reg.action({
    name: 'complete-session',
    description:
      'Mark a Checkout session paid, emit checkout.session.completed, and deliver the signed webhook; billingDetails become the session customer_details',
    params: z.object({
      sessionId: z.string(),
      billingDetails: z
        .object({ name: z.string().optional(), phone: z.string().optional(), address: addressSchema.optional() })
        .optional(),
    }),
    run: async ({ sessionId, billingDetails }) => {
      const event = core.completeSession(sessionId, billingDetails);
      await deliverEvent(core, event, core.env);
      return { eventId: event.id, eventType: event.type, sessionId };
    },
  });

  reg.action({
    name: 'fail-session',
    description: 'Record a failed attempt, emit payment_intent.payment_failed, and deliver the signed webhook',
    params: z.object({ sessionId: z.string() }),
    run: async ({ sessionId }) => {
      const event = core.failSession(sessionId);
      await deliverEvent(core, event, core.env);
      return { eventId: event.id, eventType: event.type, sessionId };
    },
  });

  reg.action({
    name: 'expire-session',
    description: 'Expire an open Checkout session, emit checkout.session.expired, and deliver the signed webhook',
    params: z.object({ sessionId: z.string() }),
    run: async ({ sessionId }) => {
      const event = core.expireSession(sessionId);
      await deliverEvent(core, event, core.env);
      return { eventId: event.id, eventType: event.type, sessionId };
    },
  });

  reg.action({
    name: 'update-account',
    description:
      'Transition a connected account verification state, emit account.updated (and capability.updated), and deliver signed webhooks',
    params: z.object({
      accountId: z.string(),
      state: z.enum(['unverified', 'pending', 'ready', 'card-only', 'restricted', 'rejected']),
      disabledReason: z.string().nullable().optional(),
      currentlyDue: z.array(z.string()).optional(),
      pastDue: z.array(z.string()).optional(),
      pendingVerification: z.array(z.string()).optional(),
      capabilities: z.record(z.string(), z.enum(['active', 'inactive', 'pending'])).optional(),
      chargesEnabled: z.boolean().optional(),
      payoutsEnabled: z.boolean().optional(),
      detailsSubmitted: z.boolean().optional(),
    }),
    run: async ({
      accountId,
      state,
      disabledReason,
      currentlyDue,
      pastDue,
      pendingVerification,
      capabilities,
      chargesEnabled,
      payoutsEnabled,
      detailsSubmitted,
    }) => {
      const { account, events } = core.setAccountState(accountId, state, {
        disabledReason,
        currentlyDue,
        pastDue,
        pendingVerification,
        capabilities,
        chargesEnabled,
        payoutsEnabled,
        detailsSubmitted,
      });
      for (const event of events) {
        await deliverEvent(core, event, core.env);
      }
      return {
        accountId: account.id,
        charges_enabled: account.charges_enabled,
        payouts_enabled: account.payouts_enabled,
        details_submitted: account.details_submitted,
        capabilities: account.capabilities,
        eventIds: events.map((e) => e.id),
      };
    },
  });

  reg.action({
    name: 'complete-account-link',
    description:
      'Simulate a merchant opening and completing a hosted Connect AccountLink (honors single-use and expiry; delivers account.updated webhook)',
    params: z.object({
      url: z.string().optional(),
      accountId: z.string().optional(),
      outcome: z.enum(['complete', 'card-only', 'pending', 'exit', 'reject', 'refresh']).default('complete'),
    }),
    run: async ({ url, accountId, outcome }) => {
      const result = core.completeAccountLink({ url, accountId, outcome: outcome ?? 'complete' });
      if (result.status === 'redirect_refresh') {
        return result;
      }
      for (const event of result.events) {
        await deliverEvent(core, event, core.env);
      }
      return {
        status: result.status,
        redirectUrl: result.redirectUrl,
        accountId: result.account.id,
        charges_enabled: result.account.charges_enabled,
        payouts_enabled: result.account.payouts_enabled,
        details_submitted: result.account.details_submitted,
        eventIds: result.events.map((e) => e.id),
      };
    },
  });

  reg.fault({
    name: 'operation-fault',
    description:
      'Fail a specific operation (customers.*, checkout.sessions.*, webhook_endpoints.*, accounts.*, account_links.*) with a Stripe error envelope, optionally only N times',
    params: z.object({
      operation: z.enum([
        'customers.list',
        'customers.create',
        'customers.retrieve',
        'checkout.sessions.create',
        'checkout.sessions.retrieve',
        'checkout.sessions.expire',
        'webhook_endpoints.create',
        'webhook_endpoints.retrieve',
        'webhook_endpoints.update',
        'webhook_endpoints.delete',
        'webhook_endpoints.list',
        'accounts.create',
        'accounts.retrieve',
        'accounts.update',
        'accounts.list',
        'accounts.delete',
        'accounts.reject',
        'accounts.capabilities.list',
        'accounts.capabilities.retrieve',
        'accounts.capabilities.update',
        'accounts.login_links.create',
        'account_links.create',
      ]),
      status: z.number().int().min(400).max(599).default(500),
      code: z.string().default('api_error'),
      message: z.string().default('Simulated Stripe operation failure'),
      remaining: z.number().int().positive().optional(),
    }),
    arm: ({ operation, status, code, message, remaining }) => {
      core.armOperationFault({
        operation,
        status: status ?? 500,
        code,
        message,
        remaining: remaining ?? 1,
      });
    },
    disarm: () => core.disarmOperationFaults(),
  });

  reg.stateView({
    name: 'config',
    description: 'Test credentials (masked), webhook targets, and hosted base URL',
    get: () => redactedConfig(core.config()),
  });

  reg.stateView({
    name: 'customers',
    description: 'Stripe customers',
    get: () => [...core.customers.values()],
  });

  reg.stateView({ name: 'payment-methods', description: 'Attached Stripe test cards', get: () => [...core.paymentMethods.values()] });
  reg.stateView({ name: 'setup-intents', description: 'Stripe setup intents', get: () => [...core.setupIntents.values()] });

  reg.stateView({
    name: 'checkout-sessions',
    description: 'Checkout sessions (including payment intent ids and URLs)',
    get: () => [...core.sessions.values()],
  });

  reg.stateView({
    name: 'payment-intents',
    description: 'Payment intents',
    get: () => [...core.paymentIntents.values()],
  });

  reg.stateView({
    name: 'products',
    description: 'Products',
    get: () => [...core.products.values()],
  });

  reg.stateView({
    name: 'prices',
    description: 'Prices',
    get: () => [...core.prices.values()],
  });

  reg.stateView({
    name: 'subscriptions',
    description: 'Subscriptions',
    get: () => [...core.subscriptions.values()],
  });

  reg.stateView({
    name: 'webhook-endpoints',
    description: 'Webhook endpoints (current URL, enabled events, status); signing secrets are never shown',
    get: () => core.listWebhookEndpoints().data,
  });

  reg.stateView({
    name: 'events',
    description: 'Emitted Stripe events',
    get: () => core.listEvents(),
  });

  reg.stateView({
    name: 'webhook-deliveries',
    description: 'Webhook delivery records (event, target, attempt, status, response)',
    get: () => core.deliveries,
  });

  reg.stateView({
    name: 'operation-faults',
    description: 'Armed operation faults',
    get: () => core.operationFaultList(),
  });

  reg.stateView({
    name: 'accounts',
    description: 'Connected Stripe accounts',
    get: () => [...core.accounts.values()],
  });

  reg.stateView({
    name: 'account-links',
    description: 'Connect AccountLinks (single-use status and expiry)',
    get: () => [...core.accountLinks.values()],
  });
}
