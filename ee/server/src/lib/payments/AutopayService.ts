import type Stripe from 'stripe';
import { recordExternalPayment, reverseExternalPayment, reversalReferenceFor } from '@alga-psa/billing/services/accountingSync/recordExternalPayment';
import { stripeObjectId, supportsStripeAchCurrency } from './stripeAchEligibility';
import { betterStripeAchFailureCode, classifyStripeAchFailure, definitiveStripeAchRejection, safeStripeFailureCode, stripeAchFailureCode, stripeAchRejection } from './stripeAchPolicy';
import { withStripeCollectionLock } from './stripeAchCollection';
import { hasDirectCheckoutExposure, hasGuardedActiveDirectCheckout, hasPendingDirectCheckout } from '@alga-psa/billing/services/directCollectionState';
import { Knex } from 'knex';
import { v4 as uuidv4 } from 'uuid';
import { getConnection, registerAfterCommit, tenantDb } from '@alga-psa/db';
import { computeBalanceDue } from '@alga-psa/billing/services/accountingSync/recordExternalPayment';
import { PaymentService } from './PaymentService';
import { createStripePaymentProvider } from './StripePaymentProvider';
import { StripeAutopayPreparationError } from './stripeAutopayParams';
import { classifyAutopayFailure, isAutopayEnrollmentValid, resolveConsentTextVersion, retryAt, shouldParkPaymentMethod, shouldScheduleAutopay } from './autopayPolicy';
import {
  PAYMENT_LINK_EXPIRATION_MAX_HOURS,
  type AutopayOverview,
  type AutopayOverviewResult,
  type IBillingProfileAutopay,
  type PaymentSettings,
  type PaymentWebhookEvent,
} from '@alga-psa/types';
import { isMissingPaymentRelation } from '@alga-psa/shared/billingClients/billingProfilePayments';
import { flushStripeAchEffects, stripeAchFailureEffects, type StripeAchEffects } from './stripeAchEffects';
import { buildPaymentFailedPayload } from 'server/src/lib/api/services/paymentWorkflowEvents';
import { publishWorkflowEvent } from '@alga-psa/event-bus/publishers';
import logger from '@alga-psa/core/logger';
import { reconcileStripeWebhookEvents } from './stripeWebhookEvents';
import { startInvoiceAutopay, signalInvoiceAutopay, signalProfileAutopayChanged } from '../temporal/invoiceAutopay';
import { getSystemEmailService } from '@alga-psa/email';
import { resolveInvoiceBillingRecipient } from '@alga-psa/billing/services/invoiceBillingRecipientService';
import type { InvoiceAutopayContext } from '@alga-psa/billing/services/autopayBridge';
import { ownerPermitsDirectAutopay, resolveInvoiceCollectionOwner } from '@alga-psa/billing/services/invoiceCollectionOwner';
import { computeVerifiedAlgaPayBalance, getAlgaPayDelegationPromptSuppression, hasAlgaPayPendingPayment, isAlgaPayFlagEnabled } from '@alga-psa/billing/services/algapay/hostedLinkResolver';
import { buildDurablePaymentUrl, buildPortalInvoiceUrl } from '@alga-psa/billing/lib/payments/invoicePaymentUrls';

type AchTransition = 'processing' | 'succeeded' | 'failed' | 'returned' | 'unchanged';
type Authorization = { userId: string | null; source: 'client_portal' | 'msp'; ip?: string | null; userAgent?: string | null; consentTextVersion: string };

type OverviewMethodRow = AutopayOverview['methods'][number] & { external_payment_method_id: string | null };
type OverviewAttemptRow = AutopayOverview['attempts'][number] & {
  ach_effects?: StripeAchEffects | null; ach_returned_at?: Date | null; ach_review_at?: Date | null;
};

/** `owner: 'none'` also carries holds; an absent enterprise environment reports `direct-assumed`. */
function isCollectionHold(reason?: string): boolean {
  return reason === 'provider-error' || reason === 'algapay-collection-conflict';
}

function ignoreMissingContextRelation(error: unknown): never[] {
  if (isMissingPaymentRelation(error, 'invoice_autopay_attempts', 'billing_profile_autopay', 'payment_methods')) return [];
  throw error;
}

const missingOverviewDependency = Symbol('missingOverviewDependency');

async function readOverviewDependency<T>(relation: string, query: PromiseLike<T>): Promise<T | typeof missingOverviewDependency> {
  try {
    return await query;
  } catch (error) {
    if (isMissingPaymentRelation(error, relation)) return missingOverviewDependency;
    throw error;
  }
}

export class AutopayService {

  private constructor(private readonly tenantId: string, private readonly knex: Knex) {}
  static async create(tenantId: string, trx?: Knex.Transaction): Promise<AutopayService> {
    return new AutopayService(tenantId, trx ?? await getConnection());
  }
  /** One collector per invoice: a non-direct owner (e.g. AlgaPay) never gets a direct scheduler. */
  private static async directAutopayAllowed(tenantId: string, invoiceId: string): Promise<boolean> {
    const resolution = await resolveInvoiceCollectionOwner({ tenantId, invoiceId, purpose: 'autopay' });
    if (ownerPermitsDirectAutopay(resolution)) return true;
    logger.info('[AutopayService] Invoice is not collected directly; skipping direct auto-pay', { tenantId, invoiceId, owner: resolution.owner });
    return false;
  }
  static async startInvoiceAutopay(tenantId: string, invoiceId: string): Promise<void> {
    if (!await AutopayService.directAutopayAllowed(tenantId, invoiceId)) return;
    await startInvoiceAutopay(tenantId, invoiceId);
  }
  static async signalInvoiceSettled(tenantId: string, invoiceId: string): Promise<void> {
    await signalInvoiceAutopay(tenantId, invoiceId, 'invoiceSettled');
  }
  static async chargeInvoiceNow(tenantId: string, invoiceId: string): Promise<boolean> {
    if (!await AutopayService.directAutopayAllowed(tenantId, invoiceId)) return false;
    await startInvoiceAutopay(tenantId, invoiceId);
    return signalInvoiceAutopay(tenantId, invoiceId, 'chargeNow');
  }
  private table(name: string): Knex.QueryBuilder<any, any> { return tenantDb(this.knex, this.tenantId).table(name); }

  async enroll(billingProfileId: string, paymentMethodId: string, authorization: Authorization): Promise<void> {
    const config = await this.table('payment_provider_configs').where({ provider_type: 'stripe', is_enabled: true }).first();
    const settings = (config?.settings ?? {}) as Record<string, unknown>;
    const method = await this.table('payment_methods').where({ payment_method_id: paymentMethodId, billing_profile_id: billingProfileId, is_deleted: false }).first();
    if (!isAutopayEnrollmentValid({ tenantEnabled: settings.autopayEnabled === true, profileMatches: method?.billing_profile_id === billingProfileId,
      providerType: method?.provider_type, status: method?.status, externalPaymentMethodId: method?.external_payment_method_id, externalCustomerId: method?.external_customer_id })) {
      throw new Error(settings.autopayEnabled !== true ? 'Auto-pay is disabled for this tenant' : 'Selected payment method is not chargeable for this billing profile');
    }
    const consentTextVersion = resolveConsentTextVersion({ source: authorization.source, submittedVersion: authorization.consentTextVersion,
      currentVersion: settings.autopayConsentTextVersion as string | undefined });
    const profile = await this.table('client_billing_profiles').where({ billing_profile_id: billingProfileId }).first();
    if (!profile) throw new Error('Billing profile not found');
    if (method.type === 'bank_account') {
      if (!await this.bankMethodIsChargeable(method, profile)) {
        throw new Error('Bank auto-pay requires USD billing and a verified bank account with an active authorization. Ask the client to authorize a bank account again.');
      }
    } else {
      await createStripePaymentProvider(this.tenantId).assertSavedPaymentMethodOwnership(
        method.external_payment_method_id, method.external_customer_id, profile.client_id, billingProfileId);
    }
    const webhookReady = await reconcileStripeWebhookEvents(this.tenantId);
    if (method.type === 'bank_account' && !webhookReady) throw new Error('Reconnect Stripe to enable ACH settlement events');
    await this.table('billing_profile_autopay').insert({ tenant: this.tenantId, billing_profile_id: billingProfileId, client_id: profile.client_id,
      is_enabled: true, payment_method_id: paymentMethodId, authorized_at: this.knex.fn.now(), authorized_by_user_id: authorization.userId,
      authorization_source: authorization.source, authorization_ip: authorization.ip ?? null, authorization_user_agent: authorization.userAgent ?? null,
      consent_text_version: consentTextVersion, disabled_at: null, disabled_by_user_id: null, disabled_reason: null,
      created_at: this.knex.fn.now(), updated_at: this.knex.fn.now() })
      .onConflict(['tenant', 'billing_profile_id']).merge();
    await this.notifyEnrollmentChanged(billingProfileId);
  }

  private async profileCurrency(profile: any): Promise<string | undefined> {
    const client = await this.table('clients').where({ client_id: profile.client_id }).first('default_currency_code');
    return profile.currency_code ?? client?.default_currency_code ?? process.env.DEFAULT_CURRENCY;
  }

  private async bankMethodIsChargeable(method: any, profile: any): Promise<boolean> {
    if (method.type !== 'bank_account' || method.status !== 'active' || method.provider_type !== 'stripe'
        || method.bank_verification_status !== 'verified' || !method.stripe_mandate_id || !method.stripe_setup_intent_id
        || !supportsStripeAchCurrency(await this.profileCurrency(profile))) return false;
    const mapping = await this.table('client_payment_customers').where({ client_id: profile.client_id,
      billing_profile_id: profile.billing_profile_id, provider_type: 'stripe' }).first('external_customer_id');
    if (!mapping || mapping.external_customer_id !== method.external_customer_id) return false;
    const provider = createStripePaymentProvider(this.tenantId);
    // A failed Stripe request throws from either call, which leaves an unsubmitted debit in place.
    return await provider.savedPaymentMethodStanding(
      method.external_payment_method_id, method.external_customer_id, profile.client_id, profile.billing_profile_id) === 'attached'
      && await provider.hasUsableBankMandate(
        method.external_customer_id, method.external_payment_method_id, method.stripe_setup_intent_id, method.stripe_mandate_id);
  }

