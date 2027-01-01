import { randomUUID } from 'node:crypto';
import { deriveInvoiceStatus } from '@alga-psa/billing/lib/balanceDue';
import { guardAlgaPayDelegatedInvoiceMutationInTx } from '@alga-psa/billing/services/algapay/delegationMutationGuard';
import { isAlgaPaySettlementEligibleInvoice } from '@alga-psa/billing/services/algapay/publishPolicy';
import {
  DIRECT_CHECKOUT_CREATING_STATUSES,
  directCheckoutHolds,
  hasDirectCheckoutExposure,
  hasGuardedActiveDirectCheckout,
  hasPendingDirectCheckout,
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

import { Knex } from 'knex';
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
import { createStripePaymentProvider, StripeCheckoutRejectedError } from './StripePaymentProvider';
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

export class PaymentService {
  private tenantId: string;
  private knex!: Knex;
  private provider: PaymentProvider | null = null;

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
    await directCheckoutHolds(this.knex, this.tenantId, invoiceId)
      .where({ status: 'cancelled' }).update({ status: 'expire_pending' });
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
    const session = await this.readProviderSession(link.external_link_id);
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
      skipProviderProbe: true, failClosedOnDirectLookupError: true, allowDirectCheckoutRecovery,
    });
  }

  /**
   * Processes a payment webhook event.
   */
  async processWebhookEvent(event: PaymentWebhookEvent): Promise<WebhookProcessingResult> {
    // Check for duplicate event (idempotency)
    const existingEvent = await this.tenantTable<IPaymentWebhookEvent>('payment_webhook_events')
      .where({
        provider_type: event.provider,
        external_event_id: event.eventId,
      })
      .first();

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

    // Store the event for tracking
    const eventRecord: Partial<IPaymentWebhookEvent> = {
      tenant: this.tenantId,
      provider_type: event.provider,
      external_event_id: event.eventId,
      event_type: event.eventType,
      event_data: this.requiresMinimalStripeEvent(event)
        ? this.minimalStripeEventData(event)
        : event.payload as Record<string, unknown>,
      invoice_id: event.invoiceId,
      processed: false,
      processing_status: 'processing',
    };

    if (!existingEvent) {
      await this.tenantTable<IPaymentWebhookEvent>('payment_webhook_events').insert(eventRecord as any);
    } else {
      await this.tenantTable<IPaymentWebhookEvent>('payment_webhook_events')
        .where({ event_id: existingEvent.event_id })
        .update({ processing_status: 'processing' });
    }

    try {
      const result = await this.handleWebhookEvent(event);

      // A rejected-but-handled event must not be filed as 'completed': the row
      // has to agree with the processed:false answer the route gives Stripe.
      // Left unprocessed (like the throw path) so a retry can reprocess it.
      if (!result.success) {
        // The refund hold was written under the invoice lock. A concurrent
        // settlement may already have consumed it.
        if (result.error === STRIPE_REFUND_RECONCILIATION) return result;
        await this.markWebhookFailed(event, result.error ?? 'Unknown error');

        logger.error('[PaymentService] Webhook processing rejected', {
          tenantId: this.tenantId,
          eventId: event.eventId,
          eventType: event.eventType,
          error: result.error,
        });

        return result;
      }

      // Update event as processed
      await this.tenantTable<IPaymentWebhookEvent>('payment_webhook_events')
        .where({
          provider_type: event.provider,
          external_event_id: event.eventId,
        })
        .update({
          processed: true,
          processing_status: 'completed',
          processing_error: null,
          processed_at: this.knex.fn.now(),
          invoice_id: event.invoiceId || result.invoiceId,
        });

      return result;
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : 'Unknown error';

      await this.markWebhookFailed(event, errorMessage);

      logger.error('[PaymentService] Webhook processing failed', {
        tenantId: this.tenantId,
        eventId: event.eventId,
        eventType: event.eventType,
        error: errorMessage,
      });

      return {
        success: false,
        error: errorMessage,
      };
    }
  }

  private async markWebhookFailed(event: PaymentWebhookEvent, error: string): Promise<void> {
    const query = this.tenantTable<IPaymentWebhookEvent>('payment_webhook_events')
      .where({ provider_type: event.provider, external_event_id: event.eventId, processed: false });
    await query.update({
      processing_status: 'failed',
      // A transient replay failure must not release a durable refund hold.
      processing_error: event.eventType === 'charge.refunded'
        ? this.knex.raw('CASE WHEN processing_error = ? THEN processing_error ELSE ? END', [STRIPE_REFUND_RECONCILIATION, error])
        : error,
    });
  }

  /**
   * Handles specific webhook event types.
   */
  private minimalStripeEventData(event: PaymentWebhookEvent) {
    const object = (event.payload as any)?.data?.object;
    return { id: event.eventId, type: event.eventType, objectId: object?.id,
      paymentIntentId: event.paymentIntentId ?? stripeObjectId(object?.payment_intent),
      setupIntentId: event.setupIntentId, chargeId: stripeObjectId(object?.charge ?? object?.latest_charge),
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
      const result = event.eventType === 'payment_intent.succeeded'
        ? await this.handlePaymentSucceeded(event)
        : await this.handlePaymentFailed(event);
      if (result.success) await (await AutopayService.create(this.tenantId)).handleProviderEvent(event);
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

      case 'checkout.session.expired':
        return this.handleCheckoutExpired(event);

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

  /**
   * Handles checkout.session.completed event.
   */
  private async handleCheckoutCompleted(event: PaymentWebhookEvent): Promise<WebhookProcessingResult> {
    if (!event.invoiceId) {
      return { success: true, paymentRecorded: false };
    }
    const { externalLinkId } = event;
    const holdForSettlement = Boolean(externalLinkId) && await this.shouldReconcileCheckout(event.invoiceId, event);
    if (externalLinkId && holdForSettlement && (event.status === 'succeeded' || event.status === 'pending')) {
      await this.holdCheckoutForSettlement(event.invoiceId, externalLinkId, event.paymentIntentId);
    }
    if (event.status !== 'succeeded') return { success: true, paymentRecorded: false };

    // Record the payment
    const result = await this.recordPaymentFromWebhook(event);

    if (holdForSettlement && externalLinkId) {
      if (result.success && event.paymentIntentId && await this.findRecordedPayment(event.invoiceId, event.paymentIntentId, 'stripe')) {
        await this.finalizeCompleted(event.invoiceId, externalLinkId, event.paymentIntentId);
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
        await this.finalizeCompleted(link.invoice_id, link.external_link_id, event.paymentIntentId);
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

  async recordAutoPaySuccess(input: { invoiceId: string; amount: number; currency: string; paymentIntentId: string; attemptId: string }): Promise<WebhookProcessingResult> {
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
    });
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

  /**
   * Handles checkout.session.expired event.
   *
   * Lifecycle updates target the exact external session that produced the
   * webhook, never the whole invoice: a delayed old-session webhook must not
   * expire a newer replacement row while its provider session is still open.
   */
  private async handleCheckoutExpired(event: PaymentWebhookEvent): Promise<WebhookProcessingResult> {
    const { invoiceId, externalLinkId } = event;
    const enforceCollection = await this.shouldReconcileCheckout(invoiceId, event);
    if (!enforceCollection) {
      if (externalLinkId) await this.finalizeExpiredByExternalId(externalLinkId);
      else if (invoiceId) await this.updatePaymentLinkStatus(invoiceId, 'expired');
      return { success: true, paymentRecorded: false };
    }
    if (!externalLinkId || !invoiceId) return { success: true, paymentRecorded: false };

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
        const payment = await this.readProviderSession(externalLinkId);
        if (payment?.status === 'succeeded' && this.matchesCheckoutIntent(link, payment) &&
            await this.findRecordedPayment(invoiceId, payment.paymentId, 'stripe')) {
          await this.finalizeCompleted(invoiceId, externalLinkId, payment.paymentId);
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
          const payment = await this.readProviderSession(externalLinkId);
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
      const payment = await this.readProviderSession(link.external_link_id);
      if (payment?.paymentId !== event.paymentIntentId || !this.matchesCheckoutIntent(link, payment) ||
          payment.checkout?.status === 'open') {
        if (asyncFailure) throw new Error('Unable to verify Stripe Checkout after asynchronous failure');
        continue;
      }
      await this.holdCheckoutForSettlement(link.invoice_id, link.external_link_id, payment.paymentId);
      if (payment.status === 'succeeded' && await this.findRecordedPayment(link.invoice_id, payment.paymentId, 'stripe')) {
        await this.finalizeCompleted(link.invoice_id, link.external_link_id, payment.paymentId);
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
  private async recordPaymentFromWebhook(event: PaymentWebhookEvent): Promise<WebhookProcessingResult> {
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
    if (alreadyLanded) {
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
    const nonPayableStatuses = ['cancelled', 'draft', 'void', 'paid'];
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
      const payment = await this.readProviderSession(link.external_link_id);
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

  /**
   * Retries provider expiration for every `expire_pending` row (best-effort).
   * A row in this state was DB-blocked from reuse but its provider session may
   * still be open; retrying is the only way it becomes `expired`. Failures are
   * logged and left in `expire_pending` for the next attempt.
   */
  private async recoverReplacedLinks(invoiceId: string): Promise<void> {
    if (!await isAlgaPayFlagEnabled({ tenantId: this.tenantId })) return;
    await directCheckoutHolds(this.knex, this.tenantId, invoiceId)
      .where({ status: 'cancelled' }).update({ status: 'expire_pending' });
  }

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
    const query = this.tenantTable<IInvoicePaymentLink>('invoice_payment_links')
      .where({ link_id: link.link_id, external_link_id: link.external_link_id, status: 'active' });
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
  private async confirmProviderExpiration(link: IInvoicePaymentLink, forceVerification = false): Promise<void> {
    const strict = forceVerification || link.metadata?.collection_guarded === true ||
      link.metadata?.legacy_credit_expiration === true || await isAlgaPayFlagEnabled({ tenantId: this.tenantId });
    if (!this.provider?.expirePaymentLink && strict) throw new Error('Provider checkout expiration is unavailable');

    let expirationError: unknown;
    try {
      await this.provider?.expirePaymentLink?.(link.external_link_id);
    } catch (error) {
      expirationError = error;
    }
    if (strict || expirationError) {
      const session = await this.readProviderSession(link.external_link_id);
      if (session?.status === 'succeeded') {
        if (strict && (!this.matchesCheckoutIntent(link, session) ||
            !await this.findRecordedPayment(link.invoice_id, session.paymentId, 'stripe'))) {
          throw new Error('Checkout payment is awaiting local settlement');
        }
        await this.finalizeCompleted(link.invoice_id, link.external_link_id, session.paymentId);
        return;
      }
      const closed = strict
        ? session && this.isProviderCheckoutClosed(link, session)
        : session?.status === 'cancelled' || session?.status === 'refunded';
      if (!closed) {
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
    }

    await this.finalizeExpired(link);
  }

  private async readProviderSession(externalLinkId: string): Promise<PaymentDetails | null> {
    try {
      return await this.provider?.getPaymentLinkStatus?.(externalLinkId) ?? null;
    } catch {
      return null;
    }
  }

  /** Finalizes an `expire_pending` row whose provider session is confirmed closed. */
  private async finalizeExpired(link: IInvoicePaymentLink, paymentIntentId?: string): Promise<void> {
    const query = this.tenantTable<IInvoicePaymentLink>('invoice_payment_links')
      .where({ link_id: link.link_id, external_link_id: link.external_link_id, status: 'expire_pending' });
    if (paymentIntentId) query.whereRaw("metadata->>'payment_intent' = ?", [paymentIntentId]);
    await query.update({ status: 'expired' });
  }

  /**
   * Marks the exact external session closed (`expired`) whether its row is
   * still `active` or already blocked as `expire_pending`. A
   * `checkout.session.expired` webhook is the provider's own confirmation that
   * this session closed, so both states finalize to `expired` — and only this
   * session is touched, never a newer replacement row.
   */
  private async finalizeExpiredByExternalId(externalLinkId: string): Promise<void> {
    await this.tenantTable<IInvoicePaymentLink>('invoice_payment_links')
      .where({ external_link_id: externalLinkId })
      .whereIn('status', ['active', 'expire_pending'])
      .update({ status: 'expired' });
  }

  /**
   * Finalizes an `expire_pending` row whose provider session verifiably closed
   * with a payment. The row is marked `completed` with the completion timestamp
   * and any non-payment metadata (invoice_not_payable / stale_balance) recorded
   * by the blocking transition is stripped so a settled link is never mislabeled.
   */
  private async finalizeCompleted(invoiceId: string, externalLinkId: string, paymentIntentId: string): Promise<void> {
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
      const payment = await this.readProviderSession(link.external_link_id);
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

    const link = await this.tenantTable<IInvoicePaymentLink>('invoice_payment_links')
      .where({
        invoice_id: invoiceId,
        provider_type: this.provider.providerType,
      })
      .orderBy('created_at', 'desc')
      .first();

    if (!link) {
      return null;
    }

    if (link.status === 'checkout_creating' || link.status === 'creating') return null;
    const details = await this.provider.getPaymentLinkStatus(link.external_link_id);
    if (!details) return null;
    const { checkout, ...status } = details;
    return status;
  }

  /**
   * Gets the active payment link for an invoice.
   */
  async getActivePaymentLink(invoiceId: string, options?: { verifyCollection: true }): Promise<IInvoicePaymentLink | null> {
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
