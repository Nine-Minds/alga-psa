import express from 'express';
import type { NextFunction, Request, RequestHandler, Response, Router } from 'express';
import { route } from '@alga-psa/emulator-host';
import type { HostEnv } from '@alga-psa/emulator-host';
import { StripeWireError } from './core';
import type {
  StripeEmulatorCore,
  StripeCheckoutSession,
  StripeEvent,
  StripeAddressInput,
} from './core';
import type { HostedOnboardingSession, StripeAccount } from './connect';
import { deliverEvent } from './notifier';

const OPERATIONS = [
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
] as const;

const KNOWN_ERROR_TYPES = new Set([
  'invalid_request_error',
  'authentication_error',
  'api_error',
  'card_error',
]);

function checkFault(core: StripeEmulatorCore, operation: string): void {
  const fault = core.consumeOperationFault(operation);
  if (fault) {
    const errorType = KNOWN_ERROR_TYPES.has(fault.code)
      ? (fault.code as 'invalid_request_error' | 'authentication_error' | 'api_error' | 'card_error')
      : 'api_error';
    throw new StripeWireError(fault.status, fault.message, errorType, fault.code);
  }
}

function bearerAuth(core: StripeEmulatorCore): RequestHandler {
  return (req, _res, next) => {
    try {
      core.authenticate(String(req.headers.authorization ?? ''));
      next();
    } catch (error) {
      next(error);
    }
  };
}

function hostedBaseFromRequest(req: Request, core: StripeEmulatorCore): string {
  if (core.hostedBaseUrl) return core.hostedBaseUrl.replace(/\/$/, '');
  const host = req.get('host') || 'localhost';
  const protocol = req.protocol || 'http';
  return `${protocol}://${host}`;
}

function expandIncludes(expand: unknown, name: string): boolean {
  // Express 5's default "simple" query parser leaves `expand[]=` as the literal
  // key `expand[]`; normalize both forms.
  const raw = Array.isArray(expand) ? expand : expand ? [expand] : [];
  return raw.map(String).includes(name);
}

function sessionResponse(core: StripeEmulatorCore, session: StripeCheckoutSession, expand: unknown): StripeCheckoutSession {
  if (expandIncludes(expand, 'payment_intent') && session.payment_intent) {
    const intent = core.paymentIntents.get(session.payment_intent);
    return { ...session, payment_intent: intent ?? session.payment_intent } as StripeCheckoutSession;
  }
  return { ...session };
}

/** Form-encoded `enabled_events[0]=…` arrives as an array (or index-keyed object). */
function stringList(value: unknown): string[] | undefined {
  if (value === undefined) return undefined;
  const raw = Array.isArray(value) ? value : value && typeof value === 'object' ? Object.values(value) : [value];
  return raw.map(String);
}

function optionalBoolean(value: unknown): boolean | undefined {
  if (value === undefined) return undefined;
  return value === true || value === 'true';
}

function formatMoney(cents: number, currency: string): string {
  return `${currency.toUpperCase()} ${(cents / 100).toFixed(2)}`;
}

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
}

/** Reads a Stripe form-encoded address (address[line1]=..., parsed to an object) into address input. */
function addressParam(value: unknown): StripeAddressInput | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const raw = value as Record<string, unknown>;
  const field = (key: string) => (typeof raw[key] === 'string' ? (raw[key] as string) : undefined);
  return {
    line1: field('line1'),
    line2: field('line2'),
    city: field('city'),
    state: field('state'),
    postal_code: field('postal_code'),
    country: field('country'),
  };
}

/**
 * Billing fields as Stripe Checkout shows them: country and postal code with
 * the card ('auto'), the full address when billing_address_collection is 'required'.
 */
