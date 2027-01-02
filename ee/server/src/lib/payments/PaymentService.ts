import { deriveInvoiceStatus } from '@alga-psa/billing/lib/balanceDue';
import { guardAlgaPayDelegatedInvoiceMutationInTx } from '@alga-psa/billing/services/algapay/delegationMutationGuard';
import { isAlgaPaySettlementEligibleInvoice } from '@alga-psa/billing/services/algapay/publishPolicy';
import {
  DIRECT_CHECKOUT_CREATING_STATUSES,
  directCheckoutHolds,
  hasDirectCheckoutExposure,
  hasGuardedActiveDirectCheckout,
  hasPendingDirectCheckout,
  hasUnreconciledStripeRefund,
  hasUnresolvedDirectCollection,
  STRIPE_REFUND_RECONCILIATION,
} from '@alga-psa/billing/services/directCollectionState';
import { computeVerifiedAlgaPayBalance, isAlgaPayFlagEnabled } from '@alga-psa/billing/services/algapay/hostedLinkResolver';
import { resolveInvoiceCollectionOwner } from '@alga-psa/billing/services/invoiceCollectionOwner';
/**
 * PaymentService - Orchestration layer for payment operations
 *
 * This service coordinates between payment providers, invoice system,
 * and transaction recording. It provides a high-level API for:
 * - Checking payment provider availability
 * - Creating payment links for invoices
 * - Processing payment webhooks
 * - Recording payments and updating invoice status
 */

import {
  AUTOPAY_HISTORY_READ, lockAbandonedStripeObservations, lockStripeObservation,
  reclaimAbandonedStripeObservations, reserveStripeObservation, startStripeObservation,
  STRIPE_OBSERVATION_BEFORE_PROVIDER, unstartedStripeObservations,
} from './stripeObservationReceipt';
import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { Knex } from 'knex';
import type Stripe from 'stripe';
import type { PaymentLinkExpirationResult } from '@alga-psa/types';
import { mergePaymentSettings } from '@alga-psa/types';
import { getConnection, tenantDb } from '@alga-psa/db';
import logger from '@alga-psa/core/logger';
import {
  PaymentProvider,
  PaymentLinkResult,
  PaymentWebhookEvent,
  WebhookProcessingResult,
  PaymentSettings,
  DEFAULT_PAYMENT_SETTINGS,
  IPaymentProviderConfig,
  IInvoicePaymentLink,
  IPaymentWebhookEvent,
  PaymentDetails,
  CreatePaymentLinkRequest,
} from 'server/src/interfaces/payment.interfaces';
import { PaymentProviderRegistry, PAYMENT_PROVIDER_TYPES } from './PaymentProviderRegistry';
import {
  createStripePaymentProvider, StripeCheckoutExpirationUnconfirmedError, StripeCheckoutRejectedError,
  StripeCheckoutSessionNotObservedError, type CheckoutHistoryEntry, type StripePaymentProvider,
} from './StripePaymentProvider';
import { SavedPaymentMethodService } from './SavedPaymentMethodService';
import { PaymentLinkError } from '@alga-psa/billing/actions/paymentLinkError';
import { stripeObjectId } from './stripeAchEligibility';
import { pendingStripeAch, withStripeCheckoutLock } from './stripeAchCollection';
import { AutopayService } from './AutopayService';
import { signalInvoiceAutopay } from '../temporal/invoiceAutopay';
import { recordTransaction } from 'server/src/lib/utils/transactionUtils';
// LEVERAGE: friction — importing the billing services barrel pulls UI, notification, and inventory modules into the Temporal worker graph.
import { recordExternalPayment } from '@alga-psa/billing/services/accountingSync/recordExternalPayment';
import { resolveInvoiceBillingRecipient } from '@alga-psa/billing/services/invoiceBillingRecipientService';
import {
  registerInvoiceTerminalStatusHandler,
  listActiveInvoicePaymentLinks,
  listPendingInvoicePaymentLinks,
  listOutstandingInvoicePaymentLinks,
  STRIPE_CHECKOUT_CREATING,
  STRIPE_CHECKOUT_CREATION_STATES,
  stripeCheckoutReceiptRows,
  stripeCheckoutIntentReceipts,
  CHECKOUT_INTENT_CANCELLED,
  unresolvedCompletedCheckoutObservations,
  SCHEDULED_CHECKOUT_READ,
  EXPIRATION_RECEIPT_INTENT,
} from '@alga-psa/billing/services/accountingSync/invoiceTerminalStatusHandlers';
import { publishWorkflowEvent } from '@alga-psa/event-bus/publishers';
import {
  buildPaymentAppliedPayload,
  buildPaymentFailedPayload,
  buildPaymentRefundedPayload,
} from 'server/src/lib/api/services/paymentWorkflowEvents';

/**
 * Invoice data needed for payment operations.
 */
interface InvoiceData {
  invoice_id: string;
  invoice_number: string;
  client_id: string;
  total_amount: number;
  credit_applied: number;
  currency_code: string;
  status: string;
  finalized_at?: unknown | null;
  invoice_type?: string | null;
  billing_profile_id?: string | null;
  payment_method?: string | null;
}

/**
 * Client data needed for payment operations.
 */
interface ClientData {
  client_id: string;
  client_name: string;
  billing_location_email?: string;
}

/** Stripe Checkout Sessions last at most 24h; independent of the tenant's link-lifetime setting. */
export const CHECKOUT_SESSION_TTL_HOURS = 24;

type CheckoutCreation = Omit<IInvoicePaymentLink, 'status' | 'metadata'> & {
  status: string;
  metadata: {
    request?: Stripe.Checkout.SessionCreateParams;
    payment_intent?: string;
    creation_observation?: { session_id: string; payment_status?: string };
  } | null;
};

type CheckoutReceiptOwner = Pick<IInvoicePaymentLink, 'invoice_id' | 'link_id'>;
type CheckoutSessionOwner = CheckoutReceiptOwner & Pick<IInvoicePaymentLink, 'external_link_id' | 'provider_type'>;

type CreditRecoveryCheckout = {
  session_id: string;
  payment_intent: string | null;
};

type CreditRecoveryLink = IInvoicePaymentLink & {
  credit_recovery_checkout: CreditRecoveryCheckout | null;
};

type CheckoutExpirationOutcome =
  | { expiration: PaymentLinkExpirationResult | void }
  | { error: unknown; payment?: PaymentDetails | null };

type CheckoutExpirationProtection = {
  creditProtected?: boolean;
};

const PROTECTED_EXPIRATION_SESSION = 'psa_credit_protected_checkout_session';
const EXPIRATION_RECONCILIATION_READ = 'checkout_expiration_reconciliation';
const CHECKOUT_READ_WITH_KNOWN_INTENT = 'checkout_read_with_known_intent';
const CHECKOUT_READ_PAYMENT_INTENT = 'checkout_read_payment_intent';
const CHECKOUT_RECOVERY_RECEIPT_EVIDENCE = 'checkout_recovery_receipt_evidence';
const CHECKOUT_HISTORY_UNATTRIBUTED = 'checkout_history_unattributed';
const CHECKOUT_HISTORY_EXCLUDED = 'psa.checkout.history_excluded';
const UUID_FORMAT = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

type CheckoutHistoryOutcome =
  | { attribution: 'other' | 'uncertain' }
  | { attribution: 'invoice'; settled: 'posted' | 'cancelled' | null };

export class PaymentService {
  private tenantId: string;
  private knex!: Knex;
  private provider: (PaymentProvider & Partial<Pick<StripePaymentProvider, 'getProtectedCheckoutStatus' | 'getVerifiedUnusedCheckout'>>) | null = null;

  private constructor(tenantId: string) {
    this.tenantId = tenantId;
  }

  private tenantTable<Row extends object>(tableExpression: string): Knex.QueryBuilder<Row, Row[]> {
    return tenantDb(this.knex, this.tenantId).table<Row>(tableExpression);
  }

  /**
   * Creates a PaymentService instance for a tenant.
   */
  static async create(tenantId: string): Promise<PaymentService> {
    const service = new PaymentService(tenantId);
    service.knex = await getConnection();

    // Initialize provider if configured
    await service.initializeProvider();

    return service;
  }

  /**
   * Initializes the payment provider based on tenant configuration.
   */
  private async initializeProvider(): Promise<void> {
    const config = await this.getProviderConfig();
    if (!config) {
      logger.debug('[PaymentService] No payment provider configured', {
        tenantId: this.tenantId,
      });
      return;
    }

    // Currently only Stripe is supported
    if (config.provider_type === PAYMENT_PROVIDER_TYPES.STRIPE) {
      this.provider = createStripePaymentProvider(this.tenantId);
    }
  }

  /**
   * Gets the enabled payment provider configuration.
   */
  private async getProviderConfig(): Promise<IPaymentProviderConfig | null> {
    const config = await this.tenantTable<IPaymentProviderConfig>('payment_provider_configs')
      .where({
        is_enabled: true,
      })
      .orderBy('is_default', 'desc')
      .first();

    return config || null;
  }

  /**
   * Checks if a payment provider is configured and enabled.
   */
  async hasEnabledProvider(): Promise<boolean> {
    const config = await this.getProviderConfig();
    return config !== null;
  }

  /**
   * Gets the current payment settings for the tenant.
   */
  async getPaymentSettings(): Promise<PaymentSettings> {
    const config = await this.getProviderConfig();
    if (!config) {
      return DEFAULT_PAYMENT_SETTINGS;
    }

    return mergePaymentSettings(config.settings, { defaultProvider: config.provider_type });
  }

  /**
   * Gets or creates a payment link for an invoice.
   * Returns existing active link if one exists and is not expired.
   */
  async getOrCreatePaymentLink(invoiceId: string, options?: { verifyCollection: true }): Promise<PaymentLinkResult | null> {
    if (this.provider?.providerType !== 'stripe') return this.createOrReusePaymentLink(invoiceId, options);
    return withStripeCheckoutLock(this.knex, this.tenantId, invoiceId, async (trx) => {
      if (await pendingStripeAch(trx, this.tenantId, invoiceId)) {
        throw new PaymentLinkError('payment_pending', 'A bank payment is already processing for this invoice.');
      }
      return this.createOrReusePaymentLink(invoiceId, options);
    });
  }

  /**
   * Closes or settles every Checkout Session before a bank debit. Returns false
   * while any of them could still collect this invoice.
   */
  async clearCheckoutBeforeAch(invoiceId: string): Promise<boolean> {
    // A replaced session was only cancelled locally and may still be open at Stripe.
    // Credit-recovery obligations keep their own state; they still block the
    // submission-time exposure check until recovery resolves them.
    await directCheckoutHolds(this.knex, this.tenantId, invoiceId)
      .where({ status: 'cancelled' }).whereNull('credit_recovery_checkout').update({ status: 'expire_pending' });
    await this.recoverCompletedCheckoutIntents(invoiceId);
    await this.expireActiveLinksForInvoice(invoiceId, 'stale_balance');
    const links = await this.tenantTable<IInvoicePaymentLink>('invoice_payment_links')
      .where({ invoice_id: invoiceId, provider_type: 'stripe' })
      .whereIn('status', ['active', 'expire_pending', 'completed', ...DIRECT_CHECKOUT_CREATING_STATUSES]);
    for (const link of links) {
      // The provider may hold a session whose id never reached us.
      if ((DIRECT_CHECKOUT_CREATING_STATUSES as readonly string[]).includes(link.status)) return false;
      const details = await this.provider?.getPaymentLinkStatus(link.external_link_id);
      if (!details) return false;
      if (details.status === 'cancelled' || details.status === 'failed' || details.status === 'refunded') continue;
      if (details.status === 'succeeded' && await this.findRecordedPayment(invoiceId, details.paymentId)) continue;
      return false;
    }
    return true;
  }

  private async createOrReusePaymentLink(invoiceId: string, options?: { verifyCollection: true }): Promise<PaymentLinkResult | null> {
    if (!this.provider) {
      logger.debug('[PaymentService] No payment provider configured', {
        tenantId: this.tenantId,
        invoiceId,
      });
      return null;
    }

    const ownership = await this.readCollectionOwner(invoiceId);
    if (ownership.owner !== 'direct') return null;
    if (ownership.initialCreditResolved) {
      const link = await this.getRecoveredCheckout(invoiceId, true);
      return link ? this.toPaymentLinkResult(link) : null;
    }

    // Retire any link whose provider expiration previously failed
    // (status='expire_pending') BEFORE deciding reuse or replacement. The
    // provider is asked to close the session first; only once it confirms (or
    // the session is otherwise verifiably closed) does the link become
    // 'expired'. A failure here rethrows so no replacement session is ever
    // created while a prior provider session may remain open.
    await this.recoverCompletedCheckoutIntents(invoiceId);
    const enforceCollection = options?.verifyCollection || await this.shouldReconcileCheckout(invoiceId);
    if (!enforceCollection) {
      // Rolling back admission cannot release an existing provider claim.
      if (await hasUnresolvedDirectCollection(this.knex, this.tenantId, invoiceId, { includeReplaced: false })) return null;
      await this.finalizePendingExpirations(invoiceId);
    }

    // Get invoice data
    const invoice = await this.getInvoice(invoiceId);
    if (!invoice) {
      throw new Error(`Invoice not found: ${invoiceId}`);
    }

    if (invoice.status === 'paid' || invoice.status === 'cancelled' || (enforceCollection && invoice.status === 'void')) {
      // A Checkout Session can outlive the invoice reaching a terminal status
      // through a path other than the Stripe webhook (manual payment recording,
      // credit application, ...). Retire any active, unexpired link for this
      // invoice before refusing to hand out a link so the customer's old email
      // link can never charge an already-settled invoice.
      if (enforceCollection) {
        await this.expireActiveLinksForInvoice(invoiceId, 'invoice_not_payable', invoice.status);
      } else {
        const activeLink = await this.findActivePaymentLink(invoiceId);
        if (activeLink) {
          await this.expireStalePaymentLink(activeLink, 0, 'invoice_not_payable', invoice.status);
        }
      }

      logger.debug('[PaymentService] Invoice not payable', {
        tenantId: this.tenantId,
        invoiceId,
        status: invoice.status,
      });
      return null;
    }

    // Unfinalized invoices and credit notes carry no payable link.
    if (!invoice.finalized_at) {
      logger.debug('[PaymentService] Invoice not finalized', {
        tenantId: this.tenantId,
        invoiceId,
        status: invoice.status,
      });
      return null;
    }

    if (invoice.invoice_type === 'credit_note') {
      logger.debug('[PaymentService] Credit notes are not payable', {
        tenantId: this.tenantId,
        invoiceId,
      });
      return null;
    }

    if (enforceCollection) {
      if ((await this.resolveDirectCheckout(invoiceId, true)).owner !== 'direct') return null;
      await this.finalizePendingExpirations(invoiceId, true);
    }

    // Compute balance due: gross total minus credits already applied minus prior payments
    let balanceDue = await this.getBalanceDue(invoice);
    let existingLink = await this.findActivePaymentLink(invoiceId);
    if (enforceCollection && existingLink) {
      const active = await listActiveInvoicePaymentLinks(this.knex, this.tenantId, invoiceId);
      if (active.length > 1) {
        // Older concurrent callers could leave more than one provider session.
        await this.expireActiveLinksForInvoice(invoiceId, 'stale_balance');
        existingLink = undefined;
      }
    }
    const verifyCollection = () => this.resolveDirectCheckout(invoiceId);
    let verifiedBalanceDue: number | undefined;
    if (enforceCollection) {
      const resolution = await verifyCollection();
      if (resolution.owner !== 'direct' ||
          await hasPendingDirectCheckout(this.knex, this.tenantId, invoiceId)) return null;
      verifiedBalanceDue = resolution.verifiedBalanceDue;
      balanceDue = verifiedBalanceDue ?? balanceDue;
    }

    // Reuse is safe only after the current payable balance has been computed.
    // Credits and prior payments can make an otherwise active Checkout Session
    // stale while its expiration time is still in the future.
    if (balanceDue <= 0) {
      if (existingLink) {
        await this.expireStalePaymentLink(existingLink, balanceDue);
      }
      logger.debug('[PaymentService] Invoice balance already satisfied', {
        tenantId: this.tenantId,
        invoiceId,
        balanceDue,
      });
      return null;
    }

    if (existingLink && Number(existingLink.amount) === balanceDue) {
      if (enforceCollection && !await this.verifyActiveCheckout(existingLink, verifiedBalanceDue)) {
        await this.expireStalePaymentLink(existingLink, balanceDue);
        return null;
      }
      logger.debug('[PaymentService] Using existing payment link', {
        tenantId: this.tenantId,
        invoiceId,
        linkId: existingLink.link_id,
        balanceDue,
      });

      return {
        paymentLinkId: existingLink.link_id,
        externalLinkId: existingLink.external_link_id,
        url: existingLink.url,
        expiresAt: existingLink.expires_at ? new Date(existingLink.expires_at) : undefined,
        provider: existingLink.provider_type,
      };
    }

    if (existingLink) {
      await this.expireStalePaymentLink(existingLink, balanceDue);
    } else if (enforceCollection) {
      // A local expiry timestamp cannot establish whether the provider collected.
      await this.expireActiveLinksForInvoice(invoiceId, 'stale_balance');
    }

    const client = await this.getClient(invoice.client_id, invoice.billing_profile_id ?? null);
    if (!client) {
      throw new Error(`Client not found: ${invoice.client_id}`);
    }

    const clientEmail = client.billing_location_email;
    if (!clientEmail) {
      throw new Error(`No billing email address for client: ${client.client_name}. Please set a billing contact, billing email, or a billing/default location email.`);
    }

    // Checkout Sessions are short-lived by provider design. The tenant's
    // `paymentLinkExpirationHours` is the lifetime of the durable `/pay/<token>`
    // link in emails (see paymentLinkToken), not of this session.
    const expiresAt = new Date(Date.now() + CHECKOUT_SESSION_TTL_HOURS * 60 * 60 * 1000);

    // Build success URL - must match client portal routes
    const baseUrl = process.env.NEXT_PUBLIC_APP_URL || 'http://localhost:3000';
    const successUrl = `${baseUrl}/client-portal/billing/invoices/${invoiceId}/payment-success?session_id={CHECKOUT_SESSION_ID}`;
    const cancelUrl = `${baseUrl}/client-portal/billing?tab=invoices&invoiceId=${encodeURIComponent(invoiceId)}`;

    // Create payment link
    const request: CreatePaymentLinkRequest = {
      invoiceId,
      amount: balanceDue,
      currency: invoice.currency_code || 'USD',
      description: `Invoice ${invoice.invoice_number}`,
      clientId: client.client_id,
      clientEmail,
      clientName: client.client_name,
      metadata: {
        tenant_id: this.tenantId,
        invoice_id: invoiceId,
        invoice_number: invoice.invoice_number,
        client_id: client.client_id,
      },
      expiresAt,
      successUrl,
      cancelUrl,
    };

    let refused = false;
    let claimedCheckoutId: string | null = null;
    if (enforceCollection) {
      // The provider calls this after initialization, immediately before the
      // request. The committed marker survives lost Stripe responses and process
      // exits. A local marker is never treated as a Stripe session identifier.
      request.reserveCheckout = async () => {
        claimedCheckoutId = await this.reserveCheckout(invoiceId, request, verifiedBalanceDue);
        if (claimedCheckoutId) return claimedCheckoutId;
        refused = true;
        throw new Error('Invoice collection changed before Checkout submission');
      };
    }

    let result: PaymentLinkResult;
    try {
      result = await this.provider.createPaymentLink(request);
    } catch (error) {
      if (refused) return null;
      if (claimedCheckoutId && error instanceof StripeCheckoutRejectedError && error.reservationId === claimedCheckoutId) {
        await this.tenantTable<IInvoicePaymentLink>('invoice_payment_links')
          .where({
            invoice_id: invoiceId, link_id: claimedCheckoutId, external_link_id: `creating:${claimedCheckoutId}`,
            provider_type: 'stripe', status: 'checkout_creating',
          })
          .delete();
      }
      throw error;
    }
    if (enforceCollection) {
      const link = await this.tenantTable<IInvoicePaymentLink>('invoice_payment_links')
        .where({ invoice_id: invoiceId, link_id: result.paymentLinkId, external_link_id: result.externalLinkId }).first();
      if (!link || !await this.verifyActiveCheckout(link, verifiedBalanceDue)) {
        if (link) await this.expireStalePaymentLink(link, 0);
        return null;
      }
    }

    logger.info('[PaymentService] Created payment link', {
      tenantId: this.tenantId,
      invoiceId,
      paymentLinkId: result.paymentLinkId,
    });

    return result;
  }

  private async buildCheckoutRequest(invoice: InvoiceData, balanceDue: number): Promise<CreatePaymentLinkRequest> {
    const invoiceId = invoice.invoice_id;
    const client = await this.getClient(invoice.client_id, invoice.billing_profile_id ?? null);
    if (!client) {
      throw new Error(`Client not found: ${invoice.client_id}`);
    }

    const clientEmail = client.billing_location_email;
    if (!clientEmail) {
      throw new Error(`No billing email address for client: ${client.client_name}. Please set a billing contact, billing email, or a billing/default location email.`);
    }

    // Checkout Sessions are short-lived by provider design. The tenant's
    // `paymentLinkExpirationHours` is the lifetime of the durable `/pay/<token>`
    // link in emails (see paymentLinkToken), not of this session.
    const expiresAt = new Date(Date.now() + CHECKOUT_SESSION_TTL_HOURS * 60 * 60 * 1000);

    // Build success URL - must match client portal routes
    const baseUrl = process.env.NEXT_PUBLIC_APP_URL || 'http://localhost:3000';
    const successUrl = `${baseUrl}/client-portal/billing/invoices/${invoiceId}/payment-success?session_id={CHECKOUT_SESSION_ID}`;
    const cancelUrl = `${baseUrl}/client-portal/billing?tab=invoices&invoiceId=${encodeURIComponent(invoiceId)}`;

    // Create payment link
    return {
      invoiceId,
      amount: balanceDue,
      currency: invoice.currency_code || 'USD',
      description: `Invoice ${invoice.invoice_number}`,
      clientId: client.client_id,
      clientEmail,
      clientName: client.client_name,
      metadata: {
        tenant_id: this.tenantId,
        invoice_id: invoiceId,
        invoice_number: invoice.invoice_number,
        client_id: client.client_id,
      },
      expiresAt,
      successUrl,
      cancelUrl,
    };
  }

  private readCollectionOwner(invoiceId: string, knex: Knex = this.knex) {
    return resolveInvoiceCollectionOwner({
      tenantId: this.tenantId, invoiceId, knex, skipProviderProbe: true,
    }).then((result) => {
      if (result.reason === 'provider-error') {
        throw new Error('Unable to establish invoice collection ownership', { cause: result.providerError });
      }
      return result;
    });
  }

  private toPaymentLinkResult(link: IInvoicePaymentLink): PaymentLinkResult {
    return {
      paymentLinkId: link.link_id,
      externalLinkId: link.external_link_id,
      url: link.url,
      expiresAt: link.expires_at ? new Date(link.expires_at) : undefined,
      provider: link.provider_type,
    };
  }

