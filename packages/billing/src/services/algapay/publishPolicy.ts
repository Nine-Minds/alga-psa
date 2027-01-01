import { createHmac } from 'node:crypto';
import { z } from 'zod';
import {
  CurrencyCodeSchema,
  HostedUrlSchema,
  PaymentMethodTypeSchema,
  type AlgaPayGrant,
  type ConsentedInvoiceSummary,
  type PaymentMethodType,
} from '@alga-psa/shared/lib/algapay';
import { isOfflinePaymentMethod } from '@alga-psa/shared/billingClients/paymentPreferences';
import type {
  AlgapayConnectionRow,
  AlgapayConnectionStateJson,
  AlgapayDeliveryMode,
  AlgapayInvoiceDelegationRow,
  AlgapayPreferencesJson,
} from '@alga-psa/db';
import { computeBalanceDue } from '../../lib/balanceDue';
import type { AlgaPayServerConfig } from './connectionConfig';

/**
 * Pure eligibility, 4-level preference precedence, sharing-consent, and opaque-reference
 * policy for AlgaPay invoice publication (plan pl-9b55ce36, slice S7, feature F006).
 *
 * Zero DB, network, or EE imports so both Essentials (CE) and Pro (EE) share one exact
 * deterministic policy and unit tests can exhaustively exercise every precedence branch.
 */

export const ALGAPAY_ONLINE_METHODS: readonly PaymentMethodType[] = ['ach_debit', 'card'] as const;

export const ALGAPAY_PUBLISH_REQUIRED_GRANTS: readonly AlgaPayGrant[] = [
  'customers:write',
  'payment_requests:write',
] as const;

export const ALGAPAY_DEFAULT_AUTHORITY_HOURS = 24;

const INELIGIBLE_INVOICE_STATUSES = new Set(['draft', 'cancelled', 'void', 'paid']);

function isCollectibleInvoiceStatus(status: string | null | undefined): boolean {
  const normalized = String(status ?? '').trim().toLowerCase();
  return Boolean(normalized) && !INELIGIBLE_INVOICE_STATUSES.has(normalized);
}

type AlgaPayInvoiceEligibility = {
  finalized_at?: unknown;
  status?: string | null;
  invoice_type?: string | null;
  payment_method?: string | null;
};

/** Applies equally to standard invoices and both stored representations of prepayments. */
export function isAlgaPayCollectibleInvoice(invoice: AlgaPayInvoiceEligibility): boolean {
  return Boolean(invoice.finalized_at) &&
    isCollectibleInvoiceStatus(invoice.status) &&
    String(invoice.invoice_type ?? '').trim().toLowerCase() !== 'credit_note' &&
    !isOfflinePaymentMethod(invoice.payment_method);
}

/** Recompute settlement for online invoices, including an already-paid invoice after a reversal. */
export function isAlgaPaySettlementEligibleInvoice(invoice: AlgaPayInvoiceEligibility): boolean {
  const status = invoice.status?.trim().toLowerCase();
  return isAlgaPayCollectibleInvoice({ ...invoice, status: status === 'paid' ? 'sent' : status });
}

export const AlgaPayDeliveryModeSchema = z.enum(['automatic', 'local', 'delegated', 'nonpayment']);
export type AlgaPayDeliveryMode = z.infer<typeof AlgaPayDeliveryModeSchema>;

export const AlgaPayPreferenceOverrideSchema = z
  .object({
    enabled: z.boolean().nullable().optional(),
    allowed_methods: z.array(PaymentMethodTypeSchema).nullable().optional(),
    share_contact: z.boolean().nullable().optional(),
    share_description: z.boolean().nullable().optional(),
    share_pdf: z.boolean().nullable().optional(),
    delivery_mode: AlgaPayDeliveryModeSchema.nullable().optional(),
  })
  .strict();

export interface AlgaPayPreferenceChainInput {
  /** Level 1: MSP default billing settings (`default_billing_settings.algapay_preferences`). */
  msp?: AlgapayPreferencesJson | null;
  /** Level 2: Client billing settings (`client_billing_settings.algapay_preferences`). */
  client?: AlgapayPreferencesJson | null;
  /** Level 3: Billing profile (`client_billing_profiles.algapay_preferences`). */
  billingProfile?: AlgapayPreferencesJson | null;
  /** Level 4: Invoice (`invoices.algapay_preferences`). */
  invoice?: AlgapayPreferencesJson | null;
  /** Existing payment-method preference at client level (`clients.preferred_payment_method`). */
  clientPaymentMethod?: string | null;
  /** Existing payment-method preference at billing profile level (`client_billing_profiles.preferred_payment_method`). */
  billingProfilePaymentMethod?: string | null;
  /** Invoice payment-method snapshot (`invoices.payment_method`). */
  invoicePaymentMethod?: string | null;
}