  async assertDefaultEligible(paymentMethodId: string) {
    const method = await this.table('payment_methods').where({ payment_method_id: paymentMethodId, is_deleted: false }).first();
    if (method?.type !== 'bank_account' || method.provider_type !== 'stripe') return;
    const profile = await this.table('client_billing_profiles').where({ billing_profile_id: method.billing_profile_id, is_active: true }).first();
    if (!profile || !await this.bankMethodIsChargeable(method, profile)) {
      throw new Error('Only verified and authorized bank accounts on USD profiles can be the default');
    }
  }

  async getProfileOverview(billingProfileId: string): Promise<AutopayOverviewResult | null> {
    const profile = await this.table('client_billing_profiles').where({ billing_profile_id: billingProfileId }).first();
    if (!profile) return null;

    const unavailable = { enabled: false, status: 'unavailable' } as const;
    const config = await readOverviewDependency<{ settings?: Partial<PaymentSettings> } | undefined>(
      'payment_provider_configs',
      this.table('payment_provider_configs').where({ provider_type: 'stripe', is_enabled: true }).first('settings'),
    );
    if (config === missingOverviewDependency || config?.settings?.autopayEnabled !== true) return unavailable;

    const bankSetupAvailable = supportsStripeAchCurrency(await this.profileCurrency(profile));
    const [enrollment, methods, attempts] = await Promise.all([
      readOverviewDependency<IBillingProfileAutopay | undefined>(
        'billing_profile_autopay',
        this.table('billing_profile_autopay').where({ billing_profile_id: billingProfileId }).first(),
      ),
      readOverviewDependency<OverviewMethodRow[]>(
        'payment_methods',
        this.table('payment_methods')
          .where({ billing_profile_id: billingProfileId, provider_type: 'stripe', is_deleted: false })
          .select('payment_method_id', 'brand', 'last4', 'exp_month', 'exp_year', 'status', 'external_payment_method_id', 'type', 'bank_name', 'bank_verification_status'),
      ),
      readOverviewDependency<OverviewAttemptRow[]>(
        'invoice_autopay_attempts',
        this.table('invoice_autopay_attempts').where({ billing_profile_id: billingProfileId }).orderBy('created_at', 'desc').limit(5),
      ),
    ]);
    if (enrollment === missingOverviewDependency || methods === missingOverviewDependency || attempts === missingOverviewDependency) {
      return unavailable;
    }

    let authorizedBy: string | null = null;
    if (enrollment?.authorized_by_user_id) {
      const author = await this.table('users').where({ user_id: enrollment.authorized_by_user_id }).first('first_name', 'last_name', 'email');
      // Null when the user has no name or record: the screen shows its own translated "unknown user".
      authorizedBy = [author?.first_name, author?.last_name].filter(Boolean).join(' ').trim() || author?.email || null;
    }
    const safeMethods = methods.map(({ external_payment_method_id: _externalId, ...method }) => method);
    const chargeableMethodIds = new Set(methods
      .filter((method) => method.status === 'active' && !!method.external_payment_method_id
        && (method.type !== 'bank_account' || (bankSetupAvailable && method.bank_verification_status === 'verified')))
      .map((method) => method.payment_method_id));
    return {
      enabled: true,
      consentText: config.settings.autopayConsentText ?? '',
      consentTextVersion: config.settings.autopayConsentTextVersion ?? '1',
      enrollment: enrollment ? { ...enrollment, authorized_by_display_name: authorizedBy } : null,
      methods: safeMethods,
      bankSetupAvailable,
      chargeableMethods: safeMethods.filter((method) => chargeableMethodIds.has(method.payment_method_id)),
      attempts: attempts.map(({ ach_effects: effects, ach_returned_at: returnedAt, ach_review_at: reviewAt, ...attempt }) => ({
        ...attempt,
        status: returnedAt ? 'returned' as const : attempt.status,
        ach_notice_review: !!reviewAt && Object.values(effects ?? {}).some((effect) => effect?.kind === 'notice' && effect.claimedAt),
      })),
    };
  }

  async getInvoiceAutopayContexts(invoiceIds: string[]): Promise<Record<string, InvoiceAutopayContext>> {
    if (invoiceIds.length === 0) return {};
    const rows = await this.table('invoice_autopay_attempts as aa')
      .join('payment_methods as pm', function () {
        this.on('pm.payment_method_id', '=', 'aa.payment_method_id').andOn('pm.tenant', '=', 'aa.tenant');
      })
      .join('billing_profile_autopay as bpa', function () {
        this.on('bpa.tenant', '=', 'aa.tenant').andOn('bpa.billing_profile_id', '=', 'aa.billing_profile_id');
      })
      .where('bpa.is_enabled', true).where('bpa.payment_method_id', this.knex.ref('aa.payment_method_id'))
      .where('pm.status', 'active').where('pm.is_deleted', false)
      .whereIn('aa.invoice_id', invoiceIds).where(function () {
        this.where('aa.status', 'processing').orWhere(function () {
          this.where('aa.status', 'scheduled').whereRaw('aa.scheduled_for >= now()');
        });
      })
      .select('aa.invoice_id', 'aa.scheduled_for', 'aa.status', 'pm.type', 'pm.brand', 'pm.bank_name', 'pm.last4').orderBy('aa.scheduled_for', 'asc')
      .catch(ignoreMissingContextRelation);
    const pendingBanks = await this.table('invoice_autopay_attempts as aa')
      .join('payment_methods as pm', function () {
        this.on('pm.payment_method_id', '=', 'aa.payment_method_id').andOn('pm.tenant', '=', 'aa.tenant');
      }).whereIn('aa.invoice_id', invoiceIds).where({ 'aa.status': 'processing', 'aa.is_ach': true })
      .select('aa.invoice_id', 'aa.scheduled_for', 'pm.type', 'pm.bank_name', 'pm.last4').orderBy('aa.scheduled_for', 'asc')
      .catch(ignoreMissingContextRelation);
    const result: Record<string, InvoiceAutopayContext> = {};
    for (const row of [...pendingBanks.map((bank: any) => ({ ...bank, status: 'bank_processing' })), ...rows]) result[row.invoice_id] ??= { scheduledFor: row.status === 'processing' ? new Date().toISOString() : row.scheduled_for,
      type: row.type, brand: row.type === 'bank_account' ? row.bank_name : row.brand, last4: row.last4, status: row.status };
    return result;
  }

  async disenroll(billingProfileId: string, reason: string, actor: string | null): Promise<void> {
    await this.table('billing_profile_autopay').where({ billing_profile_id: billingProfileId, is_enabled: true }).update({ is_enabled: false,
      disabled_at: this.knex.fn.now(), disabled_by_user_id: actor, disabled_reason: reason, updated_at: this.knex.fn.now() });
    await this.notifyEnrollmentChanged(billingProfileId);
  }

  private async notifyEnrollmentChanged(billingProfileId: string): Promise<void> {
    if (this.knex.isTransaction) {
      registerAfterCommit(this.knex as Knex.Transaction, async () => {
        const knex = await getConnection(this.tenantId);
        await signalProfileAutopayChanged(knex, this.tenantId, billingProfileId);
      }, `Invoice autopay enrollment ${billingProfileId}`);
      return;
    }
    await signalProfileAutopayChanged(this.knex, this.tenantId, billingProfileId);
  }

  async handleProviderEvent(event: PaymentWebhookEvent): Promise<void> {
    if (!event.autopayAttemptId) return;
    const attempt = await this.table('invoice_autopay_attempts').where({ attempt_id: event.autopayAttemptId }).first();
    if (!attempt) return;
    if (attempt.status !== 'processing') return;
    if (event.eventType === 'payment_intent.succeeded') {
      const updated = await this.table('invoice_autopay_attempts').where({ attempt_id: event.autopayAttemptId, status: 'processing' }).update({ status: 'succeeded',
        payment_intent_id: event.paymentIntentId, processed_at: this.knex.fn.now(), updated_at: this.knex.fn.now() });
      if (updated !== 1) return;
      await signalInvoiceAutopay(this.tenantId, attempt.invoice_id, 'paymentIntentSettled', { attemptId: attempt.attempt_id, status: 'succeeded' });
      return;
    }
    if (event.eventType === 'payment_intent.payment_failed') {
      const raw = event.payload as any;
      let intent = raw?.data?.object ?? {};
      if (await this.requiresCollectionVerification(attempt.invoice_id)) {
        const paymentIntentId = attempt.payment_intent_id ?? event.paymentIntentId;
        if (!paymentIntentId || (event.paymentIntentId && event.paymentIntentId !== paymentIntentId)) return;
        const current = await createStripePaymentProvider(this.tenantId)
          .retrieveAttemptPaymentIntent(attempt.attempt_id, paymentIntentId);
        if (current?.status !== 'requires_payment_method' && current?.status !== 'canceled') return;
        intent = current;
      }
      const error = intent.last_payment_error ?? {};
      await this.failAttempt(attempt, { status: error.code === 'authentication_required' ? 'requires_action' : 'failed',
        paymentIntentId: event.paymentIntentId ?? intent.id, failureCode: error.code, declineCode: error.decline_code, message: error.message });
      await signalInvoiceAutopay(this.tenantId, attempt.invoice_id, 'paymentIntentSettled', { attemptId: attempt.attempt_id, status: 'payment_failed' });
    }
  }

  private async verifyCollection(invoiceId: string, attemptId?: string, allowDirectCheckoutRecovery = false, conn = this.knex) {
    return resolveInvoiceCollectionOwner({
      tenantId: this.tenantId,
      invoiceId,
      purpose: 'autopay',
      knex: conn,
      failClosedOnDirectLookupError: true,
      directAutopay: { attemptId },
      allowDirectCheckoutRecovery,
    });
  }

  private async requiresCollectionVerification(invoiceId: string): Promise<boolean> {
    if (await isAlgaPayFlagEnabled({ tenantId: this.tenantId }) ||
        await hasPendingDirectCheckout(this.knex, this.tenantId, invoiceId, false) ||
        await hasGuardedActiveDirectCheckout(this.knex, this.tenantId, invoiceId, true)) return true;
    const { reason } = await resolveInvoiceCollectionOwner({
      tenantId: this.tenantId, invoiceId, purpose: 'autopay', knex: this.knex,
      failClosedOnDirectLookupError: true,
    });
    return reason === 'pinned-direct' || reason === 'provider-error' || reason === 'algapay-collection-conflict';
  }