  private async getRecoveredCheckout(invoiceId: string, allowCreate: boolean): Promise<IInvoicePaymentLink | null> {
    const stripe = createStripePaymentProvider(this.tenantId);
    let prepared: { invoice: InvoiceData; amount: number; request: Stripe.Checkout.SessionCreateParams } | undefined;
    let verifiedActiveLink: IInvoicePaymentLink | undefined;

    for (;;) {
      // Provider reads and expiration run outside the transaction. The locked
      // decision below checks the durable rows again before reuse or admission.
      if (!await this.recoverProtectedCheckoutReferences(invoiceId)) return null;
      await this.finalizePendingExpirations(invoiceId);
      const decision = await this.knex.transaction(async (trx) => {
        const db = tenantDb(trx, this.tenantId);
        const invoice = await db.table<InvoiceData>('invoices').where({ invoice_id: invoiceId }).forUpdate().first();
        const ownership = await resolveInvoiceCollectionOwner({
          tenantId: this.tenantId, invoiceId, knex: trx, skipProviderProbe: true,
          verifyDelegatedCheckout: true, allowDirectCheckoutRecovery: true,
        });
        if (ownership.reason === 'provider-error') {
          throw new Error('Unable to establish invoice collection ownership', { cause: ownership.providerError });
        }
        if (!invoice || ownership.owner !== 'direct' || !ownership.initialCreditResolved) return null;

        const processing = await db.table('invoice_autopay_attempts')
          .where({ invoice_id: invoiceId, status: 'processing' }).first('attempt_id');
        if (processing || await hasUnreconciledStripeRefund(trx, this.tenantId, invoiceId)) return null;
        const links = await listOutstandingInvoicePaymentLinks(trx, this.tenantId, invoiceId).select('link.*');
        if (links.some((link) => ['completed', 'expire_pending', 'cancelled'].includes(String(link.status)))) return null;

        const payments = await db.table('invoice_payments').where({ invoice_id: invoiceId }).sum('amount as total').first();
        const amount = Number(invoice.total_amount) - Number(invoice.credit_applied ?? 0) - Number(payments?.total ?? 0);
        if (ownership.verifiedBalanceDue !== undefined && ownership.verifiedBalanceDue !== amount) return null;
        const payable = Number.isSafeInteger(amount) && amount > 0 && invoice.finalized_at && invoice.invoice_type !== 'credit_note'
          && !['draft', 'paid', 'void', 'cancelled'].includes(invoice.status);
        const currency = (invoice.currency_code || 'USD').toUpperCase();
        const creation = links.find((link) => STRIPE_CHECKOUT_CREATION_STATES.includes(String(link.status))) as unknown as CheckoutCreation | undefined;
        if (creation) {
          if (!allowCreate || !creation.metadata?.request) return null;
          const mode: 'reconcile' | 'replay' = !payable || Number(creation.amount) !== amount || creation.currency !== currency
            ? 'reconcile'
            : 'replay';
          return { kind: 'submit' as const, creation, mode };
        }

        const active = links.filter((link) => link.status === 'active') as unknown as IInvoicePaymentLink[];
        if (active.length) {
          const reusable = payable ? active.find((link) => link.provider_type === 'stripe'
            && Number(link.amount) === amount && link.currency === currency
            && new Date(link.expires_at ?? 0).getTime() > Date.now()) : undefined;
          const stale = active.find((link) => link.link_id !== reusable?.link_id);
          if (stale) return { kind: 'expire' as const, link: stale, amount };
          if (reusable) {
            const verified = verifiedActiveLink?.link_id === reusable.link_id
              && verifiedActiveLink.external_link_id === reusable.external_link_id
              && verifiedActiveLink.url === reusable.url
              && Number(verifiedActiveLink.amount) === Number(reusable.amount)
              && verifiedActiveLink.currency === reusable.currency;
            if (verified && await this.checkoutIntentReceipts(reusable, reusable.external_link_id)
              .transacting(trx).first('event_id')) return null;
            return { kind: verified ? 'return' as const : 'verify' as const, link: reusable };
          }
        }
        if (!payable || !allowCreate) return null;
        if (!prepared || prepared.amount !== amount || prepared.invoice.currency_code !== invoice.currency_code
            || prepared.invoice.billing_profile_id !== invoice.billing_profile_id
            || prepared.invoice.client_id !== invoice.client_id) return { kind: 'prepare' as const, invoice, amount };

        const id = randomUUID();
        const request = {
          ...prepared.request,
          metadata: { ...prepared.request.metadata, psa_checkout_reservation: id, payment_link_id: id },
        };
        const [reserved] = await db.table<CheckoutCreation>('invoice_payment_links').insert({
          tenant: this.tenantId,
          invoice_id: invoiceId,
          link_id: id,
          provider_type: 'stripe',
          external_link_id: `creating:${id}`,
          url: '',
          amount,
          currency: request.line_items![0].price_data!.currency.toUpperCase(),
          status: STRIPE_CHECKOUT_CREATING,
          expires_at: new Date(request.expires_at! * 1000).toISOString(),
          metadata: { request },
        }).returning('*');
        return { kind: 'submit' as const, creation: reserved, mode: 'create' as const };
      });

      if (!decision) return null;
      switch (decision.kind) {
        case 'return':
          return decision.link;
        case 'verify': {
          const link = decision.link;
          const { payment, corroboratedReads } = await this.observeStripeCheckout(link, { verifyActive: true });
          if (!payment) return null;
          const session = payment.checkout;
          if (this.isPaidCheckout(payment)) {
            if (!await this.finalizeCompleted(link, payment.paymentId, true)) return null;
            break;
          }
          if (session.status === 'expired' || this.isUnpaidClosedCheckout(link, payment)) {
            // Check the original evidence before accepting any intent named by
            // expiration. A different canceled intent cannot retire this session.
            if (!await this.reconcileCheckoutExpiration(link, payment, corroboratedReads)) return null;
            break;
          }
          // Uncertain or mismatched evidence keeps the existing link in control.
          if (session.status !== 'open' || session.paymentStatus !== 'unpaid' || !session.url || session.url !== link.url ||
              (payment.status !== 'pending' && payment.status !== 'requires_action') ||
              (session.intentStatus !== undefined &&
                !['requires_payment_method', 'requires_confirmation', 'requires_action'].includes(session.intentStatus)) ||
              payment.amount !== Number(link.amount) || payment.currency !== link.currency) return null;
          verifiedActiveLink = link;
          break;
        }
        case 'expire':
          await this.expireStalePaymentLink(decision.link, decision.amount);
          break;
        case 'prepare':
          prepared = { ...decision, request: await stripe.prepareCheckoutSession(
            await this.buildCheckoutRequest(decision.invoice, decision.amount),
          ) };
          break;
        case 'submit':
          await this.finishCheckoutCreation(decision.creation, decision.mode);
          // A definitive no-effect recovery can be followed by a fresh claim.
          prepared = undefined;
          break;
      }
    }
  }

  private async finishCheckoutCreation(
    creation: CheckoutCreation,
    mode: 'create' | 'replay' | 'reconcile',
  ): Promise<void> {
    const request = creation.metadata?.request;
    // S12 can persist a claim before its provider has stored the session. Its
    // original request is not available here, so never replay it as an S11 request.
    if (!request) return;
    const stripe = createStripePaymentProvider(this.tenantId);
    const claim = this.checkoutLinkRow(creation).whereIn('status', STRIPE_CHECKOUT_CREATION_STATES);
    const recorded = creation.metadata?.creation_observation;
    const creditProtected = Boolean(recorded) || await this.isProtectedCheckoutCreation(creation);
    const fixedExpiryPassed = Number.isSafeInteger(request.expires_at) && Number(request.expires_at) * 1000 <= Date.now();
    const checkoutIntent = (session: Stripe.Checkout.Session | null) => {
      const intent = typeof session?.payment_intent === 'string' ? session.payment_intent : session?.payment_intent?.id;
      // Reservation lookup normally returns full metadata. Any supplied
      // ownership fields must agree with the saved claim.
      if (creditProtected && session?.metadata && !this.matchesCheckoutMetadata(creation, session.metadata)) {
        throw new Error('Stripe Checkout session does not match the creation claim');
      }
      return intent;
    };
    let journaledMatch: Stripe.Checkout.Session | undefined;
    let matchWithReceiptFailure: { sessionId: string; intent: string; paymentStatus: string } | undefined;
    const observeMatch = async (session: Stripe.Checkout.Session) => {
      const intent = checkoutIntent(session);
      if (!intent) return;
      // Commit while the parent lookup still owns its receipt. A subsequent
      // page failure rolls back that lookup but cannot roll back this evidence.
      const evidence = { sessionId: session.id, intent, paymentStatus: session.payment_status };
      try {
        const saved = await this.recordCheckoutObservation(creation, async () => ({
          ...evidence, result: true,
        }), { creation, observedEvidence: true });
        if (!saved) throw new Error('Stripe Checkout creation claim changed during lookup');
        journaledMatch = session;
      } catch (error) {
        matchWithReceiptFailure = evidence;
        throw error;
      }
    };
    const lookup = async () => {
      let session: Stripe.Checkout.Session | null;
      // Exhaustive lookup with no observed session leaves the claim pending
      // and permits an idempotent replay. Interrupted or incomplete provider
      // reads leave the receipt pending as well.
      try {
        const reconcileOnly = mode === 'reconcile' || Boolean(recorded) ||
          (creditProtected && Boolean(await this.checkoutCreationIntentReceipt(creation)));
        session = creditProtected
          ? await stripe.submitReservedCheckout(request, creation.link_id, reconcileOnly, observeMatch)
          : await stripe.submitReservedCheckout(request, creation.link_id, reconcileOnly);
      } catch (error) {
        if (!(error instanceof StripeCheckoutSessionNotObservedError)) throw error;
        if (!creditProtected || mode !== 'create') throw error.cause;
        return { failure: { error: error.cause } };
      }
      if (creditProtected && !session && (session !== null || !fixedExpiryPassed)) {
        throw new Error('Stripe Checkout creation outcome is still uncertain');
      }
      const intent = checkoutIntent(session);
      return { session, intent };
    };
    // An interactive replay can look up the existing session even when
    // Stripe is allowed to replay the create request before its expiry.
    const abandoned = creditProtected && mode !== 'create'
      ? await this.fenceUnusedCheckoutCreationReads(creation, fixedExpiryPassed)
      : undefined;
    const observed = creditProtected
      ? await this.recordCheckoutObservation<Awaited<ReturnType<typeof lookup>> | null>(creation, async (_trx, startProviderRead) => {
        if (!await claim.clone().first('link_id') || !await startProviderRead()) return { result: null };
        let result: Awaited<ReturnType<typeof lookup>>;
        try {
          result = await lookup();
        } catch (error) {
          if (!matchWithReceiptFailure) throw error;
          // Pagination stopped with a verified payment. Reuse the owned receipt
          // (and its guarded link fallback) before propagating the journal error.
          return { ...matchWithReceiptFailure, result: { failure: { error } } };
        }
        if (result.failure) return { result };
        const alreadyRecorded = recorded && recorded.session_id === result.session?.id &&
          creation.metadata?.payment_intent === result.intent &&
          (recorded.payment_status === 'paid' || recorded.payment_status === result.session?.payment_status);
        return {
          result,
          sessionId: result.session?.id,
          intent: alreadyRecorded || result.session === journaledMatch ? undefined : result.intent,
          paymentStatus: result.session?.payment_status,
        };
      }, { creation })
      : await lookup();
    if (!observed) return;
    if (observed.failure) throw observed.failure.error;

    const { session } = observed;
    if (session?.status === 'open' && !session.url) throw new Error('Open Stripe Checkout session has no URL');
    if (session?.payment_status === 'paid' && !observed.intent) throw new Error('Paid Stripe Checkout session has no payment intent');
    // An exhaustive empty search cannot erase a previously observed payment.
    // Promote its exact session so cancellation or posting can still resolve it.
    const receipt = creditProtected && session === null ? await this.checkoutCreationIntentReceipt(creation) : undefined;
    const sessionId = session?.id ?? recorded?.session_id ?? receipt?.session_id;
    const settled = session?.payment_status === 'paid' || recorded?.payment_status === 'paid' || receipt?.payment_status === 'paid';
    const row = recorded || receipt ? this.checkoutCreationSnapshot(creation) : claim.clone();
    let intent = observed.intent ?? receipt?.payment_intent;
    if (creditProtected) {
      intent = await this.readCheckoutCreationIntent(creation, sessionId, intent);
      if (intent) await this.fenceAbandonedCheckoutReads(creation, creation.external_link_id, intent);
      const corroboratedReads = !intent && abandoned?.sessionId && session?.id === abandoned.sessionId
        && session.status === 'expired' && session.payment_status === 'unpaid' && session.payment_intent == null
        && this.matchesCheckoutMetadata(creation, session.metadata)
        && session.amount_total === Number(creation.amount) && session.currency?.toUpperCase() === creation.currency
        ? abandoned.readIds : session === null && fixedExpiryPassed ? abandoned?.readIds : undefined;
      this.guardCheckoutCreation(row, creation, sessionId, intent, { corroboratedReads, settled });
      if (session?.status === 'open') {
        row.whereNotExists(this.checkoutIntentReceipts(creation, session.id).select(this.knex.raw('1')));
      }
    }
    const expiredWithoutPayment = session?.status === 'expired' && session.payment_status === 'unpaid' && !intent;
    const status = settled ? 'completed'
      : (!session && !sessionId) || expiredWithoutPayment ? 'expired'
      : session?.status === 'open' ? 'active' : 'expire_pending';
    const finish = (query: typeof row) => query.update({
      external_link_id: sessionId ?? creation.external_link_id,
      url: session?.url ?? '',
      status,
      completed_at: settled ? this.knex.fn.now() : null,
      metadata: {
        payment_intent: intent ?? null,
        ...(settled ? { expire_state: 'confirmed' } : {}),
        ...(status === 'expire_pending' ? { expire_state: 'awaiting_checkout_outcome' } : {}),
      },
    }).returning<IInvoicePaymentLink[]>('*');
    const [updated] = creditProtected && session === null && !sessionId
      ? await this.knex.transaction(async (trx) => {
        // Serialize absence with other creation read reservations. Check the
        // receipts in a new statement after taking the original claim lock.
        const original = this.checkoutCreationSnapshot(creation)
          .where('expires_at', '<=', this.knex.fn.now())
          .whereIn('external_link_id', [creation.link_id, `creating:${creation.link_id}`])
          .whereNull('completed_at').whereNull('credit_recovery_checkout');
        if (!await original.clone().transacting(trx).forUpdate().first('link_id')) return [];
        return finish(row.transacting(trx));
      })
      : await finish(row);
    if (!updated && creditProtected && await claim.first('link_id')) {
      throw new Error('Stripe Checkout creation outcome is still uncertain');
    }
    if (updated && session && status === 'expire_pending') {
      // Persist the exact provider session before a lookup can fail or the worker stops.
      if (creditProtected) {
        const { payment, corroboratedReads } = await this.observeStripeCheckout(updated);
        await this.reconcileCheckoutExpiration(updated, payment, corroboratedReads);
      } else {
        await this.reconcileOrdinaryCheckoutExpiration(updated, await this.providerSessionStatus(updated.external_link_id));
      }
    }
  }

  private registerLegacyCheckoutRecovery(invoiceId: string) {
    // Register the exact legacy session before calling Stripe. The replacement
    // marker can change during a read, including just before a worker exits.
    return this.tenantTable<CreditRecoveryLink>('invoice_payment_links')
      .where({ invoice_id: invoiceId, provider_type: 'stripe', status: 'cancelled' })
      .whereRaw("metadata->>'replaced' = 'true'")
      .whereNull('credit_recovery_checkout')
      .update({
        credit_recovery_checkout: this.knex.raw(
          "jsonb_build_object('session_id', external_link_id, 'payment_intent', metadata->>'payment_intent')",
        ),
      });
  }

  /** Reconcile existing Stripe evidence before scheduled credit recovery takes the invoice lock. */
  async reconcileCheckoutBeforeCreditRecovery(invoiceId: string): Promise<void> {
    await this.recoverProtectedCheckoutReferences(invoiceId, true);

    // Recover lost creation responses by their original reservation after its
    // provider expiry. A newly discovered session is verified by the recovery call.
    await this.recoverExpiredCheckoutCreations(invoiceId);
    if (await this.knex.schema.hasTable('invoice_autopay_attempts')) {
      await (await AutopayService.create(this.tenantId)).reconcileLegacySettlementBeforeCreditRecovery(invoiceId);
    }
  }

  /**
   * Reconcile every reference before fencing a read that may have contacted
   * Stripe. Both collection owners use this transition.
   */
  private async recoverInterruptedPaidCheckout(
    link: CreditRecoveryLink,
  ): Promise<'unneeded' | 'blocked' | 'resolved'> {
    if (this.provider?.providerType !== 'stripe') return 'unneeded';

    const obligation = link.credit_recovery_checkout;
    const sessionId = obligation?.session_id ?? link.external_link_id;
    const storedValue = sessionId === link.external_link_id ? link.metadata?.payment_intent : undefined;
    const stored = typeof storedValue === 'string' ? storedValue : undefined;
    if (storedValue != null && stored === undefined) return 'blocked';

    const reads = this.checkoutReceiptRows(link, sessionId)
      .where({ event_type: SCHEDULED_CHECKOUT_READ, processed: false });
    const candidates = reads.clone()
      .whereRaw("event_data->>? = 'true'", [CHECKOUT_READ_WITH_KNOWN_INTENT])
      .whereRaw("event_data->>? IS DISTINCT FROM 'true'", [STRIPE_OBSERVATION_BEFORE_PROVIDER]);
    const interrupted = await candidates.clone().select('event_id', 'event_data', 'processing_status');
    if (!interrupted.length) return 'unneeded';

    const receiptRows = this.checkoutIntentReceipts(link, sessionId);
    const observations = () => receiptRows.clone().select(
      'payment_webhook_events.*',
      this.knex.raw(`${EXPIRATION_RECEIPT_INTENT} AS intent`),
    );
    const before = await observations().whereRaw(`${EXPIRATION_RECEIPT_INTENT} IS NOT NULL`);
    const evidence = Object.fromEntries(before
      .filter((receipt) => !receipt.event_data[CHECKOUT_HISTORY_UNATTRIBUTED])
      .map(({ event_id, event_type, external_event_id, event_data }) => [
        event_id, { event_type, external_event_id, event_data },
      ]));
    const eligible = interrupted.filter((read) => read.processing_status !== 'failed').map((read) => read.event_id);
    const pinned = await this.knex.transaction(async (trx) => {
      const pending = candidates.clone().whereIn('event_id', eligible)
        .whereRaw("processing_status IS DISTINCT FROM 'failed'").transacting(trx);
      const locked = await pending.clone().forUpdate().skipLocked().select('event_data');
      if (locked.length !== eligible.length) return false;

      for (const { event_data } of locked) {
        const saved = event_data[CHECKOUT_RECOVERY_RECEIPT_EVIDENCE];
        if (saved !== undefined && (!saved || typeof saved !== 'object' || Array.isArray(saved) ||
            Object.entries(saved).some(([id, receipt]) => !isDeepStrictEqual(receipt, evidence[id])))) return false;
      }

      // Keep the first evidence on the abandoned read itself. Corroboration
      // journaled during a failed scan can add references, but cannot replace it.
      await pending.whereRaw('event_data->?::text IS NULL', [CHECKOUT_RECOVERY_RECEIPT_EVIDENCE])
        .update({ event_data: trx.raw('event_data || jsonb_build_object(?::text, ?::jsonb)', [
          CHECKOUT_RECOVERY_RECEIPT_EVIDENCE, JSON.stringify(evidence),
        ]) });
      return true;
    });
    if (!pinned) return 'blocked';

    const known = new Set<string>();
    if (obligation?.payment_intent) known.add(obligation.payment_intent);
    if (stored) known.add(stored);
    for (const row of before) {
      if (!row.event_data[CHECKOUT_HISTORY_UNATTRIBUTED]) known.add(row.intent);
    }
    const original = obligation?.payment_intent || stored || interrupted
      .map((row) => row.event_data[CHECKOUT_READ_PAYMENT_INTENT])
      .find((ref) => known.has(ref));
    if (!known.size) return 'unneeded';

    const postings = await this.postedStripePayments(link.invoice_id, [...known])
      .select('payment_id', 'reference_number', 'amount');
    const payment = postings.find((posting) => posting.reference_number === original) ?? postings[0];
    if (!payment) return 'unneeded';
    const priorReference = payment.reference_number;
    const amount = Number(payment.amount);
    if (!Number.isSafeInteger(amount) || (sessionId === link.external_link_id && amount !== Number(link.amount))) {
      return 'blocked';
    }

    const verify = this.provider.getVerifiedUnusedCheckout?.bind(this.provider);
    if (!verify) return 'blocked';
    const session = { ...link, amount, external_link_id: sessionId, metadata: { payment_intent: priorReference } };
    const options = { obligation: obligation ?? undefined, knownIntent: priorReference };
    await this.fenceAbandonedCheckoutReads(link, sessionId, priorReference);

    const history = new Map<string, CheckoutHistoryEntry>();
    let exhausted = false;
    const verified = await this.recordCheckoutObservation(session, async (_trx, startProviderRead) => {
      if (!await startProviderRead()) return { result: null };
      const result = await verify(
        sessionId, this.captureCheckoutIntent(session, options), () => { exhausted = true; },
        {
          paid: { amount, currency: link.currency },
          capture: async (entry) => {
            const attribution = await this.recordCheckoutHistoryEntry(session, entry, known, options);
            history.set(entry.intent.id, entry);
            return attribution;
          },
        },
      );
      return this.checkoutStatusObservation(session, result, true);
    }, { ...options, snapshot: link, expirationReconciliation: true });
    if (!exhausted || !verified || !history.has(verified.paymentId)) return 'blocked';
    const reference = verified.paymentId;

    const blocked = Symbol('Checkout recovery blocked');
    try {
      return await this.knex.transaction(async (trx) => {
        const db = tenantDb(trx, this.tenantId);
        const invoice = await db.table('invoices').where({ invoice_id: link.invoice_id })
          .forUpdate().first('currency_code');
        if (!invoice || invoice.currency_code?.toUpperCase() !== link.currency) return 'blocked';
        const row = this.checkoutRecoverySnapshot(link).transacting(trx);
        if (!await row.clone().forUpdate().first('link_id')) return 'blocked';

        const current = await observations().transacting(trx).forUpdate().skipLocked();
        const byId = new Map(current.map((receipt) => [receipt.event_id, receipt]));
        // The history scan may record corroboration. It cannot replace the
        // original receipt or change its ownership, contents or processing state.
        if (before.some((receipt) => !isDeepStrictEqual(receipt, byId.get(receipt.event_id)))) return 'blocked';

        if (eligible.some((id) => !byId.has(id))) return 'blocked';

        const relevant = new Set(known);
        for (const receipt of current) {
          if (receipt.intent && !receipt.event_data[CHECKOUT_HISTORY_UNATTRIBUTED]) relevant.add(receipt.intent);
          const reservation = receipt.event_data[CHECKOUT_READ_PAYMENT_INTENT];
          if (reservation && !receipt.event_data[STRIPE_OBSERVATION_BEFORE_PROVIDER]) relevant.add(reservation);
        }
        const outcomes = new Map<string, CheckoutHistoryOutcome>();
        for (const entry of history.values()) {
          const outcome = await this.checkoutHistoryOutcome(session, entry, relevant, trx);
          if (outcome.attribution === 'uncertain' || (outcome.attribution === 'invoice' && !outcome.settled)) {
            return 'blocked';
          }
          outcomes.set(entry.intent.id, outcome);
        }
        if ([...relevant].some((ref) => outcomes.get(ref)?.attribution !== 'invoice')) return 'blocked';
        const posted = await this.postedStripePayments(link.invoice_id, priorReference, trx).first('payment_id', 'amount');
        if (posted?.payment_id !== payment.payment_id || Number(posted.amount) !== amount) return 'blocked';

        const excluded: string[] = [];
        for (const receipt of current) {
          if (!receipt.intent) {
            if (receipt.processed || receipt.event_data.data.object.payment_status != null) return 'blocked';
            continue;
          }
          const outcome = outcomes.get(receipt.intent);
          if (!outcome) return 'blocked';
          if (receipt.event_data[CHECKOUT_HISTORY_UNATTRIBUTED]) {
            if (!receipt.processed) return 'blocked';
            if (outcome.attribution === 'other') excluded.push(receipt.event_id);
            continue;
          }
          if (outcome.attribution !== 'invoice' ||
              (receipt.event_data.data.object.payment_status === 'paid' && outcome.settled !== 'posted') ||
              (receipt.event_data[CHECKOUT_INTENT_CANCELLED] && outcome.settled !== 'cancelled')) return 'blocked';
        }

        const fenced = await this.fenceCheckoutReads(candidates.clone().whereIn('event_id', eligible), trx);
        if (fenced.length !== eligible.length) throw blocked;
        // Any live/new read or reference that was not locked needs its own pass.
        row.whereNotExists(receiptRows.clone().whereNotIn('event_id', [...byId.keys()])
          .select(this.knex.raw('1')));
        row.whereNotExists(reads.clone().whereRaw("processing_status IS DISTINCT FROM 'failed'")
          .select(this.knex.raw('1')));

        // Retain candidates proved unrelated for audit, outside the exact-session receipt set.
        if (excluded.length) await receiptRows.clone().whereIn('event_id', excluded).transacting(trx)
          .update({ event_type: CHECKOUT_HISTORY_EXCLUDED });
        const recovery = { credit_recovery_checkout: null };
        const updated = sessionId !== link.external_link_id ? await row.update(recovery)
          : link.status === 'completed' ? await row.update({
            ...recovery,
            metadata: trx.raw("metadata || jsonb_build_object('payment_intent', ?::text)", [reference]),
          })
          : await this.completeCheckoutLink(row, reference, recovery);
        if (!updated) throw blocked;
        return 'resolved';
      });
    } catch (error) {
      if (error !== blocked) throw error;
      return 'blocked';
    }
  }

