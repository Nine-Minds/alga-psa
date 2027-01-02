import type Stripe from 'stripe';
import { stripeAchFields, stripeObjectId, supportsStripeAchCurrency } from './stripeAchEligibility';
import { reconcileStripeWebhookEvents } from './stripeWebhookEvents';
import { Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';
import { getConnection } from '@alga-psa/db';
import { v4 as uuidv4 } from 'uuid';
import { createStripePaymentProvider } from './StripePaymentProvider';
import { resolveInvoiceBillingRecipient } from '@alga-psa/billing/services/invoiceBillingRecipientService';
import { buildSetupSuccessUrl, resolvePublicSetupTenantContext, type PublicSetupContext } from './publicSetupConfirmation';
import { signalProfileAutopayChanged } from '../temporal/invoiceAutopay';

/** EE-owned bridge between hosted Stripe setup and profile-scoped payment_methods. */
export class SavedPaymentMethodService {
  private constructor(private readonly tenantId: string, private readonly knex: Knex) {}

  static async create(tenantId: string, trx?: Knex.Transaction): Promise<SavedPaymentMethodService> {
    return new SavedPaymentMethodService(tenantId, trx ?? await getConnection());
  }

  static resolvePublicSetupTenantContext(token: string): PublicSetupContext {
    return resolvePublicSetupTenantContext(token);
  }

  async startSetup(clientId: string, billingProfileId: string, returnTo?: string, publicConfirmation = false, bankAccount = false): Promise<{ externalSessionId: string; url: string }> {
    const profile = await tenantDb(this.knex, this.tenantId).table('client_billing_profiles')
      .where({ client_id: clientId, billing_profile_id: billingProfileId, is_active: true }).first();
    if (!profile) throw new Error('Billing profile is unavailable');
    const recipient = await resolveInvoiceBillingRecipient({ knexOrTrx: this.knex, tenantId: this.tenantId, clientId });
    if (!recipient.clientName) throw new Error('Client is unavailable');
    const client = await tenantDb(this.knex, this.tenantId).table('clients').where({ client_id: clientId }).first('default_currency_code');
    const provider = createStripePaymentProvider(this.tenantId);
    const customerId = await provider.getOrCreateCustomer(clientId, recipient.recipientEmail, String(profile.name ?? recipient.clientName), billingProfileId, this.knex);
    const baseUrl = process.env.NEXT_PUBLIC_APP_URL ?? process.env.APP_URL;
    if (!baseUrl) throw new Error('Application base URL is not configured');
    const safeReturnTo = returnTo && returnTo.startsWith('/') && !returnTo.startsWith('//') && !returnTo.startsWith('/msp/') ? returnTo : '/client-portal/billing';
    const currency = String(profile.currency_code ?? profile.currency ?? client?.default_currency_code ?? process.env.DEFAULT_CURRENCY ?? '').toLowerCase();
    if (!currency) throw new Error('Billing currency is not configured for this client');
    if (bankAccount && !supportsStripeAchCurrency(currency)) throw new Error('US bank accounts require USD billing');
    if (bankAccount && !await reconcileStripeWebhookEvents(this.tenantId)) throw new Error('Reconnect Stripe to enable bank account verification events');
    const successUrl = buildSetupSuccessUrl(baseUrl, { tenantId: this.tenantId, clientId, billingProfileId }, publicConfirmation, safeReturnTo);
    const session = await provider.createPaymentMethodSetupSession({ clientId, billingProfileId, customerId, currency, bankAccount,
      successUrl,
      cancelUrl: `${baseUrl}${safeReturnTo}` });
    return session;
  }

  async completeSetup(externalSessionOrSetupIntentId: string): Promise<{ paymentMethodId: string | null; verification?: string }> {
    const stripe = createStripePaymentProvider(this.tenantId);
    const setup = await this.fetchSetup(externalSessionOrSetupIntentId);
    const eventObject = this.setupContext(setup);
    if (setup.payment_method_types.includes('us_bank_account')) return this.completeBankSetup(setup, eventObject);
    if (setup.status !== 'succeeded') throw new Error('Stripe card setup is incomplete');
    const clientId = eventObject.clientId;
    const billingProfileId = eventObject.billingProfileId;
    const paymentMethodExternalId = eventObject.paymentMethodId;
    if (!paymentMethodExternalId) throw new Error('Stripe setup intent has no payment method');
    const details = await stripe.retrieveSavedPaymentMethod(paymentMethodExternalId);
    const mapping = await tenantDb(this.knex, this.tenantId).table('client_payment_customers')
      .where({ client_id: clientId, billing_profile_id: billingProfileId, provider_type: 'stripe' }).first('external_customer_id');
    if (!mapping) throw new Error('Card setup customer does not match the billing profile');
    // Checked before stamping: the stamp would overwrite another owner's claim.
    await stripe.assertSavedPaymentMethodOwnership(paymentMethodExternalId, mapping.external_customer_id, clientId, billingProfileId);
    await stripe.updateSavedPaymentMethodMetadata(paymentMethodExternalId, await this.ownershipStamp(stripe, clientId, billingProfileId));
    const profile = await tenantDb(this.knex, this.tenantId).table('client_billing_profiles')
      .where({ client_id: clientId, billing_profile_id: billingProfileId }).first();
    if (!profile) throw new Error('Billing profile for setup intent no longer exists');

    return this.knex.transaction(async (trx) => {
      const profileRow = await tenantDb(trx, this.tenantId).table('client_billing_profiles')
        .where({ client_id: clientId, billing_profile_id: billingProfileId }).forUpdate().first();
      if (!profileRow) throw new Error('Billing profile for setup intent no longer exists');
      const existing = await tenantDb(trx, this.tenantId).table('payment_methods')
        .where({ provider_type: 'stripe', external_payment_method_id: paymentMethodExternalId }).first();
      if (existing) return { paymentMethodId: String(existing.payment_method_id) };
      const paymentMethodId = uuidv4();
      const hasDefault = await tenantDb(trx, this.tenantId).table('payment_methods')
        .where({ billing_profile_id: billingProfileId, is_default: true, is_deleted: false }).first();
      const row = {
        tenant: this.tenantId, payment_method_id: paymentMethodId, client_id: clientId, billing_profile_id: billingProfileId,
        type: 'credit_card', last4: details.last4, exp_month: String(details.expMonth), exp_year: String(details.expYear),
        is_default: !hasDefault, is_deleted: false, provider_type: 'stripe', external_payment_method_id: details.externalPaymentMethodId,
        external_customer_id: details.externalCustomerId, brand: details.brand, fingerprint: details.fingerprint, status: 'active',
        created_at: trx.fn.now(), updated_at: trx.fn.now(),
      };
      const [inserted] = await tenantDb(trx, this.tenantId).table('payment_methods').insert(row).returning('payment_method_id');
      return { paymentMethodId: String(inserted.payment_method_id) };
    });
  }

  private async ownershipStamp(stripe: ReturnType<typeof createStripePaymentProvider>, clientId: string, billingProfileId: string) {
    return { tenant_id: this.tenantId, client_id: clientId, billing_profile_id: billingProfileId,
      stripe_account_id: await stripe.getVerifiedAccountId() };
  }

  private async fetchSetup(id: string) {
    const stripe = createStripePaymentProvider(this.tenantId);
    return id.startsWith('cs_') ? stripe.getSetupIntentFromCheckout(id) : stripe.getSetupIntent(id);
  }

  private setupContext(setup: Stripe.SetupIntent) {
    const metadata = setup.metadata;
    if (!metadata?.client_id || !metadata?.billing_profile_id || metadata.tenant_id !== this.tenantId) {
      throw new Error('Stripe setup metadata is incomplete or belongs to another tenant');
    }
    return { clientId: metadata.client_id, billingProfileId: metadata.billing_profile_id, tenantId: this.tenantId,
      status: setup.status, paymentMethodId: stripeObjectId(setup.payment_method) };
  }

  async inspectSetup(id: string) {
    return this.setupContext(await this.fetchSetup(id));
  }

  private async completeBankSetup(setup: Stripe.SetupIntent, context: ReturnType<SavedPaymentMethodService['setupContext']>) {
    const { clientId, billingProfileId } = context;
    const customerId = stripeObjectId(setup.customer);
    const stripe = createStripePaymentProvider(this.tenantId);
    return this.knex.transaction(async (trx) => {
      const db = tenantDb(trx, this.tenantId);
      const scope = { client_id: clientId, billing_profile_id: billingProfileId };
      const profile = await db.table('client_billing_profiles').where(scope).forUpdate().first();
      if (!profile) throw new Error('Billing profile for bank setup no longer exists');
      const mapping = await db.table('client_payment_customers').where({ ...scope, provider_type: 'stripe' }).first();
      if (!customerId || mapping?.external_customer_id !== customerId) throw new Error('Bank setup customer does not match the billing profile');

      // Re-read after serializing completions. Stripe can clear payment_method on failure.
      const current = await stripe.getSetupIntent(setup.id);
      const previous = await db.table('payment_methods').where({ ...scope, stripe_setup_intent_id: setup.id, is_deleted: false }).first();
      const externalId = stripeObjectId(current.payment_method) ?? previous?.external_payment_method_id;
      if (!externalId) return { paymentMethodId: null, verification: current.status };
      if (current.status === 'canceled' || current.status === 'requires_payment_method') {
        const expired = current.status === 'canceled' || current.last_setup_error?.code === 'payment_method_microdeposit_verification_timeout';
        if (previous) await db.table('payment_methods').where({ payment_method_id: previous.payment_method_id })
          .update({ status: 'requires_update', is_default: false, bank_verification_status: expired ? 'expired' : 'failed', updated_at: trx.fn.now() });
        return { paymentMethodId: previous?.payment_method_id ?? null, verification: expired ? 'expired' : 'failed' };
      }

      const bank = await stripe.readBankSetup(customerId, externalId, current);
      if (!bank.evidence.verification) return { paymentMethodId: null, verification: 'unavailable' };
      const existing = await db.table('payment_methods').where({ provider_type: 'stripe', external_payment_method_id: externalId }).first();
      if (existing && (existing.client_id !== clientId || existing.billing_profile_id !== billingProfileId || existing.external_customer_id !== customerId)) {
        throw new Error('Stripe bank account is already owned by another billing profile');
      }
      if (existing?.is_deleted || (existing?.bank_verification_status === 'verified'
          && existing.status === 'requires_update' && existing.stripe_mandate_id === bank.evidence.authorization?.mandateId)) {
        return { paymentMethodId: existing.payment_method_id, verification: 'requires_update' };
      }
      // A bank account awaiting verification is legitimately unattached; one claimed elsewhere never is.
      if (await stripe.savedPaymentMethodStanding(externalId, customerId, clientId, billingProfileId) === 'refused') {
        throw new Error('Stripe bank account is already owned by another billing profile');
      }
      if (bank.attached) await stripe.updateSavedPaymentMethodMetadata(externalId, await this.ownershipStamp(stripe, clientId, billingProfileId));
      const client = await db.table('clients').where({ client_id: clientId }).first('default_currency_code');
      const usd = supportsStripeAchCurrency(profile.currency_code ?? client?.default_currency_code ?? process.env.DEFAULT_CURRENCY);
      const active = !!bank.evidence.authorization;
      const defaultMethod = await db.table('payment_methods').where({ ...scope, is_default: true, is_deleted: false }).first();
      const fields = {
        ...stripeAchFields(bank.evidence), bank_name: bank.bankName, bank_account_type: bank.accountType,
        last4: bank.last4, fingerprint: bank.fingerprint, status: active ? 'active' : 'requires_update',
        is_default: active && usd && (!defaultMethod || existing?.is_default === true), updated_at: trx.fn.now(),
      };
      const paymentMethodId = existing?.payment_method_id ?? uuidv4();
      if (existing) {
        await db.table('payment_methods').where({ payment_method_id: paymentMethodId }).update(fields);
      } else {
        await db.table('payment_methods').insert({ tenant: this.tenantId, ...scope, ...fields, payment_method_id: paymentMethodId,
          type: 'bank_account', provider_type: 'stripe', external_payment_method_id: externalId, external_customer_id: customerId, is_deleted: false });
      }
      return { paymentMethodId, verification: active ? 'verified' : bank.evidence.verification === 'pending' ? 'pending' : 'requires_update' };
    });
  }

  async invalidateBankMandate(mandateId: string): Promise<void> {
    const methods = await tenantDb(this.knex, this.tenantId).table('payment_methods')
      .where({ stripe_mandate_id: mandateId, provider_type: 'stripe', is_deleted: false })
      .update({ status: 'requires_update', is_default: false, updated_at: this.knex.fn.now() }).returning('billing_profile_id');
    for (const method of methods) await signalProfileAutopayChanged(this.knex, this.tenantId, method.billing_profile_id);
  }

  async removeMethod(paymentMethodId: string): Promise<void> {
    const method = await tenantDb(this.knex, this.tenantId).table('payment_methods').where({ payment_method_id: paymentMethodId }).first();
    if (!method) throw new Error('Payment method not found');
    if (method.provider_type === 'stripe' && method.external_payment_method_id) await createStripePaymentProvider(this.tenantId).detachPaymentMethod(method.external_payment_method_id);
    await tenantDb(this.knex, this.tenantId).table('payment_methods').where({ payment_method_id: paymentMethodId }).update({ is_deleted: true, is_default: false, status: 'detached', updated_at: this.knex.fn.now() });
    await tenantDb(this.knex, this.tenantId).table('billing_profile_autopay').where({ payment_method_id: paymentMethodId, is_enabled: true }).update({ is_enabled: false, disabled_at: this.knex.fn.now(), disabled_reason: 'payment_method_removed', updated_at: this.knex.fn.now() });
    await signalProfileAutopayChanged(this.knex, this.tenantId, method.billing_profile_id);
  }

  async syncFromProviderEvent(event: { eventType: string; externalPaymentMethodId?: string }): Promise<void> {
    if (!event.externalPaymentMethodId) return;
    const method = await tenantDb(this.knex, this.tenantId).table('payment_methods')
      .where({ provider_type: 'stripe', external_payment_method_id: event.externalPaymentMethodId }).first();
    if (!method) return;
    if (event.eventType === 'payment_method.detached') {
      await tenantDb(this.knex, this.tenantId).table('payment_methods').where({ payment_method_id: method.payment_method_id })
        .update({ status: 'detached', is_deleted: true, is_default: false, updated_at: this.knex.fn.now() });
      await tenantDb(this.knex, this.tenantId).table('billing_profile_autopay').where({ payment_method_id: method.payment_method_id, is_enabled: true })
        .update({ is_enabled: false, disabled_at: this.knex.fn.now(), disabled_reason: 'payment_method_detached', updated_at: this.knex.fn.now() });
      await signalProfileAutopayChanged(this.knex, this.tenantId, method.billing_profile_id);
      return;
    }
    if (method.type === 'bank_account') return;
    try {
      const details = await createStripePaymentProvider(this.tenantId).retrieveSavedPaymentMethod(event.externalPaymentMethodId);
      await tenantDb(this.knex, this.tenantId).table('payment_methods').where({ payment_method_id: method.payment_method_id }).update({
        brand: details.brand, last4: details.last4, exp_month: String(details.expMonth), exp_year: String(details.expYear), fingerprint: details.fingerprint,
        status: 'active', updated_at: this.knex.fn.now(),
      });
    } catch {
      await tenantDb(this.knex, this.tenantId).table('payment_methods').where({ payment_method_id: method.payment_method_id })
        .update({ status: 'requires_update', updated_at: this.knex.fn.now() });
      await signalProfileAutopayChanged(this.knex, this.tenantId, method.billing_profile_id);
    }
  }
}