export interface ResolvedAlgaPayPreferences {
  enabled: boolean;
  allowedMethods: PaymentMethodType[];
  shareContact: boolean;
  shareDescription: boolean;
  sharePdf: boolean;
  deliveryMode: AlgapayDeliveryMode;
  effectivePaymentMethod: string | null;
  isOfflineMethod: boolean;
}

export interface AlgaPayInvoicePublishPolicyInvoice {
  invoice_id: string;
  invoice_number?: string | null;
  status?: string | null;
  finalized_at?: Date | string | null;
  invoice_type?: string | null;
  total_amount: number;
  credit_applied?: number | null;
  total_paid?: number | null;
  currency_code?: string | null;
  payment_method?: string | null;
}

export interface AlgaPayDirectPinnedState {
  hasOutstandingDirect: boolean;
  hasDirectMandate: boolean;
}

export interface ResolvedAlgaPaySharingConsent {
  shareContact: boolean;
  shareDescription: boolean;
  sharePdf: boolean;
  /** True when the operator opted into PDF sharing, but the connection lacks `pdf_transfer`. */
  pdfRequestedButUnsupported: boolean;
}

export type AlgaPayInvoicePublishExclusionReason =
  | 'not_finalized'
  | 'ineligible_status'
  | 'credit_note'
  | 'non_positive_balance'
  | 'offline_payment_method'
  | 'pinned_direct'
  | 'disabled_by_preference'
  | 'no_allowed_methods'
  | 'invalid_currency'
  | 'unsupported_currency'
  | 'no_capable_methods';

export type AlgaPayInvoicePublishDecision =
  | {
      eligible: true;
      amountMinor: number;
      currency: string;
      allowedMethods: PaymentMethodType[];
      preferences: ResolvedAlgaPayPreferences;
      sharingConsent: ResolvedAlgaPaySharingConsent;
    }
  | {
      eligible: false;
      reason: AlgaPayInvoicePublishExclusionReason;
      preferences?: ResolvedAlgaPayPreferences;
    };

/**
 * Validates that a remote `hosted_url` satisfies both the v1 contract `HostedUrlSchema`
 * (valid URL, no embedded userinfo, no PII/credential query parameters) and the checkout
 * redirect safety rule (HTTPS in production; HTTP permitted only outside production).
 */
export function isValidAlgaPayHostedUrl(url: unknown): url is string {
  if (typeof url !== 'string' || url.trim() === '') return false;
  if (!HostedUrlSchema.safeParse(url).success) return false;
  try {
    const parsed = new URL(url);
    if (parsed.username !== '' || parsed.password !== '') return false;
    if (parsed.protocol === 'https:') return true;
    return parsed.protocol === 'http:' && process.env.NODE_ENV !== 'production';
  } catch {
    return false;
  }
}

function normalizeMethodList(raw: unknown): PaymentMethodType[] | null {
  if (!Array.isArray(raw)) return null;
  const seen = new Set<PaymentMethodType>();
  const out: PaymentMethodType[] = [];
  for (const item of raw) {
    const parsed = PaymentMethodTypeSchema.safeParse(item);
    if (parsed.success && !seen.has(parsed.data)) {
      seen.add(parsed.data);
      out.push(parsed.data);
    }
  }
  return out;
}

function normalizeNonEmptyMethod(raw: string | null | undefined): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim().toLowerCase();
  return trimmed.length > 0 ? trimmed : null;
}

/**
 * Evaluates AlgaPay preferences and offline-method overrides in strict precedence order:
 *   MSP -> client -> billing profile -> invoice
 *
 * Non-null child settings override their parent; null/omitted fields inherit.
 * Online `ach_debit` is explicitly distinct from offline `bank_transfer`.
 */