  private async checkoutHistoryOutcome(
    link: IInvoicePaymentLink,
    { intent, checkout, associationVerified }: CheckoutHistoryEntry,
    known: ReadonlySet<string>,
    trx?: Knex.Transaction,
  ): Promise<CheckoutHistoryOutcome> {
    if (!associationVerified) return { attribution: 'uncertain' };
    const connection = trx ?? this.knex;
    const db = tenantDb(connection, this.tenantId);
    const invoiceIds = new Set<string>();
    if (known.has(intent.id)) invoiceIds.add(link.invoice_id);
    const exact = checkout?.id === link.external_link_id;
    if (exact && !this.matchesCheckoutMetadata(link, checkout.metadata)) return { attribution: 'uncertain' };

    const currency = intent.currency.toUpperCase();
    for (const metadata of [checkout?.metadata, intent.metadata]) {
      if (metadata?.tenant_id !== undefined && metadata.tenant_id !== this.tenantId) return { attribution: 'uncertain' };
      if (!metadata || metadata.invoice_id === undefined) continue;
      const invoiceId = metadata.invoice_id;
      if (metadata.tenant_id !== this.tenantId || !UUID_FORMAT.test(invoiceId)) {
        return { attribution: 'uncertain' };
      }
      const invoice = await db.table('invoices').where({ invoice_id: invoiceId }).first('currency_code', 'client_id');
      if (invoice?.currency_code?.toUpperCase() !== currency ||
          (metadata.client_id !== undefined && metadata.client_id !== invoice.client_id)) return { attribution: 'uncertain' };
      invoiceIds.add(invoiceId);
    }

    const postings = this.postedStripePayments(undefined, intent.id, connection);
    if (trx) postings.forUpdate();
    const [posting, duplicate] = await postings.limit(2).select('invoice_id', 'amount');
    if (duplicate || (posting && (Number(posting.amount) !== intent.amount || intent.status !== 'succeeded'))) {
      return { attribution: 'uncertain' };
    }
    if (posting) {
      const invoice = await db.table('invoices').where({ invoice_id: posting.invoice_id }).first('currency_code');
      if (invoice?.currency_code?.toUpperCase() !== currency) return { attribution: 'uncertain' };
      invoiceIds.add(posting.invoice_id);
    }
    if (checkout && !exact) {
      const owners = db.table('invoice_payment_links').where({
        provider_type: 'stripe', external_link_id: checkout.id,
      });
      if (trx) owners.forUpdate();
      const [owner, duplicateOwner] = await owners.limit(2).select('invoice_id', 'amount', 'currency', 'link_id');
      if (duplicateOwner || (owner && (Number(owner.amount) !== intent.amount || owner.currency !== currency ||
          (checkout.metadata?.payment_link_id && checkout.metadata.payment_link_id !== owner.link_id) ||
          (checkout.metadata?.psa_checkout_reservation && checkout.metadata.psa_checkout_reservation !== owner.link_id)))) {
        return { attribution: 'uncertain' };
      }
      if (owner) invoiceIds.add(owner.invoice_id);
    }

    const attemptId = intent.metadata?.autopay_attempt_id;
    const hasAutopay = await connection.raw("SELECT to_regclass('public.invoice_autopay_attempts') AS relation");
    if (hasAutopay.rows[0]?.relation) {
      const attempts = db.table('invoice_autopay_attempts').where({ provider_type: 'stripe' }).where((query) => {
        query.where({ payment_intent_id: intent.id });
        if (attemptId && UUID_FORMAT.test(attemptId)) {
          query.orWhere({ attempt_id: attemptId });
        }
      });
      if (trx) attempts.forUpdate();
      const [attempt, duplicateAttempt] = await attempts.limit(2);
      if (duplicateAttempt || (attemptId && attempt?.attempt_id !== attemptId)) return { attribution: 'uncertain' };
      if (attempt) {
        const method = db.table('payment_methods').where({
          payment_method_id: attempt.payment_method_id, provider_type: 'stripe',
        });
        if (trx) method.forUpdate();
        const customer = await method.first('external_customer_id');
        if (customer?.external_customer_id !== intent.customer || Number(attempt.amount) !== intent.amount ||
            attempt.currency !== currency || (attempt.payment_intent_id && attempt.payment_intent_id !== intent.id)) {
          return { attribution: 'uncertain' };
        }
        invoiceIds.add(attempt.invoice_id);
      }
    } else if (attemptId) {
      return { attribution: 'uncertain' };
    }

    if (checkout && (checkout.amount_total !== intent.amount || checkout.currency?.toUpperCase() !== currency ||
        (checkout.payment_status === 'paid' && (checkout.status !== 'complete' || intent.status !== 'succeeded')) ||
        (intent.status === 'succeeded' && checkout.payment_status !== 'paid'))) return { attribution: 'uncertain' };
    if (invoiceIds.size !== 1) return { attribution: 'uncertain' };
    if (!invoiceIds.has(link.invoice_id)) return { attribution: 'other' };
    if (currency !== link.currency) return { attribution: 'uncertain' };
    const cancelled = intent.status === 'canceled' &&
      (!checkout || (checkout.payment_status === 'unpaid' && ['complete', 'expired'].includes(checkout.status ?? '')));
    return { attribution: 'invoice', settled: posting ? 'posted' : cancelled ? 'cancelled' : null };
  }

  private async recordCheckoutHistoryEntry(
    link: IInvoicePaymentLink,
    entry: CheckoutHistoryEntry,
    known: ReadonlySet<string>,
    options?: { obligation?: CreditRecoveryCheckout },
  ) {
    const outcome = await this.checkoutHistoryOutcome(link, entry, known);
    if (outcome.attribution === 'other') return outcome.attribution;
    const { intent, checkout } = entry;
    const unattributed = outcome.attribution === 'uncertain';
    // A malformed entry invalidates this scan. A durable candidate requires
    // an identifiable payment observation from Stripe.
    if (unattributed && (!Number.isSafeInteger(intent.amount) || !intent.currency)) return outcome.attribution;
    const saved = await this.recordCheckoutObservation(link, async () => ({
      result: true, intent: intent.id, unattributed,
      paymentStatus: unattributed ? undefined : checkout?.payment_status ?? (intent.status === 'succeeded' ? 'paid' : 'unpaid'),
      cancelled: outcome.attribution === 'invoice' && outcome.settled === 'cancelled',
    }), { ...options, observedEvidence: true });
    if (!saved) throw new Error('Stripe Checkout history observation could not be recorded');
    return outcome.attribution;
  }

  private async observeStripeCheckout(
    link: IInvoicePaymentLink,
    options?: {
      obligation?: CreditRecoveryCheckout;
      expirationReconciliation?: boolean;
      verifyActive?: boolean;
      conflictingIntents?: boolean;
      snapshot?: CreditRecoveryLink;
    },
  ) {
    const storedIntent = link.metadata?.payment_intent;
    const corroboratedReads = options?.expirationReconciliation ? [] : await this.fenceAbandonedCheckoutReads(
      link, link.external_link_id, typeof storedIntent === 'string' ? storedIntent : undefined,
    );

    const expirationReads = !storedIntent && !options?.obligation && link.metadata?.expire_state === 'awaiting_checkout_outcome'
      ? this.signedUnusedCheckoutReads(link)
      : undefined;
    const preProviderReads = expirationReads && unstartedStripeObservations(expirationReads.clone());
    const preProviderIds = preProviderReads
      ? await this.knex.transaction((trx) => this.fenceCheckoutReads(preProviderReads, trx))
      : [];
    const provider = this.provider;
    const ambiguousReads = this.checkoutReceiptRows(link, link.external_link_id)
      .where({ event_type: SCHEDULED_CHECKOUT_READ, processed: false })
      .whereRaw("event_data->>? IS DISTINCT FROM 'true'", [STRIPE_OBSERVATION_BEFORE_PROVIDER])
      .where((read) => {
        read.whereRaw("event_data->>? = 'true'", [CHECKOUT_READ_WITH_KNOWN_INTENT]);
        if (expirationReads) read.orWhereIn('event_id', expirationReads.clone().select('event_id'));
      });
    // Snapshot candidates before reading Stripe. A receipt that appeared
    // later, or still has a live owner, must participate in the closing guard.
    const ambiguousIds = provider?.getVerifiedUnusedCheckout
      ? await ambiguousReads.clone().pluck<string[]>('event_id')
      : [];
    const knownIntent = typeof storedIntent === 'string' ? storedIntent : options?.obligation?.payment_intent ?? undefined;
    const readOptions = { obligation: options?.obligation, knownIntent };
    const snapshot = options?.snapshot ?? { ...link, credit_recovery_checkout: options?.obligation ?? null };
    const payment = await this.recordCheckoutObservation(link, async (trx, startProviderRead) => {
      if (options?.obligation) {
        // Once the receipt is reserved, recheck that recovery has kept this session.
        const registered = await tenantDb(trx, this.tenantId).table('invoice_payment_links')
          .where({ invoice_id: link.invoice_id, link_id: link.link_id, provider_type: 'stripe' })
          .whereRaw('credit_recovery_checkout = ?::jsonb', [JSON.stringify(options.obligation)])
          .first('link_id');
        if (!registered) return { result: null };
      }
      const current = options?.verifyActive || options?.expirationReconciliation
        ? await this.checkoutLinkRow(link).whereIn('status', ['active', 'expire_pending']).transacting(trx).first()
        : link;
      if (!current || !await startProviderRead()) return { result: null };
      const result = await this.readProtectedCheckoutStatus(current, readOptions);
      return this.checkoutStatusObservation(current, result, options?.conflictingIntents);
    }, {
      ...readOptions,
      // An unknown-intent signed expiration reserves an autocommitted receipt
      // and checks that the session is still pending before entering Stripe.
      snapshot: options?.expirationReconciliation && !knownIntent ? undefined : snapshot,
      expirationReconciliation: options?.expirationReconciliation,
    });
    const verifiedPayment = this.verifiedStripeCheckout(link, payment);
    const unused = verifiedPayment && this.matchesUnusedCheckout(link, verifiedPayment);
    if (unused) corroboratedReads.push(...preProviderIds);
    const closed = payment && this.isUnpaidClosedCheckout(link, payment, null) &&
      payment.amount === Number(link.amount) && payment.currency === link.currency;
    if (ambiguousIds.length && closed && (!knownIntent || !await this.hasPostedStripePayment(link.invoice_id, knownIntent))) {
      let historyExhausted = false;
      const excludedHistory: CheckoutHistoryEntry[] = [];
      const known = new Set<string>(knownIntent ? [knownIntent] : []);
      const evidence = await this.recordCheckoutObservation(link, async (_trx, startProviderRead) => {
        if (!await startProviderRead()) return { result: null };
        const capture = this.captureCheckoutIntent(link, readOptions);
        const onHistoryExhausted = () => { historyExhausted = true; };
        const result = await provider?.getVerifiedUnusedCheckout?.(
          link.external_link_id, capture, onHistoryExhausted, {
            capture: async (entry) => {
              const attribution = await this.recordCheckoutHistoryEntry(link, entry, known, readOptions);
              if (attribution === 'other') excludedHistory.push(entry);
              return attribution;
            },
          },
        ) ?? null;
        return this.checkoutStatusObservation(link, result, true);
      }, { ...readOptions, snapshot, expirationReconciliation: true });
      const verified = this.verifiedStripeCheckout(link, evidence);
      if (verified && (this.isPaidCheckout(verified) || this.isProcessingCheckout(verified))) {
        return { payment: verified, corroboratedReads };
      }
      if (historyExhausted || (verified &&
          (this.matchesUnusedCheckout(link, verified) || this.matchesClosedCheckoutCancellation(link, verified)))) {
        const candidates = ambiguousReads.whereIn('event_id', ambiguousIds);
        corroboratedReads.push(...await this.knex.transaction(async (trx) => {
          if (excludedHistory.length) {
            await tenantDb(trx, this.tenantId).table('invoices')
              .where({ invoice_id: link.invoice_id }).forUpdate().first('invoice_id');
            if (!await this.checkoutRecoverySnapshot(snapshot).transacting(trx).forUpdate().first('link_id')) return [];
            const receipts = this.checkoutIntentReceipts(link, link.external_link_id).transacting(trx);
            for (const entry of excludedHistory) {
              const sameReference = receipts.clone().whereRaw(`${EXPIRATION_RECEIPT_INTENT} = ?`, [entry.intent.id]);
              if (await sameReference.clone().whereRaw("event_data->>? IS DISTINCT FROM 'true'", [CHECKOUT_HISTORY_UNATTRIBUTED])
                .first('event_id') || (await this.checkoutHistoryOutcome(link, entry, known, trx)).attribution !== 'other') return [];
              await sameReference.where({ processed: true })
                .whereRaw("event_data->>? = 'true'", [CHECKOUT_HISTORY_UNATTRIBUTED])
                .update({ event_type: CHECKOUT_HISTORY_EXCLUDED });
            }
          }
          return this.fenceCheckoutReads(candidates, trx);
        }));
        return { payment: verified, corroboratedReads };
      }
    }
    return { payment: verifiedPayment, corroboratedReads };
  }

  private async checkoutStatusObservation(link: IInvoicePaymentLink, payment: PaymentDetails | null, recordCancellation = false) {
    // Match the observation's owner before retaining it. Stored intent
    // agreement is checked only after the receipt commits.
    const evidence = this.checkoutEvidence(link, payment);
    if (!evidence) return { result: null };
    const { checkout, paymentId } = evidence;
    const cancelled = this.matchesClosedCheckoutCancellation(link, evidence, null);
    const stored = link.metadata?.payment_intent;
    const identity = cancelled && !recordCancellation
      ? await this.readCheckoutReceiptIntent(link, link.external_link_id, typeof stored === 'string' ? stored : undefined)
      : undefined;
    const confirmedCancellation = cancelled && (recordCancellation || Boolean(identity?.conflict));
    const retain = checkout.paymentStatus === 'paid' || ['succeeded', 'processing', 'requires_capture'].includes(checkout.intentStatus ?? '') ||
      confirmedCancellation ||
      (checkout.status !== 'open' && checkout.intentStatus !== 'canceled' && checkout.intentStatus !== undefined);
    return {
      result: evidence,
      intent: retain && paymentId !== checkout.sessionId ? paymentId : undefined,
      paymentStatus: checkout.paymentStatus,
      cancelled: confirmedCancellation,
    };
  }

  private captureCheckoutIntent(
    link: IInvoicePaymentLink,
    options?: { obligation?: CreditRecoveryCheckout },
  ) {
    return async (session: Stripe.Checkout.Session, exactHistoryMatch?: boolean): Promise<void | false> => {
      if (session.id !== link.external_link_id || !this.matchesCheckoutMetadata(link, session.metadata)) return false;
      const expanded = typeof session.payment_intent === 'object' ? session.payment_intent : null;
      const intent = typeof session.payment_intent === 'string' ? session.payment_intent : expanded?.id;
      if (!intent) return false;
      const cancelled = exactHistoryMatch && expanded?.status === 'canceled' && session.payment_status === 'unpaid' &&
        (session.status === 'expired' || session.status === 'complete') &&
        session.amount_total === Number(link.amount) && session.currency?.toUpperCase() === link.currency &&
        expanded.amount === Number(link.amount) && expanded.currency?.toUpperCase() === link.currency;
      const saved = await this.recordCheckoutObservation(link, async () => ({
        result: true, intent, paymentStatus: session.payment_status, cancelled,
      }), { obligation: options?.obligation, observedEvidence: true });
      if (!saved) return false;
    };
  }

  private async readProtectedCheckoutStatus(
    link: IInvoicePaymentLink,
    options?: { obligation?: CreditRecoveryCheckout },
  ) {
    if (this.provider?.getProtectedCheckoutStatus) {
      return this.provider.getProtectedCheckoutStatus(link.external_link_id, this.captureCheckoutIntent(link, options));
    }
    return this.providerSessionStatus(link.external_link_id);
  }

  private async recordCheckoutObservation<T>(
    link: CheckoutSessionOwner,
    observe: (trx: Knex.Transaction, startProviderRead: () => Promise<number>) => Promise<{
      result: T;
      sessionId?: string;
      intent?: string;
      paymentStatus?: string;
      uncertain?: boolean;
      cancelled?: boolean;
      unattributed?: boolean;
    }>,
    options?: {
      obligation?: CreditRecoveryCheckout; creation?: CheckoutCreation; snapshot?: CreditRecoveryLink;
      expirationReconciliation?: boolean; knownIntent?: string; observedEvidence?: boolean;
    },
  ): Promise<T | null> {
    const externalEventId = `psa:checkout-read:${randomUUID()}`;
    const session = {
      id: link.external_link_id,
      metadata: { tenant_id: this.tenantId, invoice_id: link.invoice_id, payment_link_id: link.link_id },
    };
    const rows = this.tenantTable<IPaymentWebhookEvent>('payment_webhook_events');
    const event = { provider_type: 'stripe', external_event_id: externalEventId, event_type: SCHEDULED_CHECKOUT_READ } as const;
    // Nested receipt writes already have provider evidence. Their parent read
    // protects that observation until it can be recorded.
    const beforeProvider = !options?.observedEvidence;
    const reclaim = (trx: Knex.Transaction) => reclaimAbandonedStripeObservations(
      this.checkoutReceiptRows(link, session.id)
        .where({ event_type: SCHEDULED_CHECKOUT_READ })
        .whereRaw(`${EXPIRATION_RECEIPT_INTENT} IS NULL`)
        .whereRaw("event_data #>> '{data,object,payment_status}' IS NULL"), trx,
    );

    // Reserve the observation before contacting Stripe. If the result cannot be saved,
    // the incomplete receipt prevents a later omission from closing the session.
    const reserve = (query: typeof rows) => reserveStripeObservation(query, event, {
      tenant: this.tenantId, invoice_id: link.invoice_id,
    }, {
      data: { object: session },
      ...(options?.knownIntent ? { [CHECKOUT_READ_WITH_KNOWN_INTENT]: true, [CHECKOUT_READ_PAYMENT_INTENT]: options.knownIntent } : {}),
      ...(options?.expirationReconciliation ? { [EXPIRATION_RECONCILIATION_READ]: true } : {}),
    }, beforeProvider);
    const creation = options?.creation;
    if (creation) {
      const reserved = await this.knex.transaction(async (trx) => {
        const claim = await this.checkoutCreationSnapshot(creation).transacting(trx).forUpdate().first('link_id');
        if (!claim) return false;
        if (beforeProvider) await reclaim(trx);
        await reserve(rows.clone().transacting(trx));
        return true;
      });
      if (!reserved) return null;
    } else if (options?.snapshot) {
      const snapshot = options.snapshot;
      const reserved = await this.knex.transaction(async (trx) => {
        await tenantDb(trx, this.tenantId).table('invoices')
          .where({ invoice_id: link.invoice_id }).forUpdate().first('invoice_id');
        if (!await this.checkoutRecoverySnapshot(snapshot).transacting(trx).first('link_id')) return false;
        if (beforeProvider) await reclaim(trx);
        await reserve(rows.clone().transacting(trx));
        return true;
      });
      if (!reserved) return null;
    } else {
      if (beforeProvider) await this.knex.transaction(reclaim);
      await reserve(rows.clone());
    }

    const read = rows.where(event).where({ processed: false, processing_status: 'processing' });
    const observation = await this.knex.transaction(async (trx) => {
      // Reserve durably first, then hold only the receipt during provider I/O.
      if (!await lockStripeObservation(read, trx, beforeProvider)) return { result: null };

      const startProviderRead = () => startStripeObservation(read, this.knex);
      const { result, sessionId, intent, paymentStatus, uncertain, cancelled, unattributed } = await observe(trx, startProviderRead);
      if (intent) {
        const duplicate = await this.checkoutIntentReceipts(link, sessionId ?? session.id).transacting(trx)
          .where({ event_type: SCHEDULED_CHECKOUT_READ, processed: true })
          .whereRaw(`${EXPIRATION_RECEIPT_INTENT} = ?`, [intent])
          .whereRaw("event_data #>> '{data,object,payment_status}' IS NOT DISTINCT FROM ?", [paymentStatus ?? null])
          .whereRaw("COALESCE(event_data->>?, 'false') = ?", [CHECKOUT_INTENT_CANCELLED, String(Boolean(cancelled))])
          .whereRaw("COALESCE(event_data->>?, 'false') = ?", [CHECKOUT_HISTORY_UNATTRIBUTED, String(Boolean(unattributed))])
          .first('event_id');
        if (duplicate) {
          await read.clone().transacting(trx).delete();
          return { result };
        }
        const evidence = {
          event_data: {
            data: { object: { ...session, id: sessionId ?? session.id, payment_intent: intent, payment_status: paymentStatus } },
            ...(cancelled ? { [CHECKOUT_INTENT_CANCELLED]: true } : {}),
            ...(unattributed ? { [CHECKOUT_HISTORY_UNATTRIBUTED]: true } : {}),
          },
          processed: true,
          processing_status: 'completed' as const,
          processed_at: this.knex.fn.now(),
        };
        try {
          // A savepoint lets a failed receipt write fall back while the same
          // transaction still owns the reservation.
          await trx.transaction(async (savepoint) => {
            const recorded = await read.clone().transacting(savepoint).update(evidence);
            if (!recorded) throw new Error('Stripe Checkout recovery read could not be recorded');
          });
        } catch (error) {
          let preserved = 0;
          let writeError = error;
          await trx.transaction(async (savepoint) => {
            if (creation && sessionId) {
              const prior = creation.metadata?.creation_observation;
              // Keep the original reservation and attach the exact observation
              // to the guarded link while this worker still owns its read.
              preserved = await this.checkoutCreationSnapshot(creation).transacting(savepoint)
                .whereRaw("(metadata->'creation_observation'->>'session_id' IS NULL OR metadata->'creation_observation'->>'session_id' = ?)", [sessionId])
                .whereRaw("(metadata->>'payment_intent' IS NULL OR metadata->>'payment_intent' = ?)", [intent])
                .update({ metadata: {
                  ...creation.metadata,
                  payment_intent: intent,
                  creation_observation: {
                    session_id: sessionId,
                    payment_status: prior?.payment_status === 'paid' ? 'paid' : paymentStatus,
                  },
                } });
            } else if (!cancelled && !unattributed) {
              const obligation = options?.obligation;
              const write = !obligation ? this.observeCheckoutIntent(link, intent)
                : (!obligation.payment_intent || obligation.payment_intent === intent)
                  ? this.observeLegacyCheckoutIntent(link, obligation, intent)
                  : null;
              preserved = await write?.transacting(savepoint) ?? 0;
              if (preserved) await read.clone().transacting(savepoint).delete();
            }
          }).catch((fallbackError) => {
            preserved = 0;
            writeError = fallbackError;
          });
          if (!preserved || (!creation && paymentStatus === 'paid')) {
            // The link can hold only one intent and does not attest to a paid
            // observation. Preserve evidence the guarded fallback cannot express.
            await rows.clone().transacting(trx).insert({
              ...event, ...evidence, external_event_id: `psa:checkout-read:${randomUUID()}`,
              tenant: this.tenantId, invoice_id: link.invoice_id,
            });
            await read.clone().transacting(trx).delete();
          }
          return { result: null, receiptFailure: { error: writeError } };
        }
      } else if (!uncertain) {
        await read.clone().transacting(trx).delete();
      }
      return { result };
    });
    if (observation.receiptFailure) throw observation.receiptFailure.error;
    return observation.result;
  }

  private async fenceAbandonedCheckoutReads(
    link: CheckoutReceiptOwner,
    sessionId: string,
    storedIntent?: string | null,
  ) {
    const expiration = this.unpaidCheckoutExpirationReceipts(link, sessionId);
    return this.knex.transaction(async (trx) => {
      const signedExpiration = await expiration.transacting(trx).first('event_id');
      const reads = this.checkoutReceiptRows(link, sessionId)
        .where({ event_type: SCHEDULED_CHECKOUT_READ, processed: false })
        .where((read) => read.whereRaw("event_data->>? IS DISTINCT FROM 'true'", [CHECKOUT_READ_WITH_KNOWN_INTENT])
          .orWhereRaw("event_data->>? = 'true'", [STRIPE_OBSERVATION_BEFORE_PROVIDER]))
        .where((read) => read.whereRaw("event_data->>? IS DISTINCT FROM 'true'", [STRIPE_OBSERVATION_BEFORE_PROVIDER])
          .orWhereRaw("event_data->>? = 'true'", [CHECKOUT_READ_WITH_KNOWN_INTENT])
          .orWhereRaw("event_data->>? = 'true'", [EXPIRATION_RECONCILIATION_READ]));
      if (!storedIntent) {
        const intent = this.checkoutIntentReceipts(link, sessionId)
          .whereRaw(`${EXPIRATION_RECEIPT_INTENT} IS NOT NULL`).select(this.knex.raw('1'));
        reads.where((read) => {
          if (signedExpiration) {
            // A signed expiration can itself trigger the read. That earlier receipt
            // cannot corroborate omission of an intent seen by the interrupted read.
            read.whereRaw("event_data->>? IS DISTINCT FROM 'true'", [EXPIRATION_RECONCILIATION_READ])
              .orWhereExists(intent);
          } else {
            read.whereExists(intent);
          }
        });
      }
      const abandoned = await this.fenceCheckoutReads(reads, trx);
      // Only signed unpaid expiry can corroborate a later lookup with no intent.
      return signedExpiration ? abandoned : [];
    });
  }

  private signedUnusedCheckoutReads(link: IInvoicePaymentLink) {
    // The receipt selector checks both optional Checkout identifiers when supplied.
    const expiration = this.unpaidCheckoutExpirationReceipts(link, link.external_link_id)
      .whereRaw("event_data->>? = ?", [PROTECTED_EXPIRATION_SESSION, link.external_link_id])
      .whereRaw("event_data #>> '{data,object,amount_total}' = ?", [String(link.amount)])
      .whereRaw("upper(event_data #>> '{data,object,currency}') = ?", [link.currency]);
    return this.checkoutReceiptRows(link, link.external_link_id)
      .where({ event_type: SCHEDULED_CHECKOUT_READ, processed: false })
      .whereRaw('event_data @> ?::jsonb', [JSON.stringify({ [EXPIRATION_RECONCILIATION_READ]: true })])
      .whereExists(expiration.select(this.knex.raw('1')));
  }

  private matchesUnusedCheckout(
    link: IInvoicePaymentLink,
    payment: PaymentDetails & { checkout: NonNullable<PaymentDetails['checkout']> },
  ) {
    return payment.paymentId === link.external_link_id && payment.amount === Number(link.amount) &&
      payment.currency === link.currency && this.isUnpaidClosedCheckout(link, payment);
  }

  private matchesClosedCheckoutCancellation(
    link: IInvoicePaymentLink,
    payment: PaymentDetails & { checkout: NonNullable<PaymentDetails['checkout']> },
    expectedIntent = link.metadata?.payment_intent,
  ) {
    return payment.checkout.intentStatus === 'canceled' && payment.amount === Number(link.amount) &&
      payment.currency === link.currency && this.isUnpaidClosedCheckout(link, payment, expectedIntent);
  }

