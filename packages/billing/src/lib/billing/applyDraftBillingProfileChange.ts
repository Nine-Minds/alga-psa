import type { Knex } from 'knex';
import { draftTermPatch } from '@alga-psa/shared/billingClients/invoiceTermSnapshot';
import type { ISO8601String, InvoiceTermSnapshot } from '@alga-psa/types';
import type { PreferredPaymentMethod } from '@alga-psa/shared/billingClients/paymentPreferences';
import { resolveInvoiceBillingTerms } from './invoiceDueDate';
import { repointHeaderFollowingCharges } from './repointHeaderFollowingCharges';

export interface ApplyDraftBillingProfileChangeParams {
  tenant: string;
  invoiceId: string;
  clientId: string;
  invoiceDate: ISO8601String;
  /** The invoice header's billing profile before this update (null/undefined if unset). */
  previousBillingProfileId: string | null | undefined;
  /**
   * The requested billing profile from the caller:
   * - `undefined`: caller did not request a profile change (no-op)
   * - `null`: caller cleared the profile, resolving back to the client default
   * - `string`: caller picked an explicit profile ID (must already be validated)
   */
  requestedBillingProfileId: string | null | undefined;
  /** True when the caller supplied an explicit `dueDate` in the same request. */
  explicitDueDateProvided?: boolean;
  /** True when the caller supplied an explicit `paymentMethod` in the same request. */
  explicitPaymentMethodProvided?: boolean;
  /**
   * Whether to move header-following `invoice_charges` to the resolved profile.
   * Defaults to `true`; pass `false` when the caller is replacing all line items.
   */
  repointCharges?: boolean;
  termChanges?: {
    existing: InvoiceTermSnapshot;
    dateChanged: boolean;
    selection?: string | null;
    dueDate?: string | null;
    restore?: boolean;
  };
}

export interface ApplyDraftBillingProfileChangeResult {
  changed: boolean;
  termPatch?: ReturnType<typeof draftTermPatch>;
  /** The resolved billing profile ID (or the unchanged previous profile ID when `changed` is false). */
  billingProfileId: string | null;
  /** Re-resolved due date when `changed` is true and `explicitDueDateProvided` is not true. */
  dueDate?: ISO8601String;
  /** Re-resolved payment method when `changed` is true and `explicitPaymentMethodProvided` is not true. */
  paymentMethod?: PreferredPaymentMethod | null;
  repointedChargesCount: number;
}

/**
 * Shared handler for changing a draft invoice's billing profile, used by both
 * the UI server action (`updateDraftInvoiceProperties`) and REST `PUT /api/v1/invoices/:id`.
 *
 * When the profile actually changes:
 * 1. Re-resolves the effective billing terms (resolved profile, due date, payment method).
 *    Clearing (`null`) resolves back to the client's default profile.
 * 2. Preserves caller-supplied `dueDate` / `paymentMethod` overrides by returning `undefined`
 *    for those fields when `explicitDueDateProvided` / `explicitPaymentMethodProvided` is true.
 * 3. Re-points header-following `invoice_charges` to the resolved profile with the appropriate
 *    `billing_profile_source` (`'explicit'` vs `'client_default'`), unless `repointCharges` is false.
 *
 * Runs on the caller's transaction; never opens its own.
 */
export async function applyDraftBillingProfileChange(
  trx: Knex | Knex.Transaction,
  params: ApplyDraftBillingProfileChangeParams,
): Promise<ApplyDraftBillingProfileChangeResult> {
  const {
    tenant,
    invoiceId,
    clientId,
    invoiceDate,
    previousBillingProfileId,
    requestedBillingProfileId,
    explicitDueDateProvided = false,
    explicitPaymentMethodProvided = false,
    repointCharges = true,
  } = params;

  const normalizedPrevious = previousBillingProfileId ?? null;
  const changed = requestedBillingProfileId !== undefined && requestedBillingProfileId !== normalizedPrevious;
  const changes = params.termChanges;
  const selectionChanged = changes?.selection !== undefined &&
    (changes.selection === null || changes.selection !== changes.existing.payment_term_id ||
      changes.existing.payment_term_source !== 'invoice');
  const resolve = changed || selectionChanged || (changes?.restore && !changes.existing.payment_term_rule);
  const terms = resolve ? await resolveInvoiceBillingTerms(
    trx, tenant, clientId, invoiceDate,
    changed ? requestedBillingProfileId : normalizedPrevious,
    ...(selectionChanged ? [changes?.selection] : []),
  ) : undefined;
  const termPatch = changes ? draftTermPatch(changes.existing, invoiceDate, {
    ...changes, selectionChanged,
  }, terms) : undefined;
  if (!changed || !terms) {
    return {
      changed: false,
      billingProfileId: normalizedPrevious,
      repointedChargesCount: 0,
      ...(termPatch && { termPatch }),
    };
  }

  const repointSource: 'explicit' | 'client_default' = requestedBillingProfileId
    ? 'explicit'
    : 'client_default';

  const repointedChargesCount = repointCharges === false
    ? 0
    : await repointHeaderFollowingCharges(trx, {
        tenant,
        invoiceId,
        fromProfileId: previousBillingProfileId,
        toProfileId: terms.billingProfileId,
        source: repointSource,
      });

  return {
    changed: true,
    ...(termPatch && { termPatch }),
    billingProfileId: terms.billingProfileId,
    dueDate: explicitDueDateProvided ? undefined : terms.dueDate,
    paymentMethod: explicitPaymentMethodProvided ? undefined : terms.paymentMethod,
    repointedChargesCount,
  };
}
