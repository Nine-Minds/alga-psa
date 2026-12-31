/**
 * Pure contracts, deterministic version-stamp hashing, protection classification,
 * drift comparison, and correction-issue payload builders for marketplace-bound
 * invoice finalization and closed-period immutability
 * (plan pl-1c2265e9, slice S11, feature F025).
 *
 * Placement: EE (`ee/server/src`) — paid Pro/Enterprise capability.
 * Dark slice: pure types and deterministic evaluators; zero HTTP routes, UI,
 * or database I/O.
 */
import { createHash } from 'node:crypto';
import {
  computeReconciliationIssueFingerprint,
  type MarketplaceReconciliationIssueCode,
} from './reconciliationIssueContracts';

// ── Constants & Enumerations ─────────────────────────────────────────────────

export const MARKETPLACE_INVOICE_PROTECTION_REASONS = [
  'issued',
  'paid',
  'exported',
] as const;
export type MarketplaceInvoiceProtectionReason =
  (typeof MARKETPLACE_INVOICE_PROTECTION_REASONS)[number];

export const MARKETPLACE_FINALIZATION_VERSION_DIMENSIONS = [
  'source',
  'policy',
  'draft_state',
  'contract_revision',
] as const;
export type MarketplaceFinalizationVersionDimension =
  (typeof MARKETPLACE_FINALIZATION_VERSION_DIMENSIONS)[number];

export const MARKETPLACE_FINALIZATION_CONFLICT_CODES = [
  'version_drift',
  'stale_draft',
  'source_drift',
  'active_billing_hold',
] as const;
export type MarketplaceFinalizationConflictCode =
  (typeof MARKETPLACE_FINALIZATION_CONFLICT_CODES)[number];

export const MARKETPLACE_CORRECTION_ISSUE_KINDS = [
  'late_quantity_change',
  'late_pricing_change',
  'stale_preview_apply',
] as const;
export type MarketplaceCorrectionIssueKind =
  (typeof MARKETPLACE_CORRECTION_ISSUE_KINDS)[number];

export const MARKETPLACE_PROTECTED_PERIOD_ISSUE_CATEGORY =
  'protected_period_correction' as const;

export type MarketplaceInvoiceProtectionErrorCode =
  | 'edition_unavailable'
  | 'invalid_input'
  | 'invoice_not_found'
  | 'version_drift'
  | 'stale_draft'
  | 'source_drift'
  | 'active_billing_hold'
  | 'protected_period';

export class MarketplaceInvoiceProtectionError extends Error {
  public readonly code: MarketplaceInvoiceProtectionErrorCode;

  constructor(code: MarketplaceInvoiceProtectionErrorCode, message: string) {
    super(message);
    this.name = 'MarketplaceInvoiceProtectionError';
    this.code = code;
  }
}

// ── Protection Classification (Issued / Paid / Exported) ─────────────────────

export interface InvoiceProtectionClassificationInput {
  readonly status: string | null | undefined;
  readonly finalizedAt: Date | string | null | undefined;
  readonly hasAccountingMapping: boolean;
  readonly hasExportInProgress: boolean;
}

export interface InvoiceProtectionClassification {
  readonly isProtected: boolean;
  readonly reason: MarketplaceInvoiceProtectionReason | null;
  readonly isCancelled: boolean;
}

const CANCELLED_INVOICE_STATUSES = new Set([
  'cancelled',
  'canceled',
  'void',
  'voided',
]);

/**
 * Classify whether an invoice is protected against mutation (`issued`, `paid`,
 * or `exported`).
 *
 * Precedence:
 *   1. Cancelled/void invoices are historical voids (not active billed snapshots).
 *   2. Paid invoices (`status = 'paid'`) are protected with reason `'paid'`
 *      (unless also exported, in which case `'exported'` takes precedence when
 *      not paid, and `'paid'` when paid — wait: exported accounting links lock
 *      even draft/sent invoices, so check exported before issued).
 *   3. Exported / exporting invoices (`hasAccountingMapping || hasExportInProgress`)
 *      are protected with reason `'exported'`.
 *   4. Finalized or non-draft invoices (`finalizedAt != null || status !== 'draft'`)
 *      are protected with reason `'issued'`.
 */
