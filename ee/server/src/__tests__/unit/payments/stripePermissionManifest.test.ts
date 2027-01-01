import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  STRIPE_PERMISSION_MANIFEST,
  decideStripeActivation,
  stripePermissionOutcome,
  findUncoveredStripeOperations,
  getStripePermissionId,
  isValidStripeSecretKey,
  withStripePermissionErrors,
} from '../../../lib/payments/stripePermissionManifest';

function assertManifestTableParity(document: string) {
  const rows = [...document.matchAll(/^\|\s*(Webhooks|Core payments|Saved cards and auto-pay|Customer import)\s*\|\s*`([^`]+)`\s*\|\s*(Read|Write)\s*\|\s*([^|]+)\|\s*(Probed|Checked on first use)\s*\|$/gm)];
  const capabilityName: Record<string, string> = {
    webhooks: 'Webhooks', 'core-payments': 'Core payments', 'saved-cards-auto-pay': 'Saved cards and auto-pay', 'customer-import': 'Customer import',
  };
  const documentedGroups = new Set(rows.map(([, capability, permissionId]) => `${capability}|${permissionId}`));
  const expectedGroups = new Set(STRIPE_PERMISSION_MANIFEST.flatMap((permission) => permission.capabilities.map((capability) => `${capabilityName[capability]}|${permission.id}`)));
  expect([...documentedGroups].sort()).toEqual([...expectedGroups].sort());
  for (const permission of STRIPE_PERMISSION_MANIFEST) {
    const documentedOperations = new Set(rows.filter(([, , permissionId]) => permissionId === permission.id)
      .flatMap((row) => [...row[4].matchAll(/`([^`]+)`/g)].map((match) => match[1])));
    expect([...documentedOperations].sort()).toEqual([...permission.operations].sort());
    expect(rows.filter(([, , permissionId]) => permissionId === permission.id).every((row) => row[3].toLowerCase() === (permission.access === 'read' ? 'read' : 'write'))).toBe(true);
      const expectedProbeStatus = permission.probe.kind === 'first-use' ? 'Checked on first use' : 'Probed';
    expect(rows.filter(([, , permissionId]) => permissionId === permission.id).every((row) => row[5] === expectedProbeStatus)).toBe(true);
  }
}

const allStatuses = (overrides: Record<string, 'granted' | 'denied' | 'unchecked'> = {}) => ({
  ...Object.fromEntries(STRIPE_PERMISSION_MANIFEST.map(({ id }) => [id, 'granted' as const])), ...overrides,
});

function assertFourStateDocumentation(document: string) {
  for (const state of ['Verified', 'Not verified', 'Refused', 'Required read missing']) expect(document).toContain(`**${state}`);
  expect(document).toMatch(/confirm/i);
  expect(document).not.toMatch(/not activated while either remains unverified/);
}

describe('Stripe activation decision', () => {
  it('derives each permission outcome from the probe status and access level', () => {
    const byId = (id: string) => STRIPE_PERMISSION_MANIFEST.find((permission) => permission.id === id)!;
    expect(stripePermissionOutcome(byId('customer_read'), 'granted')).toBe('verified');
    expect(stripePermissionOutcome(byId('customer_read'), 'denied')).toBe('refused');
    expect(stripePermissionOutcome(byId('customer_read'), 'unchecked')).toBe('inconclusive');
    expect(stripePermissionOutcome(byId('customer_write'), 'unchecked')).toBe('not_verified');
    expect(stripePermissionOutcome(byId('mandate_read'), 'unchecked')).toBe('inconclusive');
  });

  it('activates when everything is verified', () => {
    expect(decideStripeActivation(allStatuses())).toMatchObject({ status: 'activate', blocking: [], requiresConfirmation: [], advisory: [] });
  });

  it('asks for confirmation for required writes that are not verified, taking the list from the manifest', () => {
    const decision = decideStripeActivation(allStatuses({ checkout_session_write: 'unchecked', customer_write: 'unchecked' }));
    expect(decision.status).toBe('confirm');
    expect(decision.requiresConfirmation.map(({ permissionId }) => permissionId)).toEqual(['checkout_session_write', 'customer_write']);
  });

  it('treats a write the caller is about to exercise as verified', () => {
    const statuses = allStatuses({ webhook_write: 'unchecked' });
    expect(decideStripeActivation(statuses).requiresConfirmation.map(({ permissionId }) => permissionId)).toEqual(['webhook_write']);
    expect(decideStripeActivation(statuses, { exercised: ['webhook_write'] }).status).toBe('activate');
  });

  it('blocks on a refused permission or a required read that is inconclusive, even alongside unverified writes', () => {
    const refused = decideStripeActivation(allStatuses({ customer_write: 'unchecked', customer_read: 'denied' }));
    expect(refused.status).toBe('blocked');
    expect(refused.blocking).toEqual([expect.objectContaining({ permissionId: 'customer_read', outcome: 'refused' })]);
    const inconclusive = decideStripeActivation(allStatuses({ charge_read: 'unchecked' }));
    expect(inconclusive.status).toBe('blocked');
    expect(inconclusive.blocking).toEqual([expect.objectContaining({ permissionId: 'charge_read', outcome: 'inconclusive' })]);
  });

  it('keeps only not-verified or inconclusive optional-capability findings advisory', () => {
    const decision = decideStripeActivation(allStatuses({ payment_intent_write: 'unchecked', mandate_read: 'unchecked' }));
    expect(decision.status).toBe('activate');
    expect(decision.advisory.map(({ permissionId }) => permissionId).sort()).toEqual(['mandate_read', 'payment_intent_write']);
  });

  it('blocks a permission Stripe refused whatever its capability, and names it', () => {
    const decision = decideStripeActivation(allStatuses({ payment_intent_write: 'unchecked', setup_intent_read: 'denied' }));
    expect(decision.status).toBe('blocked');
    expect(decision.blocking).toEqual([expect.objectContaining({ permissionId: 'setup_intent_read', outcome: 'refused' })]);
    expect(decision.advisory.map(({ permissionId }) => permissionId)).toEqual(['payment_intent_write']);
  });
});

