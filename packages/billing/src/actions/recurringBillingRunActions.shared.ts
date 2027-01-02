import {
  IRecurringDueSelectionInput,
  IRecurringDueWorkInvoiceCandidate,
  IRecurringRunExecutionWindowIdentity,
  RecurringRunExecutionWindowKind,
  type RecurringInvoiceFailureCode,
} from '@alga-psa/types';
import type { IFixedLineSkip } from '@alga-psa/types';
import type { IExpectedUsagePeriodTotal } from '../lib/billing/usagePeriodTotalIdentity';
import type { IExpectedRecurringPricingSource } from '../lib/billing/recurringPricingIdentity';

/**
 * Structured failure codes the recurring run can expose to the UI as safe,
 * localized remediation. These are the coded billing validations the generation
 * engine produces; everything else stays generic in the UI. Shares the canonical
 * union with the preview payload (`PreviewInvoiceResponse`).
 */
export type HandledRecurringFailureCode = RecurringInvoiceFailureCode;

export type RecurringBillingRunInvoiceFailure = {
  billingCycleId?: string | null;
  executionIdentityKey?: string;
  executionWindowKind?: RecurringRunExecutionWindowKind;
  errorMessage: string;
  /**
   * Safe, known failure code carried across the action boundary so the UI can
   * render localized, actionable guidance instead of the flat error message.
   * Absent for unknown/internal failures, which keep the generic string.
   */
  code?: HandledRecurringFailureCode;
  /** Interpolation values for the localized failure copy (e.g. clientName). */
  params?: Record<string, string>;
};

export type RecurringBillingRunTarget = {
  billingProfileId?: string;
  selectorInput: IRecurringDueSelectionInput;
  executionWindow: IRecurringRunExecutionWindowIdentity;
  billingCycleId?: string | null;
  /**
   * Previewed period-total identities for this target's window. Present only
   * when generation flows from a preview the operator approved; generation
   * then refuses with USAGE_PERIOD_TOTAL_STALE if the stored reports or their
   * pricing changed since the preview. Absent for non-preview and automated
   * runs, which keep the recompute-from-database behavior.
   */
  expectedUsagePeriodTotals?: IExpectedUsagePeriodTotal[];
  /**
   * Previewed recurring revision/catalog sources for this target's window.
   * Present only when generation flows from a preview the operator approved;
   * generation then refuses with RECURRING_PRICING_STALE if a scheduled
   * revision or its inherited catalog price changed since the preview.
   */
  expectedRecurringPricingSources?: IExpectedRecurringPricingSource[];
};

export type RecurringBillingRunGroupedTarget = {
  billingProfileId?: string;
  groupKey: string;
  selectorInputs: IRecurringDueSelectionInput[];
  billingCycleId?: string | null;
  /** Same contract as {@link RecurringBillingRunTarget.expectedUsagePeriodTotals}. */
  expectedUsagePeriodTotals?: IExpectedUsagePeriodTotal[];
  /** Same contract as {@link RecurringBillingRunTarget.expectedRecurringPricingSources}. */
  expectedRecurringPricingSources?: IExpectedRecurringPricingSource[];
};

export type ClientCadenceRecurringRunTarget = RecurringBillingRunTarget & {
  clientId: string;
  clientName: string;
  periodStart: string;
  periodEnd: string;
  isEarly: boolean;
};

export type RecurringBillingRunResult = {
  runId: string;
  selectionKey: string;
  retryKey: string;
  invoicesCreated: number;
  failedCount: number;
  failures: RecurringBillingRunInvoiceFailure[];
  /** Fixed lines the run did not charge because their repaired settings start later. */
  fixedLineSkips?: IFixedLineSkip[];
};

export function mapClientCadenceInvoiceCandidatesToRecurringRunTargets(
  invoiceCandidates: IRecurringDueWorkInvoiceCandidate[],
): ClientCadenceRecurringRunTarget[] {
  const resolveSharedBillingCycleId = (
    candidate: IRecurringDueWorkInvoiceCandidate,
  ): string | null => {
    // Prepaid Block issuances never carry a billing cycle (see prepaidBlockDueWork.ts);
    // they must not veto the cycle shared by the window's other members.
    const cycleMembers = candidate.members.filter((member) => member.chargeType !== 'PrepaidBlock' || Boolean(member.billingCycleId));
    const billingCycleIds = new Set(
      cycleMembers
        .map((member) => member.billingCycleId)
        .filter((billingCycleId): billingCycleId is string => Boolean(billingCycleId)),
    );

    if (billingCycleIds.size !== 1 || cycleMembers.some((member) => !member.billingCycleId)) {
      return null;
    }

    return Array.from(billingCycleIds)[0] ?? null;
  };

  return invoiceCandidates
    .filter(
      (candidate) =>
        candidate.canGenerate &&
        candidate.cadenceOwners.length === 1 &&
        candidate.cadenceOwners[0] === 'client' &&
        Boolean(candidate.members[0]?.executionWindow?.identityKey) &&
        Boolean(candidate.members[0]?.selectorInput),
    )
    .map((candidate) => ({
      executionWindow: candidate.members[0]!.executionWindow,
      selectorInput: candidate.members[0]!.selectorInput,
      billingCycleId: resolveSharedBillingCycleId(candidate),
      clientId: candidate.clientId,
      clientName: candidate.clientName ?? 'Unknown client',
      periodStart: candidate.windowStart,
      periodEnd: candidate.windowEnd,
      isEarly: candidate.members.some((member) => member.isEarly),
    }))
    .sort((left, right) => {
      if (left.periodStart !== right.periodStart) {
        return left.periodStart.localeCompare(right.periodStart);
      }
      return left.executionWindow.identityKey.localeCompare(right.executionWindow.identityKey);
    });
}