  private unpaidCheckoutExpirationReceipts(link: CheckoutReceiptOwner, sessionId?: string) {
    return this.checkoutReceiptRows(link, sessionId)
      .where({ event_type: 'checkout.session.expired' })
      .whereRaw("event_data #>> '{data,object,status}' = 'expired'")
      .whereRaw("event_data #>> '{data,object,payment_status}' = 'unpaid'")
      .whereRaw(`(event_data #> '{data,object,payment_intent}' IS NULL
        OR event_data #> '{data,object,payment_intent}' = 'null'::jsonb)`);
  }

  private checkoutCreationSnapshot(creation: CheckoutCreation) {
    return this.checkoutLinkRow(creation)
      .where({ amount: creation.amount, currency: creation.currency })
      .whereIn('status', [creation.status])
      .whereRaw('expires_at IS NOT DISTINCT FROM ?::timestamptz', [creation.expires_at ?? null])
      .whereRaw('metadata = ?::jsonb', [JSON.stringify(creation.metadata)]);
  }

  private async fenceUnusedCheckoutCreationReads(creation: CheckoutCreation, fixedExpiryPassed: boolean) {
    // The signed webhook matched this claim before stamping the actual session
    // ID. Fence only placeholder receipts, before the fresh provider lookup.
    const expiration = await this.unpaidCheckoutExpirationReceipts(creation)
      .whereRaw("event_data #>> '{data,object,amount_total}' = ?", [String(creation.amount)])
      .whereRaw("upper(event_data #>> '{data,object,currency}') = ?", [creation.currency])
      .whereRaw("COALESCE(event_data #>> '{data,object,metadata,payment_link_id}', event_data #>> '{data,object,metadata,psa_checkout_reservation}') = ?", [creation.link_id])
      .whereRaw("event_data->>? = event_data #>> '{data,object,id}'", [PROTECTED_EXPIRATION_SESSION])
      .first<{ session_id: string }>(this.knex.raw("event_data #>> '{data,object,id}' AS session_id"));
    if (!expiration && !fixedExpiryPassed) return;

    const readIds = await this.knex.transaction((trx) => this.fenceCheckoutReads(
      this.unusedCheckoutCreationReads(this.checkoutReceiptRows(creation), creation.link_id)
        .whereRaw("event_data->>? IS DISTINCT FROM 'true'", [STRIPE_OBSERVATION_BEFORE_PROVIDER]), trx,
    ));
    return { sessionId: expiration?.session_id, readIds };
  }

  private unusedCheckoutCreationReads(reads: ReturnType<PaymentService['checkoutReceiptRows']>, linkId: string) {
    return reads.where({ event_type: SCHEDULED_CHECKOUT_READ, processed: false })
      .whereRaw("event_data #>> '{data,object,id}' IN (?, ?)", [linkId, `creating:${linkId}`])
      .whereRaw("event_data #> '{data,object,payment_intent}' IS NULL")
      .whereRaw("event_data #> '{data,object,payment_status}' IS NULL");
  }

  private async fenceCheckoutReads(reads: ReturnType<PaymentService['checkoutReceiptRows']>, trx: Knex.Transaction) {
    const abandoned = await lockAbandonedStripeObservations(reads, trx);
    if (abandoned.length) {
      // A live read holds its row lock. An abandoned reserver cannot write
      // evidence after its receipt has been marked failed.
      await reads.whereIn('event_id', abandoned).transacting(trx).update({ processing_status: 'failed' });
    }
    return abandoned;
  }

  private checkoutReceiptRows(link: CheckoutReceiptOwner, sessionId?: string) {
    return stripeCheckoutReceiptRows(this.knex, this.tenantId, link.invoice_id, link.link_id, sessionId);
  }

  private checkoutIntentReceipts(link: CheckoutReceiptOwner, sessionId: string) {
    return stripeCheckoutIntentReceipts(this.knex, this.tenantId, link.invoice_id, link.link_id, sessionId);
  }

  private checkoutCreationIntentReceipt(creation: CheckoutCreation) {
    return this.checkoutReceiptRows(creation)
      .where({ event_type: SCHEDULED_CHECKOUT_READ, processed: true, processing_status: 'completed' })
      .whereRaw("event_data #>> '{data,object,metadata,payment_link_id}' = ?", [creation.link_id])
      .whereRaw("event_data #>> '{data,object,id}' NOT IN (?, ?)", [creation.link_id, `creating:${creation.link_id}`])
      .whereRaw(`${EXPIRATION_RECEIPT_INTENT} IS NOT NULL`)
      .orderByRaw("(event_data #>> '{data,object,payment_status}' = 'paid') DESC NULLS LAST")
      .first<{ session_id: string; payment_intent: string; payment_status: string }>(
        this.knex.raw(`event_data #>> '{data,object,id}' AS session_id,
          ${EXPIRATION_RECEIPT_INTENT} AS payment_intent, event_data #>> '{data,object,payment_status}' AS payment_status`),
      );
  }

  private async readCheckoutCreationIntent(
    claim: CheckoutReceiptOwner & { metadata?: { payment_intent?: unknown } | null },
    sessionId?: string,
    observedIntent?: string,
  ): Promise<string | undefined> {
    const storedIntent = claim.metadata?.payment_intent;
    if ((storedIntent != null && typeof storedIntent !== 'string') ||
        (storedIntent && observedIntent && storedIntent !== observedIntent) ||
        (storedIntent && !sessionId)) {
      throw new Error('Conflicting Stripe Checkout creation intent');
    }
    if (!sessionId) return undefined;
    const intent = typeof storedIntent === 'string' ? storedIntent : observedIntent;
    const receipt = await this.readCheckoutReceiptIntent(claim, sessionId, intent);
    if (receipt.conflict) throw new Error('Conflicting Stripe Checkout creation receipts');
    return receipt.intent;
  }

  private guardCheckoutCreation(
    row: ReturnType<PaymentService['checkoutLinkRow']>,
    claim: CheckoutReceiptOwner & { metadata?: { payment_intent?: unknown } | null },
    sessionId?: string,
    intent?: string,
    { corroboratedReads, settled = false }: { corroboratedReads?: string[]; settled?: boolean } = {},
  ) {
    // A receipt for a different session under the same claim contradicts the
    // lookup. A receipt also contradicts a lookup reporting no session.
    const otherSessions = this.checkoutReceiptRows(claim)
      .whereRaw(`COALESCE(event_data #>> '{data,object,metadata,payment_link_id}',
        event_data #>> '{data,object,metadata,psa_checkout_reservation}') = ?`, [claim.link_id])
      .whereRaw("event_data #>> '{data,object,id}' IS DISTINCT FROM ?", [sessionId ?? null]);
    if (intent || corroboratedReads?.length) {
      otherSessions.whereNot((read) => {
        this.unusedCheckoutCreationReads(read, claim.link_id).where({ processing_status: 'failed' });
        if (!intent && corroboratedReads) read.whereIn('event_id', corroboratedReads);
      });
    }
    row.whereNotExists(otherSessions.select(this.knex.raw('1')))
      .whereRaw("metadata->>'payment_intent' IS NOT DISTINCT FROM ?", [claim.metadata?.payment_intent ?? null])
      .whereRaw("(metadata->'creation_observation' IS NULL OR metadata->'creation_observation'->>'session_id' = ?)", [sessionId ?? null]);
    if (!settled) row.whereRaw("metadata->'creation_observation'->>'payment_status' IS DISTINCT FROM 'paid'");
    if (sessionId) this.guardCheckoutReceiptIntent(row, claim, sessionId, intent);
    return row;
  }

  private async readCheckoutReceiptIntent(link: CheckoutReceiptOwner, sessionId: string, storedIntent?: string) {
    const [observed, conflicting] = await this.checkoutIntentReceipts(link, sessionId)
      .whereRaw("event_data->>? IS DISTINCT FROM 'true'", [CHECKOUT_HISTORY_UNATTRIBUTED])
      .whereRaw(`${EXPIRATION_RECEIPT_INTENT} IS NOT NULL`)
      .distinct<{ payment_intent: string }[]>(this.knex.raw(`${EXPIRATION_RECEIPT_INTENT} AS payment_intent`))
      .limit(2);
    return {
      intent: storedIntent ?? observed?.payment_intent,
      conflict: Boolean(conflicting || (storedIntent && observed && storedIntent !== observed.payment_intent)),
    };
  }

  private guardCheckoutReceiptIntent(
    row: ReturnType<PaymentService['checkoutLinkRow']>,
    link: CheckoutReceiptOwner,
    sessionId: string,
    intent?: string,
    options?: { storedIntent?: string | null; unpaid?: boolean; corroboratedReads?: string[] },
  ) {
    // Recheck in the closing statement. A matching intent cannot resolve a
    // separate reserved read that still has permission to write evidence.
    const receipts = this.checkoutIntentReceipts(link, sessionId).select(this.knex.raw('1'));
    if (intent) {
      row.whereNotExists(this.checkoutReceiptRows(link, sessionId)
        .where({ event_type: SCHEDULED_CHECKOUT_READ, processed: false })
        .whereRaw("processing_status IS DISTINCT FROM 'failed'")
        .select(this.knex.raw('1')));
      receipts.havingRaw(`count(*) > 0 AND bool_and(${EXPIRATION_RECEIPT_INTENT} = ?) IS NOT TRUE`, [intent]);
    }
    const exactStoredIntent = intent && intent === options?.storedIntent;
    const corroboratedReads = intent ? undefined : options?.corroboratedReads;
    if (exactStoredIntent || corroboratedReads?.length) {
      // A fenced read cannot contribute intent evidence. An exact durable
      // intent can resolve it, while omission still needs signed expiry.
      receipts.whereNot((read) => {
        read.where({ event_type: SCHEDULED_CHECKOUT_READ, processed: false, processing_status: 'failed' })
          .whereRaw(`${EXPIRATION_RECEIPT_INTENT} IS NULL`);
        if (!exactStoredIntent && corroboratedReads) read.whereIn('event_id', corroboratedReads);
      });
    }
    if (options?.unpaid && intent) {
      row.whereNotExists(this.checkoutIntentReceipts(link, sessionId)
        .whereRaw("event_data #>> '{data,object,payment_status}' = 'paid'")
        .select(this.knex.raw('1')));
    }
    return row.whereNotExists(receipts);
  }

  private observeCheckoutIntent(link: CheckoutSessionOwner, intent: string) {
    // Expiration can move the same session to expire_pending during the read.
    // Merge the observation into either protected state, preserving any
    // conflicting link evidence and leaving a replacement session alone.
    return this.checkoutLinkRow(link)
      .whereIn('status', ['active', 'expire_pending'])
      .whereRaw("(metadata->>'payment_intent' IS NULL OR metadata->>'payment_intent' = ?)", [intent])
      .whereNotExists(this.checkoutIntentReceipts(link, link.external_link_id)
        .whereRaw(`${EXPIRATION_RECEIPT_INTENT} <> ?`, [intent]).select(this.knex.raw('1')))
      .whereRaw(`(
        credit_recovery_checkout->>'session_id' IS DISTINCT FROM ?
        OR credit_recovery_checkout->>'payment_intent' IS NULL
        OR credit_recovery_checkout->>'payment_intent' = ?
      )`, [link.external_link_id, intent])
      .update({
        status: 'expire_pending',
        metadata: this.knex.raw(
          `COALESCE(metadata, '{}'::jsonb) || jsonb_build_object(
            'expire_state', 'awaiting_checkout_outcome', 'payment_intent', ?::text
          )`, [intent],
        ),
      });
  }

  private observeLegacyCheckoutIntent(link: CheckoutSessionOwner, obligation: CreditRecoveryCheckout, intent: string) {
    // The obligation can still record evidence for its own session after the
    // current link has moved on to a replacement.
    return this.tenantTable<CreditRecoveryLink>('invoice_payment_links')
      .where({ invoice_id: link.invoice_id, link_id: link.link_id, provider_type: link.provider_type })
      .whereRaw('credit_recovery_checkout = ?::jsonb', [JSON.stringify(obligation)])
      .where((query) => query.whereNot('external_link_id', obligation.session_id)
        .orWhereRaw("(metadata->>'payment_intent' IS NULL OR metadata->>'payment_intent' = ?)", [intent]))
      .update({ credit_recovery_checkout: { ...obligation, payment_intent: intent } });
  }

  private async reconcileLegacyCheckoutForCredit(
    link: CreditRecoveryLink,
    obligation: CreditRecoveryCheckout,
    { postedIntent, scheduled = false }: { postedIntent?: string; scheduled?: boolean } = {},
  ): Promise<void> {
    const sameSession = link.external_link_id === obligation.session_id;
    const canUpdateLink = sameSession && ['cancelled', 'active', 'expire_pending'].includes(link.status);
    const currentIntent = sameSession ? link.metadata?.payment_intent : undefined;
    if (currentIntent != null && typeof currentIntent !== 'string') return;
    const recordedIntent = obligation.payment_intent ?? (typeof currentIntent === 'string' ? currentIntent : undefined);

    const { intent, conflict } = await this.readCheckoutReceiptIntent(link, obligation.session_id, recordedIntent);
    const sessionLink = { ...link, external_link_id: obligation.session_id, metadata: { payment_intent: intent } };
    if (conflict || (currentIntent && currentIntent !== recordedIntent)) {
      const observation = postedIntent ? undefined : await this.observeStripeCheckout(sessionLink, {
        obligation, conflictingIntents: true, snapshot: link,
      });
      await this.reconcileConflictingCheckoutIntents(
        link, sessionLink, [typeof currentIntent === 'string' ? currentIntent : undefined, recordedIntent],
        obligation, observation?.corroboratedReads,
      );
      return;
    }
    if (postedIntent && intent !== postedIntent) return;

    const guardedRow = (expectedIntent?: string, unpaid = false, corroboratedReads?: string[]) =>
      this.guardCheckoutReceiptIntent(
        this.checkoutLinkSnapshot(link).whereRaw('credit_recovery_checkout = ?::jsonb', [JSON.stringify(obligation)]),
        link, obligation.session_id, expectedIntent, { storedIntent: recordedIntent, unpaid, corroboratedReads },
      );
    if (intent && await this.hasPostedStripePayment(link.invoice_id, intent)) {
      if (scheduled) await this.fenceAbandonedCheckoutReads(link, obligation.session_id, recordedIntent);
      const row = guardedRow(intent);
      const resolved = { credit_recovery_checkout: null };
      if (canUpdateLink) await this.completeCheckoutLink(row, intent, resolved);
      else await row.update(resolved);
      return;
    }
    if (postedIntent) return;

    const { payment, corroboratedReads } = await this.observeStripeCheckout(sessionLink, { obligation, snapshot: link });
    if (!payment) return;

    if (this.isProcessingCheckout(payment)) {
      if (!obligation.payment_intent) await this.observeLegacyCheckoutIntent(link, obligation, payment.paymentId);
      return;
    }

    const decisionIntent = intent ?? (payment.checkout.intentStatus ? payment.paymentId : undefined);
    if (this.isUnpaidClosedCheckout(sessionLink, payment)) {
      await guardedRow(decisionIntent, true, corroboratedReads).update({
        credit_recovery_checkout: null,
        ...(canUpdateLink ? { status: 'expired' } : {}),
      });
    } else if (this.isPaidCheckout(payment)) {
      const row = guardedRow(decisionIntent);
      // Keep confirmed payment evidence through local posting, even if the
      // current link belongs to a replacement session.
      const observed = { credit_recovery_checkout: { ...obligation, payment_intent: payment.paymentId } };
      if (canUpdateLink) {
        await this.completeCheckoutLink(row, payment.paymentId, observed);
      } else if (!obligation.payment_intent) {
        await row.update(observed);
      }
    }
  }

  private async reconcileConflictingCheckoutIntents(
    link: IInvoicePaymentLink,
    session: CheckoutSessionOwner,
    stored: (string | null | undefined)[],
    obligation?: CreditRecoveryCheckout,
    corroboratedReads?: string[],
  ): Promise<boolean> {
    const rows = this.checkoutIntentReceipts(session, session.external_link_id);
    if (corroboratedReads?.length) {
      rows.whereNot((receipt) => receipt.whereIn('event_id', corroboratedReads)
        .where({ event_type: SCHEDULED_CHECKOUT_READ, processed: false, processing_status: 'failed' }));
    }
    const observations = await rows.clone().select<{ intent: string; paid: boolean; cancelled: boolean }[]>(
      this.knex.raw(`${EXPIRATION_RECEIPT_INTENT} AS intent`),
      this.knex.raw("event_data #>> '{data,object,payment_status}' = 'paid' AS paid"),
      this.knex.raw("event_type = ? AND event_data->>? = 'true' AS cancelled", [SCHEDULED_CHECKOUT_READ, CHECKOUT_INTENT_CANCELLED]),
    );
    const intents = new Set(stored.filter((intent): intent is string => Boolean(intent)));
    for (const { intent } of observations) {
      if (!intent) return false;
      intents.add(intent);
    }

    const cancelledIntents: string[] = [];
    let postedIntent: string | undefined;
    for (const intent of intents) {
      const evidence = observations.filter((item) => item.intent === intent);
      if (await this.hasPostedStripePayment(link.invoice_id, intent)) {
        postedIntent = intent;
        continue;
      }
      if (evidence.some((item) => item.paid) || !evidence.some((item) => item.cancelled)) return false;
      cancelledIntents.push(intent);
    }

    if (link.status === 'completed' && !postedIntent) return false;

    // Closing is conditional on the same set of evidence. A live read or
    // new conflicting intent must take part in the next recovery pass.
    const row = this.checkoutLinkSnapshot(link).whereNotExists(rows.clone().where((receipt) => receipt
      .whereRaw(`${EXPIRATION_RECEIPT_INTENT} IS NULL`)
      .orWhereRaw(`NOT (${EXPIRATION_RECEIPT_INTENT} = ANY(?::text[]))`, [[...intents]])
      .orWhere((paid) => paid.whereRaw("event_data #>> '{data,object,payment_status}' = 'paid'")
        .whereRaw(`${EXPIRATION_RECEIPT_INTENT} = ANY(?::text[])`, [cancelledIntents]))).select(this.knex.raw('1')));
    if (obligation) row.whereRaw('credit_recovery_checkout = ?::jsonb', [JSON.stringify(obligation)]);
    if (link.external_link_id !== session.external_link_id) {
      return Number(await row.update({ credit_recovery_checkout: null })) > 0;
    }
    const recovery = obligation ? { credit_recovery_checkout: null } : undefined;
    return postedIntent ? Number(await this.completeCheckoutLink(row, postedIntent, recovery)) > 0
      : Number(await row.update({ ...recovery, status: 'expired' })) > 0;
  }

  private postedStripePayments(invoiceId: string | undefined, intent: string | string[], connection: Knex = this.knex) {
    const postings = tenantDb(connection, this.tenantId).table('invoice_payments').where({
      payment_method: 'stripe', status: 'completed',
    }).whereIn('reference_number', Array.isArray(intent) ? intent : [intent]).where('amount', '>', 0);
    return invoiceId ? postings.where({ invoice_id: invoiceId }) : postings;
  }

  private async hasPostedStripePayment(invoiceId: string, intent: string): Promise<boolean> {
    return Boolean(await this.postedStripePayments(invoiceId, intent).first('payment_id'));
  }

  /** A crashed Checkout creator can be reconciled after its fixed provider expiry. */
  async recoverExpiredCheckoutCreations(invoiceId: string): Promise<void> {
    const creations = await this.tenantTable<CheckoutCreation>('invoice_payment_links')
      .where({ invoice_id: invoiceId, provider_type: 'stripe' })
      .whereIn('status', STRIPE_CHECKOUT_CREATION_STATES)
      .where('expires_at', '<=', this.knex.fn.now());
    for (const creation of creations) await this.finishCheckoutCreation(creation, 'reconcile');
  }

  private webhookEventRow(event: PaymentWebhookEvent) {
    return this.tenantTable<IPaymentWebhookEvent>('payment_webhook_events')
      .where({ provider_type: event.provider, external_event_id: event.eventId });
  }

  private async getBalanceDue(invoice: InvoiceData): Promise<number> {
    const payments = await tenantDb(this.knex, this.tenantId).table('invoice_payments')
      .where({ invoice_id: invoice.invoice_id }).sum('amount as total').first();
    return invoice.total_amount - (invoice.credit_applied ?? 0) - parseInt(payments?.total || '0', 10);
  }

  private async reserveCheckout(invoiceId: string, request: CreatePaymentLinkRequest, verifiedBalanceDue?: number) {
    return this.knex.transaction(async (trx) => {
      const db = tenantDb(trx, this.tenantId);
      const invoice = await db.table<InvoiceData>('invoices').where({ invoice_id: invoiceId }).forUpdate().first();
      if (!invoice ||
          await hasDirectCheckoutExposure(trx, this.tenantId, invoiceId) ||
          !await this.matchesDirectCollection(trx, invoice, request.amount, request.currency, verifiedBalanceDue)) return null;

      const linkId = randomUUID();
      await db.table('invoice_payment_links').insert({
        tenant: this.tenantId,
        link_id: linkId,
        invoice_id: invoiceId,
        external_link_id: `creating:${linkId}`,
        provider_type: 'stripe',
        status: 'checkout_creating',
        url: '',
        amount: request.amount,
        currency: request.currency.toUpperCase(),
        expires_at: request.expiresAt,
      });
      return linkId;
    });
  }

  private async verifyActiveCheckout(link: IInvoicePaymentLink, verifiedBalanceDue?: number): Promise<boolean> {
    const session = await this.providerSessionStatus(link.external_link_id);
    if (session?.checkout?.status !== 'open' || session.checkout.sessionId !== link.external_link_id ||
        session.checkout.paymentStatus !== 'unpaid' ||
        ['processing', 'succeeded', 'requires_capture'].includes(session.checkout.intentStatus ?? '') ||
        session.checkout.metadata?.tenant_id !== this.tenantId ||
        session.checkout.metadata?.invoice_id !== link.invoice_id ||
        (session.checkout.metadata?.payment_link_id !== undefined && session.checkout.metadata.payment_link_id !== link.link_id) ||
        session.amount !== Number(link.amount) || session.currency !== link.currency) {
      return false;
    }
    return this.knex.transaction(async (trx) => {
      const db = tenantDb(trx, this.tenantId);
      const invoice = await db.table<InvoiceData>('invoices').where({ invoice_id: link.invoice_id }).forUpdate().first();
      if (!invoice || !await this.matchesDirectCollection(trx, invoice, Number(link.amount), link.currency, verifiedBalanceDue)) return false;
      const active = await db.table<IInvoicePaymentLink>('invoice_payment_links')
        .where({ invoice_id: link.invoice_id, status: 'active' });
      return active.length === 1 && active[0].link_id === link.link_id &&
        active[0].external_link_id === link.external_link_id &&
        Number(active[0].amount) === Number(link.amount) && active[0].currency === link.currency && active[0].url === link.url &&
        Boolean(active[0].expires_at && new Date(active[0].expires_at).getTime() > Date.now());
    });
  }

  private async matchesDirectCollection(conn: Knex, invoice: InvoiceData, amount: number, currency: string, verifiedBalanceDue?: number): Promise<boolean> {
    if ((invoice.currency_code || 'USD').toUpperCase() !== currency.toUpperCase()) return false;
    const resolution = await this.resolveDirectCheckout(invoice.invoice_id, false, conn, invoice);
    if (resolution.owner !== 'direct' || resolution.verifiedBalanceDue !== verifiedBalanceDue) return false;
    const payments = await tenantDb(conn, this.tenantId).table('invoice_payments')
      .where({ invoice_id: invoice.invoice_id }).sum('amount as total').first();
    return amount > 0 && computeVerifiedAlgaPayBalance(invoice, payments?.total) === amount;
  }

  private async resolveDirectCheckout(invoiceId: string, allowDirectCheckoutRecovery = false, conn = this.knex, currentInvoice?: InvoiceData) {
    const invoice = currentInvoice ?? await this.getInvoice(invoiceId);
    if (!invoice) return { owner: 'none', verifiedBalanceDue: undefined } as const;
    return resolveInvoiceCollectionOwner({
      tenantId: this.tenantId, invoiceId, invoice, knex: conn,
      skipProviderProbe: true, failClosedOnDirectLookupError: true, verifyDelegatedCheckout: true, allowDirectCheckoutRecovery,
    });
  }