  async prepareInvoiceAutopay(invoiceId: string): Promise<{ status: 'skip'; reason: string } | { attemptId: string; scheduledFor: string; processingStartedAt?: string }> {
    const resolution = await resolveInvoiceCollectionOwner({
      tenantId: this.tenantId, invoiceId, purpose: 'autopay', knex: this.knex, failClosedOnDirectLookupError: true,
    });
    const { owner, reason } = resolution;
    if (!ownerPermitsDirectAutopay(resolution) || isCollectionHold(reason)) {
      logger.info('[AutopayService] Skipping prepareInvoiceAutopay for non-direct owner', { tenantId: this.tenantId, invoiceId, owner });
      return { status: 'skip', reason: 'not_direct_owner' };
    }
    const invoice = await this.table('invoices').where({ invoice_id: invoiceId }).first();
    const open = await this.table('invoice_autopay_attempts').where({ invoice_id: invoiceId }).whereIn('status', ['scheduled', 'processing']).first();
    // Existing debits must stay visible to the settlement/reconciliation workflow.
    const verifyCollection = reason === 'pinned-direct' || await isAlgaPayFlagEnabled({ tenantId: this.tenantId });
    if (!verifyCollection && open?.status !== 'processing' &&
        await hasPendingDirectCheckout(this.knex, this.tenantId, invoiceId, false)) {
      return { status: 'skip', reason: 'not_direct_owner' };
    }
    const collection = verifyCollection && open?.status !== 'processing'
      ? await this.verifyCollection(invoiceId)
      : undefined;
    if (collection && collection.owner !== 'direct') {
      return { status: 'skip', reason: 'not_direct_owner' };
    }
    if (open) {
      if (!invoice) throw new Error(`Invoice ${invoiceId} not found`);
      if (open.status !== 'processing') return { attemptId: open.attempt_id, scheduledFor: new Date(open.scheduled_for).toISOString() };
      // Already claimed, perhaps early through "charge now". Ask Stripe now: waiting for the due date
      // would let a consent change cancel the attempt first.
      const processingStartedAt = new Date(open.updated_at).toISOString();
      return { attemptId: open.attempt_id, scheduledFor: processingStartedAt, processingStartedAt };
    }
    const verifiedRemainder = (collection?.verifiedBalanceDue ?? 0) > 0 &&
      invoice?.status === 'partially_applied' && Boolean(invoice.finalized_at);
    if (!invoice || (invoice.status !== 'sent' && !verifiedRemainder) || invoice.invoice_type === 'credit_note') {
      return { status: 'skip', reason: 'invoice_ineligible' };
    }
    if (await hasAlgaPayPendingPayment(this.knex, this.tenantId, invoiceId)) {
      return { status: 'skip', reason: 'algapay_payment_pending' };
    }
    const profileId = invoice.billing_profile_id ?? (await this.table('client_billing_profiles').where({ client_id: invoice.client_id, is_default: true }).first())?.billing_profile_id;
    if (!profileId) return { status: 'skip', reason: 'no_billing_profile' };
    const [config, enrollment, payments] = await Promise.all([
      this.table('payment_provider_configs').where({ provider_type: 'stripe', is_enabled: true }).first(),
      this.table('billing_profile_autopay').where({ billing_profile_id: profileId, is_enabled: true }).first(),
      this.table('invoice_payments').where({ invoice_id: invoiceId }).sum('amount as total').first(),
    ]);
    const settings = (config?.settings ?? {}) as Record<string, any>;
    if (settings.autopayEnabled !== true || !enrollment) return { status: 'skip', reason: 'not_enrolled' };
    const method = await this.table('payment_methods').where({ payment_method_id: enrollment.payment_method_id, billing_profile_id: profileId,
      provider_type: 'stripe', status: 'active', is_deleted: false }).first();
    if (!method?.external_payment_method_id || !method.external_customer_id) return { status: 'skip', reason: 'no_chargeable_method' };
    if (method.type === 'bank_account' && !supportsStripeAchCurrency(invoice.currency_code)) return { status: 'skip', reason: 'ach_usd_required' };
    if (method.type === 'bank_account' && await this.table('invoice_autopay_attempts')
      .where({ invoice_id: invoiceId, payment_method_id: method.payment_method_id, is_ach: true, status: 'failed' }).first('attempt_id')) {
      return { status: 'skip', reason: 'ach_failure_requires_review' };
    }
    const amount = collection?.verifiedBalanceDue ?? computeBalanceDue({ totalAmount: Number(invoice.total_amount), creditApplied: Number(invoice.credit_applied ?? 0), totalPaid: Number(payments?.total ?? 0) });
    const currency = String(invoice.currency_code ?? 'USD').toUpperCase();
    if (!shouldScheduleAutopay({ invoiceExists: true, finalized: true, creditNote: invoice.invoice_type === 'credit_note',
      tenantEnabled: settings.autopayEnabled === true, enrolled: !!enrollment, chargeableMethod: !!method?.external_payment_method_id && !!method?.external_customer_id,
      providerEnabled: !!config, balanceCents: amount, currencySupported: currency.length === 3 && createStripePaymentProvider(this.tenantId).capabilities().supportedCurrencies.includes(currency),
      hasOpenAttempt: !!open })) {
      return { status: 'skip', reason: 'invoice_ineligible' };
    }
    const attemptId = uuidv4();
    const dueDate = settings.autopayChargeTiming === 'on_due_date' ? new Date(invoice.due_date ?? Date.now()) : new Date();
    await this.table('invoice_autopay_attempts').insert({ tenant: this.tenantId, attempt_id: attemptId, invoice_id: invoiceId, billing_profile_id: profileId,
      payment_method_id: method.payment_method_id, attempt_number: 1, scheduled_for: dueDate, status: 'scheduled', amount, currency,
      provider_type: 'stripe', payment_intent_id: null, idempotency_key: `autopay:${this.tenantId}:${invoiceId}:${attemptId}`,
      failure_code: null, failure_message: null, decline_code: null, created_at: this.knex.fn.now(), updated_at: this.knex.fn.now() });
    return { attemptId, scheduledFor: dueDate.toISOString() };
  }
  async executeAttempt(attemptId: string): Promise<{ status: 'succeeded' | 'processing' | 'failed' | 'requires_action' | 'cancelled'; reason?: 'invoice_settled' | 'no_balance' | 'no_chargeable_method' | 'not_direct_owner'; retryAt?: string | null; hard?: boolean; processingStartedAt?: string }> {
    let attempt = await this.table('invoice_autopay_attempts').where({ attempt_id: attemptId }).first();
    if (!attempt) throw new Error(`Auto-pay attempt ${attemptId} does not exist`);
    if (attempt.status === 'failed' || attempt.status === 'requires_action') return this.reconcileAttempt(attemptId);
    if (!['scheduled', 'processing'].includes(attempt.status)) return attempt.status === 'succeeded' ? { status: 'succeeded' } : { status: 'cancelled', reason: 'invoice_settled' };
    if (attempt.is_ach && attempt.status === 'processing') return this.executeAchAttempt(attempt);
    if (attempt.status === 'scheduled' && (await this.activeAttemptMethod(attempt))?.type === 'bank_account') {
      return this.executeAchAttempt(attempt);
    }
    const verifyCollection = await this.requiresCollectionVerification(attempt.invoice_id);
    let claimedHere = false;
    let submissionPossible = false;
    try {
      if (attempt.status === 'scheduled') {
        const claim = (conn: Knex) => tenantDb(conn, this.tenantId).table('invoice_autopay_attempts')
          .where({ attempt_id: attemptId, status: 'scheduled' })
          .update({ status: 'processing', updated_at: conn.fn.now() });
        const claimed = verifyCollection
          ? await this.knex.transaction(async (trx) => {
              // Credits and Checkout creation use the same invoice lock. The
              // committed processing state protects the interval through submission.
              await tenantDb(trx, this.tenantId).table('invoices')
                .where({ invoice_id: attempt.invoice_id }).forUpdate().first('invoice_id');
              return claim(trx);
            })
          : await claim(this.knex);
        claimedHere = claimed === 1;
        attempt = await this.table('invoice_autopay_attempts').where({ attempt_id: attemptId }).first();
        if (attempt?.is_ach) return this.executeAchAttempt(attempt);
        if (claimed !== 1 && attempt?.status !== 'processing') return this.outcomeForExistingAttempt(attemptId, attempt);
      }
      if (verifyCollection && !claimedHere) {
        // Reconcile the original debit even if its owner, balance or mandate changed.
        return { status: 'processing', processingStartedAt: new Date(attempt.updated_at).toISOString() };
      }
      const held = () => ({ status: 'processing' as const, processingStartedAt: new Date(attempt.updated_at).toISOString() });
      // Lookup before cancel. An attempt this call did not claim may already have charged the
      // card, and card rows carry no submission marker, so only Stripe can say what happened.
      let unchargedIntent: Stripe.PaymentIntent | undefined;
      if (!claimedHere) {
        let intent: Stripe.PaymentIntent | null;
        try {
          const stripe = createStripePaymentProvider(this.tenantId);
          intent = attempt.payment_intent_id
            ? await stripe.retrieveAttemptPaymentIntent(attemptId, attempt.payment_intent_id)
            : await stripe.retrieveAttemptPaymentIntent(attemptId);
        } catch (error) {
          logger.error('[AutopayService] Stripe intent lookup failed; attempt left processing', { tenantId: this.tenantId, attemptId, error });
          return held();
        }
        if (intent?.status === 'succeeded') {
          const paymentService = await PaymentService.create(this.tenantId);
          const landed = await paymentService.recordAutoPaySuccess({ invoiceId: attempt.invoice_id,
            amount: Number(intent.amount_received || intent.amount), currency: attempt.currency,
            paymentIntentId: intent.id, attemptId });
          if (!landed.success) throw new Error(landed.error ?? 'Unable to record auto-pay payment');
          await this.table('invoice_autopay_attempts').where({ attempt_id: attemptId, status: 'processing' }).update({ status: 'succeeded', payment_intent_id: intent.id, processed_at: this.knex.fn.now(), updated_at: this.knex.fn.now() });
          return { status: 'succeeded' };
        }
        if (intent && intent.status !== 'requires_payment_method' && intent.status !== 'canceled') return held();
        unchargedIntent = intent ?? undefined;
      }
      // A missing intent is not proof that nothing was charged.
      const cancel = async (reason: 'invoice_settled' | 'no_balance' | 'no_chargeable_method' | 'not_direct_owner') => {
        if (!claimedHere && !unchargedIntent) return held();
        await this.cancelAttempt(attemptId);
        return { status: 'cancelled' as const, reason };
      };
      const collection = verifyCollection
        ? await this.verifyCollection(attempt.invoice_id, attemptId, claimedHere)
        : await resolveInvoiceCollectionOwner({
            tenantId: this.tenantId, invoiceId: attempt.invoice_id, purpose: 'autopay', knex: this.knex,
            failClosedOnDirectLookupError: true,
          });
      const { owner, reason } = collection;
      const collectionBlocked = isCollectionHold(reason);
      if (collectionBlocked && !claimedHere) {
        return { status: 'processing', processingStartedAt: new Date(attempt.updated_at).toISOString() };
      }
      if (collectionBlocked || (verifyCollection ? owner !== 'direct' : !ownerPermitsDirectAutopay(collection))) {
        logger.info('[AutopayService] Cancelling direct auto-pay attempt for non-direct owner', { tenantId: this.tenantId, invoiceId: attempt.invoice_id, attemptId, owner });
        return await cancel('not_direct_owner');
      }
      const invoice = await this.table('invoices').where({ invoice_id: attempt.invoice_id }).first();
      if (!invoice) throw new Error(`Invoice ${attempt.invoice_id} not found`);
      if (['paid', 'cancelled', 'void'].includes(invoice.status)) return await cancel('invoice_settled');
      if (await hasAlgaPayPendingPayment(this.knex, this.tenantId, attempt.invoice_id)) return await cancel('invoice_settled');
      const config = await this.table('payment_provider_configs').where({ provider_type: 'stripe', is_enabled: true }).first();
      if (!config) throw new Error('Auto-pay is not configured for this tenant');
      const settings = (config?.settings ?? {}) as Record<string, any>;
      const enrollment = settings.autopayEnabled === true ? await this.table('billing_profile_autopay').where({ billing_profile_id: attempt.billing_profile_id, is_enabled: true }).first() : null;
      const method = enrollment ? await this.table('payment_methods').where({ payment_method_id: enrollment.payment_method_id, billing_profile_id: attempt.billing_profile_id, is_deleted: false, status: 'active' }).first() : null;
      if (!method?.external_payment_method_id || !method.external_customer_id) return await cancel('no_chargeable_method');
      // A profile change raced the card claim. No bank debit may use the card path.
      if (method.type === 'bank_account') return await cancel('no_chargeable_method');
      // A declined intent belongs to the card already on the row, not the one enrolled now.
      if (!unchargedIntent) {
        await this.table('invoice_autopay_attempts').where({ attempt_id: attemptId, status: 'processing' }).update({ payment_method_id: method.payment_method_id });
        attempt.payment_method_id = method.payment_method_id;
      }
      const payments = await this.table('invoice_payments').where({ invoice_id: attempt.invoice_id }).sum('amount as total').first();
      let amount = collection.verifiedBalanceDue ?? computeBalanceDue({ totalAmount: Number(invoice.total_amount), creditApplied: Number(invoice.credit_applied ?? 0), totalPaid: Number(payments?.total ?? 0) });
      if (amount <= 0) return await cancel('no_balance');
      const paymentService = await PaymentService.create(this.tenantId);
      // Retire live Checkout before attempting a saved-method debit.
      await paymentService.expireActiveLinksForInvoice(attempt.invoice_id, 'stale_balance');
      if (verifyCollection) {
        if (await hasDirectCheckoutExposure(this.knex, this.tenantId, attempt.invoice_id)) return await cancel('not_direct_owner');
      }
      if (unchargedIntent) {
        return await this.failAttempt(attempt, { status: 'failed', paymentIntentId: unchargedIntent.id,
          failureCode: unchargedIntent.last_payment_error?.code, declineCode: unchargedIntent.last_payment_error?.decline_code,
          message: unchargedIntent.last_payment_error?.message });
      }
      // Stripe may have dropped the idempotency key by now, so a replay could charge twice.
      if (Date.now() - new Date(attempt.updated_at).getTime() >= 24 * 60 * 60 * 1000) return held();
      let result;
      const verifyBeforeSubmission = (): Promise<number | null> => this.knex.transaction(async (trx) => {
        const db = tenantDb(trx, this.tenantId);
        const latestInvoice = await db.table('invoices').where({ invoice_id: attempt.invoice_id }).forUpdate().first();
        if (await hasDirectCheckoutExposure(trx, this.tenantId, attempt.invoice_id)) return null;
        const current = await this.verifyCollection(attempt.invoice_id, attemptId, false, trx);
        if (current.owner !== 'direct' ||
            (current.verifiedBalanceDue === undefined && collection.verifiedBalanceDue !== undefined)) {
          return null;
        }
        let verifiedAmount = current.verifiedBalanceDue;
        if (verifiedAmount === undefined) {
          if (!latestInvoice?.finalized_at || latestInvoice.invoice_type === 'credit_note' ||
              ['draft', 'paid', 'cancelled', 'void'].includes(latestInvoice.status)) return null;
          const latestPayments = await db.table('invoice_payments').where({ invoice_id: attempt.invoice_id }).sum('amount as total').first();
          const currentAmount = computeVerifiedAlgaPayBalance(latestInvoice, latestPayments?.total);
          if (currentAmount !== amount) return null;
          verifiedAmount = currentAmount;
        }
        if (verifiedAmount <= 0) return null;
        const updated = await db.table('invoice_autopay_attempts')
          .where({ attempt_id: attemptId, status: 'processing' }).update({ amount: verifiedAmount });
        if (updated !== 1) return null;
        attempt.amount = verifiedAmount;
        amount = verifiedAmount;
        return verifiedAmount;
      });
      const request = {
        amount, currency: attempt.currency,
        customerId: method.external_customer_id, paymentMethodId: method.external_payment_method_id, invoiceId: attempt.invoice_id,
        clientId: invoice.client_id, billingProfileId: attempt.billing_profile_id, attemptId: attempt.attempt_id,
        idempotencyKey: attempt.idempotency_key, description: `Invoice ${invoice.invoice_number ?? attempt.invoice_id}`,
      };
      let provider: ReturnType<typeof createStripePaymentProvider> | undefined;
      try {
        provider = createStripePaymentProvider(this.tenantId);
        result = verifyCollection
          ? await provider.chargeSavedPaymentMethod(request, verifyBeforeSubmission)
          : await provider.chargeSavedPaymentMethod(request);
      } catch (error) {
        if (verifyCollection && (!provider || error instanceof StripeAutopayPreparationError)) throw error;
        submissionPossible = true;
        // Stripe may have accepted the request before the connection failed. Leave processing for intent lookup; never charge blindly.
        logger.error('[AutopayService] Stripe charge response was lost; attempt left processing for recovery', { tenantId: this.tenantId, attemptId: attempt.attempt_id, error });
        return { status: 'processing', processingStartedAt: new Date(attempt.updated_at).toISOString() };
      }
      if (!result) {
        await this.cancelAttempt(attemptId);
        const latest = await this.table('invoice_autopay_attempts').where({ attempt_id: attemptId }).first();
        return latest?.status === 'cancelled'
          ? { status: 'cancelled', reason: 'not_direct_owner' }
          : this.outcomeForExistingAttempt(attemptId, latest);
      }
      submissionPossible = true;
      if (result.status === 'succeeded') {
        if (verifyCollection) {
          await this.table('invoice_autopay_attempts').where({ attempt_id: attemptId, status: 'processing' })
            .update({ payment_intent_id: result.paymentIntentId });
        }
        const landed = await paymentService.recordAutoPaySuccess({ invoiceId: attempt.invoice_id, amount, currency: attempt.currency,
          paymentIntentId: result.paymentIntentId, attemptId: attempt.attempt_id });
        if (!landed.success) throw new Error(landed.error ?? 'Unable to record auto-pay payment');
        const updated = await this.table('invoice_autopay_attempts').where({ attempt_id: attempt.attempt_id, status: 'processing' }).update({ status: 'succeeded', payment_intent_id: result.paymentIntentId, processed_at: this.knex.fn.now(), updated_at: this.knex.fn.now() });
        if (updated !== 1) return this.outcomeForExistingAttempt(attemptId, await this.table('invoice_autopay_attempts').where({ attempt_id: attemptId }).first());
        return { status: 'succeeded' };
      }
      if (result.status === 'processing') {
        const updated = await this.table('invoice_autopay_attempts').where({ attempt_id: attempt.attempt_id, status: 'processing' }).update({ payment_intent_id: result.paymentIntentId });
        if (updated !== 1) return this.outcomeForExistingAttempt(attemptId, await this.table('invoice_autopay_attempts').where({ attempt_id: attemptId }).first());
        return { status: 'processing', processingStartedAt: new Date(attempt.updated_at).toISOString() };
      }
      return await this.failAttempt(attempt, result);
    } catch (error) {
      if (verifyCollection && claimedHere && !submissionPossible) {
        // The activity can retry the same attempt and verify collection again.
        await this.table('invoice_autopay_attempts')
          .where({ attempt_id: attemptId, status: 'processing', payment_intent_id: null, is_ach: false })
          .update({ status: 'scheduled', updated_at: this.knex.fn.now() });
      }
      throw error;
    }
  }