export function classifyInvoiceProtectionPure(
  input: InvoiceProtectionClassificationInput
): InvoiceProtectionClassification {
  const status =
    typeof input.status === 'string' ? input.status.trim().toLowerCase() : '';

  if (CANCELLED_INVOICE_STATUSES.has(status)) {
    return {
      isProtected: false,
      reason: null,
      isCancelled: true,
    };
  }

  if (status === 'paid') {
    return {
      isProtected: true,
      reason: 'paid',
      isCancelled: false,
    };
  }

  if (input.hasAccountingMapping || input.hasExportInProgress) {
    return {
      isProtected: true,
      reason: 'exported',
      isCancelled: false,
    };
  }

  const hasFinalizedAt =
    input.finalizedAt !== null &&
    input.finalizedAt !== undefined &&
    String(input.finalizedAt).trim().length > 0;

  if (hasFinalizedAt || (status.length > 0 && status !== 'draft')) {
    return {
      isProtected: true,
      reason: 'issued',
      isCancelled: false,
    };
  }

  return {
    isProtected: false,
    reason: null,
    isCancelled: false,
  };
}

// ── Original-Charge & Protected-Period Correction Contracts ──────────────────

export interface MarketplaceProtectedInvoiceSnapshot {
  readonly invoiceId: string;
  readonly invoiceNumber: string | null;
  readonly invoiceStatus: string;
  readonly finalizedAt: string | null;
  readonly protectionReason: MarketplaceInvoiceProtectionReason;
  readonly currencyCode: string | null;
  readonly subtotalMinorUnits: number;
  readonly taxMinorUnits: number;
  readonly totalAmountMinorUnits: number;
  readonly billingPeriodStart: string | null;
  readonly billingPeriodEnd: string | null;
}

export interface MarketplaceOriginalChargeReference {
  readonly itemId: string;
  readonly serviceId: string | null;
  readonly clientContractId: string | null;
  readonly configId: string | null;
  readonly chargeKind: 'recurring' | 'contract_change';
  readonly adjustmentSourceKind: string | null;
  readonly adjustmentSourceId: string | null;
  readonly adjustmentSourceRevision: number | null;
  readonly settledAdjustmentId: string | null;
  readonly revisionId: string | null;
  readonly revisionVersion: number | null;
  readonly segmentKey: string | null;
  readonly quantity: number;
  readonly unitPriceMinorUnits: number;
  readonly netAmountMinorUnits: number;
  readonly servicePeriodStart: string | null;
  readonly servicePeriodEnd: string | null;
}

export interface MarketplaceProtectedRevisionReference {
  readonly revisionId: string;
  readonly revisionVersion: number;
  readonly scope: 'assignment' | 'contract_line';
  readonly effectivePeriodStart: string;
}

export interface MarketplaceProtectedPeriodDelta {
  readonly originalBilledQuantity: number | null;
  readonly proposedQuantity: number | null;
  readonly quantityDelta: number | null;
  readonly originalUnitRateMinorUnits: number | null;
  readonly proposedUnitRateMinorUnits: number | null;
  readonly unitRateDeltaMinorUnits: number | null;
  readonly estimatedAmountDeltaMinorUnits: number | null;
  readonly currencyCode: string | null;
}

export interface MarketplaceProtectedPeriodSourceEvidence {
  readonly observationIds: readonly string[];
  readonly shareIds: readonly string[];
  readonly costEntryId: string | null;
  readonly supplierOfferId: string | null;
  readonly policyId: string | null;
  readonly policyVersionId: string | null;
  readonly decisionId: string | null;
  readonly evidenceRefs: readonly string[];
}

export interface MarketplaceProtectedPeriodCorrectionDetails {
  readonly issueCategory: typeof MARKETPLACE_PROTECTED_PERIOD_ISSUE_CATEGORY;
  readonly correctionKind: MarketplaceCorrectionIssueKind;
  readonly dimension: string;
  readonly protectedInvoice: MarketplaceProtectedInvoiceSnapshot;
  readonly originalCharges: readonly MarketplaceOriginalChargeReference[];
  readonly settledAdjustmentIds: readonly string[];
  readonly revisionReferences: readonly MarketplaceProtectedRevisionReference[];
  readonly affectedScope: {
    readonly bindingId: string;
    readonly clientId: string;
    readonly clientContractId: string;
    readonly contractLineId: string;
    readonly serviceId: string;
    readonly configId: string | null;
    readonly periodStart: string;
    readonly periodEnd: string;
    readonly measure: string;
    readonly unitOfMeasure: string;
  };
  readonly delta: MarketplaceProtectedPeriodDelta;
  readonly sourceEvidence: MarketplaceProtectedPeriodSourceEvidence;
  readonly remediation: {
    readonly recommendedAction: 'issue_credit_note_or_separate_adjustment';
    readonly guidance: string;
    readonly originalInvoiceId: string;
    readonly originalInvoiceNumber: string | null;
    readonly originalChargeItemIds: readonly string[];
  };
}

