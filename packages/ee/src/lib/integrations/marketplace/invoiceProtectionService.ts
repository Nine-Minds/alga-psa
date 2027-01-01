/**
 * Community Edition inert stubs for marketplace invoice protection,
 * finalization-time version verification, and correction-issue services
 * (plan pl-1c2265e9, slice S11, feature F025).
 *
 * Imports nothing from `ee/` or `@alga-psa/billing`.
 */
import type { Knex } from 'knex';
import type { MarketplaceContractItemBindingRow } from './contractBindingRepository';
import type {
  MarketplaceIssueOpenedTransition,
  MarketplaceIssueOpenedTransitionHook,
} from './reconciliationIssueContracts';
import type {
  MarketplaceReconciliationIssueHistoryRow,
  MarketplaceReconciliationIssueRow,
} from './reconciliationIssueService';
import {
  MarketplaceInvoiceProtectionError,
  type MarketplaceBoundInvoiceVersionStamp,
  type MarketplaceCorrectionIssueKind,
  type MarketplaceFinalizationCheckResult,
  type MarketplaceFinalizationVersionExpectation,
  type MarketplaceOriginalChargeReference,
  type MarketplaceProtectedInvoiceSnapshot,
  type MarketplaceProtectedPeriodCorrectionDetails,
  type MarketplaceProtectedPeriodDelta,
  type MarketplaceProtectedPeriodSourceEvidence,
  type MarketplaceProtectedRevisionReference,
} from './invoiceProtectionContracts';

export interface FindProtectedInvoicesForBindingPeriodInput {
  readonly clientId: string;
  readonly clientContractId: string;
  readonly contractLineId: string;
  readonly serviceId: string;
  readonly configId?: string | null;
  readonly periodStartDate: string;
  readonly periodEndDate: string;
}

export interface ProtectedInvoicePeriodMatch {
  readonly invoice: MarketplaceProtectedInvoiceSnapshot;
  readonly originalCharges: readonly MarketplaceOriginalChargeReference[];
  readonly settledAdjustmentIds: readonly string[];
  readonly revisionReferences: readonly MarketplaceProtectedRevisionReference[];
  readonly totalBilledQuantity: number | null;
  readonly effectiveBilledUnitRateMinorUnits: number | null;
  readonly totalBilledNetAmountMinorUnits: number;
}

export interface RecordProtectedPeriodCorrectionIssueInput {
  readonly binding: MarketplaceContractItemBindingRow;
  readonly clientId: string;
  readonly configId: string | null;
  readonly periodStart: Date | string;
  readonly periodEnd: Date | string;
  readonly correctionKind: MarketplaceCorrectionIssueKind;
  readonly protectedMatch: ProtectedInvoicePeriodMatch;
  readonly delta: MarketplaceProtectedPeriodDelta;
  readonly sourceEvidence: MarketplaceProtectedPeriodSourceEvidence;
  readonly summary?: string;
  readonly guidance?: string;
  readonly occurredAt?: Date | string;
  readonly actor?: string | null;
  readonly onIssueOpenedTransition?: MarketplaceIssueOpenedTransitionHook;
}

export interface RecordProtectedPeriodCorrectionIssueResult {
  readonly issue: MarketplaceReconciliationIssueRow;
  readonly historyEntry: MarketplaceReconciliationIssueHistoryRow | null;
  readonly action: 'opened' | 'reopened' | 'refreshed';
  readonly openedTransition: MarketplaceIssueOpenedTransition | null;
  readonly correctionDetails: MarketplaceProtectedPeriodCorrectionDetails;
}

export interface ComputeInvoiceVersionStampInput {
  readonly invoiceId: string;
  readonly invoice?: Record<string, unknown> | null;
  readonly asOfNow?: Date | string;
}

export interface VerifyInvoiceMarketplaceFinalizationInput {
  readonly invoiceId: string;
  readonly invoice?: Record<string, unknown> | null;
  readonly expectedVersion?: MarketplaceFinalizationVersionExpectation | null;
  readonly asOfNow?: Date | string;
}

export async function findProtectedInvoicesForBindingPeriod(
  _conn: Knex | Knex.Transaction,
  _tenant: string,
  _input: FindProtectedInvoicesForBindingPeriodInput
): Promise<ProtectedInvoicePeriodMatch[]> {
  return [];
}

export async function recordProtectedPeriodCorrectionIssue(
  _conn: Knex | Knex.Transaction,
  _tenant: string,
  _input: RecordProtectedPeriodCorrectionIssueInput
): Promise<RecordProtectedPeriodCorrectionIssueResult> {
  throw new MarketplaceInvoiceProtectionError(
    'edition_unavailable',
    'recordProtectedPeriodCorrectionIssue requires Alga PSA Enterprise Edition.'
  );
}

export async function computeMarketplaceBoundInvoiceVersionStamp(
  _conn: Knex | Knex.Transaction,
  _tenant: string,
  _input: ComputeInvoiceVersionStampInput
): Promise<{
  readonly hasBoundItems: boolean;
  readonly stamp: MarketplaceBoundInvoiceVersionStamp | null;
}> {
  return { hasBoundItems: false, stamp: null };
}

export async function verifyInvoiceMarketplaceFinalization(
  _conn: Knex | Knex.Transaction,
  _tenant: string,
  _input: VerifyInvoiceMarketplaceFinalizationInput
): Promise<MarketplaceFinalizationCheckResult> {
  return {
    ok: true,
    blocked: false,
    hasBoundItems: false,
    conflictCode: null,
    reason: null,
    driftedDimensions: [],
    drifts: [],
    expectedVersion: null,
    actualStamp: null,
  };
}

export async function listProtectedPeriodCorrectionIssues(
  _conn: Knex | Knex.Transaction,
  _tenant: string,
  _filter: {
    readonly bindingId?: string;
    readonly clientId?: string;
    readonly invoiceId?: string;
    readonly status?: 'open' | 'acknowledged' | 'resolved';
  } = {}
): Promise<MarketplaceReconciliationIssueRow[]> {
  return [];
}

export async function findActiveBindingForContractItemScope(
  _conn: Knex | Knex.Transaction,
  _tenant: string,
  _params: {
    readonly clientContractId: string;
    readonly contractLineId: string;
    readonly serviceId: string;
    readonly configId?: string | null;
    readonly asOfDate: string;
  }
): Promise<MarketplaceContractItemBindingRow | null> {
  return null;
}
