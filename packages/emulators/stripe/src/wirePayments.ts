import type { Request, Response, Router } from 'express';
import { route } from '@alga-psa/emulator-host';
import { StripeWireError, type StripeEmulatorCore } from './core';
import type { StripeApplicationFee, StripeCharge, StripeFeeRefund } from './corrections';
import { expandPaths } from './expand';
import type { MandateAcceptance, SetupIntentInput, StripeSetupIntent } from './savedMethods';
import { invalidRequest } from './store';
import { checkFault, escapeHtml, hostedBaseFromRequest } from './wire';

const SETUP_INTENT_EXPANSIONS = ['payment_method', 'customer', 'mandate'];
const REFUND_EXPANSIONS = ['balance_transaction', 'failure_balance_transaction', 'charge'];
const CHARGE_EXPANSIONS = [
  'balance_transaction',
  'failure_balance_transaction',
  'refunds',
  'refunds.data.balance_transaction',
];
const DISPUTE_EXPANSIONS = ['charge'];
const APPLICATION_FEE_EXPANSIONS = ['balance_transaction', 'refunds.data.balance_transaction'];
const FEE_REFUND_EXPANSIONS = ['balance_transaction'];

/** Key order does not change what a request asks for. */
function stableStringify(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  if (value && typeof value === 'object') {
    const entries = Object.entries(value).sort(([a], [b]) => (a < b ? -1 : 1));
    return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${stableStringify(item)}`).join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

/**
 * Stripe's `Idempotency-Key` contract: a repeated request replays the saved
 * result, including a decline. Parameter validation failures are not saved.
 */
export function idempotent(
  core: StripeEmulatorCore,
  req: Request,
  res: Response,
  account: string | null,
  execute: () => unknown,
): void {
  const key = req.get('idempotency-key');
  if (!key) {
    res.json(execute());
    return;
  }
  const scope = JSON.stringify([account, req.baseUrl + req.path, key]);
  const fingerprint = stableStringify(req.body ?? {});
  const saved = core.idempotency.get(scope);
  if (saved) {
    if (saved.fingerprint !== fingerprint) {
      throw new StripeWireError(
        400,
        `Keys for idempotent requests can only be used with the same parameters they were first used with. Try using a key other than '${key}'.`,
        'idempotency_error',
      );
    }
    res.set('Idempotent-Replayed', 'true').status(saved.status).json(saved.body);
    return;
  }
  const save = (status: number, body: unknown) =>
    core.idempotency.set(scope, { fingerprint, status, body: structuredClone(body) });
  try {
    const body = execute();
    save(200, body);
    res.json(body);
  } catch (error) {
    if (error instanceof StripeWireError && error.status === 402) save(402, error.toEnvelope());
    throw error;
  }
}

function text(value: unknown): string | undefined {
  return typeof value === 'string' && value !== '' ? value : undefined;
}

function mandateParam(value: unknown): MandateAcceptance | undefined {
  if (value === undefined) return undefined;
  const acceptance = (value as { customer_acceptance?: Record<string, any> } | null)?.customer_acceptance;
  const type = acceptance?.type;
  if (type !== 'online' && type !== 'offline') {
    throw invalidRequest('mandate_data[customer_acceptance][type] must be online or offline.', 'mandate_data[customer_acceptance][type]');
  }
  if (type === 'offline') return { type };
  const ipAddress = text(acceptance?.online?.ip_address);
  const userAgent = text(acceptance?.online?.user_agent);
  for (const [name, field] of [['ip_address', ipAddress], ['user_agent', userAgent]] as const) {
    if (!field) {
      const param = `mandate_data[customer_acceptance][online][${name}]`;
      throw invalidRequest(`Missing required param: ${param}.`, param, 'parameter_missing');
    }
  }
  return { type, ipAddress, userAgent };
}

function setupIntentInput(body: Record<string, unknown>): SetupIntentInput {
  if (body.confirm !== true && body.confirm !== 'true') {
    throw invalidRequest('The emulator only supports immediate confirmation: send confirm=true.', 'confirm');
  }
  const customer = text(body.customer);
  if (!customer) throw invalidRequest('Missing required param: customer.', 'customer', 'parameter_missing');
  const usage = body.usage ?? 'off_session';
  if (usage !== 'off_session' && usage !== 'on_session') {
    throw invalidRequest('usage must be off_session or on_session.', 'usage');
  }
  const types = body.payment_method_types && typeof body.payment_method_types === 'object'
    ? Object.values(body.payment_method_types)
    : [];
  const [type] = types;
  if (types.length !== 1 || (type !== 'card' && type !== 'us_bank_account')) {
    throw invalidRequest('payment_method_types must be exactly one of card or us_bank_account.', 'payment_method_types');
  }
  const confirmationToken = text(body.confirmation_token);
  const paymentMethod = text(body.payment_method);
  if (Boolean(confirmationToken) === Boolean(paymentMethod)) {
    throw invalidRequest('Provide exactly one of confirmation_token or payment_method.', 'payment_method');
  }
  const returnUrl = text(body.return_url);
  if (returnUrl && !URL.canParse(returnUrl)) {
    throw invalidRequest(`Invalid URL: ${returnUrl}`, 'return_url', 'url_invalid');
  }
  return {
    customer,
    type,
    usage,
    confirmationToken,
    paymentMethod,
    mandateAcceptance: mandateParam(body.mandate_data),
    returnUrl,
    metadata: (body.metadata ?? {}) as Record<string, string>,
  };
}

function setupIntentResponse(core: StripeEmulatorCore, intent: StripeSetupIntent, expand: Set<string>) {
  const store = core.savedMethods;
  return {
    ...intent,
    ...(expand.has('payment_method') && intent.payment_method
      ? { payment_method: store.paymentMethods.get(intent.payment_method)!.object }
      : {}),
    ...(expand.has('customer') ? { customer: core.customers.get(intent.customer) ?? intent.customer } : {}),
    ...(expand.has('mandate') && intent.mandate ? { mandate: store.mandates.get(intent.mandate)!.object } : {}),
  };
}

/** Replaces a balance transaction ID with its object when the path was asked for. */
function withTransactions<T extends object>(
  core: StripeEmulatorCore,
  object: T,
  expand: Set<string>,
  fields: readonly string[],
  prefix = '',
): T {
  const result = { ...object } as Record<string, unknown>;
  for (const field of fields) {
    const id = result[field];
    if (typeof id === 'string' && expand.has(prefix + field)) {
      result[field] = core.corrections.balanceTransactions.get(id)!.object;
    }
  }
  return result as T;
}

function chargeResponse(core: StripeEmulatorCore, charge: StripeCharge, expand: Set<string>) {
  const response = withTransactions(core, charge, expand, ['balance_transaction', 'failure_balance_transaction']);
  if (!expand.has('refunds') && !expand.has('refunds.data.balance_transaction')) return response;
  const data = core.corrections.refundsForCharge(charge.id).map((refund) =>
    withTransactions(core, refund, expand, ['balance_transaction'], 'refunds.data.'),
  );
  return { ...response, refunds: { object: 'list', url: `/v1/charges/${charge.id}/refunds`, has_more: false, data } };
}

function applicationFeeResponse(core: StripeEmulatorCore, fee: StripeApplicationFee, expand: Set<string>) {
  const data: StripeFeeRefund[] = fee.refunds.data.map((refund) =>
    withTransactions(core, refund, expand, ['balance_transaction'], 'refunds.data.'),
  );
  return { ...withTransactions(core, fee, expand, ['balance_transaction']), refunds: { ...fee.refunds, data } };
}

function hostedPage(title: string, body: string): string {
  return `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><title>${title}</title></head>
<body style="font-family:system-ui,sans-serif;max-width:480px;margin:48px auto;padding:0 16px;text-align:center;">
  <h1>${title}</h1>
  ${body}
</body>
</html>`;
}

function setupIntentPage(intent: StripeSetupIntent): string {
  const microdeposits = intent.next_action?.type === 'verify_with_microdeposits';
  const title = microdeposits ? 'Simulated microdeposit verification' : 'Simulated card authentication';
  const summary = `<p style="font-size:12px;color:#777;">SetupIntent <code>${escapeHtml(intent.id)}</code></p>`;
  if (intent.status !== 'requires_action') {
    return hostedPage(title, `${summary}<p>This SetupIntent is <strong>${escapeHtml(intent.status)}</strong>.</p>`);
  }
  const button = (outcome: string, label: string) =>
    `<form method="POST" action="/setup_intents/${escapeHtml(intent.id)}/${outcome}" style="margin:12px 0;">
    <button type="submit" style="padding:10px 24px;border-radius:6px;cursor:pointer;">${label}</button>
  </form>`;
  return hostedPage(title, `${summary}${button('succeed', 'Succeed')}${button('fail', 'Fail')}`);
}

/** Routes for saved payment methods and corrections, plus the hosted setup step. */
export function wirePayments(router: Router, v1: Router, core: StripeEmulatorCore): void {
  const scope = (req: Request) => core.resolveAccountScope(req.get('stripe-account'));
  const id = (req: Request) => String(req.params.id);

  v1.post('/setup_intents', route((req, res) => {
    checkFault(core, 'setup_intents.create');
    const account = scope(req);
    const body = (req.body ?? {}) as Record<string, unknown>;
    idempotent(core, req, res, account, () => {
      const expand = expandPaths(body, SETUP_INTENT_EXPANSIONS);
      const intent = core.savedMethods.createSetupIntent(
        setupIntentInput(body),
        account,
        hostedBaseFromRequest(req, core),
      );
      return setupIntentResponse(core, intent, expand);
    });
  }));

  v1.get('/setup_intents/:id', route((req, res) => {
    checkFault(core, 'setup_intents.retrieve');
    const intent = core.savedMethods.getSetupIntent(id(req), scope(req));
    res.json(setupIntentResponse(core, intent, expandPaths(req.query, SETUP_INTENT_EXPANSIONS)));
  }));

  v1.get('/mandates/:id', route((req, res) => {
    res.json(core.savedMethods.getMandate(id(req), scope(req)));
  }));

  v1.get('/customers/:id/payment_methods', route((req, res) => {
    res.json({ object: 'list', url: `/v1/customers/${id(req)}/payment_methods`, has_more: false,
      data: core.savedMethods.listCustomerPaymentMethods(id(req), scope(req)) });
  }));

  v1.get('/setup_intents', route((req, res) => {
    res.json({ object: 'list', url: '/v1/setup_intents', has_more: false,
      data: core.savedMethods.listSetupIntents(scope(req), text(req.query.customer)) });
  }));

  v1.post('/payment_methods/:id', route((req, res) => {
    const body = (req.body ?? {}) as { metadata?: Record<string, string> };
    res.json(core.savedMethods.updatePaymentMethod(id(req), body.metadata ?? {}, scope(req)));
  }));

  v1.get('/payment_intents', route((req, res) => {
    const customer = text(req.query.customer);
    res.json({ object: 'list', url: '/v1/payment_intents', has_more: false,
      data: [...core.paymentIntents.values()].filter((intent) => !customer || intent.customer === customer) });
  }));

  // Metadata equality is the only search clause emulated. Registered before /:id, which would match "search".
  v1.get('/payment_intents/search', route((req, res) => {
    const clause = /^metadata\['([^']+)'\]:'([^']*)'$/.exec(text(req.query.query) ?? '');
    if (!clause) throw invalidRequest("Only metadata['key']:'value' searches are emulated");
    const [, key, value] = clause;
    res.json({ object: 'search_result', url: '/v1/payment_intents/search', has_more: false,
      data: [...core.paymentIntents.values()].filter((intent) => intent.metadata[key!] === value) });
  }));

  v1.get('/payment_intents/:id', route((req, res) => {
    const intent = core.paymentIntents.get(id(req));
    if (!intent) throw new StripeWireError(404, `No such payment_intent: ${id(req)}`, 'invalid_request_error', 'resource_missing');
    res.json(intent);
  }));

  v1.post('/payment_intents', route((req, res) => {
    checkFault(core, 'payment_intents.create');
    const account = scope(req);
    const body = (req.body ?? {}) as Record<string, any>;
    idempotent(core, req, res, account, () => core.createPaymentIntent({
      amount: Number(body.amount),
      currency: String(body.currency ?? ''),
      customer: String(body.customer ?? ''),
      payment_method: String(body.payment_method ?? ''),
      confirm: body.confirm === true || body.confirm === 'true',
      off_session: body.off_session === true || body.off_session === 'true',
      metadata: (body.metadata ?? {}) as Record<string, string>,
      description: text(body.description),
    }, account));
  }));

  v1.get('/payment_methods/:id', route((req, res) => {
    checkFault(core, 'payment_methods.retrieve');
    const method = core.savedMethods.getPaymentMethod(id(req), scope(req));
    expandPaths(req.query, []);
    res.json(method);
  }));

  v1.get('/refunds/:id', route((req, res) => {
    checkFault(core, 'refunds.retrieve');
    const account = scope(req);
    const refund = core.corrections.getRefund(id(req), account);
    const expand = expandPaths(req.query, REFUND_EXPANSIONS);
    const response = withTransactions(core, refund, expand, ['balance_transaction', 'failure_balance_transaction']);
    res.json(expand.has('charge')
      ? { ...response, charge: core.corrections.getCharge(refund.charge, account) }
      : response);
  }));

  // Listing is how a restricted key's charge_read permission is checked; no fault hook, as for the other reads.
  v1.get('/charges', route((req, res) => {
    const account = scope(req);
    res.json({ object: 'list', url: '/v1/charges', has_more: false, data: core.corrections.listCharges(account) });
  }));

  v1.get('/charges/:id', route((req, res) => {
    checkFault(core, 'charges.retrieve');
    const charge = core.corrections.getCharge(id(req), scope(req));
    res.json(chargeResponse(core, charge, expandPaths(req.query, CHARGE_EXPANSIONS)));
  }));

  v1.get('/disputes/:id', route((req, res) => {
    checkFault(core, 'disputes.retrieve');
    const account = scope(req);
    const dispute = core.corrections.getDispute(id(req), account);
    const expand = expandPaths(req.query, DISPUTE_EXPANSIONS);
    res.json(expand.has('charge')
      ? { ...dispute, charge: core.corrections.getCharge(dispute.charge, account) }
      : dispute);
  }));

  v1.get('/application_fees/:id', route((req, res) => {
    checkFault(core, 'application_fees.retrieve');
    const fee = core.corrections.getApplicationFee(id(req), scope(req));
    res.json(applicationFeeResponse(core, fee, expandPaths(req.query, APPLICATION_FEE_EXPANSIONS)));
  }));

  v1.get('/application_fees/:id/refunds/:refundId', route((req, res) => {
    checkFault(core, 'application_fees.refunds.retrieve');
    const refund = core.corrections.getFeeRefund(id(req), String(req.params.refundId), scope(req));
    const expand = expandPaths(req.query, FEE_REFUND_EXPANSIONS);
    res.json(withTransactions(core, refund, expand, ['balance_transaction']));
  }));

  v1.get('/balance_transactions/:id', route((req, res) => {
    checkFault(core, 'balance_transactions.retrieve');
    const transaction = core.corrections.getBalanceTransaction(id(req), scope(req));
    expandPaths(req.query, []);
    res.json(transaction);
  }));

  // ── Browser-facing authentication and microdeposit step ───────────────────

  router.get('/setup_intents/:id', route((req, res) => {
    res.type('html').send(setupIntentPage(core.savedMethods.findSetupIntent(id(req)).intent));
  }));

  router.post('/setup_intents/:id/:outcome', route((req, res) => {
    const outcome = String(req.params.outcome);
    if (outcome !== 'succeed' && outcome !== 'fail') {
      throw new StripeWireError(404, `Unknown setup action: ${outcome}`);
    }
    const found = core.savedMethods.findSetupIntent(id(req));
    const authentication = found.intent.next_action?.type !== 'verify_with_microdeposits';
    const intent = core.savedMethods.completeSetupIntent(id(req), outcome === 'succeed' ? 'success' : 'failure');
    if (authentication && found.returnUrl) {
      const url = new URL(found.returnUrl);
      url.searchParams.set('setup_intent', intent.id);
      url.searchParams.set('setup_intent_client_secret', intent.client_secret);
      url.searchParams.set('redirect_status', outcome === 'succeed' ? 'succeeded' : 'failed');
      res.redirect(303, url.toString());
      return;
    }
    res.type('html').send(setupIntentPage(intent));
  }));
}