export function issueCodeForCorrectionKind(
  correctionKind: MarketplaceCorrectionIssueKind
): MarketplaceReconciliationIssueCode {
  return correctionKind === 'late_pricing_change'
    ? 'stale_price_evidence'
    : 'billed_quantity_variance';
}

export function protectedPeriodCorrectionDimension(
  correctionKind: MarketplaceCorrectionIssueKind,
  protectedInvoiceId: string
): string {
  return `${MARKETPLACE_PROTECTED_PERIOD_ISSUE_CATEGORY}:${correctionKind}:${protectedInvoiceId}`;
}

export function computeProtectedPeriodCorrectionFingerprint(params: {
  readonly tenant: string;
  readonly bindingId: string;
  readonly periodStart: Date | string;
  readonly periodEnd: Date | string;
  readonly correctionKind: MarketplaceCorrectionIssueKind;
  readonly protectedInvoiceId: string;
}): string {
  const issueCode = issueCodeForCorrectionKind(params.correctionKind);
  const dimension = protectedPeriodCorrectionDimension(
    params.correctionKind,
    params.protectedInvoiceId
  );
  return computeReconciliationIssueFingerprint({
    tenant: params.tenant,
    bindingId: params.bindingId,
    periodStart: params.periodStart,
    periodEnd: params.periodEnd,
    issueCode,
    dimension,
  });
}

function uniqueSorted(values: readonly string[]): string[] {
  return Array.from(
    new Set(values.map((v) => v.trim()).filter((v) => v.length > 0))
  ).sort();
}

export function buildProtectedPeriodCorrectionDetailsPure(params: {
  readonly correctionKind: MarketplaceCorrectionIssueKind;
  readonly protectedInvoice: MarketplaceProtectedInvoiceSnapshot;
  readonly originalCharges: readonly MarketplaceOriginalChargeReference[];
  readonly revisionReferences?: readonly MarketplaceProtectedRevisionReference[];
  readonly affectedScope: MarketplaceProtectedPeriodCorrectionDetails['affectedScope'];
  readonly delta: MarketplaceProtectedPeriodDelta;
  readonly sourceEvidence: MarketplaceProtectedPeriodSourceEvidence;
  readonly guidance?: string;
}): MarketplaceProtectedPeriodCorrectionDetails {
  const dimension = protectedPeriodCorrectionDimension(
    params.correctionKind,
    params.protectedInvoice.invoiceId
  );
  const sortedCharges = [...params.originalCharges].sort((a, b) =>
    a.itemId.localeCompare(b.itemId)
  );
  const settledAdjustmentIds = uniqueSorted(
    sortedCharges
      .map((c) => c.settledAdjustmentId)
      .filter((id): id is string => typeof id === 'string' && id.length > 0)
  );
  const revisionMap = new Map<string, MarketplaceProtectedRevisionReference>();
  for (const rev of params.revisionReferences ?? []) {
    revisionMap.set(`${rev.scope}:${rev.revisionId}:${rev.revisionVersion}`, rev);
  }
  for (const charge of sortedCharges) {
    if (charge.revisionId) {
      const key = `assignment:${charge.revisionId}:${charge.revisionVersion ?? 1}`;
      if (!revisionMap.has(key)) {
        revisionMap.set(key, {
          revisionId: charge.revisionId,
          revisionVersion: charge.revisionVersion ?? 1,
          scope: 'assignment',
          effectivePeriodStart: charge.servicePeriodEnd ?? params.affectedScope.periodEnd.slice(0, 10),
        });
      }
    }
  }
  const revisionReferences = Array.from(revisionMap.values()).sort((a, b) => {
    const idCmp = a.revisionId.localeCompare(b.revisionId);
    if (idCmp !== 0) return idCmp;
    return a.revisionVersion - b.revisionVersion;
  });

  const invoiceLabel = params.protectedInvoice.invoiceNumber
    ? `invoice ${params.protectedInvoice.invoiceNumber} (${params.protectedInvoice.invoiceId})`
    : `invoice ${params.protectedInvoice.invoiceId}`;
  const defaultGuidance = `Protected ${params.protectedInvoice.protectionReason} ${invoiceLabel} cannot be mutated. Issue an authorized credit note or separate adjustment referencing the original invoice and charge item(s) through existing billing paths.`;

  return {
    issueCategory: MARKETPLACE_PROTECTED_PERIOD_ISSUE_CATEGORY,
    correctionKind: params.correctionKind,
    dimension,
    protectedInvoice: params.protectedInvoice,
    originalCharges: sortedCharges,
    settledAdjustmentIds,
    revisionReferences,
    affectedScope: params.affectedScope,
    delta: params.delta,
    sourceEvidence: {
      observationIds: uniqueSorted(params.sourceEvidence.observationIds),
      shareIds: uniqueSorted(params.sourceEvidence.shareIds),
      costEntryId: params.sourceEvidence.costEntryId,
      supplierOfferId: params.sourceEvidence.supplierOfferId,
      policyId: params.sourceEvidence.policyId,
      policyVersionId: params.sourceEvidence.policyVersionId,
      decisionId: params.sourceEvidence.decisionId,
      evidenceRefs: uniqueSorted([
        ...params.sourceEvidence.evidenceRefs,
        `invoice:${params.protectedInvoice.invoiceId}`,
        ...sortedCharges.map((c) => `charge:${c.itemId}`),
        ...settledAdjustmentIds.map((id) => `adjustment:${id}`),
      ]),
    },
    remediation: {
      recommendedAction: 'issue_credit_note_or_separate_adjustment',
      guidance: params.guidance?.trim() || defaultGuidance,
      originalInvoiceId: params.protectedInvoice.invoiceId,
      originalInvoiceNumber: params.protectedInvoice.invoiceNumber,
      originalChargeItemIds: sortedCharges.map((c) => c.itemId),
    },
  };
}