export function resolveAlgaPayPreferences(
  chain: AlgaPayPreferenceChainInput,
): ResolvedAlgaPayPreferences {
  let enabled = true;
  let allowedMethods: PaymentMethodType[] = [...ALGAPAY_ONLINE_METHODS];
  let shareContact = false;
  let shareDescription = false;
  let sharePdf = false;
  let deliveryMode: AlgapayDeliveryMode = 'automatic';

  const levels: Array<{
    prefs?: AlgapayPreferencesJson | null;
    paymentMethod?: string | null;
  }> = [
    { prefs: chain.msp, paymentMethod: null },
    { prefs: chain.client, paymentMethod: chain.clientPaymentMethod },
    { prefs: chain.billingProfile, paymentMethod: chain.billingProfilePaymentMethod },
    { prefs: chain.invoice, paymentMethod: chain.invoicePaymentMethod },
  ];

  let effectivePaymentMethod: string | null = null;
  let isOfflineMethod = false;

  for (const { prefs, paymentMethod } of levels) {
    const normalizedMethod = normalizeNonEmptyMethod(paymentMethod);
    const levelSetsOffline = isOfflinePaymentMethod(normalizedMethod);
    if (normalizedMethod !== null) {
      effectivePaymentMethod = normalizedMethod;
      isOfflineMethod = levelSetsOffline;
    }

    if (!prefs || typeof prefs !== 'object') continue;
    if (typeof prefs.enabled === 'boolean') {
      enabled = prefs.enabled;
      // An explicit child opt-in (`enabled: true`) overrides an inherited parent offline
      // preference (e.g. client bank_transfer overridden by a profile's online ach_debit),
      // unless this same level itself specifies an offline method.
      if (prefs.enabled === true && !levelSetsOffline) {
        isOfflineMethod = false;
      }
    }
    if (prefs.allowed_methods !== undefined && prefs.allowed_methods !== null) {
      const normalized = normalizeMethodList(prefs.allowed_methods);
      if (normalized !== null) {
        allowedMethods = normalized;
      }
    }
    if (typeof prefs.share_contact === 'boolean') {
      shareContact = prefs.share_contact;
    }
    if (typeof prefs.share_description === 'boolean') {
      shareDescription = prefs.share_description;
    }
    if (typeof prefs.share_pdf === 'boolean') {
      sharePdf = prefs.share_pdf;
    }
    if (prefs.delivery_mode !== undefined && prefs.delivery_mode !== null) {
      const parsedMode = AlgaPayDeliveryModeSchema.safeParse(prefs.delivery_mode);
      if (parsedMode.success) {
        deliveryMode = parsedMode.data;
      }
    }
  }

  // Hard invoice-level snapshot rule: an invoice explicitly stamped with an offline
  // payment method (`check` or `bank_transfer`) is never eligible for online collection.
  if (isOfflinePaymentMethod(chain.invoicePaymentMethod)) {
    isOfflineMethod = true;
  }

  return {
    enabled,
    allowedMethods,
    shareContact,
    shareDescription,
    sharePdf,
    deliveryMode,
    effectivePaymentMethod,
    isOfflineMethod,
  };
}

/**
 * Evaluates pure-local invoice & preference exclusions BEFORE probing connection capabilities.
 * Returns null when all local invoice/preference preconditions pass.
 */
export function evaluateLocalInvoicePreconditions(input: {
  invoice: AlgaPayInvoicePublishPolicyInvoice;
  preferences: AlgaPayPreferenceChainInput;
  directPinned?: AlgaPayDirectPinnedState;
}):
  | { ok: true; amountMinor: number; currency: string; resolvedPreferences: ResolvedAlgaPayPreferences }
  | { ok: false; reason: AlgaPayInvoicePublishExclusionReason; resolvedPreferences?: ResolvedAlgaPayPreferences } {
  const { invoice, directPinned } = input;

  if (!invoice.finalized_at) {
    return { ok: false, reason: 'not_finalized' };
  }

  if (!isCollectibleInvoiceStatus(invoice.status)) {
    return { ok: false, reason: 'ineligible_status' };
  }

  if (String(invoice.invoice_type ?? '').trim().toLowerCase() === 'credit_note') {
    return { ok: false, reason: 'credit_note' };
  }

  const amountMinor = computeBalanceDue({
    totalAmount: Number(invoice.total_amount ?? 0),
    creditApplied: Number(invoice.credit_applied ?? 0),
    totalPaid: Number(invoice.total_paid ?? 0),
  });
  if (!Number.isFinite(amountMinor) || amountMinor <= 0) {
    return { ok: false, reason: 'non_positive_balance' };
  }

  const resolvedPreferences = resolveAlgaPayPreferences({
    ...input.preferences,
    invoicePaymentMethod: input.preferences.invoicePaymentMethod ?? invoice.payment_method ?? null,
  });

  if (resolvedPreferences.isOfflineMethod) {
    return { ok: false, reason: 'offline_payment_method', resolvedPreferences };
  }

  if (directPinned?.hasOutstandingDirect || directPinned?.hasDirectMandate) {
    return { ok: false, reason: 'pinned_direct', resolvedPreferences };
  }

  if (!resolvedPreferences.enabled) {
    return { ok: false, reason: 'disabled_by_preference', resolvedPreferences };
  }

  if (resolvedPreferences.allowedMethods.length === 0) {
    return { ok: false, reason: 'no_allowed_methods', resolvedPreferences };
  }

  const currency = String(invoice.currency_code ?? '').trim().toUpperCase();
  if (!CurrencyCodeSchema.safeParse(currency).success) {
    return { ok: false, reason: 'invalid_currency', resolvedPreferences };
  }

  return { ok: true, amountMinor, currency, resolvedPreferences };
}

