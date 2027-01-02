import type { Knex } from 'knex';
import {
  algapayTables,
  tenantDb,
  type AlgapayBillingProfileAuthorizationRow,
  type AlgapayCommandOutboxRow,
  type AlgapayInvoiceDelegationRow,
  type AlgapayPreferencesJson,
} from '@alga-psa/db';
import {
  computeAlgaPayScheduledAttemptAt,
  type ConsentedContact,
} from '@alga-psa/shared/lib/algapay';
import { resolveInvoiceBillingRecipient } from '../invoiceBillingRecipientService';
import { listOutstandingInvoicePaymentLinks } from '../accountingSync/invoiceTerminalStatusHandlers';
import {
  isAlgaPayConfigured,
  loadAlgaPayServerConfig,
  type AlgaPayServerConfig,
} from './connectionConfig';
import { resolvePublishOriginalDeliveryOwner } from './deliveryPolicy';
import {
  assertAlgaPayPublishAllowed,
  pinInvoiceDelegationInTx,
} from './publishGate';
import {
  ALGAPAY_DEFAULT_AUTHORITY_HOURS,
  ALGAPAY_PUBLISH_REQUIRED_GRANTS,
  buildAlgaPayPublishIdempotencyKey,
  buildConsentedInvoiceSummary,
  deriveAlgaPayCustomerRef,
  deriveAlgaPayInvoiceExternalRef,
  evaluateAlgaPayInvoicePublishPolicy,
  evaluateLocalInvoicePreconditions,
  formatIsoCalendarDate,
  normalizeIanaTimeZone,
  type AlgaPayDirectPinnedState,
  type AlgaPayInvoicePublishExclusionReason,
  type ResolvedAlgaPaySharingConsent,
} from './publishPolicy';
import {
  ALGAPAY_OPERATION_PAYMENT_REQUEST_PUBLISH,
  type PaymentRequestPublishCommandPayload,
} from './publishHandlers';
import { enqueueAlgaPayCommandInTx } from './syncEngine';
import { createKnexAlgaPaySyncTx } from './syncStore';
import { AlgaPayPublishGateError, type AlgaPayConnectionErrorCode } from './types';

/**
 * Atomic invoice-finalization write seam for AlgaPay (plan pl-9b55ce36, slice S7, feature F006).
 *
 * Runs strictly inside the caller's existing `Knex.Transaction` (`trx`):
 *  - ZERO remote / HTTP calls inside the transaction.
 *  - ZERO nested transactions (`knex.transaction` is never opened here).
 *  - Safe on Essentials (CE) databases that do not contain EE direct-payment tables
 *    (`invoice_autopay_attempts`, `invoice_payment_links`, `billing_profile_autopay`).
 *  - Inserts exactly one `algapay_invoice_delegations` row and enqueues exactly one
 *    `algapay_command_outbox` row for an eligible positive finalized invoice; rolls back
 *    completely with the invoice if anything later in the transaction throws.
 */

export interface AlgaPayFinalizationInvoiceRecord {
  invoice_id: string;
  invoice_number?: string | null;
  client_id: string;
  billing_profile_id?: string | null;
  status?: string | null;
  finalized_at?: Date | string | null;
  invoice_type?: string | null;
  total_amount: number;
  credit_applied?: number | null;
  currency_code?: string | null;
  due_date?: Date | string | null;
  invoice_date?: Date | string | null;
  payment_method?: string | null;
  prepayment_description?: string | null;
  po_number?: string | null;
  billing_period_start?: Date | string | null;
  billing_period_end?: Date | string | null;
  custom_fields?: Record<string, unknown> | null;
  algapay_preferences?: AlgapayPreferencesJson | null;
}

export type RecordAlgaPayFinalizationIntentResult =
  | {
      delegated: true;
      delegation: AlgapayInvoiceDelegationRow;
      command: AlgapayCommandOutboxRow;
      createdDelegation: boolean;
      createdCommand: boolean;
      sharingConsent: ResolvedAlgaPaySharingConsent;
    }
  | {
      delegated: false;
      reason: AlgaPayInvoicePublishExclusionReason | AlgaPayConnectionErrorCode | 'not_configured' | 'fully_credited';
    };