  private async activeAttemptMethod(attempt: any) {
    const enrollment = await this.table('billing_profile_autopay')
      .where({ billing_profile_id: attempt.billing_profile_id, is_enabled: true }).first('payment_method_id');
    if (!enrollment) return null;
    return this.table('payment_methods').where({ payment_method_id: enrollment.payment_method_id,
      billing_profile_id: attempt.billing_profile_id, provider_type: 'stripe', is_deleted: false, status: 'active' }).first();
  }

  private async executeAchAttempt(attempt: any): Promise<{ status: 'processing' | 'succeeded' | 'failed' | 'cancelled'; reason?: 'no_chargeable_method' | 'not_direct_owner' | 'invoice_settled'; retryAt?: null; hard?: boolean; processingStartedAt?: string }> {
    const pending = { status: 'processing' as const, processingStartedAt: new Date(attempt.updated_at).toISOString() };
    if (attempt.stripe_submission_started_at) return pending;
    const config = await this.table('payment_provider_configs').where({ provider_type: 'stripe', is_enabled: true }).first('settings');
    const method = await this.activeAttemptMethod(attempt);
    const profile = await this.table('client_billing_profiles').where({ billing_profile_id: attempt.billing_profile_id, is_active: true }).first();
    const provider = createStripePaymentProvider(this.tenantId);
    // Checkout holds are cleared below, so they are recoverable at this point.
    const checked = await this.verifyCollection(attempt.invoice_id, attempt.attempt_id, true);
    if (!ownerPermitsDirectAutopay(checked) || isCollectionHold(checked.reason)) {
      return this.abandonBankAttempt(attempt.attempt_id, 'not_direct_owner');
    }
    const eligible = (config?.settings as any)?.autopayEnabled === true
      && profile && method && await this.bankMethodIsChargeable(method, profile);
    if (!eligible) return this.abandonBankAttempt(attempt.attempt_id, 'no_chargeable_method');

    let failedOnAccount = false;
    const reserved = await withStripeCollectionLock(this.knex, this.tenantId, attempt.invoice_id, async (trx) => {
      const attempts = () => tenantDb(trx, this.tenantId).table('invoice_autopay_attempts');
      const row = await attempts().where({ attempt_id: attempt.attempt_id }).first();
      if (row?.status === 'processing') {
        if (!row.is_ach || row.stripe_submission_started_at) return false;
        if (row.payment_method_id === method.payment_method_id) return true;
        // The enrolled account changed after the reservation. No submission time means
        // Stripe never received this idempotency key, so the debit can move to the new account.
        failedOnAccount = !!await attempts().where({ invoice_id: attempt.invoice_id, payment_method_id: method.payment_method_id,
          is_ach: true, status: 'failed' }).first('attempt_id');
        if (failedOnAccount) return false;
        return await attempts().where({ attempt_id: attempt.attempt_id, status: 'processing', is_ach: true })
          .whereNull('stripe_submission_started_at').whereNot({ payment_method_id: method.payment_method_id })
          .update({ payment_method_id: method.payment_method_id }) === 1;
      }
      if (row?.status !== 'scheduled') return false;
      return await attempts().where({ attempt_id: attempt.attempt_id, status: 'scheduled' }).update({
        is_ach: true, status: 'processing', payment_method_id: method.payment_method_id, updated_at: trx.fn.now(),
      }) === 1;
    });
    // A failed debit on this account needs review; rebinding would repeat it automatically.
    if (failedOnAccount) return this.abandonBankAttempt(attempt.attempt_id, 'no_chargeable_method');
    if (!reserved) return this.outcomeForExistingAttempt(attempt.attempt_id, await this.table('invoice_autopay_attempts').where({ attempt_id: attempt.attempt_id }).first());

    // Checkout creation serializes with the reservation. A Stripe session
    // that won the race must close or land in AR before a debit can be sent.
    const payments = await PaymentService.create(this.tenantId);
    if (!await payments.clearCheckoutBeforeAch(attempt.invoice_id)) {
      return this.abandonBankAttempt(attempt.attempt_id, 'not_direct_owner');
    }
    let held = false;
    const submission = await withStripeCollectionLock(this.knex, this.tenantId, attempt.invoice_id, async (trx) => {
      const db = tenantDb(trx, this.tenantId);
      const invoice = await db.table('invoices').where({ invoice_id: attempt.invoice_id }).first();
      if (!invoice || !['sent', 'partially_applied'].includes(invoice.status)
        || invoice.invoice_type === 'credit_note' || !supportsStripeAchCurrency(invoice.currency_code)
        || await hasAlgaPayPendingPayment(trx, this.tenantId, attempt.invoice_id)) return null;
      const billingProfile = await db.table('client_billing_profiles').where({ billing_profile_id: attempt.billing_profile_id,
        client_id: invoice.client_id, is_active: true }).first();
      const billingClient = await db.table('clients').where({ client_id: invoice.client_id }).first('default_currency_code');
      if (!billingProfile || (invoice.billing_profile_id && invoice.billing_profile_id !== attempt.billing_profile_id)
        || !supportsStripeAchCurrency(billingProfile.currency_code ?? billingClient?.default_currency_code ?? process.env.DEFAULT_CURRENCY)) return null;
      const current = await db.table('billing_profile_autopay').where({ billing_profile_id: attempt.billing_profile_id,
        is_enabled: true, payment_method_id: method.payment_method_id }).first();
      const currentMethod = await db.table('payment_methods').where({ payment_method_id: method.payment_method_id,
        stripe_mandate_id: method.stripe_mandate_id, is_deleted: false, status: 'active' }).first();
      if (!current || !currentMethod) return null;
      // Holds and Checkout exposure may have appeared since the reservation.
      if (await hasDirectCheckoutExposure(trx, this.tenantId, attempt.invoice_id)) { held = true; return null; }
      const collection = await this.verifyCollection(attempt.invoice_id, attempt.attempt_id, false, trx);
      if (!ownerPermitsDirectAutopay(collection) || isCollectionHold(collection.reason)) { held = true; return null; }
      const paid = await db.table('invoice_payments').where({ invoice_id: attempt.invoice_id }).sum('amount as total').first();
      const amount = collection.verifiedBalanceDue
        ?? computeBalanceDue({ totalAmount: Number(invoice.total_amount), creditApplied: Number(invoice.credit_applied ?? 0), totalPaid: Number(paid?.total ?? 0) });
      if (amount <= 0) return null;
      // Another worker may have rebound the attempt; only charge the account the row names.
      const claimed = await db.table('invoice_autopay_attempts').where({ attempt_id: attempt.attempt_id, status: 'processing', is_ach: true,
        payment_method_id: method.payment_method_id })
        .whereNull('stripe_submission_started_at').update({ stripe_submission_started_at: trx.fn.now(), amount, currency: invoice.currency_code.toUpperCase() });
      return claimed === 1 ? { invoice, amount } : null;
    });
    if (!submission) return this.abandonBankAttempt(attempt.attempt_id, held ? 'not_direct_owner' : 'invoice_settled');
    let result;
    try {
      result = await provider.chargeSavedPaymentMethod({
        amount: submission.amount, currency: submission.invoice.currency_code, customerId: method.external_customer_id,
        paymentMethodId: method.external_payment_method_id, achMandateId: method.stripe_mandate_id, invoiceId: attempt.invoice_id,
        clientId: submission.invoice.client_id, billingProfileId: attempt.billing_profile_id, attemptId: attempt.attempt_id,
        idempotencyKey: attempt.idempotency_key, description: `Invoice ${submission.invoice.invoice_number ?? attempt.invoice_id}`,
      });
    } catch (error) {
      const rejected = definitiveStripeAchRejection(error);
      if (rejected) {
        await this.rejectAchSubmission(attempt.attempt_id, rejected);
        return this.outcomeForExistingAttempt(attempt.attempt_id, await this.table('invoice_autopay_attempts').where({ attempt_id: attempt.attempt_id }).first());
      }
      logger.warn('[AutopayService] Bank debit submission requires reconciliation', { tenantId: this.tenantId, attemptId: attempt.attempt_id });
      return pending;
    }
    if (!result.paymentIntentId) return pending;
    await this.table('invoice_autopay_attempts').where({ attempt_id: attempt.attempt_id, status: 'processing', is_ach: true })
      .whereNull('payment_intent_id').update({ payment_intent_id: result.paymentIntentId });
    await this.applyAchIntent(await provider.getAutopayIntent(result.paymentIntentId));
    return this.outcomeForExistingAttempt(attempt.attempt_id, await this.table('invoice_autopay_attempts').where({ attempt_id: attempt.attempt_id }).first());
  }