  /**
   * Processes a payment webhook event.
   */
  async processWebhookEvent(event: PaymentWebhookEvent): Promise<WebhookProcessingResult> {
    if (event.eventType === SCHEDULED_CHECKOUT_READ || event.eventType === AUTOPAY_HISTORY_READ) {
      return { success: false, error: 'Reserved payment event type' };
    }

    // Check for duplicate event (idempotency)
    const existingEvent = await this.webhookEventRow(event).first();

    if (existingEvent?.processed) {
      logger.debug('[PaymentService] Webhook event already processed', {
        tenantId: this.tenantId,
        eventId: event.eventId,
        eventType: event.eventType,
      });
      return {
        success: true,
        paymentRecorded: false,
      };
    }

    const expiration: CheckoutExpirationProtection | undefined =
      event.eventType === 'checkout.session.expired' ? {} : undefined;
    const stripeExpiration = expiration && event.provider === 'stripe';
    if (stripeExpiration && event.externalLinkId &&
        existingEvent?.event_data?.[PROTECTED_EXPIRATION_SESSION] === event.externalLinkId) {
      expiration.creditProtected = true;
    }

    // Store the event for tracking. The protection marker is local processing evidence.
    let eventData = event.payload as Record<string, unknown>;
    if (stripeExpiration && eventData && typeof eventData === 'object' && PROTECTED_EXPIRATION_SESSION in eventData) {
      eventData = { ...eventData };
      delete eventData[PROTECTED_EXPIRATION_SESSION];
    }
    const eventRecord: Partial<IPaymentWebhookEvent> = {
      tenant: this.tenantId,
      provider_type: event.provider,
      external_event_id: event.eventId,
      event_type: event.eventType,
      event_data: this.requiresMinimalStripeEvent(event)
        ? this.minimalStripeEventData(event)
        : eventData,
      invoice_id: event.invoiceId,
      processed: false,
      processing_status: 'processing',
    };

    let processingStarted = false;
    let result: WebhookProcessingResult | undefined;
    try {
      if (!existingEvent) {
        if (event.provider === 'stripe' && event.autopayAttemptId &&
            (event.eventType === 'payment_intent.succeeded' || event.eventType === 'payment_intent.payment_failed')) {
          await this.knex.transaction(async (trx) => {
            const db = tenantDb(trx, this.tenantId);
            const attempt = await db.table('invoice_autopay_attempts').where({ attempt_id: event.autopayAttemptId }).first('invoice_id');
            // Serialize new evidence with the invoice-locked absence decision
            // using the stored invoice even when delivery metadata conflicts.
            if (attempt) await db.table('invoices').where({ invoice_id: attempt.invoice_id }).forUpdate().first('invoice_id');
            await db.table<IPaymentWebhookEvent>('payment_webhook_events').insert(eventRecord as any);
          });
        } else {
          await this.tenantTable<IPaymentWebhookEvent>('payment_webhook_events').insert(eventRecord as any);
        }
      } else {
        await this.tenantTable<IPaymentWebhookEvent>('payment_webhook_events')
          .where({ event_id: existingEvent.event_id, processed: false })
          .update({ processing_status: 'processing' });
      }
      processingStarted = true;

      result = expiration
        ? await this.handleCheckoutExpired(event, expiration)
        : await this.handleWebhookEvent(event);

      // A rejected-but-handled event must not be filed as 'completed': the row
      // has to agree with the processed:false answer the route gives Stripe.
      // Left unprocessed (like the throw path) so a retry can reprocess it.
      if (!result.success) {
        // The refund hold was written under the invoice lock. A concurrent
        // settlement may already have consumed it.
        if (result.error === STRIPE_REFUND_RECONCILIATION) return result;
        await this.recordWebhookFailure(event, result.error ?? 'Unknown error', result.retryDelivery);

        logger.error('[PaymentService] Webhook processing rejected', {
          tenantId: this.tenantId,
          eventId: event.eventId,
          eventType: event.eventType,
          error: result.error,
        });

        return result;
      }

      // Update event as processed
      await this.webhookEventRow(event)
        .update({
          processed: true,
          processing_status: 'completed',
          processing_error: null,
          processed_at: this.knex.fn.now(),
          invoice_id: event.invoiceId || result.invoiceId,
        });

      return result;
    } catch (error) {
      const retryDelivery = expiration?.creditProtected || result?.retryDelivery;
      if (!processingStarted && !retryDelivery) throw error;
      const errorMessage = error instanceof Error ? error.message : 'Unknown error';

      logger.error('[PaymentService] Webhook processing failed', {
        tenantId: this.tenantId,
        eventId: event.eventId,
        eventType: event.eventType,
        error: errorMessage,
      });

      await this.recordWebhookFailure(event, errorMessage, retryDelivery);
      return {
        success: false,
        error: errorMessage,
        ...(retryDelivery ? { retryDelivery: true } : {}),
      };
    }
  }

  private async recordWebhookFailure(event: PaymentWebhookEvent, errorMessage: string, retryDelivery?: boolean) {
    try {
      await this.webhookEventRow(event)
        .where({ processed: false })
        .update({
          processing_status: 'failed',
          // A transient replay failure must not release a durable refund hold.
          processing_error: event.eventType === 'charge.refunded'
            ? this.knex.raw('CASE WHEN processing_error = ? THEN processing_error ELSE ? END', [STRIPE_REFUND_RECONCILIATION, errorMessage])
            : errorMessage,
        });
    } catch (error) {
      if (!retryDelivery) throw error;
      logger.error('[PaymentService] Could not record webhook processing failure', {
        tenantId: this.tenantId, eventId: event.eventId, eventType: event.eventType, error,
      });
    }
  }

  /**
   * Handles specific webhook event types.
   */
  /**
   * The identifiers and states that collection recovery reads back from a stored
   * delivery. Stripe can list bank debits as an available method on a card
   * Checkout or PaymentIntent, so those rows are minimized too. No customer,
   * billing or bank details are kept.
   */
  private stripeRecoveryEvidence(event: PaymentWebhookEvent) {
    const object = (event.payload as any)?.data?.object;
    const pick = (source: Record<string, unknown> | null | undefined, keys: string[]) =>
      Object.fromEntries(keys.filter((key) => source?.[key] !== undefined).map((key) => [key, source![key]]));
    if ((event.eventType === 'checkout.session.completed' || event.eventType === 'checkout.session.expired')
        && object?.mode !== 'setup') {
      return { data: { object: {
        ...pick(object, ['id', 'status', 'payment_status', 'amount_total', 'currency']),
        ...(object?.payment_intent !== undefined && { payment_intent: stripeObjectId(object.payment_intent) }),
        metadata: pick(object?.metadata, ['tenant_id', 'invoice_id', 'payment_link_id', 'psa_checkout_reservation']),
      } } };
    }
    if (event.eventType === 'payment_intent.succeeded' || event.eventType === 'payment_intent.payment_failed') {
      return { data: { object: { id: object?.id, metadata: pick(object?.metadata, ['autopay_attempt_id']) } } };
    }
    return {};
  }

  private minimalStripeEventData(event: PaymentWebhookEvent) {
    const object = (event.payload as any)?.data?.object;
    return { id: event.eventId, type: event.eventType, objectId: object?.id,
      paymentIntentId: event.paymentIntentId ?? stripeObjectId(object?.payment_intent),
      setupIntentId: event.setupIntentId, chargeId: stripeObjectId(object?.charge ?? object?.latest_charge),
      ...this.stripeRecoveryEvidence(event),
      // A held refund is replayed from this row, so keep the fields the parser and its lookup read.
      ...(event.eventType === 'charge.refunded' ? { data: { object: {
        id: object?.id, payment_intent: stripeObjectId(object?.payment_intent), amount_refunded: object?.amount_refunded,
        refunded: object?.refunded, currency: object?.currency, metadata: { invoice_id: object?.metadata?.invoice_id },
      } } } : {}) };
  }

  private requiresMinimalStripeEvent(event: PaymentWebhookEvent): boolean {
    const object = (event.payload as any)?.data?.object;
    return !!(event.eventType.startsWith('setup_intent.') || event.eventType.startsWith('mandate.')
      || object?.mode === 'setup' || object?.type === 'us_bank_account'
      || object?.payment_method_types?.includes('us_bank_account') || object?.payment_method_details?.type === 'us_bank_account'
      || event.eventType.startsWith('charge.dispute.'));
  }

  private async handleWebhookEvent(event: PaymentWebhookEvent): Promise<WebhookProcessingResult> {
    if (event.eventType === 'checkout.session.completed' && (event.payload as any)?.data?.object?.mode === 'setup') {
      await (await SavedPaymentMethodService.create(this.tenantId)).completeSetup(event.externalLinkId ?? '');
      return { success: true, paymentRecorded: false };
    }
    const object = (event.payload as any)?.data?.object;
    if (event.setupIntentId && (event.eventType === 'setup_intent.succeeded'
      || (event.eventType.startsWith('setup_intent.') && object?.payment_method_types?.includes('us_bank_account')))) {
      if (object?.metadata?.tenant_id !== this.tenantId) return { success: true, paymentRecorded: false };
      await (await SavedPaymentMethodService.create(this.tenantId)).completeSetup(event.setupIntentId);
      return { success: true, paymentRecorded: false };
    }
    if (event.eventType === 'mandate.updated' && object?.status === 'inactive' && object?.payment_method_details?.type === 'us_bank_account') {
      await (await SavedPaymentMethodService.create(this.tenantId)).invalidateBankMandate(object.id);
      return { success: true, paymentRecorded: false };
    }
    // A card PaymentIntent can advertise ACH in its payment_method_types
    // when Stripe chooses the available methods dynamically. The reservation
    // identifies how Alga actually submitted this particular attempt.
    const achAttempt = event.autopayAttemptId && event.eventType.startsWith('payment_intent.')
      ? await this.tenantTable('invoice_autopay_attempts').where({ attempt_id: event.autopayAttemptId, is_ach: true }).first('attempt_id')
      : null;
    if (achAttempt || (event.eventType === 'charge.failed' && object?.payment_method_details?.type === 'us_bank_account')
      || event.eventType === 'charge.dispute.created' || event.eventType === 'charge.dispute.closed') {
      return (await AutopayService.create(this.tenantId)).handleAchWebhook(event);
    }
    if (event.eventType.startsWith('payment_method.') && event.externalPaymentMethodId) {
      await (await SavedPaymentMethodService.create(this.tenantId)).syncFromProviderEvent(event);
      return { success: true, paymentRecorded: false };
    }
    if (event.autopayAttemptId && (event.eventType === 'payment_intent.succeeded' || event.eventType === 'payment_intent.payment_failed')) {
      const autopay = await AutopayService.create(this.tenantId);
      if (await autopay.reconcileLegacyProviderEvent(event)) return { success: true };
      const result = event.eventType === 'payment_intent.succeeded'
        ? await this.handlePaymentSucceeded(event)
        : await this.handlePaymentFailed(event);
      if (result.success) await autopay.handleProviderEvent(event);
      return result;
    }

    switch (event.eventType) {
      case 'checkout.session.async_payment_failed':
        if (!await this.shouldReconcileCheckout(event.invoiceId, event)) return { success: true, paymentRecorded: false };
        await this.releaseFailedCheckout(event);
        return { success: true, paymentRecorded: false };

      case 'checkout.session.async_payment_succeeded':
        if (!await this.shouldReconcileCheckout(event.invoiceId, event)) return { success: true, paymentRecorded: false };
        return this.handleCheckoutCompleted(event);

      case 'checkout.session.completed':
        return this.handleCheckoutCompleted(event);

      case 'payment_intent.succeeded':
        return this.handlePaymentSucceeded(event);

      case 'payment_intent.payment_failed':
        return this.handlePaymentFailed(event);

      case 'charge.refunded':
        return this.handleChargeRefunded(event);

      default:
        logger.debug('[PaymentService] Unhandled webhook event type', {
          tenantId: this.tenantId,
          eventType: event.eventType,
        });
        return { success: true, paymentRecorded: false };
    }
  }

  private async shouldReconcileCheckout(invoiceId?: string, event?: PaymentWebhookEvent): Promise<boolean> {
    if (await isAlgaPayFlagEnabled({ tenantId: this.tenantId })) return true;
    if (!invoiceId) return false;
    if (await hasPendingDirectCheckout(this.knex, this.tenantId, invoiceId, false) ||
        await hasGuardedActiveDirectCheckout(this.knex, this.tenantId, invoiceId)) return true;

    // Previously issued guarded sessions may carry the claim only on Stripe's side.
    const session = (event?.payload as { data?: { object?: { id?: string; metadata?: Record<string, string> } } })?.data?.object;
    const metadata = session?.metadata;
    const claimId = metadata?.payment_link_id ?? metadata?.psa_checkout_reservation;
    if (!event?.externalLinkId || session?.id !== event.externalLinkId ||
        metadata?.tenant_id !== this.tenantId || metadata.invoice_id !== invoiceId ||
        !claimId || !/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(claimId)) return false;
    return Boolean(await this.tenantTable('invoice_payment_links')
      .where({ invoice_id: invoiceId, provider_type: 'stripe', external_link_id: event.externalLinkId, link_id: claimId })
      .first('link_id'));
  }

  private async handleCheckoutCompleted(event: PaymentWebhookEvent): Promise<WebhookProcessingResult> {
    if (!event.invoiceId) {
      return { success: true, paymentRecorded: false };
    }
    const { externalLinkId } = event;
    const ownership = await this.readCollectionOwner(event.invoiceId);
    const claim = this.checkoutClaimForEvent(event);
    const reserved = claim ? await claim.clone().first('link_id', 'invoice_id', 'metadata') : undefined;
    const protectedCheckout = ownership.initialCreditResolved || ownership.reason === 'credit-held' || Boolean(reserved);
    const holdForSettlement = Boolean(externalLinkId) &&
      (protectedCheckout || await this.shouldReconcileCheckout(event.invoiceId, event));
    if (protectedCheckout && event.status === 'succeeded' && externalLinkId && event.paymentIntentId) {
      // Associate a lost creation response with this exact signed session.
      // The confirmed row holds collection until its payment reaches the ledger.
      if (claim && reserved && (!reserved.metadata?.payment_intent || reserved.metadata.payment_intent === event.paymentIntentId)) {
        await this.guardCheckoutCreation(claim, reserved, externalLinkId, event.paymentIntentId, { settled: true }).update({
          external_link_id: externalLinkId,
          status: 'completed',
          completed_at: this.knex.fn.now(),
          metadata: { expire_state: 'confirmed', payment_intent: event.paymentIntentId },
        });
      }
      const link = await this.tenantTable<IInvoicePaymentLink>('invoice_payment_links')
        .where({ invoice_id: event.invoiceId, provider_type: 'stripe', external_link_id: externalLinkId }).first();
      if (link) await this.finalizeCompleted(link, event.paymentIntentId, true);
    }
    // An unsettled (async) Checkout keeps its exact session held.
    if (externalLinkId && holdForSettlement &&
        (event.status === 'pending' || (event.status === 'succeeded' && !protectedCheckout))) {
      await this.holdCheckoutForSettlement(event.invoiceId, externalLinkId, event.paymentIntentId);
    }
    if (event.status !== 'succeeded') return { success: true, paymentRecorded: false };

    // Record the payment
    const result = await this.recordPaymentFromWebhook(event);

    // A protected session was already confirmed above, under its receipt guard.
    if (protectedCheckout) return result;
    if (holdForSettlement && externalLinkId) {
      if (result.success && event.paymentIntentId &&
          await this.findRecordedPayment(event.invoiceId, event.paymentIntentId, 'stripe')) {
        await this.finalizeSettledCheckout(event.invoiceId, externalLinkId, event.paymentIntentId);
      }
    } else {
      await this.updatePaymentLinkStatus(event.invoiceId, 'completed');
    }

    return result;
  }

  /**
   * Handles payment_intent.succeeded event.
   */
  private async handlePaymentSucceeded(event: PaymentWebhookEvent): Promise<WebhookProcessingResult> {
    if (!event.invoiceId) {
      logger.warn('[PaymentService] Payment succeeded without invoice_id', {
        tenantId: this.tenantId,
        eventId: event.eventId,
        paymentIntentId: event.paymentIntentId,
      });
      return { success: true, paymentRecorded: false };
    }

    // Duplicate settlements (the sibling checkout.session.completed) are caught
    // by recordPaymentFromWebhook's shared idempotency guard.
    const result = await this.recordPaymentFromWebhook(event);
    if (result.success && event.paymentIntentId && !event.autopayAttemptId &&
        await this.findRecordedPayment(event.invoiceId, event.paymentIntentId, 'stripe')) {
      const held = await this.tenantTable<IInvoicePaymentLink>('invoice_payment_links')
        .where({ invoice_id: event.invoiceId, provider_type: 'stripe', status: 'expire_pending' })
        .whereRaw("metadata->>'payment_intent' = ?", [event.paymentIntentId]);
      for (const link of held) {
        await this.finalizeSettledCheckout(link.invoice_id, link.external_link_id, event.paymentIntentId);
      }
    }
    return result;
  }

  /**
   * Returns the payment already landed for this invoice under the given
   * PaymentIntent reference, if any.
   *
   * Stripe emits payment_intent.succeeded and checkout.session.completed for the
   * same settlement (~0.7s apart), so whichever arrives second must recognise the
   * first's work instead of treating the now-`paid` invoice as unpayable.
   * Negative rows (refund/reversal entries written under the same reference) are
   * excluded so a refunded intent is not mistaken for a recorded payment.
   */
  private async findRecordedPayment(
    invoiceId: string,
    paymentIntentId: string | undefined,
    provider?: string,
  ): Promise<{ payment_id: string } | undefined> {
    if (!paymentIntentId) return undefined;
    return tenantDb(this.knex, this.tenantId).table('invoice_payments')
      .where({
        invoice_id: invoiceId,
        reference_number: paymentIntentId,
        ...(provider ? { payment_method: provider, status: 'completed' } : {}),
      })
      .where('amount', '>', 0)
      .first<{ payment_id: string } | undefined>();
  }

  async recordAutoPaySuccess(input: { invoiceId: string; amount: number; currency: string; paymentIntentId: string; attemptId: string; restoreExcessCredit?: boolean }): Promise<WebhookProcessingResult> {
    return this.recordPaymentFromWebhook({
      eventId: `autopay:${input.attemptId}`,
      eventType: 'payment_intent.succeeded',
      provider: 'stripe',
      payload: { autoPay: true, attemptId: input.attemptId },
      invoiceId: input.invoiceId,
      amount: input.amount,
      currency: input.currency,
      status: 'succeeded',
      paymentIntentId: input.paymentIntentId,
    }, input.restoreExcessCredit);
  }

  /**
   * Handles payment_intent.payment_failed event.
   */
  private async handlePaymentFailed(event: PaymentWebhookEvent): Promise<WebhookProcessingResult> {
    logger.warn('[PaymentService] Payment failed', {
      tenantId: this.tenantId,
      invoiceId: event.invoiceId,
      paymentIntentId: event.paymentIntentId,
    });

    if (!event.autopayAttemptId && event.eventType === 'payment_intent.payment_failed' &&
        await this.shouldReconcileCheckout(event.invoiceId, event)) {
      await this.releaseFailedCheckout(event);
    }

    const occurredAt = new Date().toISOString();
    if (typeof event.amount === 'number') {
      const invoice = event.invoiceId ? await this.getInvoice(event.invoiceId) : null;
      const currency = (event.currency || invoice?.currency_code || 'USD').toUpperCase();

      await publishWorkflowEvent({
        eventType: 'PAYMENT_FAILED',
        payload: buildPaymentFailedPayload({
          invoiceId: event.invoiceId,
          clientId: invoice?.client_id,
          failedAt: occurredAt,
          amount: event.amount,
          currency,
          method: event.provider,
        }),
        ctx: {
          tenantId: this.tenantId,
          occurredAt,
          actor: { actorType: 'SYSTEM' },
        },
        idempotencyKey: `payment_failed:${event.provider}:${event.eventId}`,
      });
    }

    return { success: true, paymentRecorded: false };
  }

  private checkoutClaimForEvent(event: PaymentWebhookEvent) {
    const session = (event.payload as Stripe.Event | undefined)?.data?.object as Stripe.Checkout.Session | undefined;
    const metadata = session?.metadata;
    const claimId = metadata?.payment_link_id ?? metadata?.psa_checkout_reservation;
    if (!event.invoiceId || !event.externalLinkId || session?.id !== event.externalLinkId
        || metadata?.tenant_id !== this.tenantId || metadata.invoice_id !== event.invoiceId
        || !claimId || !/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(claimId)
        || (metadata.payment_link_id !== undefined && metadata.payment_link_id !== claimId)
        || (metadata.psa_checkout_reservation !== undefined && metadata.psa_checkout_reservation !== claimId)
        || !session.currency || session.amount_total == null) return undefined;

    return this.tenantTable<CreditRecoveryLink>('invoice_payment_links')
      .where({
        invoice_id: event.invoiceId, provider_type: 'stripe', link_id: claimId,
        amount: session.amount_total, currency: session.currency.toUpperCase(),
      })
      .whereIn('status', STRIPE_CHECKOUT_CREATION_STATES)
      .whereIn('external_link_id', [claimId, `creating:${claimId}`]);
  }

  private async hasProtectedCheckoutOwner(invoiceId: string): Promise<boolean> {
    const ownership = await this.readCollectionOwner(invoiceId);
    return Boolean(ownership.initialCreditResolved || ownership.reason === 'credit-held');
  }

  private async isProtectedCheckoutCreation(claim: CheckoutReceiptOwner): Promise<boolean> {
    if (await this.hasProtectedCheckoutOwner(claim.invoice_id)) return true;
    return Boolean(await this.checkoutReceiptRows(claim)
      .where({ event_type: SCHEDULED_CHECKOUT_READ })
      .whereRaw("event_data #>> '{data,object,metadata,payment_link_id}' = ?", [claim.link_id])
      .first('event_id'));
  }

  private async isProtectedStripeCheckout(link: CreditRecoveryLink): Promise<boolean> {
    if (link.provider_type !== 'stripe') return false;
    if (link.credit_recovery_checkout?.session_id === link.external_link_id ||
        await this.hasProtectedCheckoutOwner(link.invoice_id)) return true;

    // A full posting can cancel held publication before terminal cleanup
    // runs. A committed or unfinished observation still protects its session.
    return Boolean(await this.checkoutReceiptRows(link, link.external_link_id)
      .where({ event_type: SCHEDULED_CHECKOUT_READ }).first('event_id'));
  }

  private async protectCheckoutExpiration(event: PaymentWebhookEvent, protection: CheckoutExpirationProtection) {
    if (protection.creditProtected) return;
    protection.creditProtected = true;
    if (event.provider !== 'stripe' || !event.externalLinkId) return;

    // A replay may find the session closed or its recovery obligation cleared.
    // Keep the decision with this event before changing either piece of evidence.
    await this.webhookEventRow(event)
      .where({ processed: false })
      .update({
        event_data: this.knex.raw('event_data || ?::jsonb', [
          JSON.stringify({ [PROTECTED_EXPIRATION_SESSION]: event.externalLinkId }),
        ]),
      });
  }

  /**
   * Handles checkout.session.expired event.
   *
   * Lifecycle updates target the exact external session that produced the
   * webhook, never the whole invoice: a delayed old-session webhook must not
   * expire a newer replacement row while its provider session is still open.
   */
  private async handleCheckoutExpired(
    event: PaymentWebhookEvent,
    protection: CheckoutExpirationProtection,
  ): Promise<WebhookProcessingResult> {
    const session = (event.payload as Stripe.Event | undefined)?.data?.object as Stripe.Checkout.Session | undefined;
    const intent = (typeof session?.payment_intent === 'string' ? session.payment_intent : session?.payment_intent?.id)
      ?? event.paymentIntentId;
    const noPayment = session?.status === 'expired' && session.id === event.externalLinkId
      && session.payment_status === 'unpaid' && !intent;
    try {
      let link: CreditRecoveryLink | undefined;
      if (event.externalLinkId && event.provider === 'stripe') {
        const sessionId = event.externalLinkId;
        const claim = this.checkoutClaimForEvent(event);
        const reserved = claim && session?.status === 'expired' && event.invoiceId
          ? await claim.clone().first('link_id', 'invoice_id', 'metadata') : undefined;
        if (claim && reserved && event.invoiceId) {
          // Only claims under credit recovery settle from the signed event and
          // its receipts. Other claims close below, against the provider's view.
          if (protection.creditProtected ?? await this.isProtectedCheckoutCreation(reserved)) {
            await this.protectCheckoutExpiration(event, protection);
            const claimIntent = await this.readCheckoutCreationIntent(reserved, sessionId, intent);
            const write = claim.clone();
            this.guardCheckoutCreation(write, reserved, sessionId, claimIntent);
            const updated = await write.update({
              external_link_id: sessionId,
              status: noPayment && !claimIntent ? 'expired' : 'expire_pending',
              metadata: { payment_intent: claimIntent ?? null, expire_state: 'awaiting_checkout_outcome' },
            });
            if (!updated && await claim.clone().first('link_id')) {
              return { success: false, error: 'Checkout creation outcome is still uncertain', retryDelivery: true };
            }
          } else {
            protection.creditProtected = false;
          }
        }

        link = await this.tenantTable<CreditRecoveryLink>('invoice_payment_links')
          .where({ provider_type: event.provider })
          .modify((query) => { if (event.invoiceId) query.where({ invoice_id: event.invoiceId }); })
          .where((query) => query
            .whereRaw("credit_recovery_checkout->>'session_id' = ?", [sessionId])
            .orWhere((current) => current.where({ external_link_id: sessionId })
              .whereIn('status', ['active', 'expire_pending'])))
          .orderByRaw("(credit_recovery_checkout->>'session_id' = ?) DESC NULLS LAST", [sessionId])
          .first();
        if (!link) {
          // A concurrent delivery can record protection and close the session
          // after this invocation reads the event but before it finds the link.
          if (protection.creditProtected === undefined) {
            const receipt = await this.webhookEventRow(event).first('event_data');
            protection.creditProtected = receipt?.event_data?.[PROTECTED_EXPIRATION_SESSION] === sessionId;
          }
          // A guarded reservation may still be waiting for this signed expiry.
          if (!protection.creditProtected && event.invoiceId && await this.shouldReconcileCheckout(event.invoiceId, event)) {
            return await this.handleGuardedCheckoutExpired(event, event.invoiceId, sessionId);
          }
          return { success: true, paymentRecorded: false };
        }
        if (link.credit_recovery_checkout?.session_id === sessionId) {
          return await this.handleLegacyCheckoutExpiration(event, protection, link, link.credit_recovery_checkout, session, intent);
        }
      } else if (!event.invoiceId || event.externalLinkId) {
        return { success: true, paymentRecorded: false };
      }

      const invoiceId = link?.invoice_id ?? event.invoiceId;
      if (!invoiceId) return { success: true, paymentRecorded: false };
      const creditProtected = protection.creditProtected ?? (link?.provider_type === 'stripe'
        ? await this.isProtectedStripeCheckout(link) : await this.hasProtectedCheckoutOwner(invoiceId));
      const awaitingOutcome = link?.metadata?.expire_state === 'awaiting_checkout_outcome';
      const storedIntent = link?.metadata?.payment_intent;
      if ((creditProtected || awaitingOutcome) && intent && storedIntent && intent !== storedIntent) {
        return { success: false, error: 'Checkout expiration refers to a different payment intent' };
      }
      if (creditProtected) {
        await this.protectCheckoutExpiration(event, protection);
        if (link?.provider_type === 'stripe' && session &&
            (session.status !== 'expired' || session.id !== link.external_link_id ||
             !this.matchesCheckoutMetadata(link, session.metadata))) {
          return { success: true, paymentRecorded: false };
        }
      } else {
        protection.creditProtected = false;
      }

      if (!link) {
        // A guarded session needs its exact identity; an invoice-wide update cannot prove closure.
        if (!creditProtected && event.invoiceId && !await this.shouldReconcileCheckout(event.invoiceId, event)) {
          await this.updatePaymentLinkStatus(event.invoiceId, 'expired');
        }
        return { success: true, paymentRecorded: false };
      }

      if (!creditProtected && !awaitingOutcome) {
        if (await this.shouldReconcileCheckout(invoiceId, event)) {
          return await this.handleGuardedCheckoutExpired(event, invoiceId, link.external_link_id);
        }
        await this.checkoutLinkRow(link).whereIn('status', ['active', 'expire_pending'])
          .whereRaw("metadata->>'expire_state' IS DISTINCT FROM 'awaiting_checkout_outcome'")
          .update({ status: 'expired' });
      } else {
        if (noPayment && !storedIntent && !awaitingOutcome) {
          const row = this.checkoutLinkSnapshot(link);
          if (creditProtected && link.provider_type === 'stripe') {
            this.guardCheckoutReceiptIntent(row, link, link.external_link_id);
          }
          if (await row.update({ status: 'expired' })) return { success: true, paymentRecorded: false };
        }
        if (!await this.holdAndReconcileCheckoutExpiration(link, intent, creditProtected)) {
          // A worker or settlement webhook may have resolved this session
          // while reconciliation was checking the provider.
          const unresolved = await this.checkoutLinkRow(link)
            .whereIn('status', ['active', 'expire_pending']).first('link_id');
          if (unresolved) {
            return {
              success: false,
              error: 'Checkout payment outcome is still uncertain',
              // Ordinary Stripe cleanup can also set awaiting_checkout_outcome.
              retryDelivery: creditProtected || undefined,
            };
          }
        }
      }
      return { success: true, paymentRecorded: false };
    } catch (error) {
      if (protection.creditProtected === false) throw error;
      // Both known protection and a failed protection lookup require redelivery.
      return { success: false, error: error instanceof Error ? error.message : String(error), retryDelivery: true };
    }
  }