// ── Finalization Version Stamp & Drift Comparison Contracts ──────────────────

export interface MarketplaceBoundInvoiceVersionComponents {
  readonly sourceVersion: string;
  readonly policyVersion: string;
  readonly draftStateVersion: string;
  readonly contractRevisionVersion: string;
}

export interface MarketplaceBoundItemVersionEntry {
  readonly bindingId: string;
  readonly clientContractId: string;
  readonly contractLineId: string;
  readonly serviceId: string;
  readonly configId: string | null;
  readonly quantityAuthority: string;
  readonly periodStart: string;
  readonly periodEnd: string;
  readonly components: MarketplaceBoundInvoiceVersionComponents;
}

export interface MarketplaceBoundInvoiceVersionStamp {
  readonly versionToken: string;
  readonly tenant: string;
  readonly invoiceId: string;
  readonly bindingIds: readonly string[];
  readonly components: MarketplaceBoundInvoiceVersionComponents;
  readonly itemStamps: readonly MarketplaceBoundItemVersionEntry[];
  readonly computedAt: string;
}

export interface MarketplaceFinalizationVersionExpectation {
  readonly versionToken?: string | null;
  readonly sourceVersion?: string | null;
  readonly policyVersion?: string | null;
  readonly draftStateVersion?: string | null;
  readonly contractRevisionVersion?: string | null;
}

export interface MarketplaceFinalizationDriftDetail {
  readonly dimension: MarketplaceFinalizationVersionDimension;
  readonly expected: string | null;
  readonly actual: string | null;
  readonly message: string;
  readonly bindingId?: string | null;
  readonly details?: Readonly<Record<string, unknown>>;
}

export interface MarketplaceFinalizationCheckResult {
  readonly ok: boolean;
  readonly blocked: boolean;
  readonly hasBoundItems: boolean;
  readonly conflictCode: MarketplaceFinalizationConflictCode | null;
  readonly reason: string | null;
  readonly driftedDimensions: readonly MarketplaceFinalizationVersionDimension[];
  readonly drifts: readonly MarketplaceFinalizationDriftDetail[];
  readonly expectedVersion: MarketplaceFinalizationVersionExpectation | null;
  readonly actualStamp: MarketplaceBoundInvoiceVersionStamp | null;
}