  /** Cancels an unsubmitted bank debit. A submitted one keeps its real outcome. */
  private async abandonBankAttempt(attemptId: string, reason: 'no_chargeable_method' | 'not_direct_owner' | 'invoice_settled') {
    await this.table('invoice_autopay_attempts').where({ attempt_id: attemptId }).whereNull('stripe_submission_started_at')
      .where((q) => q.where({ status: 'scheduled' }).orWhere({ status: 'processing', is_ach: true }))
      .update({ status: 'cancelled', processed_at: this.knex.fn.now(), updated_at: this.knex.fn.now() });
    const current = await this.table('invoice_autopay_attempts').where({ attempt_id: attemptId }).first();
    return current?.status === 'cancelled'
      ? { status: 'cancelled' as const, reason }
      : this.outcomeForExistingAttempt(attemptId, current);
  }

  async handleAchWebhook(event: PaymentWebhookEvent) {
    const object = (event.payload as Stripe.Event).data.object;
    const provider = createStripePaymentProvider(this.tenantId);
    let charge: Stripe.Charge | undefined;
    let disputeReason: string | undefined;
    let intentId = event.paymentIntentId;
    if (event.eventType === 'charge.failed') {
      charge = object as Stripe.Charge;
      intentId = stripeObjectId(charge.payment_intent) ?? undefined;
    }
    if (event.eventType === 'charge.dispute.created' || event.eventType === 'charge.dispute.closed') {
      const dispute = object as Stripe.Dispute;
      const chargeId = stripeObjectId(dispute.charge);
      const disputeIntentId = stripeObjectId(dispute.payment_intent);
      // ACH dispute types are absent from the pinned SDK's Dispute union.
      // The dedicated Stripe Charge field is authoritative for the payment type.
      if (!chargeId || !disputeIntentId || dispute.payment_method_details?.type === 'card' || dispute.status.startsWith('warning_')
          || (event.eventType === 'charge.dispute.closed' && dispute.status !== 'lost')) {
        return { success: true, paymentRecorded: false };
      }
      const linkedAttempt = await this.table('invoice_autopay_attempts').where({ is_ach: true, payment_intent_id: disputeIntentId }).first('attempt_id');
      if (!linkedAttempt) {
        const disputedIntent = await provider.getAutopayIntent(disputeIntentId);
        if (!disputedIntent.payment_method_types.includes('us_bank_account') || disputedIntent.metadata.tenant_id !== this.tenantId
          || !disputedIntent.metadata.autopay_attempt_id) return { success: true, paymentRecorded: false };
      }
      charge = await provider.getAutopayCharge(chargeId);
      intentId = stripeObjectId(charge.payment_intent) ?? undefined;
      disputeReason = dispute.reason;
    }
    if (!intentId) return { success: true, paymentRecorded: false };
    const intent = await provider.getAutopayIntent(intentId);
    if (charge && (charge.payment_method_details?.type !== 'us_bank_account'
        || stripeObjectId(intent.latest_charge) !== charge.id)) return { success: true, paymentRecorded: false };
    const result = await this.applyAchIntent(intent, charge, disputeReason);
    return { success: true, paymentRecorded: !!result?.paymentRecorded, paymentId: result?.paymentId, invoiceId: result?.invoiceId };
  }

