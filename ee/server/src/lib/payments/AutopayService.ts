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
import { buildPaymentFailedPayload } from 'server/src/lib/api/services/paymentWorkflowEvents';
import { publishWorkflowEvent } from '@alga-psa/event-bus/publishers';
import logger from '@alga-psa/core/logger';
import { reconcileStripeWebhookEvents } from './stripeWebhookEvents';
import { startInvoiceAutopay, signalInvoiceAutopay, signalProfileAutopayChanged } from '../temporal/invoiceAutopay';
import { getSystemEmailService } from '@alga-psa/email';
import { resolveInvoiceBillingRecipient } from '@alga-psa/billing/services/invoiceBillingRecipientService';
import { ownerPermitsDirectAutopay, resolveInvoiceCollectionOwner } from '@alga-psa/billing/services/invoiceCollectionOwner';
import { computeVerifiedAlgaPayBalance, getAlgaPayDelegationPromptSuppression, hasAlgaPayPendingPayment, isAlgaPayFlagEnabled } from '@alga-psa/billing/services/algapay/hostedLinkResolver';
import { buildDurablePaymentUrl, buildPortalInvoiceUrl } from '@alga-psa/billing/lib/payments/invoicePaymentUrls';

type Authorization = { userId: string | null; source: 'client_portal' | 'msp'; ip?: string | null; userAgent?: string | null; consentTextVersion: string };