  private async handleLegacyCheckoutExpiration(
    event: PaymentWebhookEvent,
    protection: CheckoutExpirationProtection,
    link: CreditRecoveryLink,
    obligation: CreditRecoveryCheckout,
    session?: Stripe.Checkout.Session,
    intent?: string,
  ): Promise<WebhookProcessingResult> {
    const storedIntent = link.external_link_id === obligation.session_id ? link.metadata?.payment_intent : undefined;
    const expectedIntent = obligation.payment_intent ?? storedIntent ?? intent;
    if ([storedIntent, intent].some((candidate) => candidate && candidate !== expectedIntent)) {
      return { success: true, paymentRecorded: false };
    }

    await this.protectCheckoutExpiration(event, protection);
    const recoveryRow = this.tenantTable<CreditRecoveryLink>('invoice_payment_links')
      .where({ invoice_id: link.invoice_id, link_id: link.link_id, provider_type: link.provider_type })
      .whereRaw("credit_recovery_checkout->>'session_id' = ?", [obligation.session_id]);
    if (intent && !obligation.payment_intent) {
      if (session?.status !== 'expired' || session.id !== obligation.session_id ||
          !this.matchesCheckoutMetadata(link, session.metadata)) {
        return { success: true, paymentRecorded: false };
      }
      const [updated] = await this.observeLegacyCheckoutIntent(link, obligation, intent).returning<CreditRecoveryLink[]>('*');
      const current = updated ?? await recoveryRow.clone().first();
      if (current?.credit_recovery_checkout?.payment_intent === intent) {
        await this.reconcileLegacyCheckoutForCredit(current, current.credit_recovery_checkout);
      }
    } else {
      await this.reconcileLegacyCheckoutForCredit(link, obligation);
    }
    if (await recoveryRow.first('link_id')) {
      return { success: false, error: 'Checkout payment outcome is still uncertain', retryDelivery: true };
    }
    return { success: true, paymentRecorded: false };
  }

  /** Guarded sessions close only against the provider's view and, when paid, the ledger. */
  private async handleGuardedCheckoutExpired(
    event: PaymentWebhookEvent,
    invoiceId: string,
    externalLinkId: string,
  ): Promise<WebhookProcessingResult> {
    const links = this.tenantTable<IInvoicePaymentLink>('invoice_payment_links')
      .where({ invoice_id: invoiceId, provider_type: 'stripe' });
    const link = await links.clone().where({ external_link_id: externalLinkId })
      .whereIn('status', ['active', 'expire_pending']).first();
    if (link) {
      if (link.status === 'active' && !event.paymentIntentId) {
        // The signed event confirms this exact session expired without an intent.
        await this.holdCheckoutForSettlement(invoiceId, externalLinkId);
        await this.finalizeExpired(link);
      } else {
        await this.holdCheckoutForSettlement(invoiceId, externalLinkId);
        const payment = await this.providerSessionStatus(externalLinkId);
        if (payment?.status === 'succeeded' && this.matchesCheckoutIntent(link, payment) &&
            await this.findRecordedPayment(invoiceId, payment.paymentId, 'stripe')) {
          await this.finalizeSettledCheckout(invoiceId, externalLinkId, payment.paymentId);
        } else if (payment && this.isProviderCheckoutClosed(link, payment)) {
          await this.finalizeExpired(link);
        } else {
          return { success: false, retryable: true, error: 'Unable to verify Stripe Checkout closure' };
        }
      }
    } else {
      // If the create response was lost, the signed expiry identifies the
      // original reservation through the metadata sent with that request.
      const payload = event.payload as { data?: { object?: { metadata?: Record<string, string> } } };
      const metadata = payload.data?.object?.metadata;
      const reservationId = metadata?.payment_link_id ?? metadata?.psa_checkout_reservation;
      if (metadata?.tenant_id === this.tenantId && reservationId &&
          /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(reservationId)) {
        const reservation = await links.clone().where({ link_id: reservationId })
          .whereIn('status', DIRECT_CHECKOUT_CREATING_STATUSES).first();
        if (reservation) {
          // A signed event naming another amount or currency is not evidence
          // about this reservation; leave it held.
          const signed = (event.payload as { data?: { object?: { amount_total?: number | null; currency?: string | null } } })?.data?.object;
          if ((signed?.amount_total != null && signed.amount_total !== Number(reservation.amount)) ||
              (signed?.currency && signed.currency.toUpperCase() !== String(reservation.currency).toUpperCase())) {
            return { success: true, paymentRecorded: false };
          }
          const payment = await this.providerSessionStatus(externalLinkId);
          const providerMetadata = payment?.checkout?.metadata;
          if (!payment || (providerMetadata?.payment_link_id ?? providerMetadata?.psa_checkout_reservation) !== reservationId ||
              !this.isProviderCheckoutClosed({ ...reservation, external_link_id: externalLinkId }, payment)) {
            return { success: false, retryable: true, error: 'Unable to verify the reserved Stripe Checkout closed' };
          }
          await links.where({ link_id: reservationId, external_link_id: reservation.external_link_id })
            .whereIn('status', DIRECT_CHECKOUT_CREATING_STATUSES)
            .update({ external_link_id: externalLinkId, status: 'expired' });
        }
      }
    }
    return { success: true, paymentRecorded: false };
  }

  private async holdCheckoutForSettlement(invoiceId: string, externalLinkId: string, paymentIntentId?: string): Promise<void> {
    await this.tenantTable<IInvoicePaymentLink>('invoice_payment_links')
      .where({ invoice_id: invoiceId, external_link_id: externalLinkId, provider_type: 'stripe' })
      .whereIn('status', ['active', 'expire_pending'])
      .update({
        status: 'expire_pending',
        ...(paymentIntentId ? { metadata: this.knex.raw(
          "CASE WHEN metadata->>'payment_intent' IS NULL THEN COALESCE(metadata, '{}'::jsonb) || ?::jsonb ELSE metadata END",
          [JSON.stringify({ payment_intent: paymentIntentId })],
        ) } : {}),
      });
  }

  private async releaseFailedCheckout(event: PaymentWebhookEvent): Promise<void> {
    if (!event.invoiceId || !event.paymentIntentId) return;
    const asyncFailure = event.eventType === 'checkout.session.async_payment_failed';
    const payload = event.payload as { data?: { object?: {
      status?: string; payment_status?: string; metadata?: Record<string, string>;
    } } };
    const eventSession = payload.data?.object;
    if (asyncFailure && (
      !event.externalLinkId || eventSession?.status !== 'complete' || eventSession.payment_status !== 'unpaid' ||
      eventSession.metadata?.tenant_id !== this.tenantId || eventSession.metadata.invoice_id !== event.invoiceId
    )) return;
    const query = this.tenantTable<IInvoicePaymentLink>('invoice_payment_links')
      .where({ invoice_id: event.invoiceId, provider_type: 'stripe' })
      .whereIn('status', ['active', 'expire_pending']);
    if (event.externalLinkId) query.where({ external_link_id: event.externalLinkId });

    for (const link of await query) {
      if (asyncFailure) {
        if (link.metadata?.payment_intent && link.metadata.payment_intent !== event.paymentIntentId) continue;
        // Failure can arrive before completion. Hold the exact session and
        // keep this delivery retryable if Stripe's current view is unavailable.
        await this.holdCheckoutForSettlement(link.invoice_id, link.external_link_id);
      }
      const payment = await this.providerSessionStatus(link.external_link_id);
      if (payment?.paymentId !== event.paymentIntentId || !this.matchesCheckoutIntent(link, payment) ||
          payment.checkout?.status === 'open') {
        if (asyncFailure) throw new Error('Unable to verify Stripe Checkout after asynchronous failure');
        continue;
      }
      await this.holdCheckoutForSettlement(link.invoice_id, link.external_link_id, payment.paymentId);
      if (payment.status === 'succeeded' && await this.findRecordedPayment(link.invoice_id, payment.paymentId, 'stripe')) {
        await this.finalizeSettledCheckout(link.invoice_id, link.external_link_id, payment.paymentId);
        continue;
      }
      if (this.isClosedFailedCheckout(link, payment, asyncFailure)) {
        await this.finalizeExpired(link, payment.paymentId);
      } else if (asyncFailure) {
        throw new Error('Stripe Checkout is awaiting a definitive settlement outcome');
      }
    }
  }

  private isProviderCheckoutClosed(link: IInvoicePaymentLink, payment: PaymentDetails): boolean {
    const { checkout } = payment;
    return this.isClosedFailedCheckout(link, payment) ||
      (checkout?.sessionId === link.external_link_id && checkout.status === 'expired' &&
       checkout.paymentStatus === 'unpaid' &&
       checkout.metadata?.tenant_id === this.tenantId && checkout.metadata?.invoice_id === link.invoice_id &&
       payment.paymentId === link.external_link_id && payment.status === 'cancelled' &&
       payment.amount === Number(link.amount) && payment.currency === link.currency);
  }

  private matchesCheckoutIntent(link: IInvoicePaymentLink, payment: PaymentDetails): boolean {
    const { checkout } = payment;
    return checkout?.sessionId === link.external_link_id &&
      checkout.metadata?.tenant_id === this.tenantId && checkout.metadata?.invoice_id === link.invoice_id &&
      payment.metadata?.tenant_id === this.tenantId && payment.metadata?.invoice_id === link.invoice_id &&
      payment.amount === Number(link.amount) && payment.currency === link.currency &&
      (!link.metadata?.payment_intent || link.metadata.payment_intent === payment.paymentId);
  }

  private isClosedFailedCheckout(link: IInvoicePaymentLink, payment: PaymentDetails, asyncFailure = false): boolean {
    const { checkout } = payment;
    return this.matchesCheckoutIntent(link, payment) &&
      (checkout?.status === 'complete' || checkout?.status === 'expired') &&
      checkout.paymentStatus === 'unpaid' &&
      (checkout.intentStatus === 'canceled' ||
        (checkout.intentStatus === 'requires_payment_method' && (asyncFailure || checkout.intentHasFailure === true)));
  }