  private async rejectAchSubmission(attemptId: string, rawCode: string): Promise<void> {
    await this.knex.transaction(async (trx) => {
      const db = tenantDb(trx, this.tenantId);
      const filter = { attempt_id: attemptId, status: 'processing', is_ach: true };
      const attempt = await db.table('invoice_autopay_attempts').where(filter)
        .whereNull('payment_intent_id').whereNotNull('stripe_submission_started_at').forUpdate().first();
      if (!attempt) return;
      const failure = stripeAchRejection(rawCode);
      if (failure.park) await this.parkAchMethodPermanently(trx, attempt.payment_method_id);
      await db.table('invoice_autopay_attempts').where(filter).update({
        status: 'failed', failure_code: failure.code, failure_message: failure.message, decline_code: rawCode,
        ach_effects: stripeAchFailureEffects(new Date().toISOString(), false), ach_work_after: null,
        ach_review_at: null, processed_at: trx.fn.now(), updated_at: trx.fn.now(),
      });
    });
    await flushStripeAchEffects(this.knex, this.tenantId, attemptId);
  }

  private async parkAchMethodPermanently(trx: Knex.Transaction, paymentMethodId: string): Promise<void> {
    // Supersede a provisional park even if another attempt already disabled the method.
    // Advance the timestamp even when both writes happen within the same millisecond.
    await tenantDb(trx, this.tenantId).table('payment_methods')
      .where({ payment_method_id: paymentMethodId, is_deleted: false })
      .whereIn('status', ['active', 'requires_update'])
      .update({
        status: 'requires_update',
        is_default: false,
        updated_at: trx.raw("greatest(now(), updated_at + interval '1 millisecond')"),
      });
  }

  private async applyAchIntent(intent: Stripe.PaymentIntent, charge?: Stripe.Charge, disputeReason?: string) {
    const attemptId = intent.metadata?.autopay_attempt_id;
    if (!attemptId || intent.metadata.tenant_id !== this.tenantId || !intent.payment_method_types.includes('us_bank_account')) return;
    const appliedRefunds: PaymentWebhookEvent[] = [];
    const paymentService = intent.status === 'succeeded' ? await PaymentService.create(this.tenantId) : null;
    const outcome = await this.knex.transaction(async (trx): Promise<{
      transition: AchTransition; invoiceId?: string; paymentId?: string; paymentRecorded?: boolean;
    }> => {
      const db = tenantDb(trx, this.tenantId);
      const filter = { attempt_id: attemptId, is_ach: true };
      const attempt = await db.table('invoice_autopay_attempts').where(filter).forUpdate().first();
      if (!attempt || !attempt.stripe_submission_started_at
        || (attempt.payment_intent_id && attempt.payment_intent_id !== intent.id)
        || attempt.invoice_id !== intent.metadata.invoice_id || attempt.billing_profile_id !== intent.metadata.billing_profile_id) {
        return { transition: 'unchanged' };
      }
      const method = await db.table('payment_methods').where({ payment_method_id: attempt.payment_method_id }).first();
      const customer = stripeObjectId(intent.customer);
      const paymentMethod = stripeObjectId(intent.payment_method ?? charge?.payment_method ?? intent.last_payment_error?.payment_method);
      if (!method || customer !== method.external_customer_id
        || (paymentMethod && paymentMethod !== method.external_payment_method_id)
        || (!paymentMethod && intent.status !== 'canceled' && intent.status !== 'requires_payment_method')
        || !supportsStripeAchCurrency(intent.currency) || Number(attempt.amount) !== intent.amount) {
        throw new Error('Stripe debit does not match its authorized auto-pay attempt');
      }
      const update = (fields: Record<string, unknown>) => db.table('invoice_autopay_attempts').where(filter)
        .update({ ...fields, payment_intent_id: intent.id, updated_at: trx.fn.now() });
      const occurredAt = new Date().toISOString();
      const effects: StripeAchEffects = { ...attempt.ach_effects };
      const failed = !!charge || intent.status === 'requires_payment_method' || intent.status === 'canceled' || intent.status === 'requires_action';
      if (failed) {
        const incoming = betterStripeAchFailureCode(stripeAchFailureCode(intent, charge), disputeReason);
        const rawCode = betterStripeAchFailureCode(attempt.decline_code, incoming);
        const failure = classifyStripeAchFailure(rawCode);
        const original = await db.table('invoice_payments').where({ invoice_id: attempt.invoice_id, reference_number: intent.id, payment_method: 'stripe' })
          .where('amount', '>', 0).first();
        const returned = !!original || !!disputeReason || (!!charge && intent.status === 'succeeded') || !!attempt.ach_returned_at;
        const newReturn = returned && !attempt.ach_returned_at;
        const newFailure = attempt.status === 'processing';
        const improved = rawCode !== attempt.decline_code;
        if (!newFailure && !newReturn && !(attempt.status === 'failed' && improved)) return { transition: 'unchanged' };
        if (newReturn) {
          // The ledger keeps the payment and its reversal. Pending success effects are now stale.
          delete effects.settled;
          delete effects.applied;
        }
        if (newReturn && original) {
          // Serialize the return amount with other AR writers before reading refunds.
          await db.table('invoices').where({ invoice_id: attempt.invoice_id }).forUpdate().first('invoice_id');
          const refunds = await db.table('invoice_payments').where({ invoice_id: attempt.invoice_id,
            reference_number: intent.id, payment_method: 'stripe_refund' }).where('amount', '<', 0).sum('amount as total').first();
          const amount = Math.max(0, Number(original.amount) + Number(refunds?.total ?? 0));
          if (amount > 0) {
            const result = await reverseExternalPayment(trx, this.tenantId, {
              invoiceId: attempt.invoice_id, amount, provider: 'stripe',
              referenceNumber: reversalReferenceFor(original.payment_id), reversedPaymentRowId: original.payment_id,
              notes: 'Stripe ACH debit returned', transactionMetadata: { stripe_payment_intent_id: intent.id, reason: failure.code },
            });
            if (!result.success) throw new Error(result.error ?? 'Could not reverse Stripe ACH debit');
            if (result.paymentRecorded || result.paymentId) {
              effects.reversed = { kind: 'reversed', occurredAt, paymentId: original.payment_id, amount };
            }
          }
        }

        // A later bank code can refine a generic failure. Undo only the park
        // written by this attempt, never a later update from a different event.
        let parkedAt = attempt.ach_parked_method_at;
        if (failure.park && (!attempt.ach_returned_at || improved)) {
          if (failure.code === 'ach_return_review') {
            const now = new Date();
            const parked = await db.table('payment_methods')
              .where({ payment_method_id: method.payment_method_id, status: 'active', is_deleted: false })
              .update({ status: 'requires_update', is_default: false, updated_at: now });
            if (parked) parkedAt = now;
          } else {
            await this.parkAchMethodPermanently(trx, method.payment_method_id);
            parkedAt = null;
          }
        } else if (!failure.park && parkedAt) {
          await db.table('payment_methods').where({ payment_method_id: method.payment_method_id, status: 'requires_update',
            is_deleted: false, updated_at: parkedAt }).update({ status: 'active', updated_at: trx.fn.now() });
          parkedAt = null;
        }
        if (newFailure || newReturn) Object.assign(effects, stripeAchFailureEffects(occurredAt, returned));
        await update({ status: 'failed', failure_code: failure.code, failure_message: failure.message, decline_code: rawCode,
          ach_parked_method_at: parkedAt, ach_returned_at: attempt.ach_returned_at ?? (returned ? trx.fn.now() : null),
          ach_effects: effects, ach_work_after: null, ach_review_at: newFailure ? null : attempt.ach_review_at, processed_at: trx.fn.now() });
        return { transition: newReturn ? 'returned' : newFailure ? 'failed' : 'unchanged', invoiceId: attempt.invoice_id };
      }
      if (attempt.status !== 'processing') return { transition: 'unchanged' };
      if (intent.status === 'succeeded') {
        if (intent.amount_received !== Number(attempt.amount)) throw new Error('Stripe ACH settlement amount differs from the debit');
        const result = await recordExternalPayment(trx, this.tenantId, {
          invoiceId: attempt.invoice_id, amount: intent.amount_received, currency: intent.currency,
          provider: 'stripe', referenceNumber: intent.id, gatewayTransactionId: intent.id, source: 'online_payment',
          dedupeByReference: true, deferPostCommitEffects: true,
          applyPendingOffsets: async (offsetTrx: Knex.Transaction) => {
            appliedRefunds.push(...await paymentService!.applyPendingStripeRefunds(offsetTrx, attempt.invoice_id, intent.id));
          },
          // Refund posting matches the refund currency against what was recorded here.
          notes: 'Stripe ACH auto-pay', paymentMetadata: { currency: intent.currency.toUpperCase() },
          transactionMetadata: { payment_provider: 'stripe', stripe_payment_intent_id: intent.id },
        });
        if (!result.success || !result.paymentId) throw new Error(result.error ?? 'Could not apply Stripe ACH debit');
        if (result.postCommitEffects) {
          effects.settled = { kind: 'settled', occurredAt, payment: result.postCommitEffects };
        } else if (result.alreadyRecorded) {
          // Recover an attempt whose accounting landed before this outbox was introduced.
          const invoice = await db.table('invoices').where({ invoice_id: attempt.invoice_id }).first();
          const totalPaid = Number(result.totalPaid ?? 0);
          effects.settled = { kind: 'settled', occurredAt, payment: {
            invoiceId: attempt.invoice_id, paymentId: result.paymentId, clientId: invoice.client_id,
            amount: intent.amount_received, currency: attempt.currency, provider: 'stripe', source: 'online_payment',
            referenceNumber: intent.id, gatewayTransactionId: intent.id, newStatus: invoice.status, totalPaid,
            balanceDue: computeBalanceDue({ totalAmount: Number(invoice.total_amount), creditApplied: Number(invoice.credit_applied ?? 0), totalPaid }),
          } };
        }
        effects.applied = { kind: 'applied', occurredAt, paymentId: result.paymentId };
        await update({ status: 'succeeded', ach_effects: effects, ach_work_after: null, ach_review_at: null, failure_message: null, processed_at: trx.fn.now() });
        return { transition: 'succeeded', invoiceId: attempt.invoice_id, paymentId: result.paymentId, paymentRecorded: result.paymentRecorded };
      }
      if (!attempt.payment_intent_id) await update({ ach_review_at: null, failure_message: null });
      return { transition: 'processing' };
    });
    for (const refund of appliedRefunds) await paymentService!.processWebhookEvent(refund);
    await flushStripeAchEffects(this.knex, this.tenantId, attemptId);
    if (outcome.invoiceId && ['succeeded', 'failed', 'returned'].includes(outcome.transition)) {
      await signalInvoiceAutopay(this.tenantId, outcome.invoiceId, 'paymentIntentSettled',
        { attemptId, status: outcome.transition === 'succeeded' ? 'succeeded' : 'payment_failed' });
    }
    return outcome;
  }