export interface RecordAlgaPayFinalizationIntentInput {
  trx: Knex.Transaction;
  tenant: string;
  invoice: AlgaPayFinalizationInvoiceRecord;
  /** Net payments recorded in `invoice_payments` (integer minor units). */
  totalPaid: number;
  /** When supplied, a new delegation waits for auto-apply before it can publish. */
  /** finalizedAt is the cutoff for refund-derived credit when recovery applies it. */
  creditResolution?: { actorUserId: string | null; finalizedAt?: string };
  /** Evaluate publication eligibility for zero-cash credit settlement without creating a request. */
  checkFullyCredited?: boolean;
  /** Optional explicit server config override (defaults to `loadAlgaPayServerConfig()`). */
  config?: AlgaPayServerConfig;
  /** Optional clock override for deterministic `authority_until` calculation in tests. */
  now?: Date;
  /** Optional override for whether the tenant has a configured local email sender (defaults to checking tenant_email_settings in trx). */
  hasConfiguredLocalSender?: boolean;
}

async function hasConfiguredLocalSenderInTx(
  trx: Knex.Transaction,
  tenant: string,
): Promise<boolean> {
  const catalog = await trx.raw<{
    rows: Array<{ has_settings: boolean; has_senders: boolean; has_domains: boolean }>;
  }>(
    `SELECT
       to_regclass('public.tenant_email_settings') IS NOT NULL AS has_settings,
       to_regclass('public.email_sender_addresses') IS NOT NULL AS has_senders,
       to_regclass('public.email_domains') IS NOT NULL AS has_domains`,
  );
  const flags = catalog.rows?.[0] ?? { has_settings: false, has_senders: false, has_domains: false };
  if (!flags.has_settings) return false;

  const db = tenantDb(trx, tenant);
  const settings = await db
    .table('tenant_email_settings')
    .first<{ email_provider?: string | null; provider_configs?: unknown }>(
      'email_provider',
      'provider_configs',
    );
  if (!settings) return false;

  let configs: unknown[] = [];
  if (Array.isArray(settings.provider_configs)) {
    configs = settings.provider_configs;
  } else if (typeof settings.provider_configs === 'string' && settings.provider_configs.trim()) {
    try {
      const parsed = JSON.parse(settings.provider_configs);
      if (Array.isArray(parsed)) configs = parsed;
    } catch {
      configs = [];
    }
  }
  if (configs.some((c) => Boolean(c && typeof c === 'object' && (c as { isEnabled?: unknown }).isEnabled === true))) {
    return true;
  }

  const provider = typeof settings.email_provider === 'string' ? settings.email_provider.trim().toLowerCase() : '';
  if (provider === 'resend') {
    if (flags.has_domains) {
      const verifiedDomain = await db
        .table('email_domains')
        .where({ status: 'verified' })
        .first('domain_name');
      if (verifiedDomain) return true;
    }
    if (flags.has_senders) {
      const verifiedSender = await db
        .table('email_sender_addresses')
        .where({ verification_status: 'verified' })
        .first('sender_id');
      if (verifiedSender) return true;
    }
  }
  if (provider === 'microsoft' && flags.has_senders) {
    const msSender = await db
      .table('email_sender_addresses')
      .whereNotNull('microsoft_provider_id')
      .first('sender_id');
    if (msSender) return true;
  }
  return false;
}

async function checkDirectPinnedTablesInTx(
  trx: Knex.Transaction,
  tenant: string,
  invoiceId: string,
  effectiveBillingProfileId: string | null,
): Promise<AlgaPayDirectPinnedState> {
  // EE direct-payment tables do not exist on CE installs. Querying a missing table inside
  // an active PostgreSQL transaction aborts the entire transaction even if JS catches the error,
  // so check pg_catalog first via `to_regclass`.
  const catalog = await trx.raw<{
    rows: Array<{
      has_attempts: boolean;
      has_links: boolean;
      has_mandate: boolean;
    }>;
  }>(
    `SELECT
       to_regclass('public.invoice_autopay_attempts') IS NOT NULL AS has_attempts,
       to_regclass('public.invoice_payment_links') IS NOT NULL AS has_links,
       to_regclass('public.billing_profile_autopay') IS NOT NULL AS has_mandate`,
  );
  const flags = catalog.rows?.[0] ?? { has_attempts: false, has_links: false, has_mandate: false };
  const db = tenantDb(trx, tenant);

  let hasOutstandingDirect = false;
  if (flags.has_attempts) {
    const attempt = await db
      .table('invoice_autopay_attempts')
      .where({ invoice_id: invoiceId })
      .whereIn('status', ['scheduled', 'processing'])
      .first('attempt_id');
    if (attempt) hasOutstandingDirect = true;
  }
  if (!hasOutstandingDirect && flags.has_links) {
    const link = await listOutstandingInvoicePaymentLinks(trx, tenant, invoiceId).first('link.link_id');
    if (link) hasOutstandingDirect = true;
  }

  let hasDirectMandate = false;
  if (flags.has_mandate && effectiveBillingProfileId) {
    const mandate = await db
      .table('billing_profile_autopay')
      .where({ billing_profile_id: effectiveBillingProfileId, is_enabled: true })
      .first('billing_profile_id');
    if (mandate) hasDirectMandate = true;
  }

  return { hasOutstandingDirect, hasDirectMandate };
}