function sha256Json(value: unknown): string {
  return `sha256:${createHash('sha256').update(JSON.stringify(value)).digest('hex')}`;
}

function canonicalizeForHash(value: unknown): unknown {
  if (value === null || value === undefined) return null;
  if (value instanceof Date) return value.toISOString();
  if (Array.isArray(value)) return value.map(canonicalizeForHash);
  if (typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      const v = (value as Record<string, unknown>)[key];
      if (v !== undefined) {
        out[key] = canonicalizeForHash(v);
      }
    }
    return out;
  }
  return value;
}

export interface ComputeBoundItemVersionInput {
  readonly bindingId: string;
  readonly clientContractId: string;
  readonly contractLineId: string;
  readonly serviceId: string;
  readonly configId: string | null;
  readonly quantityAuthority: string;
  readonly periodStart: string;
  readonly periodEnd: string;
  readonly sourceInputs: Readonly<Record<string, unknown>>;
  readonly policyInputs: Readonly<Record<string, unknown>>;
  readonly draftStateInputs: Readonly<Record<string, unknown>>;
  readonly contractRevisionInputs: Readonly<Record<string, unknown>>;
}

/**
 * Pure, deterministic 4-component version stamp builder shared by invoice
 * preview/draft preparation and finalization-time verification.
 */
export function computeMarketplaceBoundInvoiceVersionStampPure(params: {
  readonly tenant: string;
  readonly invoiceId: string;
  readonly invoiceDraftHeader: Readonly<Record<string, unknown>>;
  readonly items: readonly ComputeBoundItemVersionInput[];
  readonly computedAt?: string;
}): MarketplaceBoundInvoiceVersionStamp {
  const sortedItems = [...params.items].sort((a, b) => {
    const bindingCmp = a.bindingId.localeCompare(b.bindingId);
    if (bindingCmp !== 0) return bindingCmp;
    const startCmp = a.periodStart.localeCompare(b.periodStart);
    if (startCmp !== 0) return startCmp;
    return a.periodEnd.localeCompare(b.periodEnd);
  });

  const itemStamps: MarketplaceBoundItemVersionEntry[] = sortedItems.map((item) => {
    const sourceVersion = sha256Json({
      v: 1,
      dim: 'source',
      bindingId: item.bindingId,
      periodStart: item.periodStart,
      periodEnd: item.periodEnd,
      data: canonicalizeForHash(item.sourceInputs),
    });
    const policyVersion = sha256Json({
      v: 1,
      dim: 'policy',
      bindingId: item.bindingId,
      periodStart: item.periodStart,
      periodEnd: item.periodEnd,
      data: canonicalizeForHash(item.policyInputs),
    });
    const draftStateVersion = sha256Json({
      v: 1,
      dim: 'draft_state',
      bindingId: item.bindingId,
      periodStart: item.periodStart,
      periodEnd: item.periodEnd,
      data: canonicalizeForHash(item.draftStateInputs),
    });
    const contractRevisionVersion = sha256Json({
      v: 1,
      dim: 'contract_revision',
      bindingId: item.bindingId,
      periodStart: item.periodStart,
      periodEnd: item.periodEnd,
      data: canonicalizeForHash(item.contractRevisionInputs),
    });
    return {
      bindingId: item.bindingId,
      clientContractId: item.clientContractId,
      contractLineId: item.contractLineId,
      serviceId: item.serviceId,
      configId: item.configId,
      quantityAuthority: item.quantityAuthority,
      periodStart: item.periodStart,
      periodEnd: item.periodEnd,
      components: {
        sourceVersion,
        policyVersion,
        draftStateVersion,
        contractRevisionVersion,
      },
    };
  });

  const sourceVersion = sha256Json({
    v: 1,
    dim: 'source',
    tenant: params.tenant,
    invoiceId: params.invoiceId,
    items: itemStamps.map((s) => ({
      bindingId: s.bindingId,
      periodStart: s.periodStart,
      periodEnd: s.periodEnd,
      hash: s.components.sourceVersion,
    })),
  });

  const policyVersion = sha256Json({
    v: 1,
    dim: 'policy',
    tenant: params.tenant,
    invoiceId: params.invoiceId,
    items: itemStamps.map((s) => ({
      bindingId: s.bindingId,
      periodStart: s.periodStart,
      periodEnd: s.periodEnd,
      hash: s.components.policyVersion,
    })),
  });

  const draftStateVersion = sha256Json({
    v: 1,
    dim: 'draft_state',
    tenant: params.tenant,
    invoiceId: params.invoiceId,
    header: canonicalizeForHash(params.invoiceDraftHeader),
    items: itemStamps.map((s) => ({
      bindingId: s.bindingId,
      periodStart: s.periodStart,
      periodEnd: s.periodEnd,
      hash: s.components.draftStateVersion,
    })),
  });

  const contractRevisionVersion = sha256Json({
    v: 1,
    dim: 'contract_revision',
    tenant: params.tenant,
    invoiceId: params.invoiceId,
    items: itemStamps.map((s) => ({
      bindingId: s.bindingId,
      periodStart: s.periodStart,
      periodEnd: s.periodEnd,
      hash: s.components.contractRevisionVersion,
    })),
  });

  const components: MarketplaceBoundInvoiceVersionComponents = {
    sourceVersion,
    policyVersion,
    draftStateVersion,
    contractRevisionVersion,
  };

  const versionToken = sha256Json({
    v: 1,
    tenant: params.tenant,
    invoiceId: params.invoiceId,
    ...components,
  });

  return {
    versionToken,
    tenant: params.tenant,
    invoiceId: params.invoiceId,
    bindingIds: Array.from(new Set(itemStamps.map((s) => s.bindingId))).sort(),
    components,
    itemStamps,
    computedAt: params.computedAt ?? new Date().toISOString(),
  };
}