  /** Hourly recovery runs independently of the invoice workflow and never submits a debit. */
  async reconcileStripeAchWork(): Promise<void> {
    const due = () => this.table('invoice_autopay_attempts').where({ is_ach: true })
      .where((q) => q.where({ status: 'processing' }).whereNotNull('stripe_submission_started_at').orWhereRaw("ach_effects <> '{}'::jsonb"))
      .where((q) => q.whereNull('ach_work_after').orWhere('ach_work_after', '<=', this.knex.fn.now()));
    const attempts = await due().orderByRaw('ach_work_after ASC NULLS FIRST').orderBy('attempt_id').limit(100)
      .select('attempt_id', 'status', 'stripe_submission_started_at');
    for (const attempt of attempts) {
      const claimed = await due().where({ attempt_id: attempt.attempt_id })
        .update({ ach_work_after: this.knex.raw("now() + interval '1 hour'") });
      if (!claimed) continue;
      try {
        if (attempt.status === 'processing' && attempt.stripe_submission_started_at) await this.reconcileAttempt(attempt.attempt_id, true);
        else await flushStripeAchEffects(this.knex, this.tenantId, attempt.attempt_id);
      } catch (error) {
        // Code and name only: Stripe and database messages can carry payment details.
        const { code, name } = (error ?? {}) as { code?: unknown; name?: unknown };
        logger.warn('[Stripe ACH] Reconciliation will retry', { tenantId: this.tenantId, attemptId: attempt.attempt_id, errorCode: code, errorName: name });
      }
    }
  }

  async evaluateEnrollmentForInvoice(attemptId: string): Promise<{ status: 'disabled' | 'none' | 'unchanged' | 'changed'; paymentMethodId?: string }> {
    const attempt = await this.table('invoice_autopay_attempts').where({ attempt_id: attemptId }).first();
    if (!attempt) throw new Error(`Auto-pay attempt ${attemptId} does not exist`);
    const config = await this.table('payment_provider_configs').where({ provider_type: 'stripe', is_enabled: true }).first();
    if ((config?.settings as any)?.autopayEnabled !== true) return { status: 'disabled' };
    const enrollment = await this.table('billing_profile_autopay').where({ billing_profile_id: attempt.billing_profile_id, is_enabled: true }).first();
    if (!enrollment) return { status: 'none' };
    const method = await this.table('payment_methods').where({ payment_method_id: enrollment.payment_method_id, billing_profile_id: attempt.billing_profile_id, is_deleted: false, status: 'active' }).first();
    if (!method?.external_payment_method_id || !method.external_customer_id) return { status: 'none' };
    if (method.type === 'bank_account') {
      const profile = await this.table('client_billing_profiles').where({ billing_profile_id: attempt.billing_profile_id, is_active: true }).first();
      if (!profile || !await this.bankMethodIsChargeable(method, profile)) return { status: 'none' };
    }
    return method.payment_method_id === attempt.payment_method_id ? { status: 'unchanged' } : { status: 'changed', paymentMethodId: method.payment_method_id };
  }

  async createRetryAttempt(previousAttemptId: string, retryAtIso: string): Promise<{ attemptId: string; scheduledFor: string } | { status: 'skip' }> {
    const previous = await this.table('invoice_autopay_attempts').where({ attempt_id: previousAttemptId }).first();
    if (!previous) throw new Error(`Auto-pay attempt ${previousAttemptId} does not exist`);
    if (previous.is_ach && previous.status !== 'scheduled') throw new Error('Stripe bank debits require review before collecting again');
    const existingRetry = await this.table('invoice_autopay_attempts').where({ invoice_id: previous.invoice_id,
      attempt_number: Number(previous.attempt_number) + 1 }).whereIn('status', ['scheduled', 'processing']).first();
    if (existingRetry) return { attemptId: existingRetry.attempt_id, scheduledFor: new Date(existingRetry.scheduled_for).toISOString() };
    const collection = await this.requiresCollectionVerification(previous.invoice_id)
      ? await this.verifyCollection(previous.invoice_id)
      : undefined;
    if (collection && collection.owner !== 'direct') return { status: 'skip' };
    await this.table('invoice_autopay_attempts').where({ attempt_id: previousAttemptId }).whereIn('status', ['scheduled', 'failed', 'requires_action']).update({ status: 'cancelled', processed_at: this.knex.fn.now(), updated_at: this.knex.fn.now() });
    const id = uuidv4();
    await this.table('invoice_autopay_attempts').insert({ tenant: this.tenantId, attempt_id: id, invoice_id: previous.invoice_id,
      billing_profile_id: previous.billing_profile_id, payment_method_id: previous.payment_method_id, attempt_number: Number(previous.attempt_number) + 1,
      scheduled_for: new Date(retryAtIso), status: 'scheduled', amount: collection?.verifiedBalanceDue ?? previous.amount, currency: previous.currency,
      provider_type: previous.provider_type, payment_intent_id: null, idempotency_key: `autopay:${this.tenantId}:${previous.invoice_id}:${id}`,
      failure_code: null, failure_message: null, decline_code: null, created_at: this.knex.fn.now(), updated_at: this.knex.fn.now() });
    return { attemptId: id, scheduledFor: retryAtIso };
  }

  async reconcileAttempt(attemptId: string, noIntentFound = false): Promise<any> {
    const attempt = await this.table('invoice_autopay_attempts').where({ attempt_id: attemptId }).first();
    if (!attempt) throw new Error(`Auto-pay attempt ${attemptId} does not exist`);
    if (attempt.is_ach) {
      if (attempt.status === 'succeeded') return { status: 'succeeded' };
      if (attempt.status === 'failed') return { status: 'failed', retryAt: null, hard: false };
      if (attempt.status !== 'processing') return { status: 'cancelled' };
      if (!attempt.stripe_submission_started_at) return this.executeAchAttempt(attempt);
      if (!attempt.payment_intent_id && Date.now() - new Date(attempt.stripe_submission_started_at).getTime() >= 24 * 60 * 60 * 1000) {
        await this.table('invoice_autopay_attempts').where({ attempt_id: attemptId, status: 'processing' })
          .whereNull('payment_intent_id').whereNull('ach_review_at').update({
            ach_review_at: this.knex.fn.now(),
            failure_message: 'Stripe has not confirmed this bank debit. Review the request in Stripe Workbench before accepting another payment.',
          });
      }
      const provider = createStripePaymentProvider(this.tenantId);
      const intent = attempt.payment_intent_id ? await provider.getAutopayIntent(attempt.payment_intent_id) : await provider.retrieveAchAttemptPaymentIntent(attemptId);
      if (intent) {
        const failed = ['requires_payment_method', 'canceled', 'requires_action'].includes(intent.status);
        const chargeId = failed ? stripeObjectId(intent.latest_charge) : null;
        const charge = chargeId ? await provider.getAutopayCharge(chargeId).catch(() => {
          logger.warn('[Stripe ACH] Could not load additional bank failure details', { tenantId: this.tenantId, attemptId });
          return undefined;
        }) : undefined;
        await this.applyAchIntent(intent, charge?.payment_method_details?.type === 'us_bank_account' && charge.status === 'failed' ? charge : undefined);
      }
      const current = await this.table('invoice_autopay_attempts').where({ attempt_id: attemptId }).first();
      if (current.status === 'succeeded') return { status: 'succeeded' };
      if (current.status === 'failed') return { status: 'failed', retryAt: null, hard: false };
      return { status: noIntentFound ? 'processing' : 'unresolved', durablePending: true, processingStartedAt: new Date(current.updated_at).toISOString() };
    }
    if (attempt.status === 'failed' || attempt.status === 'requires_action') {
      const config = await this.table('payment_provider_configs').where({ provider_type: 'stripe', is_enabled: true }).first();
      const retryDays: number[] = Array.isArray(config?.settings?.autopayRetryDays) ? config.settings.autopayRetryDays : [3, 5, 7];
      const classification = classifyAutopayFailure(attempt.failure_code, attempt.decline_code, Number(attempt.attempt_number), retryDays.length);
      const nextRetryAt = retryAt(new Date(), retryDays, Number(attempt.attempt_number));
      return { status: attempt.status, retryAt: classification.retryable && !classification.hardDecline ? nextRetryAt?.toISOString() ?? null : null, hard: classification.hardDecline };
    }
    const verifyCollection = await this.requiresCollectionVerification(attempt.invoice_id);
    const stripe = createStripePaymentProvider(this.tenantId);
    const intent = verifyCollection && attempt.payment_intent_id
      ? await stripe.retrieveAttemptPaymentIntent(attemptId, attempt.payment_intent_id)
      : await stripe.retrieveAttemptPaymentIntent(attemptId);
    if (!intent) {
      if (!noIntentFound || verifyCollection) return { status: 'unresolved', processingStartedAt: new Date(attempt.updated_at).toISOString() };
      return this.failAttempt(attempt, { status: 'failed', failureCode: 'no_intent_found', message: 'No Stripe payment intent was found after 72 hours' });
    }
    if (intent.status === 'succeeded') {
      const paymentService = await PaymentService.create(this.tenantId);
      const landed = await paymentService.recordAutoPaySuccess({
        invoiceId: attempt.invoice_id, amount: Number(intent.amount_received || intent.amount),
        currency: attempt.currency, paymentIntentId: intent.id, attemptId,
      });
      if (!landed.success && verifyCollection) {
        throw new Error(landed.error ?? 'Unable to record auto-pay payment');
      }
      await this.table('invoice_autopay_attempts').where({ attempt_id: attemptId, status: 'processing' }).update({ status: 'succeeded', payment_intent_id: intent.id, processed_at: this.knex.fn.now(), updated_at: this.knex.fn.now() });
      return { status: 'succeeded' };
    }
    if (intent.status === 'requires_payment_method' || intent.status === 'canceled') {
      return this.failAttempt(attempt, { status: 'failed', paymentIntentId: intent.id, failureCode: intent.last_payment_error?.code, declineCode: intent.last_payment_error?.decline_code, message: intent.last_payment_error?.message });
    }
    // The 72-hour limit is for a missing intent. This one can still take the money, so fail the workflow
    // instead of cancelling and sending a pay link. The hourly job starts it again and asks Stripe again.
    if (noIntentFound) throw new Error(`Stripe intent ${intent.id} is still ${intent.status} for auto-pay attempt ${attemptId}`);
    return { status: 'unresolved', processingStartedAt: new Date(attempt.updated_at).toISOString() };
  }

