import { createHash, randomUUID } from 'node:crypto';
import type Stripe from 'stripe';
import { recordExternalPayment, reverseExternalPayment, reversalReferenceFor } from '@alga-psa/billing/services/accountingSync/recordExternalPayment';
import { stripeObjectId, supportsStripeAchCurrency } from './stripeAchEligibility';
import { betterStripeAchFailureCode, classifyStripeAchFailure, definitiveStripeAchRejection, safeStripeFailureCode, stripeAchFailureCode, stripeAchRejection } from './stripeAchPolicy';
import { withStripeCollectionLock } from './stripeAchCollection';
import { computeVerifiedAlgaPayBalance, getAlgaPayDelegationPromptSuppression, isAlgaPayFlagEnabled } from '@alga-psa/billing/services/algapay/hostedLinkResolver';
import { hasDirectCheckoutExposure, hasGuardedActiveDirectCheckout, hasUnreconciledStripeRefund, hasPendingDirectCheckout } from '@alga-psa/billing/services/directCollectionState';
import { Knex } from 'knex';
import { v4 as uuidv4 } from 'uuid';
import { getConnection, registerAfterCommit, tenantDb, type DirectAutopayEnrollmentBinding } from '@alga-psa/db';
import { computeBalanceDue } from '@alga-psa/billing/services/accountingSync/recordExternalPayment';
import {
  CHECKOUT_INTENT_CANCELLED, EXPIRATION_RECEIPT_INTENT, SCHEDULED_CHECKOUT_READ,
  listOutstandingInvoicePaymentLinks, listUnresolvedStripeCheckoutLinks,
  stripeCheckoutIntentReceipts, unresolvedCompletedCheckoutObservations,
} from '@alga-psa/billing/services/accountingSync/invoiceTerminalStatusHandlers';
import { PaymentService } from './PaymentService';
import {
  AUTOPAY_HISTORY_READ, beginStripeObservationEvidence, lockAbandonedStripeObservations, lockStripeObservation,
  reclaimAbandonedStripeObservations, reserveStripeObservation, retainFailedStripeObservation, startStripeObservation,
  STRIPE_OBSERVATION_BEFORE_PROVIDER, STRIPE_OBSERVATION_REPEATABLE_READ,
} from './stripeObservationReceipt';
import { AUTOPAY_REPLAY_WINDOW_MS, createStripePaymentProvider, isStripeIntentStatus, type AutopayCheckoutEvidence, type AutopayHistoryScope, type AutopaySubmissionReservation, type LegacyAutopayHistory } from './StripePaymentProvider';
import { buildAutopayPaymentIntentRequest, StripeAutopayPreparationError } from './stripeAutopayParams';
import { classifyAutopayFailure, isAutopayEnrollmentValid, resolveConsentTextVersion, retryAt, shouldParkPaymentMethod, shouldScheduleAutopay } from './autopayPolicy';
import {
  PAYMENT_LINK_EXPIRATION_MAX_HOURS,
  type AutopayOverview,
  type AutopayOverviewResult,
  type ChargeSavedPaymentMethodRequest,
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
import { hasAlgaPayPendingPayment } from '@alga-psa/billing/services/algapay/hostedLinkResolver';
import { buildDurablePaymentUrl, buildPortalInvoiceUrl } from '@alga-psa/billing/lib/payments/invoicePaymentUrls';

type AchTransition = 'processing' | 'succeeded' | 'failed' | 'returned' | 'unchanged';
type Authorization = { userId: string | null; source: 'client_portal' | 'msp'; ip?: string | null; userAgent?: string | null; consentTextVersion: string };
type AutopayAttemptIdentity = {
  attempt_id: string;
  attempt_number: number;
  invoice_id: string;
  billing_profile_id: string;
  payment_method_id: string;
  provider_type: string;
};
type AutopayCancellationReason = 'no_intent_found' | 'invoice_settled' | 'no_balance' | 'no_chargeable_method' | 'not_direct_owner';
type AutopayObservation = {
  event_data: {
    payment_intent_ids: string[];
    succeeded_intent_id?: string;
    unidentified_evidence?: boolean;
    checkout_evidence?: AutopayCheckoutEvidence[];
  };
  event_id: string;
  processed: boolean;
  processing_status: string;
  same_scope: boolean;
  repeatable: boolean;
};

const AUTOPAY_ABSENCE_AGE_MS = 72 * 60 * 60 * 1000;

function isProtectedLegacyAttempt(attempt: any, ownership: Awaited<ReturnType<typeof resolveInvoiceCollectionOwner>>) {
  // Bank debits leave the card markers empty; they are never card recovery work.
  return attempt?.status === 'processing' && !attempt.is_ach && attempt.submission_pending == null && attempt.submission_reservation == null &&
    (ownership.initialCreditResolved || ownership.reason === 'credit-held' || ownership.reason === 'provider-error');
}

const UNRECORDED_STRIPE_OBSERVATION = 'stripe_observation_unrecorded';
const LEGACY_FAILURE_DURING_CREDIT_HOLD = 'legacy_payment_failed_during_credit_hold';
const HELD_LEGACY_FAILURE_OUTCOME = { status: 'failed', retryAt: null, hard: false } as const;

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

function openAttemptSchedule(open: { attempt_id: string; status: string; scheduled_for: Date | string; updated_at: Date | string }) {
  if (open.status !== 'processing') return { attemptId: open.attempt_id, scheduledFor: new Date(open.scheduled_for).toISOString() };
  // Already claimed, perhaps early through "charge now". Ask Stripe now: waiting for the due date
  // would let a consent change cancel the attempt first.
  const processingStartedAt = new Date(open.updated_at).toISOString();
  return { attemptId: open.attempt_id, scheduledFor: processingStartedAt, processingStartedAt };
}

function intentStillOpen(attemptId: string, intent: Stripe.PaymentIntent): Error {
  return new Error(`Stripe intent ${intent.id} is still ${intent.status} for auto-pay attempt ${attemptId}`);
}

export class AutopayService {

  private constructor(private readonly tenantId: string, private readonly knex: Knex) {}
  static async create(tenantId: string, trx?: Knex.Transaction): Promise<AutopayService> {
    return new AutopayService(tenantId, trx ?? await getConnection());
  }
  /** One collector per invoice: a non-direct owner (e.g. AlgaPay) never gets a direct scheduler. */
  private static async directAutopayAllowed(tenantId: string, invoiceId: string): Promise<boolean> {
    const ownership = await resolveInvoiceCollectionOwner({ tenantId, invoiceId, purpose: 'autopay' });
    if (ownerPermitsDirectAutopay(ownership)) return true;
    logger.info('[AutopayService] Invoice is not collected directly; skipping direct auto-pay', { tenantId, invoiceId, owner: ownership.owner });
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
    const enrollment = { tenant: this.tenantId, billing_profile_id: billingProfileId, client_id: profile.client_id,
      is_enabled: true, payment_method_id: paymentMethodId, authorized_at: this.knex.fn.now(), authorized_by_user_id: authorization.userId,
      authorization_source: authorization.source, authorization_ip: authorization.ip ?? null, authorization_user_agent: authorization.userAgent ?? null,
      consent_text_version: consentTextVersion, disabled_at: null, disabled_by_user_id: null, disabled_reason: null,
      created_at: this.knex.fn.now(), updated_at: this.knex.fn.now() };
    await this.table('billing_profile_autopay').insert(enrollment)
      .onConflict(['tenant', 'billing_profile_id']).merge({
        // Citus accepts only immutable expressions here, so reuse the inserted values.
        ...Object.fromEntries(Object.keys(enrollment).map((column) => [column, this.knex.raw('excluded.??', [column])])),
        // A reauthorization must get a new identity even if the clock repeats a timestamp.
        // Added in UTC because timestamptz plus an interval is not immutable.
        authorized_at: this.knex.raw("greatest(excluded.authorized_at, ((billing_profile_autopay.authorized_at at time zone 'UTC') + interval '1 microsecond') at time zone 'UTC')"),
      });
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

  async reconcileLegacySettlementBeforeCreditRecovery(invoiceId: string): Promise<void> {
    const attempt = await this.table('invoice_autopay_attempts').where({ invoice_id: invoiceId, status: 'processing', is_ach: false })
      .whereRaw("to_jsonb(invoice_autopay_attempts)->'submission_pending' = 'null'::jsonb")
      .whereRaw("to_jsonb(invoice_autopay_attempts)->'submission_reservation' = 'null'::jsonb")
      .first('attempt_id', 'payment_intent_id');
    if (attempt && await this.hasLegacySettlementEvidence(attempt)) await this.reconcileAttempt(attempt.attempt_id);
  }

  private async hasLegacySettlementEvidence(attempt: { attempt_id: string; payment_intent_id?: string | null }) {
    return Boolean(attempt.payment_intent_id || await this.table('payment_webhook_events')
      .where({ provider_type: 'stripe', event_type: 'payment_intent.succeeded' })
      .whereRaw("event_data #>> '{data,object,metadata,autopay_attempt_id}' = ?", [attempt.attempt_id])
      .first('event_id'));
  }

  async reconcileLegacyProviderEvent(event: PaymentWebhookEvent): Promise<boolean> {
    if (!event.autopayAttemptId || event.provider !== 'stripe') return false;
    const attempt = await this.table('invoice_autopay_attempts').where({ attempt_id: event.autopayAttemptId }).first();
    if (attempt?.failure_code === LEGACY_FAILURE_DURING_CREDIT_HOLD &&
        event.eventType === 'payment_intent.payment_failed') return true;
    if (attempt?.status !== 'processing' || attempt.submission_pending != null || attempt.submission_reservation != null) return false;
    const ownership = await this.readAutopayOwnership(attempt.invoice_id);
    if (!isProtectedLegacyAttempt(attempt, ownership)) return false;

    // The signed receipt is durable. Reconcile it with current Stripe evidence
    // before posting or using a historical failure to release collection.
    const outcome = await this.reconcileAttempt(attempt.attempt_id);
    if (outcome.status === 'succeeded' || outcome.status === 'failed') {
      await signalInvoiceAutopay(this.tenantId, attempt.invoice_id, 'paymentIntentSettled', {
        attemptId: attempt.attempt_id, status: outcome.status === 'failed' ? 'payment_failed' : 'succeeded',
      });
    }
    return true;
  }

  async handleProviderEvent(event: PaymentWebhookEvent): Promise<void> {
    if (!event.autopayAttemptId) return;
    const attempt = await this.table('invoice_autopay_attempts').where({ attempt_id: event.autopayAttemptId }).first();
    if (!attempt) return;
    if (attempt.status !== 'processing') return;
    if (event.eventType === 'payment_intent.succeeded') {
      const reservation = attempt.submission_reservation as AutopaySubmissionReservation | null;
      let updated: number;
      if (reservation) {
        const intent = (event.payload as Stripe.PaymentIntentSucceededEvent | undefined)?.data?.object;
        if (event.provider !== 'stripe' || !event.paymentIntentId || intent?.id !== event.paymentIntentId ||
            event.invoiceId !== attempt.invoice_id || intent.status !== 'succeeded' ||
            event.amount !== intent.amount_received || event.currency?.toUpperCase() !== attempt.currency.toUpperCase() ||
            !await this.matchesRecoveredIntent(attempt, intent, reservation)) return;
        updated = await this.settleObservedIntent(attempt, reservation, intent.id, intent.amount_received);
      } else {
        updated = await this.table('invoice_autopay_attempts').where({ attempt_id: event.autopayAttemptId, status: 'processing' })
          .whereNull('submission_reservation').update({ status: 'succeeded',
            payment_intent_id: event.paymentIntentId, processed_at: this.knex.fn.now(), updated_at: this.knex.fn.now() });
      }
      if (updated !== 1) return;
      await signalInvoiceAutopay(this.tenantId, attempt.invoice_id, 'paymentIntentSettled', { attemptId: attempt.attempt_id, status: 'succeeded' });
      return;
    }
    if (event.eventType === 'payment_intent.payment_failed') {
      const reservation = attempt.submission_reservation as AutopaySubmissionReservation | null;
      if (reservation) {
        const intent = (event.payload as Stripe.PaymentIntentPaymentFailedEvent | undefined)?.data?.object;
        if (event.provider !== 'stripe' || !event.paymentIntentId || intent?.id !== event.paymentIntentId ||
            event.invoiceId !== attempt.invoice_id || event.amount !== intent.amount ||
            event.currency?.toUpperCase() !== attempt.currency.toUpperCase() ||
            !await this.matchesRecoveredIntent(attempt, intent, reservation)) return;

        // A failed delivery describes that point in time. The same intent
        // can still be charging. Reconcile against current Stripe evidence.
        const outcome = await this.reconcileAttempt(attempt.attempt_id);
        if (outcome.status === 'failed' || outcome.status === 'succeeded') {
          await signalInvoiceAutopay(this.tenantId, attempt.invoice_id, 'paymentIntentSettled', {
            attemptId: attempt.attempt_id, status: outcome.status === 'failed' ? 'payment_failed' : 'succeeded',
          });
        }
        return;
      }
      if (attempt.submission_pending === true) return;
      const raw = event.payload as any;
      let intent = raw?.data?.object ?? {};
      if (attempt.submission_pending != null || await this.requiresCollectionVerification(attempt.invoice_id)) {
        const paymentIntentId = attempt.payment_intent_id ?? event.paymentIntentId;
        if (!paymentIntentId || (event.paymentIntentId && event.paymentIntentId !== paymentIntentId)) return;
        const current = await createStripePaymentProvider(this.tenantId)
          .retrieveAttemptPaymentIntent(attempt.attempt_id, paymentIntentId);
        if (!current || current.id !== paymentIntentId ||
            (current.status !== 'requires_payment_method' && current.status !== 'canceled')) return;
        intent = current;
      }
      const error = intent.last_payment_error ?? {};
      const outcome = await this.failAttempt(attempt, { status: error.code === 'authentication_required' ? 'requires_action' : 'failed',
        paymentIntentId: event.paymentIntentId ?? intent.id, failureCode: error.code, declineCode: error.decline_code, message: error.message });
      if (outcome.status === 'failed' || outcome.status === 'requires_action') {
        await signalInvoiceAutopay(this.tenantId, attempt.invoice_id, 'paymentIntentSettled', { attemptId: attempt.attempt_id, status: 'payment_failed' });
      }
    }
  }

  async prepareInvoiceAutopay(invoiceId: string, resumeProtectedAttempt = false): Promise<{ status: 'skip'; reason: string } | { attemptId: string; scheduledFor: string; processingStartedAt?: string }> {
    const recovering = await this.table('invoice_autopay_attempts').where({ invoice_id: invoiceId, status: 'processing' }).first();
    const processing = () => openAttemptSchedule(recovering);
    if (recovering?.submission_pending != null) return processing();

    const ownership = await this.readAutopayOwnership(invoiceId);
    if (isProtectedLegacyAttempt(recovering, ownership)) return processing();
    if (resumeProtectedAttempt) return { status: 'skip', reason: 'protected_attempt_closed' };
    const { owner, reason, providerError, initialCreditResolved } = ownership;
    if (reason === 'provider-error') throw new Error('Unable to establish invoice collection ownership', { cause: providerError });
    if (!ownerPermitsDirectAutopay(ownership)) {
      logger.info('[AutopayService] Skipping prepareInvoiceAutopay for non-direct owner', { tenantId: this.tenantId, invoiceId, owner });
      return { status: 'skip', reason: 'not_direct_owner' };
    }
    if (initialCreditResolved) {
      return this.knex.transaction((trx) => new AutopayService(this.tenantId, trx).prepareDirectAttempt(invoiceId, true));
    }
    if (await this.requiresCollectionVerification(invoiceId)) return this.prepareVerifiedDirectAttempt(invoiceId);
    return this.prepareDirectAttempt(invoiceId, false);
  }

  private async prepareDirectAttempt(invoiceId: string, creditReleased: boolean): ReturnType<AutopayService['prepareInvoiceAutopay']> {
    const invoiceQuery = this.table('invoices').where({ invoice_id: invoiceId });
    if (creditReleased) invoiceQuery.forUpdate();
    const invoice = await invoiceQuery.first();
    const open = await this.table('invoice_autopay_attempts').where({ invoice_id: invoiceId }).whereIn('status', ['scheduled', 'processing']).first();
    if (open) {
      if (!invoice) throw new Error(`Invoice ${invoiceId} not found`);
      return openAttemptSchedule(open);
    }
    if (!invoice || invoice.status !== 'sent' || invoice.invoice_type === 'credit_note') return { status: 'skip', reason: 'invoice_ineligible' };
    if (await hasAlgaPayPendingPayment(this.knex, this.tenantId, invoiceId)) {
      return { status: 'skip', reason: 'algapay_payment_pending' };
    }
    const profileId = await this.effectiveProfileId(invoice);
    if (!profileId) return { status: 'skip', reason: 'no_billing_profile' };
    const enrollmentQuery = this.enabledEnrollment(profileId);
    if (creditReleased) enrollmentQuery.forUpdate();
    const [config, enrollment, payments] = await Promise.all([
      this.table('payment_provider_configs').where({ provider_type: 'stripe', is_enabled: true }).first(),
      enrollmentQuery.first(),
      this.table('invoice_payments').where({ invoice_id: invoiceId }).sum('amount as total').first(),
    ]);
    const settings = (config?.settings ?? {}) as Record<string, any>;
    if (settings.autopayEnabled !== true || !enrollment) return { status: 'skip', reason: 'not_enrolled' };
    // Recheck with the enrollment row locked until insertion. Discovery may
    // have happened under a different authorization.
    if (creditReleased && !(await this.invoicesWithEligibleReconcileEnrollment({ profileId })
      .where('invoices.invoice_id', invoiceId).first('invoices.invoice_id'))) {
      return { status: 'skip', reason: 'enrollment_not_eligible' };
    }
    const method = await this.table('payment_methods').where({ payment_method_id: enrollment.payment_method_id, billing_profile_id: profileId,
      provider_type: 'stripe', status: 'active', is_deleted: false }).first();
    if (!method?.external_payment_method_id || !method.external_customer_id) return { status: 'skip', reason: 'no_chargeable_method' };
    if (method.type === 'bank_account' && !supportsStripeAchCurrency(invoice.currency_code)) return { status: 'skip', reason: 'ach_usd_required' };
    if (method.type === 'bank_account' && await this.table('invoice_autopay_attempts')
      .where({ invoice_id: invoiceId, payment_method_id: method.payment_method_id, is_ach: true, status: 'failed' }).first('attempt_id')) {
      return { status: 'skip', reason: 'ach_failure_requires_review' };
    }
    const amount = computeBalanceDue({ totalAmount: Number(invoice.total_amount), creditApplied: Number(invoice.credit_applied ?? 0), totalPaid: Number(payments?.total ?? 0) });
    const currency = String(invoice.currency_code ?? 'USD').toUpperCase();
    if (!shouldScheduleAutopay({ invoiceExists: true, finalized: invoice.status === 'sent', creditNote: invoice.invoice_type === 'credit_note',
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
  async executeAttempt(attemptId: string) {
    return this.executeAttemptInternal(attemptId);
  }

  private async executeAttemptInternal(attemptId: string, replay?: AutopaySubmissionReservation, resolvedCheckout: Stripe.PaymentIntent[] = []): Promise<{ status: 'succeeded' | 'processing' | 'failed' | 'requires_action' | 'cancelled'; reason?: AutopayCancellationReason; retryAt?: string | null; hard?: boolean; processingStartedAt?: string; recoveryPending?: true }> {
    let attempt = await this.table('invoice_autopay_attempts').where({ attempt_id: attemptId }).first();
    if (!attempt) throw new Error(`Auto-pay attempt ${attemptId} does not exist`);
    if (!['scheduled', 'processing'].includes(attempt.status)) return this.outcomeForExistingAttempt(attemptId, attempt);
    // Bank debits carry their own submission marker. Route them before any card
    // claim, replay or history recovery can treat the row as an unsubmitted card charge.
    if (attempt.is_ach && attempt.status === 'processing') return this.executeAchAttempt(attempt);
    if (attempt.status === 'scheduled' && (await this.activeAttemptMethod(attempt))?.type === 'bank_account') {
      return this.executeAchAttempt(attempt);
    }
    if ((attempt.submission_reservation || attempt.submission_pending === false) && !replay) return this.reconcileProcessingAttempt(attempt);
    if (replay && attempt.submission_reservation?.reservedAt !== replay.reservedAt) {
      return this.outcomeForExistingAttempt(attemptId, attempt);
    }
    let ordinary = false;
    let claimedHere = false;
    let unchargedIntent: Stripe.PaymentIntent | undefined;
    const cannotSubmit = async (reason: AutopayCancellationReason) => {
      if (replay) return this.outcomeForExistingAttempt(attemptId, attempt);
      if (!ordinary) return this.cancelAttempt(attempt, reason);
      // A missing intent is not proof that nothing was charged.
      if (!claimedHere && !unchargedIntent) return this.outcomeForExistingAttempt(attemptId, attempt);
      await this.cancelProcessingAttemptById(attemptId);
      return { status: 'cancelled', reason } as const;
    };
    const ownership = await this.readAutopayOwnership(attempt.invoice_id);
    if (isProtectedLegacyAttempt(attempt, ownership)) return this.reconcileProcessingAttempt(attempt);
    const { owner, reason, providerError, creditRelease, initialCreditResolved } = ownership;
    if (reason === 'provider-error') throw new Error('Unable to establish invoice collection ownership', { cause: providerError });
    if (reason === 'credit-held') throw new Error('Invoice credit resolution is still pending');
    if (!initialCreditResolved && attempt.submission_pending == null && (
      reason === 'pinned-direct' || await isAlgaPayFlagEnabled({ tenantId: this.tenantId }) ||
      await hasPendingDirectCheckout(this.knex, this.tenantId, attempt.invoice_id, false) ||
      await hasGuardedActiveDirectCheckout(this.knex, this.tenantId, attempt.invoice_id, true)
    )) {
      return this.executeVerifiedDirectAttempt(attemptId);
    }
    ordinary = !initialCreditResolved && attempt.submission_pending == null;
    if (!ordinary && await hasUnreconciledStripeRefund(this.knex, this.tenantId, attempt.invoice_id)) {
      throw new Error('Stripe refund reconciliation is pending');
    }
    if (attempt.status === 'processing' && attempt.submission_pending != null && !initialCreditResolved) {
      if (replay) return this.outcomeForExistingAttempt(attemptId, attempt);
      if (attempt.submission_pending) throw new Error('Could not verify the recovered invoice credit release');
      if (Date.now() - new Date(attempt.updated_at).getTime() >= 24 * 60 * 60 * 1000) {
        return this.reconcileProcessingAttempt(attempt);
      }
      return this.outcomeForExistingAttempt(attemptId, attempt);
    }
    if (!initialCreditResolved && attempt.status === 'scheduled') {
      claimedHere = await this.table('invoice_autopay_attempts').where({ attempt_id: attemptId, status: 'scheduled' })
        .update({ status: 'processing', updated_at: this.knex.fn.now() }) === 1;
      attempt = await this.table('invoice_autopay_attempts').where({ attempt_id: attemptId }).first();
      if (attempt?.is_ach) return this.executeAchAttempt(attempt);
      if (attempt?.status !== 'processing') return this.outcomeForExistingAttempt(attemptId, attempt);
    }
    // Lookup before cancel. An attempt this call did not claim may already have charged the
    // card, and card rows carry no submission marker, so only Stripe can say what happened.
    if (ordinary && !claimedHere) {
      let intent: Stripe.PaymentIntent | null | undefined;
      try {
        intent = await createStripePaymentProvider(this.tenantId)
          .retrieveAttemptPaymentIntent(attemptId, attempt.payment_intent_id ?? null, { firstMatch: true });
      } catch (error) {
        logger.error('[AutopayService] Stripe intent lookup failed; attempt left processing', { tenantId: this.tenantId, attemptId, error });
        return this.outcomeForExistingAttempt(attemptId, attempt);
      }
      if (intent?.status === 'succeeded') {
        const paymentService = await PaymentService.create(this.tenantId);
        const landed = await paymentService.recordAutoPaySuccess({ invoiceId: attempt.invoice_id,
          amount: Number(intent.amount_received || intent.amount), currency: attempt.currency,
          paymentIntentId: intent.id, attemptId });
        if (!landed.success) throw new Error(landed.error ?? 'Unable to record auto-pay payment');
        await this.table('invoice_autopay_attempts').where({ attempt_id: attemptId, status: 'processing' })
          .update({ status: 'succeeded', payment_intent_id: intent.id, processed_at: this.knex.fn.now(), updated_at: this.knex.fn.now() });
        return { status: 'succeeded' };
      }
      if (intent && intent.status !== 'requires_payment_method' && intent.status !== 'canceled') {
        return this.outcomeForExistingAttempt(attemptId, attempt);
      }
      unchargedIntent = intent ?? undefined;
    }
    if (!initialCreditResolved) {
      const current = await resolveInvoiceCollectionOwner({
        tenantId: this.tenantId, invoiceId: attempt.invoice_id, purpose: 'autopay', knex: this.knex,
        failClosedOnDirectLookupError: true,
      });
      if (current.reason === 'provider-error' || current.reason === 'credit-held') {
        if (!claimedHere && attempt.status === 'processing') return this.outcomeForExistingAttempt(attemptId, attempt);
        return cannotSubmit('not_direct_owner');
      }
      if (!ownerPermitsDirectAutopay(current)) return cannotSubmit('not_direct_owner');
    }
    const wasProcessing = attempt.status === 'processing';
    const pastReplayWindow = wasProcessing && Date.now() - new Date(attempt.updated_at).getTime() >= 24 * 60 * 60 * 1000;
    // Ordinary attempts without an intent still use the existing Stripe idempotent replay window.
    const unsubmitted = wasProcessing && attempt.submission_pending === true && !attempt.payment_intent_id;
    if (wasProcessing && initialCreditResolved && !unsubmitted && !replay) {
      if (pastReplayWindow) return this.reconcileProcessingAttempt(attempt);
      return this.outcomeForExistingAttempt(attemptId, attempt);
    }
    if (!ownerPermitsDirectAutopay(ownership)) {
      logger.info('[AutopayService] Cancelling direct auto-pay attempt for non-direct owner', { tenantId: this.tenantId, invoiceId: attempt.invoice_id, attemptId, owner });
      return cannotSubmit('not_direct_owner');
    }
    const invoice = await this.table('invoices').where({ invoice_id: attempt.invoice_id }).first();
    if (!invoice) throw new Error(`Invoice ${attempt.invoice_id} not found`);
    if (['paid', 'cancelled', 'void'].includes(invoice.status)) return cannotSubmit('invoice_settled');
    if (await hasAlgaPayPendingPayment(this.knex, this.tenantId, attempt.invoice_id)) {
      return cannotSubmit('invoice_settled');
    }
    const config = await this.table('payment_provider_configs').where({ provider_type: 'stripe', is_enabled: true }).first();
    if (!config) {
      if (initialCreditResolved) return cannotSubmit('no_chargeable_method');
      throw new Error('Auto-pay is not configured for this tenant');
    }
    const settings = (config?.settings ?? {}) as Record<string, any>;
    const binding = creditRelease?.enrollment;
    const enrollment = settings.autopayEnabled === true
      ? await this.enrollmentForAttempt(attempt, binding).first()
      : null;
    if ((creditRelease && !binding && !creditRelease.legacyMandate)
        || (binding && (!enrollment || await this.effectiveProfileId(invoice) !== binding.billing_profile_id))
        || (initialCreditResolved && !await this.hasEligibleOriginalEnrollment(attempt))) {
      return cannotSubmit('no_chargeable_method');
    }
    const method = enrollment ? await this.table('payment_methods').where({ payment_method_id: enrollment.payment_method_id, billing_profile_id: attempt.billing_profile_id, is_deleted: false, status: 'active' }).first() : null;
    if (!method?.external_payment_method_id || !method.external_customer_id) return cannotSubmit('no_chargeable_method');
    // A profile change raced the card claim. No bank debit may use the card path.
    if (method.type === 'bank_account') return cannotSubmit('no_chargeable_method');
    // A declined intent belongs to the card already on the row, not the one enrolled now.
    if (ordinary && !unchargedIntent) {
      await this.table('invoice_autopay_attempts').where({ attempt_id: attemptId, status: 'processing' })
        .update({ payment_method_id: method.payment_method_id });
    }
    const payments = await this.table('invoice_payments').where({ invoice_id: attempt.invoice_id }).sum('amount as total').first();
    let amount = computeBalanceDue({ totalAmount: Number(invoice.total_amount), creditApplied: Number(invoice.credit_applied ?? 0), totalPaid: Number(payments?.total ?? 0) });
    if (amount <= 0) return cannotSubmit('no_balance');
    if (!ordinary && pastReplayWindow && !unsubmitted && !replay) return this.reconcileProcessingAttempt(attempt);
    const paymentService = await PaymentService.create(this.tenantId);
    if (initialCreditResolved) {
      await paymentService.recoverExpiredCheckoutCreations(attempt.invoice_id);
      if (!await paymentService.recoverProtectedCheckoutReferences(attempt.invoice_id)) {
        throw new Error('Checkout payment outcome is still uncertain');
      }
    }
    await paymentService.expireActiveLinksForInvoice(attempt.invoice_id, 'stale_balance');
    if (initialCreditResolved) {
      amount = await this.readRecoveredCollectionBalance(attempt.invoice_id);
      if (amount <= 0) return cannotSubmit('no_balance');
    }
    if (unchargedIntent) {
      return this.failAttempt(attempt, { status: 'failed', paymentIntentId: unchargedIntent.id,
        failureCode: unchargedIntent.last_payment_error?.code, declineCode: unchargedIntent.last_payment_error?.decline_code,
        message: unchargedIntent.last_payment_error?.message });
    }
    // Stripe may have dropped the idempotency key by now, so a replay could charge twice.
    if (ordinary && pastReplayWindow) return this.outcomeForExistingAttempt(attemptId, attempt);
    const claimRecovered = (stage: boolean, reservation?: AutopaySubmissionReservation) => this.knex.transaction<'changed' | 'cancelled' | 'claimed'>(async (trx) => {
      const guarded = new AutopayService(this.tenantId, trx);
      const lockedInvoice = await guarded.table('invoices').where({ invoice_id: attempt.invoice_id })
        .forUpdate().first('client_id', 'currency_code');
      if (!lockedInvoice || lockedInvoice.client_id !== invoice.client_id
          || String(lockedInvoice.currency_code ?? 'USD').toUpperCase() !== attempt.currency.toUpperCase()) {
        throw new Error('Invoice identity changed during recovered autopay preparation');
      }

      const claim = guarded.table('invoice_autopay_attempts').where({
        attempt_id: attemptId,
        invoice_id: attempt.invoice_id,
        payment_method_id: attempt.payment_method_id,
        idempotency_key: attempt.idempotency_key,
        status: stage ? 'scheduled' : 'processing',
        payment_intent_id: null,
      });
      if (replay) {
        claim.whereRaw('failure_code IS DISTINCT FROM ?', [UNRECORDED_STRIPE_OBSERVATION]);
        claim.whereRaw("submission_reservation->>'reservedAt' = ?", [replay.reservedAt]);
      } else if (!stage) {
        claim.where({ submission_pending: true }).whereNull('submission_reservation');
      }
      const current = await claim.clone().forUpdate().first();
      if (!current) return 'changed';

      const refreshed = await resolveInvoiceCollectionOwner({
        tenantId: this.tenantId, invoiceId: attempt.invoice_id, purpose: 'autopay', knex: trx, verifyDelegatedCheckout: true, directAutopay: { attemptId },
        failClosedOnDirectLookupError: true,
      });
      if (refreshed.reason === 'provider-error') {
        throw new Error('Unable to establish invoice collection ownership', { cause: refreshed.providerError });
      }
      if (refreshed.reason === 'algapay-collection-conflict') {
        throw new Error('Stripe Checkout closure or payment posting is still pending');
      }
      if (!refreshed.initialCreditResolved || refreshed.reason === 'collection-pending'
          || !ownerPermitsDirectAutopay(refreshed)) {
        throw new Error('Invoice collection ownership changed during recovered autopay preparation');
      }

      const lockedEnrollment = await guarded.enrollmentForAttempt(current, refreshed.creditRelease?.enrollment)
        .where({ payment_method_id: method.payment_method_id }).forUpdate()
        .first(trx.raw('extract(epoch from authorized_at)::text as authorization_epoch'));
      const lockedMethod = await guarded.table('payment_methods').where({
        payment_method_id: method.payment_method_id, billing_profile_id: current.billing_profile_id,
        provider_type: 'stripe', status: 'active', is_deleted: false,
        external_payment_method_id: method.external_payment_method_id,
        external_customer_id: method.external_customer_id,
      }).forUpdate().first('payment_method_id');
      const lockedConfig = await guarded.table('payment_provider_configs')
        .where({ config_id: config.config_id, provider_type: 'stripe', is_enabled: true })
        .forUpdate().first('settings');
      if ((refreshed.creditRelease && !refreshed.creditRelease.enrollment && !refreshed.creditRelease.legacyMandate)
          || !lockedEnrollment || !lockedMethod || lockedConfig?.settings?.autopayEnabled !== true
          || !await guarded.hasEligibleOriginalEnrollment(current)) {
        if (replay) return 'changed';
        await claim.update({
          status: 'cancelled', submission_pending: false, processed_at: trx.fn.now(), updated_at: trx.fn.now(),
        });
        return 'cancelled';
      }
      if (await guarded.readRecoveredCollectionBalance(attempt.invoice_id) !== amount) {
        throw new Error('Invoice balance changed during recovered autopay preparation');
      }
      const competingAttempt = await guarded.table('invoice_autopay_attempts')
        .where({ invoice_id: attempt.invoice_id, status: 'processing' })
        .whereNot({ attempt_id: attemptId }).first('attempt_id');
      if (competingAttempt) throw new Error('Stripe autopay submission is already pending');

      if (replay) {
        await guarded.reclaimAutopayReads(trx, current, replay);
        return lockedEnrollment.authorization_epoch === replay.authorizedAt
          && Number(current.amount) === replay.request.amount
          && await guarded.canReleaseAbsentIntent(trx, current, replay)
          && await guarded.checkoutEvidenceStillResolved(current.invoice_id, resolvedCheckout) ? 'claimed' : 'changed';
      }
      // A legacy worker sees the cleared preflight marker and will only
      // reconcile. New workers use the immutable reservation and its deadline.
      if (reservation) {
        reservation.authorizedAt = lockedEnrollment.authorization_epoch;
        reservation.existingPaymentIds = await guarded.table('invoice_payments')
          .where({ invoice_id: attempt.invoice_id }).pluck('payment_id');
      }
      await claim.update({
        status: 'processing', submission_pending: stage, amount, updated_at: trx.fn.now(),
        ...(reservation && { submission_reservation: reservation }),
      });
      return 'claimed';
    });
    const claimOutcome = async (result: 'changed' | 'cancelled') => result === 'cancelled'
      ? { status: 'cancelled', reason: 'no_chargeable_method' } as const
      : this.outcomeForExistingAttempt(attemptId, await this.table('invoice_autopay_attempts').where({ attempt_id: attemptId }).first());

    if (initialCreditResolved && !unsubmitted && !replay) {
      const result = await claimRecovered(true);
      if (result !== 'claimed') return claimOutcome(result);
    }

    const request: ChargeSavedPaymentMethodRequest = { amount, currency: attempt.currency,
      customerId: method.external_customer_id, paymentMethodId: method.external_payment_method_id, invoiceId: attempt.invoice_id,
      clientId: invoice.client_id, billingProfileId: attempt.billing_profile_id, attemptId: attempt.attempt_id,
      idempotencyKey: attempt.idempotency_key, description: `Invoice ${invoice.invoice_number ?? attempt.invoice_id}` };
    const provider = createStripePaymentProvider(this.tenantId);
    let reservation: AutopaySubmissionReservation | undefined;
    if (initialCreditResolved) {
      const providerScope = await provider.getAutopayProviderScope();
      reservation = replay ?? {
        request, providerScope, requestFingerprint: this.submissionFingerprint(request),
        reservedAt: new Date().toISOString(), authorizedAt: '',
      };
      if (replay && (providerScope !== replay.providerScope || amount !== replay.request.amount
          || request.customerId !== replay.request.customerId || request.paymentMethodId !== replay.request.paymentMethodId
          || request.clientId !== replay.request.clientId || request.currency !== replay.request.currency
          || request.billingProfileId !== replay.request.billingProfileId || request.invoiceId !== replay.request.invoiceId
          || request.attemptId !== replay.request.attemptId || request.idempotencyKey !== replay.request.idempotencyKey
          || this.submissionFingerprint(replay.request) !== replay.requestFingerprint)) {
        return claimOutcome('changed');
      }
    }

    // For an ordinary debit every provider failure, including setup, leaves the
    // attempt processing for lookup.
    const submit = ordinary
      ? () => provider.chargeSavedPaymentMethod(request)
      : await provider.prepareSavedPaymentMethodCharge(reservation?.request ?? request);
    if (reservation) {
      const result = await claimRecovered(false, reservation);
      if (result !== 'claimed') return claimOutcome(result);
    } else if (!ordinary) {
      const saved = await this.table('invoice_autopay_attempts').where({ attempt_id: attemptId, status: attempt.status })
        .update({ payment_method_id: method.payment_method_id });
      if (saved !== 1) return claimOutcome('changed');
    }
    const submittedAttempt = {
      ...attempt,
      status: 'processing',
      amount: reservation ? amount : attempt.amount,
      payment_method_id: method.payment_method_id,
      updated_at: reservation?.reservedAt ?? attempt.updated_at,
      submission_pending: reservation ? false : attempt.submission_pending,
      submission_reservation: reservation ?? attempt.submission_reservation,
    };

    let result;
    try {
      result = await submit(reservation ? Date.parse(reservation.reservedAt) + AUTOPAY_REPLAY_WINDOW_MS : undefined);
    } catch (error) {
      // Stripe may have accepted the request before the connection failed. Leave processing for intent lookup; never charge blindly.
      logger.error('[AutopayService] Stripe charge response was lost; attempt left processing for recovery', { tenantId: this.tenantId, attemptId: attempt.attempt_id, error });
      return this.outcomeForExistingAttempt(attemptId, submittedAttempt);
    }
    if (reservation && !result.paymentIntentId) return this.outcomeForExistingAttempt(attemptId, submittedAttempt);
    if (result.status === 'succeeded') {
      return this.completeAttempt(submittedAttempt, result.paymentIntentId, amount, paymentService);
    }
    if (result.status === 'processing') {
      const updated = reservation ? await this.bindObservedIntent(submittedAttempt, reservation, result.paymentIntentId, false)
        : await this.table('invoice_autopay_attempts').where({ attempt_id: attemptId, status: 'processing' })
          .update({ payment_intent_id: result.paymentIntentId });
      if (updated !== 1) return claimOutcome('changed');
      return this.outcomeForExistingAttempt(attemptId, submittedAttempt);
    }
    return this.failAttempt(submittedAttempt, result);
  }

  private submissionFingerprint(request: ChargeSavedPaymentMethodRequest): string {
    return createHash('sha256').update(JSON.stringify(buildAutopayPaymentIntentRequest(this.tenantId, request))).digest('hex');
  }

  private bindProcessingIntent(attemptId: string, intentId: string) {
    return this.table('invoice_autopay_attempts').where({ attempt_id: attemptId, status: 'processing' })
      .where((query) => query.whereNull('payment_intent_id').orWhere({ payment_intent_id: intentId }))
      .update({ payment_intent_id: intentId });
  }

  private async completeAttempt(attempt: any, intentId: string, amount: number, paymentService: PaymentService, scope = attempt.submission_reservation as AutopayHistoryScope | null) {
    const existing = async () => this.outcomeForExistingAttempt(attempt.attempt_id,
      await this.table('invoice_autopay_attempts').where({ attempt_id: attempt.attempt_id }).first());
    const recovered = scope || attempt.submission_pending != null;
    if (recovered) {
      const bound = scope
        ? await this.bindObservedIntent(attempt, scope, intentId, true)
        : await this.bindProcessingIntent(attempt.attempt_id, intentId);
      if (!bound) return existing();
    }
    const landed = await paymentService.recordAutoPaySuccess({ invoiceId: attempt.invoice_id, amount, currency: attempt.currency,
      paymentIntentId: intentId, attemptId: attempt.attempt_id,
      ...(scope && 'createdAt' in scope && { restoreExcessCredit: true }) });
    if (scope) {
      const updated = await this.settleObservedIntent(attempt, scope, intentId, amount);
      return updated === 1 ? { status: 'succeeded' } as const : existing();
    }
    if (!landed.success) {
      // Another worker can post after the initial dedupe read and before the
      // payment service rechecks invoice status.
      const posted = recovered && await this.table('invoice_payments').where({
        invoice_id: attempt.invoice_id, payment_method: 'stripe', reference_number: intentId, amount,
      }).first('payment_id');
      if (!posted) throw new Error(landed.error ?? 'Unable to record auto-pay payment');
    }
    const completion = this.table('invoice_autopay_attempts').where({ attempt_id: attempt.attempt_id, status: 'processing' });
    if (recovered) completion.where({ payment_intent_id: intentId });
    const updated = await completion.update({
      status: 'succeeded', payment_intent_id: intentId, processed_at: this.knex.fn.now(), updated_at: this.knex.fn.now(),
    });
    return updated === 1 ? { status: 'succeeded' } as const : existing();
  }

  private async settleObservedIntent(attempt: any, scope: AutopayHistoryScope, intentId: string, amount: number) {
    return this.knex.transaction(async (trx) => {
      const guarded = new AutopayService(this.tenantId, trx);
      const invoice = await guarded.table('invoices').where({ invoice_id: attempt.invoice_id }).forUpdate().first();
      if (!invoice || (invoice.currency_code ?? 'USD').toUpperCase() !== scope.request.currency.toUpperCase() ||
          amount !== scope.request.amount) return 0;
      const claim = guarded.observedSubmission(attempt, scope, intentId);
      if (!await claim.clone().forUpdate().first('attempt_id') ||
          !await guarded.observationScopeStillValid(attempt, scope, invoice, true) ||
          !await guarded.canResolveObservedIntent(trx, attempt, scope, intentId, true)) return 0;
      // Worker posting and webhook delivery may both deduplicate by reference.
      // Check the actual ledger before releasing either path's collection hold.
      const payments = await guarded.table('invoice_payments').where({
        invoice_id: attempt.invoice_id, reference_number: intentId,
      }).where('amount', '>', 0).select('amount', 'payment_method', 'status');
      const [payment] = payments;
      if (payments.length !== 1 || Number(payment.amount) !== amount ||
          payment.payment_method !== 'stripe' || payment.status !== 'completed') return 0;
      return Number(await claim.update({
        status: 'succeeded', payment_intent_id: intentId, processed_at: trx.fn.now(), updated_at: trx.fn.now(),
      }));
    });
  }

  private async readRecoveredCollectionBalance(invoiceId: string): Promise<number> {
    const db = tenantDb(this.knex, this.tenantId);
    const invoice = await db.table('invoices').where({ invoice_id: invoiceId }).first();
    if (!invoice || ['paid', 'cancelled', 'void'].includes(invoice.status)) return 0;

    // Cleanup reports only newly deferred expirations. Durable link and
    // payment records also cover earlier failures and paid but unposted sessions.
    if (await listOutstandingInvoicePaymentLinks(this.knex, this.tenantId, invoiceId).first('link.link_id')) {
      throw new Error('Stripe Checkout closure or payment posting is still pending');
    }
    const payments = await db.table('invoice_payments').where({ invoice_id: invoiceId }).sum('amount as total').first();
    return computeBalanceDue({
      totalAmount: Number(invoice.total_amount),
      creditApplied: Number(invoice.credit_applied ?? 0),
      totalPaid: Number(payments?.total ?? 0),
    });
  }

  private async verifyCollection(invoiceId: string, attemptId?: string, allowDirectCheckoutRecovery = false, conn = this.knex) {
    return resolveInvoiceCollectionOwner({
      tenantId: this.tenantId,
      invoiceId,
      purpose: 'autopay',
      knex: conn,
      failClosedOnDirectLookupError: true,
      verifyDelegatedCheckout: true,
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
      failClosedOnDirectLookupError: true, verifyDelegatedCheckout: true,
    });
    return reason === 'pinned-direct' || reason === 'provider-error' || reason === 'algapay-collection-conflict';
  }

  private async prepareVerifiedDirectAttempt(invoiceId: string): Promise<{ status: 'skip'; reason: string } | { attemptId: string; scheduledFor: string; processingStartedAt?: string }> {
    const { owner, reason } = await resolveInvoiceCollectionOwner({
      tenantId: this.tenantId, invoiceId, purpose: 'autopay', knex: this.knex, verifyDelegatedCheckout: true,
      failClosedOnDirectLookupError: true,
    });
    if (!ownerPermitsDirectAutopay({ owner, reason }) || isCollectionHold(reason)) {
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
      return openAttemptSchedule(open);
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
  private async executeVerifiedDirectAttempt(attemptId: string): Promise<{ status: 'succeeded' | 'processing' | 'failed' | 'requires_action' | 'cancelled'; reason?: 'invoice_settled' | 'no_balance' | 'no_chargeable_method' | 'not_direct_owner'; retryAt?: string | null; hard?: boolean; processingStartedAt?: string }> {
    let attempt = await this.table('invoice_autopay_attempts').where({ attempt_id: attemptId }).first();
    if (!attempt) throw new Error(`Auto-pay attempt ${attemptId} does not exist`);
    if (attempt.status === 'failed' || attempt.status === 'requires_action') return this.reconcileAttempt(attemptId);
    if (!['scheduled', 'processing'].includes(attempt.status)) return attempt.status === 'succeeded' ? { status: 'succeeded' } : { status: 'cancelled', reason: 'invoice_settled' };
    let claimedHere = false;
    let submissionPossible = false;
    try {
      if (attempt.status === 'scheduled') {
        const claimed = await this.knex.transaction(async (trx): Promise<number> => {
          // Hold the invoice through the claim so credit and Checkout see the same owner.
          const db = tenantDb(trx, this.tenantId);
          await db.table('invoices').where({ invoice_id: attempt.invoice_id }).forUpdate().first('invoice_id');
          return db.table('invoice_autopay_attempts')
            .where({ attempt_id: attemptId, status: 'scheduled' })
            .update({ status: 'processing', submission_pending: false, updated_at: trx.fn.now() });
        });
        claimedHere = claimed === 1;
        attempt = await this.table('invoice_autopay_attempts').where({ attempt_id: attemptId }).first();
        if (attempt?.is_ach) return this.executeAchAttempt(attempt);
        if (claimed !== 1 && attempt?.status !== 'processing') return this.outcomeForExistingAttempt(attemptId, attempt);
      }
      if (!claimedHere) {
        return { status: 'processing', processingStartedAt: new Date(attempt.updated_at).toISOString() };
      }
      const collection = await this.verifyCollection(attempt.invoice_id, attemptId, true);
      const { owner } = collection;
      if (owner !== 'direct') {
        logger.info('[AutopayService] Cancelling direct auto-pay attempt for non-direct owner', { tenantId: this.tenantId, invoiceId: attempt.invoice_id, attemptId, owner });
        await this.cancelVerifiedAttempt(attemptId);
        return { status: 'cancelled', reason: 'not_direct_owner' };
      }
      const invoice = await this.table('invoices').where({ invoice_id: attempt.invoice_id }).first();
      if (!invoice) throw new Error(`Invoice ${attempt.invoice_id} not found`);
      if (['paid', 'cancelled', 'void'].includes(invoice.status)) { await this.cancelVerifiedAttempt(attemptId); return { status: 'cancelled', reason: 'invoice_settled' }; }
      if (await hasAlgaPayPendingPayment(this.knex, this.tenantId, attempt.invoice_id)) {
        await this.cancelVerifiedAttempt(attemptId);
        return { status: 'cancelled', reason: 'invoice_settled' };
      }
      const config = await this.table('payment_provider_configs').where({ provider_type: 'stripe', is_enabled: true }).first();
      if (!config) throw new Error('Auto-pay is not configured for this tenant');
      const settings = (config?.settings ?? {}) as Record<string, any>;
      const enrollment = settings.autopayEnabled === true ? await this.table('billing_profile_autopay').where({ billing_profile_id: attempt.billing_profile_id, is_enabled: true }).first() : null;
      const method = enrollment ? await this.table('payment_methods').where({ payment_method_id: enrollment.payment_method_id, billing_profile_id: attempt.billing_profile_id, is_deleted: false, status: 'active' }).first() : null;
      if (!method?.external_payment_method_id || !method.external_customer_id) { await this.cancelVerifiedAttempt(attemptId); return { status: 'cancelled', reason: 'no_chargeable_method' }; }
      if (method.type === 'bank_account') {
        // A profile change raced the card claim. No bank debit may use the card path.
        await this.cancelVerifiedAttempt(attemptId);
        return { status: 'cancelled', reason: 'no_chargeable_method' };
      }
      await this.table('invoice_autopay_attempts').where({ attempt_id: attemptId, status: 'processing' }).update({ payment_method_id: method.payment_method_id });
      attempt.payment_method_id = method.payment_method_id;
      const payments = await this.table('invoice_payments').where({ invoice_id: attempt.invoice_id }).sum('amount as total').first();
      let amount = collection.verifiedBalanceDue ?? computeBalanceDue({ totalAmount: Number(invoice.total_amount), creditApplied: Number(invoice.credit_applied ?? 0), totalPaid: Number(payments?.total ?? 0) });
      if (amount <= 0) { await this.cancelVerifiedAttempt(attemptId); return { status: 'cancelled', reason: 'no_balance' }; }
      const paymentService = await PaymentService.create(this.tenantId);
      // Retire live Checkout before attempting a saved-method debit.
      await paymentService.expireActiveLinksForInvoice(attempt.invoice_id, 'stale_balance');
      if (await hasDirectCheckoutExposure(this.knex, this.tenantId, attempt.invoice_id)) {
        await this.cancelVerifiedAttempt(attemptId);
        return { status: 'cancelled', reason: 'not_direct_owner' };
      }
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
        result = await provider.chargeSavedPaymentMethod(request, verifyBeforeSubmission);
      } catch (error) {
        if (!provider || error instanceof StripeAutopayPreparationError) throw error;
        submissionPossible = true;
        // Stripe may have accepted the request before the connection failed. Leave processing for intent lookup; never charge blindly.
        logger.error('[AutopayService] Stripe charge response was lost; attempt left processing for recovery', { tenantId: this.tenantId, attemptId: attempt.attempt_id, error });
        return { status: 'processing', processingStartedAt: new Date(attempt.updated_at).toISOString() };
      }
      if (!result) {
        await this.cancelVerifiedAttempt(attemptId);
        const latest = await this.table('invoice_autopay_attempts').where({ attempt_id: attemptId }).first();
        return latest?.status === 'cancelled'
          ? { status: 'cancelled', reason: 'not_direct_owner' }
          : this.outcomeForExistingAttempt(attemptId, latest);
      }
      submissionPossible = true;
      if (result.status === 'succeeded') {
        await this.table('invoice_autopay_attempts').where({ attempt_id: attemptId, status: 'processing' })
          .update({ payment_intent_id: result.paymentIntentId });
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
      if (claimedHere && !submissionPossible) {
        // The activity can retry the same attempt and verify collection again.
        await this.table('invoice_autopay_attempts')
          .where({ attempt_id: attemptId, status: 'processing', payment_intent_id: null, is_ach: false })
          .update({ status: 'scheduled', submission_pending: null, updated_at: this.knex.fn.now() });
      }
      throw error;
    }
  }

  private async cancelVerifiedAttempt(attemptId: string): Promise<void> {
    await this.cancelProcessingAttemptById(attemptId);
  }

  private async cancelProcessingAttemptById(attemptId: string): Promise<void> {
    await this.table('invoice_autopay_attempts').where({ attempt_id: attemptId, status: 'processing', is_ach: false })
      .update({ status: 'cancelled', processed_at: this.knex.fn.now(), updated_at: this.knex.fn.now() });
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
    const collection = await this.verifyCollection(attempt.invoice_id, attempt.attempt_id, true);
    // A pending credit drawdown is a wait, not a refusal: the debit keeps its
    // attempt and collects the net amount once the credit has committed.
    if (collection.reason === 'credit-held') throw new Error('Invoice credit resolution is still pending');
    if (!ownerPermitsDirectAutopay(collection) || isCollectionHold(collection.reason)) {
      return this.abandonBankAttempt(attempt.attempt_id, 'not_direct_owner');
    }
    // Credit recovery releases an invoice only to the authorization it captured.
    const { creditRelease, initialCreditResolved } = collection;
    const releasedElsewhere = (creditRelease && !creditRelease.enrollment && !creditRelease.legacyMandate)
      || (creditRelease?.enrollment && !await this.enrollmentForAttempt(attempt, creditRelease.enrollment).first('billing_profile_id'))
      || (initialCreditResolved && !await this.hasEligibleOriginalEnrollment(attempt));
    const eligible = !releasedElsewhere && (config?.settings as any)?.autopayEnabled === true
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
    const { creditRelease, reason, providerError } = await resolveInvoiceCollectionOwner({
      tenantId: this.tenantId, invoiceId: attempt.invoice_id, purpose: 'autopay', knex: this.knex,
    });
    if (reason === 'provider-error') throw new Error('Unable to establish invoice collection ownership', { cause: providerError });
    if (creditRelease && !creditRelease.enrollment && !creditRelease.legacyMandate) return { status: 'none' };
    const enrollment = await this.enrollmentForAttempt(attempt, creditRelease?.enrollment).first();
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
    return this.knex.transaction(async (trx) => {
      const guarded = new AutopayService(this.tenantId, trx);
      await guarded.table('invoices').where({ invoice_id: previous.invoice_id }).forUpdate().first('invoice_id');
      return guarded.createRetryUnderInvoiceLock(previousAttemptId, retryAtIso);
    });
  }

  private async createRetryUnderInvoiceLock(previousAttemptId: string, retryAtIso: string): Promise<{ attemptId: string; scheduledFor: string } | { status: 'skip' }> {
    const previous = await this.table('invoice_autopay_attempts').where({ attempt_id: previousAttemptId }).forUpdate().first();
    if (!previous) throw new Error(`Auto-pay attempt ${previousAttemptId} does not exist`);
    if (previous.is_ach && previous.status !== 'scheduled') throw new Error('Stripe bank debits require review before collecting again');
    if (previous.failure_code === LEGACY_FAILURE_DURING_CREDIT_HOLD) {
      throw new Error('Cannot retry a legacy payment that failed during initial credit recovery');
    }
    if (previous.status === 'processing' && (previous.submission_pending != null ||
        isProtectedLegacyAttempt(previous, await this.readAutopayOwnership(previous.invoice_id)))) {
      throw new Error('Cannot retry while the recovered Stripe autopay outcome is unresolved');
    }
    const existingRetry = await this.table('invoice_autopay_attempts').where({ invoice_id: previous.invoice_id,
      attempt_number: Number(previous.attempt_number) + 1 }).whereIn('status', ['scheduled', 'processing']).first();
    if (existingRetry) return { attemptId: existingRetry.attempt_id, scheduledFor: new Date(existingRetry.scheduled_for).toISOString() };
    if ((previous.submission_pending != null && !['scheduled', 'failed', 'requires_action'].includes(previous.status)) ||
        (previous.status === 'cancelled' && previous.failure_code === 'no_intent_found')) {
      // A repayment hold also cancels claims that carry the recovery marker. A job
      // queued before the hold ends as a skip instead of failing on every retry.
      if ((await this.verifyCollection(previous.invoice_id)).reason === 'algapay-collection-conflict') return { status: 'skip' };
      throw new Error('Cannot retry a closed recovered autopay attempt');
    }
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

  /** True when reconciliation of this attempt may submit its reserved charge again. */
  async hasRecoveredSubmission(attemptId: string): Promise<boolean> {
    const attempt = await this.table('invoice_autopay_attempts').where({ attempt_id: attemptId })
      .first('status', 'is_ach', 'stripe_submission_started_at', 'submission_pending', 'submission_reservation');
    // A reserved bank debit that was never sent is also submitted by reconciliation.
    if (attempt?.is_ach && attempt.status === 'processing' && !attempt.stripe_submission_started_at) return true;
    return attempt?.submission_pending != null || attempt?.submission_reservation != null;
  }

  async reconcileAttempt(attemptId: string, noIntentFound = false): Promise<any> {
    return this.reconcile(attemptId, noIntentFound, true);
  }

  private async reconcile(attemptId: string, noIntentFound: boolean, asMainForOrdinary: boolean): Promise<any> {
    const attempt = await this.table('invoice_autopay_attempts').where({ attempt_id: attemptId }).first(
      '*', this.knex.raw('created_at::text as created_at_exact, updated_at::text as updated_at_exact'),
    );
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
    if (attempt.status === 'failed' && attempt.failure_code === LEGACY_FAILURE_DURING_CREDIT_HOLD) {
      return HELD_LEGACY_FAILURE_OUTCOME;
    }
    if (attempt.status === 'failed' || attempt.status === 'requires_action') {
      const config = await this.table('payment_provider_configs').where({ provider_type: 'stripe', is_enabled: true }).first();
      const retryDays: number[] = Array.isArray(config?.settings?.autopayRetryDays) ? config.settings.autopayRetryDays : [3, 5, 7];
      const classification = classifyAutopayFailure(attempt.failure_code, attempt.decline_code, Number(attempt.attempt_number), retryDays.length);
      const nextRetryAt = retryAt(new Date(), retryDays, Number(attempt.attempt_number));
      return { status: attempt.status, retryAt: classification.retryable && !classification.hardDecline ? nextRetryAt?.toISOString() ?? null : null, hard: classification.hardDecline };
    }
    const reservation = attempt.submission_reservation as AutopaySubmissionReservation | null;
    const ownership = attempt.submission_pending !== true && !reservation
      ? await this.readAutopayOwnership(attempt.invoice_id) : undefined;
    if (asMainForOrdinary && ownership && !ownership.initialCreditResolved &&
        ownership.reason !== 'credit-held' && ownership.reason !== 'provider-error') {
      return this.reconcileOrdinaryAttempt(attempt, noIntentFound);
    }
    if (attempt.status !== 'processing') return this.outcomeForExistingAttempt(attemptId, attempt);
    if (attempt.submission_pending === true && !attempt.payment_intent_id) return this.executeAttempt(attemptId);
    const legacy = ownership && isProtectedLegacyAttempt(attempt, ownership);
    const unresolved = {
      status: 'unresolved',
      processingStartedAt: new Date(attempt.updated_at).toISOString(),
      ...((legacy || attempt.submission_pending != null) && { recoveryPending: true }),
    } as const;
    if ((reservation || legacy) && attempt.failure_code === UNRECORDED_STRIPE_OBSERVATION) return unresolved;
    const creditHeld = legacy && ownership.reason === 'credit-held';
    if (legacy && !ownership.initialCreditResolved && (!creditHeld || !await this.hasLegacySettlementEvidence(attempt))) {
      return unresolved;
    }
    const provider = createStripePaymentProvider(this.tenantId);
    const resolvedCheckout: Stripe.PaymentIntent[] = [];
    let intent;
    let scope: AutopayHistoryScope | null = reservation;
    try {
      if (legacy) {
        const invoice = await this.table('invoices').where({ invoice_id: attempt.invoice_id }).first();
        const identity = await this.legacyHistoryIdentity(attempt, invoice);
        if (!identity) return unresolved;
        scope = { ...identity, providerScope: await provider.getAutopayProviderScope() };
      }
      intent = scope
        ? await this.observeAutopayIntent(attempt, scope, provider, async (candidate) => {
            if (!await this.checkoutEvidenceStillResolved(attempt.invoice_id, [candidate])) return false;
            resolvedCheckout.push(candidate);
            return true;
          })
        : attempt.payment_intent_id
          ? await provider.retrieveAttemptPaymentIntent(attemptId, attempt.payment_intent_id)
          : await provider.retrieveAttemptPaymentIntent(attemptId);
      // A fresh provider detects a configuration change during the read.
      if (legacy && intent !== undefined &&
          scope?.providerScope !== await createStripePaymentProvider(this.tenantId).getAutopayProviderScope()) return unresolved;
    } catch (error) {
      if (!legacy && attempt.submission_pending == null) throw error;
      logger.warn('[AutopayService] Stripe autopay evidence unavailable', { attemptId });
      return unresolved;
    }
    if (intent === undefined || (attempt.payment_intent_id && intent?.id !== attempt.payment_intent_id)) return unresolved;
    const terminalFailure = intent?.status === 'requires_payment_method' || intent?.status === 'canceled';
    const heldLegacyFailure = creditHeld && intent !== null && terminalFailure && intent.amount_received === 0 &&
      attempt.payment_intent_id === intent.id;
    if (creditHeld && intent?.status !== 'succeeded' && !heldLegacyFailure) return unresolved;
    if (!intent && reservation) {
      const age = Date.now() - Date.parse(reservation.reservedAt);
      if (age >= 0 && age < AUTOPAY_REPLAY_WINDOW_MS) {
        try {
          const result = await this.executeAttemptInternal(attemptId, reservation, resolvedCheckout);
          return result.status === 'processing' ? unresolved : result;
        } catch {
          logger.warn('[AutopayService] Reserved Stripe autopay could not resume', { attemptId });
          return unresolved;
        }
      }
      if (noIntentFound && age >= AUTOPAY_ABSENCE_AGE_MS) {
        return this.releaseAbsentSubmission(attempt, reservation, resolvedCheckout, unresolved);
      }
      return unresolved;
    }
    if (!intent) {
      if (noIntentFound !== true || attempt.submission_pending != null) return unresolved;
      if (scope && 'createdAt' in scope) {
        if (Date.now() - Date.parse(scope.processingStartedAt) < AUTOPAY_ABSENCE_AGE_MS) return unresolved;
        return this.releaseAbsentSubmission(attempt, scope, resolvedCheckout, unresolved);
      }
      // A negative Stripe Search result does not prove an ambiguous submission
      // had no effect. Keep its ownership until authoritative reconciliation.
      const currentOwnership = await this.readAutopayOwnership(attempt.invoice_id);
      if (currentOwnership.initialCreditResolved || currentOwnership.reason === 'provider-error' ||
          currentOwnership.reason === 'credit-held' ||
          await this.requiresCollectionVerification(attempt.invoice_id)) return unresolved;
      if (isProtectedLegacyAttempt(attempt, currentOwnership)) return { ...unresolved, recoveryPending: true };
      return this.failAttempt(attempt, { status: 'failed', failureCode: 'no_intent_found', message: 'No Stripe payment intent was found after 72 hours' });
    }
    if ((scope || attempt.submission_pending != null) && !await this.matchesRecoveredIntent(attempt, intent, scope)) return unresolved;
    if (intent.status === 'succeeded') {
      const result = await this.completeAttempt(attempt, intent.id, Number(intent.amount_received || intent.amount), await PaymentService.create(this.tenantId), scope);
      return result.status === 'processing' ? unresolved : result;
    }
    if (terminalFailure) {
      const result = await this.failAttempt(attempt, { status: 'failed', paymentIntentId: intent.id, failureCode: intent.last_payment_error?.code, declineCode: intent.last_payment_error?.decline_code, message: intent.last_payment_error?.message }, scope, heldLegacyFailure);
      return result.status === 'processing' ? unresolved : result;
    }
    if (reservation) await this.bindObservedIntent(attempt, reservation, intent.id, false);
    // Protected recovery keeps waiting. Any other workflow would treat unresolved as failed here.
    if (noIntentFound && !('recoveryPending' in unresolved)) throw intentStillOpen(attemptId, intent);
    return unresolved;
  }

  /**
   * Attempts that credit recovery never touched. A Stripe success settles them
   * even if a rolled-back posting is refused, for example because another
   * payment already paid the invoice. Attempts that require collection
   * verification stay unsettled on a refused posting.
   */
  private async reconcileOrdinaryAttempt(attempt: any, noIntentFound: boolean): Promise<any> {
    const attemptId: string = attempt.attempt_id;
    const unresolved = { status: 'unresolved', processingStartedAt: new Date(attempt.updated_at).toISOString() } as const;
    // failAttempt only changes a processing row.
    const fail = async (failure: any) => attempt.status === 'processing'
      ? this.failAttempt(attempt, failure)
      : { status: 'failed', retryAt: null, hard: false } as const;
    const verifyCollection = await this.requiresCollectionVerification(attempt.invoice_id);
    const stripe = createStripePaymentProvider(this.tenantId);
    const intent = verifyCollection && attempt.payment_intent_id
      ? await stripe.retrieveAttemptPaymentIntent(attemptId, attempt.payment_intent_id)
      : !verifyCollection && attempt.submission_pending == null
        ? await stripe.retrieveAttemptPaymentIntent(attemptId, null, { firstMatch: true })
        : await stripe.retrieveAttemptPaymentIntent(attemptId);
    // More than one matching intent is not evidence of absence.
    if (intent === undefined) return unresolved;
    if (!intent) {
      if (!noIntentFound || verifyCollection) return unresolved;
      return fail({ status: 'failed', failureCode: 'no_intent_found', message: 'No Stripe payment intent was found after 72 hours' });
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
      await this.table('invoice_autopay_attempts').where({ attempt_id: attemptId, status: 'processing' })
        .update({ status: 'succeeded', payment_intent_id: intent.id, processed_at: this.knex.fn.now(), updated_at: this.knex.fn.now() });
      return { status: 'succeeded' };
    }
    if (intent.status === 'requires_payment_method' || intent.status === 'canceled') {
      return fail({ status: 'failed', paymentIntentId: intent.id, failureCode: intent.last_payment_error?.code, declineCode: intent.last_payment_error?.decline_code, message: intent.last_payment_error?.message });
    }
    // The 72-hour limit is for a missing intent. This one can still take the money, so fail the workflow
    // instead of cancelling and sending a pay link. The hourly job starts it again and asks Stripe again.
    if (noIntentFound) throw intentStillOpen(attemptId, intent);
    return unresolved;
  }

  private readAutopayOwnership(invoiceId: string) {
    return resolveInvoiceCollectionOwner({ tenantId: this.tenantId, invoiceId, purpose: 'autopay', knex: this.knex });
  }

  private async legacyHistoryIdentity(attempt: any, invoice: any, lockMethod = false): Promise<Omit<LegacyAutopayHistory, 'providerScope'> | undefined> {
    const created = new Date(attempt.created_at);
    const processing = new Date(attempt.updated_at);
    if (!invoice?.finalized_at || ['draft', 'cancelled', 'void'].includes(invoice.status) || invoice.invoice_type === 'credit_note' ||
        attempt.provider_type !== 'stripe' || attempt.created_at == null || attempt.updated_at == null ||
        !Number.isFinite(created.getTime()) || !Number.isFinite(processing.getTime()) ||
        created > processing || processing.getTime() > Date.now() ||
        !Number.isSafeInteger(Number(attempt.amount)) || Number(attempt.amount) <= 0 ||
        typeof attempt.currency !== 'string' || !/^[A-Z]{3}$/.test(attempt.currency) ||
        String(invoice.currency_code ?? 'USD').toUpperCase() !== attempt.currency ||
        (invoice.billing_profile_id && invoice.billing_profile_id !== attempt.billing_profile_id)) return undefined;
    const methods = this.table('payment_methods').where({ payment_method_id: attempt.payment_method_id,
      billing_profile_id: attempt.billing_profile_id, client_id: invoice.client_id, provider_type: 'stripe' })
      .where('created_at', '<=', attempt.updated_at_exact);
    // Parking can advance updated_at while preserving both Stripe IDs.
    // Verify intent evidence against those IDs and check historical association
    // separately before releasing an attempt on absence.
    if (lockMethod) methods.forUpdate();
    const method = await methods.first('external_customer_id', 'external_payment_method_id');
    if (!method || !/^cus_.+/.test(method.external_customer_id ?? '') ||
        !/^pm_.+/.test(method.external_payment_method_id ?? '')) return undefined;
    return {
      createdAt: created.toISOString(), processingStartedAt: processing.toISOString(),
      request: { attemptId: attempt.attempt_id, invoiceId: attempt.invoice_id, amount: Number(attempt.amount),
        currency: attempt.currency, customerId: method.external_customer_id, paymentMethodId: method.external_payment_method_id,
        clientId: invoice.client_id, billingProfileId: attempt.billing_profile_id },
    };
  }

  private async observationScopeStillValid(attempt: any, scope: AutopayHistoryScope, invoice: any, allowCreditHold = false) {
    if (!('createdAt' in scope)) return true;
    const { providerScope: _providerScope, ...snapshot } = scope;
    const ownership = await this.readAutopayOwnership(attempt.invoice_id);
    if (ownership.reason === 'provider-error' ||
        (!ownership.initialCreditResolved && !(allowCreditHold && ownership.reason === 'credit-held'))) return false;
    return JSON.stringify(await this.legacyHistoryIdentity(attempt, invoice, true)) === JSON.stringify(snapshot);
  }

  private autopayObservationRows(attempt: { attempt_id: string; invoice_id: string }) {
    return this.table('payment_webhook_events').where({
      provider_type: 'stripe', event_type: AUTOPAY_HISTORY_READ, invoice_id: attempt.invoice_id,
    }).whereRaw("event_data->>'attempt_id' = ?", [attempt.attempt_id]);
  }

  private reclaimAutopayReads(
    trx: Knex.Transaction, attempt: { attempt_id: string; invoice_id: string },
    scope: AutopayHistoryScope,
  ) {
    return reclaimAbandonedStripeObservations(this.autopayObservationRows(attempt)
      .whereRaw('event_data->? = ?::jsonb', ['createdAt' in scope ? 'legacy_attempt' : 'reservation', JSON.stringify(scope)])
      .whereRaw("event_data->'payment_intent_ids' = '[]'::jsonb")
      .whereRaw("event_data->>'succeeded_intent_id' IS NULL")
      .whereRaw("event_data->'checkout_evidence' IS NULL")
      .whereRaw("event_data->>'unidentified_evidence' IS NULL"), trx, 'repeatable-read');
  }

  private reservedSubmission(attempt: any, reservation: AutopaySubmissionReservation, intentId?: string) {
    return this.table('invoice_autopay_attempts').where({
      attempt_id: attempt.attempt_id, invoice_id: attempt.invoice_id, status: 'processing',
      idempotency_key: reservation.request.idempotencyKey,
      amount: reservation.request.amount, currency: reservation.request.currency, provider_type: 'stripe',
    }).where((query) => {
      query.whereNull('payment_intent_id');
      if (intentId) query.orWhere({ payment_intent_id: intentId });
    }).whereRaw('submission_reservation = ?::jsonb', [JSON.stringify(reservation)])
      .whereRaw('failure_code IS DISTINCT FROM ?', [UNRECORDED_STRIPE_OBSERVATION]);
  }

  private observedSubmission(attempt: any, scope: AutopayHistoryScope, intentId?: string) {
    if (!('createdAt' in scope)) return this.reservedSubmission(attempt, scope, intentId);
    return this.table('invoice_autopay_attempts').where({
      attempt_id: attempt.attempt_id, invoice_id: attempt.invoice_id, status: 'processing',
      billing_profile_id: attempt.billing_profile_id, payment_method_id: attempt.payment_method_id,
      amount: attempt.amount, currency: attempt.currency, provider_type: 'stripe',
      created_at: attempt.created_at_exact, updated_at: attempt.updated_at_exact, failure_code: attempt.failure_code,
    }).whereNull('submission_pending').whereNull('submission_reservation')
      .where((intent) => {
        if (attempt.payment_intent_id) {
          intent.where({ payment_intent_id: attempt.payment_intent_id });
        } else {
          intent.whereNull('payment_intent_id');
          if (intentId) intent.orWhere({ payment_intent_id: intentId });
        }
      }).whereRaw('failure_code IS DISTINCT FROM ?', [UNRECORDED_STRIPE_OBSERVATION]);
  }

  private async bindObservedIntent(attempt: any, scope: AutopayHistoryScope, intentId: string, succeeded: boolean) {
    return this.knex.transaction(async (trx) => {
      const guarded = new AutopayService(this.tenantId, trx);
      const invoice = await guarded.table('invoices').where({ invoice_id: attempt.invoice_id }).forUpdate().first();
      const claim = guarded.observedSubmission(attempt, scope, intentId);
      if (!invoice || !await claim.clone().forUpdate().first('attempt_id') ||
          !await guarded.observationScopeStillValid(attempt, scope, invoice, succeeded) ||
          !await guarded.canResolveObservedIntent(trx, attempt, scope, intentId, succeeded)) return 0;
      return claim.update({ payment_intent_id: intentId });
    });
  }

  private async canResolveObservedIntent(trx: Knex.Transaction, attempt: any, scope: AutopayHistoryScope, intentId: string, succeeded: boolean) {
    const history = await this.resolvedAutopayObservations(trx, attempt, scope);
    return !!history && history.every(({ event_data }) =>
      event_data.payment_intent_ids.every((id) => id === intentId) &&
      !event_data.checkout_evidence?.some((checkout) => checkout.id === intentId) &&
      (succeeded || !event_data.succeeded_intent_id));
  }

  private async canReleaseAbsentIntent(trx: Knex.Transaction, attempt: any, scope: AutopayHistoryScope) {
    const history = await this.resolvedAutopayObservations(trx, attempt, scope);
    return !!history && history.every(({ event_data, processed }) =>
      (processed || !!event_data.checkout_evidence?.length) &&
      event_data.payment_intent_ids.length === 0 && !event_data.succeeded_intent_id);
  }

  private async resolvedAutopayObservations(trx: Knex.Transaction, attempt: any, scope: AutopayHistoryScope) {
    // The invoice and attempt locks exclude new reads. Skip receipts held by a
    // live reader, then re-read all evidence while holding the abandoned rows.
    const abandoned = new Set(await lockAbandonedStripeObservations(
      this.autopayObservationRows(attempt).where({ processed: false }), trx,
    ));
    const history = await this.readAutopayObservations(attempt, scope);
    if (!history.every((row) => row.same_scope && row.processing_status !== 'failed' &&
      !row.event_data.unidentified_evidence && (row.processed || (abandoned.has(row.event_id) &&
        (row.repeatable || row.event_data.payment_intent_ids.length > 0 || row.event_data.checkout_evidence?.length))))) return undefined;
    const checkout = new Map<string, AutopayCheckoutEvidence>();
    for (const { event_data } of history) {
      for (const evidence of event_data.checkout_evidence ?? []) checkout.set(JSON.stringify(evidence), evidence);
    }
    return await this.checkoutEvidenceStillResolved(attempt.invoice_id, [...checkout.values()]) ? history : undefined;
  }

  private async readAutopayObservations(attempt: any, scope: AutopayHistoryScope): Promise<AutopayObservation[]> {
    const receipts = await this.autopayObservationRows(attempt).select(
      'event_id', 'event_data', 'processed', 'processing_status', this.knex.raw(
        "event_data->? = ?::jsonb as same_scope", ['createdAt' in scope ? 'legacy_attempt' : 'reservation', JSON.stringify(scope)],
      ), this.knex.raw("(event_data->>? = 'true' OR event_data->>? = 'true') IS TRUE as repeatable", [
        STRIPE_OBSERVATION_BEFORE_PROVIDER, STRIPE_OBSERVATION_REPEATABLE_READ,
      ]),
    );
    // PaymentService stores signed deliveries before notifying autopay.
    // A failure event establishes the reference, not its current outcome.
    const deliveries: { event_id: string; event_type: string; intent_id: string | null }[] = await this.table('payment_webhook_events')
      .where({ provider_type: 'stripe' }).whereIn('event_type', ['payment_intent.succeeded', 'payment_intent.payment_failed'])
      .whereRaw("event_data #>> '{data,object,metadata,autopay_attempt_id}' = ?", [attempt.attempt_id])
      .select('event_id', 'event_type', this.knex.raw("event_data #>> '{data,object,id}' as intent_id"));
    return receipts.concat(deliveries.map(({ event_id, event_type, intent_id }) => ({
      event_id, processed: true, processing_status: 'completed', same_scope: true, repeatable: false,
      event_data: typeof intent_id === 'string' && /^pi_.+/.test(intent_id)
        ? { payment_intent_ids: [intent_id], ...(event_type === 'payment_intent.succeeded' && { succeeded_intent_id: intent_id }) }
        : { payment_intent_ids: [], unidentified_evidence: true },
    })));
  }

  private async observeAutopayIntent(
    attempt: any,
    scope: AutopayHistoryScope,
    provider: ReturnType<typeof createStripePaymentProvider>,
    isResolvedCheckout: (candidate: Stripe.PaymentIntent) => Promise<boolean>,
  ): Promise<Stripe.PaymentIntent | null | undefined> {
    const legacy = 'createdAt' in scope;
    let intent = !legacy && attempt.payment_intent_id
      ? await provider.observeReservedAutopayIntent(scope, attempt.payment_intent_id)
      : await this.readAutopayIntentHistory(attempt, scope, provider, isResolvedCheckout);
    if (intent === undefined || (attempt.payment_intent_id && (!legacy || intent) && intent?.id !== attempt.payment_intent_id)) return undefined;

    const history = await this.readAutopayObservations(attempt, scope);
    if (history.some((row) => !row.same_scope || row.processing_status === 'failed' || row.event_data.unidentified_evidence)) return undefined;
    const ids = new Set<string>(history.flatMap((row) => row.event_data.payment_intent_ids));
    if (attempt.payment_intent_id) ids.add(attempt.payment_intent_id);
    if (ids.size > 1 || (intent && ids.size && !ids.has(intent.id))) return undefined;
    if (!intent && ids.size === 1) {
      const pending = history.filter((row) => !row.processed);
      if (pending.some((row) => !row.repeatable &&
          !row.event_data.payment_intent_ids.length && !row.event_data.checkout_evidence?.length)) return undefined;
      if (pending.length) {
        // A live worker's key-share lock keeps the remaining pages in play.
        // An abandoned receipt still carries its committed identity.
        const abandoned = await this.autopayObservationRows(attempt)
          .whereIn('event_id', pending.map((row) => row.event_id)).forUpdate().skipLocked().pluck('event_id');
        if (abandoned.length !== pending.length) return undefined;
      }
      const [observedId] = ids;
      intent = legacy
        ? await this.readAutopayIntentHistory(attempt, scope, provider, isResolvedCheckout, observedId)
        : await provider.observeReservedAutopayIntent(scope, observedId);
      if (intent?.id !== observedId) return undefined;
    }
    if (intent && intent.status !== 'succeeded' && history.some((row) => row.event_data.succeeded_intent_id)) return undefined;
    return intent;
  }

  private async readAutopayIntentHistory(
    attempt: any,
    scope: AutopayHistoryScope,
    provider: ReturnType<typeof createStripePaymentProvider>,
    isResolvedCheckout: (candidate: Stripe.PaymentIntent) => Promise<boolean>,
    observedIntentId: string | null = null,
  ): Promise<Stripe.PaymentIntent | null | undefined> {
    const event = { provider_type: 'stripe', external_event_id: `psa:autopay-read:${randomUUID()}`, event_type: AUTOPAY_HISTORY_READ } as const;
    const owner = { tenant: this.tenantId, invoice_id: attempt.invoice_id };
    const paymentIntentIds = new Set<string>();
    const checkoutEvidence = new Map<string, AutopayCheckoutEvidence>();
    let succeededIntent: string | undefined;
    let unidentifiedEvidence = false;
    const data = () => ({
      attempt_id: attempt.attempt_id, ...('createdAt' in scope ? { legacy_attempt: scope } : { reservation: scope }),
      payment_intent_ids: [...paymentIntentIds],
      succeeded_intent_id: succeededIntent, unidentified_evidence: unidentifiedEvidence || undefined,
      checkout_evidence: checkoutEvidence.size ? [...checkoutEvidence.values()] : undefined,
    });
    const reserved = await this.knex.transaction(async (trx) => {
      const guarded = new AutopayService(this.tenantId, trx);
      const invoice = await guarded.table('invoices').where({ invoice_id: attempt.invoice_id }).forUpdate().first();
      if (!invoice || !await guarded.observedSubmission(attempt, scope, attempt.payment_intent_id).forUpdate().first('attempt_id') ||
          !await guarded.observationScopeStillValid(attempt, scope, invoice, true)) return false;
      await reserveStripeObservation(guarded.table('payment_webhook_events'), event, owner, data(), true);
      return true;
    });
    if (!reserved) return undefined;

    const receipt = this.autopayObservationRows(attempt).where(event).where({ processed: false, processing_status: 'processing' });
    // Keep the exact submission processing if the receipt store is unavailable.
    // This is an uncertainty hold, never a decline or permission to retry.
    const retainUncertainty = () => retainFailedStripeObservation(receipt, () =>
      this.observedSubmission(attempt, scope, attempt.payment_intent_id).update({
        failure_code: UNRECORDED_STRIPE_OBSERVATION, updated_at: this.knex.fn.now(),
      }));
    let writePending = false;
    let storedOnReceipt = false;
    let storedOnFallback = false;
    let acceptingEvidence = false;
    let intent: Stripe.PaymentIntent | null | undefined;
    const completed = { processed: true, processing_status: 'completed', processed_at: this.knex.fn.now() };
    try {
      intent = await this.knex.transaction(async (trx) => {
        if (!await lockStripeObservation(receipt, trx, true)) return undefined;
        writePending = true;
        if (await startStripeObservation(receipt, this.knex, 'repeatable-read') !== 1) return undefined;
        writePending = false;
        return provider.observeReservedAutopayIntent(scope, observedIntentId, isResolvedCheckout, async (candidates, unidentified, checkout) => {
          // Build the entire observation before the first fallible receipt
          // write so fallback retains every exact identity on this page.
          unidentifiedEvidence ||= Boolean(unidentified);
          for (const evidence of checkout ?? []) checkoutEvidence.set(JSON.stringify(evidence), evidence);
          for (const candidate of candidates) {
            if (typeof candidate.id !== 'string' || candidate.id.length === 0) {
              unidentifiedEvidence = true;
              continue;
            }
            paymentIntentIds.add(candidate.id);
            if (candidate.status === 'succeeded') succeededIntent = candidate.id;
          }

          writePending = true;
          try {
            if (!acceptingEvidence) {
              if (await beginStripeObservationEvidence(receipt, this.knex) !== 1) {
                throw new Error('Stripe autopay observation could not start recording evidence');
              }
              acceptingEvidence = true;
            }
            if (await receipt.clone().update({ event_data: data() }) !== 1) {
              throw new Error('Stripe autopay observation receipt no longer exists');
            }
            storedOnReceipt = true;
          } catch (error) {
            try {
              // Publish independently before releasing reader ownership.
              await this.table('payment_webhook_events').insert({
                ...event, ...owner, ...completed, event_data: data(),
                external_event_id: `psa:autopay-read:${randomUUID()}`,
              });
              storedOnFallback = true;
              writePending = false;
            } catch (fallbackError) {
              await retainUncertainty();
              throw new AggregateError([error, fallbackError], 'Stripe autopay evidence writes failed');
            }
            throw error;
          }
          writePending = false;

          if (unidentifiedEvidence) return false;
          for (const candidate of candidates) {
            if (!await this.matchesRecoveredIntent(attempt, candidate, scope)) return false;
          }
          return true;
        });
      });
    } finally {
      // Keep incomplete reads and malformed evidence. A successful fallback
      // closes the original receipt while retaining both records.
      if (!writePending) {
        if (storedOnReceipt || storedOnFallback) {
          await receipt.clone().update(completed);
        } else if (intent === null) {
          await receipt.clone().delete();
        }
      }
    }
    return intent;
  }

  private async matchesRecoveredIntent(attempt: any, intent: Stripe.PaymentIntent, scope: AutopayHistoryScope | null) {
    const reservation = scope && 'reservedAt' in scope ? scope : null;
    if (reservation && (reservation.request.amount !== Number(attempt.amount)
      || reservation.request.currency !== attempt.currency || reservation.request.idempotencyKey !== attempt.idempotency_key
      || reservation.request.attemptId !== attempt.attempt_id || reservation.request.invoiceId !== attempt.invoice_id
      || reservation.request.billingProfileId !== attempt.billing_profile_id)) return false;
    if (scope && (!isStripeIntentStatus(intent.status) || typeof intent.currency !== 'string' ||
      !Number.isSafeInteger(intent.amount_received) || intent.amount_received < 0 || intent.amount_received > intent.amount ||
      ((intent.status === 'canceled' || intent.status === 'requires_payment_method') && intent.amount_received !== 0))) return false;
    const invoice = scope ? null : await this.table('invoices').where({ invoice_id: attempt.invoice_id }).first('client_id');
    const method = scope ? null : await this.table('payment_methods')
      .where({ payment_method_id: attempt.payment_method_id }).first('external_customer_id', 'external_payment_method_id');
    const customerId = typeof intent.customer === 'string' ? intent.customer : intent.customer?.id;
    const paymentMethod = intent.payment_method ?? intent.last_payment_error?.payment_method;
    const paymentMethodId = typeof paymentMethod === 'string' ? paymentMethod : paymentMethod?.id;
    const metadata = intent.metadata ?? {};
    return !!customerId && customerId === (scope?.request.customerId ?? method?.external_customer_id)
      && !!paymentMethodId && paymentMethodId === (scope?.request.paymentMethodId ?? method?.external_payment_method_id)
      && metadata.tenant_id === this.tenantId && metadata.invoice_id === attempt.invoice_id
      && metadata.autopay_attempt_id === attempt.attempt_id && metadata.billing_profile_id === attempt.billing_profile_id
      && metadata.client_id === (scope?.request.clientId ?? invoice?.client_id)
      && intent.amount === Number(attempt.amount) && intent.currency?.toUpperCase() === attempt.currency.toUpperCase()
      && (intent.status !== 'succeeded' || intent.amount_received === Number(attempt.amount));
  }

  private postedCheckoutPayments(invoiceId: string, currency: string) {
    const link = this.table('invoice_payment_links as checkout')
      .where({ 'checkout.invoice_id': invoiceId, 'checkout.provider_type': 'stripe',
        'checkout.status': 'completed', 'checkout.currency': currency.toUpperCase() })
      .whereNull('checkout.credit_recovery_checkout')
      .whereRaw("checkout.metadata->>'expire_state' = 'confirmed'")
      .whereRaw("checkout.metadata->>'payment_intent' = payment.reference_number")
      .select('checkout.link_id');
    const autopay = this.table('invoice_autopay_attempts as autopay')
      .whereRaw('autopay.payment_intent_id = payment.reference_number').select('autopay.attempt_id');
    return this.table('invoice_payments as payment').where({
      'payment.invoice_id': invoiceId, 'payment.payment_method': 'stripe', 'payment.status': 'completed',
    }).where('payment.amount', '>', 0).whereExists(link).whereNotExists(autopay);
  }

  private async isVerifiedCancelledCheckout(invoiceId: string, intent: AutopayCheckoutEvidence): Promise<boolean> {
    if (intent.amount_received !== 0) return false;
    const receipts = stripeCheckoutIntentReceipts(
      this.knex, this.tenantId, invoiceId, this.knex.raw('link.link_id::text'), this.knex.ref('link.external_link_id'),
    ).whereRaw(`${EXPIRATION_RECEIPT_INTENT} = ?`, [intent.id]);
    const cancelled = receipts.clone()
      .where({ event_type: SCHEDULED_CHECKOUT_READ, processed: true, processing_status: 'completed' })
      .whereRaw("event_data->>? = 'true'", [CHECKOUT_INTENT_CANCELLED])
      .whereRaw("event_data #>> '{data,object,payment_status}' = 'unpaid'")
      .select('event_id');
    const payment = this.table('invoice_payments').where({ payment_method: 'stripe', reference_number: intent.id })
      .where('amount', '>', 0).select('payment_id');
    const autopay = this.table('invoice_autopay_attempts').where({ payment_intent_id: intent.id }).select('attempt_id');

    // Protected expiration retains the exact intent on its expired link or
    // records a verified cancellation for that same link and session.
    return Boolean(await this.table('invoice_payment_links as link').where({
      'link.invoice_id': invoiceId, 'link.provider_type': 'stripe',
      'link.status': 'expired', 'link.currency': intent.currency.toUpperCase(),
    }).whereNull('link.credit_recovery_checkout')
      .where((link) => link.whereRaw("link.metadata->>'payment_intent' = ?", [intent.id])
        .orWhere((receipt) => receipt.whereRaw("link.metadata->>'payment_intent' IS NULL").whereExists(cancelled)))
      .whereNotExists(receipts.clone().whereRaw("event_data #>> '{data,object,payment_status}' = 'paid'").select('event_id'))
      .whereNotExists(unresolvedCompletedCheckoutObservations(this.knex, this.tenantId, invoiceId))
      .whereNotExists(payment).whereNotExists(autopay).first('link.link_id'));
  }

  private async checkoutEvidenceStillResolved(invoiceId: string, intents: AutopayCheckoutEvidence[]) {
    const terminal = new Map<string, AutopayCheckoutEvidence>();
    for (const intent of intents) {
      if (intent.status !== 'succeeded' && intent.status !== 'canceled') continue;
      const prior = terminal.get(intent.id);
      if (prior && (prior.status !== intent.status || prior.amount_received !== intent.amount_received ||
          prior.currency.toUpperCase() !== intent.currency.toUpperCase() ||
          (prior.amount !== undefined && intent.amount !== undefined && prior.amount !== intent.amount))) return false;
      if (!prior || intent.amount !== undefined) terminal.set(intent.id, intent);
    }

    // A later terminal observation can settle a pending Checkout only by
    // exact reference, currency and requested amount. Never discard a
    // conflicting terminal observation or an already received amount.
    for (const intent of intents) {
      const resolved = terminal.get(intent.id);
      if (!resolved || resolved.currency.toUpperCase() !== intent.currency.toUpperCase() ||
          (intent.amount !== undefined && intent.amount !== resolved.amount) ||
          intent.amount_received > resolved.amount_received) return false;
    }
    for (const intent of terminal.values()) {
      if (intent.status === 'canceled') {
        if (!await this.isVerifiedCancelledCheckout(invoiceId, intent)) return false;
        continue;
      }
      if (intent.status !== 'succeeded' || !Number.isSafeInteger(intent.amount_received) || intent.amount_received <= 0) return false;
      if (!await this.postedCheckoutPayments(invoiceId, intent.currency)
        .where({ 'payment.reference_number': intent.id, 'payment.amount': intent.amount_received })
        .first('payment.payment_id')) return false;
    }
    return true;
  }

  private async releaseAbsentSubmission(attempt: any, scope: AutopayHistoryScope, resolvedCheckout: Stripe.PaymentIntent[], unresolved: object) {
    const released = await this.knex.transaction(async (trx) => {
      const guarded = new AutopayService(this.tenantId, trx);
      const invoice = await guarded.table('invoices').where({ invoice_id: attempt.invoice_id }).forUpdate().first();
      const claim = guarded.observedSubmission(attempt, scope);
      const legacy = 'createdAt' in scope;
      // Compare the original timestamp at PostgreSQL precision before closing.
      if (legacy) claim.whereRaw("updated_at <= ?::timestamptz - interval '72 hours'", [new Date()]);
      if (!invoice || !await claim.clone().forUpdate().first()) return false;
      if (legacy) {
        if (!await guarded.observationScopeStillValid(attempt, scope, invoice)) return false;
        // The method is locked by scope validation. Empty history cannot
        // establish absence if a Stripe import may have reassigned the row.
        if (!await guarded.table('payment_methods').where({ payment_method_id: attempt.payment_method_id })
          .where('updated_at', '<=', attempt.updated_at_exact).first('payment_method_id')) return false;
      }
      await guarded.reclaimAutopayReads(trx, attempt, scope);
      if (!await guarded.canReleaseAbsentIntent(trx, attempt, scope)) return false;
      if (invoice.client_id !== scope.request.clientId ||
          String(invoice.currency_code ?? 'USD').toUpperCase() !== scope.request.currency.toUpperCase()) return false;
      if (await listOutstandingInvoicePaymentLinks(trx, this.tenantId, attempt.invoice_id).first('link.link_id')) return false;
      if (!await guarded.checkoutEvidenceStillResolved(attempt.invoice_id, resolvedCheckout)) return false;

      const payments = guarded.table('invoice_payments').where({ invoice_id: attempt.invoice_id });
      const total = await payments.clone().sum('amount as total').first();
      const balanceDue = computeBalanceDue({ totalAmount: Number(invoice.total_amount), creditApplied: Number(invoice.credit_applied ?? 0),
        totalPaid: Number(total?.total ?? 0) });
      if (legacy && (!Number.isSafeInteger(balanceDue) || await payments.clone()
        .where((payment) => payment.whereNull('status').orWhereNot({ status: 'completed' }))
        .first('payment_id'))) return false;

      if (!legacy) {
        const postedSinceReservation = payments.select('amount', 'status');
        // Use the ledger rows present under the reservation lock. Older
        // reservations predate this snapshot, so use posting time for those.
        if (scope.existingPaymentIds) {
          postedSinceReservation.whereNotIn('payment_id', scope.existingPaymentIds);
        } else {
          postedSinceReservation.where('created_at', '>', new Date(scope.reservedAt));
        }
        let confirmedAmount = 0;
        for (const payment of await postedSinceReservation) {
          const amount = Number(payment.amount);
          if (payment.status !== 'completed' || !Number.isSafeInteger(amount) || amount <= 0) return false;
          confirmedAmount += amount;
        }
        if (!Number.isSafeInteger(balanceDue) || !Number.isSafeInteger(confirmedAmount) ||
            scope.request.amount - confirmedAmount !== balanceDue) return false;
      }
      return (await claim.update({
        status: 'cancelled', failure_code: 'no_intent_found', processed_at: trx.fn.now(), updated_at: trx.fn.now(),
      })) === 1;
    });
    if (released) return { status: 'cancelled', reason: 'no_intent_found' } as const;
    const current = await this.table('invoice_autopay_attempts').where({ attempt_id: attempt.attempt_id }).first();
    return current?.status === 'processing' ? unresolved : this.outcomeForExistingAttempt(attempt.attempt_id, current);
  }

  async finishAutopayWithFallback(invoiceId: string, attemptId: string | undefined, reason: string): Promise<void> {
    const attempt = attemptId ? await this.table('invoice_autopay_attempts').where({ attempt_id: attemptId }).first() : null;
    if (attempt?.is_ach && attempt.stripe_submission_started_at) return; // Submitted ACH uses the durable effects.
    const ownership = await resolveInvoiceCollectionOwner({
      tenantId: this.tenantId, invoiceId, purpose: 'autopay', knex: this.knex,
    });
    if (ownership.reason === 'credit-held' || ownership.reason === 'provider-error'
        || (ownership.initialCreditResolved && !ownerPermitsDirectAutopay(ownership))) return;
    const verifyCollection = await this.requiresCollectionVerification(invoiceId);
    if (verifyCollection && await getAlgaPayDelegationPromptSuppression(this.knex, this.tenantId, invoiceId)) return;
    if (attemptId) {
      const attempt = () => this.table('invoice_autopay_attempts').where({ attempt_id: attemptId, invoice_id: invoiceId });
      const current = await attempt().first();
      const processing = current?.status === 'processing';
      const protectedAttempt = verifyCollection || ownership.initialCreditResolved || current?.submission_pending != null;
      if (processing && protectedAttempt) return;
      if ((current?.status === 'succeeded' && protectedAttempt) ||
          current?.failure_code === LEGACY_FAILURE_DURING_CREDIT_HOLD ||
          (current?.status === 'cancelled' && current.failure_code === 'no_intent_found' &&
            current.submission_pending == null && current.submission_reservation == null)) return;
      if (current?.status === 'scheduled' || processing) {
        const cancellable = attempt().where({ status: current.status });
        // An unsubmitted bank debit stays with its reservation; only the ACH path closes it.
        if (processing) cancellable.where({ submission_pending: null, is_ach: false });
        const cancelled = await cancellable.update({
          status: 'cancelled', processed_at: this.knex.fn.now(), updated_at: this.knex.fn.now(),
        });
        if (cancelled !== 1 && protectedAttempt) return;
      }
    }
    if (await this.table('invoice_autopay_attempts').where({ invoice_id: invoiceId, status: 'processing' })
      .modify((query) => { if (!ownership.initialCreditResolved) query.whereNotNull('submission_pending'); })
      .first('attempt_id')) return;
    if (ownership.initialCreditResolved
        && await listUnresolvedStripeCheckoutLinks(this.knex, this.tenantId, invoiceId).first('link.link_id')) return;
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
      failedAt, amount: attempt?.is_ach ? Number(attempt.amount) : ownership.initialCreditResolved ? balanceDue : Number(invoice.total_amount), currency: invoice.currency_code ?? 'USD', method: 'stripe', failureCode: attempt?.is_ach ? attempt.failure_code : reason,
      failureMessage: remediation || (reason === 'payment_failed' ? 'Auto-pay attempts were exhausted' : 'Auto-pay is no longer available for this billing profile'), retryable: false }),
      ctx: { tenantId: this.tenantId, occurredAt: failedAt, actor: { actorType: 'SYSTEM' } },
      idempotencyKey: `autopay_fallback:${attemptId ?? invoiceId}${reason === 'ach_returned' ? ':returned' : ''}` });
  }

  async cancelAttemptById(attemptId: string): Promise<void> {
    await this.table('invoice_autopay_attempts').where({ attempt_id: attemptId }).where({ status: 'scheduled' })
      .update({ status: 'cancelled', processed_at: this.knex.fn.now(), updated_at: this.knex.fn.now() });
  }

  private async effectiveProfileId(invoice: { billing_profile_id?: string | null; client_id: string }): Promise<string | undefined> {
    return invoice.billing_profile_id ?? (await this.table('client_billing_profiles')
      .where({ client_id: invoice.client_id, is_default: true }).first('billing_profile_id'))?.billing_profile_id;
  }

  private enabledEnrollment(profileId: string, binding?: DirectAutopayEnrollmentBinding) {
    const query = this.table('billing_profile_autopay').where({ billing_profile_id: profileId, is_enabled: true });
    if (binding) {
      query.where({ billing_profile_id: binding.billing_profile_id, payment_method_id: binding.payment_method_id })
        .whereRaw('extract(epoch from authorized_at)::text = ?', [binding.authorized_at_epoch]);
    }
    return query;
  }

  private enrollmentForAttempt(
    attempt: AutopayAttemptIdentity,
    binding?: DirectAutopayEnrollmentBinding,
  ) {
    const enrollment = this.enabledEnrollment(attempt.billing_profile_id, binding);
    if (binding) {
      // Recovery may have captured consent granted after the attempt was scheduled.
      // Compare in PostgreSQL so a same-card replacement within a millisecond is visible.
      enrollment.where({ payment_method_id: attempt.payment_method_id })
        .where('authorized_at', '<=', this.originalAttemptScheduledAt(attempt));
    }
    return enrollment;
  }

  private originalAttemptScheduledAt(attempt: AutopayAttemptIdentity) {
    const original = this.table('invoice_autopay_attempts').where({
      invoice_id: attempt.invoice_id, billing_profile_id: attempt.billing_profile_id,
      payment_method_id: attempt.payment_method_id, provider_type: attempt.provider_type, attempt_number: 1,
    });
    if (Number(attempt.attempt_number) === 1) original.where({ attempt_id: attempt.attempt_id });
    // Retries retain this lineage. Missing or ambiguous roots supply no scheduling evidence.
    return original.min('created_at').havingRaw('count(*) = 1');
  }

  private async hasEligibleOriginalEnrollment(attempt: AutopayAttemptIdentity): Promise<boolean> {
    return Boolean(await this.invoicesWithEligibleReconcileEnrollment({
      profileId: attempt.billing_profile_id, paymentMethodId: attempt.payment_method_id,
      originalScheduledAt: this.originalAttemptScheduledAt(attempt),
    }).where('invoices.invoice_id', attempt.invoice_id).first('invoices.invoice_id'));
  }

  private invoicesWithEligibleReconcileEnrollment(
    { profileId, paymentMethodId, originalScheduledAt, finalizedSince }: {
      profileId?: string;
      paymentMethodId?: string;
      originalScheduledAt?: Knex.QueryBuilder;
      finalizedSince?: Date;
    } = {},
  ) {
    const db = tenantDb(this.knex, this.tenantId);
    const query = this.table('invoices');
    // Joins, not correlated subqueries: Citus only plans these distributed tables joined on `tenant`.
    db.tenantJoin(query, 'client_billing_profiles as default_profile', 'default_profile.client_id', 'invoices.client_id', {
      type: 'left', rootTenantColumn: 'invoices.tenant', on: (join) => join.andOnVal('default_profile.is_default', true),
    });
    // The invoice's own profile wins; the client default applies only when it has none.
    query.join('billing_profile_autopay as ba', (join) => join.on('ba.tenant', '=', 'invoices.tenant')
      .andOn('ba.billing_profile_id', '=', this.knex.raw('COALESCE(??, ??)', ['invoices.billing_profile_id', 'default_profile.billing_profile_id'])));
    query.where('ba.is_enabled', true)
      // Compared in SQL: a JS Date would drop the microseconds at the boundary.
      .whereRaw('ba.authorized_at <= invoices.finalized_at');
    if (profileId) query.where('ba.billing_profile_id', profileId);
    if (paymentMethodId) query.where('ba.payment_method_id', paymentMethodId);
    if (originalScheduledAt) {
      query.whereRaw("invoices.finalized_at >= (?) - interval '7 days'", [originalScheduledAt])
        .where('ba.authorized_at', '<=', originalScheduledAt);
    } else {
      query.where('invoices.finalized_at', '>=', finalizedSince ?? this.knex.raw("now() - interval '7 days'"));
    }
    return query;
  }

  /** `finalizedSince` widens the missed-invoice window for a reviewed backfill; the hourly schedule never passes it. */
  async listAutopayReconcileWork(options: { finalizedSince?: Date } = {}): Promise<Array<{ invoiceId: string; hasOpenAttempt: boolean; resumeProtectedAttempt?: true }>> {
    const open: Array<{ invoice_id: string; status: string; is_ach: boolean; submission_pending: boolean | null; submission_reservation: AutopaySubmissionReservation | null }> =
      await this.table('invoice_autopay_attempts').whereIn('status', ['scheduled', 'processing'])
        .select('invoice_id', 'status', 'is_ach', 'submission_pending', 'submission_reservation');
    const processingAttempts = new Map(open.filter((row) => row.status === 'processing').map((row) => [row.invoice_id, row]));
    const protectedInvoices = new Set(open.filter((row) => row.status === 'processing' && row.submission_pending != null).map((row) => row.invoice_id));
    const missed = await this.invoicesWithEligibleReconcileEnrollment({ finalizedSince: options.finalizedSince })
      .where({ 'invoices.status': 'sent' }).whereNotNull('invoices.finalized_at')
      .whereNotExists(function (this: Knex.QueryBuilder) { this.select(1).from('invoice_autopay_attempts as aa').whereRaw('aa.tenant = invoices.tenant').whereRaw('aa.invoice_id = invoices.invoice_id'); })
      .select('invoices.invoice_id');
    const result = new Map<string, boolean>();
    for (const row of missed) result.set(row.invoice_id, false);
    for (const row of open) result.set(row.invoice_id, true);
    const candidates = [...result].map(([invoiceId, hasOpenAttempt]) => ({ invoiceId, hasOpenAttempt }));
    const permitted = await Promise.all(
      candidates.map(async (item) => {
        if (protectedInvoices.has(item.invoiceId)) return { ...item, resumeProtectedAttempt: true } as const;
        const ownership = await this.readAutopayOwnership(item.invoiceId);
        if (isProtectedLegacyAttempt(processingAttempts.get(item.invoiceId), ownership)) {
          return { ...item, resumeProtectedAttempt: true } as const;
        }
        return ownerPermitsDirectAutopay(ownership) ? item : null;
      }),
    );
    return permitted.filter((item) => item !== null);
  }

  private async failAttempt(attempt: any, failure: any, scope = attempt.submission_reservation as AutopayHistoryScope | null, heldLegacyFailure = false) {
    const config = await this.table('payment_provider_configs').where({ provider_type: 'stripe', is_enabled: true }).first();
    const settings = (config?.settings ?? {}) as Record<string, any>;
    const retryDays: number[] = Array.isArray(settings.autopayRetryDays) ? settings.autopayRetryDays : [3, 5, 7];
    const classification = classifyAutopayFailure(failure.failureCode, failure.declineCode, Number(attempt.attempt_number), retryDays.length);
    const hard = classification.hardDecline;
    const nextRetryAt = retryAt(new Date(), retryDays, Number(attempt.attempt_number));
    const retry = classification.retryable && nextRetryAt !== null;
    const status = failure.status === 'requires_action' ? 'requires_action' : 'failed';
    const markFailed = (service: AutopayService, claim?: Knex.QueryBuilder) => {
      const query = claim ?? service.table('invoice_autopay_attempts').where({ attempt_id: attempt.attempt_id, status: 'processing' });
      if (!attempt.submission_reservation) query.where({ submission_reservation: null });
      if (attempt.submission_pending != null) {
        query.where((intent) => intent.whereNull('payment_intent_id').orWhere({ payment_intent_id: failure.paymentIntentId || null }));
      }
      return query.update({ status, payment_intent_id: failure.paymentIntentId || null,
        failure_code: heldLegacyFailure ? LEGACY_FAILURE_DURING_CREDIT_HOLD : failure.failureCode ?? null, failure_message: failure.message ?? null, decline_code: failure.declineCode ?? null,
        processed_at: service.knex.fn.now(), updated_at: service.knex.fn.now() });
    };
    const updated = !scope && attempt.submission_pending == null ? await markFailed(this) : await this.knex.transaction(async (trx) => {
      const guarded = new AutopayService(this.tenantId, trx);
      const invoice = await guarded.table('invoices').where({ invoice_id: attempt.invoice_id }).forUpdate().first();
      const claim = scope
        ? guarded.observedSubmission(attempt, scope, failure.paymentIntentId)
        : guarded.table('invoice_autopay_attempts')
          .where({ attempt_id: attempt.attempt_id, invoice_id: attempt.invoice_id, status: 'processing' })
          .whereNull('submission_reservation');
      // Lock and compare the exact bound intent again before allowing failure
      // during the hold. A cleared or replaced binding requires fresh evidence.
      if (heldLegacyFailure) claim.where({ payment_intent_id: failure.paymentIntentId });
      const current = await claim.clone().forUpdate().first();
      if (!invoice || !current) return 0;
      if (scope && (!failure.paymentIntentId || !await guarded.observationScopeStillValid(attempt, scope, invoice, heldLegacyFailure) ||
          !await guarded.canResolveObservedIntent(trx, current, scope, failure.paymentIntentId, false))) return 0;
      if (failure.paymentIntentId && await guarded.table('invoice_payments')
        .where({ invoice_id: attempt.invoice_id, reference_number: failure.paymentIntentId }).where('amount', '>', 0).first('payment_id')) {
        return 0;
      }
      return markFailed(guarded, scope ? claim : undefined);
    });
    if (updated !== 1) {
      if (!scope && attempt.submission_pending == null && !heldLegacyFailure) {
        return { status: 'failed', retryAt: null, hard: false };
      }
      return this.outcomeForExistingAttempt(attempt.attempt_id,
        await this.table('invoice_autopay_attempts').where({ attempt_id: attempt.attempt_id }).first());
    }
    // The credit worker owns the next transition. The original gross attempt
    // is terminal and cannot schedule a retry or trigger a payment request.
    if (heldLegacyFailure) return HELD_LEGACY_FAILURE_OUTCOME;
    if (shouldParkPaymentMethod(failure.failureCode, failure.declineCode, hard, failure.status === 'requires_action')) await this.table('payment_methods').where({ payment_method_id: attempt.payment_method_id }).update({ status: 'requires_update', updated_at: this.knex.fn.now() });
    const invoice = await this.table('invoices').where({ invoice_id: attempt.invoice_id }).first();
    const failureAt = new Date().toISOString();
    await publishWorkflowEvent({ eventType: 'PAYMENT_FAILED', payload: buildPaymentFailedPayload({ invoiceId: attempt.invoice_id, clientId: invoice?.client_id,
      failedAt: failureAt, amount: Number(attempt.amount), currency: attempt.currency, method: 'stripe', failureCode: failure.failureCode,
      failureMessage: failure.message, retryable: !!retry }), ctx: { tenantId: this.tenantId, occurredAt: failureAt, actor: { actorType: 'SYSTEM' } },
      idempotencyKey: `autopay_failed:${attempt.attempt_id}` });
    return { status, retryAt: retry ? nextRetryAt!.toISOString() : null, hard };
  }

  private async cancelAttempt(
    attempt: { attempt_id: string; status: string; submission_pending?: boolean },
    reason: AutopayCancellationReason,
  ) {
    const query = this.table('invoice_autopay_attempts')
      .where({ attempt_id: attempt.attempt_id, status: attempt.status, is_ach: false });
    if (attempt.status === 'scheduled' || attempt.submission_pending === true) query.whereNull('payment_intent_id');
    if (attempt.submission_pending === true) query.where({ submission_pending: true });
    const cancelled = await query.update({
      status: 'cancelled', ...(attempt.submission_pending === true ? { submission_pending: false } : {}),
      processed_at: this.knex.fn.now(), updated_at: this.knex.fn.now(),
    });
    if (cancelled === 1) return { status: 'cancelled', reason } as const;
    return this.outcomeForExistingAttempt(attempt.attempt_id, await this.table('invoice_autopay_attempts')
      .where({ attempt_id: attempt.attempt_id }).first());
  }

  private async outcomeForExistingAttempt(attemptId: string, attempt: any): Promise<any> {
    if (!attempt) throw new Error(`Auto-pay attempt ${attemptId} does not exist`);
    if (attempt.status === 'succeeded') return { status: 'succeeded' };
    if (attempt.status === 'processing') return {
      status: 'processing', processingStartedAt: new Date(attempt.updated_at).toISOString(),
      ...(attempt.submission_pending != null && { recoveryPending: true }),
    };
    if (attempt.status === 'failed' || attempt.status === 'requires_action') return this.reconcileAttempt(attemptId);
    return { status: 'cancelled', reason: attempt.failure_code === 'no_intent_found' ? 'no_intent_found' : 'invoice_settled' };
  }

  private async reconcileProcessingAttempt(attempt: { attempt_id: string; updated_at: Date; submission_pending?: boolean | null }) {
    // Reached from executeAttempt, where a refused posting or a failed Stripe
    // read must not settle the debit the way reconciliation of an ordinary
    // attempt does.
    const outcome = await this.reconcile(attempt.attempt_id, false, false);
    if (outcome.status !== 'unresolved') return outcome;
    return { ...outcome, status: 'processing' as const };
  }
}