function billingFields(session: StripeCheckoutSession): string {
  const input = (name: string, label: string, attrs = '') =>
    `<label style="display:block;text-align:left;margin:8px 0;font-size:14px;">${label}
      <input name="${name}" ${attrs} style="display:block;width:100%;box-sizing:border-box;padding:8px;margin-top:4px;border:1px solid #ccc;border-radius:4px;"></label>`;
  const full = session.billing_address_collection === 'required';
  return `<fieldset style="border:1px solid #e3e3e3;border-radius:6px;padding:8px 16px;margin:16px 0;">
    <legend style="font-size:13px;color:#555;">${full ? 'Billing address' : 'Card billing details'}</legend>
    ${full ? input('name', 'Name on card', 'autocomplete="cc-name"') : ''}
    ${full ? input('address[line1]', 'Address line 1', 'autocomplete="address-line1"') : ''}
    ${full ? input('address[line2]', 'Address line 2', 'autocomplete="address-line2"') : ''}
    ${full ? input('address[city]', 'City', 'autocomplete="address-level2"') : ''}
    ${full ? input('address[state]', 'State / province', 'autocomplete="address-level1"') : ''}
    ${input('address[postal_code]', 'Postal code', 'autocomplete="postal-code"')}
    ${input('address[country]', 'Country (two-letter code)', 'autocomplete="country" maxlength="2" placeholder="US"')}
  </fieldset>`;
}

function hostedCheckoutPage(session: StripeCheckoutSession): string {
  return `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><title>Simulated Stripe Checkout</title></head>
<body style="font-family:system-ui,sans-serif;max-width:480px;margin:48px auto;padding:0 16px;text-align:center;">
  <h1>Simulated Stripe Checkout</h1>
  <p>${session.mode === 'subscription' ? 'Subscription' : 'Invoice'} total: <strong>${formatMoney(session.amount_total, session.currency)}</strong></p>
  <p style="font-size:12px;color:#777;">Session <code>${escapeHtml(session.id)}</code></p>
  <form method="POST" action="/checkout/sessions/${session.id}/pay" style="margin:16px 0;">
    ${billingFields(session)}
    <button type="submit" style="background:#635bff;color:#fff;border:0;padding:12px 28px;border-radius:6px;font-size:16px;cursor:pointer;">Pay</button>
  </form>
  <form method="POST" action="/checkout/sessions/${session.id}/decline" style="margin:8px 0;">
    <button type="submit" style="background:#eee;color:#333;border:1px solid #ccc;padding:10px 24px;border-radius:6px;font-size:14px;cursor:pointer;">Decline</button>
  </form>
  <form method="POST" action="/checkout/sessions/${session.id}/cancel" style="margin:8px 0;">
    <button type="submit" style="background:none;color:#666;border:0;text-decoration:underline;cursor:pointer;">Cancel</button>
  </form>
</body>
</html>`;
}

function hostedDeclinePage(session: StripeCheckoutSession, message: string): string {
  return `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><title>Payment declined</title></head>
<body style="font-family:system-ui,sans-serif;max-width:480px;margin:48px auto;padding:0 16px;text-align:center;">
  <h1>Payment declined</h1>
  <p>${message}</p>
  <form method="POST" action="/checkout/sessions/${session.id}/pay" style="margin:16px 0;">
    <button type="submit" style="background:#635bff;color:#fff;border:0;padding:12px 28px;border-radius:6px;font-size:16px;cursor:pointer;">Try again</button>
  </form>
  <form method="POST" action="/checkout/sessions/${session.id}/cancel" style="margin:8px 0;">
    <button type="submit" style="background:none;color:#666;border:0;text-decoration:underline;cursor:pointer;">Cancel</button>
  </form>
</body>
</html>`;
}