type OverviewMethodRow = AutopayOverview['methods'][number] & { external_payment_method_id: string | null };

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
    const { owner } = await resolveInvoiceCollectionOwner({ tenantId, invoiceId, purpose: 'autopay' });
    if (ownerPermitsDirectAutopay(owner)) return true;
    logger.info('[AutopayService] Invoice is not collected directly; skipping direct auto-pay', { tenantId, invoiceId, owner });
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
      throw new Error(settings.autopayEnabled !== true ? 'Auto-pay is disabled for this tenant' : 'Selected card is not chargeable for this billing profile');
    }
    const consentTextVersion = resolveConsentTextVersion({ source: authorization.source, submittedVersion: authorization.consentTextVersion,
      currentVersion: settings.autopayConsentTextVersion as string | undefined });
    const profile = await this.table('client_billing_profiles').where({ billing_profile_id: billingProfileId }).first();
    if (!profile) throw new Error('Billing profile not found');
    await reconcileStripeWebhookEvents(this.tenantId);
    await this.table('billing_profile_autopay').insert({ tenant: this.tenantId, billing_profile_id: billingProfileId, client_id: profile.client_id,
      is_enabled: true, payment_method_id: paymentMethodId, authorized_at: this.knex.fn.now(), authorized_by_user_id: authorization.userId,
      authorization_source: authorization.source, authorization_ip: authorization.ip ?? null, authorization_user_agent: authorization.userAgent ?? null,
      consent_text_version: consentTextVersion, disabled_at: null, disabled_by_user_id: null, disabled_reason: null,
      created_at: this.knex.fn.now(), updated_at: this.knex.fn.now() })
      .onConflict(['tenant', 'billing_profile_id']).merge();
    await this.notifyEnrollmentChanged(billingProfileId);
  }

  async getProfileOverview(billingProfileId: string): Promise<AutopayOverviewResult | null> {
    const profile = await this.table('client_billing_profiles').where({ billing_profile_id: billingProfileId }).first('client_id');
    if (!profile) return null;

    const unavailable = { enabled: false, status: 'unavailable' } as const;
    const config = await readOverviewDependency<{ settings?: Partial<PaymentSettings> } | undefined>(
      'payment_provider_configs',
      this.table('payment_provider_configs').where({ provider_type: 'stripe', is_enabled: true }).first('settings'),
    );
    if (config === missingOverviewDependency || config?.settings?.autopayEnabled !== true) return unavailable;

    const [enrollment, methods, attempts] = await Promise.all([
      readOverviewDependency<IBillingProfileAutopay | undefined>(
        'billing_profile_autopay',
        this.table('billing_profile_autopay').where({ billing_profile_id: billingProfileId }).first(),
      ),
      readOverviewDependency<OverviewMethodRow[]>(
        'payment_methods',
        this.table('payment_methods')
          .where({ billing_profile_id: billingProfileId, provider_type: 'stripe', is_deleted: false })
          .select('payment_method_id', 'brand', 'last4', 'exp_month', 'exp_year', 'status', 'external_payment_method_id'),
      ),
      readOverviewDependency<AutopayOverview['attempts']>(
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
      .filter((method) => method.status === 'active' && !!method.external_payment_method_id)
      .map((method) => method.payment_method_id));
    return {
      enabled: true,
      consentText: config.settings.autopayConsentText ?? '',
      consentTextVersion: config.settings.autopayConsentTextVersion ?? '1',
      enrollment: enrollment ? { ...enrollment, authorized_by_display_name: authorizedBy } : null,
      methods: safeMethods,
      chargeableMethods: safeMethods.filter((method) => chargeableMethodIds.has(method.payment_method_id)),
      attempts,
    };
  }

  async getInvoiceAutopayContexts(invoiceIds: string[]): Promise<Record<string, { scheduledFor: string; brand: string | null; last4: string; status: string }>> {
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
      .select('aa.invoice_id', 'aa.scheduled_for', 'aa.status', 'pm.brand', 'pm.last4').orderBy('aa.scheduled_for', 'asc')
      .catch((error: unknown) => {
        if (isMissingPaymentRelation(error, 'invoice_autopay_attempts', 'billing_profile_autopay', 'payment_methods')) return [];
        throw error;
      });
    const result: Record<string, { scheduledFor: string; brand: string | null; last4: string; status: string }> = {};
    for (const row of rows) result[row.invoice_id] ??= { scheduledFor: row.status === 'processing' ? new Date().toISOString() : row.scheduled_for, brand: row.brand, last4: row.last4, status: row.status };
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
    const { owner, reason } = await resolveInvoiceCollectionOwner({
      tenantId: this.tenantId, invoiceId, purpose: 'autopay', knex: this.knex, failClosedOnDirectLookupError: true,
    });
    if (!ownerPermitsDirectAutopay(owner) || reason === 'provider-error' || reason === 'algapay-collection-conflict') {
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
      return { attemptId: open.attempt_id, scheduledFor: new Date(open.scheduled_for).toISOString(),
        processingStartedAt: open.status === 'processing' ? new Date(open.updated_at).toISOString() : undefined };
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
        if (claimed !== 1 && attempt?.status !== 'processing') return this.outcomeForExistingAttempt(attemptId, attempt);
      }
      if (verifyCollection && !claimedHere) {
        // Reconcile the original debit even if its owner, balance or mandate changed.
        return { status: 'processing', processingStartedAt: new Date(attempt.updated_at).toISOString() };
      }
      const collection = verifyCollection
        ? await this.verifyCollection(attempt.invoice_id, attemptId, claimedHere)
        : await resolveInvoiceCollectionOwner({
            tenantId: this.tenantId, invoiceId: attempt.invoice_id, purpose: 'autopay', knex: this.knex,
            failClosedOnDirectLookupError: true,
          });
      const { owner, reason } = collection;
      const collectionBlocked = reason === 'provider-error' || reason === 'algapay-collection-conflict';
      if (collectionBlocked && !claimedHere) {
        return { status: 'processing', processingStartedAt: new Date(attempt.updated_at).toISOString() };
      }
      if (collectionBlocked || (verifyCollection ? owner !== 'direct' : !ownerPermitsDirectAutopay(owner))) {
        logger.info('[AutopayService] Cancelling direct auto-pay attempt for non-direct owner', { tenantId: this.tenantId, invoiceId: attempt.invoice_id, attemptId, owner });
        await this.cancelAttempt(attemptId);
        return { status: 'cancelled', reason: 'not_direct_owner' };
      }
      const invoice = await this.table('invoices').where({ invoice_id: attempt.invoice_id }).first();
      if (!invoice) throw new Error(`Invoice ${attempt.invoice_id} not found`);
      if (['paid', 'cancelled', 'void'].includes(invoice.status)) { await this.cancelAttempt(attemptId); return { status: 'cancelled', reason: 'invoice_settled' }; }
      if (await hasAlgaPayPendingPayment(this.knex, this.tenantId, attempt.invoice_id)) {
        await this.cancelAttempt(attemptId);
        return { status: 'cancelled', reason: 'invoice_settled' };
      }
      const config = await this.table('payment_provider_configs').where({ provider_type: 'stripe', is_enabled: true }).first();
      if (!config) throw new Error('Auto-pay is not configured for this tenant');
      const settings = (config?.settings ?? {}) as Record<string, any>;
      const enrollment = settings.autopayEnabled === true ? await this.table('billing_profile_autopay').where({ billing_profile_id: attempt.billing_profile_id, is_enabled: true }).first() : null;
      const method = enrollment ? await this.table('payment_methods').where({ payment_method_id: enrollment.payment_method_id, billing_profile_id: attempt.billing_profile_id, is_deleted: false, status: 'active' }).first() : null;
      if (!method?.external_payment_method_id || !method.external_customer_id) { await this.cancelAttempt(attemptId); return { status: 'cancelled', reason: 'no_chargeable_method' }; }
      await this.table('invoice_autopay_attempts').where({ attempt_id: attemptId, status: 'processing' }).update({ payment_method_id: method.payment_method_id });
      attempt.payment_method_id = method.payment_method_id;
      const payments = await this.table('invoice_payments').where({ invoice_id: attempt.invoice_id }).sum('amount as total').first();
      let amount = collection.verifiedBalanceDue ?? computeBalanceDue({ totalAmount: Number(invoice.total_amount), creditApplied: Number(invoice.credit_applied ?? 0), totalPaid: Number(payments?.total ?? 0) });
      if (amount <= 0) { await this.cancelAttempt(attemptId); return { status: 'cancelled', reason: 'no_balance' }; }
      const paymentService = await PaymentService.create(this.tenantId);
      // Retire live Checkout before attempting a saved-method debit.
      await paymentService.expireActiveLinksForInvoice(attempt.invoice_id, 'stale_balance');
      if (verifyCollection) {
        if (await hasDirectCheckoutExposure(this.knex, this.tenantId, attempt.invoice_id)) {
          await this.cancelAttempt(attemptId);
          return { status: 'cancelled', reason: 'not_direct_owner' };
        }
      }
      let result;
      if (Date.now() - new Date(attempt.updated_at).getTime() >= 24 * 60 * 60 * 1000) {
        submissionPossible = true;
        const existingIntent = await createStripePaymentProvider(this.tenantId).retrieveAttemptPaymentIntent(attempt.attempt_id);
        if (!existingIntent) return { status: 'processing', processingStartedAt: new Date(attempt.updated_at).toISOString() };
        if (existingIntent.status === 'succeeded') {
          const landed = await paymentService.recordAutoPaySuccess({ invoiceId: attempt.invoice_id,
            amount: Number(existingIntent.amount_received || existingIntent.amount), currency: attempt.currency,
            paymentIntentId: existingIntent.id, attemptId: attempt.attempt_id });
          if (!landed.success) throw new Error(landed.error ?? 'Unable to record auto-pay payment');
          await this.table('invoice_autopay_attempts').where({ attempt_id: attempt.attempt_id, status: 'processing' }).update({ status: 'succeeded', payment_intent_id: existingIntent.id, processed_at: this.knex.fn.now(), updated_at: this.knex.fn.now() });
          return { status: 'succeeded' };
        }
        if (existingIntent.status === 'requires_payment_method' || existingIntent.status === 'canceled') {
          return this.failAttempt(attempt, { status: 'failed', paymentIntentId: existingIntent.id,
            failureCode: existingIntent.last_payment_error?.code, declineCode: existingIntent.last_payment_error?.decline_code,
            message: existingIntent.last_payment_error?.message });
        }
        return { status: 'processing', processingStartedAt: new Date(attempt.updated_at).toISOString() };
      }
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
          .where({ attempt_id: attemptId, status: 'processing', payment_intent_id: null })
          .update({ status: 'scheduled', updated_at: this.knex.fn.now() });
      }
      throw error;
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
    return method.payment_method_id === attempt.payment_method_id ? { status: 'unchanged' } : { status: 'changed', paymentMethodId: method.payment_method_id };
  }

  async createRetryAttempt(previousAttemptId: string, retryAtIso: string): Promise<{ attemptId: string; scheduledFor: string } | { status: 'skip' }> {
    const previous = await this.table('invoice_autopay_attempts').where({ attempt_id: previousAttemptId }).first();
    if (!previous) throw new Error(`Auto-pay attempt ${previousAttemptId} does not exist`);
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
    return { status: 'unresolved', processingStartedAt: new Date(attempt.updated_at).toISOString() };
  }

  async finishAutopayWithFallback(invoiceId: string, attemptId: string | undefined, reason: string): Promise<void> {
    const verifyCollection = await this.requiresCollectionVerification(invoiceId);
    if (verifyCollection && await getAlgaPayDelegationPromptSuppression(this.knex, this.tenantId, invoiceId)) return;
    if (attemptId) await this.table('invoice_autopay_attempts').where({ attempt_id: attemptId })
      .whereIn('status', verifyCollection ? ['scheduled'] : ['scheduled', 'processing'])
      .update({ status: 'cancelled', processed_at: this.knex.fn.now(), updated_at: this.knex.fn.now() });
    const invoice = await this.table('invoices').where({ invoice_id: invoiceId }).first();
    if (!invoice) return;
    const payments = await this.table('invoice_payments').where({ invoice_id: invoiceId }).sum('amount as total').first();
    const balanceDue = computeBalanceDue({ totalAmount: Number(invoice.total_amount), creditApplied: Number(invoice.credit_applied ?? 0), totalPaid: Number(payments?.total ?? 0) });
    if (invoice.status !== 'sent' || balanceDue <= 0) return;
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
          html: `<p>We could not complete auto-pay for invoice ${invoice.invoice_number ?? ''}.</p><p><a href="${safeUrl}">Pay invoice</a></p>`,
          text: `We could not complete auto-pay for invoice ${invoice.invoice_number ?? ''}. Pay here: ${payUrl}` });
      }
    }
    const failedAt = new Date().toISOString();
    await publishWorkflowEvent({ eventType: 'PAYMENT_FAILED', payload: buildPaymentFailedPayload({ invoiceId, clientId: invoice.client_id,
      failedAt, amount: Number(invoice.total_amount), currency: invoice.currency_code ?? 'USD', method: 'stripe', failureCode: reason,
      failureMessage: reason === 'payment_failed' ? 'Auto-pay attempts were exhausted' : 'Auto-pay is no longer available for this billing profile', retryable: false }),
      ctx: { tenantId: this.tenantId, occurredAt: failedAt, actor: { actorType: 'SYSTEM' } },
      idempotencyKey: `autopay_fallback:${attemptId ?? invoiceId}` });
  }

  async cancelAttemptById(attemptId: string): Promise<void> {
    await this.table('invoice_autopay_attempts').where({ attempt_id: attemptId }).where({ status: 'scheduled' })
      .update({ status: 'cancelled', processed_at: this.knex.fn.now(), updated_at: this.knex.fn.now() });
  }

  async listAutopayReconcileWork(): Promise<Array<{ invoiceId: string; hasOpenAttempt: boolean }>> {
    const open = await this.table('invoice_autopay_attempts').whereIn('status', ['scheduled', 'processing']).select('invoice_id');
    const missed = await this.table('invoices').where({ 'invoices.status': 'sent' }).whereNotNull('invoices.finalized_at')
      .where('invoices.finalized_at', '>=', this.knex.raw("now() - interval '7 days'"))
      .whereNotExists(function (this: Knex.QueryBuilder) { this.select(1).from('invoice_autopay_attempts as aa').whereRaw('aa.tenant = invoices.tenant').whereRaw('aa.invoice_id = invoices.invoice_id'); })
      .whereExists((q) => q.select(this.knex.raw('1')).from('billing_profile_autopay as ba').whereRaw('ba.tenant = invoices.tenant')
        .whereRaw('ba.billing_profile_id = COALESCE(invoices.billing_profile_id, (SELECT cbp.billing_profile_id FROM client_billing_profiles cbp WHERE cbp.tenant = invoices.tenant AND cbp.client_id = invoices.client_id AND cbp.is_default = true LIMIT 1))')
        .where('ba.is_enabled', true).whereRaw('ba.authorized_at <= invoices.finalized_at')).select('invoices.invoice_id');
    const result = new Map<string, boolean>();
    for (const row of missed) result.set(row.invoice_id, false);
    for (const row of open) result.set(row.invoice_id, true);
    const candidates = [...result].map(([invoiceId, hasOpenAttempt]) => ({ invoiceId, hasOpenAttempt }));
    const permitted = await Promise.all(
      candidates.map(async (item) => {
        const { owner } = await resolveInvoiceCollectionOwner({
          tenantId: this.tenantId,
          invoiceId: item.invoiceId,
          purpose: 'autopay',
          knex: this.knex,
        });
        return ownerPermitsDirectAutopay(owner) ? item : null;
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