describe('Stripe restricted key manifest', () => {
  it.each(['sk_live_test123', 'sk_test_test123', 'rk_live_test123', 'rk_test_test123'])(
    'accepts %s', (key) => expect(isValidStripeSecretKey(key)).toBe(true),
  );
  it.each(['pk_test_123', '', '   ', 'sk_live_', 'rk_live_bad-key', 'random'])('rejects %j', (key) => {
    expect(isValidStripeSecretKey(key)).toBe(false);
  });

  it('translates the Stripe invalid request error shape while preserving other error types', () => {
    expect(getStripePermissionId({
      type: 'StripeInvalidRequestError', code: 'parameter_invalid_empty',
      message: 'This API key does not have permission webhook_write.',
    })).toBe('webhook_write');
    expect(getStripePermissionId({
      type: 'StripeInvalidRequestError', code: 'parameter_invalid_empty',
      message: 'This restricted API key is missing permission for the requested operation.',
    }, 'checkout.sessions.create')).toBe('checkout_session_write');
    expect(getStripePermissionId({ type: 'StripeAuthenticationError', message: 'Invalid key' })).toBeNull();
    expect(getStripePermissionId({ type: 'StripeConnectionError', message: 'timeout' })).toBeNull();
    expect(getStripePermissionId({ type: 'StripePermissionError', statusCode: 403, message: 'Permission denied' }, 'setupIntents.list')).toBe('setup_intent_read');
    expect(STRIPE_PERMISSION_MANIFEST.find(({ id }) => id === 'setup_intent_read')?.capabilities).toEqual(['saved-cards-auto-pay', 'customer-import']);
  });

  it('translates permission errors at deferred nested SDK operations while preserving auth errors', async () => {
    const client = withStripePermissionErrors({
      checkout: { sessions: { create: async () => { throw { type: 'StripePermissionError', statusCode: 403, message: 'Forbidden.' }; } } },
      accounts: { retrieve: async () => { throw { type: 'StripeAuthenticationError', message: 'Bad key' }; } },
    });
    await expect(client.checkout.sessions.create()).rejects.toThrow('core-payments');
    await expect(client.accounts.retrieve()).rejects.toMatchObject({ type: 'StripeAuthenticationError' });
  });

  it('propagates unknown Stripe permission IDs without fabricating portal capability context', async () => {
    const original = { type: 'StripePermissionError', message: 'Permission denied: unknown_future_write.' };
    const client = withStripePermissionErrors({ futureThing: { create: async () => { throw original; } } });
    await expect(client.futureThing.create()).rejects.toBe(original);
    expect(original).not.toHaveProperty('stripeCapability');
  });

  const WORDINGS = {
    enabling: "Enabling one of the following permissions ('checkout_session_write') would allow this request to continue.",
    having: "Having the 'rak_checkout_session_write' permission would allow this request to continue.",
  };

  describe.each(Object.entries(WORDINGS))('permission refusal worded as "%s"', (_name, message) => {
    const refusal = () => Object.assign(new Error(message), { type: 'StripePermissionError', statusCode: 403 });

    it('parses the permission name without a rak_ prefix', () => {
      expect(getStripePermissionId(refusal(), 'checkout.sessions.create')).toBe('checkout_session_write');
      expect(getStripePermissionId(Object.assign(new Error(message), { type: 'StripeInvalidRequestError' }), 'checkout.sessions.create')).toBe('checkout_session_write');
    });

    it('translates the refusal at the failing operation', async () => {
      const client = withStripePermissionErrors({ checkout: { sessions: { create: async () => { throw refusal(); } } } });
      await expect(client.checkout.sessions.create()).rejects.toMatchObject({ stripePermissionId: 'checkout_session_write', stripeCapability: 'core-payments' });
    });
  });

  it('falls back to the failed operation when the parsed name is not in the manifest', () => {
    const error = Object.assign(new Error("Having the 'rak_unlisted_write' permission would allow this request to continue."), { type: 'StripePermissionError' });
    expect(getStripePermissionId(error, 'customers.list')).toBe('customer_read');
  });

  it('names the customer write permission for a denial that carries no permission ID', async () => {
    const client = withStripePermissionErrors({
      customers: { create: async () => { throw Object.assign(new Error('Permission denied.'), { type: 'StripePermissionError', statusCode: 403 }); } },
    });
    await expect(client.customers.create()).rejects.toMatchObject({ stripePermissionId: 'customer_write', stripeCapability: 'core-payments' });
  });

  it('covers Stripe operations in each tenant-key SDK file and detects an uncovered call', () => {
    const root = resolve(process.cwd(), 'src/lib');
    for (const file of [
      resolve(root, 'actions/payment-actions.ts'),
      resolve(root, 'payments/StripePaymentProvider.ts'),
      resolve(root, 'payments/stripeWebhookEvents.ts'),
    ]) {
      expect(findUncoveredStripeOperations(readFileSync(file, 'utf8'))).toEqual([]);
    }
    expect(findUncoveredStripeOperations('await stripe.refunds.create({});')).toEqual(['refunds.create']);
    expect(findUncoveredStripeOperations('await (await this.getStripe()).coupons.list({ limit: 1 });')).toEqual(['coupons.list']);
  });

  it('keeps the repository setup guide permission table in parity with the manifest', () => {
    const guide = readFileSync(resolve(process.cwd(), '../../docs/stripe-integration-setup.md'), 'utf8');
    assertManifestTableParity(guide);
    const wrongCheckoutStatus = guide.replace(
      '| Core payments | `checkout_session_write` | Write | `checkout.sessions.create`, `checkout.sessions.expire` | Checked on first use |',
      '| Core payments | `checkout_session_write` | Write | `checkout.sessions.create`, `checkout.sessions.expire` | Probed |',
    );
    expect(() => assertManifestTableParity(wrongCheckoutStatus)).toThrow();
    assertFourStateDocumentation(guide);
    const publishedPath = process.env.STRIPE_PUBLISHED_DOC_PATH;
    if (publishedPath) {
      const published = readFileSync(resolve(process.cwd(), publishedPath), 'utf8');
      assertManifestTableParity(published);
      assertFourStateDocumentation(published);
    }
  });

  it('ships the updated secret-key strings in all supported locales', () => {
    const localesRoot = resolve(process.cwd(), '../../server/public/locales');
    for (const locale of ['de', 'en', 'es', 'fr', 'it', 'nl', 'pl', 'pt', 'sv']) {
      const billing = JSON.parse(readFileSync(resolve(localesRoot, `${locale}/msp/billing-settings.json`), 'utf8'));
      const integrations = JSON.parse(readFileSync(resolve(localesRoot, `${locale}/msp/integrations.json`), 'utf8'));
      expect(billing.payment.messages.invalidSecretKey).not.toMatch(/sk_$/i);
      expect(billing.payment.stripe.connectForm.secretKeyPlaceholder).toContain('rk_live_');
      expect(billing.payment.stripe.connectForm.permissionHelp).toBeTruthy();
      expect(billing.payment.stripe.connectForm.autoPayUnavailable).toMatch(/payment_intent_write/);
      expect(integrations.integrations.stripe.form.secretKeyPlaceholder).toContain('rk_live_');
      expect(integrations.integrations.stripe.errors.secretKeyFormat).not.toMatch(/sk_\s*$/);
      expect(integrations.integrations.stripe.form.checkedOnFirstUse).toBeTruthy();
      expect(integrations.integrations.stripe.form.autoPayUnavailable).toMatch(/payment_intent_write/);
      expect(integrations.integrations.stripe.actions.updateApiKeys).toBeTruthy();
      for (const key of ['heading', 'intro', 'replaceWarning', 'confirmActivate', 'confirmReplace']) expect(integrations.integrations.stripe.activation[key]).toBeTruthy();
      expect(integrations.integrations.stripe.form.permissionStates).toBeTruthy();
      expect(billing.payment.stripe.connectForm.permissionStates).toBeTruthy();
      expect(billing.payment.stripe.updateApiKeys).toBeTruthy();
    }
  });
});