function hostedConnectOnboardingPage(
  session: HostedOnboardingSession,
  account: StripeAccount,
): string {
  const caps = Object.entries(account.capabilities);
  const capSummary = caps.length > 0
    ? caps.map(([name, status]) => `<li><code>${escapeHtml(name)}</code>: <strong>${escapeHtml(status)}</strong></li>`).join('')
    : '<li><em>No capabilities requested</em></li>';
  const reqs = account.requirements.currently_due;
  const reqSummary = reqs.length > 0
    ? reqs.map((req) => `<li><code>${escapeHtml(req)}</code></li>`).join('')
    : '<li><em>No currently due requirements</em></li>';

  return `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><title>Simulated Stripe Connect Onboarding</title></head>
<body style="font-family:system-ui,sans-serif;max-width:560px;margin:40px auto;padding:0 16px;">
  <h1>Simulated Stripe Connect Onboarding</h1>
  <p style="font-size:13px;color:#555;">Account <code>${escapeHtml(account.id)}</code> &middot; Country <strong>${escapeHtml(account.country)}</strong> &middot; Type <code>${escapeHtml(account.type)}</code></p>
  <div style="border:1px solid #e3e3e3;border-radius:6px;padding:12px 16px;margin:16px 0;">
    <p style="margin:0 0 6px;font-size:13px;font-weight:600;">Requested capabilities</p>
    <ul style="margin:0;padding-left:20px;font-size:13px;">${capSummary}</ul>
    <p style="margin:12px 0 6px;font-size:13px;font-weight:600;">Currently due requirements</p>
    <ul style="margin:0;padding-left:20px;font-size:13px;">${reqSummary}</ul>
  </div>
  <form method="POST" action="/connect/setup/s/${escapeHtml(session.token)}/complete" style="margin:16px 0;">
    <label style="display:block;margin:8px 0;font-size:14px;">Business name
      <input name="business_name" value="${escapeHtml(account.business_profile.name ?? 'Test Merchant LLC')}" style="display:block;width:100%;box-sizing:border-box;padding:8px;margin-top:4px;border:1px solid #ccc;border-radius:4px;"></label>
    <label style="display:block;margin:8px 0;font-size:14px;">Business email
      <input name="email" value="${escapeHtml(account.email ?? '')}" placeholder="owner@merchant.test" style="display:block;width:100%;box-sizing:border-box;padding:8px;margin-top:4px;border:1px solid #ccc;border-radius:4px;"></label>
    <label style="display:block;margin:8px 0;font-size:14px;">Business website
      <input name="business_url" value="${escapeHtml(account.business_profile.url ?? 'https://merchant.example.test')}" style="display:block;width:100%;box-sizing:border-box;padding:8px;margin-top:4px;border:1px solid #ccc;border-radius:4px;"></label>
    <label style="display:block;margin:8px 0;font-size:14px;">MCC
      <input name="mcc" value="${escapeHtml(account.business_profile.mcc ?? '7372')}" style="display:block;width:100%;box-sizing:border-box;padding:8px;margin-top:4px;border:1px solid #ccc;border-radius:4px;"></label>
    <button type="submit" style="background:#635bff;color:#fff;border:0;padding:12px 24px;border-radius:6px;font-size:15px;cursor:pointer;margin-top:8px;">Complete verification</button>
  </form>
  <div style="display:flex;flex-wrap:wrap;gap:8px;margin-top:12px;">
    <form method="POST" action="/connect/setup/s/${escapeHtml(session.token)}/card-only">
      <button type="submit" style="background:#f3f4f6;color:#111;border:1px solid #ccc;padding:8px 14px;border-radius:6px;cursor:pointer;">Verify cards only</button>
    </form>
    <form method="POST" action="/connect/setup/s/${escapeHtml(session.token)}/pending">
      <button type="submit" style="background:#fef3c7;color:#92400e;border:1px solid #fcd34d;padding:8px 14px;border-radius:6px;cursor:pointer;">Submit for review (pending)</button>
    </form>
    <form method="POST" action="/connect/setup/s/${escapeHtml(session.token)}/reject">
      <button type="submit" style="background:#fee2e2;color:#991b1b;border:1px solid #fca5a5;padding:8px 14px;border-radius:6px;cursor:pointer;">Simulate rejection</button>
    </form>
    <form method="POST" action="/connect/setup/s/${escapeHtml(session.token)}/exit">
      <button type="submit" style="background:#fff;color:#444;border:1px solid #ccc;padding:8px 14px;border-radius:6px;cursor:pointer;">Save and return later</button>
    </form>
    <form method="POST" action="/connect/setup/s/${escapeHtml(session.token)}/refresh">
      <button type="submit" style="background:none;color:#666;border:0;text-decoration:underline;padding:8px 12px;cursor:pointer;">Refresh link</button>
    </form>
  </div>
</body>
</html>`;
}

function hostedExpressDashboardPage(account: StripeAccount): string {
  return `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><title>Simulated Stripe Express Dashboard</title></head>
<body style="font-family:system-ui,sans-serif;max-width:520px;margin:48px auto;padding:0 16px;">
  <h1>Simulated Stripe Express Dashboard</h1>
  <p>Connected account <code>${escapeHtml(account.id)}</code></p>
  <ul>
    <li>charges_enabled: <strong>${String(account.charges_enabled)}</strong></li>
    <li>payouts_enabled: <strong>${String(account.payouts_enabled)}</strong></li>
    <li>details_submitted: <strong>${String(account.details_submitted)}</strong></li>
  </ul>
</body>
</html>`;
}

