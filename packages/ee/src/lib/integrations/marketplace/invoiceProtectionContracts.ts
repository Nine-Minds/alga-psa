/**
 * Community Edition inert stubs for marketplace invoice protection contracts
 * (plan pl-1c2265e9, slice S11, feature F025).
 *
 * Imports nothing from `ee/` or `@alga-psa/billing`.
 */
import type { MarketplaceReconciliationIssueCode } from './reconciliationIssueContracts';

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

function editionUnavailable(feature: string): never {
  throw new MarketplaceInvoiceProtectionError(
    'edition_unavailable',
    `${feature} requires Alga PSA Enterprise Edition.`
  );
}

export function classifyInvoiceProtectionPure(
  _input: InvoiceProtectionClassificationInput
): InvoiceProtectionClassification {
  return { isProtected: false, reason: null, isCancelled: false };
}

export function issueCodeForCorrectionKind(
  _correctionKind: MarketplaceCorrectionIssueKind
): MarketplaceReconciliationIssueCode {
  return editionUnavailable('issueCodeForCorrectionKind');
}

export function protectedPeriodCorrectionDimension(
  _correctionKind: MarketplaceCorrectionIssueKind,
  _protectedInvoiceId: string
): string {
  return editionUnavailable('protectedPeriodCorrectionDimension');
}

export function computeProtectedPeriodCorrectionFingerprint(_params: {
  readonly tenant: string;
  readonly bindingId: string;
  readonly periodStart: Date | string;
  readonly periodEnd: Date | string;
  readonly correctionKind: MarketplaceCorrectionIssueKind;
  readonly protectedInvoiceId: string;
}): string {
  return editionUnavailable('computeProtectedPeriodCorrectionFingerprint');
}

export function buildProtectedPeriodCorrectionDetailsPure(_params: {
  readonly correctionKind: MarketplaceCorrectionIssueKind;
  readonly protectedInvoice: MarketplaceProtectedInvoiceSnapshot;
  readonly originalCharges: readonly MarketplaceOriginalChargeReference[];
  readonly revisionReferences?: readonly MarketplaceProtectedRevisionReference[];
  readonly affectedScope: MarketplaceProtectedPeriodCorrectionDetails['affectedScope'];
  readonly delta: MarketplaceProtectedPeriodDelta;
  readonly sourceEvidence: MarketplaceProtectedPeriodSourceEvidence;
  readonly guidance?: string;
}): MarketplaceProtectedPeriodCorrectionDetails {
  return editionUnavailable('buildProtectedPeriodCorrectionDetailsPure');
}

export function computeMarketplaceBoundInvoiceVersionStampPure(_params: {
  readonly tenant: string;
  readonly invoiceId: string;
  readonly invoiceDraftHeader: Readonly<Record<string, unknown>>;
  readonly items: readonly ComputeBoundItemVersionInput[];
  readonly computedAt?: string;
}): MarketplaceBoundInvoiceVersionStamp {
  return editionUnavailable('computeMarketplaceBoundInvoiceVersionStampPure');
}

export function compareMarketplaceFinalizationVersionExpectationPure(
  _expected: MarketplaceFinalizationVersionExpectation | null | undefined,
  _actual: MarketplaceBoundInvoiceVersionStamp
): {
  readonly matches: boolean;
  readonly driftedDimensions: readonly MarketplaceFinalizationVersionDimension[];
  readonly drifts: readonly MarketplaceFinalizationDriftDetail[];
} {
  return { matches: true, driftedDimensions: [], drifts: [] };
}