  /**
   * Handles charge.refunded event - records refunds and updates invoice status.
   */
  private async handleChargeRefunded(event: PaymentWebhookEvent): Promise<WebhookProcessingResult> {
    if (!event.invoiceId) {
      return { success: true, paymentRecorded: false };
    }

    const invoiceId = event.invoiceId;
    let enforceCollection = await isAlgaPayFlagEnabled({ tenantId: this.tenantId });
    try {
      enforceCollection = await this.admitStripeRefund(event, invoiceId, enforceCollection);
      if (!enforceCollection && !event.amount) return { success: true, paymentRecorded: false };
      return await this.processStripeRefund(event, invoiceId, enforceCollection);
    } catch (error) {
      if (!enforceCollection) throw error;
      return {
        success: false,
        retryable: true,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }

  private async admitStripeRefund(event: PaymentWebhookEvent, invoiceId: string, flagEnabled: boolean): Promise<boolean> {
    return this.knex.transaction(async (trx) => {
      const db = tenantDb(trx, this.tenantId);
      const invoice = await db.table('invoices').where({ invoice_id: invoiceId }).forUpdate().first('invoice_id');
      if (!invoice) return flagEnabled;

      // Stripe reports a cumulative total for this payment even after rollback.
      // A guarded posting (including a recovered early refund) pins that
      // payment's subsequent snapshots to the same ledger policy. Unguarded
      // rows also carry an event ID but are marked collection_guarded: false.
      const enforceCollection = flagEnabled ||
        Boolean(await this.pendingStripeRefunds(trx, invoiceId).where(function () {
          this.where({ external_event_id: event.eventId });
          if (event.paymentIntentId) {
            this.orWhereRaw(
              "COALESCE(event_data #>> '{data,object,payment_intent,id}', event_data #>> '{data,object,payment_intent}') = ?",
              [event.paymentIntentId],
            );
          }
        }).first('event_id')) ||
        Boolean(event.paymentIntentId && await db.table('invoice_payments').where({
          invoice_id: invoiceId, reference_number: event.paymentIntentId, payment_method: 'stripe_refund',
        }).whereRaw("metadata->>'stripe_event_id' IS NOT NULL")
          .whereRaw("metadata->>'collection_guarded' IS DISTINCT FROM 'false'")
          .first('payment_id'));
      // Commit ownership before provider recovery or posting can fail. A
      // settlement taking the invoice lock next must see and apply this offset.
      if (enforceCollection) {
        await db.table('payment_webhook_events').where({
          provider_type: 'stripe', external_event_id: event.eventId, processed: false,
        }).update({ processing_error: STRIPE_REFUND_RECONCILIATION });
      }
      return enforceCollection;
    });
  }

  private async processStripeRefund(
    event: PaymentWebhookEvent,
    invoiceId: string,
    enforceCollection: boolean,
  ): Promise<WebhookProcessingResult> {
    await this.recoverCompletedCheckoutIntents(invoiceId);
    const refund = await this.knex.transaction(async (trx) => {
      const db = tenantDb(trx, this.tenantId);
      const invoice = await db.table<InvoiceData>('invoices').where({ invoice_id: invoiceId }).forUpdate().first();
      if (!invoice) throw new Error(`Invoice not found: ${invoiceId}`);

      const posted = await this.postStripeRefund(trx, invoice, event, enforceCollection);
      if (!posted || posted === 'held' || posted.alreadyRecorded) return posted;

      const totalPayments = await db.table('invoice_payments').where({ invoice_id: invoiceId })
        .sum('amount as total').first();
      const netPaid = Number(totalPayments?.total ?? 0);
      const totalAmount = Number(invoice.total_amount);
      const creditApplied = Number(invoice.credit_applied ?? 0);

      let newStatus = invoice.status;
      if (enforceCollection) {
        await guardAlgaPayDelegatedInvoiceMutationInTx({
          trx, tenant: this.tenantId, invoiceId, mutationKind: 'refund', providerConfirmedRefund: true,
          totalAmount, creditApplied, totalPaid: netPaid,
        });
        newStatus = deriveInvoiceStatus({
          totalAmount, creditApplied, totalPaid: netPaid, currentStatus: invoice.status,
          settleFullyCredited: isAlgaPaySettlementEligibleInvoice(invoice),
        });
      } else if (netPaid <= 0) {
        newStatus = 'sent';
      } else if (netPaid < totalAmount - creditApplied) {
        newStatus = 'partially_applied';
      }

      if (newStatus !== invoice.status) {
        await db.table('invoices').where({ invoice_id: invoiceId })
          .update({ status: newStatus, updated_at: trx.fn.now() });
      }
      return posted;
    });

    if (enforceCollection && refund) await this.retryPendingExpirations(invoiceId);
    if (refund === 'held') return { success: false, paymentRecorded: false, error: STRIPE_REFUND_RECONCILIATION };
    if (!refund) return { success: true, paymentRecorded: false };
    const { paymentId: refundId, invoice } = refund;
    const occurredAt = new Date().toISOString();
    await publishWorkflowEvent({
      eventType: 'PAYMENT_REFUNDED',
      payload: buildPaymentRefundedPayload({
        paymentId: refundId,
        refundedAt: occurredAt,
        amount: Math.abs(refund.amount),
        currency: String(event.currency || invoice.currency_code || 'USD'),
        reason: `Stripe refund via ${event.eventType}`,
      }),
      ctx: {
        tenantId: this.tenantId,
        occurredAt,
        actor: { actorType: 'SYSTEM' },
      },
      idempotencyKey: `payment_refunded:${refundId}`,
    });

    return {
      success: true,
      paymentRecorded: true,
      paymentId: refundId,
      invoiceId: event.invoiceId,
    };
  }

  /** Runs under the invoice lock. */
  private async postStripeRefund(
    trx: Knex.Transaction,
    invoice: InvoiceData,
    event: PaymentWebhookEvent,
    enforceCollection: boolean,
  ) {
    const db = tenantDb(trx, this.tenantId);
    const invoiceId = invoice.invoice_id;
    const reference = event.paymentIntentId || event.eventId;
    let amount = event.amount ?? 0;
    const webhook = () => db.table('payment_webhook_events')
      .where({ provider_type: 'stripe', external_event_id: event.eventId });
    const invalidateCheckout = () => db.table('invoice_payment_links')
      .where({ invoice_id: invoiceId, status: 'active' }).update({ status: 'expire_pending' });

    const recorded = db.table('invoice_payments').where({
      invoice_id: invoiceId, reference_number: reference, payment_method: 'stripe_refund',
    });
    const existing = await recorded.clone().whereRaw("metadata->>'stripe_event_id' = ?", [event.eventId])
      .first('payment_id', 'amount');
    if (existing) return { paymentId: existing.payment_id, amount: -Number(existing.amount), invoice, alreadyRecorded: true };

    const original = event.paymentIntentId ? await db.table('invoice_payments')
      .where({ invoice_id: invoiceId, reference_number: reference, payment_method: 'stripe', status: 'completed' })
      .where('amount', '>', 0).limit(2) : [];
    // Stripe reports a cumulative total, so only the part not yet in the ledger is new.
    const refunded = await recorded.sum('amount as total').first();
    const priorRefunds = -Number(refunded?.total ?? 0);
    const delta = amount - priorRefunds;
    // Other negative rows against the payment, such as an ACH return reversal.
    const otherOffsets = original.length ? await db.table('invoice_payments')
      .where({ invoice_id: invoiceId }).where('amount', '<', 0)
      .whereRaw('(payment_method, reference_number) IS DISTINCT FROM (?, ?)', ['stripe_refund', reference])
      .where(function () {
        this.where({ reference_number: reference });
        for (const row of original) this.orWhereRaw("metadata->>'reversed_payment_id' = ?", [row.payment_id]);
      }).sum('amount as total').first() : undefined;

    if (enforceCollection) {
      const captured = Number(original[0]?.amount);
      // Older payment rows carry currency in the matching transaction.
      const originalTransaction = original.length === 1 && !original[0].metadata?.currency
        ? await db.table('transactions').where({ invoice_id: invoiceId, type: 'payment', status: 'completed' })
          .whereRaw("metadata->>'payment_provider' = 'stripe'")
          .whereRaw("(metadata->>'stripe_payment_intent_id' = ? OR metadata->>'reference_number' = ?)", [reference, reference])
          .first('metadata')
        : undefined;
      const invoiceCurrency = (invoice.currency_code || 'USD').toUpperCase();
      const currency = event.currency?.toUpperCase();
      const originalCurrency = String(original[0]?.metadata?.currency ?? originalTransaction?.metadata?.currency ?? '').toUpperCase();
      const totalPayments = await db.table('invoice_payments').where({ invoice_id: invoiceId })
        .sum('amount as total').first();

      if (original.length !== 1 || currency !== invoiceCurrency || currency !== originalCurrency ||
          !Number.isSafeInteger(amount) || amount <= 0 ||
          !Number.isSafeInteger(captured) || amount > captured + Number(otherOffsets?.total ?? 0) ||
          delta > Number(totalPayments?.total ?? 0)) {
        await webhook().update({ processing_status: 'failed', processing_error: STRIPE_REFUND_RECONCILIATION });
        await invalidateCheckout();
        return 'held' as const;
      }
      amount = delta;
    } else {
      // Never refund more than is left of the payment. Without a payment row
      // (the refund arrived first) there is nothing to measure against.
      const captured = original.reduce((total, row) => total + Number(row.amount), 0);
      const refundable = original.length ? captured + Number(otherOffsets?.total ?? 0) - priorRefunds : delta;
      amount = Math.min(delta, refundable);
      if (delta > 0 && delta > refundable) {
        logger.warn('[PaymentService] Stripe refund exceeds what is left of the payment', {
          tenantId: this.tenantId,
          invoiceId,
          paymentIntentId: event.paymentIntentId,
          eventId: event.eventId,
          unrecordedRefund: delta,
          recordedRefund: Math.max(0, amount),
        });
      }
    }

    // An older or repeated snapshot has no new effect.
    if (amount <= 0) return null;

    const [payment] = await db.table('invoice_payments').insert({
      tenant: this.tenantId,
      invoice_id: invoiceId,
      amount: -amount,
      payment_method: 'stripe_refund',
      payment_date: new Date(),
      reference_number: reference,
      notes: `Stripe refund via ${event.eventType}`,
      status: 'refunded',
      metadata: { stripe_event_id: event.eventId, ...(enforceCollection ? {} : { collection_guarded: false }) },
    }).returning('payment_id');

    await recordTransaction(trx, {
      clientId: invoice.client_id,
      invoiceId,
      amount: -amount,
      type: Math.abs(amount) >= Number(invoice.total_amount) - Number(invoice.credit_applied ?? 0) ? 'refund_full' : 'refund_partial',
      description: `Refund issued via Stripe - ${reference}`,
      metadata: { payment_provider: 'stripe', stripe_event_id: event.eventId, currency: event.currency },
    }, this.tenantId);
    if (enforceCollection) await invalidateCheckout();

    return { paymentId: payment.payment_id, amount, invoice, alreadyRecorded: false };
  }

  private pendingStripeRefunds(trx: Knex.Transaction, invoiceId: string) {
    return tenantDb(trx, this.tenantId).table('payment_webhook_events').where({
      invoice_id: invoiceId,
      provider_type: 'stripe',
      event_type: 'charge.refunded',
      processed: false,
      processing_error: STRIPE_REFUND_RECONCILIATION,
    });
  }

  /** Shared with ACH settlement, which lands the payment outside the webhook recording path. */
  async applyPendingStripeRefunds(trx: Knex.Transaction, invoiceId: string, paymentIntentId: string) {
    const pending = await this.pendingStripeRefunds(trx, invoiceId)
      .orderBy('created_at', 'asc').select('event_data');
    if (!pending.length || !this.provider) return [];
    const invoice = await tenantDb(trx, this.tenantId).table<InvoiceData>('invoices').where({ invoice_id: invoiceId }).first();
    if (!invoice) return [];
    const applied: PaymentWebhookEvent[] = [];
    for (const row of pending) {
      const refund = this.provider.parseWebhookEvent(JSON.stringify(row.event_data));
      if (refund.paymentIntentId !== paymentIntentId || refund.invoiceId !== invoiceId) continue;
      if (await this.postStripeRefund(trx, invoice, refund, true) !== 'held') applied.push(refund);
    }
    return applied;
  }

  /**
   * Records a payment from a webhook event.
   */
  private async recordPaymentFromWebhook(event: PaymentWebhookEvent, restoreExcessCredit = false): Promise<WebhookProcessingResult> {
    if (!event.invoiceId || !event.amount || !event.paymentIntentId) {
      throw new Error('Missing required payment data from webhook');
    }

    const invoice = await this.getInvoice(event.invoiceId);
    if (!invoice) {
      throw new Error(`Invoice not found: ${event.invoiceId}`);
    }

    // Idempotency first: the sibling event for this very PaymentIntent already
    // settled the invoice (which is why its status may now be 'paid'). Report
    // success so Stripe is not told the delivery failed.
    const alreadyLanded = await this.findRecordedPayment(event.invoiceId, event.paymentIntentId);
    if (alreadyLanded && !restoreExcessCredit) {
      logger.debug('[PaymentService] Payment already recorded', {
        tenantId: this.tenantId,
        invoiceId: event.invoiceId,
        paymentIntentId: event.paymentIntentId,
        eventType: event.eventType,
      });
      return {
        success: true,
        paymentRecorded: false,
        paymentId: alreadyLanded.payment_id,
        invoiceId: event.invoiceId,
      };
    }

    // Validate invoice status - reject payments for non-payable invoices.
    // 'paid' stays local to this webhook path: recordExternalPayment must keep
    // accepting partial-payment top-ups.
    const nonPayableStatuses = ['cancelled', 'draft', 'void', ...(!restoreExcessCredit ? ['paid'] : [])];
    if (nonPayableStatuses.includes(invoice.status)) {
      return {
        success: false,
        paymentRecorded: false,
        error: `Cannot accept payment for invoice with status: ${invoice.status}`,
      };
    }

    // Validate currency matches
    const invoiceCurrency = (invoice.currency_code || 'USD').toUpperCase();
    const paymentCurrency = (event.currency || 'USD').toUpperCase();
    if (invoiceCurrency !== paymentCurrency) {
      return {
        success: false,
        paymentRecorded: false,
        error: `Currency mismatch: invoice is ${invoiceCurrency}, payment is ${paymentCurrency}`,
      };
    }

    // Validate amount against the remaining balance (gross minus credits minus
    // prior payments), not the gross total. For now, we allow partial payments
    // but log a warning for mismatches.
    const priorPaymentsRow = await tenantDb(this.knex, this.tenantId).table('invoice_payments')
      .where({ invoice_id: event.invoiceId })
      .sum('amount as total')
      .first();
    const priorPayments = parseInt(priorPaymentsRow?.total || '0', 10);
    const remainingBalance = invoice.total_amount - (invoice.credit_applied ?? 0) - priorPayments;

    if (event.amount > remainingBalance * 1.01) { // Allow 1% tolerance for rounding
      logger.warn('[PaymentService] Payment amount exceeds remaining balance', {
        tenantId: this.tenantId,
        invoiceId: event.invoiceId,
        paymentAmount: event.amount,
        remainingBalance,
      });
    }

    // Shared provider-agnostic AR landing (same path the accounting sync uses):
    // invoice lock, invoice_payments row, status flip, payment transaction.
    const appliedRefunds: PaymentWebhookEvent[] = [];
    const recordResult = await recordExternalPayment(this.knex, this.tenantId, {
      invoiceId: event.invoiceId,
      amount: event.amount,
      provider: event.provider, // Provider is already 'stripe'
      referenceNumber: event.paymentIntentId,
      // A PaymentIntent settles once; auto-pay lands it from both the charge path and the webhook.
      dedupeByReference: true,
      ...(restoreExcessCredit && { restoreExcessCredit: true }),
      // recordExternalPayment publishes PAYMENT_RECORDED (post-commit, real insert only).
      source: 'online_payment',
      gatewayTransactionId: event.paymentIntentId,
      // The settling Checkout Session id so the terminal-status cleanup never
      // retires the very session whose completion settled the invoice.
      externalLinkId: event.externalLinkId,
      currency: event.currency,
      ...(event.provider === 'stripe' ? {
        paymentMetadata: { currency: paymentCurrency },
        applyPendingOffsets: async (trx: Knex.Transaction) => {
          appliedRefunds.push(...await this.applyPendingStripeRefunds(trx, event.invoiceId!, event.paymentIntentId!));
        },
      } : {}),
      notes: `Stripe payment via ${event.eventType}`,
      transactionDescription: `Payment received via Stripe - ${event.paymentIntentId}`,
      transactionMetadata: {
        payment_provider: 'stripe',
        stripe_payment_intent_id: event.paymentIntentId,
        stripe_event_id: event.eventId,
        currency: event.currency,
      },
    });

    if (!recordResult.success || !recordResult.paymentId) {
      return {
        success: false,
        paymentRecorded: false,
        error: recordResult.error,
      };
    }

    if (recordResult.alreadyRecorded) {
      return {
        success: true,
        paymentRecorded: false,
        paymentId: recordResult.paymentId,
        invoiceId: event.invoiceId,
      };
    }

    for (const refund of appliedRefunds) await this.processWebhookEvent(refund);
    const paymentId = recordResult.paymentId;

    logger.info('[PaymentService] Payment recorded', {
      tenantId: this.tenantId,
      invoiceId: event.invoiceId,
      paymentId,
      amount: event.amount,
      newStatus: recordResult.newStatus,
    });

    const occurredAt = new Date().toISOString();
    await publishWorkflowEvent({
      eventType: 'PAYMENT_APPLIED',
      payload: buildPaymentAppliedPayload({
        paymentId,
        appliedAt: occurredAt,
        applications: [{ invoiceId: event.invoiceId, amountApplied: event.amount }],
      }),
      ctx: {
        tenantId: this.tenantId,
        occurredAt,
        actor: { actorType: 'SYSTEM' },
      },
      idempotencyKey: `payment_applied:${paymentId}:${event.invoiceId}`,
    });

    return {
      success: true,
      paymentRecorded: true,
      paymentId,
      invoiceId: event.invoiceId,
    };
  }

  /**
   * Updates the status of a payment link.
   *
   * Only `active` rows are touched. A row in `expire_pending` has a provider
   * session whose closure is unconfirmed and possibly still open; it must stay
   * discoverable so a later attempt retries its provider expiration instead of
   * marking it closed prematurely. Provider-confirmed finalization of
   * `expire_pending` rows happens in `confirmProviderExpiration` (or the
   * `checkout.session.expired` webhook's own link is confirmed there).
   */
  private async updatePaymentLinkStatus(
    invoiceId: string,
    status: 'completed' | 'expired' | 'cancelled'
  ): Promise<void> {
    await this.tenantTable<IInvoicePaymentLink>('invoice_payment_links')
      .where({
        invoice_id: invoiceId,
        status: 'active',
      })
      .update({
        status,
        completed_at: status === 'completed' ? this.knex.fn.now() : undefined,
      });
  }

  /**
   * Retires an active link whose stored amount no longer matches the invoice,
   * or that was rendered unpayable by a terminal invoice status.
   *
   * DB-status-first: the row moves to `expire_pending` so it can never be
   * reused for checkout, yet stays discoverable. Only after the provider
   * confirms the session is closed does the row become `expired`. A provider
   * expiration failure is NOT swallowed: it leaves a chargeable Checkout
   * Session live, so it is logged with the provider cause and rethrown so no
   * replacement session is created. The row remains `expire_pending` — the
   * durable handle a later attempt uses to retry provider expiration first.
   */
  private async expireStalePaymentLink(
    link: IInvoicePaymentLink,
    currentBalance: number,
    reason: 'stale_balance' | 'invoice_not_payable' = 'stale_balance',
    invoiceStatus?: string
  ): Promise<void> {
    const metadata = reason === 'invoice_not_payable'
      ? { invoice_not_payable: true, invoice_status: invoiceStatus, expire_state: 'pending' }
      : {
          stale_balance: true,
          stored_amount: Number(link.amount),
          current_balance: currentBalance,
          expire_state: 'pending',
        };

    const retired = await this.markExpirePending(link, metadata);
    if (!retired) {
      // A concurrent writer already moved this row off 'active'; there is
      // nothing left to retire here.
      return;
    }

    await this.confirmProviderExpiration(link);
  }

  /**
   * Best-effort retirement of every still-active payment link for an invoice
   * that reached a terminal status. Used by the real production callers (the
   * portal Pay Now action and the invoice-email link context) and by the
   * terminal-status handler registered for automated settlement paths.
   *
   * Each link is DB-blocked first (`expire_pending`) so it can never be reused;
   * provider expiration is then attempted. A provider failure leaves the row in
   * `expire_pending` for a later retry (it never unblocks reuse) and is logged
   * rather than thrown — cleanup must not degrade the paid-invoice view.
   *
   * `excludeSettledExternalId` skips the link whose `external_link_id` matches
   * the Checkout Session that just settled (its closure is already confirmed by
   * the provider and it is handled by the webhook completion path).
   * `excludeSettledReference` is a secondary match on the stored
   * `metadata.payment_intent` for events that predate the session-id threading.
   */
  async expireActiveLinksForInvoice(
    invoiceId: string,
    reason: 'stale_balance' | 'invoice_not_payable' = 'invoice_not_payable',
    invoiceStatus?: string,
    options?: { excludeSettledExternalId?: string; excludeSettledReference?: string }
  ): Promise<{ retired: number; pending: number }> {
    const settledIntent = options?.excludeSettledReference;
    if (invoiceStatus === 'paid' && settledIntent) {
      // A full posting can cancel publication before the scheduled hold scan.
      // Reconcile its exact obligation as part of post-commit terminal cleanup.
      const settled = await this.tenantTable<CreditRecoveryLink>('invoice_payment_links')
        .where({ invoice_id: invoiceId, provider_type: 'stripe' })
        .whereNotNull('credit_recovery_checkout')
        .whereRaw("(credit_recovery_checkout->>'payment_intent' = ? OR credit_recovery_checkout->>'payment_intent' IS NULL)", [settledIntent]);
      if (settled.length && await this.hasPostedStripePayment(invoiceId, settledIntent)) {
        for (const link of settled) {
          const obligation = link.credit_recovery_checkout;
          if (obligation) await this.reconcileLegacyCheckoutForCredit(link, obligation, { postedIntent: settledIntent });
        }
      }
    }

    // A terminal cleanup must also retry any provider expiration that
    // previously failed. Paid/cancelled callers never create links, so without
    // this retry a row stuck in `expire_pending` would stay chargeable at the
    // provider forever. Best-effort: a still-open session stays blocked for a
    // later attempt.
    await this.retryPendingExpirations(invoiceId);

    const query = listActiveInvoicePaymentLinks(this.knex, this.tenantId, invoiceId, {
      excludeSettledExternalId: options?.excludeSettledExternalId,
      excludeSettledReference: options?.excludeSettledReference,
    });
    const links = (await query) as unknown as IInvoicePaymentLink[];

    let retired = 0;
    let pending = 0;
    for (const link of links) {
      const metadata =
        reason === 'invoice_not_payable'
          ? { invoice_not_payable: true, invoice_status: invoiceStatus, expire_state: 'pending' }
          : { stale_balance: true, stored_amount: Number(link.amount), expire_state: 'pending' };

      const marked = await this.markExpirePending(link, metadata);
      if (!marked) continue;

      try {
        await this.confirmProviderExpiration(link);
        retired += 1;
      } catch (error) {
        pending += 1;
        logger.error('[PaymentService] Terminal-status link expiration failed; will retry', {
          tenantId: this.tenantId,
          invoiceId,
          linkId: link.link_id,
          externalLinkId: link.external_link_id,
          reason,
          error,
        });
      }
    }

    if (links.length > 0) {
      logger.info('[PaymentService] Retired active payment links for terminal invoice', {
        tenantId: this.tenantId,
        invoiceId,
        reason,
        invoiceStatus,
        retired,
        pending,
      });
    }

    return { retired, pending };
  }

  async retireVerifiedLegacyCheckoutBeforeCredit(invoiceId: string): Promise<void> {
    if (this.provider?.providerType !== 'stripe') return;
    const links = await this.tenantTable<IInvoicePaymentLink>('invoice_payment_links')
      .where({ invoice_id: invoiceId, provider_type: 'stripe' })
      .whereRaw("metadata->>'collection_guarded' IS NULL")
      .where(function () {
        this.where({ status: 'active' }).whereRaw("metadata->>'payment_intent' IS NULL")
          .orWhere(function () {
            this.where({ status: 'expire_pending' }).whereRaw("metadata->>'legacy_credit_expiration' = 'true'");
          });
      });

    for (const link of links) {
      if (link.status === 'expire_pending') {
        await this.confirmProviderExpiration(link);
        continue;
      }
      const payment = await this.providerSessionStatus(link.external_link_id);
      const session = payment?.checkout;
      const metadata = session?.metadata;
      // An unclassified row only takes the legacy path when Stripe confirms
      // the exact session and there is no reservation or payment intent.
      if (payment?.paymentId !== link.external_link_id || session?.sessionId !== link.external_link_id ||
          (session.status !== 'open' && session.status !== 'expired') || session.paymentStatus !== 'unpaid' ||
          metadata?.tenant_id !== this.tenantId || metadata.invoice_id !== invoiceId ||
          'payment_link_id' in metadata || 'psa_checkout_reservation' in metadata ||
          payment.amount !== Number(link.amount) || payment.currency !== link.currency) continue;

      if (await this.markExpirePending(link, {
        stale_balance: true, stored_amount: Number(link.amount), expire_state: 'pending', legacy_credit_expiration: true,
      }, true)) {
        await this.confirmProviderExpiration(link, true);
      }
    }
  }

  /**
   * Retires only the active links whose stored amount no longer matches the
   * remaining payable balance. Used by non-terminal balance mutations (partial
   * payments, credit applications): the invoice is still payable, but any
   * already-issued Checkout session for a different amount is stale and must be
   * closed now rather than deferred to the next Pay Now/email demand.
   */
  async expireStaleLinksForBalance(
    invoiceId: string,
    balanceDue: number,
    options?: { excludeSettledExternalId?: string; excludeSettledReference?: string }
  ): Promise<{ retired: number; pending: number }> {
    await this.retryPendingExpirations(invoiceId);

    const query = listActiveInvoicePaymentLinks(this.knex, this.tenantId, invoiceId, {
      excludeSettledExternalId: options?.excludeSettledExternalId,
      excludeSettledReference: options?.excludeSettledReference,
    });
    const links = (await query) as unknown as IInvoicePaymentLink[];
    const stale = links.filter((link) => Number(link.amount) !== balanceDue);

    let retired = 0;
    let pending = 0;
    for (const link of stale) {
      const metadata = {
        stale_balance: true,
        stored_amount: Number(link.amount),
        current_balance: balanceDue,
        expire_state: 'pending',
      };

      const marked = await this.markExpirePending(link, metadata);
      if (!marked) continue;

      try {
        await this.confirmProviderExpiration(link);
        retired += 1;
      } catch (error) {
        pending += 1;
        logger.error('[PaymentService] Balance-change link expiration failed; will retry', {
          tenantId: this.tenantId,
          invoiceId,
          linkId: link.link_id,
          externalLinkId: link.external_link_id,
          balanceDue,
          error,
        });
      }
    }

    if (stale.length > 0) {
      logger.info('[PaymentService] Retired stale-balance payment links', {
        tenantId: this.tenantId,
        invoiceId,
        balanceDue,
        retired,
        pending,
      });
    }

    return { retired, pending };
  }

  /** Reconcile interrupted protected reads before either owner can collect. */
  async recoverProtectedCheckoutReferences(invoiceId: string, scheduled = false): Promise<boolean> {
    if (!scheduled && !await this.hasProtectedCheckoutOwner(invoiceId)) return true;
    await this.registerLegacyCheckoutRecovery(invoiceId);
    const extraEvidence = unresolvedCompletedCheckoutObservations(this.knex, this.tenantId, invoiceId);
    const links = await listOutstandingInvoicePaymentLinks(this.knex, this.tenantId, invoiceId)
      .where({ 'link.provider_type': 'stripe' })
      .whereNotIn('link.status', STRIPE_CHECKOUT_CREATION_STATES)
      .select<(CreditRecoveryLink & { unresolved_observation: boolean })[]>(
        'link.*', this.knex.raw('exists (?) as unresolved_observation', [extraEvidence]),
      );
    let blocked = false;
    for (const link of links) {
      const interrupted = await this.recoverInterruptedPaidCheckout(link);
      if (interrupted !== 'unneeded') {
        if (interrupted === 'blocked') blocked = true;
        continue;
      }
      if (link.credit_recovery_checkout) {
        if (scheduled) await this.reconcileLegacyCheckoutForCredit(link, link.credit_recovery_checkout, { scheduled });
        continue;
      }
      if (link.status !== 'completed') {
        if (scheduled) {
          const { payment, corroboratedReads } = await this.observeStripeCheckout(link);
          await this.reconcileCheckoutExpiration(link, payment, corroboratedReads);
        }
        continue;
      }

      const stored = link.metadata?.payment_intent;
      const storedIntent = typeof stored === 'string' && stored ? stored : undefined;
      if (storedIntent && !link.unresolved_observation &&
          !(await this.readCheckoutReceiptIntent(link, link.external_link_id, storedIntent)).conflict) continue;
      const { payment, corroboratedReads } = await this.observeStripeCheckout(link);
      const receipt = await this.readCheckoutReceiptIntent(link, link.external_link_id, storedIntent);
      if (receipt.conflict) {
        await this.reconcileConflictingCheckoutIntents(link, link, [storedIntent], undefined, corroboratedReads);
        continue;
      }
      if (storedIntent) continue;
      const intent = receipt.intent;
      if (!intent || (!(payment && payment.paymentId === intent && this.isPaidCheckout(payment)) &&
          !await this.hasPostedStripePayment(link.invoice_id, intent))) continue;
      await this.guardCheckoutReceiptIntent(this.checkoutLinkSnapshot(link), link, link.external_link_id, intent, { storedIntent: intent })
        .update({ metadata: this.knex.raw("metadata || jsonb_build_object('payment_intent', ?::text)", [intent]) });
    }
    return !blocked;
  }

  private async recoverReplacedLinks(invoiceId: string): Promise<void> {
    if (!await isAlgaPayFlagEnabled({ tenantId: this.tenantId })) return;
    await directCheckoutHolds(this.knex, this.tenantId, invoiceId)
      .where({ status: 'cancelled' }).whereRaw("metadata->>'replaced' = 'true'")
      .update({ status: 'expire_pending' });
  }

  /**
   * Retries provider expiration for every `expire_pending` row (best-effort).
   * A row in this state was DB-blocked from reuse but its provider session may
   * still be open; retrying is the only way it becomes `expired`. Failures are
   * logged and left in `expire_pending` for the next attempt.
   */
  private async retryPendingExpirations(invoiceId: string): Promise<void> {
    await this.recoverReplacedLinks(invoiceId);
    const pending = (await listPendingInvoicePaymentLinks(
      this.knex,
      this.tenantId,
      invoiceId
    )) as unknown as IInvoicePaymentLink[];

    for (const link of pending) {
      try {
        await this.confirmProviderExpiration(link);
      } catch (error) {
        logger.error('[PaymentService] Pending provider expiration retry failed; will retry', {
          tenantId: this.tenantId,
          invoiceId,
          linkId: link.link_id,
          externalLinkId: link.external_link_id,
          error,
        });
      }
    }
  }

  /**
   * Finalizes links whose provider expiration previously failed. Called before
   * any reuse/replacement decision so the invariant holds: no new session is
   * created while a prior provider session may remain open. Throws when a
   * session is still open after the retry (the caller surfaces the standard
   * payment-link failure and creates nothing).
   */
  private async finalizePendingExpirations(invoiceId: string, strict = false): Promise<void> {
    await this.recoverReplacedLinks(invoiceId);
    const pending = await this.tenantTable<IInvoicePaymentLink>('invoice_payment_links')
      .where({ invoice_id: invoiceId, status: 'expire_pending' })
      .orderBy('created_at', 'asc');

    for (const link of pending) {
      await this.confirmProviderExpiration(link, strict);
    }
  }

  /**
   * Moves an active row to `expire_pending` and records the retirement reason.
   * Returns false when the row is no longer 'active' (a concurrent writer
   * already moved it), in which case there is nothing to retire.
   */
  private async markExpirePending(
    link: IInvoicePaymentLink,
    metadata: Record<string, unknown>,
    unclassifiedOnly = false,
  ): Promise<boolean> {
    const query = this.checkoutLinkRow(link).where({ status: 'active' });
    if (unclassifiedOnly) {
      query.whereRaw("metadata->>'collection_guarded' IS NULL").whereRaw("metadata->>'payment_intent' IS NULL");
    }
    const updated = await query.update({
      status: 'expire_pending',
      metadata: this.knex.raw(
        `COALESCE(metadata, '{}'::jsonb) || ?::jsonb`,
        [JSON.stringify(metadata)]
      ),
    });
    return Number(updated) > 0;
  }

  /**
   * Asks the provider to close a session and only then flips the row to
   * `expired`. If the provider reports an error, the session is checked: when
   * it verifiably closed with a payment (`succeeded`), the row is finalized as
   * `completed` with the completion timestamp and any non-payment metadata is
   * stripped — a missed settlement exclusion must never mislabel a paid link;
   * when it closed without payment, the row is finalized as `expired`. When the
   * session may still be open, the error is rethrown so the row stays
   * `expire_pending` for a later retry and nothing is created on top.
   */
  private async confirmProviderExpiration(candidate: IInvoicePaymentLink, forceVerification = false): Promise<void> {
    const link = await this.checkoutLinkRow(candidate).where({ status: 'expire_pending' }).first();
    if (!link) return;

    const recovery = link.credit_recovery_checkout?.session_id === link.external_link_id
      ? link.credit_recovery_checkout : undefined;
    // Decide protection before anything that only a protected link may refuse.
    const creditProtected = await this.isProtectedStripeCheckout(link);
    const awaitingOutcome = link.metadata?.expire_state === 'awaiting_checkout_outcome';
    const guarded = forceVerification || link.metadata?.collection_guarded === true ||
      link.metadata?.legacy_credit_expiration === true || await isAlgaPayFlagEnabled({ tenantId: this.tenantId });
    if (!creditProtected && !awaitingOutcome && !guarded) {
      await this.confirmOrdinaryExpiration(link);
      return;
    }
    if (!this.provider?.expirePaymentLink || this.provider.providerType !== link.provider_type) {
      throw new Error('Checkout provider is unavailable for expiration');
    }
    if (awaitingOutcome) {
      const observation = creditProtected ? await this.observeStripeCheckout(link) : undefined;
      const reconciled = observation
        ? await this.reconcileCheckoutExpiration(link, observation.payment, observation.corroboratedReads)
        : await this.reconcileOrdinaryCheckoutExpiration(link, await this.providerSessionStatus(link.external_link_id));
      if (!reconciled) throw new Error('Checkout payment outcome is still uncertain');
      return;
    }
    // Guarded sessions without credit recovery evidence need a verified closure.
    if (!creditProtected) {
      await this.confirmGuardedExpiration(link);
      return;
    }
    const storedIntent = link.metadata?.payment_intent;
    if (storedIntent != null && typeof storedIntent !== 'string') {
      throw new Error('Checkout has an invalid stored payment intent');
    }
    if (storedIntent && recovery?.payment_intent && storedIntent !== recovery.payment_intent) {
      throw new Error('Checkout expiration refers to a different payment intent');
    }
    let expectedPaymentIntentId = typeof storedIntent === 'string'
      ? storedIntent : recovery?.payment_intent ?? undefined;
    const corroboratedReads = await this.fenceAbandonedCheckoutReads(link, link.external_link_id, expectedPaymentIntentId);
    const receipt = await this.readCheckoutReceiptIntent(link, link.external_link_id, expectedPaymentIntentId);
    if (receipt.conflict) {
      const { payment, corroboratedReads } = await this.observeStripeCheckout(link, { obligation: recovery });
      if (await this.reconcileCheckoutExpiration(link, payment, corroboratedReads)) return;
      throw new Error('Conflicting Stripe Checkout receipts');
    }
    expectedPaymentIntentId = receipt.intent;
    if (expectedPaymentIntentId && await this.reconcileCheckoutExpiration(link, null)) return;

    const expirePaymentLink = this.provider.expirePaymentLink.bind(this.provider);
    const expire = async (): Promise<CheckoutExpirationOutcome> => {
      try {
        const expiration: PaymentLinkExpirationResult | void = await expirePaymentLink(link.external_link_id,
          { requirePaymentVerification: true, expectedPaymentIntentId });
        return { expiration } as const;
      } catch (error) {
        return { error } as const;
      }
    };

    const outcome = await this.recordCheckoutObservation<CheckoutExpirationOutcome | null>(link, async (trx, startProviderRead) => {
        const current = await this.checkoutLinkSnapshot(link).transacting(trx).first('link_id');
        if (!current || !await startProviderRead()) return { result: null };
        const result = await expire();
        if (!('error' in result)) {
          if (!result.expiration) return { result };
          const intent = result.expiration.paymentIntentId;
          return { result, intent, uncertain: !intent && !expectedPaymentIntentId };
        }
        if (result.error instanceof StripeCheckoutExpirationUnconfirmedError) {
          return { result, intent: result.error.intent, paymentStatus: result.error.paymentStatus };
        }
        const payment = await this.readProtectedCheckoutStatus(link, { obligation: recovery });
        const observation = await this.checkoutStatusObservation(link, payment);
        const checkout = this.verifiedStripeCheckout(link, observation.result);
        const unused = checkout?.checkout.status === 'open' && checkout.checkout.paymentStatus === 'unpaid' &&
          checkout.paymentId === link.external_link_id && checkout.status === 'pending' && !checkout.checkout.intentStatus;
        const unpaidClosure = checkout && this.isUnpaidClosedCheckout(link, checkout, expectedPaymentIntentId);
        return { ...observation, result: { ...result, payment: observation.result }, uncertain: !unused && !unpaidClosure };
      }, {
        obligation: recovery, knownIntent: expectedPaymentIntentId,
        snapshot: { ...link, credit_recovery_checkout: recovery ?? null },
      });
    if (!outcome) throw new Error('Checkout expiration was superseded before reaching the provider');
    if ('error' in outcome) {
      const { error } = outcome;
      const laterObservation = error instanceof StripeCheckoutExpirationUnconfirmedError
        ? await this.observeStripeCheckout(link, { obligation: recovery }) : undefined;
      const payment = laterObservation ? laterObservation.payment : outcome.payment ?? null;
      const checkout = this.verifiedStripeCheckout(link, payment);
      if (checkout && (!expectedPaymentIntentId || checkout.paymentId === expectedPaymentIntentId) &&
          (checkout.checkout.status === 'expired' || checkout.checkout.status === 'complete')) {
        const intent = checkout.checkout.intentStatus ? checkout.paymentId : expectedPaymentIntentId;
        const reconciled = intent
          ? await this.holdAndReconcileCheckoutExpiration(link, intent, true, checkout)
          : await this.reconcileCheckoutExpiration(link, checkout, laterObservation?.corroboratedReads ?? corroboratedReads);
        if (reconciled) return;
      }
      const session = payment?.checkout;
      if (expectedPaymentIntentId && payment && session?.sessionId === link.external_link_id &&
          payment.paymentId === session.sessionId && this.matchesCheckoutMetadata(link, session.metadata) &&
          this.isUnpaidClosedCheckout(link, { ...payment, checkout: session }, null)) {
        // Omission cannot prove cancellation of the known intent. The exact
        // ledger posting can complete it through the guarded reconciliation.
        if (await this.reconcileCheckoutExpiration(link, null)) return;
      }
      logger.error('[PaymentService] Failed to expire provider payment link', {
        tenantId: this.tenantId,
        invoiceId: link.invoice_id,
        linkId: link.link_id,
        externalLinkId: link.external_link_id,
        error,
      });
      throw error;
    }

    if (outcome.expiration) {
      const intent = outcome.expiration.paymentIntentId;
      if (expectedPaymentIntentId && intent && intent !== expectedPaymentIntentId) {
        throw new Error('Checkout expiration refers to a different payment intent');
      }
      // The receipt already holds the response even if this link update fails.
      if (!await this.holdAndReconcileCheckoutExpiration(link, expectedPaymentIntentId ?? intent, true)) {
        throw new Error('Checkout payment outcome is still uncertain');
      }
      return;
    }
    const row = this.guardCheckoutReceiptIntent(
      this.checkoutLinkSnapshot(link), link, link.external_link_id, undefined, { corroboratedReads },
    );
    if (expectedPaymentIntentId || !await row.update({ status: 'expired' })) {
      throw new Error('Checkout payment outcome is still uncertain');
    }
  }

  /**
   * Links with no guard or credit recovery evidence. A clean expiration, or no
   * provider to ask, retires the row. After an error the provider's plain
   * session status decides.
   */
  private async confirmOrdinaryExpiration(link: IInvoicePaymentLink): Promise<void> {
    try {
      await this.provider?.expirePaymentLink?.(link.external_link_id);
    } catch (error) {
      const session = await this.providerSessionStatus(link.external_link_id);
      if (session?.status === 'succeeded') {
        await this.finalizeSettledCheckout(link.invoice_id, link.external_link_id, session.paymentId);
        return;
      }
      if (session?.status !== 'cancelled' && session?.status !== 'refunded') {
        logger.error('[PaymentService] Failed to expire provider payment link', {
          tenantId: this.tenantId,
          invoiceId: link.invoice_id,
          linkId: link.link_id,
          externalLinkId: link.external_link_id,
          error,
        });
        throw error;
      }
    }
    await this.finalizeExpired(link);
  }


  private async confirmGuardedExpiration(link: IInvoicePaymentLink): Promise<void> {
    let expirationError: unknown;
    try {
      await this.provider?.expirePaymentLink?.(link.external_link_id);
    } catch (error) {
      expirationError = error;
    }
    const session = await this.providerSessionStatus(link.external_link_id);
    if (session?.status === 'succeeded') {
      if (!this.matchesCheckoutIntent(link, session) ||
          !await this.findRecordedPayment(link.invoice_id, session.paymentId, 'stripe')) {
        throw new Error('Checkout payment is awaiting local settlement');
      }
      await this.finalizeSettledCheckout(link.invoice_id, link.external_link_id, session.paymentId);
      return;
    }
    if (!session || !this.isProviderCheckoutClosed(link, session)) {
      const error = expirationError ?? new Error('Provider checkout closure could not be verified');
      logger.error('[PaymentService] Failed to expire provider payment link', {
        tenantId: this.tenantId,
        invoiceId: link.invoice_id,
        linkId: link.link_id,
        externalLinkId: link.external_link_id,
        error,
      });
      throw error;
    }
    await this.finalizeExpired(link);
  }

  private async reconcileOrdinaryCheckoutExpiration(link: IInvoicePaymentLink, payment: PaymentDetails | null): Promise<boolean> {
    const checkout = payment?.checkout;
    const intent = link.metadata?.payment_intent;
    // Older Checkout sessions can have empty metadata. The configured provider's
    // exact session and any stored intent still have to match the pending link.
    if (link.provider_type !== 'stripe' || !payment || checkout?.sessionId !== link.external_link_id ||
        (intent && payment.paymentId !== intent)) return false;

    const row = this.checkoutLinkSnapshot(link)
      .whereRaw("credit_recovery_checkout->>'session_id' IS DISTINCT FROM ?", [link.external_link_id]);
    if (this.isPaidCheckout(payment)) {
      return Number(await this.completeCheckoutLink(row, payment.paymentId)) > 0;
    }
    if (checkout.status !== 'expired' || !this.isUnpaidClosedCheckout(link, { ...payment, checkout })) return false;
    return Number(await row.update({ status: 'expired' })) > 0;
  }

  private async providerSessionStatus(externalLinkId: string): Promise<PaymentDetails | null> {
    try {
      return await this.provider?.getPaymentLinkStatus?.(externalLinkId) ?? null;
    } catch {
      return null;
    }
  }

  /** Finalizes an `expire_pending` row whose provider session is confirmed closed. */
  private async finalizeExpired(link: IInvoicePaymentLink, paymentIntentId?: string): Promise<void> {
    const query = this.checkoutLinkRow(link).where({ status: 'expire_pending' })
      .whereRaw("metadata->>'expire_state' IS DISTINCT FROM 'awaiting_checkout_outcome'");
    if (paymentIntentId) query.whereRaw("metadata->>'payment_intent' = ?", [paymentIntentId]);
    await query.update({ status: 'expired' });
  }

  private checkoutLinkRow(link: Pick<IInvoicePaymentLink, 'invoice_id' | 'link_id' | 'provider_type' | 'external_link_id'>) {
    return this.tenantTable<CreditRecoveryLink>('invoice_payment_links').where({
      invoice_id: link.invoice_id, link_id: link.link_id,
      provider_type: link.provider_type, external_link_id: link.external_link_id,
    });
  }

  private checkoutLinkSnapshot(link: IInvoicePaymentLink) {
    return this.checkoutLinkRow(link).where({ status: link.status, amount: link.amount, currency: link.currency })
      .whereRaw("metadata->'replaced' IS NOT DISTINCT FROM ?::jsonb", [JSON.stringify(link.metadata?.replaced) ?? null])
      .whereRaw("metadata->>'expire_state' IS NOT DISTINCT FROM ?", [link.metadata?.expire_state ?? null])
      .whereRaw("metadata->>'payment_intent' IS NOT DISTINCT FROM ?", [link.metadata?.payment_intent ?? null]);
  }

  private checkoutRecoverySnapshot(link: CreditRecoveryLink) {
    return this.checkoutLinkRow(link)
      .where({ status: link.status, amount: link.amount, currency: link.currency, url: link.url })
      .whereRaw('expires_at IS NOT DISTINCT FROM ?::timestamptz', [link.expires_at ?? null])
      .whereRaw('metadata IS NOT DISTINCT FROM ?::jsonb', [link.metadata ? JSON.stringify(link.metadata) : null])
      .whereRaw('credit_recovery_checkout IS NOT DISTINCT FROM ?::jsonb', [
        link.credit_recovery_checkout ? JSON.stringify(link.credit_recovery_checkout) : null,
      ]);
  }

  private async holdAndReconcileCheckoutExpiration(
    link: IInvoicePaymentLink,
    observedIntent: string | undefined,
    creditProtected: boolean,
    evidence?: PaymentDetails,
  ): Promise<boolean> {
    const intent = observedIntent ?? link.metadata?.payment_intent ?? null;
    const row = this.checkoutLinkRow(link).whereIn('status', ['active', 'expire_pending'])
      .whereRaw("(metadata->>'payment_intent' IS NULL OR metadata->>'payment_intent' = ?)", [intent]);
    if (creditProtected && intent) {
      row.whereNotExists(this.checkoutIntentReceipts(link, link.external_link_id)
        .whereRaw(`${EXPIRATION_RECEIPT_INTENT} <> ?`, [intent]).select(this.knex.raw('1')));
    }
    const [pending] = await row
      .update({
        status: 'expire_pending',
        metadata: this.knex.raw("COALESCE(metadata, '{}'::jsonb) || ?::jsonb", [
          JSON.stringify({ expire_state: 'awaiting_checkout_outcome', payment_intent: intent }),
        ]),
      }).returning('*');
    if (!pending) return false;
    if (!creditProtected) {
      return this.reconcileOrdinaryCheckoutExpiration(pending, evidence ?? await this.providerSessionStatus(pending.external_link_id));
    }
    if (evidence) return this.reconcileCheckoutExpiration(pending, evidence);
    const { payment, corroboratedReads } = await this.observeStripeCheckout(pending, { expirationReconciliation: true });
    return this.reconcileCheckoutExpiration(pending, payment, corroboratedReads);
  }

  private checkoutEvidence(link: IInvoicePaymentLink, payment: PaymentDetails | null) {
    if (link.provider_type !== 'stripe' || this.provider?.providerType !== 'stripe') return null;
    const session = payment?.checkout;
    if (!payment || !session || session.sessionId !== link.external_link_id ||
        !this.matchesCheckoutMetadata(link, session.metadata)) return null;
    return { ...payment, checkout: session };
  }

  private verifiedStripeCheckout(link: IInvoicePaymentLink, payment: PaymentDetails | null) {
    const evidence = this.checkoutEvidence(link, payment);
    const intent = link.metadata?.payment_intent;
    if (!evidence || (intent && evidence.paymentId !== intent)) return null;
    return evidence;
  }

  private matchesCheckoutMetadata(link: CheckoutReceiptOwner, metadata?: Record<string, unknown> | null): boolean {
    return metadata?.tenant_id === this.tenantId && metadata.invoice_id === link.invoice_id &&
      (metadata.payment_link_id === undefined || metadata.payment_link_id === link.link_id) &&
      (metadata.psa_checkout_reservation === undefined || metadata.psa_checkout_reservation === link.link_id);
  }

  private isProcessingCheckout(payment: PaymentDetails): boolean {
    return payment.status === 'processing' && payment.checkout?.intentStatus === 'processing' &&
      Boolean(payment.paymentId) && payment.paymentId !== payment.checkout.sessionId;
  }

  private isPaidCheckout(payment: PaymentDetails): boolean {
    const { checkout } = payment;
    return checkout?.status === 'complete' && checkout.paymentStatus === 'paid' &&
      checkout.intentStatus === 'succeeded' && payment.status === 'succeeded' &&
      Boolean(payment.paymentId) && payment.paymentId !== checkout.sessionId;
  }

  private async reconcileCheckoutExpiration(
    link: IInvoicePaymentLink,
    evidence: PaymentDetails | null,
    corroboratedReads?: string[],
  ): Promise<boolean> {
    const intentMetadata = link.metadata?.payment_intent;
    if (intentMetadata != null && typeof intentMetadata !== 'string') return false;
    const storedIntent = typeof intentMetadata === 'string' ? intentMetadata : undefined;

    const payment = this.verifiedStripeCheckout(link, evidence);
    const receipt = await this.readCheckoutReceiptIntent(link, link.external_link_id, storedIntent);
    if (receipt.conflict) return this.reconcileConflictingCheckoutIntents(link, link, [storedIntent], undefined, corroboratedReads);
    const intent = receipt.intent;
    if (intent && await this.hasPostedStripePayment(link.invoice_id, intent)) {
      const row = this.guardCheckoutReceiptIntent(
        this.checkoutLinkSnapshot(link), link, link.external_link_id, intent, { storedIntent: intent },
      );
      return Number(await this.completeCheckoutLink(row, intent)) > 0;
    }
    if (!payment || (intent && payment.paymentId !== intent)) return false;
    if (this.isProcessingCheckout(payment) && !storedIntent) {
      await this.observeCheckoutIntent(link, payment.paymentId);
      return false;
    }
    const row = this.checkoutLinkSnapshot(link);
    const unpaidClosed = this.isUnpaidClosedCheckout(link, payment, intent);
    const decisionIntent = intent ?? (payment.checkout.intentStatus ? payment.paymentId : undefined);
    this.guardCheckoutReceiptIntent(
      row, link, link.external_link_id, decisionIntent, {
        storedIntent: intent, unpaid: unpaidClosed, corroboratedReads: unpaidClosed ? corroboratedReads : undefined,
      },
    );
    if (this.isPaidCheckout(payment)) {
      return Number(await this.completeCheckoutLink(row, payment.paymentId)) > 0;
    }
    if (!unpaidClosed) return false;
    return Number(await row.update({ status: 'expired' })) > 0;
  }

  private isUnpaidClosedCheckout(
    link: IInvoicePaymentLink,
    payment: PaymentDetails & { checkout: NonNullable<PaymentDetails['checkout']> },
    expectedIntent = link.metadata?.payment_intent,
  ): boolean {
    const session = payment.checkout;
    const noIntent = !expectedIntent && session.intentStatus === undefined &&
      payment.paymentId === link.external_link_id;
    const cancelledIntent = session.intentStatus === 'canceled' &&
      Boolean(payment.paymentId) && payment.paymentId !== link.external_link_id &&
      (!expectedIntent || payment.paymentId === expectedIntent);
    return session.paymentStatus === 'unpaid' && payment.status === 'cancelled' &&
      ((session.status === 'expired' && (noIntent || cancelledIntent)) ||
        (session.status === 'complete' && cancelledIntent));
  }

  /**
   * Finalizes an `expire_pending` row whose provider session verifiably closed
   * with a payment. The row is marked `completed` with the completion timestamp
   * and any non-payment metadata (invoice_not_payable / stale_balance) recorded
   * by the blocking transition is stripped so a settled link is never mislabeled.
   */
  private async finalizeCompleted(link: IInvoicePaymentLink, paymentIntentId: string, creditProtected = false): Promise<boolean> {
    const row = this.checkoutLinkRow(link)
      .whereIn('status', creditProtected ? ['active', 'expire_pending'] : ['expire_pending'])
      .whereRaw("(metadata->>'payment_intent' IS NULL OR metadata->>'payment_intent' = ?)", [paymentIntentId]);
    if (creditProtected && link.provider_type === 'stripe') {
      this.guardCheckoutReceiptIntent(row, link, link.external_link_id, paymentIntentId);
    }
    return await this.completeCheckoutLink(row, paymentIntentId) > 0;
  }

  private completeCheckoutLink(
    row: ReturnType<PaymentService['checkoutLinkRow']>,
    paymentIntentId: string,
    recovery?: { credit_recovery_checkout: CreditRecoveryCheckout | null },
  ) {
    return row.update({
      ...recovery,
      status: 'completed',
      completed_at: this.knex.fn.now(),
      metadata: this.knex.raw(
        `COALESCE(metadata, '{}'::jsonb)
           - 'invoice_not_payable' - 'invoice_status' - 'stale_balance'
           - 'stored_amount' - 'current_balance'
         || jsonb_build_object('expire_state', 'confirmed', 'payment_intent', ?::text)`,
        [paymentIntentId],
      ),
    });
  }

  private async finalizeSettledCheckout(invoiceId: string, externalLinkId: string, paymentIntentId: string): Promise<void> {
    await this.tenantTable<IInvoicePaymentLink>('invoice_payment_links')
      .where({ invoice_id: invoiceId, external_link_id: externalLinkId, provider_type: 'stripe' })
      .whereIn('status', ['active', 'expire_pending'])
      .whereRaw("COALESCE(metadata->>'payment_intent', ?) = ?", [paymentIntentId, paymentIntentId])
      .update({
        status: 'completed',
        completed_at: this.knex.fn.now(),
        metadata: this.knex.raw(
          `COALESCE(metadata, '{}'::jsonb)
             - 'invoice_not_payable' - 'invoice_status' - 'stale_balance'
             - 'stored_amount' - 'current_balance'
           || ?::jsonb`,
          [JSON.stringify({ expire_state: 'confirmed', payment_intent: paymentIntentId })]
        ),
      });
  }

  private async recoverCompletedCheckoutIntents(invoiceId: string): Promise<void> {
    if (this.provider?.providerType !== 'stripe') return;
    const missingIntent = this.tenantTable<IInvoicePaymentLink>('invoice_payment_links')
      .where({ invoice_id: invoiceId, provider_type: 'stripe', status: 'completed' })
      .whereRaw("metadata->>'expire_state' = 'confirmed' AND metadata->>'payment_intent' IS NULL");
    for (const link of await missingIntent.clone()) {
      const payment = await this.providerSessionStatus(link.external_link_id);
      if (payment?.status !== 'succeeded' || payment.checkout?.status !== 'complete' ||
          payment.checkout.paymentStatus !== 'paid' || !this.matchesCheckoutIntent(link, payment) ||
          !await this.findRecordedPayment(invoiceId, payment.paymentId, 'stripe')) continue;
      await missingIntent.clone().where({ link_id: link.link_id, external_link_id: link.external_link_id })
        .update({ metadata: this.knex.raw('metadata || ?::jsonb', [
          JSON.stringify({ payment_intent: payment.paymentId }),
        ]) });
    }
  }

  /**
   * Finds the newest active, unexpired payment link for an invoice on the
   * configured provider. Tenant-scoped: it never reads another tenant's rows.
   */
  private async findActivePaymentLink(invoiceId: string): Promise<IInvoicePaymentLink | undefined> {
    return this.tenantTable<IInvoicePaymentLink>('invoice_payment_links')
      .where({
        invoice_id: invoiceId,
        provider_type: this.provider?.providerType,
        status: 'active',
      })
      .where('expires_at', '>', new Date().toISOString())
      .orderBy('created_at', 'desc')
      .orderBy('link_id', 'asc')
      .first();
  }

  /**
   * Gets an invoice by ID.
   */
  private async getInvoice(invoiceId: string): Promise<InvoiceData | null> {
    const result = await this.tenantTable<InvoiceData>('invoices')
      .where('invoice_id', invoiceId)
      .first();
    return result || null;
  }

  /**
   * Gets a client by ID with the billing-recipient email.
   *
   * The email uses the same shared precedence as invoice delivery: the billed
   * profile's contact/email/location first, then billing contact,
   * clients.billing_email, active billing location, then active default
   * location. Stripe customer creation retains the client company name as the
   * customer name.
   */
  private async getClient(clientId: string, billingProfileId: string | null = null): Promise<ClientData | null> {
    // Get client basic info
    const db = tenantDb(this.knex, this.tenantId);
    const client = await db.table('clients')
      .where('client_id', clientId)
      .select('client_id', 'client_name')
      .first();

    if (!client) {
      return null;
    }

    const resolved = await resolveInvoiceBillingRecipient({
      knexOrTrx: this.knex,
      tenantId: this.tenantId,
      clientId,
      billingProfileId,
    });

    return {
      client_id: client.client_id,
      client_name: client.client_name,
      billing_location_email: resolved.recipientEmail || undefined,
    };
  }

  /**
   * Gets payment details for an invoice.
   */
  async getInvoicePaymentStatus(invoiceId: string): Promise<PaymentDetails | null> {
    const pending = await pendingStripeAch(this.knex, this.tenantId, invoiceId);
    if (pending) return { paymentId: pending.payment_intent_id ?? pending.attempt_id, status: 'pending',
      amount: Number(pending.amount), currency: pending.currency, createdAt: new Date(pending.created_at), paymentMethodType: 'us_bank_account' };
    if (!this.provider) {
      return null;
    }

    let link = await this.tenantTable<CreditRecoveryLink>('invoice_payment_links')
      .where({
        invoice_id: invoiceId,
        provider_type: this.provider.providerType,
      })
      .orderBy('created_at', 'desc')
      .first();

    if (!link || STRIPE_CHECKOUT_CREATION_STATES.includes(link.status)) {
      return null;
    }

    if (link.provider_type === 'stripe' && link.status === 'cancelled' &&
        String(link.metadata?.replaced) === 'true' && await this.isProtectedStripeCheckout(link)) {
      if (!link.credit_recovery_checkout) {
        // A status read can be the first observer, before the scheduled worker.
        const [registered] = await this.registerLegacyCheckoutRecovery(invoiceId)
          .where({ link_id: link.link_id, external_link_id: link.external_link_id }).returning('*');
        if (!registered) return null;
        link = registered;
      }
      if (link.credit_recovery_checkout?.session_id !== link.external_link_id) return null;
    }

    const obligation = link.credit_recovery_checkout?.session_id === link.external_link_id
      ? link.credit_recovery_checkout : undefined;
    const protectedActive = ['active', 'expire_pending'].includes(link.status) && await this.isProtectedStripeCheckout(link);
    const protectedCompleted = link.status === 'completed' && await this.isProtectedStripeCheckout(link);
    const protectedCheckout = protectedActive || protectedCompleted || (link.provider_type === 'stripe' && Boolean(obligation));
    const details = protectedCheckout
      ? (await this.observeStripeCheckout(link, { obligation, verifyActive: protectedActive })).payment
      : await this.provider.getPaymentLinkStatus(link.external_link_id);
    if (!details) return null;
    const known = obligation?.payment_intent ?? link.metadata?.payment_intent;
    if (protectedCheckout && (await this.readCheckoutReceiptIntent(
      link, link.external_link_id, typeof known === 'string' ? known : undefined,
    )).conflict) return null;

    // Checkout evidence includes a payable URL. Only the verified link paths may return it.
    const { checkout, ...status } = details;
    // Protected sessions still need a definitive Checkout outcome before
    // collection. Ordinary sessions keep the provider's status.
    if (status.status === 'cancelled' && protectedCheckout &&
        (checkout?.status === 'complete' || checkout?.status === 'open')) {
      status.status = 'pending';
    }
    return status;
  }

  /**
   * Gets the active payment link for an invoice.
   */
  async getActivePaymentLink(invoiceId: string, options?: { verifyCollection: true }): Promise<IInvoicePaymentLink | null> {
    const ownership = await this.readCollectionOwner(invoiceId);
    if (ownership.owner !== 'direct') return null;
    if (ownership.initialCreditResolved) return this.getRecoveredCheckout(invoiceId, false);
    if (!options?.verifyCollection && await hasUnresolvedDirectCollection(
      this.knex, this.tenantId, invoiceId, { includeReplaced: false },
    )) return null;
    const result = await this.tenantTable<IInvoicePaymentLink>('invoice_payment_links')
      .where({
        invoice_id: invoiceId,
        status: 'active',
      })
      .where('expires_at', '>', new Date().toISOString())
      .first();
    if (result && (options?.verifyCollection || await this.shouldReconcileCheckout(invoiceId))) {
      const resolution = await this.resolveDirectCheckout(invoiceId);
      const amount = Number(result.amount);
      if (resolution.owner !== 'direct' ||
          (resolution.verifiedBalanceDue !== undefined && resolution.verifiedBalanceDue !== amount) ||
          !await this.verifyActiveCheckout(result, resolution.verifiedBalanceDue)) return null;
    }
    return result || null;
  }

  /**
   * Gets the provider type if configured.
   */
  getProviderType(): string | null {
    return this.provider?.providerType || null;
  }
}

// Module-scope registration: whenever the EE payment stack loads, invoices that
// reach a terminal status through `recordExternalPayment` (the Stripe webhook,
// QBO sync, and the alternative-payments webhook) retire their still-active
// Checkout sessions so an old email link can never charge a settled invoice.
// Non-terminal balance mutations (partial payments, credit applications) retire
// only the links whose stored amount no longer matches the remaining balance.
// The registry isolates failures, so payment settlement is never blocked by
// link cleanup, and cleanup is tenant-scoped by construction.
registerInvoiceTerminalStatusHandler(async (params) => {
  const service = await PaymentService.create(params.tenantId);
  if (params.verifyLegacyCheckoutBeforeCredit) {
    await service.retireVerifiedLegacyCheckoutBeforeCredit(params.invoiceId);
    return;
  }
  const terminal =
    params.newStatus === 'paid' || params.newStatus === 'cancelled' || params.newStatus === 'void';

  if (terminal) {
    await service.expireActiveLinksForInvoice(
      params.invoiceId,
      'invoice_not_payable',
      params.newStatus,
      {
        excludeSettledExternalId: params.settledExternalId,
        excludeSettledReference: params.settledReference,
      }
    );
    await signalInvoiceAutopay(params.tenantId, params.invoiceId, 'invoiceSettled');
    return;
  }

  if (params.balanceDue !== undefined) {
    await service.expireStaleLinksForBalance(params.invoiceId, params.balanceDue, {
      excludeSettledExternalId: params.settledExternalId,
      excludeSettledReference: params.settledReference,
    });
  }
});