/**
 * Full pure eligibility, preference, capability, currency, and sharing-consent evaluator
 * for AlgaPay invoice publication at finalization.
 *
 * Note: connection readiness, grants (`customers:write`, `payment_requests:write`), active
 * mapping, installation match, revocation, writer fencing, and transfer reconciliation are
 * enforced by S4's canonical `assertAlgaPayPublishAllowed` gate.
 */
export function evaluateAlgaPayInvoicePublishPolicy(input: {
  invoice: AlgaPayInvoicePublishPolicyInvoice;
  preferences: AlgaPayPreferenceChainInput;
  directPinned?: AlgaPayDirectPinnedState;
  connectionCapabilities: AlgapayConnectionStateJson | null | undefined;
}): AlgaPayInvoicePublishDecision {
  const local = evaluateLocalInvoicePreconditions({
    invoice: input.invoice,
    preferences: input.preferences,
    directPinned: input.directPinned,
  });
  if ('reason' in local) {
    return {
      eligible: false,
      reason: local.reason,
      ...(local.resolvedPreferences ? { preferences: local.resolvedPreferences } : {}),
    };
  }

  const caps = input.connectionCapabilities ?? {};
  const supportedCurrencies = caps.merchant?.supported_currencies;
  if (Array.isArray(supportedCurrencies) && supportedCurrencies.length > 0) {
    const normalizedSupported = new Set(
      supportedCurrencies.map((code) => String(code).trim().toUpperCase()),
    );
    if (!normalizedSupported.has(local.currency)) {
      return {
        eligible: false,
        reason: 'unsupported_currency',
        preferences: local.resolvedPreferences,
      };
    }
  }

  const enabledCaps = caps.enabled ?? {};
  const allowedMethods = local.resolvedPreferences.allowedMethods.filter(
    (method) => enabledCaps[method] === true,
  );
  if (allowedMethods.length === 0) {
    return {
      eligible: false,
      reason: 'no_capable_methods',
      preferences: local.resolvedPreferences,
    };
  }

  const pdfCapabilityEnabled = enabledCaps.pdf_transfer === true;
  const sharingConsent: ResolvedAlgaPaySharingConsent = {
    shareContact: local.resolvedPreferences.shareContact,
    shareDescription: local.resolvedPreferences.shareDescription,
    sharePdf: local.resolvedPreferences.sharePdf && pdfCapabilityEnabled,
    pdfRequestedButUnsupported: local.resolvedPreferences.sharePdf && !pdfCapabilityEnabled,
  };

  return {
    eligible: true,
    amountMinor: local.amountMinor,
    currency: local.currency,
    allowedMethods,
    preferences: local.resolvedPreferences,
    sharingConsent,
  };
}

/**
 * Builds the optional consented invoice summary from non-line-item invoice metadata.
 * Never reads or emits structured invoice line items.
 */
export function buildConsentedInvoiceSummary(invoice: {
  invoice_number?: string | null;
  prepayment_description?: string | null;
  po_number?: string | null;
  billing_period_start?: Date | string | null;
  billing_period_end?: Date | string | null;
  custom_fields?: Record<string, unknown> | null;
}): ConsentedInvoiceSummary | undefined {
  const custom =
    invoice.custom_fields && typeof invoice.custom_fields === 'object'
      ? invoice.custom_fields
      : undefined;

  const trimMax = (val: unknown, max: number): string | undefined => {
    if (typeof val !== 'string') return undefined;
    const trimmed = val.trim();
    if (!trimmed) return undefined;
    return trimmed.length > max ? trimmed.slice(0, max) : trimmed;
  };

  const title =
    trimMax(custom?.title, 200) ??
    (invoice.invoice_number?.trim() ? trimMax(`Invoice ${invoice.invoice_number.trim()}`, 200) : undefined);

  let description =
    trimMax(invoice.prepayment_description, 1000) ??
    trimMax(custom?.description, 1000);
  if (!description && invoice.billing_period_start && invoice.billing_period_end) {
    const start = formatIsoCalendarDate(invoice.billing_period_start);
    const end = formatIsoCalendarDate(invoice.billing_period_end);
    if (start && end) {
      description = trimMax(`Billing period ${start} to ${end}`, 1000);
    }
  }

  const memo =
    trimMax(custom?.memo, 500) ??
    trimMax(custom?.notes, 500) ??
    (invoice.po_number?.trim() ? trimMax(`PO ${invoice.po_number.trim()}`, 500) : undefined);

  const summary: ConsentedInvoiceSummary = {};
  if (title) summary.title = title;
  if (description) summary.description = description;
  if (memo) summary.memo = memo;

  return Object.keys(summary).length > 0 ? summary : undefined;
}