/**
 * Evaluates AlgaPay publication eligibility and, when eligible, atomically inserts one
 * `algapay_invoice_delegations` row and one `algapay_command_outbox` command on `trx`.
 *
 * Caller is responsible for gating on the `alga-pay` feature flag before calling.
 */
export async function recordAlgaPayFinalizationIntentInTx(
  input: RecordAlgaPayFinalizationIntentInput,
): Promise<RecordAlgaPayFinalizationIntentResult> {
  const { trx, tenant, invoice, totalPaid } = input;
  const now = input.now ?? new Date();

  let config: AlgaPayServerConfig;
  if (input.config) {
    config = input.config;
  } else {
    if (!isAlgaPayConfigured()) {
      return { delegated: false, reason: 'not_configured' };
    }
    config = loadAlgaPayServerConfig();
  }

  const db = tenantDb(trx, tenant);

  // Load 4-level preference chain rows strictly scoped to `tenant` on the active transaction.
  const [mspSettings, clientRow, clientSettings] = await Promise.all([
    db.table('default_billing_settings').first<{ algapay_preferences?: AlgapayPreferencesJson | null }>(
      'algapay_preferences',
    ),
    db
      .table('clients')
      .where({ client_id: invoice.client_id })
      .first<{
        client_id: string;
        client_name?: string | null;
        preferred_payment_method?: string | null;
        timezone?: string | null;
      }>('client_id', 'client_name', 'preferred_payment_method', 'timezone'),
    db
      .table('client_billing_settings')
      .where({ client_id: invoice.client_id })
      .first<{ algapay_preferences?: AlgapayPreferencesJson | null }>('algapay_preferences'),
  ]);

  let profileRow:
    | {
        billing_profile_id: string;
        bill_to_name?: string | null;
        preferred_payment_method?: string | null;
        algapay_preferences?: AlgapayPreferencesJson | null;
      }
    | undefined;

  if (invoice.billing_profile_id) {
    profileRow = await db
      .table('client_billing_profiles')
      .where({ billing_profile_id: invoice.billing_profile_id, client_id: invoice.client_id })
      .first('billing_profile_id', 'bill_to_name', 'preferred_payment_method', 'algapay_preferences');
  } else {
    profileRow = await db
      .table('client_billing_profiles')
      .where({ client_id: invoice.client_id, is_default: true })
      .first('billing_profile_id', 'bill_to_name', 'preferred_payment_method', 'algapay_preferences');
  }

  const effectiveBillingProfileId =
    invoice.billing_profile_id ?? profileRow?.billing_profile_id ?? null;

  const directPinned = await checkDirectPinnedTablesInTx(
    trx,
    tenant,
    invoice.invoice_id,
    effectiveBillingProfileId,
  );

  const preferenceChain = {
    msp: mspSettings?.algapay_preferences ?? null,
    client: clientSettings?.algapay_preferences ?? null,
    billingProfile: profileRow?.algapay_preferences ?? null,
    invoice: invoice.algapay_preferences ?? null,
    clientPaymentMethod: clientRow?.preferred_payment_method ?? null,
    billingProfilePaymentMethod: profileRow?.preferred_payment_method ?? null,
    invoicePaymentMethod: invoice.payment_method ?? null,
  };

  // Fast-path local exclusions before touching AlgaPay connection/mapping tables.
  const precheck = evaluateLocalInvoicePreconditions({
    invoice: {
      invoice_id: invoice.invoice_id,
      invoice_number: invoice.invoice_number,
      status: invoice.status,
      finalized_at: invoice.finalized_at,
      invoice_type: invoice.invoice_type,
      total_amount: Number(invoice.total_amount),
      credit_applied: input.checkFullyCredited ? 0 : Number(invoice.credit_applied ?? 0),
      total_paid: totalPaid,
      currency_code: invoice.currency_code,
      payment_method: invoice.payment_method,
    },
    preferences: preferenceChain,
    directPinned,
  });
  if ('reason' in precheck) {
    return { delegated: false, reason: precheck.reason };
  }

  // Pure-local canonical publish gate on `trx` (zero network calls).
  const syncTx = createKnexAlgaPaySyncTx(trx, () => now);
  let route;
  try {
    route = await assertAlgaPayPublishAllowed(syncTx, config, {
      tenant,
      requiredGrant: ALGAPAY_PUBLISH_REQUIRED_GRANTS,
    });
  } catch (error) {
    if (error instanceof AlgaPayPublishGateError) {
      return { delegated: false, reason: error.code };
    }
    throw error;
  }

  // Full policy evaluation with merchant supported currencies and enabled capabilities.
  const decision = evaluateAlgaPayInvoicePublishPolicy({
    invoice: {
      invoice_id: invoice.invoice_id,
      invoice_number: invoice.invoice_number,
      status: invoice.status,
      finalized_at: invoice.finalized_at,
      invoice_type: invoice.invoice_type,
      total_amount: Number(invoice.total_amount),
      credit_applied: input.checkFullyCredited ? 0 : Number(invoice.credit_applied ?? 0),
      total_paid: totalPaid,
      currency_code: invoice.currency_code,
      payment_method: invoice.payment_method,
    },
    preferences: preferenceChain,
    directPinned,
    connectionCapabilities: route.connection.capabilities,
  });
  if ('reason' in decision) {
    return { delegated: false, reason: decision.reason };
  }

  if (input.checkFullyCredited) return { delegated: false, reason: 'fully_credited' };

  // Pin exactly one delegation row for (tenant, invoice_id) on `trx`.
  const pinned = await pinInvoiceDelegationInTx(syncTx, config, {
    tenant,
    invoiceId: invoice.invoice_id,
    route: {
      connectionId: route.connectionId,
      mappingId: route.mappingId,
      merchantRef: route.merchantRef,
      provider: route.provider,
    },
    state: 'pending',
    revision: 1,
    effectiveAmountMinor: null,
    pendingAmountMinor: input.creditResolution ? null : decision.amountMinor,
    requiredGrant: ALGAPAY_PUBLISH_REQUIRED_GRANTS,
  });

  const holdForCredit = pinned.created && input.creditResolution !== undefined;

  // Resolve optional consented contact strictly inside `trx` only when share_contact is true.
  let consentedContact: ConsentedContact | undefined;
  let customerDisplayName: string | undefined;
  if (decision.sharingConsent.shareContact) {
    const recipient = await resolveInvoiceBillingRecipient({
      knexOrTrx: trx,
      tenantId: tenant,
      clientId: invoice.client_id,
      billingProfileId: effectiveBillingProfileId,
    });
    const contactObj: ConsentedContact = {};
    if (recipient.recipientName.trim()) {
      contactObj.name = recipient.recipientName.trim().slice(0, 200);
    }
    if (recipient.recipientEmail.trim()) {
      contactObj.email = recipient.recipientEmail.trim();
    }
    if (Object.keys(contactObj).length > 0) {
      consentedContact = contactObj;
    }
    const displayNameCandidate =
      profileRow?.bill_to_name?.trim() || clientRow?.client_name?.trim() || undefined;
    if (displayNameCandidate) {
      customerDisplayName = displayNameCandidate.slice(0, 200);
    }
  }

  const consentedSummary = decision.sharingConsent.shareDescription
    ? buildConsentedInvoiceSummary(invoice)
    : undefined;

  const dueDate =
    formatIsoCalendarDate(invoice.due_date, now) ??
    formatIsoCalendarDate(invoice.invoice_date, now) ??
    now.toISOString().slice(0, 10);
  const timeZone = normalizeIanaTimeZone(clientRow?.timezone);
  const authorityUntil = new Date(
    now.getTime() + ALGAPAY_DEFAULT_AUTHORITY_HOURS * 60 * 60 * 1000,
  ).toISOString();

  const externalReference = deriveAlgaPayInvoiceExternalRef(config, tenant, invoice.invoice_id);
  const customerReference = deriveAlgaPayCustomerRef(config, tenant, {
    billingProfileId: effectiveBillingProfileId,
    clientId: invoice.client_id,
  });
  const displayReference = (invoice.invoice_number?.trim() || 'Invoice').slice(0, 120);

  const hasLocalSender =
    input.hasConfiguredLocalSender !== undefined
      ? input.hasConfiguredLocalSender
      : await hasConfiguredLocalSenderInTx(trx, tenant);
  const originalDeliveryOwner = resolvePublishOriginalDeliveryOwner({
    deliveryMode: decision.preferences.deliveryMode,
    hasConfiguredLocalSender: hasLocalSender,
    grants: route.connection.grants?.granted ?? [],
    connectionCapabilities: route.connection.capabilities,
    sharingConsent: {
      shareContact: decision.sharingConsent.shareContact,
      sharePdf: decision.sharingConsent.sharePdf,
    },
  });

  // Check for an active profile-scoped AlgaPay autopay authorization (S13, F009).
  // Never overlap with a direct-provider mandate (already excluded by `directPinned`).
  let automaticCollection:
    | { authorizationReference: string; scheduledFor: string }
    | null = null;
  if (
    effectiveBillingProfileId &&
    route.connection.capabilities?.enabled?.autopay === true
  ) {
    const profileAuthz = (await algapayTables(trx, tenant)
      .billingProfileAuthorizations()
      .where({
        connection_id: route.connectionId,
        billing_profile_id: effectiveBillingProfileId,
      })
      .first()) as AlgapayBillingProfileAuthorizationRow | undefined;

    const authzCurrency = profileAuthz?.currency_code?.trim().toUpperCase() || null;
    if (
      profileAuthz &&
      profileAuthz.consent_status === 'active' &&
      profileAuthz.authorization_reference &&
      profileAuthz.method &&
      decision.allowedMethods.includes(profileAuthz.method) &&
      (!authzCurrency || authzCurrency === decision.currency)
    ) {
      const scheduledAttemptAt = computeAlgaPayScheduledAttemptAt({
        scheduleTiming: profileAuthz.schedule_timing,
        advanceNoticeDays: profileAuthz.advance_notice_days,
        finalizedAt: invoice.finalized_at ?? now,
        dueDate: invoice.due_date ?? dueDate,
      });
      automaticCollection = {
        authorizationReference: profileAuthz.authorization_reference,
        scheduledFor: scheduledAttemptAt.toISOString(),
      };

      const existingNextAttemptMs = profileAuthz.next_attempt_at
        ? new Date(profileAuthz.next_attempt_at).getTime()
        : null;
      if (
        !holdForCredit && (
          existingNextAttemptMs === null ||
          !Number.isFinite(existingNextAttemptMs) ||
          existingNextAttemptMs < now.getTime() ||
          scheduledAttemptAt.getTime() < existingNextAttemptMs
        )
      ) {
        await algapayTables(trx, tenant)
          .billingProfileAuthorizations()
          .where({
            connection_id: route.connectionId,
            billing_profile_id: effectiveBillingProfileId,
          })
          .update({
            next_attempt_at: scheduledAttemptAt,
            updated_at: now,
          } as never);
      }
    }
  }

  const payload: Omit<PaymentRequestPublishCommandPayload, 'amount'> = {
    version: 1,
    invoice_id: invoice.invoice_id,
    client_id: invoice.client_id,
    billing_profile_id: effectiveBillingProfileId,
    external_reference: externalReference,
    customer_reference: customerReference,
    display_reference: displayReference,
    revision: pinned.delegation.revision,
    currency: decision.currency,
    due_date: dueDate,
    time_zone: timeZone,
    allowed_methods: decision.allowedMethods,
    authority_until: authorityUntil,
    ...(automaticCollection
      ? {
          collection_mode: 'automatic' as const,
          authorization_reference: automaticCollection.authorizationReference,
          scheduled_for: automaticCollection.scheduledFor,
        }
      : {}),
    delivery: {
      original: originalDeliveryOwner,
      reminders: 'none',
      receipts: 'none',
    },
    consent: {
      share_contact: decision.sharingConsent.shareContact,
      share_description: decision.sharingConsent.shareDescription,
      share_pdf: decision.sharingConsent.sharePdf,
    },
    ...(customerDisplayName ? { customer_display_name: customerDisplayName } : {}),
    ...(consentedSummary ? { summary: consentedSummary } : {}),
    ...(consentedContact ? { contact: consentedContact } : {}),
  };

  const idempotencyKey = buildAlgaPayPublishIdempotencyKey(
    pinned.delegation.delegation_id,
    pinned.delegation.revision,
  );

  const enqueued = await enqueueAlgaPayCommandInTx(syncTx, {
    tenant,
    connectionId: pinned.delegation.connection_id,
    delegationId: pinned.delegation.delegation_id,
    operation: ALGAPAY_OPERATION_PAYMENT_REQUEST_PUBLISH,
    idempotencyKey,
    payload: holdForCredit
      ? {
          ...payload,
          credit_actor_user_id: input.creditResolution?.actorUserId ?? null,
          credit_finalized_at: input.creditResolution?.finalizedAt,
        }
      : { ...payload, amount: decision.amountMinor },
    initialStatus: holdForCredit ? 'held_for_credit' : undefined,
    nextAttemptAt: now,
  });

  return {
    delegated: true,
    delegation: pinned.delegation,
    command: enqueued.command,
    createdDelegation: pinned.created,
    createdCommand: enqueued.created,
    sharingConsent: decision.sharingConsent,
  };
}