/**
 * Stripe-shaped vendor surface: the /v1 API (customers, checkout sessions,
 * subscriptions, webhook endpoints)
 * and the browser-facing simulated Checkout page with Pay / Decline / Cancel
 * controls. Point STRIPE_API_BASE_URL at the /v1 origin.
 */
export function wire(router: Router, core: StripeEmulatorCore, env: HostEnv): void {
  router.use(express.json());
  router.use(express.urlencoded({ extended: true }));

  const v1 = express.Router();
  router.use('/v1', bearerAuth(core), v1);

  v1.get('/customers', route((req, res) => {
    checkFault(core, 'customers.list');
    const email = typeof req.query.email === 'string' ? req.query.email : undefined;
    res.json(core.listCustomers(email));
  }));

  v1.post('/customers', route((req, res) => {
    checkFault(core, 'customers.create');
    const body = (req.body ?? {}) as Record<string, unknown>;
    const email = typeof body.email === 'string' ? body.email : '';
    if (!email) {
      throw new StripeWireError(400, 'Missing required param: email.');
    }
    res.json(core.createCustomer({
      id: typeof body.id === 'string' ? body.id : undefined,
      email,
      name: typeof body.name === 'string' ? body.name : undefined,
      metadata: (body.metadata ?? {}) as Record<string, string>,
      address: addressParam(body.address),
      phone: typeof body.phone === 'string' ? body.phone : undefined,
    }));
  }));

  v1.get('/customers/:id', route((req, res) => {
    checkFault(core, 'customers.retrieve');
    res.json(core.getCustomer(String(req.params.id)));
  }));

  v1.post('/customers/:id', route((req, res) => {
    const body = (req.body ?? {}) as Record<string, any>;
    res.json(core.updateCustomer(String(req.params.id), {
      metadata: body.metadata && typeof body.metadata === 'object' ? body.metadata : undefined,
      invoice_settings: body.invoice_settings && typeof body.invoice_settings === 'object' ? body.invoice_settings : undefined,
    }));
  }));

  v1.get('/customers/:id/payment_methods', route((req, res) => {
    const result = core.listCustomerPaymentMethods(String(req.params.id));
    res.json(result);
  }));

  v1.get('/payment_methods/:id', route((req, res) => { res.json(core.getPaymentMethod(String(req.params.id))); }));
  v1.post('/payment_methods/:id', route((req, res) => {
    const body = (req.body ?? {}) as Record<string, any>;
    res.json(core.updatePaymentMethod(String(req.params.id), body.metadata ?? {}));
  }));

  v1.get('/setup_intents', route((req, res) => {
    const customer = typeof req.query.customer === 'string' ? req.query.customer : undefined;
    res.json(core.listSetupIntents(customer));
  }));

  v1.get('/payment_intents', route((req, res) => {
    const customer = typeof req.query.customer === 'string' ? req.query.customer : undefined;
    res.json(core.listPaymentIntents(customer));
  }));

  v1.post('/payment_intents', route((req, res) => {
    checkFault(core, 'payment_intents.create');
    const body = (req.body ?? {}) as Record<string, any>;
    const header = req.headers['idempotency-key'];
    res.json(core.createPaymentIntent({
      amount: Number(body.amount),
      currency: String(body.currency ?? ''),
      customer: String(body.customer ?? ''),
      payment_method: String(body.payment_method ?? ''),
      confirm: body.confirm === true || body.confirm === 'true',
      off_session: body.off_session === true || body.off_session === 'true',
      metadata: (body.metadata ?? {}) as Record<string, string>,
      description: typeof body.description === 'string' ? body.description : undefined,
      idempotencyKey: typeof header === 'string' && header ? header : undefined,
    }));
  }));

  v1.post('/checkout/sessions', route((req, res) => {
    checkFault(core, 'checkout.sessions.create');
    const body = (req.body ?? {}) as Record<string, any>;
    const lineItems = Array.isArray(body.line_items) ? body.line_items : [];
    const metadata = (body.metadata ?? {}) as Record<string, string>;

    const session = core.createCheckoutSession(
      {
        mode: body.mode === 'subscription' ? 'subscription' : 'payment',
        customer: typeof body.customer === 'string' ? body.customer : undefined,
        line_items: lineItems,
        success_url: typeof body.success_url === 'string' ? body.success_url : undefined,
        cancel_url: typeof body.cancel_url === 'string' ? body.cancel_url : undefined,
        return_url: typeof body.return_url === 'string' ? body.return_url : undefined,
        ui_mode: typeof body.ui_mode === 'string' ? body.ui_mode : undefined,
        metadata,
        subscription_data: body.subscription_data && typeof body.subscription_data === 'object'
          ? { metadata: (body.subscription_data.metadata ?? {}) as Record<string, string> } : undefined,
        expires_at: typeof body.expires_at === 'number' ? body.expires_at : undefined,
        currency: body.currency !== undefined ? String(body.currency) : undefined,
        amount: body.amount !== undefined ? Number(body.amount) : undefined,
        billing_address_collection: body.billing_address_collection === 'required' ? 'required'
          : body.billing_address_collection === 'auto' ? 'auto' : undefined,
      },
      hostedBaseFromRequest(req, core),
    );
    res.status(200).json(session);
  }));

  v1.get('/products/:id', route((req, res) => {
    res.json(core.getProduct(String(req.params.id)));
  }));

  v1.get('/prices/:id', route((req, res) => {
    res.json(core.getPrice(String(req.params.id)));
  }));

  v1.get('/subscriptions', route((req, res) => {
    const customer = typeof req.query.customer === 'string' ? req.query.customer : undefined;
    const status = typeof req.query.status === 'string' ? req.query.status : undefined;
    res.json(core.listSubscriptions(customer, status));
  }));

  v1.get('/subscriptions/:id', route((req, res) => {
    res.json(core.getSubscription(String(req.params.id)));
  }));

  v1.post('/subscriptions/:id', route((req, res) => {
    const body = (req.body ?? {}) as Record<string, any>;
    const item = Array.isArray(body.items) ? body.items[0] : undefined;
    res.json(core.updateSubscription(String(req.params.id), {
      itemId: item && typeof item.id === 'string' ? item.id : undefined,
      quantity: item && item.quantity !== undefined ? Number(item.quantity) : undefined,
      cancelAtPeriodEnd: body.cancel_at_period_end !== undefined ? Boolean(body.cancel_at_period_end) : undefined,
      metadata: body.metadata && typeof body.metadata === 'object' ? body.metadata : undefined,
    }));
  }));

  v1.delete('/subscriptions/:id', route((req, res) => {
    res.json(core.cancelSubscription(String(req.params.id)));
  }));

  v1.post('/invoices/create_preview', route((req, res) => {
    const body = (req.body ?? {}) as Record<string, any>;
    const details = body.subscription_details && typeof body.subscription_details === 'object' ? body.subscription_details : {};
    const item = Array.isArray(details.items) ? details.items[0] : undefined;
    res.json(core.createInvoicePreview({
      customer: typeof body.customer === 'string' ? body.customer : '',
      subscription: typeof body.subscription === 'string' ? body.subscription : undefined,
      quantity: item && item.quantity !== undefined ? Number(item.quantity) : undefined,
      cancelAt: typeof details.cancel_at === 'number' ? details.cancel_at : undefined,
    }));
  }));

  v1.get('/checkout/sessions/:id', route((req, res) => {
    checkFault(core, 'checkout.sessions.retrieve');
    const session = core.getCheckoutSession(String(req.params.id));
    res.json(sessionResponse(core, session, req.query.expand ?? (req.query as Record<string, unknown>)['expand[]']));
  }));

  v1.get('/checkout/sessions', route((req, res) => {
    const customer = typeof req.query.customer === 'string' ? req.query.customer : undefined;
    res.json(core.listCheckoutSessions(customer));
  }));

  v1.post('/checkout/sessions/:id/expire', route(async (req, res) => {
    checkFault(core, 'checkout.sessions.expire');
    const sessionId = String(req.params.id);
    const event = core.expireSession(sessionId);
    // Real Stripe delivers a signed checkout.session.expired webhook when a
    // session is expired through the API; the emulator must too, or lifecycle
    // reconciliation on the application side never learns of the expiry.
    await deliverEvent(core, event, env);
    res.json(core.getCheckoutSession(sessionId));
  }));

  // ── Connected accounts & Account Links ───────────────────────────────────

  v1.get('/account', route((req, res) => {
    checkFault(core, 'accounts.retrieve');
    const stripeAccount = typeof req.headers['stripe-account'] === 'string'
      ? req.headers['stripe-account']
      : undefined;
    res.json(core.getPlatformOrConnectedAccount(stripeAccount));
  }));

  v1.post('/accounts', route((req, res) => {
    checkFault(core, 'accounts.create');
    const body = (req.body ?? {}) as Record<string, any>;
    res.json(core.createAccount({
      id: typeof body.id === 'string' ? body.id : undefined,
      type: typeof body.type === 'string' ? body.type : undefined,
      controller: body.controller && typeof body.controller === 'object' ? body.controller : undefined,
      country: typeof body.country === 'string' ? body.country : undefined,
      default_currency: typeof body.default_currency === 'string' ? body.default_currency : undefined,
      email: typeof body.email === 'string' ? body.email : undefined,
      business_type: typeof body.business_type === 'string' ? body.business_type : undefined,
      business_profile: body.business_profile && typeof body.business_profile === 'object'
        ? {
            name: typeof body.business_profile.name === 'string' ? body.business_profile.name : undefined,
            url: typeof body.business_profile.url === 'string' ? body.business_profile.url : undefined,
            mcc: typeof body.business_profile.mcc === 'string' ? body.business_profile.mcc : undefined,
            product_description: typeof body.business_profile.product_description === 'string'
              ? body.business_profile.product_description
              : undefined,
            support_email: typeof body.business_profile.support_email === 'string'
              ? body.business_profile.support_email
              : undefined,
            support_phone: typeof body.business_profile.support_phone === 'string'
              ? body.business_profile.support_phone
              : undefined,
            support_url: typeof body.business_profile.support_url === 'string'
              ? body.business_profile.support_url
              : undefined,
            support_address: addressParam(body.business_profile.support_address),
          }
        : undefined,
      capabilities: body.capabilities && typeof body.capabilities === 'object' ? body.capabilities : undefined,
      metadata: body.metadata && typeof body.metadata === 'object' ? body.metadata : undefined,
      settings: body.settings && typeof body.settings === 'object' ? body.settings : undefined,
      tos_acceptance: body.tos_acceptance && typeof body.tos_acceptance === 'object'
        ? body.tos_acceptance
        : undefined,
    }));
  }));

  v1.get('/accounts', route((req, res) => {
    checkFault(core, 'accounts.list');
    const limit = req.query.limit !== undefined ? Number(req.query.limit) : undefined;
    res.json(core.listAccounts(limit));
  }));

  v1.get('/accounts/:id', route((req, res) => {
    checkFault(core, 'accounts.retrieve');
    res.json(core.getAccount(String(req.params.id)));
  }));

  v1.post('/accounts/:id', route(async (req, res) => {
    checkFault(core, 'accounts.update');
    const body = (req.body ?? {}) as Record<string, any>;
    const { account, events } = core.updateAccount(String(req.params.id), {
      email: body.email !== undefined ? (body.email === '' ? null : String(body.email)) : undefined,
      default_currency: typeof body.default_currency === 'string' ? body.default_currency : undefined,
      business_type: body.business_type !== undefined ? String(body.business_type) : undefined,
      business_profile: body.business_profile && typeof body.business_profile === 'object'
        ? {
            name: body.business_profile.name,
            url: body.business_profile.url,
            mcc: body.business_profile.mcc,
            product_description: body.business_profile.product_description,
            support_email: body.business_profile.support_email,
            support_phone: body.business_profile.support_phone,
            support_url: body.business_profile.support_url,
            support_address: body.business_profile.support_address !== undefined
              ? addressParam(body.business_profile.support_address)
              : undefined,
          }
        : undefined,
      capabilities: body.capabilities && typeof body.capabilities === 'object' ? body.capabilities : undefined,
      metadata: body.metadata !== undefined ? body.metadata : undefined,
      settings: body.settings && typeof body.settings === 'object' ? body.settings : undefined,
      tos_acceptance: body.tos_acceptance && typeof body.tos_acceptance === 'object'
        ? body.tos_acceptance
        : undefined,
      external_account: body.external_account,
      company: body.company,
      individual: body.individual,
    });
    for (const event of events) {
      await deliverEvent(core, event, env);
    }
    res.json(account);
  }));

  v1.delete('/accounts/:id', route((req, res) => {
    checkFault(core, 'accounts.delete');
    res.json(core.deleteAccount(String(req.params.id)));
  }));

  v1.post('/accounts/:id/reject', route(async (req, res) => {
    checkFault(core, 'accounts.reject');
    const body = (req.body ?? {}) as Record<string, unknown>;
    const { account, events } = core.rejectAccount(String(req.params.id), body.reason);
    for (const event of events) {
      await deliverEvent(core, event, env);
    }
    res.json(account);
  }));

  v1.get('/accounts/:id/capabilities', route((req, res) => {
    checkFault(core, 'accounts.capabilities.list');
    res.json(core.listAccountCapabilities(String(req.params.id)));
  }));

  v1.get('/accounts/:id/capabilities/:cap', route((req, res) => {
    checkFault(core, 'accounts.capabilities.retrieve');
    res.json(core.getAccountCapability(String(req.params.id), String(req.params.cap)));
  }));

  v1.post('/accounts/:id/capabilities/:cap', route(async (req, res) => {
    checkFault(core, 'accounts.capabilities.update');
    const body = (req.body ?? {}) as Record<string, unknown>;
    const { capability, events } = core.updateAccountCapability(
      String(req.params.id),
      String(req.params.cap),
      body.requested,
    );
    for (const event of events) {
      await deliverEvent(core, event, env);
    }
    res.json(capability);
  }));

  v1.post('/accounts/:id/login_links', route((req, res) => {
    checkFault(core, 'accounts.login_links.create');
    res.json(core.createLoginLink(String(req.params.id), hostedBaseFromRequest(req, core)));
  }));

  v1.post('/account_links', route((req, res) => {
    checkFault(core, 'account_links.create');
    const body = (req.body ?? {}) as Record<string, any>;
    res.json(
      core.createAccountLink(
        {
          account: typeof body.account === 'string' ? body.account : undefined,
          type: typeof body.type === 'string' ? body.type : undefined,
          return_url: typeof body.return_url === 'string' ? body.return_url : undefined,
          refresh_url: typeof body.refresh_url === 'string' ? body.refresh_url : undefined,
          collection_options: body.collection_options && typeof body.collection_options === 'object'
            ? {
                fields: typeof body.collection_options.fields === 'string'
                  ? body.collection_options.fields
                  : undefined,
                future_requirements: typeof body.collection_options.future_requirements === 'string'
                  ? body.collection_options.future_requirements
                  : undefined,
              }
            : undefined,
        },
        hostedBaseFromRequest(req, core),
      ),
    );
  }));

  // ── Webhook endpoints ─────────────────────────────────────────────────────

  v1.post('/webhook_endpoints', route((req, res) => {
    checkFault(core, 'webhook_endpoints.create');
    const body = (req.body ?? {}) as Record<string, any>;
    res.json(core.createWebhookEndpoint({
      url: typeof body.url === 'string' ? body.url : '',
      enabled_events: stringList(body.enabled_events) ?? [],
      connect: optionalBoolean(body.connect),
      description: typeof body.description === 'string' ? body.description : undefined,
      metadata: body.metadata && typeof body.metadata === 'object' ? body.metadata : undefined,
      api_version: typeof body.api_version === 'string' ? body.api_version : undefined,
    }));
  }));

  v1.get('/webhook_endpoints', route((_req, res) => {
    checkFault(core, 'webhook_endpoints.list');
    res.json(core.listWebhookEndpoints());
  }));

  v1.get('/webhook_endpoints/:id', route((req, res) => {
    checkFault(core, 'webhook_endpoints.retrieve');
    res.json(core.getWebhookEndpoint(String(req.params.id)));
  }));

  v1.post('/webhook_endpoints/:id', route((req, res) => {
    checkFault(core, 'webhook_endpoints.update');
    const body = (req.body ?? {}) as Record<string, any>;
    res.json(core.updateWebhookEndpoint(String(req.params.id), {
      url: typeof body.url === 'string' ? body.url : undefined,
      enabled_events: stringList(body.enabled_events),
      disabled: optionalBoolean(body.disabled),
      description: typeof body.description === 'string' ? body.description : undefined,
      metadata: body.metadata && typeof body.metadata === 'object' ? body.metadata : undefined,
    }));
  }));

  v1.delete('/webhook_endpoints/:id', route((req, res) => {
    checkFault(core, 'webhook_endpoints.delete');
    res.json(core.deleteWebhookEndpoint(String(req.params.id)));
  }));

  // ── Browser-facing simulated Checkout ────────────────────────────────────

  router.get('/checkout/sessions/:id', route((req, res) => {
    const session = core.getCheckoutSession(String(req.params.id));
    res.type('html').send(hostedCheckoutPage(session));
  }));

  router.post('/checkout/sessions/:id/pay', route(async (req, res) => {
    const sessionId = String(req.params.id);
    const session = core.getCheckoutSession(sessionId);
    if (session.status === 'complete') {
      res.redirect(303, session.success_url.replace('{CHECKOUT_SESSION_ID}', session.id));
      return;
    }
    const body = (req.body ?? {}) as Record<string, unknown>;
    const event: StripeEvent = core.completeSession(sessionId, {
      name: typeof body.name === 'string' ? body.name : undefined,
      address: addressParam(body.address),
    });
    await deliverEvent(core, event, env);
    res.redirect(303, session.success_url.replace('{CHECKOUT_SESSION_ID}', session.id));
  }));

  router.post('/checkout/sessions/:id/decline', route(async (req, res) => {
    const sessionId = String(req.params.id);
    const session = core.getCheckoutSession(sessionId);
    if (session.status !== 'complete') {
      const event = core.failSession(sessionId);
      await deliverEvent(core, event, env);
    }
    res.status(200).type('html').send(hostedDeclinePage(session, 'Your card was declined.'));
  }));

  router.post('/checkout/sessions/:id/cancel', route((req, res) => {
    const sessionId = String(req.params.id);
    const session = core.getCheckoutSession(sessionId);
    res.redirect(303, session.cancel_url || session.success_url);
  }));

  // ── Browser-facing simulated Stripe Connect Onboarding & Express Dashboard ──

  router.get('/connect/setup/c/:accountId/:token', route((req, res) => {
    const opened = core.openAccountLink(String(req.params.accountId), String(req.params.token));
    if (opened.status === 'redirect_refresh') {
      res.redirect(303, opened.redirectUrl);
      return;
    }
    res.type('html').send(hostedConnectOnboardingPage(opened.session, opened.account));
  }));

  router.post('/connect/setup/s/:sessionToken/:outcome', route(async (req, res) => {
    const outcomeRaw = String(req.params.outcome);
    if (
      outcomeRaw !== 'complete' &&
      outcomeRaw !== 'card-only' &&
      outcomeRaw !== 'pending' &&
      outcomeRaw !== 'exit' &&
      outcomeRaw !== 'reject' &&
      outcomeRaw !== 'refresh'
    ) {
      throw new StripeWireError(404, `Unknown onboarding action: ${outcomeRaw}`);
    }
    const body = (req.body ?? {}) as Record<string, unknown>;
    const result = core.submitOnboardingSession(String(req.params.sessionToken), outcomeRaw, {
      email: typeof body.email === 'string' ? body.email : undefined,
      business_name: typeof body.business_name === 'string' ? body.business_name : undefined,
      business_url: typeof body.business_url === 'string' ? body.business_url : undefined,
      mcc: typeof body.mcc === 'string' ? body.mcc : undefined,
      reject_reason: typeof body.reject_reason === 'string' ? body.reject_reason : undefined,
    });
    for (const event of result.events) {
      await deliverEvent(core, event, env);
    }
    res.redirect(303, result.redirectUrl);
  }));

  router.get('/connect/express/:accountId/:token', route((req, res) => {
    const account = core.getAccount(String(req.params.accountId));
    res.type('html').send(hostedExpressDashboardPage(account));
  }));

  router.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    if (err instanceof StripeWireError) {
      res.status(err.status).json(err.toEnvelope());
      return;
    }
    res.status(500).json({ error: { type: 'api_error', message: err instanceof Error ? err.message : String(err) } });
  });
}