/** Formats a Date or ISO date/timestamp string into `YYYY-MM-DD`, returning null when invalid. */
export function formatIsoCalendarDate(
  value: Date | string | null | undefined,
  fallback?: Date,
): string | null {
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (/^\d{4}-\d{2}-\d{2}/.test(trimmed)) {
      return trimmed.slice(0, 10);
    }
    const parsed = Date.parse(trimmed);
    if (Number.isFinite(parsed)) {
      return new Date(parsed).toISOString().slice(0, 10);
    }
  } else if (value instanceof Date && Number.isFinite(value.getTime())) {
    return value.toISOString().slice(0, 10);
  }
  if (fallback && Number.isFinite(fallback.getTime())) {
    return fallback.toISOString().slice(0, 10);
  }
  return null;
}

/** Validates an IANA time zone string with a safe `'UTC'` fallback. */
export function normalizeIanaTimeZone(raw: string | null | undefined): string {
  const candidate = typeof raw === 'string' ? raw.trim() : '';
  if (!candidate || candidate.length > 100) return 'UTC';
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: candidate });
    return candidate;
  } catch {
    return 'UTC';
  }
}

/**
 * Deterministic opaque `external_reference` for an invoice delegation (never raw DB rows).
 * Matches `deriveInstallationRef` / `deriveTenantRef` in `connectionConfig.ts`.
 */
export function deriveAlgaPayInvoiceExternalRef(
  config: Pick<AlgaPayServerConfig, 'installationId' | 'environment'>,
  tenant: string,
  invoiceId: string,
): string {
  return `inv_${createHmac('sha256', config.installationId)
    .update(`invoice:${config.environment}:${tenant}:${invoiceId}`)
    .digest('hex')
    .slice(0, 40)}`;
}

/**
 * Deterministic opaque `customer_reference` scoped to the invoice's billing profile
 * (or client when no billing profile is attached). Never sends raw DB rows.
 */
export function deriveAlgaPayCustomerRef(
  config: Pick<AlgaPayServerConfig, 'installationId' | 'environment'>,
  tenant: string,
  subject: { billingProfileId?: string | null; clientId: string },
): string {
  const scopeKey = subject.billingProfileId
    ? `profile:${subject.billingProfileId}`
    : `client:${subject.clientId}`;
  return `cus_${createHmac('sha256', config.installationId)
    .update(`customer:${config.environment}:${tenant}:${scopeKey}`)
    .digest('hex')
    .slice(0, 40)}`;
}

/**
 * Builds the `externalReferenceResolver` passed to `AlgaPaySyncEngine` so event ingestion
 * and snapshot reconciliation match opaque remote `external_reference` values back to local
 * `algapay_invoice_delegations` rows.
 */
export function createAlgaPayExternalReferenceResolver(
  config: Pick<AlgaPayServerConfig, 'installationId' | 'environment'>,
): (delegation: Pick<AlgapayInvoiceDelegationRow, 'tenant' | 'invoice_id'>) => string {
  return (delegation) =>
    deriveAlgaPayInvoiceExternalRef(config, delegation.tenant, delegation.invoice_id);
}

/** Stable outbox idempotency key for publishing a delegation at a specific revision. */
export function buildAlgaPayPublishIdempotencyKey(delegationId: string, revision: number): string {
  return `publish:${delegationId}:rev:${revision}`;
}

/** Deterministic child idempotency key for the customer upsert preceding payment-request publish. */
export function buildAlgaPayCustomerIdempotencyKey(publishIdempotencyKey: string): string {
  return `${publishIdempotencyKey}:customer`;
}

/** Re-export helper type for callers evaluating connection rows directly. */
export type AlgaPayPublishPolicyConnection = Pick<AlgapayConnectionRow, 'capabilities'>;