  async finishAutopayWithFallback(invoiceId: string, attemptId: string | undefined, reason: string): Promise<void> {
    const attempt = attemptId ? await this.table('invoice_autopay_attempts').where({ attempt_id: attemptId }).first() : null;
    if (attempt?.is_ach && attempt.stripe_submission_started_at) return; // Submitted ACH uses the durable effects.
    const verifyCollection = await this.requiresCollectionVerification(invoiceId);
    if (verifyCollection && await getAlgaPayDelegationPromptSuppression(this.knex, this.tenantId, invoiceId)) return;
    if (attemptId) await this.table('invoice_autopay_attempts').where({ attempt_id: attemptId })
      .where((q) => {
        q.where({ status: 'scheduled' });
        // A guarded processing debit stays held. A submitted bank debit is never cancelled.
        if (!verifyCollection) q.orWhere({ status: 'processing', is_ach: false });
      })
      .update({ status: 'cancelled', processed_at: this.knex.fn.now(), updated_at: this.knex.fn.now() });
    const invoice = await this.table('invoices').where({ invoice_id: invoiceId }).first();
    if (!invoice) return;
    const payments = await this.table('invoice_payments').where({ invoice_id: invoiceId }).sum('amount as total').first();
    const balanceDue = computeBalanceDue({ totalAmount: Number(invoice.total_amount), creditApplied: Number(invoice.credit_applied ?? 0), totalPaid: Number(payments?.total ?? 0) });
    if (!['sent', 'partially_applied'].includes(invoice.status) || balanceDue <= 0) return;
    const notice = reason === 'ach_returned' ? 'Your bank returned the auto-pay debit.'
      : reason === 'ach_failed' ? 'Your bank auto-pay debit could not be completed.' : 'We could not complete auto-pay.';
    const remediation = attempt?.is_ach ? String(attempt.failure_message ?? '') : '';
    const paymentService = await PaymentService.create(this.tenantId);
    const recipient = await resolveInvoiceBillingRecipient({ knexOrTrx: this.knex, tenantId: this.tenantId, clientId: invoice.client_id });
    if (recipient.recipientEmail) {
      // Durable signed /pay/<token> link: the Checkout Session is minted on click, never ahead of time,
      // and the email never carries a (24h) provider session URL.
      const settings = await paymentService.getPaymentSettings();
      const lifetimeHours = settings?.paymentLinkExpirationHours ?? PAYMENT_LINK_EXPIRATION_MAX_HOURS;
      const payUrl = await buildDurablePaymentUrl(this.tenantId, invoiceId, lifetimeHours)
        ?? await buildPortalInvoiceUrl(this.tenantId, invoiceId);
      if (payUrl) {
        const emailService = await getSystemEmailService();
        // LEVERAGE: pattern html-escape-url — inline HTML attribute escaping, also written elsewhere in billing emails
        const safeUrl = payUrl.replaceAll('&', '&amp;').replaceAll('"', '&quot;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
        await emailService.sendEmail({ to: recipient.recipientEmail, tenantId: this.tenantId, entityType: 'invoice', entityId: invoiceId,
          subject: `Payment needed for invoice ${invoice.invoice_number ?? ''}`.trim(),
          html: `<p>${notice} ${remediation}</p><p><a href="${safeUrl}">Pay invoice</a></p>`,
          text: `${notice} ${remediation} Pay here: ${payUrl}` });
      }
    }
    const failedAt = new Date().toISOString();
    await publishWorkflowEvent({ eventType: 'PAYMENT_FAILED', payload: buildPaymentFailedPayload({ invoiceId, clientId: invoice.client_id,
      failedAt, amount: Number(attempt?.is_ach ? attempt.amount : invoice.total_amount), currency: invoice.currency_code ?? 'USD', method: 'stripe', failureCode: attempt?.is_ach ? attempt.failure_code : reason,
      failureMessage: remediation || (reason === 'payment_failed' ? 'Auto-pay attempts were exhausted' : 'Auto-pay is no longer available for this billing profile'), retryable: false }),
      ctx: { tenantId: this.tenantId, occurredAt: failedAt, actor: { actorType: 'SYSTEM' } },
      idempotencyKey: `autopay_fallback:${attemptId ?? invoiceId}${reason === 'ach_returned' ? ':returned' : ''}` });
  }

  async cancelAttemptById(attemptId: string): Promise<void> {
    await this.table('invoice_autopay_attempts').where({ attempt_id: attemptId }).where({ status: 'scheduled' })
      .update({ status: 'cancelled', processed_at: this.knex.fn.now(), updated_at: this.knex.fn.now() });
  }

  /** `finalizedSince` widens the missed-invoice window for a reviewed backfill; the hourly schedule never passes it. */
  async listAutopayReconcileWork(options: { finalizedSince?: Date } = {}): Promise<Array<{ invoiceId: string; hasOpenAttempt: boolean }>> {
    const open = await this.table('invoice_autopay_attempts').whereIn('status', ['scheduled', 'processing']).select('invoice_id');
    const db = tenantDb(this.knex, this.tenantId);
    const missedQuery = this.table('invoices');
    // Joins, not correlated subqueries: Citus only plans these distributed tables joined on `tenant`.
    db.tenantJoin(missedQuery, 'client_billing_profiles as default_profile', 'default_profile.client_id', 'invoices.client_id', {
      type: 'left', rootTenantColumn: 'invoices.tenant', on: (join) => join.andOnVal('default_profile.is_default', true),
    });
    // The invoice's own profile wins; the client default applies only when it has none.
    missedQuery.join('billing_profile_autopay as ba', (join) => join.on('ba.tenant', '=', 'invoices.tenant')
      .andOn('ba.billing_profile_id', '=', this.knex.raw('COALESCE(??, ??)', ['invoices.billing_profile_id', 'default_profile.billing_profile_id'])));
    const missed = await missedQuery.where({ 'invoices.status': 'sent', 'ba.is_enabled': true }).whereNotNull('invoices.finalized_at')
      .where('invoices.finalized_at', '>=', options.finalizedSince ?? this.knex.raw("now() - interval '7 days'"))
      // Compared in SQL: a JS Date would drop the microseconds at the boundary.
      .whereRaw('ba.authorized_at <= invoices.finalized_at')
      .whereNotExists(function (this: Knex.QueryBuilder) { this.select(1).from('invoice_autopay_attempts as aa').whereRaw('aa.tenant = invoices.tenant').whereRaw('aa.invoice_id = invoices.invoice_id'); })
      .select('invoices.invoice_id');
    const result = new Map<string, boolean>();
    for (const row of missed) result.set(row.invoice_id, false);
    for (const row of open) result.set(row.invoice_id, true);
    const candidates = [...result].map(([invoiceId, hasOpenAttempt]) => ({ invoiceId, hasOpenAttempt }));
    const permitted = await Promise.all(
      candidates.map(async (item) => {
        const resolution = await resolveInvoiceCollectionOwner({
          tenantId: this.tenantId,
          invoiceId: item.invoiceId,
          purpose: 'autopay',
          knex: this.knex,
        });
        return ownerPermitsDirectAutopay(resolution) ? item : null;
      }),
    );
    return permitted.filter((item): item is { invoiceId: string; hasOpenAttempt: boolean } => item !== null);
  }

  private async failAttempt(attempt: any, failure: any): Promise<{ status: 'failed' | 'requires_action'; retryAt: string | null; hard: boolean }> {
    const config = await this.table('payment_provider_configs').where({ provider_type: 'stripe', is_enabled: true }).first();
    const settings = (config?.settings ?? {}) as Record<string, any>;
    const retryDays: number[] = Array.isArray(settings.autopayRetryDays) ? settings.autopayRetryDays : [3, 5, 7];
    const classification = classifyAutopayFailure(failure.failureCode, failure.declineCode, Number(attempt.attempt_number), retryDays.length);
    const hard = classification.hardDecline;
    const nextRetryAt = retryAt(new Date(), retryDays, Number(attempt.attempt_number));
    const retry = classification.retryable && nextRetryAt !== null;
    const status = failure.status === 'requires_action' ? 'requires_action' : 'failed';
    const updated = await this.table('invoice_autopay_attempts').where({ attempt_id: attempt.attempt_id, status: 'processing' }).update({ status, payment_intent_id: failure.paymentIntentId || null,
        failure_code: failure.failureCode ?? null, failure_message: failure.message ?? null, decline_code: failure.declineCode ?? null,
        processed_at: this.knex.fn.now(), updated_at: this.knex.fn.now() });
    if (updated !== 1) return { status: 'failed', retryAt: null, hard: false };
    if (shouldParkPaymentMethod(failure.failureCode, failure.declineCode, hard, failure.status === 'requires_action')) await this.table('payment_methods').where({ payment_method_id: attempt.payment_method_id }).update({ status: 'requires_update', updated_at: this.knex.fn.now() });
    const invoice = await this.table('invoices').where({ invoice_id: attempt.invoice_id }).first();
    const failureAt = new Date().toISOString();
    await publishWorkflowEvent({ eventType: 'PAYMENT_FAILED', payload: buildPaymentFailedPayload({ invoiceId: attempt.invoice_id, clientId: invoice?.client_id,
      failedAt: failureAt, amount: Number(attempt.amount), currency: attempt.currency, method: 'stripe', failureCode: failure.failureCode,
      failureMessage: failure.message, retryable: !!retry }), ctx: { tenantId: this.tenantId, occurredAt: failureAt, actor: { actorType: 'SYSTEM' } },
      idempotencyKey: `autopay_failed:${attempt.attempt_id}` });
    return { status, retryAt: retry ? nextRetryAt!.toISOString() : null, hard };
  }

  private async cancelAttempt(attemptId: string): Promise<void> {
    await this.cancelProcessingAttemptById(attemptId);
  }

  private async cancelProcessingAttemptById(attemptId: string): Promise<void> {
    await this.table('invoice_autopay_attempts').where({ attempt_id: attemptId, status: 'processing' })
      .update({ status: 'cancelled', processed_at: this.knex.fn.now(), updated_at: this.knex.fn.now() });
  }

  private async outcomeForExistingAttempt(attemptId: string, attempt: any): Promise<any> {
    if (!attempt) throw new Error(`Auto-pay attempt ${attemptId} does not exist`);
    if (attempt.status === 'succeeded') return { status: 'succeeded' };
    if (attempt.status === 'processing') return { status: 'processing', processingStartedAt: new Date(attempt.updated_at).toISOString() };
    if (attempt.status === 'failed' || attempt.status === 'requires_action') return this.reconcileAttempt(attemptId);
    return { status: 'cancelled', reason: 'invoice_settled' };
  }
}