/**
 * Pure comparison between a caller-supplied version expectation (from preview /
 * draft preparation) and the freshly computed live stamp inside finalization.
 */
export function compareMarketplaceFinalizationVersionExpectationPure(
  expected: MarketplaceFinalizationVersionExpectation | null | undefined,
  actual: MarketplaceBoundInvoiceVersionStamp
): {
  readonly matches: boolean;
  readonly driftedDimensions: readonly MarketplaceFinalizationVersionDimension[];
  readonly drifts: readonly MarketplaceFinalizationDriftDetail[];
} {
  if (!expected) {
    return { matches: true, driftedDimensions: [], drifts: [] };
  }

  const drifts: MarketplaceFinalizationDriftDetail[] = [];

  if (
    expected.sourceVersion != null &&
    expected.sourceVersion !== actual.components.sourceVersion
  ) {
    drifts.push({
      dimension: 'source',
      expected: expected.sourceVersion,
      actual: actual.components.sourceVersion,
      message:
        'Marketplace source evidence (observations, coverage, pool allocations, or supplier costs) changed since preview.',
    });
  }

  if (
    expected.policyVersion != null &&
    expected.policyVersion !== actual.components.policyVersion
  ) {
    drifts.push({
      dimension: 'policy',
      expected: expected.policyVersion,
      actual: actual.components.policyVersion,
      message:
        'Effective marketplace pricing policy, version, assignment, or decision changed since preview.',
    });
  }

  if (
    expected.draftStateVersion != null &&
    expected.draftStateVersion !== actual.components.draftStateVersion
  ) {
    drifts.push({
      dimension: 'draft_state',
      expected: expected.draftStateVersion,
      actual: actual.components.draftStateVersion,
      message:
        'Draft invoice charges, totals, or settled adjustments changed since preview.',
    });
  }

  if (
    expected.contractRevisionVersion != null &&
    expected.contractRevisionVersion !== actual.components.contractRevisionVersion
  ) {
    drifts.push({
      dimension: 'contract_revision',
      expected: expected.contractRevisionVersion,
      actual: actual.components.contractRevisionVersion,
      message:
        'Effective contract recurring-unit revision or mid-period adjustment ledger changed since preview.',
    });
  }

  // If the caller supplied only a composite versionToken (without individual
  // component hashes) and the token differs, report draft_state drift explicitly.
  if (
    drifts.length === 0 &&
    expected.versionToken != null &&
    expected.versionToken !== actual.versionToken
  ) {
    drifts.push({
      dimension: 'draft_state',
      expected: expected.versionToken,
      actual: actual.versionToken,
      message:
        'Marketplace invoice version token changed since preview; reload and review before finalizing.',
    });
  }

  const driftedDimensions = Array.from(new Set(drifts.map((d) => d.dimension)));

  return {
    matches: drifts.length === 0,
    driftedDimensions,
    drifts,
  };
}
