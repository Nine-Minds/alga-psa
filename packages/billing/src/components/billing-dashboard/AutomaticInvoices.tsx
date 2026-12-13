'use client'

import React, { useState, useEffect, useRef } from 'react';
import { useRouter } from 'next/navigation';
import { UsagePeriodTotalQuickEntry } from './UsagePeriodTotalQuickEntry';
import { toPlainDate } from '@alga-psa/core';
import { Button } from '@alga-psa/ui/components/Button';
import { Badge } from '@alga-psa/ui/components/Badge';
import { BillingProfilePicker } from '@alga-psa/ui/components/BillingProfilePicker';
import { getClientBillingProfilesForBilling } from '@alga-psa/billing/actions/billingProfileActions';
import { Input } from '@alga-psa/ui/components/Input';
import { SearchInput } from '@alga-psa/ui/components/SearchInput';
import { DataTable } from '@alga-psa/ui/components/DataTable';
import ClientNameCell from '@alga-psa/ui/components/ClientNameCell';
import { Checkbox } from '@alga-psa/ui/components/Checkbox';
import { DateRangePicker, DateRange } from '@alga-psa/ui/components/DateRangePicker';
import { Alert, AlertDescription } from '@alga-psa/ui/components/Alert';
import { AlertTriangle, X, MoreVertical, Eye, ChevronRight, ChevronDown, Check, Link2, Clock, Hourglass, Wrench, FileText, Filter } from 'lucide-react';
import type {
  IExpectedRecurringPricingSource,
  InvoiceBillingEmailWarning,
  IExpectedUsagePeriodTotal,
  IRecurringDueSelectionInput,
  IRecurringDueWorkInvoiceCandidate,
  IRecurringDueWorkMaterializationGap,
  ILateHourlyTimeNotice,
} from '@alga-psa/types';
import {
  getPurchaseOrderOverageForSelectionInput,
  previewGroupedInvoicesForSelectionInputs,
  type RecurringGroupedPreviewResponse,
} from '@alga-psa/billing/actions/invoiceGeneration';
import {
  generateCalendarMonthEndCloseInvoices,
  generateGroupedInvoicesAsRecurringBillingRun,
  generateInvoicesAsRecurringBillingRun,
  type RecurringBillingRunInvoiceFailure,
} from '@alga-psa/billing/actions/recurringBillingRunActions';
import {
  repairAllRecurringServicePeriodsForTenant,
  skipRecurringServicePeriod,
} from '@alga-psa/billing/actions/recurringServicePeriodActions';
import { upsertUsagePeriodTotal } from '@alga-psa/billing/actions/usagePeriodTotalActions';
import { WasmInvoiceViewModel, type PreviewInvoiceResponse, type IUsageServicePeriodStatus, type RecurringInvoiceFailureCode } from '@alga-psa/types';
import {
  getRecurringInvoiceHistoryPaginated,
  reverseRecurringInvoice,
  hardDeleteRecurringInvoice,
  type RecurringInvoiceHistoryRow,
} from '@alga-psa/billing/actions/billingCycleActions';
import {
  getAvailableRecurringDueWork,
  getLateApprovedHourlyTime,
  type BillingPeriodDateRange,
} from '@alga-psa/billing/actions/billingAndTax';
import { LateHourlyTimeNotices } from './LateHourlyTimeNotices';
import { Dialog, DialogContent, DialogDescription } from '@alga-psa/ui/components/Dialog';
import { Popover, PopoverContent, PopoverTrigger } from '@alga-psa/ui/components/Popover';
import { Switch } from '@alga-psa/ui/components/Switch';
import { useCurrencyFormat } from '@alga-psa/ui/lib';
import { useFormatters, useTranslation } from '@alga-psa/ui/lib/i18n/client';
import {
  getErrorMessage,
  isActionMessageError,
  isActionPermissionError,
} from '@alga-psa/ui/lib/errorHandling';
import {
  translateManualInvoiceFailure,
  type ManualInvoiceTranslation,
} from './manualInvoiceErrorTranslation';
// Added imports for DropdownMenu
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  // DropdownMenuLabel, // Removed - not exported/needed
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@alga-psa/ui/components/DropdownMenu";
// Use ConfirmationDialog instead of AlertDialog
import { ConfirmationDialog } from '@alga-psa/ui/components/ConfirmationDialog'; // Corrected import
import { Skeleton } from '@alga-psa/ui/components/Skeleton';
import { useRangeSelection } from '@alga-psa/ui/hooks';
import { parseRecurringServicePeriodScheduleKey } from '@alga-psa/shared/billingClients/recurringServicePeriodKeys';

interface AutomaticInvoicesProps {
  onGenerateSuccess: () => void;
  onRefreshNeeded?: () => void;
  refreshTrigger?: number;
}

const isReturnedActionError = (result: unknown) => (
  isActionMessageError(result) || isActionPermissionError(result)
);

/**
 * Renders a recurring-run invoice failure as localized, actionable guidance when it
 * carries a known structured code (e.g. NO_BILLING_EMAIL), and as the generic error
 * string otherwise. Never leaks stacks, SQL, or raw exception text to the user.
 */
function localizeRecurringFailure(
  t: ManualInvoiceTranslation,
  failure: RecurringBillingRunInvoiceFailure,
): string {
  return translateManualInvoiceFailure(t, {
    code: failure.code,
    params: failure.params,
    message: failure.errorMessage,
  });
}

/**
 * Same contract as {@link localizeRecurringFailure} for the preview failure
 * payload, which carries the same structured code/params across the boundary.
 */
function localizePreviewFailure(
  t: ManualInvoiceTranslation,
  failure: Extract<PreviewInvoiceResponse | RecurringGroupedPreviewResponse, { success: false }>,
): string {
  return translateManualInvoiceFailure(t, {
    code: failure.code,
    params: failure.params,
    message: failure.error,
  });
}

/**
 * A recurring-run failure that requires an explicit omission acknowledgement:
 * the window has billable charges, but one or more usage services are
 * unreported and would be left off the invoice. The confirm control re-runs
 * the same generation with `acknowledgeUnreportedUsage`; the omitted services
 * stay billable once their usage is reported.
 */
function isUnreportedUsageAckRequiredFailure(
  failure: RecurringBillingRunInvoiceFailure,
): boolean {
  return failure.code === 'USAGE_RECORDS_MISSING' && failure.params?.acknowledgeRequired === 'true';
}

// Placeholder for a DataTable while its (independent) section data loads, so the
// rest of the screen can render immediately instead of waiting behind one spinner.
function BillingTableSkeleton({ rows = 5, columns = 5 }: { rows?: number; columns?: number }) {
  return (
    <div className="w-full" data-testid="billing-table-skeleton" aria-hidden="true">
      <div className="flex items-center gap-4 border-b border-[rgb(var(--color-border-200))] py-3">
        {Array.from({ length: columns }).map((_, columnIndex) => (
          <Skeleton key={`billing-skeleton-head-${columnIndex}`} className="h-4 flex-1" />
        ))}
      </div>
      <div className="divide-y divide-[rgb(var(--color-border-100))]">
        {Array.from({ length: rows }).map((_, rowIndex) => (
          <div key={`billing-skeleton-row-${rowIndex}`} className="flex items-center gap-4 py-4">
            {Array.from({ length: columns }).map((_, columnIndex) => (
              <Skeleton key={`billing-skeleton-cell-${rowIndex}-${columnIndex}`} className="h-4 flex-1" />
            ))}
          </div>
        ))}
      </div>
    </div>
  );
}

type AutomaticInvoiceGroupLabelKey = 'ready' | 'canCombine' | 'separate' | 'blocked' | 'notReady' | 'upcoming';
type AutomaticInvoiceErrorOperation = 'finalize' | 'delete' | 'reverse';
type AutomaticInvoiceIncompatibilityReasonKey =
  | 'invoiceWindowDiffers'
  | 'clientDiffers'
  | 'poScopeDiffers'
  | 'currencyDiffers'
  | 'taxTreatmentDiffers'
  | 'exportShapeDiffers'
  | 'billingProfileDiffers';

type ReadyPeriod = IRecurringDueWorkInvoiceCandidate;

type InvoicedPeriod = RecurringInvoiceHistoryRow;

interface RecurringInvoiceParentGroup {
  parentSummary: {
    parentGroupKey: string;
    parentSelectionKey: string;
    candidateKey: string;
    clientName: string | null;
    windowLabel: string;
    servicePeriodLabel: string;
    childCount: number;
    aggregateAmountCents: number | null;
    isCombinable: boolean;
    combinabilitySummaryKey: AutomaticInvoiceGroupLabelKey;
    incompatibilityReasons: AutomaticInvoiceIncompatibilityReasonKey[];
    canGenerate: boolean;
    noBillableActivity: boolean;
    blockedReason: string | null;
    notYetDue: boolean;
    availableOnDate: string | null;
  };
  childExecutionRows: ReadyPeriod['members'];
  candidate: ReadyPeriod;
}

type RecurringSelectionGroup = {
  billingProfileId?: string;
  expectedUsagePeriodTotals?: IExpectedUsagePeriodTotal[];
  expectedRecurringPricingSources?: IExpectedRecurringPricingSource[];
  groupKey: string;
  selectorInputs: IRecurringDueSelectionInput[];
  billingCycleId: string | null;
};

const AUTOMATIC_INVOICE_GROUP_LABELS: Record<AutomaticInvoiceGroupLabelKey, string> = {
  ready: 'Ready to invoice',
  canCombine: 'Can combine into 1 invoice',
  separate: 'Must invoice separately',
  blocked: 'Contains blocked items',
  notReady: 'Not ready to invoice',
  upcoming: 'Not yet due',
};

const AUTOMATIC_INVOICE_ERROR_TITLE_KEYS: Record<AutomaticInvoiceErrorOperation, string> = {
  finalize: 'automaticInvoices.errors.titleFinalize',
  delete: 'automaticInvoices.errors.titleDelete',
  reverse: 'automaticInvoices.errors.titleReverse',
};

const getParentGroupSummary = ({
  isCombinable,
  canGenerate,
  notYetDue,
  incompatibilityReasons,
  childCount,
}: {
  isCombinable: boolean;
  canGenerate: boolean;
  notYetDue: boolean;
  incompatibilityReasons: AutomaticInvoiceIncompatibilityReasonKey[];
  childCount: number;
}): {
  labelKey: AutomaticInvoiceGroupLabelKey;
  className: string;
} => {
  if (isCombinable) {
    return {
      labelKey: childCount > 1 ? 'canCombine' : 'ready',
      className: 'border-border/70 text-foreground',
    };
  }

  // A period that simply hasn't reached its invoice window yet is "upcoming",
  // not blocked — keep it visually neutral so it doesn't read like an error.
  if (notYetDue) {
    return {
      labelKey: 'upcoming',
      className: 'border-border/60 text-muted-foreground',
    };
  }

  if (incompatibilityReasons.length > 0) {
    return {
      labelKey: 'separate',
      className: 'border-warning/40 text-warning',
    };
  }

  if (!canGenerate) {
    return {
      labelKey: childCount > 1 ? 'blocked' : 'notReady',
      className: 'border-border/60 text-muted-foreground',
    };
  }

  return {
    labelKey: 'separate',
    className: 'border-warning/40 text-warning',
  };
};

// Each parent row groups due obligations by client and invoice window. Child obligations remain the atomic execution units.
const buildRecurringInvoiceParentGroups = (candidates: ReadyPeriod[]): RecurringInvoiceParentGroup[] =>
  candidates.map((rawCandidate) => {
    // An execution identity must appear exactly once: duplicated members (e.g.
    // an upstream join fan-out) would render identical child rows/DOM ids and
    // submit the same identity twice on preview/generation.
    const dedupedMembers = rawCandidate.members.filter((member, index, allMembers) =>
      allMembers.findIndex((other) => other.executionIdentityKey === member.executionIdentityKey) === index,
    );
    const candidate: ReadyPeriod = dedupedMembers.length === rawCandidate.members.length
      ? rawCandidate
      : { ...rawCandidate, members: dedupedMembers, memberCount: dedupedMembers.length };
    const memberAmounts = candidate.members
      .map((member) => (member as { amountCents?: number | null }).amountCents)
      .filter((amount): amount is number => typeof amount === 'number' && Number.isFinite(amount));
    const aggregateAmountCents =
      memberAmounts.length > 0 && memberAmounts.length === candidate.members.length
        ? memberAmounts.reduce((sum, amount) => sum + amount, 0)
        : null;
    const incompatibilityReasons = resolveIncompatibilityReasons(candidate);
    const isCombinable = candidate.canGenerate && incompatibilityReasons.length === 0;
    const notYetDue = candidate.notYetDue === true;
    const noBillableActivity = candidate.noBillableActivity === true;
    const parentGroupSummary = getParentGroupSummary({
      isCombinable,
      canGenerate: candidate.canGenerate,
      notYetDue,
      incompatibilityReasons,
      childCount: candidate.memberCount,
    });

    return {
      parentSummary: {
      parentGroupKey: `parent-group:${candidate.clientId}:${candidate.windowStart}:${candidate.windowEnd}`,
      parentSelectionKey: `parent-selection:${candidate.candidateKey}`,
      candidateKey: candidate.candidateKey,
      clientName: candidate.clientName ?? null,
      windowLabel: candidate.windowLabel,
      servicePeriodLabel: candidate.servicePeriodLabel,
      childCount: candidate.memberCount,
      aggregateAmountCents,
      isCombinable,
      combinabilitySummaryKey: parentGroupSummary.labelKey,
      incompatibilityReasons,
      canGenerate: candidate.canGenerate,
      noBillableActivity,
      blockedReason: candidate.blockedReason ?? null,
      notYetDue,
      availableOnDate: candidate.availableOnDate ?? null,
    },
    childExecutionRows: candidate.members,
    candidate,
    };
  });

// Convert DateRange to API format using YYYY-MM-DD to avoid timezone drift
const buildDateRangeFilter = (range: DateRange): BillingPeriodDateRange | undefined => {
  if (!range.from && !range.to) {
    return undefined;
  }

  // Use YYYY-MM-DD format for date-only comparisons (avoids timezone issues)
  const formatDate = (date: Date): string => {
    const year = date.getFullYear();
    const month = String(date.getMonth() + 1).padStart(2, '0');
    const day = String(date.getDate()).padStart(2, '0');
    return `${year}-${month}-${day}`;
  };

  const from = range.from ? formatDate(range.from) : undefined;
  const to = range.to ? formatDate(range.to) : undefined;

  return { from, to };
};

const getTodayDate = (): Date => {
  const today = new Date();
  return new Date(today.getFullYear(), today.getMonth(), today.getDate());
};

const buildServicePeriodRepairHref = (scheduleKey: string) =>
  `/msp/billing?tab=service-periods&scheduleKey=${encodeURIComponent(scheduleKey)}`;

// Usage Tracking deep link with optional filter prefills so "Record Usage"
// lands on the affected client/service — and the affected service period —
// instead of All Clients / All Services with no period context.
const buildUsageTrackingHref = (
  input: {
    clientId?: string | null;
    serviceId?: string | null;
    contractLineId?: string | null;
    configId?: string | null;
    periodStart?: string | null;
    periodEnd?: string | null;
  } = {},
) => {
  const params = new URLSearchParams({ tab: 'usage-tracking' });
  if (input.clientId) {
    params.set('clientId', input.clientId);
  }
  if (input.serviceId) {
    params.set('serviceId', input.serviceId);
  }
  if (input.contractLineId) params.set('contractLineId', input.contractLineId);
  if (input.configId) params.set('configId', input.configId);
  params.set('returnToPreview', '1');
  if (input.periodStart) {
    params.set('periodStart', input.periodStart.slice(0, 10));
  }
  if (input.periodEnd) {
    // Usage Tracking filters are half-open; billing diagnostics expose an inclusive last day.
    params.set('periodEnd', toPlainDate(input.periodEnd.slice(0, 10)).add({days: 1}).toString());
  }
  return `/msp/billing?${params.toString()}`;
};

const AUTOMATIC_INVOICES_CLIENT_FILTER_QUERY_PARAM = 'automaticClientFilter';

const readAutomaticInvoicesClientFilterFromLocation = (): string => {
  if (typeof window === 'undefined') {
    return '';
  }

  return new URLSearchParams(window.location.search).get(AUTOMATIC_INVOICES_CLIENT_FILTER_QUERY_PARAM) ?? '';
};

const buildReviewApprovalsHref = (input: {
  clientId: string;
  windowStart: string;
  windowEnd: string;
}) =>
  `/msp/time-sheet-approvals?clientId=${encodeURIComponent(input.clientId)}&windowStart=${encodeURIComponent(input.windowStart)}&windowEnd=${encodeURIComponent(input.windowEnd)}`;

const isInvoiceDraftStatus = (status: string | null | undefined): boolean =>
  (status ?? '').toLowerCase() === 'draft';

const formatCadenceSourceBadge = (
  cadenceSource: string | null | undefined,
): {
  label: string;
  labelKey?: string;
  labelValues?: Record<string, string>;
  variant: 'outline' | 'secondary';
} => {
  switch (cadenceSource) {
    case 'contract_anniversary':
      return {
        label: 'Contract anniversary',
        labelKey: 'automaticInvoices.history.badges.contractAnniversary',
        variant: 'outline',
      };
    case 'client_schedule':
      return {
        label: 'Client schedule',
        labelKey: 'automaticInvoices.history.badges.clientSchedule',
        variant: 'outline',
      };
    default:
      const source = cadenceSource?.trim() ? cadenceSource : 'missing';
      return {
        label: `Unknown cadence source (${source})`,
        labelKey: 'automaticInvoices.history.badges.unknownCadenceSource',
        labelValues: { source },
        variant: 'secondary',
      };
  }
};

const parseNonContractSelectionFromScheduleKey = (scheduleKey: string | null | undefined): {
  chargeType: 'time' | 'usage';
  recordId: string;
} | null => {
  if (!scheduleKey) {
    return null;
  }

  const match = scheduleKey.match(/:(?:unresolved|non_contract):(time|usage):([^:]+)$/);
  if (!match?.[1] || !match?.[2]) {
    return null;
  }

  return {
    chargeType: match[1] as 'time' | 'usage',
    recordId: match[2],
  };
};

const getRecurringAssignmentContext = (member: IRecurringDueWorkInvoiceCandidate['members'][number]): string | null => {
  if (member.attribution?.label?.trim()) {
    return member.attribution.label.trim();
  }

  const nonContractSelection = parseNonContractSelectionFromScheduleKey(member.scheduleKey ?? null);
  if (nonContractSelection) {
    return nonContractSelection.chargeType === 'time'
      ? 'Unresolved time entry'
      : 'Unresolved usage record';
  }

  if (member.contractLineId?.trim()) {
    return 'Assigned contract line';
  }

  const scheduleKey = member.scheduleKey?.trim();
  if (scheduleKey) {
    if (parseRecurringServicePeriodScheduleKey(scheduleKey)?.obligationId) {
      return 'Assigned contract line';
    }
  }

  return member.executionIdentityKey?.trim()
    ? 'Assigned work item'
    : null;
};

const normalizeScopeValue = (value: string | null | undefined): string => {
  const normalized = value?.trim();
  return normalized && normalized.length > 0 ? normalized : '__none__';
};

const AUTOMATIC_INVOICE_INCOMPATIBILITY_LABELS: Record<AutomaticInvoiceIncompatibilityReasonKey, string> = {
  invoiceWindowDiffers: 'Invoice window differs',
  clientDiffers: 'Client differs',
  poScopeDiffers: 'PO scope differs',
  currencyDiffers: 'Currency differs',
  taxTreatmentDiffers: 'Tax treatment differs',
  exportShapeDiffers: 'Export shape differs',
  billingProfileDiffers: 'Invoice profile differs',
};

const resolveIncompatibilityReasons = (candidate: ReadyPeriod): AutomaticInvoiceIncompatibilityReasonKey[] => {
  const eligibleMembers = candidate.members.filter((member) => member.canGenerate);
  const members = eligibleMembers.length > 0 ? eligibleMembers : candidate.members;
  if (members.length <= 1) {
    return [];
  }

  const reasons: AutomaticInvoiceIncompatibilityReasonKey[] = [];
  const uniqueWindows = new Set(
    members.map((member) =>
      `${normalizeScopeValue(member.invoiceWindowStart)}:${normalizeScopeValue(member.invoiceWindowEnd)}`,
    ),
  );
  const uniqueClients = new Set(members.map((member) => normalizeScopeValue(member.clientId)));
  const uniqueCurrencies = new Set(members.map((member) => normalizeScopeValue(member.currencyCode)));
  const uniquePoScopes = new Set(members.map((member) => normalizeScopeValue(member.purchaseOrderScopeKey)));
  const uniqueTaxSources = new Set(members.map((member) => normalizeScopeValue(member.taxSource)));
  const uniqueExportShapes = new Set(members.map((member) => normalizeScopeValue(member.exportShapeKey)));
  // Lines that land on different invoice profiles (a bills-separately profile
  // vs. the default one) are different invoices with different payment terms.
  const uniqueInvoiceProfiles = new Set(
    members.flatMap((member) => (member.invoiceBillingProfileId ? [member.invoiceBillingProfileId] : [])),
  );

  if (uniqueWindows.size > 1) {
    reasons.push('invoiceWindowDiffers');
  }
  if (uniqueClients.size > 1) {
    reasons.push('clientDiffers');
  }
  if (uniquePoScopes.size > 1) {
    reasons.push('poScopeDiffers');
  }
  if (uniqueCurrencies.size > 1) {
    reasons.push('currencyDiffers');
  }
  if (uniqueTaxSources.size > 1) {
    reasons.push('taxTreatmentDiffers');
  }
  if (uniqueExportShapes.size > 1) {
    reasons.push('exportShapeDiffers');
  }
  if (uniqueInvoiceProfiles.size > 1) {
    reasons.push('billingProfileDiffers');
  }

  return reasons;
};

// --- Pro-grid presentation helpers --------------------------------------------
// Each obligation is tagged by how its amount is determined. Colors come from the
// brand palette (primary = purple, secondary = cyan, accent = orange) plus the
// semantic warning token; the family also tells the user whether the dollar
// figure is known up front (Fixed) or only finalized at generation.
type RecurringChargeTypeKey = 'Fixed' | 'Hourly' | 'Usage' | 'Bucket' | 'PrepaidBlock';

const CHARGE_TAG_META: Record<RecurringChargeTypeKey, {
  labelKey: string;
  default: string;
  className: string;
  /** Fixed lines have a known amount before generation; the rest are computed at run time. */
  knownUpFront: boolean;
}> = {
  Fixed: {
    labelKey: 'automaticInvoices.chargeTags.fixed',
    default: 'FIX',
    className: 'border-primary-200 bg-primary-50 text-primary-700',
    knownUpFront: true,
  },
  Hourly: {
    labelKey: 'automaticInvoices.chargeTags.hourly',
    default: 'T&M',
    className: 'border-accent-200 bg-accent-50 text-accent-700',
    knownUpFront: false,
  },
  Usage: {
    labelKey: 'automaticInvoices.chargeTags.usage',
    default: 'USE',
    className: 'border-secondary-200 bg-secondary-50 text-secondary-700',
    knownUpFront: false,
  },
  Bucket: {
    labelKey: 'automaticInvoices.chargeTags.bucket',
    default: 'BKT',
    className: 'border-warning/40 bg-warning/10 text-warning',
    knownUpFront: false,
  },
  PrepaidBlock: {
    labelKey: 'automaticInvoices.chargeTags.prepaidBlock',
    default: 'PRE',
    className: 'border-success/30 bg-success/10 text-success',
    // block_price is stored on the line config, so the amount is known before generation.
    knownUpFront: true,
  },
};

// Full names for the charge-tag tooltips (terse codes show in the column).
const CHARGE_TAG_FULL_NAME: Record<RecurringChargeTypeKey, string> = {
  Fixed: 'Fixed fee',
  Hourly: 'Time & materials',
  Usage: 'Usage-based',
  Bucket: 'Bucket / retainer',
  PrepaidBlock: 'Prepaid block',
};

const isRecurringChargeTypeKey = (value: unknown): value is RecurringChargeTypeKey =>
  value === 'Fixed' || value === 'Hourly' || value === 'Usage' || value === 'Bucket' || value === 'PrepaidBlock';

// Status of a parent group, derived from its combinability summary plus the
// not-yet-due / no-billable-activity / blocked flags. Drives the pill in the Status column.
type AutomaticInvoiceStatusKey = 'ready' | 'combine' | 'separate' | 'notYetDue' | 'noBillableActivity' | 'approval' | 'blocked';

const STATUS_PILL_META: Record<AutomaticInvoiceStatusKey, {
  labelKey: string;
  default: string;
  className: string;
}> = {
  ready: {
    labelKey: 'automaticInvoices.status.ready',
    default: 'Ready',
    className: 'border-success/30 bg-success/10 text-success',
  },
  combine: {
    labelKey: 'automaticInvoices.status.combine',
    default: 'Combine',
    className: 'border-primary-200 bg-primary-50 text-primary-700',
  },
  separate: {
    labelKey: 'automaticInvoices.status.separate',
    default: 'Separate',
    className: 'border-warning/40 bg-warning/10 text-warning',
  },
  notYetDue: {
    labelKey: 'automaticInvoices.status.notYetDue',
    default: 'Not yet due',
    className: 'border-border bg-muted text-muted-foreground',
  },
  noBillableActivity: {
    labelKey: 'automaticInvoices.status.noBillableActivity',
    default: 'No billable activity',
    className: 'border-border bg-muted text-muted-foreground',
  },
  approval: {
    labelKey: 'automaticInvoices.status.approval',
    default: 'Approval',
    className: 'border-accent-200 bg-accent-50 text-accent-700',
  },
  blocked: {
    labelKey: 'automaticInvoices.status.blocked',
    default: 'Blocked',
    className: 'border-border bg-muted text-muted-foreground',
  },
};

const resolveStatusKey = (summary: {
  isCombinable: boolean;
  canGenerate: boolean;
  notYetDue: boolean;
  noBillableActivity: boolean;
  combinabilitySummaryKey: AutomaticInvoiceGroupLabelKey;
  approvalBlockedEntryCount: number;
}): AutomaticInvoiceStatusKey => {
  if (summary.approvalBlockedEntryCount > 0) {
    return 'approval';
  }
  if (summary.notYetDue) {
    return 'notYetDue';
  }
  if (summary.noBillableActivity) {
    return 'noBillableActivity';
  }
  switch (summary.combinabilitySummaryKey) {
    case 'ready':
      return 'ready';
    case 'canCombine':
      return 'combine';
    case 'separate':
      return 'separate';
    case 'blocked':
    case 'notReady':
    default:
      return summary.isCombinable ? 'ready' : 'blocked';
  }
};

// Saved views shown as the segmented control above the grid. Each is a pure
// predicate over the already-loaded page of candidates, so view counts and chips
// still apply only to the loaded page (server pagination still applies). The
// client filter is different: it runs on the server before pagination.
type AutomaticInvoiceViewKey = 'all' | 'ready' | 'combinable' | 'attention' | 'notYetDue';

const matchesAutomaticInvoiceView = (
  view: AutomaticInvoiceViewKey,
  summary: RecurringInvoiceParentGroup['parentSummary'],
): boolean => {
  switch (view) {
    case 'all':
      return true;
    case 'ready':
      return summary.isCombinable && summary.canGenerate && !summary.noBillableActivity;
    case 'combinable':
      return summary.isCombinable && !summary.noBillableActivity && summary.childCount > 1;
    case 'attention':
      // "Needs attention" = a problem or empty window that needs action,
      // excluding the benign not-yet-due state. Approval-blocked work
      // is surfaced in its own panel and is filtered out of readyParentGroups.
      return !summary.notYetDue && (!summary.canGenerate || summary.incompatibilityReasons.length > 0 || summary.noBillableActivity);
    case 'notYetDue':
      return summary.notYetDue;
    default:
      return true;
  }
};

const AutomaticInvoices: React.FC<AutomaticInvoicesProps> = ({ onGenerateSuccess, onRefreshNeeded, refreshTrigger = 0 }) => {
  const { t } = useTranslation('msp/invoicing');
  const { formatDate } = useFormatters();
  const { money } = useCurrencyFormat();
  const router = useRouter();
  const [selectedBillingProfiles, setSelectedBillingProfiles] = useState<Record<string, string | undefined>>({});
  const translateAssignmentContext = (contextValue: string | null): string | null => {
    if (!contextValue) {
      return null;
    }

    switch (contextValue) {
      case 'Unresolved time entry':
        return t('automaticInvoices.executionRows.assignmentContext.unresolvedTimeEntry', {
          defaultValue: 'Unresolved time entry',
        });
      case 'Unresolved usage record':
        return t('automaticInvoices.executionRows.assignmentContext.unresolvedUsageRecord', {
          defaultValue: 'Unresolved usage record',
        });
      case 'Assigned contract line':
        return t('automaticInvoices.executionRows.assignmentContext.assignedContractLine', {
          defaultValue: 'Assigned contract line',
        });
      case 'Assigned work item':
        return t('automaticInvoices.executionRows.assignmentContext.assignedWorkItem', {
          defaultValue: 'Assigned work item',
        });
      case 'Unresolved work':
        return t('automaticInvoices.executionRows.assignmentContext.unresolvedWork', {
          defaultValue: 'Unresolved work',
        });
      default:
        return contextValue;
    }
  };
  const formatBlockedReason = (reason: string | null | undefined): string | null => {
    if (!reason) {
      return null;
    }

    const approvalBlockMatch = reason.match(/^Blocked until approval:\s+(\d+)\s+unapproved\s+(entry|entries)\.$/i);
    if (approvalBlockMatch?.[1]) {
      return t('automaticInvoices.executionRows.blockedUntilApproval', {
        count: Number(approvalBlockMatch[1]),
        defaultValue: reason,
      });
    }

    return reason;
  };
  const formatCadenceSourceText = (cadenceSource: string | null | undefined): string => {
    const badge = formatCadenceSourceBadge(cadenceSource);
    return badge.labelKey
      ? t(badge.labelKey, {
        ...badge.labelValues,
        defaultValue: badge.label,
      })
      : badge.label;
  };
  const formatPoLabel = (poNumber: string | null | undefined): string =>
    poNumber
      ? t('automaticInvoices.dialogs.poOverage.poNumber', {
        number: poNumber,
        defaultValue: `PO ${poNumber}`,
      })
      : t('purchaseOrder.labels.short', { defaultValue: 'PO' });
  // Drawer removed: client details quick view no longer used here
  const [selectedTargets, setSelectedTargets] = useState<Set<string>>(new Set());
  const [expandedParentGroups, setExpandedParentGroups] = useState<Set<string>>(new Set());
  const [activeView, setActiveView] = useState<AutomaticInvoiceViewKey>('all');
  const [chargeFilter, setChargeFilter] = useState<RecurringChargeTypeKey | ''>('');
  const [currencyFilter, setCurrencyFilter] = useState<string>('');
  const [windowOpenOnly, setWindowOpenOnly] = useState<boolean>(false);
  const [isGenerating, setIsGenerating] = useState(false);
  const [isReversing, setIsReversing] = useState(false);
  const [errors, setErrors] = useState<{[key: string]: string}>({});
  const [errorOperation, setErrorOperation] = useState<AutomaticInvoiceErrorOperation>('finalize');
  const [clientFilter, setClientFilter] = useState<string>(() => readAutomaticInvoicesClientFilterFromLocation());

  // Date range filter state (pending = user selection, applied = active filter)
  const [pendingDateRange, setPendingDateRange] = useState<DateRange>(() => ({
    from: undefined,
    to: getTodayDate(),
  }));
  const [appliedDateRange, setAppliedDateRange] = useState<DateRange>(() => ({
    from: undefined,
    to: getTodayDate(),
  }));
  const [invoicedPeriods, setInvoicedPeriods] = useState<InvoicedPeriod[]>([]);
  const [invoicedCurrentPage, setInvoicedCurrentPage] = useState(1);
  const [invoicedPageSize, setInvoicedPageSize] = useState(10);
  const [totalInvoicedPeriods, setTotalInvoicedPeriods] = useState(0);
  const [invoicedSearchTerm, setInvoicedSearchTerm] = useState('');
  const [debouncedInvoicedSearchTerm, setDebouncedInvoicedSearchTerm] = useState('');
  // Trimmed, debounced copy of clientFilter that drives the server fetch. Seeded
  // from the same URL value so a deep link fetches filtered results first time.
  const [debouncedClientFilter, setDebouncedClientFilter] = useState<string>(
    () => readAutomaticInvoicesClientFilterFromLocation().trim(),
  );
  const debouncedClientFilterRef = useRef(debouncedClientFilter);
  debouncedClientFilterRef.current = debouncedClientFilter;
  const [currentReadyPage, setCurrentReadyPage] = useState(1);
  const [isInvoicedLoading, setIsInvoicedLoading] = useState(true);
  const [isPeriodsLoading, setIsPeriodsLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [isRepairingAll, setIsRepairingAll] = useState(false);
  const [repairAllMessage, setRepairAllMessage] = useState<string | null>(null);
  const [showReverseDialog, setShowReverseDialog] = useState(false);
  const [selectedCycleToReverse, setSelectedCycleToReverse] = useState<{
    invoiceId: string;
    billingCycleId: string | null;
    hasBillingCycleBridge: boolean;
    client: string;
    servicePeriodLabel: string;
    cadenceSource: string | null | undefined;
  } | null>(null);
  // State to hold preview data and the canonical selector metadata used to generate it.
  const [previewState, setPreviewState] = useState<{    previews: Array<{
      previewGroupKey: string;
      billingProfileId?: string;
      data: WasmInvoiceViewModel;
      selectorInputs: IRecurringDueSelectionInput[];
      usageServicePeriodStatuses?: IUsageServicePeriodStatus[];
      expectedUsagePeriodTotals?: IExpectedUsagePeriodTotal[];
      expectedRecurringPricingSources?: IExpectedRecurringPricingSource[];
      billingEmailWarning?: InvoiceBillingEmailWarning;
    }>;
    invoiceCount: number;
    billingCycleId: string | null;
    executionIdentityKey: string | null;
    selectorInput: IRecurringDueSelectionInput | null;
    /**
     * Previewed period-total identities for the single-selection generate
     * path. Handed to generation so finalization refuses (stale preview)
     * when a report or its pricing changed after this preview was shown.
     */
    expectedUsagePeriodTotals?: IExpectedUsagePeriodTotal[] | null;
    expectedRecurringPricingSources?: IExpectedRecurringPricingSource[] | null;
  }>({ previews: [], invoiceCount: 0, billingCycleId: null, executionIdentityKey: null, selectorInput: null, expectedUsagePeriodTotals: null, expectedRecurringPricingSources: null });
  // Structured code of the last preview failure; drives actionable remediation
  // (e.g. USAGE_RECORDS_MISSING links to Usage Tracking for the period).
  const [previewFailureCode, setPreviewFailureCode] = useState<RecurringInvoiceFailureCode | null>(null);
  // Prefill context for the failure's remediation route: the previewed
  // selection's client and the failure's affected services (when the coded
  // params name exactly one, Usage Tracking can preselect it).
  const [previewFailureUsageRoute, setPreviewFailureUsageRoute] = useState<{
    clientId: string | null;
    serviceId: string | null;
    periodStart: string | null;
    periodEnd: string | null;
  }>({ clientId: null, serviceId: null, periodStart: null, periodEnd: null });
  // Structured per-service diagnoses from a failed (all-unreported /
  // all-error) preview, so the failure state still offers inline remediation:
  // period-total services get the same quick entry a successful preview shows.
  const [previewFailureUsageStatuses, setPreviewFailureUsageStatuses] = useState<
    IUsageServicePeriodStatus[]
  >([]);
  const [isPreviewLoading, setIsPreviewLoading] = useState(false);
  const lastPreviewGroupsRef = useRef<RecurringSelectionGroup[]>([]);
  const [isGeneratingFromPreview, setIsGeneratingFromPreview] = useState(false); // Loading state for generate from preview
  const [poOverageDialogState, setPoOverageDialogState] = useState<{
    isOpen: boolean;
    executionIdentityKeys: string[];
    overageByExecutionIdentityKey: Record<string, { clientName: string; overageCents: number; poNumber: string | null; currencyCode: string | null }>;
  }>({
    isOpen: false,
    executionIdentityKeys: [],
    overageByExecutionIdentityKey: {},
  });
  const [poOverageSingleConfirm, setPoOverageSingleConfirm] = useState<{
    isOpen: boolean;
    billingCycleId: string | null;
    executionIdentityKey: string | null;
    selectorInput: IRecurringDueSelectionInput | null;
    overageCents: number;
    poNumber: string | null;
    currencyCode: string | null;
  }>({
    isOpen: false,
    billingCycleId: null,
    executionIdentityKey: null,
    selectorInput: null,
    overageCents: 0,
    poNumber: null,
    currencyCode: null,
  });
  // Pending "generate without the unreported usage services?" confirmation.
  // Captures the exact generation request that failed with the
  // acknowledgement-required code so confirming retries it unchanged, plus the
  // explicit acknowledgement; windows generated in the meantime are skipped by
  // the run's duplicate guard.
  const [unreportedUsageAckState, setUnreportedUsageAckState] = useState<{
    isOpen: boolean;
    retry:
      | { kind: 'grouped'; groupedTargets: RecurringSelectionGroup[]; allowPoOverage?: boolean }
      | {
          kind: 'targets';
          targets: Array<{
            selectorInput: IRecurringDueSelectionInput;
            executionWindow: IRecurringDueSelectionInput['executionWindow'];
            billingCycleId: string | null;
            billingProfileId?: string;
          }>;
          allowPoOverage?: boolean;
        }
      | null;
    failures: RecurringBillingRunInvoiceFailure[];
    fromPreview: boolean;
  }>({ isOpen: false, retry: null, failures: [], fromPreview: false });
  const [showPreviewDialog, setShowPreviewDialog] = useState(false);
  const [isDeleting, setIsDeleting] = useState(false);
  const [showDeleteDialog, setShowDeleteDialog] = useState(false);
  const [selectedCycleToDelete, setSelectedCycleToDelete] = useState<{
    invoiceId: string;
    billingCycleId: string | null;
    hasBillingCycleBridge: boolean;
    client: string;
    servicePeriodLabel: string;
    cadenceSource: string | null | undefined;
  } | null>(null);

  // Calendar month-end early close: offered per not-yet-due group when the
  // server flagged it month-end eligible; re-validated server-side on generate.
  const [monthEndCloseGroup, setMonthEndCloseGroup] = useState<RecurringInvoiceParentGroup | null>(null);
  const [isMonthEndClosing, setIsMonthEndClosing] = useState(false);

  // Skip confirmation dialog for empty recurring windows (from a row or from a
  // NO_BILLABLE_ACTIVITY preview/generate error).
  type SkipPeriodDialogTarget = {
    recordIds: string[];
    clientName: string;
    contractLineLabel: string;
    periodLabel: string;
    errorKeyToClear?: string;
  };
  const [skipPeriodTarget, setSkipPeriodTarget] = useState<SkipPeriodDialogTarget | null>(null);
  const [isSkippingPeriod, setIsSkippingPeriod] = useState(false);
  const [skipPeriodError, setSkipPeriodError] = useState<string | null>(null);
  const [previewFailureSkipTarget, setPreviewFailureSkipTarget] = useState<SkipPeriodDialogTarget | null>(null);
  const [generateFailureSkipTargets, setGenerateFailureSkipTargets] = useState<Record<string, SkipPeriodDialogTarget>>({});
  const [localRefreshTick, setLocalRefreshTick] = useState(0);

  // Server-side pagination state for "Ready to Invoice"
  const [periods, setPeriods] = useState<ReadyPeriod[]>([]);
  const [materializationGaps, setMaterializationGaps] = useState<IRecurringDueWorkMaterializationGap[]>([]);
  const [lateHourlyTime, setLateHourlyTime] = useState<ILateHourlyTimeNotice[]>([]);
  const [totalPeriods, setTotalPeriods] = useState(0);
  const [pageSize, setPageSize] = useState(10);

  const initialLoadDone = useRef(false);
  const invoicedInitialLoadDone = useRef(false);

  // Only URL persistence is deferred; visible rows and selection change together.
  useEffect(() => {
    const timer = setTimeout(() => {
      if (typeof window !== 'undefined') {
        const params = new URLSearchParams(window.location.search);
        const normalizedFilter = clientFilter.trim();
        if (normalizedFilter) {
          params.set(AUTOMATIC_INVOICES_CLIENT_FILTER_QUERY_PARAM, normalizedFilter);
        } else {
          params.delete(AUTOMATIC_INVOICES_CLIENT_FILTER_QUERY_PARAM);
        }

        const nextSearch = params.toString();
        const nextUrl = `${window.location.pathname}${nextSearch ? `?${nextSearch}` : ''}${window.location.hash}`;
        const currentUrl = `${window.location.pathname}${window.location.search}${window.location.hash}`;
        if (nextUrl !== currentUrl) {
          window.history.replaceState(window.history.state, '', nextUrl);
        }
      }
    }, 300);
    return () => clearTimeout(timer);
  }, [clientFilter]);

  useEffect(() => {
    const timer = setTimeout(() => {
      const trimmed = clientFilter.trim();
      // A filter that settles back to the committed value changes nothing.
      // Otherwise commit filter + page reset + selection clear in one batch so
      // exactly one fetch (page 1, new filter) follows.
      if (trimmed === debouncedClientFilterRef.current) return;
      setDebouncedClientFilter(trimmed);
      setCurrentReadyPage(1);
      setSelectedTargets(new Set());
      setExpandedParentGroups(new Set());
    }, 300);
    return () => clearTimeout(timer);
  }, [clientFilter]);

  const handleClientFilterChange = (value: string) => {
    if (value === clientFilter) return;
    setClientFilter(value);
    setSelectedTargets(new Set());
    setExpandedParentGroups(new Set());
  };

  // Handle page size change - reset to page 1 and clear selection
  const handlePageSizeChange = (newPageSize: number) => {
    setPageSize(newPageSize);
    setCurrentReadyPage(1);
    setSelectedTargets(new Set());
    setExpandedParentGroups(new Set());
  };

  // Handle page change - clear selection (server-side pagination means selected items may not be visible)
  const handleReadyPageChange = (newPage: number) => {
    setCurrentReadyPage(newPage);
    setSelectedTargets(new Set());
    setExpandedParentGroups(new Set());
  };

  // Handle date range search - apply filter, reset page, and clear selection
  const handleDateRangeSearch = () => {
    setAppliedDateRange(pendingDateRange);
    setCurrentReadyPage(1);
    setSelectedTargets(new Set());
    setExpandedParentGroups(new Set());
  };

  // Load available billing periods with server-side pagination
  useEffect(() => {
    let isMounted = true;

    const loadPeriods = async () => {
      setIsPeriodsLoading(true);
      setLoadError(null);
      // Every due-work request is a stale-data boundary: drop the previous
      // page's candidates, gaps, and totals immediately so nothing from the
      // prior query is presented as current while the reload is in flight.
      setPeriods([]);
      setMaterializationGaps([]);
      setTotalPeriods(0);
      try {
        const dateRangeFilter = buildDateRangeFilter(appliedDateRange);
        const result = await getAvailableRecurringDueWork({
          page: currentReadyPage,
          pageSize: pageSize,
          dateRange: dateRangeFilter,
          ...(debouncedClientFilter ? { clientName: debouncedClientFilter } : {}),
        });

        if (!isMounted) return;

        if (isReturnedActionError(result)) {
          setPeriods([]);
          setMaterializationGaps([]);
          setTotalPeriods(0);
          setLoadError(getErrorMessage(result));
        } else {
          setPeriods(result.invoiceCandidates as ReadyPeriod[]);
          setMaterializationGaps(result.materializationGaps);
          setTotalPeriods(result.total);
          initialLoadDone.current = true;

          // Clamp page if current page is beyond available pages (e.g., after delete/filter)
          const maxPage = Math.max(1, Math.ceil(result.total / pageSize));
          if (currentReadyPage > maxPage && currentReadyPage !== maxPage) {
            setCurrentReadyPage(maxPage);
            setSelectedTargets(new Set()); // Clear selection since visible rows changed
          }
        }
      } catch (error) {
        console.error('Error loading billing periods:', error);
        if (isMounted) {
          setMaterializationGaps([]);
          setLoadError(t('automaticInvoices.errors.loadReady', {
            defaultValue: 'Failed to load billing periods. Please try again.',
          }));
        }
      }
      if (isMounted) {
        setIsPeriodsLoading(false);
      }
    };
    loadPeriods();

    return () => {
      isMounted = false;
    };
  }, [currentReadyPage, pageSize, appliedDateRange, debouncedClientFilter, refreshTrigger, localRefreshTick]);

  // Late-time notices are tenant-wide and independent of paging and filters: load on mount and
  // after a generation refreshes the list (refreshTrigger), so the panel clears once the time has billed.
  // Advisory: a failure here must not block the ready list.
  useEffect(() => {
    let isMounted = true;
    getLateApprovedHourlyTime({})
      .then((late) => { if (isMounted) setLateHourlyTime(Array.isArray(late) ? late : []); })
      .catch(() => { if (isMounted) setLateHourlyTime([]); });
    return () => {
      isMounted = false;
    };
  }, [refreshTrigger]);

  // Rebuild every drifted client-cadence schedule in the tenant in one pass, so
  // the user does not have to repair each one by hand. Refreshes on success so
  // the gap panel reflects the healed state.
  const handleFixAllServicePeriods = async () => {
    setIsRepairingAll(true);
    setRepairAllMessage(null);
    try {
      const result = await repairAllRecurringServicePeriodsForTenant();
      if (!result || !('schedulesRepaired' in result)) {
        setRepairAllMessage(t('automaticInvoices.materializationGap.fixAllDenied', {
          defaultValue: 'You do not have permission to rebuild service periods.',
        }));
        return;
      }
      const arrearsOnly = result.arrearsOnlyLines;
      const arrearsOnlyRepairedCount = arrearsOnly
        ? arrearsOnly.timingFlipped + arrearsOnly.advanceRowsSuperseded + arrearsOnly.rowsRehomed + arrearsOnly.catchUpRowsCreated
        : 0;
      const repairedCount = result.schedulesRepaired + result.rowsBackfilled + result.rowsRealigned + result.rowsSuperseded
        + arrearsOnlyRepairedCount;
      const manualReviewCount = arrearsOnly?.manualReview.length ?? 0;
      const baseMessage = repairedCount > 0
        ? t('automaticInvoices.materializationGap.fixAllResult', {
          schedules: result.schedulesRepaired + (arrearsOnly?.linesScanned ?? 0),
          clients: result.clientsRepaired,
          defaultValue: 'Rebuilt {{schedules}} schedule(s) across {{clients}} client(s).',
        })
        : t('automaticInvoices.materializationGap.fixAllNoop', {
          defaultValue: 'All billing schedules are already up to date. Anything still listed below needs individual review.',
        });
      setRepairAllMessage(manualReviewCount > 0
        ? `${baseMessage} ${t('automaticInvoices.materializationGap.fixAllManualReview', {
          count: manualReviewCount,
          defaultValue: '{{count}} hourly or usage period(s) need individual review.',
        })}`
        : baseMessage);
      onRefreshNeeded?.();
    } catch (error) {
      console.error('Error rebuilding recurring service periods:', error);
      setRepairAllMessage(t('automaticInvoices.materializationGap.fixAllError', {
        defaultValue: 'Could not rebuild service periods. Please try again.',
      }));
    } finally {
      setIsRepairingAll(false);
    }
  };

  // The client filter is applied by the server before pagination, so `periods`
  // is already the filtered page.
  const parentGroups = buildRecurringInvoiceParentGroups(periods);
  const needsApprovalParentGroups = parentGroups.filter(
    (group) => (group.candidate.approvalBlockedEntryCount ?? 0) > 0,
  );
  const readyParentGroups = parentGroups.filter(
    (group) => (group.candidate.approvalBlockedEntryCount ?? 0) === 0,
  );
  const readyRows = readyParentGroups.flatMap((group) => group.childExecutionRows);
  const childSelectionKeyForMember = (member: RecurringInvoiceParentGroup['childExecutionRows'][number]) =>
    `child-selection:${member.executionIdentityKey}`;
  const selectedParentGroups = readyParentGroups.filter((group) =>
    selectedTargets.has(group.parentSummary.parentSelectionKey),
  );
  const selectedParentSelectionKeys = new Set(
    selectedParentGroups.map((group) => group.parentSummary.parentSelectionKey),
  );
  const selectedChildRows = readyRows.filter((member) => selectedTargets.has(childSelectionKeyForMember(member)));
  const selectedExecutionRows = [
    ...selectedParentGroups.flatMap((group) => group.childExecutionRows),
    ...selectedChildRows,
  ].filter((member, index, allMembers) =>
    allMembers.findIndex((item) => item.executionIdentityKey === member.executionIdentityKey) === index,
  );
  const resolveSelectionGroupBillingCycleId = (
    members: Array<{
      billingCycleId?: string | null;
      selectorInput: IRecurringDueSelectionInput;
    }>,
  ): string | null => {
    if (members.some((member) => member.selectorInput.executionWindow.kind !== 'client_cadence_window')) {
      return null;
    }

    // Prepaid Block issuances never carry a billing cycle (see prepaidBlockDueWork.ts);
    // they must not veto the cycle shared by the window's other members.
    const cycleMembers = members.filter(
      (member) => (member as { chargeType?: string | null }).chargeType !== 'PrepaidBlock' || Boolean(member.billingCycleId),
    );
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
  const buildSelectionGroups = (
    memberFilter: (member: RecurringInvoiceParentGroup['childExecutionRows'][number]) => boolean,
  ): RecurringSelectionGroup[] =>
    [
      ...selectedParentGroups.map((group) => {
        const members = group.childExecutionRows.filter(memberFilter);
        return {
          groupKey: group.parentSummary.parentSelectionKey,
          selectorInputs: members.map((member) => member.selectorInput),
          billingCycleId: resolveSelectionGroupBillingCycleId(members),
        };
      }),
      ...selectedChildRows
        .filter((member) => {
          if (!memberFilter(member)) {
            return false;
          }
          const parentGroup = readyParentGroups.find((group) =>
            group.childExecutionRows.some((groupMember) => groupMember.executionIdentityKey === member.executionIdentityKey),
          );
          return !parentGroup || !selectedParentSelectionKeys.has(parentGroup.parentSummary.parentSelectionKey);
        })
        .map((member) => ({
          groupKey: childSelectionKeyForMember(member),
          selectorInputs: [member.selectorInput],
          billingCycleId:
            member.selectorInput.executionWindow.kind === 'client_cadence_window'
              ? member.billingCycleId ?? null
              : null,
        })),
    ]
      .filter((group) => group.selectorInputs.length > 0)
      .map((group) => ({ ...group, billingProfileId: selectedBillingProfiles[group.groupKey] }));

  const selectedSelectionGroups: RecurringSelectionGroup[] = buildSelectionGroups(() => true);
  const generatableSelectionGroups: RecurringSelectionGroup[] = buildSelectionGroups(
    (member) => member.canGenerate && !member.noBillableActivity,
  );

  const isGroupFullySelected = (group: RecurringInvoiceParentGroup): boolean => {
    if (selectedTargets.has(group.parentSummary.parentSelectionKey)) {
      return true;
    }

    const selectableChildren = group.childExecutionRows.filter(
      (member) => member.canGenerate && !member.noBillableActivity,
    );
    if (selectableChildren.length === 0) {
      return false;
    }

    return selectableChildren.every((member) => selectedTargets.has(childSelectionKeyForMember(member)));
  };
  const selectAllEligibleGroups = readyParentGroups.filter(
    (group) =>
      !group.parentSummary.noBillableActivity &&
      group.childExecutionRows.some((member) => member.canGenerate && !member.noBillableActivity),
  );
  const allGroupsFullySelected =
    selectAllEligibleGroups.length > 0 &&
    selectAllEligibleGroups.every((group) => isGroupFullySelected(group));
  const hasAnyGroupSelection = readyParentGroups.some((group) => {
    if (selectedTargets.has(group.parentSummary.parentSelectionKey)) {
      return true;
    }

    return group.childExecutionRows.some((member) => selectedTargets.has(childSelectionKeyForMember(member)));
  });
  const selectableParentGroups = readyParentGroups.filter(
    (group) => group.parentSummary.canGenerate && group.parentSummary.isCombinable,
  );
  const selectedParentTargetSet = new Set(
    selectableParentGroups
      .filter((group) => selectedTargets.has(group.parentSummary.parentSelectionKey))
      .map((group) => group.parentSummary.parentSelectionKey),
  );
  const parentGroupRangeSelect = useRangeSelection<RecurringInvoiceParentGroup>({
    items: selectableParentGroups,
    getId: (group) => group.parentSummary.parentSelectionKey,
    selectedIds: selectedParentTargetSet,
    onSelectedIdsChange: (nextParentKeys) => {
      const changedParentKeys = new Set<string>();
      for (const key of selectedParentTargetSet) {
        if (!nextParentKeys.has(key)) changedParentKeys.add(key);
      }
      for (const key of nextParentKeys) {
        if (!selectedParentTargetSet.has(key)) changedParentKeys.add(key);
      }

      setSelectedTargets((previous) => {
        const next = new Set(previous);
        for (const group of selectableParentGroups) {
          const parentSelectionKey = group.parentSummary.parentSelectionKey;
          if (!changedParentKeys.has(parentSelectionKey)) {
            continue;
          }

          for (const child of group.childExecutionRows) {
            next.delete(childSelectionKeyForMember(child));
          }

          if (nextParentKeys.has(parentSelectionKey)) {
            next.add(parentSelectionKey);
          } else {
            next.delete(parentSelectionKey);
          }
        }
        return next;
      });
    },
  });

  // --- Pro-grid view model -----------------------------------------------------
  type AutomaticInvoiceDisplayRow =
    | { kind: 'group'; rowId: string; group: RecurringInvoiceParentGroup }
    | {
        kind: 'member';
        rowId: string;
        group: RecurringInvoiceParentGroup;
        member: RecurringInvoiceParentGroup['childExecutionRows'][number];
      };

  // View counts reflect the candidates on the loaded page (server pagination still
  // governs how many candidates are fetched at a time).
  const viewCounts: Record<AutomaticInvoiceViewKey, number> = {
    all: readyParentGroups.length,
    ready: 0,
    combinable: 0,
    attention: 0,
    notYetDue: 0,
  };
  for (const group of readyParentGroups) {
    if (matchesAutomaticInvoiceView('ready', group.parentSummary)) viewCounts.ready += 1;
    if (matchesAutomaticInvoiceView('combinable', group.parentSummary)) viewCounts.combinable += 1;
    if (matchesAutomaticInvoiceView('attention', group.parentSummary)) viewCounts.attention += 1;
    if (matchesAutomaticInvoiceView('notYetDue', group.parentSummary)) viewCounts.notYetDue += 1;
  }

  // Quick filter chips operate on the loaded page alongside the saved view.
  const availableCurrencies = Array.from(
    new Set(
      readyParentGroups
        .map((group) => group.candidate.currencyCode?.trim())
        .filter((code): code is string => Boolean(code)),
    ),
  ).sort();
  const availableChargeTypes = (['Fixed', 'Hourly', 'Usage', 'Bucket', 'PrepaidBlock'] as RecurringChargeTypeKey[]).filter((type) =>
    readyParentGroups.some((group) =>
      group.childExecutionRows.some((member) => (member as { chargeType?: string | null }).chargeType === type),
    ),
  );
  const matchesQuickFilters = (group: RecurringInvoiceParentGroup): boolean => {
    if (windowOpenOnly && group.parentSummary.notYetDue) {
      return false;
    }
    if (currencyFilter && group.candidate.currencyCode?.trim() !== currencyFilter) {
      return false;
    }
    if (chargeFilter && !group.childExecutionRows.some((member) => (member as { chargeType?: string | null }).chargeType === chargeFilter)) {
      return false;
    }
    return true;
  };

  const viewFilteredGroups = readyParentGroups.filter(
    (group) => matchesAutomaticInvoiceView(activeView, group.parentSummary) && matchesQuickFilters(group),
  );
  // Badge on the Filters popover button: count every applied refinement (incl. a
  // service-period lower bound) so the data-first toolbar still signals hidden state.
  const activeFilterCount =
    (chargeFilter ? 1 : 0) +
    (currencyFilter ? 1 : 0) +
    (windowOpenOnly ? 1 : 0) +
    (appliedDateRange.from ? 1 : 0);

  const automaticInvoiceDisplayRows: AutomaticInvoiceDisplayRow[] = [];
  for (const group of viewFilteredGroups) {
    automaticInvoiceDisplayRows.push({
      kind: 'group',
      rowId: group.parentSummary.parentGroupKey,
      group,
    });
    if (expandedParentGroups.has(group.parentSummary.parentGroupKey)) {
      for (const member of group.childExecutionRows) {
        automaticInvoiceDisplayRows.push({
          kind: 'member',
          rowId: `${group.parentSummary.parentGroupKey}:${member.executionIdentityKey}`,
          group,
          member,
        });
      }
    }
  }

  const amountCentsOf = (member: { amountCents?: number | null }): number | null =>
    typeof member.amountCents === 'number' && Number.isFinite(member.amountCents) ? member.amountCents : null;

  // Compact date-range label: a whole calendar month collapses to "Jun 2026";
  // other ranges show "Jun 15 – Jul 15, 2026" (year shown once) or span years
  // explicitly. Falls back to the raw ISO range if the dates don't parse.
  const formatPeriodLabel = (startISO?: string | null, endISO?: string | null): string => {
    if (!startISO || !endISO) return '';
    const s = startISO.slice(0, 10).split('-').map(Number);
    const e = endISO.slice(0, 10).split('-').map(Number);
    if (s.length !== 3 || e.length !== 3 || [...s, ...e].some((n) => Number.isNaN(n))) {
      return `${startISO.slice(0, 10)} – ${endISO.slice(0, 10)}`;
    }
    const [sy, sm, sd] = s;
    const [ey, em, ed] = e;
    const nextY = sm === 12 ? sy + 1 : sy;
    const nextM = sm === 12 ? 1 : sm + 1;
    if (sd === 1 && ed === 1 && ey === nextY && em === nextM) {
      return formatDate(startISO, { timeZone: 'UTC', month: 'short', year: 'numeric' });
    }
    if (sy === ey) {
      const startStr = formatDate(startISO, { timeZone: 'UTC', month: 'short', day: 'numeric' });
      const endStr = formatDate(endISO, { timeZone: 'UTC', month: 'short', day: 'numeric' });
      return `${startStr} – ${endStr}, ${sy}`;
    }
    const startStrY = formatDate(startISO, { timeZone: 'UTC', month: 'short', day: 'numeric', year: 'numeric' });
    const endStrY = formatDate(endISO, { timeZone: 'UTC', month: 'short', day: 'numeric', year: 'numeric' });
    return `${startStrY} – ${endStrY}`;
  };

  // Running totals for the selection bar. Only amounts the system already knows
  // (Fixed lines + already-calculated unresolved charges) are summed as "known
  // now"; the rest are finalized when the batch is generated.
  let selectionKnownCents = 0;
  let selectionAtGenerationCount = 0;
  for (const member of selectedExecutionRows) {
    const amount = amountCentsOf(member as { amountCents?: number | null });
    if (amount === null) {
      selectionAtGenerationCount += 1;
    } else {
      selectionKnownCents += amount;
    }
  }
  const selectionCurrencies = new Set(
    selectedExecutionRows.map((member) => member.currencyCode?.trim()).filter((code): code is string => Boolean(code)),
  );
  const selectionCurrencyCode = selectionCurrencies.size === 1 ? [...selectionCurrencies][0] : undefined;
  const generatableSelectedExecutionRows = selectedExecutionRows.filter(
    (member) => member.canGenerate && !member.noBillableActivity,
  );
  const selectionInvoiceCount = selectedSelectionGroups.length;
  const selectionCombineCount = selectedSelectionGroups.filter((group) => group.selectorInputs.length > 1).length;
  const selectionSeparateCount = selectedSelectionGroups.filter((group) => group.selectorInputs.length === 1).length;
  const hasSelection = selectedExecutionRows.length > 0;

  const summarizeGroupAmount = (members: RecurringInvoiceParentGroup['childExecutionRows']): {
    knownCents: number;
    atGenerationCount: number;
    hasKnown: boolean;
    allKnown: boolean;
  } => {
    let knownCents = 0;
    let atGenerationCount = 0;
    let sawKnown = false;
    for (const member of members) {
      const amount = amountCentsOf(member as { amountCents?: number | null });
      if (amount === null) {
        atGenerationCount += 1;
      } else {
        knownCents += amount;
        sawKnown = true;
      }
    }
    return {
      knownCents,
      atGenerationCount,
      hasKnown: sawKnown,
      allKnown: members.length > 0 && atGenerationCount === 0,
    };
  };

  const distinctChargeTags = (members: RecurringInvoiceParentGroup['childExecutionRows']): Array<{
    type: RecurringChargeTypeKey;
    count: number;
  }> => {
    const counts = new Map<RecurringChargeTypeKey, number>();
    for (const member of members) {
      const type = (member as { chargeType?: string | null }).chargeType;
      if (isRecurringChargeTypeKey(type)) {
        counts.set(type, (counts.get(type) ?? 0) + 1);
      }
    }
    const order: RecurringChargeTypeKey[] = ['Fixed', 'Hourly', 'Usage', 'Bucket', 'PrepaidBlock'];
    return order
      .filter((type) => counts.has(type))
      .map((type) => ({ type, count: counts.get(type) ?? 0 }));
  };

  const renderChargeTag = (type: RecurringChargeTypeKey, count: number) => {
    const meta = CHARGE_TAG_META[type];
    return (
      <span
        key={type}
        title={CHARGE_TAG_FULL_NAME[type]}
        className={`inline-flex items-center rounded-md border px-1.5 py-0.5 text-2xs font-medium uppercase tracking-wide ${meta.className}`}
      >
        {t(meta.labelKey, { defaultValue: meta.default })}{count > 1 ? ` ×${count}` : ''}
      </span>
    );
  };

  const statusPillIcon = (key: AutomaticInvoiceStatusKey) => {
    switch (key) {
      case 'ready':
        return <Check className="h-3 w-3" />;
      case 'combine':
        return <Link2 className="h-3 w-3" />;
      case 'separate':
        return <AlertTriangle className="h-3 w-3" />;
      case 'notYetDue':
        return <Clock className="h-3 w-3" />;
      case 'approval':
        return <Hourglass className="h-3 w-3" />;
      default:
        return null;
    }
  };

  // For a group that must be invoiced separately, how many distinct invoices it
  // splits into (one per incompatible scope bucket) — surfaced as "Separate ×N".
  const countSeparateInvoices = (members: RecurringInvoiceParentGroup['childExecutionRows']): number => {
    const eligible = members.filter((member) => member.canGenerate);
    const source = eligible.length > 0 ? eligible : members;
    const buckets = new Set(
      source.map((member) => [
        normalizeScopeValue(member.invoiceWindowStart),
        normalizeScopeValue(member.invoiceWindowEnd),
        normalizeScopeValue(member.clientId),
        normalizeScopeValue(member.currencyCode),
        normalizeScopeValue(member.purchaseOrderScopeKey),
        normalizeScopeValue(member.taxSource),
        normalizeScopeValue(member.exportShapeKey),
        normalizeScopeValue(member.invoiceBillingProfileId),
      ].join('|')),
    );
    return Math.max(buckets.size, 1);
  };

  const renderStatusPill = (summary: RecurringInvoiceParentGroup['parentSummary'], separateCount?: number) => {
    const key = resolveStatusKey({
      isCombinable: summary.isCombinable,
      canGenerate: summary.canGenerate,
      notYetDue: summary.notYetDue,
      noBillableActivity: summary.noBillableActivity,
      combinabilitySummaryKey: summary.combinabilitySummaryKey,
      approvalBlockedEntryCount: 0,
    });
    const meta = STATUS_PILL_META[key];
    const showCount = key === 'separate' && typeof separateCount === 'number' && separateCount > 1;
    return (
      <span
        className={`inline-flex items-center gap-1 whitespace-nowrap rounded-full border px-2 py-0.5 text-2xs font-medium ${meta.className}`}
      >
        {statusPillIcon(key)}
        {t(meta.labelKey, { defaultValue: meta.default })}{showCount ? ` ×${separateCount}` : ''}
      </span>
    );
  };

  const renderGroupAmountCell = (group: RecurringInvoiceParentGroup) => {
    if (group.parentSummary.noBillableActivity) {
      return (
        <div className="text-right text-2xs font-medium text-muted-foreground">
          {t('automaticInvoices.amount.nothingToBill', { defaultValue: 'Nothing to bill' })}
        </div>
      );
    }
    const summary = summarizeGroupAmount(group.childExecutionRows);
    const groupCurrency = group.candidate.currencyCode?.trim() || undefined;
    if (summary.allKnown) {
      return (
        <div className="flex items-center justify-end gap-1 font-semibold font-mono tabular-nums text-foreground">
          <Check className="h-3.5 w-3.5 text-success" />
          {money(summary.knownCents, groupCurrency)}
        </div>
      );
    }
    if (summary.hasKnown) {
      return (
        <div className="text-right">
          <div className="font-semibold font-mono tabular-nums text-foreground">{money(summary.knownCents, groupCurrency)}</div>
          <div className="text-2xs text-muted-foreground">
            {t('automaticInvoices.amount.plusAtGeneration', {
              count: summary.atGenerationCount,
              defaultValue: `+ ${summary.atGenerationCount} at generation`,
            })}
          </div>
        </div>
      );
    }
    return (
      <div className="text-right text-2xs font-medium text-muted-foreground">
        {t('automaticInvoices.amount.atGeneration', { defaultValue: 'Calculated at generation' })}
      </div>
    );
  };

  // Debounce invoiced search term
  useEffect(() => {
    const timer = setTimeout(() => {
      setDebouncedInvoicedSearchTerm(invoicedSearchTerm);
      if (initialLoadDone.current) {
        setInvoicedCurrentPage(1);
      }
    }, 300);
    return () => clearTimeout(timer);
  }, [invoicedSearchTerm]);

  // Handle invoiced page size change
  const handleInvoicedPageSizeChange = (newPageSize: number) => {
    setInvoicedPageSize(newPageSize);
    setInvoicedCurrentPage(1);
  };

  // Load recurring invoice history with server-side pagination
  useEffect(() => {
    let isMounted = true;

    const loadInvoicedPeriods = async () => {
      setIsInvoicedLoading(true);
      try {
        const result = await getRecurringInvoiceHistoryPaginated({
          page: invoicedCurrentPage,
          pageSize: invoicedPageSize,
          searchTerm: debouncedInvoicedSearchTerm
        });

        if (!isMounted) return;
        if (isReturnedActionError(result)) {
          setLoadError(getErrorMessage(result));
          return;
        }

        setInvoicedPeriods(result.rows as InvoicedPeriod[]);
        setTotalInvoicedPeriods(result.total);
        invoicedInitialLoadDone.current = true;

        // Clamp page if current page is beyond available pages
        const maxPage = Math.max(1, Math.ceil(result.total / invoicedPageSize));
        if (invoicedCurrentPage > maxPage && invoicedCurrentPage !== maxPage) {
          setInvoicedCurrentPage(maxPage);
        }
      } catch (error) {
        console.error('Error loading invoiced periods:', error);
        if (isMounted) {
          setLoadError(t('automaticInvoices.errors.loadHistory', {
            defaultValue: 'Failed to load recurring invoice history. Please try again.',
          }));
        }
      }
      if (isMounted) {
        setIsInvoicedLoading(false);
      }
    };

    loadInvoicedPeriods();

    return () => {
      isMounted = false;
    };
  }, [invoicedCurrentPage, invoicedPageSize, debouncedInvoicedSearchTerm, refreshTrigger]);

  // Select All chooses parent rows when a group is combinable and falls back to individual child rows when a group is not combinable.
  // Flagged no-billable-activity rows stay unchecked by Select All.
  const handleSelectAll = (event: React.ChangeEvent<HTMLInputElement>) => {
    if (event.target.checked) {
      const nextSelections = new Set<string>();
      for (const group of readyParentGroups) {
        if (group.parentSummary.noBillableActivity) {
          continue;
        }
        const selectableChildren = group.childExecutionRows.filter(
          (member) => member.canGenerate && !member.noBillableActivity,
        );
        if (selectableChildren.length === 0) {
          continue;
        }

        if (
          group.parentSummary.canGenerate &&
          group.parentSummary.isCombinable &&
          selectableChildren.length === group.childExecutionRows.length
        ) {
          nextSelections.add(group.parentSummary.parentSelectionKey);
          continue;
        }

        for (const child of selectableChildren) {
          nextSelections.add(childSelectionKeyForMember(child));
        }
      }
      setSelectedTargets(nextSelections);
    } else {
      setSelectedTargets(new Set());
    }
  };

  const handleSelectChild = (
    group: RecurringInvoiceParentGroup,
    child: RecurringInvoiceParentGroup['childExecutionRows'][number],
    event: React.ChangeEvent<HTMLInputElement>,
  ) => {
    const childSelectionKey = childSelectionKeyForMember(child);
    const nextSelected = new Set(selectedTargets);
    nextSelected.delete(group.parentSummary.parentSelectionKey);

    if (event.target.checked) {
      nextSelected.add(childSelectionKey);
    } else {
      nextSelected.delete(childSelectionKey);
    }

    setSelectedTargets(nextSelected);
  };

  const toggleParentGroupExpansion = (parentGroupKey: string) => {
    setExpandedParentGroups((previous) => {
      const next = new Set(previous);
      if (next.has(parentGroupKey)) {
        next.delete(parentGroupKey);
      } else {
        next.add(parentGroupKey);
      }
      return next;
    });
  };

  const buildRecurringRunTargetFromSelection = (selection: {
    selectorInput: IRecurringDueSelectionInput;
    billingCycleId?: string | null;
  }) => {
    return {
      selectorInput: selection.selectorInput,
      executionWindow: selection.selectorInput.executionWindow,
      billingCycleId: selection.billingCycleId ?? null,
    };
  };

  const resolveFailurePeriod = (failure: {
    billingCycleId?: string | null;
    executionIdentityKey?: string;
  }) =>
    readyRows.find((period) =>
      (failure.executionIdentityKey && period.executionIdentityKey === failure.executionIdentityKey)
      || (failure.billingCycleId && period.billingCycleId === failure.billingCycleId),
    );

  const resolveFailureMembers = (
    failure: {
      billingCycleId?: string | null;
      executionIdentityKey?: string;
    },
    submittedGroupedTargets: Array<{
      groupKey: string;
      selectorInputs: IRecurringDueSelectionInput[];
      billingCycleId?: string | null;
    }>,
  ): RecurringInvoiceParentGroup['childExecutionRows'] => {
    const matchedGroup = submittedGroupedTargets.find((target) =>
      (failure.executionIdentityKey
        && target.selectorInputs.some(
          (selectorInput) => selectorInput.executionWindow.identityKey === failure.executionIdentityKey,
        ))
      || (failure.billingCycleId && target.billingCycleId === failure.billingCycleId),
    );
    if (matchedGroup) {
      const groupIdentityKeys = new Set(
        matchedGroup.selectorInputs.map((selectorInput) => selectorInput.executionWindow.identityKey),
      );
      const groupMembers = readyRows.filter(
        (member) =>
          groupIdentityKeys.has(member.executionIdentityKey)
          || groupIdentityKeys.has(member.selectorInput.executionWindow.identityKey),
      );
      if (groupMembers.length > 0) {
        return groupMembers;
      }
    }

    const matchedPeriod = resolveFailurePeriod(failure);
    if (!matchedPeriod) {
      return [];
    }
    const parentGroup = readyParentGroups.find((group) =>
      group.childExecutionRows.some(
        (member) => member.executionIdentityKey === matchedPeriod.executionIdentityKey,
      ),
    );
    if (parentGroup && selectedParentSelectionKeys.has(parentGroup.parentSummary.parentSelectionKey)) {
      return parentGroup.childExecutionRows;
    }
    return [matchedPeriod];
  };

  const buildSkipTargetFromMembers = (
    members: RecurringInvoiceParentGroup['childExecutionRows'],
    errorKeyToClear?: string,
  ): SkipPeriodDialogTarget | null => {
    const skippable = members.filter(
      (member) =>
        Boolean(member.recordId?.trim()) &&
        member.attribution?.source !== 'unresolved' &&
        member.chargeType !== 'PrepaidBlock',
    );
    const recordIds = Array.from(
      new Set(
        skippable
          .map((member) => member.recordId?.trim())
          .filter((id): id is string => Boolean(id)),
      ),
    );
    if (recordIds.length === 0) {
      return null;
    }

    const first = skippable[0]!;
    const lineNames = Array.from(
      new Set(
        skippable
          .map((member) => member.contractLineName?.trim() || member.contractName?.trim())
          .filter((name): name is string => Boolean(name)),
      ),
    );
    const periodStart = skippable.map((m) => m.servicePeriodStart).sort()[0];
    const periodEnd = skippable.map((m) => m.servicePeriodEnd).sort().slice(-1)[0];
    return {
      recordIds,
      clientName:
        first.clientName?.trim() ||
        t('common.labels.unknownClient', { defaultValue: 'Unknown client' }),
      contractLineLabel:
        lineNames.join(', ') ||
        t('automaticInvoices.executionRows.assignmentContext.assignedContractLine', {
          defaultValue: 'Assigned contract line',
        }),
      periodLabel: formatPeriodLabel(periodStart, periodEnd) || first.servicePeriodLabel,
      ...(errorKeyToClear ? { errorKeyToClear } : {}),
    };
  };

  const openSkipPeriodDialog = (target: SkipPeriodDialogTarget | null) => {
    if (!target) return;
    setSkipPeriodError(null);
    setSkipPeriodTarget(target);
  };

  const handleConfirmSkipPeriod = async () => {
    if (!skipPeriodTarget || skipPeriodTarget.recordIds.length === 0) {
      return;
    }

    setIsSkippingPeriod(true);
    setSkipPeriodError(null);
    try {
      for (const recordId of skipPeriodTarget.recordIds) {
        const result = await skipRecurringServicePeriod(recordId);
        if (isReturnedActionError(result)) {
          setSkipPeriodError(getErrorMessage(result));
          return;
        }
      }

      const keyToClear = skipPeriodTarget.errorKeyToClear;
      setSkipPeriodTarget(null);
      setSkipPeriodError(null);
      setShowPreviewDialog(false);
      setPreviewFailureCode(null);
      setPreviewFailureSkipTarget(null);
      setSelectedTargets(new Set());
      if (keyToClear) {
        setErrors((current) => {
          const next = { ...current };
          delete next[keyToClear];
          return next;
        });
        setGenerateFailureSkipTargets((current) => {
          const next = { ...current };
          delete next[keyToClear];
          return next;
        });
      }
      if (onRefreshNeeded) {
        onRefreshNeeded();
      } else {
        setLocalRefreshTick((value) => value + 1);
      }
    } catch (err) {
      console.error('Error skipping recurring service period:', err);
      setSkipPeriodError(
        err instanceof Error
          ? err.message
          : t('automaticInvoices.skip.errors.failed', {
              defaultValue: 'Could not skip this service period. Please try again.',
            }),
      );
    } finally {
      setIsSkippingPeriod(false);
    }
  };

  const resolveRecurringFailureLabel = (failure: {
    billingCycleId?: string | null;
    executionIdentityKey?: string;
  }) => {
    const period = resolveFailurePeriod(failure);
    const clientName = period?.clientName?.trim();
    return clientName || failure.billingCycleId || failure.executionIdentityKey || 'Recurring invoice window';
  };

  const navigateToUsage = (clientId: string | null, status: IUsageServicePeriodStatus) => {
    sessionStorage.setItem('billing-usage-return-selection', JSON.stringify(lastPreviewGroupsRef.current));
    router.push(buildUsageTrackingHref({clientId, serviceId: status.service_id,
      contractLineId: status.client_contract_line_id, configId: status.config_id,
      periodStart: status.service_period_start, periodEnd: status.service_period_end}));
  };

  const handlePreviewSelection = async (groups: RecurringSelectionGroup[]) => {
    if (groups.length === 0) {
      return;
    }
    lastPreviewGroupsRef.current = groups;

    const primarySelection = groups[0]?.selectorInputs[0] ?? null;
    setIsPreviewLoading(true);
    setErrorOperation('finalize');
    setErrors({}); // Clear previous errors
    setPreviewFailureCode(null);
    setPreviewFailureSkipTarget(null);
    setPreviewFailureUsageRoute({ clientId: null, serviceId: null, periodStart: null, periodEnd: null });
    setPreviewFailureUsageStatuses([]);
    const response = await previewGroupedInvoicesForSelectionInputs(
      groups.map((group) => ({
        previewGroupKey: group.groupKey,
        selectorInputs: group.selectorInputs,
        billingProfileId: group.billingProfileId,
      })),
      // Operator dialog keeps its per-service layout; template-rendered previews consolidate.
      { consolidateFixedBundles: false },
    );
    if (response.success) {
      setPreviewState({
        previews: response.previews,
        invoiceCount: response.invoiceCount,
        billingCycleId: groups.length === 1 ? groups[0]?.billingCycleId ?? null : null,
        executionIdentityKey: primarySelection?.executionWindow.identityKey ?? null,
        selectorInput: response.previews.length === 1 && response.previews[0].selectorInputs.length === 1
          ? response.previews[0].selectorInputs[0]
          : null,
        expectedUsagePeriodTotals:
          response.previews.length === 1
            ? response.previews[0].expectedUsagePeriodTotals ?? null
            : null,
        expectedRecurringPricingSources:
          response.previews.length === 1
            ? response.previews[0].expectedRecurringPricingSources ?? []
            : null,
      });
      setShowPreviewDialog(true);
    } else {
      setPreviewState({
        previews: [],
        invoiceCount: 0,
        billingCycleId: null,
        executionIdentityKey: null,
        selectorInput: null,
        expectedUsagePeriodTotals: null,
        expectedRecurringPricingSources: null,
      }); // Clear preview state on error
      setPreviewFailureCode(response.code ?? null);
      if (response.code === 'NO_BILLABLE_ACTIVITY') {
        const previewIdentityKeys = new Set(
          groups.flatMap((group) =>
            group.selectorInputs.map((selectorInput) => selectorInput.executionWindow.identityKey),
          ),
        );
        const matchedMembers = readyRows.filter((member) =>
          previewIdentityKeys.has(member.executionIdentityKey),
        );
        setPreviewFailureSkipTarget(buildSkipTargetFromMembers(matchedMembers, 'preview'));
      } else {
        setPreviewFailureSkipTarget(null);
      }
      // Prefill the remediation route from what was previewed: the selection's
      // unanimous client, and the failing service when the params name exactly
      // one (multi-service failures fall back to the client-only filter).
      const previewedClientIds = Array.from(
        new Set(
          groups.flatMap((group) => group.selectorInputs.map((selectorInput) => selectorInput.clientId)),
        ),
      );
      const failedServiceIds = (response.params?.serviceIds ?? '')
        .split(',')
        .map((value) => value.trim())
        .filter(Boolean);
      setPreviewFailureUsageRoute({
        clientId: previewedClientIds.length === 1 ? previewedClientIds[0] : null,
        serviceId: failedServiceIds.length === 1 ? failedServiceIds[0] : null,
        periodStart: response.params?.periodStart ?? null,
        periodEnd: response.params?.periodEnd ?? null,
      });
      setPreviewFailureUsageStatuses(
        previewedClientIds.length === 1 ? response.usageServicePeriodStatuses ?? [] : [],
      );
      setErrors({
        preview: localizePreviewFailure(t, response)
      });
      // Optionally open the dialog even on error to show the message
      setShowPreviewDialog(true);
    }
    setIsPreviewLoading(false);
  };

  useEffect(() => {
    const saved = sessionStorage.getItem('billing-usage-return-selection');
    if (saved && new URLSearchParams(window.location.search).get('resumeUsagePreview') === '1') {
      sessionStorage.removeItem('billing-usage-return-selection');
      try { void handlePreviewSelection(JSON.parse(saved)); } catch { /* Invalid expired navigation context. */ }
    }
  }, []);

  const hasCreatedInvoice = (result: { invoicesCreated: number }, fromPreview = false): boolean => {
    if (result.invoicesCreated > 0) return true;
    setErrors({ [fromPreview ? 'preview' : 'generation']: t('automaticInvoices.errors.noInvoicesCreated', {
      defaultValue: 'No invoice was created. Refresh the list and check whether this period was already invoiced or has nothing to bill.',
    }) });
    onRefreshNeeded?.();
    return false;
  };

  const handleGenerateInvoices = async () => {
    const selectedExecutionPeriods = selectedExecutionRows.filter(
      (period) => period.canGenerate && !period.noBillableActivity,
    );
    if (selectedExecutionPeriods.length === 0) {
      return;
    }

    setIsGenerating(true);
    setErrorOperation('finalize');
    setErrors({});
    setGenerateFailureSkipTargets({});

    try {
      const overageResults = await Promise.all(
        selectedExecutionPeriods
          .map(async (period) => {
          try {
            const overage = await getPurchaseOrderOverageForSelectionInput(period.selectorInput);
            return { period, overage };
          } catch (err) {
            // If overage analysis fails, treat as "no overage warning" and let generation surface errors normally.
            return { period, overage: null as any };
          }
        }),
      );

      const overageAnalysisErrors: { [key: string]: string } = {};
      const overageByExecutionIdentityKey: Record<string, { clientName: string; overageCents: number; poNumber: string | null; currencyCode: string | null }> = {};
      for (const result of overageResults) {
        const overage = result.overage;
        if (isReturnedActionError(overage)) {
          // The action returns (not throws) expected errors; surface them instead of
          // letting the error object masquerade as a successful analysis.
          const clientName = result.period.clientName || result.period.executionIdentityKey;
          overageAnalysisErrors[clientName] = getErrorMessage(overage);
          continue;
        }
        if (!overage || !Number.isFinite(overage.overage_cents) || overage.overage_cents <= 0) {
          continue;
        }

        const clientName = result.period.clientName || result.period.executionIdentityKey;
        overageByExecutionIdentityKey[result.period.executionIdentityKey] = {
          clientName,
          overageCents: overage.overage_cents,
          poNumber: overage.po_number ?? null,
          currencyCode: result.period.currencyCode?.trim() || null,
        };
      }

      if (Object.keys(overageAnalysisErrors).length > 0) {
        setErrors(overageAnalysisErrors);
        return;
      }

      const overageIds = Object.keys(overageByExecutionIdentityKey);
      if (overageIds.length > 0) {
        setPoOverageDialogState({
          isOpen: true,
          executionIdentityKeys: selectedExecutionPeriods.map((period) => period.executionIdentityKey),
          overageByExecutionIdentityKey,
        });
        return;
      }

      const groupedTargets = generatableSelectionGroups.map((group) => ({
        groupKey: group.groupKey,
        selectorInputs: group.selectorInputs,
        billingProfileId: group.billingProfileId,
        billingCycleId: group.billingCycleId,
      }));
      if (groupedTargets.length === 0) {
        return;
      }
      const runResult = await generateGroupedInvoicesAsRecurringBillingRun({
        groupedTargets,
      });
      if (isReturnedActionError(runResult)) {
        setErrors({ generation: getErrorMessage(runResult) });
        return;
      }
      const ackFailures = runResult.failures.filter(isUnreportedUsageAckRequiredFailure);
      const newErrors: { [key: string]: string } = {};
      const nextSkipTargets: Record<string, SkipPeriodDialogTarget> = {};
      for (const failure of runResult.failures) {
        if (isUnreportedUsageAckRequiredFailure(failure)) {
          continue;
        }
        const label = resolveRecurringFailureLabel(failure);
        newErrors[label] = localizeRecurringFailure(t, failure);
        if (failure.code === 'NO_BILLABLE_ACTIVITY') {
          const matchedMembers = resolveFailureMembers(failure, groupedTargets);
          const skipTarget = matchedMembers.length > 0
            ? buildSkipTargetFromMembers(matchedMembers, label)
            : null;
          if (skipTarget) {
            nextSkipTargets[label] = skipTarget;
          }
        }
      }

      if (Object.keys(newErrors).length > 0) {
        setErrors(newErrors);
        setGenerateFailureSkipTargets(nextSkipTargets);
      }
      if (ackFailures.length > 0) {
        setUnreportedUsageAckState({
          isOpen: true,
          retry: { kind: 'grouped', groupedTargets },
          failures: ackFailures,
          fromPreview: false,
        });
        return;
      }
      if (Object.keys(newErrors).length > 0) {
        return;
      }

      if (!hasCreatedInvoice(runResult)) return;
      setSelectedTargets(new Set());
      // Let onGenerateSuccess trigger refresh via refreshTrigger - no need to manually reload
      onGenerateSuccess();
    } finally {
      setIsGenerating(false);
    }
  };

  const handleCalendarMonthEndClose = async () => {
    const group = monthEndCloseGroup;
    if (!group) {
      return;
    }
    setIsMonthEndClosing(true);
    setErrorOperation('finalize');
    setErrors({});

    try {
      const runResult = await generateCalendarMonthEndCloseInvoices({
        groupedTargets: [
          {
            groupKey: group.parentSummary.candidateKey,
            selectorInputs: group.childExecutionRows.map((member) => member.selectorInput),
            billingCycleId: resolveSelectionGroupBillingCycleId(group.childExecutionRows),
          },
        ],
      });
      if (isReturnedActionError(runResult)) {
        setErrors({ [group.parentSummary.clientName ?? 'generation']: getErrorMessage(runResult) });
        return;
      }
      if (!hasCreatedInvoice(runResult)) return;
      setMonthEndCloseGroup(null);
      // Let onGenerateSuccess trigger refresh via refreshTrigger.
      onGenerateSuccess();
    } catch (error) {
      console.error('Error generating calendar month-end close invoice:', error);
      setErrors({
        [group.parentSummary.clientName ?? 'generation']:
          t('automaticInvoices.monthEndClose.generationFailed', {
            defaultValue: 'Could not generate the month-end invoice. Please try again.',
          }),
      });
    } finally {
      setIsMonthEndClosing(false);
    }
  };

  const handlePoOverageBatchDecision = async (decisionValue?: string) => {
    const decision = (decisionValue ?? 'allow') as 'allow' | 'skip';
    const { executionIdentityKeys, overageByExecutionIdentityKey } = poOverageDialogState;

    setPoOverageDialogState({ isOpen: false, executionIdentityKeys: [], overageByExecutionIdentityKey: {} });
    setIsGenerating(true);
    setErrors({});

    try {
      const newErrors: { [key: string]: string } = {};
      const overageIds = new Set(Object.keys(overageByExecutionIdentityKey));
      const selectedExecutionPeriods = readyRows.filter(
        (period) =>
          executionIdentityKeys.includes(period.executionIdentityKey) &&
          period.canGenerate &&
          !period.noBillableActivity,
      );
      const toGenerate =
        decision === 'skip'
          ? selectedExecutionPeriods.filter((period) => !overageIds.has(period.executionIdentityKey))
          : selectedExecutionPeriods;

      if (decision === 'skip') {
        for (const [, info] of Object.entries(overageByExecutionIdentityKey)) {
          newErrors[info.clientName] =
            t('automaticInvoices.dialogs.poOverage.skippedError', {
              amount: money(info.overageCents, info.currencyCode ?? undefined),
              poLabel: formatPoLabel(info.poNumber),
              defaultValue:
                `Skipped due to PO overage (${formatPoLabel(info.poNumber)}): `
                + `over by ${money(info.overageCents, info.currencyCode ?? undefined)}.`,
            });
        }
      }

      const groupedTargets = toGenerate.map((period) => ({
        groupKey: `child-selection:${period.executionIdentityKey}`,
        selectorInputs: [period.selectorInput],
        billingCycleId: period.billingCycleId ?? null,
        billingProfileId: selectedSelectionGroups.find((group) =>
          group.selectorInputs.some((selector) => selector.executionWindow.identityKey === period.executionIdentityKey),
        )?.billingProfileId,
      }));
      const runResult = await generateGroupedInvoicesAsRecurringBillingRun({
        groupedTargets,
        allowPoOverage: decision === 'allow',
      });
      if (isReturnedActionError(runResult)) {
        setErrors({ generation: getErrorMessage(runResult) });
        return;
      }
      const ackFailures = runResult.failures.filter(isUnreportedUsageAckRequiredFailure);
      const nextSkipTargets: Record<string, SkipPeriodDialogTarget> = {};
      for (const failure of runResult.failures) {
        if (isUnreportedUsageAckRequiredFailure(failure)) {
          continue;
        }
        const label = resolveRecurringFailureLabel(failure);
        newErrors[label] = localizeRecurringFailure(t, failure);
        if (failure.code === 'NO_BILLABLE_ACTIVITY') {
          const matchedMembers = resolveFailureMembers(failure, groupedTargets);
          const skipTarget = matchedMembers.length > 0
            ? buildSkipTargetFromMembers(matchedMembers, label)
            : null;
          if (skipTarget) {
            nextSkipTargets[label] = skipTarget;
          }
        }
      }

      if (Object.keys(newErrors).length > 0) {
        setErrors(newErrors);
        setGenerateFailureSkipTargets(nextSkipTargets);
      }
      if (ackFailures.length > 0) {
        setUnreportedUsageAckState({
          isOpen: true,
          retry: { kind: 'grouped', groupedTargets, allowPoOverage: decision === 'allow' },
          failures: ackFailures,
          fromPreview: false,
        });
        return;
      }
      if (Object.keys(newErrors).length > 0) {
        return;
      }

      if (!hasCreatedInvoice(runResult)) return;
      setSelectedTargets(new Set());
      // Let onGenerateSuccess trigger refresh via refreshTrigger - no need to manually reload
      onGenerateSuccess();
    } finally {
      setIsGenerating(false);
    }
  };

  const handleReverseBillingCycle = async () => {
    if (!selectedCycleToReverse) return;

    setIsReversing(true);
    try {
      const result = await reverseRecurringInvoice({
        invoiceId: selectedCycleToReverse.invoiceId,
        billingCycleId: selectedCycleToReverse.billingCycleId,
      });
      if (isActionMessageError(result) || isActionPermissionError(result)) {
        setErrorOperation('reverse');
        setErrors({ [selectedCycleToReverse.client]: getErrorMessage(result) });
        setIsReversing(false);
        return;
      }
      setShowReverseDialog(false);
      setSelectedCycleToReverse(null);
      // Let onGenerateSuccess trigger refresh via refreshTrigger
      onGenerateSuccess();
    } catch (error) {
      setErrorOperation('reverse');
      setErrors({
        [selectedCycleToReverse.client]: error instanceof Error
          ? error.message
          : t('automaticInvoices.dialogs.reverse.error', {
            defaultValue: 'Failed to reverse recurring invoice',
          })
      });
    }
    setIsReversing(false);
  };

  const handleDeleteRecurringInvoice = async () => {
    if (!selectedCycleToDelete) return;

    setIsDeleting(true);
    setErrorOperation('delete');
    setErrors({});
    try {
      const result = await hardDeleteRecurringInvoice({
        invoiceId: selectedCycleToDelete.invoiceId,
        billingCycleId: selectedCycleToDelete.billingCycleId,
      });
      if (isActionMessageError(result) || isActionPermissionError(result)) {
        setErrors({ [selectedCycleToDelete.client]: getErrorMessage(result) });
        setIsDeleting(false);
        return;
      }
      setShowDeleteDialog(false);
      setSelectedCycleToDelete(null);
      onGenerateSuccess();
    } catch (error) {
      setErrors({
        [selectedCycleToDelete.client]: error instanceof Error
          ? error.message
          : t('automaticInvoices.dialogs.delete.error', {
            defaultValue: 'Failed to delete recurring invoice',
          })
      });
      setShowDeleteDialog(false);
    }
    setIsDeleting(false);
  };

  const handleGenerateFromPreview = async () => {
    if (previewState.previews.length === 0) return;

    setIsGeneratingFromPreview(true);
    setErrors({}); // Clear previous errors

    try {
      const overage = previewState.selectorInput ? await getPurchaseOrderOverageForSelectionInput(previewState.selectorInput) : null;
      if (isReturnedActionError(overage)) {
        setErrors({ preview: getErrorMessage(overage) });
        return;
      }
      if (overage && Number.isFinite(overage.overage_cents) && overage.overage_cents > 0) {
        setPoOverageSingleConfirm({
          isOpen: true,
          billingCycleId: previewState.billingCycleId,
          executionIdentityKey: previewState.executionIdentityKey,
          selectorInput: previewState.selectorInput,
          overageCents: overage.overage_cents,
          poNumber: overage.po_number ?? null,
          currencyCode: previewState.previews[0]?.data.currencyCode ?? null,
        });
        return;
      }

      const targets = previewState.selectorInput ? [
        {
          billingProfileId: previewState.previews[0]?.billingProfileId,
          ...buildRecurringRunTargetFromSelection({
            selectorInput: previewState.selectorInput,
            billingCycleId: previewState.billingCycleId,
          }),
          // Bind generation to exactly what this preview showed: a report or
          // pricing change since the preview refuses with a stale-preview
          // failure instead of silently billing different numbers.
          ...(previewState.expectedUsagePeriodTotals
            ? { expectedUsagePeriodTotals: previewState.expectedUsagePeriodTotals }
            : {}),
          ...(previewState.expectedRecurringPricingSources != null
            ? { expectedRecurringPricingSources: previewState.expectedRecurringPricingSources }
            : {}),
        },
      ] : [];
      const groupedTargets = previewState.previews.map(preview => ({
        groupKey: preview.previewGroupKey,
        selectorInputs: preview.selectorInputs,
        billingProfileId: preview.billingProfileId,
        billingCycleId: lastPreviewGroupsRef.current.find(group => group.groupKey === preview.previewGroupKey)?.billingCycleId ?? null,
        expectedUsagePeriodTotals: preview.expectedUsagePeriodTotals,
        expectedRecurringPricingSources: preview.expectedRecurringPricingSources,
      }));
      const runResult = targets.length > 0
        ? await generateInvoicesAsRecurringBillingRun({ targets })
        : await generateGroupedInvoicesAsRecurringBillingRun({ groupedTargets });
      if (isReturnedActionError(runResult)) {
        setErrors({ preview: getErrorMessage(runResult) });
        return;
      }
      if (runResult.failures.length > 0) {
        const ackFailures = runResult.failures.filter(isUnreportedUsageAckRequiredFailure);
        if (ackFailures.length === runResult.failures.length) {
          setUnreportedUsageAckState({
            isOpen: true,
            retry: targets.length > 0 ? { kind: 'targets', targets } : { kind: 'grouped', groupedTargets },
            failures: ackFailures,
            fromPreview: true,
          });
          return;
        }
        const firstFailure = runResult.failures[0];
        if (firstFailure.code === 'NO_BILLABLE_ACTIVITY') {
          setPreviewFailureCode('NO_BILLABLE_ACTIVITY');
          const matchedFromTargets = targets.length === 0
            ? resolveFailureMembers(firstFailure, groupedTargets)
            : [];
          const matchedMembers = matchedFromTargets.length > 0
            ? matchedFromTargets
            : readyRows.filter((member) =>
                previewState.previews.some((preview) =>
                  preview.selectorInputs.some(
                    (selectorInput) => selectorInput.executionWindow.identityKey === member.executionIdentityKey,
                  ),
                ),
              );
          setPreviewFailureSkipTarget(buildSkipTargetFromMembers(matchedMembers, 'preview'));
        }
        setErrors({
          preview: localizeRecurringFailure(t, firstFailure)
            || t('automaticInvoices.dialogs.preview.generateError', {
              defaultValue: 'Failed to generate invoice from preview',
            }),
        });
        return;
      }
      if (!hasCreatedInvoice(runResult, true)) return;
      setShowPreviewDialog(false); // Close dialog on success
      setPreviewState({
        previews: [],
        invoiceCount: 0,
        billingCycleId: null,
        executionIdentityKey: null,
        selectorInput: null,
        expectedUsagePeriodTotals: null,
      }); // Reset preview state
      onGenerateSuccess(); // Refresh data lists
    } catch (err) {
      setErrors({
        preview: err instanceof Error
          ? err.message
          : t('automaticInvoices.dialogs.preview.generateError', {
            defaultValue: 'Failed to generate invoice from preview',
          }),
      });
    } finally {
      setIsGeneratingFromPreview(false);
    }
  };

  const handlePoOverageSingleConfirm = async () => {
    if (!poOverageSingleConfirm.selectorInput) {
      return;
    }

    const { selectorInput } = poOverageSingleConfirm;
    setPoOverageSingleConfirm({
      isOpen: false,
      billingCycleId: null,
      executionIdentityKey: null,
      selectorInput: null,
      overageCents: 0,
      poNumber: null,
      currencyCode: null,
    });

    setIsGeneratingFromPreview(true);
    setErrors({});

    try {
      const targets = [
        {
          billingProfileId: previewState.previews[0]?.billingProfileId,
          ...buildRecurringRunTargetFromSelection({
            selectorInput,
            billingCycleId: poOverageSingleConfirm.billingCycleId,
          }),
          // Still a from-preview generation: keep the previewed period-total
          // identity binding across the PO-overage confirmation.
          ...(previewState.expectedUsagePeriodTotals
            ? { expectedUsagePeriodTotals: previewState.expectedUsagePeriodTotals }
            : {}),
          ...(previewState.expectedRecurringPricingSources != null
            ? { expectedRecurringPricingSources: previewState.expectedRecurringPricingSources }
            : {}),
        },
      ];
      const runResult = await generateInvoicesAsRecurringBillingRun({
        targets,
        allowPoOverage: true,
      });
      if (isReturnedActionError(runResult)) {
        setErrors({ preview: getErrorMessage(runResult) });
        return;
      }
      if (runResult.failures.length > 0) {
        const ackFailures = runResult.failures.filter(isUnreportedUsageAckRequiredFailure);
        if (ackFailures.length === runResult.failures.length) {
          setUnreportedUsageAckState({
            isOpen: true,
            retry: { kind: 'targets', targets, allowPoOverage: true },
            failures: ackFailures,
            fromPreview: true,
          });
          return;
        }
        setErrors({
          preview: localizeRecurringFailure(t, runResult.failures[0]) || 'Failed to generate invoice from preview',
        });
        return;
      }
      if (!hasCreatedInvoice(runResult, true)) return;
      setShowPreviewDialog(false);
      setPreviewState({
        previews: [],
        invoiceCount: 0,
        billingCycleId: null,
        executionIdentityKey: null,
        selectorInput: null,
        expectedUsagePeriodTotals: null,
      });
      onGenerateSuccess();
    } catch (err) {
      setErrors({
        preview: err instanceof Error ? err.message : 'Failed to generate invoice from preview',
      });
    } finally {
      setIsGeneratingFromPreview(false);
    }
  };

  /**
   * Retries the captured generation request with the explicit
   * acknowledgement that unreported usage services are omitted from the
   * invoice. The omitted obligations are not consumed server-side and stay
   * billable once their usage is reported.
   */
  const handleAcknowledgeUnreportedUsage = async () => {
    const { retry, fromPreview } = unreportedUsageAckState;
    setUnreportedUsageAckState({ isOpen: false, retry: null, failures: [], fromPreview: false });
    if (!retry) {
      return;
    }

    if (fromPreview) {
      setIsGeneratingFromPreview(true);
    } else {
      setIsGenerating(true);
      setErrorOperation('finalize');
    }
    setErrors({});
    try {
      const runResult = retry.kind === 'grouped'
        ? await generateGroupedInvoicesAsRecurringBillingRun({
            groupedTargets: retry.groupedTargets,
            allowPoOverage: retry.allowPoOverage,
            acknowledgeUnreportedUsage: true,
          })
        : await generateInvoicesAsRecurringBillingRun({
            targets: retry.targets,
            allowPoOverage: retry.allowPoOverage,
            acknowledgeUnreportedUsage: true,
          });
      if (isReturnedActionError(runResult)) {
        setErrors(fromPreview
          ? { preview: getErrorMessage(runResult) }
          : { generation: getErrorMessage(runResult) });
        return;
      }
      if (runResult.failures.length > 0) {
        const newErrors: { [key: string]: string } = {};
        for (const failure of runResult.failures) {
          const label = fromPreview ? 'preview' : resolveRecurringFailureLabel(failure);
          newErrors[label] = localizeRecurringFailure(t, failure);
        }
        setErrors(newErrors);
        return;
      }
      if (!hasCreatedInvoice(runResult, fromPreview)) return;
      if (fromPreview) {
        setShowPreviewDialog(false);
        setPreviewState({
          previews: [],
          invoiceCount: 0,
          billingCycleId: null,
          executionIdentityKey: null,
          selectorInput: null,
          expectedUsagePeriodTotals: null,
        });
      }
      setSelectedTargets(new Set());
      onGenerateSuccess();
    } finally {
      if (fromPreview) {
        setIsGeneratingFromPreview(false);
      } else {
        setIsGenerating(false);
      }
    }
  };

  // Removed company drawer handler (migrated to client-only flow)

  const handleRecurringHistoryRowClick = (record: InvoicedPeriod) => {
    const subtab = isInvoiceDraftStatus(record.invoiceStatus) ? 'drafts' : 'finalized';
    const params = new URLSearchParams();
    params.set('tab', 'invoicing');
    params.set('subtab', subtab);
    params.set('invoiceId', record.invoiceId);
    router.push(`/msp/billing?${params.toString()}`);
  };

  // Each section gates its own first load independently so the screen renders
  // immediately instead of waiting behind one combined spinner. The fix-list +
  // Ready-to-Invoice block shares the slow due-work fetch; the History table loads
  // on its own (separate, independent server action).
  const isHistoryInitialLoading = !invoicedInitialLoadDone.current && isInvoicedLoading;

  return (
  // Removed TooltipProvider wrapper
      <>
      <div className="space-y-8">
        {loadError ? (
          <Alert variant="destructive" className="relative">
            <AlertDescription>
              <button
                id="dismiss-load-error-button"
                className="absolute top-2 right-2"
                onClick={() => setLoadError(null)}
              >
                <X className="h-4 w-4" />
              </button>
              <p>{loadError}</p>
              <Button
                id="retry-load-button"
                variant="outline"
                size="sm"
                className="mt-2"
                onClick={() => {
                  setLoadError(null);
                  // Reset to page 1 to trigger a fresh load
                  setCurrentReadyPage(1);
                  setInvoicedCurrentPage(1);
                }}
              >
                {t('common.actions.retry', { defaultValue: 'Retry' })}
              </Button>
            </AlertDescription>
          </Alert>
        ) : null}
        <div
          className="sr-only"
          role="status"
          aria-live="polite"
          data-testid="automatic-invoices-loading-status"
        >
          {isPeriodsLoading
            ? t('automaticInvoices.loading.candidates', { defaultValue: 'Loading invoice candidates.' })
            : ''}
        </div>
        <div
          aria-busy={isPeriodsLoading}
          data-testid="automatic-invoices-due-work-region"
        >
          {needsApprovalParentGroups.length > 0 ? (
            <div className="mb-6 rounded-md border border-warning/40 bg-warning/5 p-4" data-testid="needs-approval-section">
              <h2 className="text-lg font-semibold">
                {t('automaticInvoices.ready.needsApproval.title', {
                  defaultValue: 'Needs Approval',
                })}
              </h2>
              <p className="mt-1 text-sm text-muted-foreground">
                {t('automaticInvoices.ready.needsApproval.description', {
                  defaultValue: 'These recurring windows contain billable time that is not approved yet. The entire invoice window is blocked until approvals are complete.',
                })}
              </p>
              <div className="mt-4 space-y-3">
                {needsApprovalParentGroups.map((group) => {
                  const blockedEntryCount = group.candidate.approvalBlockedEntryCount ?? 0;
                  return (
                    <div
                      key={`needs-approval-${group.parentSummary.candidateKey}`}
                      className="rounded-md border border-warning/30 bg-background/90 p-3"
                      data-testid={`needs-approval-row-${group.parentSummary.candidateKey}`}
                    >
                      <div className="flex flex-col gap-3 md:flex-row md:items-start md:justify-between">
                        <div className="space-y-1 text-sm">
                          <div className="font-medium">
                            {group.parentSummary.clientName ?? t('common.labels.unknownClient', {
                              defaultValue: 'Unknown client',
                            })}
                          </div>
                          <div>
                            {t('automaticInvoices.ready.needsApproval.labels.servicePeriod', {
                              defaultValue: 'Service period',
                            })}: {group.parentSummary.servicePeriodLabel}
                          </div>
                          <div>
                            {t('automaticInvoices.ready.needsApproval.labels.invoiceWindow', {
                              defaultValue: 'Invoice window',
                            })}: {group.parentSummary.windowLabel}
                          </div>
                          <div className="text-warning">
                            {t('automaticInvoices.ready.needsApproval.unapprovedEntries', {
                              count: blockedEntryCount,
                              defaultValue: `${blockedEntryCount} unapproved ${blockedEntryCount === 1 ? 'entry' : 'entries'}`,
                            })}
                          </div>
                        </div>
                        <a
                          href={buildReviewApprovalsHref({
                            clientId: group.candidate.clientId,
                            windowStart: group.candidate.windowStart,
                            windowEnd: group.candidate.windowEnd,
                          })}
                          className="inline-flex items-center rounded-md border px-3 py-2 text-sm font-medium hover:bg-muted"
                        >
                          {t('automaticInvoices.ready.needsApproval.actions.reviewApprovals', {
                            defaultValue: 'Review Approvals',
                          })}
                        </a>
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
          ) : null}

          {/* Data-first toolbar: views · Filters popover · client search — one slim row,
              the grid sits immediately below. The "Ready to Invoice" heading and the
              three stacked filter rows (segmented views, quick-filter chips, date range)
              were collapsed here; rarely-touched refinements live behind the Filters
              popover so the table starts ~400px higher. */}
          <div className="mb-4 flex flex-wrap items-center gap-2">
            <div className="inline-flex flex-wrap items-center gap-1 rounded-lg border border-border bg-card p-1">
              {([
                { key: 'all', labelKey: 'automaticInvoices.views.all', default: 'All' },
                { key: 'ready', labelKey: 'automaticInvoices.views.ready', default: 'Ready' },
                { key: 'combinable', labelKey: 'automaticInvoices.views.combinable', default: 'Combinable' },
                { key: 'attention', labelKey: 'automaticInvoices.views.attention', default: 'Needs attention' },
                { key: 'notYetDue', labelKey: 'automaticInvoices.views.notYetDue', default: 'Not yet due' },
              ] as Array<{ key: AutomaticInvoiceViewKey; labelKey: string; default: string }>).map((tab) => {
                const isActive = activeView === tab.key;
                return (
                  <button
                    key={tab.key}
                    id={`automatic-invoices-view-${tab.key}`}
                    type="button"
                    onClick={() => setActiveView(tab.key)}
                    className={`inline-flex items-center gap-1.5 rounded-md px-3 py-1.5 text-sm font-medium transition-colors ${
                      isActive ? 'bg-primary-500 text-white shadow-sm' : 'text-muted-foreground hover:text-foreground'
                    }`}
                  >
                    {t(tab.labelKey, { defaultValue: tab.default })}
                    <span className={`text-2xs font-semibold ${isActive ? 'text-white/80' : 'text-muted-foreground'}`}>
                      {viewCounts[tab.key]}
                    </span>
                  </button>
                );
              })}
            </div>

            <Popover>
              <PopoverTrigger asChild>
                <button
                  type="button"
                  id="automatic-invoices-filters-button"
                  className={`inline-flex items-center gap-1.5 rounded-lg border px-3 py-1.5 text-sm font-medium transition-colors ${
                    activeFilterCount > 0
                      ? 'border-primary-200 bg-primary-50 text-primary-700'
                      : 'border-border bg-card text-muted-foreground hover:text-foreground'
                  }`}
                >
                  <Filter className="h-4 w-4" />
                  {t('automaticInvoices.filters.title', { defaultValue: 'Filters' })}
                  {activeFilterCount > 0 ? (
                    <span className="ml-0.5 inline-flex h-4 min-w-[1rem] items-center justify-center rounded-full bg-primary-500 px-1 text-2xs font-bold text-white">
                      {activeFilterCount}
                    </span>
                  ) : null}
                </button>
              </PopoverTrigger>
              <PopoverContent
                align="start"
                className="w-80"
                onInteractOutside={(event) => {
                  // Keep the Filters popover open while the user interacts with the
                  // nested DatePicker calendar, which portals its content outside
                  // this popover's DOM subtree.
                  const target = event.target as HTMLElement | null;
                  if (target?.closest('[data-radix-popper-content-wrapper]')) {
                    event.preventDefault();
                  }
                }}
              >
                <div className="mb-3 flex items-center justify-between">
                  <h4 className="text-2xs font-bold uppercase tracking-wide text-muted-foreground">
                    {t('automaticInvoices.filters.title', { defaultValue: 'Filters' })}
                  </h4>
                  {activeFilterCount > 0 ? (
                    <button
                      type="button"
                      id="automatic-invoices-filter-clear"
                      onClick={() => {
                        setChargeFilter('');
                        setCurrencyFilter('');
                        setWindowOpenOnly(false);
                        const resetRange: DateRange = { from: undefined, to: getTodayDate() };
                        setPendingDateRange(resetRange);
                        setAppliedDateRange(resetRange);
                      }}
                      className="inline-flex items-center gap-1 text-xs font-medium text-muted-foreground hover:text-foreground"
                    >
                      <X className="h-3 w-3" />
                      {t('automaticInvoices.filters.clear', { defaultValue: 'Clear' })}
                    </button>
                  ) : null}
                </div>
                <div className="space-y-3">
                  <div className="flex items-center justify-between">
                    <span className="text-sm text-foreground">
                      {t('automaticInvoices.filters.windowOpen', { defaultValue: 'Window open' })}
                    </span>
                    <Switch
                      id="automatic-invoices-filter-window-open"
                      size="sm"
                      checked={windowOpenOnly}
                      onCheckedChange={(checked) => setWindowOpenOnly(Boolean(checked))}
                    />
                  </div>
                  {availableChargeTypes.length > 0 ? (
                    <div className="flex items-center justify-between gap-3">
                      <span className="text-sm text-foreground">
                        {t('automaticInvoices.filters.charge', { defaultValue: 'Charge' })}
                      </span>
                      <select
                        id="automatic-invoices-filter-charge"
                        value={chargeFilter}
                        onChange={(event) => setChargeFilter(event.target.value as RecurringChargeTypeKey | '')}
                        className="rounded-md border border-border bg-card px-2 py-1 text-sm font-medium text-foreground focus:outline-none"
                      >
                        <option value="">{t('automaticInvoices.filters.any', { defaultValue: 'any' })}</option>
                        {availableChargeTypes.map((type) => (
                          <option key={type} value={type}>
                            {t(CHARGE_TAG_META[type].labelKey, { defaultValue: CHARGE_TAG_META[type].default })}
                          </option>
                        ))}
                      </select>
                    </div>
                  ) : null}
                  {availableCurrencies.length > 1 ? (
                    <div className="flex items-center justify-between gap-3">
                      <span className="text-sm text-foreground">
                        {t('automaticInvoices.filters.currency', { defaultValue: 'Currency' })}
                      </span>
                      <select
                        id="automatic-invoices-filter-currency"
                        value={currencyFilter}
                        onChange={(event) => setCurrencyFilter(event.target.value)}
                        className="rounded-md border border-border bg-card px-2 py-1 text-sm font-medium text-foreground focus:outline-none"
                      >
                        <option value="">{t('automaticInvoices.filters.any', { defaultValue: 'any' })}</option>
                        {availableCurrencies.map((code) => (
                          <option key={code} value={code}>{code}</option>
                        ))}
                      </select>
                    </div>
                  ) : null}
                  <div className="space-y-2 border-t border-border pt-3">
                    <DateRangePicker
                      id="billing-period-date-range"
                      label={t('automaticInvoices.ready.dateRange', {
                        defaultValue: 'Service period start date range',
                      })}
                      value={pendingDateRange}
                      onChange={(range) => setPendingDateRange(range)}
                    />
                    <Button
                      id="apply-billing-period-date-filter"
                      variant="outline"
                      size="sm"
                      className="w-full"
                      onClick={handleDateRangeSearch}
                    >
                      {t('automaticInvoices.ready.search', { defaultValue: 'Apply' })}
                    </Button>
                  </div>
                </div>
              </PopoverContent>
            </Popover>

            <Input
              id="filter-clients-input"
              type="text"
              placeholder={t('automaticInvoices.ready.filterPlaceholder', {
                defaultValue: 'Filter by client',
              })}
              containerClassName=""
              value={clientFilter}
              onChange={(e) => handleClientFilterChange(e.target.value)}
              className="w-64"
            />
          </div>

          {Object.keys(errors).length > 0 && (
            <Alert variant="destructive" className="relative mb-4">
              <AlertDescription>
                <button
                  onClick={() => setErrors({})}
                  className="absolute top-2 right-2 p-1 hover:bg-destructive/20 rounded-full transition-colors"
                  aria-label={t('common.actions.close', { defaultValue: 'Close' })}
                >
                  <X className="h-5 w-5" />
                </button>
                <h4 className="font-semibold mb-2">
                  {t(AUTOMATIC_INVOICE_ERROR_TITLE_KEYS[errorOperation], {
                    defaultValue:
                      errorOperation === 'delete'
                        ? 'Errors occurred while deleting invoices:'
                        : errorOperation === 'reverse'
                          ? 'Errors occurred while reversing invoices:'
                          : 'Errors occurred while finalizing invoices:',
                  })}
                </h4>
                <ul className="list-disc pl-5 space-y-1">
                  {Object.entries(errors).map(([client, errorMessage], index): React.JSX.Element => {
                    const skipTarget = generateFailureSkipTargets[client];
                    return (
                      <li key={client}>
                        <span className="font-medium">{client}:</span> {errorMessage}
                        {skipTarget ? (
                          <Button
                            id={`error-skip-period-button-${index}`}
                            variant="outline"
                            size="sm"
                            className="ml-2 h-7 text-xs"
                            onClick={() => openSkipPeriodDialog(skipTarget)}
                          >
                            {t('automaticInvoices.skip.action', { defaultValue: 'Skip period' })}
                          </Button>
                        ) : null}
                      </li>
                    );
                  })}
                </ul>
              </AlertDescription>
            </Alert>
          )}

          <LateHourlyTimeNotices notices={lateHourlyTime} />

          {materializationGaps.length > 0 ? (
            <Alert className="mb-4 border-warning/40 bg-warning/5" data-testid="recurring-materialization-gap-panel">
              <AlertDescription>
                <div className="flex items-start gap-3">
                  <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-warning" />
                  <div className="space-y-3">
                    <div className="space-y-2">
                      <h4 className="font-semibold">
                        {t('automaticInvoices.materializationGap.title', {
                          defaultValue: 'These billing schedules need to be rebuilt',
                        })}
                      </h4>
                      <p className="text-sm text-muted-foreground">
                        {t('automaticInvoices.materializationGap.description', {
                          defaultValue: 'A billing schedule changed for these clients, so their upcoming charges are out of date and cannot be invoiced yet. Rebuilding updates the charges to match the current schedule. Charges that were already invoiced are not affected.',
                        })}
                      </p>
                      <div className="flex flex-wrap items-center gap-3">
                        <Button
                          id="fix-all-service-periods"
                          variant="default"
                          size="sm"
                          onClick={handleFixAllServicePeriods}
                          disabled={isRepairingAll}
                        >
                          {isRepairingAll
                            ? t('automaticInvoices.materializationGap.fixAllBusy', { defaultValue: 'Rebuilding…' })
                            : t('automaticInvoices.materializationGap.fixAll', { defaultValue: 'Fix all' })}
                        </Button>
                        {repairAllMessage ? (
                          <span className="text-sm text-muted-foreground" data-testid="fix-all-result">
                            {repairAllMessage}
                          </span>
                        ) : null}
                      </div>
                    </div>
                    <ul className="space-y-3">
                      {materializationGaps.map((gap) => (
                        <li
                          key={gap.selectionKey}
                          className="rounded-md border border-warning/30 bg-background/80 px-3 py-3"
                          data-testid={`recurring-materialization-gap-${gap.selectionKey}`}
                        >
                          <div className="flex flex-col gap-3 md:flex-row md:items-start md:justify-between">
                            <div className="space-y-1 text-sm">
                              <div className="font-medium">
                                {gap.clientName ?? t('common.labels.unknownClient', { defaultValue: 'Unknown client' })}
                              </div>
                              <div className="text-muted-foreground">{gap.detail}</div>
                              <div>
                                {t('automaticInvoices.materializationGap.labels.servicePeriod', {
                                  defaultValue: 'Service period',
                                })}: {gap.servicePeriodStart} to {gap.servicePeriodEnd}
                              </div>
                              <div>
                                {t('automaticInvoices.materializationGap.labels.invoiceWindow', {
                                  defaultValue: 'Invoice window',
                                })}: {gap.invoiceWindowStart} to {gap.invoiceWindowEnd}
                              </div>
                              <div className="break-all text-xs text-muted-foreground">
                                {t('automaticInvoices.materializationGap.labels.scheduleKey', {
                                  defaultValue: 'Schedule key',
                                })}: {gap.scheduleKey}
                              </div>
                            </div>
                            <div className="flex flex-col items-start gap-2">
                              <a
                                href={buildServicePeriodRepairHref(gap.scheduleKey)}
                                className="inline-flex items-center rounded-md border px-3 py-2 text-sm font-medium hover:bg-muted"
                              >
                                {t('automaticInvoices.materializationGap.reviewLink', {
                                  defaultValue: 'Review Service Periods',
                                })}
                              </a>
                              <span className="text-xs text-muted-foreground">
                                {t('automaticInvoices.materializationGap.helpText', {
                                  defaultValue: 'Repair the canonical service-period records instead of generating a compatibility invoice row.',
                                })}
                              </span>
                            </div>
                          </div>
                        </li>
                      ))}
                    </ul>
                  </div>
                </div>
              </AlertDescription>
            </Alert>
          ) : null}

          {/* Selection / summary bar */}
          <div
            className={`sticky top-0 z-10 mb-3 flex flex-wrap items-center gap-x-4 gap-y-2 rounded-lg border px-4 py-3 shadow-sm ${
              hasSelection
                ? 'border-transparent bg-gradient-to-r from-primary-600 to-primary-500 text-primary-foreground dark:from-primary-700 dark:to-primary-600'
                : 'border-border bg-card text-foreground'
            }`}
            data-testid="automatic-invoices-summary-bar"
          >
            {hasSelection ? (
              <>
                <div className="shrink-0 leading-tight">
                  <span className="block text-sm font-semibold">
                    {t('automaticInvoices.summary.selected', {
                      count: selectedExecutionRows.length,
                      defaultValue: `${selectedExecutionRows.length} selected`,
                    })}
                  </span>
                  <span className="block text-xs text-primary-foreground/80">
                    {t('automaticInvoices.summary.breakdown', {
                      invoices: selectionInvoiceCount,
                      combine: selectionCombineCount,
                      separate: selectionSeparateCount,
                      defaultValue: `${selectionInvoiceCount} invoice(s) · ${selectionCombineCount} combined · ${selectionSeparateCount} separate`,
                    })}
                  </span>
                </div>
                {selectedSelectionGroups.map((group, index) => (
                  <BillingProfilePicker
                    key={group.groupKey}
                    id={`automatic-invoice-billing-profile-${index}`}
                    clientId={group.selectorInputs[0]?.clientId}
                    loadProfiles={getClientBillingProfilesForBilling}
                    value={group.billingProfileId}
                    onChange={(billingProfileId) => {
                      setSelectedBillingProfiles((current) => ({ ...current, [group.groupKey]: billingProfileId ?? undefined }));
                    }}
                    label={t('automaticInvoices.billingProfile.label', {
                      client: readyRows.find((row) => row.clientId === group.selectorInputs[0]?.clientId)?.clientName ?? '',
                      index: index + 1,
                      defaultValue: 'Billing profile — {{client}}, invoice {{index}}',
                    })}
                    unassignedLabel={t('automaticInvoices.billingProfile.automatic', { defaultValue: 'Use the profile assigned to the selected work' })}
                    disabled={isGenerating || isPreviewLoading || isGeneratingFromPreview}
                    className="w-64 max-w-full shrink-0 [&>div]:mb-0 [&_label]:mb-0.5 [&_label]:truncate [&_label]:text-xs [&_label]:text-primary-foreground/90 [&_button]:bg-card [&_button]:text-card-foreground [&_button]:hover:bg-muted"
                  />
                ))}
                <div className="ml-auto text-right leading-tight">
                  {selectionKnownCents > 0 ? (
                    <>
                      <div className="font-semibold font-mono tabular-nums">{money(selectionKnownCents, selectionCurrencyCode)}</div>
                      <div className="text-2xs text-primary-foreground/80">
                        {selectionAtGenerationCount > 0
                          ? t('automaticInvoices.summary.knownPlusAtGeneration', {
                              count: selectionAtGenerationCount,
                              defaultValue: `known now · ${selectionAtGenerationCount} calculated at generation`,
                            })
                          : t('automaticInvoices.summary.knownNow', { defaultValue: 'known now' })}
                      </div>
                    </>
                  ) : (
                    <>
                      <div className="text-sm font-semibold">
                        {t('automaticInvoices.amount.atGeneration', { defaultValue: 'Calculated at generation' })}
                      </div>
                      <div className="text-2xs text-primary-foreground/80">
                        {t('automaticInvoices.summary.atGenerationLines', {
                          count: selectionAtGenerationCount,
                          defaultValue: `${selectionAtGenerationCount} line item${selectionAtGenerationCount === 1 ? '' : 's'}`,
                        })}
                      </div>
                    </>
                  )}
                </div>
                <div className="flex items-center gap-2">
                  <Button
                    id="preview-selected-button"
                    variant="outline"
                    className="border-primary-foreground/40 bg-primary-foreground/10 text-primary-foreground hover:bg-primary-foreground/20 hover:text-primary-foreground"
                    onClick={() => {
                      if (selectedSelectionGroups.length > 0) {
                        handlePreviewSelection(selectedSelectionGroups);
                      }
                    }}
                    disabled={selectedSelectionGroups.length === 0 || isPreviewLoading}
                  >
                    <Eye className="mr-2 h-4 w-4" />
                    {isPreviewLoading
                      ? t('common.actions.loading', { defaultValue: 'Loading...' })
                      : t('automaticInvoices.actions.previewSelected', { defaultValue: 'Preview Selected' })}
                  </Button>
                  <Button
                    id="generate-invoices-button"
                    variant="outline"
                    className="border-card bg-card text-primary-700 hover:bg-muted"
                    onClick={handleGenerateInvoices}
                    disabled={generatableSelectedExecutionRows.length === 0 || isGenerating}
                  >
                    <FileText className="mr-2 h-4 w-4" />
                    {isGenerating
                      ? t('manualInvoices.actions.processing', { defaultValue: 'Processing...' })
                      : t('automaticInvoices.actions.generateSelected', {
                          count: generatableSelectedExecutionRows.length,
                          defaultValue: `Generate Invoices (${generatableSelectedExecutionRows.length})`,
                        })}
                  </Button>
                </div>
              </>
            ) : (
              // Resting state: just the hint. Disabled Preview/Generate buttons
              // teach nothing — the action bar fills in once a row is checked.
              <span className="text-sm font-medium text-muted-foreground">
                {t('automaticInvoices.summary.empty', {
                  defaultValue: 'Select groups or line items to preview or generate invoices.',
                })}
              </span>
            )}
          </div>

          {/* LEVERAGE: friction datatable-column-sizing — column proportions here are coaxed via
              per-column dataIndex tricks (select/tags → compact ids) + mixed px/% widths because
              DataTable's auto-fit overrides plain widths; a first-class "column width spec" on
              DataTable would remove this dance. */}
          {isPeriodsLoading ? (
            <BillingTableSkeleton columns={6} />
          ) : (
          <DataTable
            id="automatic-invoices-table"
            key={`${currentReadyPage}-${pageSize}-${activeView}`}
            data={automaticInvoiceDisplayRows as unknown as RecurringInvoiceParentGroup[]}
            columns={[
              {
                title: (
                  <div className="flex justify-center">
                    <Checkbox
                      id="select-all"
                      checked={allGroupsFullySelected}
                      indeterminate={!allGroupsFullySelected && hasAnyGroupSelection}
                      onChange={handleSelectAll}
                      disabled={readyParentGroups.length === 0}
                    />
                  </div>
                ),
                dataIndex: 'select',
                width: '48px',
                sortable: false,
                headerClassName: 'px-2 text-center',
                cellClassName: 'px-2 text-center align-top',
                render: (_: unknown, rowRecord: unknown) => {
                  const record = rowRecord as AutomaticInvoiceDisplayRow;
                  if (record.kind === 'member') {
                    const isChildSelected = selectedTargets.has(childSelectionKeyForMember(record.member));
                    return (
                      <div className="flex justify-center">
                        <Checkbox
                          id={`select-child-${record.group.parentSummary.parentGroupKey}-${record.member.executionIdentityKey}`}
                          checked={isChildSelected}
                          disabled={!record.member.canGenerate}
                          onChange={(event: React.ChangeEvent<HTMLInputElement>) => {
                            event.stopPropagation();
                            handleSelectChild(record.group, record.member, event);
                          }}
                        />
                      </div>
                    );
                  }
                  const group = record.group;
                  const isParentSelected = selectedTargets.has(group.parentSummary.parentSelectionKey);
                  const selectedChildrenCount = group.childExecutionRows.filter((member) =>
                    selectedTargets.has(childSelectionKeyForMember(member)),
                  ).length;
                  const isPartiallySelected = !isParentSelected && selectedChildrenCount > 0;
                  return (
                    <div className="flex justify-center">
                      <Checkbox
                        id={`select-${group.parentSummary.parentGroupKey}`}
                        checked={isParentSelected}
                        indeterminate={isPartiallySelected}
                        disabled={!group.parentSummary.canGenerate || !group.parentSummary.isCombinable}
                        onClick={(event: React.MouseEvent<HTMLInputElement>) => {
                          event.stopPropagation();
                          parentGroupRangeSelect.handleSelect(group.parentSummary.parentSelectionKey, {
                            shiftKey: event.shiftKey,
                            selected: !isParentSelected,
                          });
                          // Keep native checkbox activation: cancelling the click
                          // restores the old checked state after React updates it.
                        }}
                        onChange={() => { /* controlled via onClick for shift-range support */ }}
                      />
                    </div>
                  );
                },
              },
              {
                title: t('automaticInvoices.ready.columns.group', { defaultValue: 'Client / Group' }),
                dataIndex: 'title',
                width: '34%',
                sortable: false,
                headerClassName: 'text-2xs uppercase tracking-wide',
                cellClassName: 'align-top',
                render: (_: unknown, rowRecord: unknown) => {
                  const record = rowRecord as AutomaticInvoiceDisplayRow;
                  if (record.kind === 'member') {
                    const member = record.member;
                    const assignmentContext = translateAssignmentContext(getRecurringAssignmentContext(member));
                    const nonContractSelection = parseNonContractSelectionFromScheduleKey(member.scheduleKey ?? null);
                    const childTitle =
                      member.contractName?.trim()
                      || assignmentContext
                      || member.contractLineName?.trim()
                      || member.executionIdentityKey;
                    const cadenceSourceBadge = formatCadenceSourceBadge(member.cadenceSource);
                    const cadenceSource = cadenceSourceBadge.labelKey
                      ? t(cadenceSourceBadge.labelKey, { defaultValue: cadenceSourceBadge.label })
                      : cadenceSourceBadge.label;
                    const billingTiming = member.duePosition === 'advance'
                      ? t('recurringServicePeriods.values.advance', { defaultValue: 'Advance' })
                      : t('recurringServicePeriods.values.arrears', { defaultValue: 'Arrears' });
                    return (
                      <div className="min-w-0 space-y-0.5 pl-8">
                        <div className="flex items-center gap-2 font-medium leading-snug">
                          <span className="min-w-0 truncate">{childTitle}</span>
                          {distinctChargeTags([member]).map(({ type }) => renderChargeTag(type, 1))}
                        </div>
                        {member.contractLineName?.trim() && member.contractLineName.trim() !== childTitle ? (
                          <div className="text-xs text-muted-foreground">{member.contractLineName.trim()}</div>
                        ) : null}
                        {(member as { blockDueDate?: string | null }).blockDueDate ? (
                          <div className="text-xs text-muted-foreground" data-testid={`prepaid-block-due-${member.executionIdentityKey}`}>
                            {t('automaticInvoices.executionRows.prepaidBlock.due', {
                              defaultValue: '{{trigger}} · due {{date}}',
                              trigger: t(
                                `automaticInvoices.executionRows.prepaidBlock.trigger.${(member as { blockTriggerKind?: string | null }).blockTriggerKind ?? 'manual'}`,
                                { defaultValue: 'Prepaid block' },
                              ),
                              date: (member as { blockDueDate?: string | null }).blockDueDate,
                            })}
                          </div>
                        ) : null}
                        {(member.warnings ?? [])
                          .filter((warning) => warning.code === 'stale_pending_prepaid_block')
                          .map((warning) => (
                            <div
                              key={warning.code}
                              className="text-xs text-warning"
                              data-testid={`stale-pending-prepaid-block-warning-${member.executionIdentityKey}`}
                            >
                              {t('automaticInvoices.executionRows.prepaidBlock.stalePendingWarning', {
                                count: warning.entryCount,
                                defaultValue: warning.message,
                              })}
                            </div>
                          ))}
                        {nonContractSelection ? (
                          <div className="text-xs text-muted-foreground" data-testid={`non-contract-child-${member.executionIdentityKey}`}>
                            {t('automaticInvoices.executionRows.assignmentContext.unresolvedWork', { defaultValue: 'Unresolved work' })}
                          </div>
                        ) : null}
                        <div className="text-xs text-muted-foreground">{cadenceSource} · {billingTiming}</div>
                        {member.attribution?.isComplete === false ? (
                          <div className="text-xs text-warning" data-testid={`child-attribution-warning-${member.executionIdentityKey}`}>
                            {t('automaticInvoices.executionRows.attributionWarning', { defaultValue: 'Assignment attribution metadata missing' })}
                          </div>
                        ) : null}
                      </div>
                    );
                  }

                  const group = record.group;
                  const isExpanded = expandedParentGroups.has(group.parentSummary.parentGroupKey);
                  const contractNames = Array.from(new Set(
                    group.childExecutionRows.map((member) => member.contractName?.trim()).filter((name): name is string => Boolean(name)),
                  ));
                  const contractLineNames = Array.from(new Set(
                    group.childExecutionRows.map((member) => member.contractLineName?.trim()).filter((name): name is string => Boolean(name)),
                  ));
                  const contractMetadataMissingCount = group.childExecutionRows.filter((member) => member.attribution?.isComplete === false).length;
                  const assignmentContexts = Array.from(new Set(
                    group.childExecutionRows.map((member) => getRecurringAssignmentContext(member)).filter((value): value is string => Boolean(value)),
                  ));
                  const attributionSummaryLabels = group.candidate.attributionSummary?.labels ?? [];
                  const assignmentLabels = Array.from(new Set([...attributionSummaryLabels, ...assignmentContexts]));
                  const shouldShowAssignmentContexts = !isExpanded && contractNames.length === 0 && contractLineNames.length === 0 && assignmentLabels.length > 0;
                  const poScope = group.candidate.purchaseOrderScopeKey?.trim();
                  const currencyCode = group.candidate.currencyCode?.trim();
                  return (
                    <div className="flex min-w-0 items-start gap-2">
                      <Button
                        id={`toggle-group-${group.parentSummary.parentGroupKey}`}
                        variant="ghost"
                        size="sm"
                        className="mt-0.5 h-7 w-7 shrink-0 p-0"
                        onClick={(event) => {
                          event.stopPropagation();
                          toggleParentGroupExpansion(group.parentSummary.parentGroupKey);
                        }}
                        aria-label={isExpanded
                          ? t('automaticInvoices.groups.actions.collapse', { defaultValue: 'Collapse' })
                          : t('automaticInvoices.groups.actions.expand', { defaultValue: 'Expand' })}
                      >
                        {isExpanded ? <ChevronDown className="h-4 w-4" /> : <ChevronRight className="h-4 w-4" />}
                      </Button>
                      <div className="min-w-0 space-y-1">
                        <div className="break-words font-semibold leading-snug">
                          {group.parentSummary.clientName ?? t('common.labels.unknownClient', { defaultValue: 'Unknown client' })}
                          {(() => {
                            const tags = distinctChargeTags(group.childExecutionRows);
                            return tags.length > 0 ? (
                              <span className="ml-2 inline-flex gap-1 align-middle">
                                {tags.map(({ type, count }) => renderChargeTag(type, count))}
                              </span>
                            ) : null;
                          })()}
                        </div>
                        <div className="flex flex-wrap items-center gap-x-1.5 gap-y-1 text-xs text-muted-foreground">
                          {/* A single charge names its line; multiple charges show a count.
                              Currency only when the page mixes currencies. Items joined by "·". */}
                          {(() => {
                            const meta: React.ReactNode[] = [
                              group.parentSummary.childCount === 1 && contractLineNames.length === 1 ? (
                                <span key="line" className="truncate" title={contractLineNames[0]}>{contractLineNames[0]}</span>
                              ) : (
                                <span key="line" title={contractLineNames.length > 0 ? contractLineNames.join(', ') : undefined}>
                                  {t('automaticInvoices.groups.item', {
                                    count: group.parentSummary.childCount,
                                    defaultValue: `${group.parentSummary.childCount} line item${group.parentSummary.childCount === 1 ? '' : 's'}`,
                                  })}
                                </span>
                              ),
                            ];
                            if (currencyCode && availableCurrencies.length > 1) {
                              meta.push(<span key="currency">{currencyCode}</span>);
                            }
                            if (poScope) {
                              meta.push(<span key="po" title={poScope}>{formatPoLabel(poScope)}</span>);
                            }
                            return meta.flatMap((node, index) =>
                              index === 0
                                ? [node]
                                : [<span key={`sep-${index}`} aria-hidden="true" className="text-muted-foreground/50">·</span>, node],
                            );
                          })()}
                        </div>
                        {!group.parentSummary.isCombinable && group.parentSummary.incompatibilityReasons.length > 0 ? (
                          <div className="text-xs text-muted-foreground" data-testid={`combinability-reasons-${group.parentSummary.parentGroupKey}`}>
                            {group.parentSummary.incompatibilityReasons
                              .map((reasonKey) => t(`automaticInvoices.incompatibilityReasons.${reasonKey}`, { defaultValue: AUTOMATIC_INVOICE_INCOMPATIBILITY_LABELS[reasonKey] }))
                              .join(', ')}
                          </div>
                        ) : null}
                        {!group.parentSummary.canGenerate && group.parentSummary.blockedReason && !group.parentSummary.notYetDue ? (
                          <div className="text-xs text-muted-foreground">{formatBlockedReason(group.parentSummary.blockedReason)}</div>
                        ) : null}
                        {shouldShowAssignmentContexts ? assignmentLabels.map((contextValue) => (
                          <div
                            key={`${group.parentSummary.candidateKey}:assignment:${contextValue}`}
                            className="text-xs text-muted-foreground"
                            data-testid={`contract-assignment-context-${group.parentSummary.candidateKey}`}
                          >
                            {translateAssignmentContext(contextValue)}
                          </div>
                        )) : null}
                        {contractMetadataMissingCount > 0 ? (
                          <div className="text-xs text-warning" data-testid={`contract-metadata-warning-${group.parentSummary.candidateKey}`}>
                            {t('automaticInvoices.groups.attributionMetadataMissing', {
                              count: contractMetadataMissingCount,
                              defaultValue: `Assignment attribution metadata missing (${contractMetadataMissingCount} line item${contractMetadataMissingCount === 1 ? '' : 's'})`,
                            })}
                          </div>
                        ) : null}
                      </div>
                    </div>
                  );
                },
              },
              {
                title: t('automaticInvoices.ready.columns.status', { defaultValue: 'Status' }),
                dataIndex: 'status',
                width: '120px',
                sortable: false,
                headerClassName: 'text-2xs uppercase tracking-wide',
                cellClassName: 'align-top',
                render: (_: unknown, rowRecord: unknown) => {
                  const record = rowRecord as AutomaticInvoiceDisplayRow;
                  if (record.kind === 'member') {
                    return null;
                  }
                  const summary = record.group.parentSummary;
                  const monthEndCloseEligible = record.group.candidate.monthEndCloseEligible === true;
                  const rowSkipTarget = summary.noBillableActivity
                    ? buildSkipTargetFromMembers(record.group.childExecutionRows)
                    : null;
                  return (
                    <div className="space-y-0.5">
                      {renderStatusPill(summary, countSeparateInvoices(record.group.childExecutionRows))}
                      {summary.noBillableActivity ? (
                        <div
                          className="text-xs text-muted-foreground"
                          data-testid={`no-billable-activity-detail-${record.group.parentSummary.candidateKey}`}
                        >
                          {t('automaticInvoices.noBillableActivity.detail', {
                            defaultValue: 'No approved time or usage is dated in this period.',
                          })}
                        </div>
                      ) : null}
                      {summary.noBillableActivity && rowSkipTarget ? (
                        <Button
                          id={`skip-period-${record.group.parentSummary.parentGroupKey}`}
                          variant="outline"
                          size="sm"
                          className="mt-1 h-7 text-xs font-medium"
                          onClick={(event) => {
                            event.stopPropagation();
                            openSkipPeriodDialog(rowSkipTarget);
                          }}
                        >
                          {t('automaticInvoices.skip.action', {
                            defaultValue: 'Skip period',
                          })}
                        </Button>
                      ) : null}
                      {summary.notYetDue && summary.availableOnDate ? (
                        <div className="text-xs text-muted-foreground">
                          {t('automaticInvoices.window.opensOn', {
                            date: formatDate(summary.availableOnDate, { timeZone: 'UTC', year: 'numeric', month: 'short', day: 'numeric' }),
                            defaultValue: `Opens ${formatDate(summary.availableOnDate, { timeZone: 'UTC', year: 'numeric', month: 'short', day: 'numeric' })}`,
                          })}
                        </div>
                      ) : null}
                      {summary.notYetDue && monthEndCloseEligible ? (
                        <Button
                          id={`month-end-close-${record.group.parentSummary.parentGroupKey}`}
                          variant="outline"
                          size="sm"
                          className="mt-1 h-7 text-xs font-medium"
                          onClick={(event) => {
                            event.stopPropagation();
                            setMonthEndCloseGroup(record.group);
                          }}
                        >
                          {t('automaticInvoices.monthEndClose.action', {
                            defaultValue: 'Generate month-end invoice',
                          })}
                        </Button>
                      ) : null}
                    </div>
                  );
                },
              },
              {
                title: t('automaticInvoices.ready.columns.servicePeriod', { defaultValue: 'Service Period' }),
                dataIndex: 'servicePeriod',
                width: '128px',
                sortable: false,
                headerClassName: 'text-2xs uppercase tracking-wide',
                cellClassName: 'align-top',
                render: (_: unknown, rowRecord: unknown) => {
                  const record = rowRecord as AutomaticInvoiceDisplayRow;
                  if (record.kind === 'member') {
                    return <div className="text-sm text-muted-foreground">{formatPeriodLabel(record.member.servicePeriodStart, record.member.servicePeriodEnd)}</div>;
                  }
                  // Line-item count lives in the client cell ("N line items · N
                  // contracts · N lines"); don't repeat it here.
                  return (
                    <div className="font-medium">{formatPeriodLabel(record.group.candidate.servicePeriodStart, record.group.candidate.servicePeriodEnd)}</div>
                  );
                },
              },
              {
                title: t('automaticInvoices.ready.columns.amount', { defaultValue: 'Amount' }),
                dataIndex: 'amount',
                width: '150px',
                sortable: false,
                headerClassName: 'text-2xs uppercase tracking-wide text-right',
                cellClassName: 'align-top text-right',
                render: (_: unknown, rowRecord: unknown) => {
                  const record = rowRecord as AutomaticInvoiceDisplayRow;
                  if (record.kind === 'member') {
                    if (record.member.noBillableActivity) {
                      return (
                        <span className="text-2xs text-muted-foreground">
                          {t('automaticInvoices.amount.nothingToBill', { defaultValue: 'Nothing to bill' })}
                        </span>
                      );
                    }
                    const amount = amountCentsOf(record.member as { amountCents?: number | null });
                    if (amount === null) {
                      return (
                        <span className="text-2xs text-muted-foreground">
                          {t('automaticInvoices.amount.atGeneration', { defaultValue: 'Calculated at generation' })}
                        </span>
                      );
                    }
                    return <span className="font-medium font-mono tabular-nums">{money(amount, record.member.currencyCode?.trim() || record.group.candidate.currencyCode?.trim() || undefined)}</span>;
                  }
                  return renderGroupAmountCell(record.group);
                },
              },
            ]}
            pagination={true}
            currentPage={currentReadyPage}
            onPageChange={handleReadyPageChange}
            pageSize={pageSize}
            onItemsPerPageChange={handlePageSizeChange}
            totalItems={totalPeriods}
            rowClassName={(rowRecord: unknown) => {
              const record = rowRecord as AutomaticInvoiceDisplayRow;
              if (record.kind === 'member') {
                return 'bg-muted/30';
              }
              const isSelected = selectedTargets.has(record.group.parentSummary.parentSelectionKey)
                || record.group.childExecutionRows.some((member) => selectedTargets.has(childSelectionKeyForMember(member)));
              return isSelected ? 'bg-primary-50' : '';
            }}
          />
          )}
        </div>

        <div>
          <div className="flex justify-between items-center mb-4">
            <h2 className="text-lg font-semibold">
              {t('automaticInvoices.history.title', {
                defaultValue: 'Recurring Invoice History',
              })}
            </h2>
            <SearchInput
              id="filter-invoiced-clients-input"
              placeholder={t('automaticInvoices.history.filterPlaceholder', {
                defaultValue: 'Filter clients...',
              })}
              value={invoicedSearchTerm}
              onChange={(e) => setInvoicedSearchTerm(e.target.value)}
              onClear={() => setInvoicedSearchTerm('')}
              className="w-64 h-9 text-sm"
            />
          </div>
          {isHistoryInitialLoading ? (
            <BillingTableSkeleton columns={6} />
          ) : (
          <DataTable
            id="already-invoiced-table"
            data={invoicedPeriods}
            onRowClick={handleRecurringHistoryRowClick}
            columns={[
              {
                title: t('automaticInvoices.history.columns.client', { defaultValue: 'Client' }),
                dataIndex: 'clientName',
                render: (value, record: InvoicedPeriod) => (
                  <ClientNameCell
                    clientName={value as string | null | undefined}
                    clientId={record.clientId}
                    logoUrl={record.logoUrl ?? null}
                  />
                ),
              },
              {
                title: t('automaticInvoices.history.columns.assignmentScope', {
                  defaultValue: 'Assignment Scope',
                }),
                dataIndex: 'assignmentSummary',
                render: (_: unknown, record: InvoicedPeriod) => (
                  <div className="space-y-1">
                    <div>{record.assignmentSummary}</div>
                    {record.isMultiAssignment ? (
                      <Badge variant="secondary">
                        {t('automaticInvoices.history.badges.multiContractInvoice', {
                          defaultValue: 'Multi-contract invoice',
                        })}
                      </Badge>
                    ) : null}
                  </div>
                ),
              },
              {
                title: t('automaticInvoices.history.columns.cadenceSource', {
                  defaultValue: 'Cadence Source',
                }),
                dataIndex: 'cadenceSource',
                render: (_: unknown, record: InvoicedPeriod) => (
                  <div className="space-y-1">
                    <Badge variant={formatCadenceSourceBadge(record.cadenceSource).variant}>
                      {formatCadenceSourceText(record.cadenceSource)}
                    </Badge>
                    {!record.hasBillingCycleBridge ? (
                      <Badge variant="secondary">
                        {t('automaticInvoices.history.badges.servicePeriodBacked', {
                          defaultValue: 'Service-period-backed',
                        })}
                      </Badge>
                    ) : null}
                  </div>
                ),
              },
              {
                title: t('automaticInvoices.history.columns.servicePeriod', {
                  defaultValue: 'Service Period',
                }),
                dataIndex: 'servicePeriodLabel',
              },
              {
                title: t('automaticInvoices.history.columns.invoiceWindow', {
                  defaultValue: 'Invoice Window',
                }),
                dataIndex: 'invoiceWindowLabel',
              },
              {
                title: t('automaticInvoices.history.columns.invoice', {
                  defaultValue: 'Invoice',
                }),
                dataIndex: 'invoiceNumber',
                render: (_: unknown, record: InvoicedPeriod) => (
                  <div className="space-y-1">
                    <div>{record.invoiceNumber ?? record.invoiceId}</div>
                    {record.invoiceDate ? (
                      <div className="text-xs text-muted-foreground">
                        {formatDate(record.invoiceDate)}
                      </div>
                    ) : null}
                  </div>
                ),
              },
              {
                title: t('automaticInvoices.history.columns.actions', {
                  defaultValue: 'Actions',
                }),
                dataIndex: 'invoiceId',
                render: (_: unknown, record: InvoicedPeriod) => (
                  <div className="flex justify-center">
                    <DropdownMenu>
                      <DropdownMenuTrigger asChild>
                        <Button id={`actions-trigger-invoiced-${record.invoiceId}`} variant="ghost" className="h-8 w-8 p-0">
                          <span className="sr-only">
                            {t('common.actions.openMenu', { defaultValue: 'Open menu' })}
                          </span>
                          <MoreVertical className="h-4 w-4" />
                        </Button>
                      </DropdownMenuTrigger>
                      <DropdownMenuContent align="end">
                        <DropdownMenuItem
                          id={`reverse-billing-cycle-${record.invoiceId}`}
                          onClick={() => {
                            setSelectedCycleToReverse({
                              invoiceId: record.invoiceId,
                              billingCycleId: record.billingCycleId,
                              hasBillingCycleBridge: record.hasBillingCycleBridge,
                              client: record.clientName,
                              servicePeriodLabel: record.servicePeriodLabel,
                              cadenceSource: record.cadenceSource,
                            });
                            setShowReverseDialog(true);
                          }}
                        >
                          {t('automaticInvoices.actions.reverseInvoice', { defaultValue: 'Reverse Invoice' })}
                        </DropdownMenuItem>
                        <DropdownMenuSeparator />
                        <DropdownMenuItem
                          id={`delete-billing-cycle-${record.invoiceId}`}
                          className="text-destructive focus:text-destructive focus:bg-destructive/10"
                          onSelect={(e) => e.preventDefault()}
                          onClick={() => {
                            setSelectedCycleToDelete({
                              invoiceId: record.invoiceId,
                              billingCycleId: record.billingCycleId,
                              hasBillingCycleBridge: record.hasBillingCycleBridge,
                              client: record.clientName,
                              servicePeriodLabel: record.servicePeriodLabel,
                              cadenceSource: record.cadenceSource,
                            });
                            setShowDeleteDialog(true);
                          }}
                        >
                          {t('automaticInvoices.actions.deleteInvoice', { defaultValue: 'Delete Invoice' })}
                        </DropdownMenuItem>
                      </DropdownMenuContent>
                    </DropdownMenu>
                  </div>
                )
              }
            ]}
            pagination={true}
            currentPage={invoicedCurrentPage}
            onPageChange={setInvoicedCurrentPage}
            pageSize={invoicedPageSize}
            onItemsPerPageChange={handleInvoicedPageSizeChange}
            totalItems={totalInvoicedPeriods}
          />
          )}
        </div>
      </div>

      <Dialog
        isOpen={showReverseDialog}
        onClose={() => setShowReverseDialog(false)}
        title={t('automaticInvoices.dialogs.reverse.title', {
          defaultValue: 'Reverse Recurring Invoice',
        })}
        footer={(
          <div className="flex justify-end space-x-2">
            <Button
              id='cancel-reverse-billing-cycle-button'
              variant="outline"
              onClick={() => setShowReverseDialog(false)}
            >
              {t('common.actions.cancel', { defaultValue: 'Cancel' })}
            </Button>
            <Button
              id='reverse-billing-cycle-button'
              variant="destructive"
              onClick={handleReverseBillingCycle}
              disabled={isReversing}
            >
              {isReversing
                ? t('automaticInvoices.dialogs.reverse.reversing', { defaultValue: 'Reversing...' })
                : t('automaticInvoices.dialogs.reverse.confirm', {
                  defaultValue: 'Yes, Reverse Invoice',
                })}
            </Button>
          </div>
        )}
      >
        <DialogContent>
          <div className="flex items-center gap-2 text-destructive mb-4">
            <AlertTriangle className="h-5 w-5" />
            <span className="font-semibold">
              {t('automaticInvoices.dialogs.reverse.warningTitle', {
                defaultValue: 'Warning: Reverse Recurring Invoice',
              })}
            </span>
          </div>
          <div className="text-sm space-y-2">
            <p className="font-semibold">
              {t('automaticInvoices.dialogs.reverse.description', {
                defaultValue: 'You are about to reverse the recurring invoice for:',
              })}
            </p>
            <p>
              {t('automaticInvoices.dialogs.reverse.labels.client', { defaultValue: 'Client' })}: {selectedCycleToReverse?.client}
            </p>
            <p>
              {t('automaticInvoices.dialogs.reverse.labels.cadenceSource', {
                defaultValue: 'Cadence source',
              })}: {formatCadenceSourceText(selectedCycleToReverse?.cadenceSource)}
            </p>
            <p>
              {t('automaticInvoices.dialogs.reverse.labels.servicePeriod', {
                defaultValue: 'Service period',
              })}: {selectedCycleToReverse?.servicePeriodLabel}
            </p>
          </div>

          <Alert variant="warning" className="mt-4">
            <AlertDescription className="text-sm space-y-2">
              <p className="font-semibold">
                {t('automaticInvoices.dialogs.reverse.impactTitle', {
                  defaultValue: 'This action will:',
                })}
              </p>
              <ul className="list-disc pl-5">
                <li>{t('automaticInvoices.dialogs.reverse.effects.deleteDraft', { defaultValue: 'Delete the generated recurring invoice draft' })}</li>
                <li>{t('automaticInvoices.dialogs.reverse.effects.reissueCredits', { defaultValue: 'Reissue any credits that were applied to that invoice' })}</li>
                <li>{t('automaticInvoices.dialogs.reverse.effects.unmarkRecords', { defaultValue: 'Unmark linked time entries and usage records as invoiced' })}</li>
                <li>
                  {selectedCycleToReverse?.hasBillingCycleBridge
                    ? t('automaticInvoices.dialogs.reverse.effects.retireBridge', {
                      defaultValue: 'Retire the linked client cadence bridge record and reopen the linked recurring service periods',
                    })
                    : t('automaticInvoices.dialogs.reverse.effects.reopenPeriods', {
                      defaultValue: 'Reopen the linked recurring service periods without requiring client-cycle bridge metadata',
                    })}
                </li>
              </ul>
              <p className="text-destructive font-semibold mt-4">
                {t('automaticInvoices.dialogs.reverse.cannotUndo', {
                  defaultValue: 'This action cannot be undone!',
                })}
              </p>
            </AlertDescription>
          </Alert>
        </DialogContent>
      </Dialog>

      <Dialog
        isOpen={showPreviewDialog}
        // Reset preview state when dialog is closed
        onClose={() => {
          setShowPreviewDialog(false);
          setPreviewState({
            previews: [],
            invoiceCount: 0,
            billingCycleId: null,
            executionIdentityKey: null,
            selectorInput: null,
            expectedUsagePeriodTotals: null,
          });
          setErrors({}); // Clear preview-specific errors on close
          setPreviewFailureCode(null);
          setPreviewFailureSkipTarget(null);
          setPreviewFailureUsageRoute({ clientId: null, serviceId: null, periodStart: null, periodEnd: null });
          setPreviewFailureUsageStatuses([]);
        }}
        title={t('automaticInvoices.dialogs.preview.title', {
          defaultValue: 'Invoice Preview',
        })}
        footer={(
          <div className="flex justify-end space-x-2">
            <Button
              id="close-preview-dialog-button"
              variant="outline" // Use outline for secondary action
              onClick={() => {
                setShowPreviewDialog(false);
                setPreviewState({
                  previews: [],
                  invoiceCount: 0,
                  billingCycleId: null,
                  executionIdentityKey: null,
                  selectorInput: null,
                  expectedUsagePeriodTotals: null,
                }); // Reset state on close
                setErrors({}); // Clear errors on close
                setPreviewFailureCode(null);
                setPreviewFailureSkipTarget(null);
                setPreviewFailureUsageRoute({ clientId: null, serviceId: null, periodStart: null, periodEnd: null });
                setPreviewFailureUsageStatuses([]);
              }}
              disabled={isGeneratingFromPreview} // Disable while generating
            >
              {t('automaticInvoices.actions.closePreview', { defaultValue: 'Close Preview' })}
            </Button>
            {/* Add Generate Invoice button */}
            <Button
              id="generate-invoice-from-preview-button"
              onClick={handleGenerateFromPreview}
              // Disable if there's an error, no data, or generation is in progress
              disabled={
                !!errors.preview
                || previewState.previews.length === 0
                || isGeneratingFromPreview
                || isPreviewLoading
              }
            >
              {isGeneratingFromPreview
                ? t('automaticInvoices.dialogs.preview.generating', { defaultValue: 'Generating...' })
                : t('automaticInvoices.actions.generateInvoice', { defaultValue: 'Generate Invoice' })}
            </Button>
          </div>
        )}
      >
        <DialogContent>
          <DialogDescription>
            {t('automaticInvoices.dialogs.preview.description', {
              defaultValue: 'This is a preview of how the invoice will look when finalized.',
            })}
          </DialogDescription>
          {errors.preview ? (
            <div className="text-center py-8 space-y-4" data-testid="preview-failure-state">
              {/* Display error message if present */}
              <p className="text-destructive">{errors.preview}</p>
              {previewFailureCode === 'NO_BILLABLE_ACTIVITY' && previewFailureSkipTarget ? (
                <div className="flex justify-center">
                  <Button
                    id="preview-skip-period-button"
                    variant="outline"
                    onClick={() => {
                      setShowPreviewDialog(false);
                      openSkipPeriodDialog(previewFailureSkipTarget);
                    }}
                  >
                    {t('automaticInvoices.skip.action', { defaultValue: 'Skip period' })}
                  </Button>
                </div>
              ) : null}
              {previewFailureCode === 'USAGE_CALCULATION_ERROR' && (
                <ul data-testid="preview-calculation-diagnostics">
                  {previewFailureUsageStatuses.map(status => <li key={`${status.client_contract_line_id}:${status.service_id}:${status.service_period_start}`}>
                    {t('automaticInvoices.dialogs.preview.calculationContext', {service: status.service_name ?? status.service_id, periodStart: status.service_period_start, periodEnd: status.service_period_end, defaultValue: `${status.service_name ?? status.service_id}: ${status.service_period_start} to ${status.service_period_end} — recorded usage could not be priced. Review this service’s pricing configuration.`})}
                  </li>)}
                </ul>
              )}
              {previewFailureCode === 'USAGE_RECORDS_MISSING' && (() => {
                // Missing usage is an actionable state, not a dead end. A
                // window whose ONLY due obligations are unreported usage
                // fails as a whole, so the structured statuses ride the
                // failure: period-total services report their count inline
                // right here, additive services route to Usage Tracking with
                // full client/service/period context.
                const failurePeriodTotalStatuses = previewFailureUsageStatuses.filter(
                  (status) =>
                    status.measurement_mode === 'period_total' &&
                    (status.status === 'missing_usage' || status.status === 'unreported'),
                );
                return (
                  <>
                    {previewFailureUsageRoute.clientId && failurePeriodTotalStatuses.length > 0 && (
                      <ul
                        className="mx-auto max-w-xl space-y-2 text-left text-sm"
                        data-testid="preview-failure-period-total-entries"
                      >
                        {failurePeriodTotalStatuses.map((status) => (
                          <UsagePeriodTotalQuickEntry
                            key={`failure:${status.client_contract_line_id}:${status.service_id}:${status.service_period_start}`}
                            status={status}
                            clientId={previewFailureUsageRoute.clientId}
                            entryId={`failure:${status.client_contract_line_id}:${status.service_id}:${status.service_period_start}`}
                            onSaved={() => {
                              if (lastPreviewGroupsRef.current.length > 0) {
                                void handlePreviewSelection(lastPreviewGroupsRef.current);
                              }
                            }}
                          />
                        ))}
                      </ul>
                    )}
                    {previewFailureUsageStatuses.map((status, index) => (
                      <Button key={`${status.client_contract_line_id}:${status.service_id}`} id={`preview-record-usage-button-${index}`} variant="outline"
                        onClick={() => navigateToUsage(previewFailureUsageRoute.clientId, status)}>
                        {t('automaticInvoices.dialogs.preview.recordScopedUsage', {service: status.service_name ?? status.service_id, line: status.contract_line_name ?? status.client_contract_line_id, defaultValue: `Record usage: ${status.service_name ?? status.service_id} — ${status.contract_line_name ?? status.client_contract_line_id}`})}
                      </Button>
                    ))}
                  </>
                );
              })()}
            </div>
          ) : previewState.previews.length > 0 && (
            <div className="space-y-4">
              <div className="rounded-md border border-border/70 bg-muted/10 px-3 py-2 text-sm" data-testid="preview-invoice-count-summary">
                {previewState.invoiceCount === 1
                  ? t('automaticInvoices.dialogs.preview.summaryCombined', {
                    defaultValue: 'This selection will generate one combined invoice.',
                  })
                  : t('automaticInvoices.dialogs.preview.summarySeparate', {
                    count: previewState.invoiceCount,
                    defaultValue: `This selection will generate ${previewState.invoiceCount} separate invoices.`,
                  })}
              </div>
              {previewState.previews.map((previewEntry, previewIndex) => (
                <div key={previewEntry.previewGroupKey} className="space-y-4 rounded-md border border-border/70 p-3" data-testid={`preview-group-${previewEntry.previewGroupKey}`}>
                  <h3 className="font-semibold">
                    {t('automaticInvoices.dialogs.preview.invoiceTitle', {
                      index: previewIndex + 1,
                      defaultValue: `Invoice ${previewIndex + 1}`,
                    })}
                  </h3>
                  <BillingProfilePicker
                    id={`preview-billing-profile-${previewIndex}`}
                    clientId={previewEntry.selectorInputs[0]?.clientId}
                    loadProfiles={getClientBillingProfilesForBilling}
                    value={previewEntry.billingProfileId}
                    onChange={() => {}}
                    disabled
                    label={t('manualInvoices.fields.billingProfile', { defaultValue: 'Billing Profile' })}
                    unassignedLabel={t('automaticInvoices.billingProfile.automatic', { defaultValue: 'Use the profile assigned to the selected work' })}
                  />
                  {previewEntry.billingEmailWarning && (
                    // The invoice still generates; it just cannot be emailed or
                    // paid online until the client has an address.
                    <Alert
                      id={`preview-no-billing-email-warning-${previewEntry.previewGroupKey}`}
                      variant="warning"
                      data-testid={`preview-no-billing-email-${previewEntry.previewGroupKey}`}
                    >
                      <AlertDescription>
                        {t('automaticInvoices.dialogs.preview.noBillingEmailWarning', {
                          clientName: previewEntry.billingEmailWarning.params.clientName,
                          defaultValue: `${previewEntry.billingEmailWarning.params.clientName} has no billing email. The invoice can be generated, but it cannot be emailed or paid online until you set a billing contact, a client billing email, or an email on the billing or default location.`,
                        })}
                      </AlertDescription>
                    </Alert>
                  )}
                  {(previewEntry.usageServicePeriodStatuses?.length ?? 0) > 0 && (() => {
                    const usageStatuses = previewEntry.usageServicePeriodStatuses ?? [];
                    const actionableStatuses = usageStatuses.filter(
                      (status) => status.status === 'missing_usage' || status.status === 'unreported',
                    );
                    const periodTotalStatuses = actionableStatuses.filter(
                      (status) => status.measurement_mode === 'period_total',
                    );
                    const additiveStatuses = actionableStatuses.filter(
                      (status) => status.measurement_mode !== 'period_total',
                    );
                    // Billable statuses are represented by the priced line
                    // items themselves (they exist so generation can consume
                    // the exact previewed period-total revision); the evidence
                    // panel shows only the states that produce no charge.
                    const evidenceStatuses = usageStatuses.filter(
                      (status) => !actionableStatuses.includes(status) && status.status !== 'billable',
                    );
                    // Reported period totals stay correctable from the same
                    // place they were reported: the correction carries the
                    // reviewed revision, so a stale edit is refused rather
                    // than silently replacing someone else's newer report.
                    const reportedPeriodTotalStatuses = usageStatuses.filter(
                      (status) =>
                        ['billable', 'explicit_zero', 'minimum_raised_zero'].includes(status.status) &&
                        status.measurement_mode === 'period_total' &&
                        status.revision != null,
                    );
                    const previewClientId = previewEntry.selectorInputs[0]?.clientId ?? null;
                    return (
                      <>
                        {actionableStatuses.length > 0 && (
                          // Usage billing invoices recorded usage only. These
                          // services are due this period but have no report, so
                          // they are absent from the preview rather than billed at
                          // zero. Period-total services report a whole-period
                          // count inline; additive services route to Usage Tracking.
                          <div
                            className="rounded-md border border-[rgb(var(--badge-warning-border))] bg-[rgb(var(--badge-warning-bg))] px-3 py-2 text-sm text-[rgb(var(--badge-warning-text))]"
                            data-testid={`preview-missing-usage-${previewEntry.previewGroupKey}`}
                          >
                            <p className="font-medium">
                              {t('automaticInvoices.dialogs.preview.missingUsageHeading', {
                                defaultValue: 'Usage not recorded for this period',
                              })}
                            </p>
                            <ul className="mt-1 list-disc pl-5 space-y-1">
                              {additiveStatuses.map((status) => (
                                <li key={`${status.client_contract_line_id}:${status.service_id}`}>
                                  {t('automaticInvoices.dialogs.preview.missingUsageService', {
                                    service: status.service_name ?? status.service_id,
                                    periodStart: status.service_period_start,
                                    periodEnd: status.service_period_end,
                                    defaultValue: `${status.service_name ?? status.service_id}: no usage records for ${status.service_period_start} to ${status.service_period_end}`,
                                  })}
                                </li>
                              ))}
                              {periodTotalStatuses.map((status) => (
                                <UsagePeriodTotalQuickEntry
                                  key={`${status.client_contract_line_id}:${status.service_id}:${status.service_period_start}`}
                                  status={status}
                                  clientId={previewClientId}
                                  entryId={`${previewEntry.previewGroupKey}:${status.client_contract_line_id}:${status.service_id}:${status.service_period_start}`}
                                  onSaved={() => {
                                    if (lastPreviewGroupsRef.current.length > 0) {
                                      void handlePreviewSelection(lastPreviewGroupsRef.current);
                                    }
                                  }}
                                />
                              ))}
                            </ul>
                            {actionableStatuses.map((status, index) => (
                              <Button key={`${status.client_contract_line_id}:${status.service_id}`} id={`preview-record-usage-${previewIndex}-${index}-button`}
                                variant="outline" className="mt-2" onClick={() => navigateToUsage(previewClientId, status)}>
                                {t('automaticInvoices.dialogs.preview.recordScopedUsage', {service: status.service_name ?? status.service_id, line: status.contract_line_name ?? status.client_contract_line_id, defaultValue: `Record usage: ${status.service_name ?? status.service_id} — ${status.contract_line_name ?? status.client_contract_line_id}`})}
                              </Button>
                            ))}
                          </div>
                        )}
                        {reportedPeriodTotalStatuses.length > 0 && (
                          // Reported counts backing the priced usage items;
                          // corrections re-preview the same selection so the
                          // operator confirms the new amount in place.
                          <div
                            className="rounded-md border border-border/70 bg-[rgb(var(--color-card))] px-3 py-2 text-sm"
                            data-testid={`preview-reported-period-totals-${previewEntry.previewGroupKey}`}
                          >
                            <p className="font-medium">
                              {t('automaticInvoices.dialogs.preview.reportedPeriodTotalsHeading', {
                                defaultValue: 'Reported period counts',
                              })}
                            </p>
                            <ul className="mt-1 space-y-1">
                              {reportedPeriodTotalStatuses.map((status) => (
                                <UsagePeriodTotalQuickEntry
                                  key={`reported:${status.client_contract_line_id}:${status.service_id}:${status.service_period_start}`}
                                  status={status}
                                  clientId={previewClientId}
                                  entryId={`reported:${previewEntry.previewGroupKey}:${status.client_contract_line_id}:${status.service_id}:${status.service_period_start}`}
                                  existing={{
                                    quantity: Number(status.quantity ?? 0),
                                    revision: Number(status.revision ?? 1),
                                  }}
                                  onSaved={() => {
                                    if (lastPreviewGroupsRef.current.length > 0) {
                                      void handlePreviewSelection(lastPreviewGroupsRef.current);
                                    }
                                  }}
                                />
                              ))}
                            </ul>
                          </div>
                        )}
                        {evidenceStatuses.length > 0 && (
                          <div
                            className="rounded-md border border-border/70 bg-[rgb(var(--color-card))] px-3 py-2 text-sm text-muted-foreground"
                            data-testid={`preview-usage-evidence-${previewEntry.previewGroupKey}`}
                          >
                            <ul className="list-disc pl-5">
                              {evidenceStatuses.map((status) => {
                                const label = status.status === 'already_invoiced'
                                  ? `${status.service_name ?? status.service_id}: already recorded and invoiced for ${status.service_period_start} to ${status.service_period_end} — no further usage to report`
                                  : status.status === 'explicit_zero'
                                    ? `${status.service_name ?? status.service_id}: reported zero for ${status.service_period_start} to ${status.service_period_end}`
                                    : status.status === 'minimum_raised_zero'
                                      ? `${status.service_name ?? status.service_id}: reported zero for ${status.service_period_start} to ${status.service_period_end} — the ${status.minimum_usage} minimum applies`
                                      : status.status === 'attribution_excluded'
                                        ? t('automaticInvoices.dialogs.preview.usageAttributionExcluded', {
                                          service: status.service_name ?? status.service_id,
                                          periodStart: status.service_period_start,
                                          periodEnd: status.service_period_end,
                                          defaultValue: `${status.service_name ?? status.service_id}: usage recorded for ${status.service_period_start} to ${status.service_period_end} is excluded until its contract-line attribution is resolved — resolve the attribution instead of recording more usage`,
                                        })
                                        : status.status === 'calculation_error'
                                          ? t('automaticInvoices.dialogs.preview.usageCalculationError', {
                                            service: status.service_name ?? status.service_id,
                                            periodStart: status.service_period_start,
                                            periodEnd: status.service_period_end,
                                            defaultValue: `${status.service_name ?? status.service_id}: recorded usage for ${status.service_period_start} to ${status.service_period_end} could not be priced — fix the service pricing instead of recording more usage`,
                                          })
                                          : `${status.service_name ?? status.service_id}: ${status.status} for ${status.service_period_start} to ${status.service_period_end}`;
                                return <li key={`${status.client_contract_line_id}:${status.service_id}`}>{label}</li>;
                              })}
                            </ul>
                          </div>
                        )}
                      </>
                    );
                  })()}
                  <div className="border-b pb-4">
                    <h4 className="font-semibold">
                      {t('automaticInvoices.dialogs.preview.sections.clientDetails', {
                        defaultValue: 'Client Details',
                      })}
                    </h4>
                    <p>{previewEntry.data.customer?.name}</p>
                    <p>{previewEntry.data.customer?.address}</p>
                  </div>
                  <div className="border-b pb-4">
                    <h4 className="font-semibold">
                      {t('automaticInvoices.dialogs.preview.sections.invoiceDetails', {
                        defaultValue: 'Invoice Details',
                      })}
                    </h4>
                    <div className="grid grid-cols-2 gap-4">
                      <div>
                        <p className="text-sm text-muted-foreground">
                          {t('common.labels.invoiceNumber', { defaultValue: 'Invoice Number' })}
                        </p>
                        <p>{previewEntry.data.invoiceNumber}</p>
                      </div>
                      <div>
                        <p className="text-sm text-muted-foreground">
                          {t('automaticInvoices.dialogs.preview.fields.date', { defaultValue: 'Date' })}
                        </p>
                        <p>{toPlainDate(previewEntry.data.issueDate).toLocaleString()}</p>
                      </div>
                      <div>
                        <p className="text-sm text-muted-foreground">
                          {t('common.labels.dueDate', { defaultValue: 'Due Date' })}
                        </p>
                        <p>{toPlainDate(previewEntry.data.dueDate).toLocaleString()}</p>
                      </div>
                    </div>
                  </div>
                  <div>
                    <h4 className="font-semibold mb-2">
                      {t('automaticInvoices.dialogs.preview.sections.lineItems', {
                        defaultValue: 'Line Items',
                      })}
                    </h4>
                    <table className="min-w-full">
                      <thead>
                        <tr className="border-b">
                          <th className="text-left py-2">{t('automaticInvoices.dialogs.preview.columns.description', { defaultValue: 'Description' })}</th>
                          <th className="text-right py-2">{t('automaticInvoices.dialogs.preview.columns.quantity', { defaultValue: 'Quantity' })}</th>
                          <th className="text-right py-2">{t('automaticInvoices.dialogs.preview.columns.rate', { defaultValue: 'Rate' })}</th>
                          <th className="text-right py-2">{t('automaticInvoices.dialogs.preview.columns.amount', { defaultValue: 'Amount' })}</th>
                        </tr>
                      </thead>
                      <tbody>
                        {previewEntry.data.items.map((item) => {
                          const isContractHeader = item.description?.startsWith('Contract:');
                          const isDetailLine = !isContractHeader && item.quantity === undefined && item.unitPrice === undefined;

                          if (isContractHeader) {
                            return (
                              <tr key={item.id} className="border-b bg-muted/50 font-semibold">
                                <td className="py-2 px-2" colSpan={4}>{item.description}</td>
                              </tr>
                            );
                          }
                          if (isDetailLine) {
                            return (
                              <tr key={item.id} className="border-b">
                                <td className="py-2 px-2">{item.description}</td>
                                <td className="text-right py-2 px-2"></td>
                                <td className="text-right py-2 px-2"></td>
                                <td className="text-right py-2 px-2">{money(item.total, previewEntry.data.currencyCode)}</td>
                              </tr>
                            );
                          }
                          return (
                            <tr key={item.id} className="border-b">
                              <td className="py-2 px-2">{item.description}</td>
                              <td className="text-right py-2 px-2">{item.quantity}</td>
                              <td className="text-right py-2 px-2">{money(item.unitPrice, previewEntry.data.currencyCode)}</td>
                              <td className="text-right py-2 px-2">{money(item.total, previewEntry.data.currencyCode)}</td>
                            </tr>
                          );
                        })}
                      </tbody>
                      <tfoot>
                        <tr>
                          <td colSpan={3} className="text-right py-2 font-semibold">{t('automaticInvoices.dialogs.preview.totals.subtotal', { defaultValue: 'Subtotal' })}</td>
                          <td className="text-right py-2">{money(previewEntry.data.subtotal, previewEntry.data.currencyCode)}</td>
                        </tr>
                        <tr>
                          <td colSpan={3} className="text-right py-2 font-semibold">{t('automaticInvoices.dialogs.preview.totals.tax', { defaultValue: 'Tax' })}</td>
                          <td className="text-right py-2">{money(previewEntry.data.tax, previewEntry.data.currencyCode)}</td>
                        </tr>
                        <tr>
                          <td colSpan={3} className="text-right py-2 font-semibold">{t('automaticInvoices.dialogs.preview.totals.total', { defaultValue: 'Total' })}</td>
                          <td className="text-right py-2">{money(previewEntry.data.total, previewEntry.data.currencyCode)}</td>
                        </tr>
                      </tfoot>
                    </table>
                  </div>
                </div>
              ))}
            </div>
          )}
        </DialogContent>
      </Dialog>

      <ConfirmationDialog
        isOpen={showDeleteDialog}
        onClose={() => {
          setShowDeleteDialog(false);
          setSelectedCycleToDelete(null);
        }}
        onConfirm={handleDeleteRecurringInvoice}
        title={t('automaticInvoices.dialogs.delete.title', {
          defaultValue: 'Permanently Delete Recurring Invoice?',
        })}
        message={t('automaticInvoices.dialogs.delete.message', {
          client: selectedCycleToDelete?.client ?? '',
          cadenceSource: formatCadenceSourceText(selectedCycleToDelete?.cadenceSource),
          servicePeriod: selectedCycleToDelete?.servicePeriodLabel ?? '',
          bridgeEffect: selectedCycleToDelete?.hasBillingCycleBridge
            ? t('automaticInvoices.dialogs.delete.bridgeDeleted', {
              defaultValue: 'The linked client cadence bridge record will also be deleted.',
            })
            : t('automaticInvoices.dialogs.delete.bridgeReopened', {
              defaultValue: 'Linked recurring service periods will be reopened without requiring client-cycle bridge metadata.',
            }),
          defaultValue:
            `This action cannot be undone. This will permanently delete the recurring invoice for:\n`
            + `Client: ${selectedCycleToDelete?.client}\n`
            + `Cadence source: ${formatCadenceSourceText(selectedCycleToDelete?.cadenceSource)}\n`
            + `Service period: ${selectedCycleToDelete?.servicePeriodLabel}\n`
            + `${selectedCycleToDelete?.hasBillingCycleBridge
              ? 'The linked client cadence bridge record will also be deleted.'
              : 'Linked recurring service periods will be reopened without requiring client-cycle bridge metadata.'}`,
        })}
        confirmLabel={isDeleting
          ? t('automaticInvoices.dialogs.delete.deleting', { defaultValue: 'Deleting...' })
          : t('automaticInvoices.dialogs.delete.confirm', {
            defaultValue: 'Yes, Delete Permanently',
          })}
        isConfirming={isDeleting}
        id="delete-recurring-invoice-confirmation"
      />

      <ConfirmationDialog
        id="unreported-usage-omission-confirm"
        isOpen={unreportedUsageAckState.isOpen}
        onClose={() =>
          setUnreportedUsageAckState({ isOpen: false, retry: null, failures: [], fromPreview: false })
        }
        title={t('automaticInvoices.dialogs.unreportedUsage.title', {
          defaultValue: 'Usage not reported for this period',
        })}
        message={
          <div className="space-y-2">
            <p>
              {t('automaticInvoices.dialogs.unreportedUsage.description', {
                defaultValue:
                  'These usage services have no report for the invoice window. Generating now leaves them off the invoice; they stay billable once their usage is reported.',
              })}
            </p>
            <ul className="list-disc pl-5" data-testid="unreported-usage-omission-list">
              {unreportedUsageAckState.failures.map((failure, index) => (
                <li key={failure.executionIdentityKey ?? `ack-${index}`}>
                  {t('automaticInvoices.dialogs.unreportedUsage.omittedItem', {
                    services: failure.params?.services ?? '',
                    periodStart: failure.params?.periodStart ?? '',
                    periodEnd: failure.params?.periodEnd ?? '',
                    defaultValue: `${failure.params?.services ?? ''}: no usage reported for ${failure.params?.periodStart ?? ''} to ${failure.params?.periodEnd ?? ''}`,
                  })}
                </li>
              ))}
            </ul>
            <p>
              {t('automaticInvoices.dialogs.unreportedUsage.question', {
                defaultValue: 'Generate without these services?',
              })}
            </p>
          </div>
        }
        confirmLabel={t('automaticInvoices.dialogs.unreportedUsage.confirm', {
          defaultValue: 'Generate without unreported usage',
        })}
        cancelLabel={t('common.actions.cancel', { defaultValue: 'Cancel' })}
        onConfirm={handleAcknowledgeUnreportedUsage}
      />

      <ConfirmationDialog
        id="po-overage-batch-decision"
        isOpen={poOverageDialogState.isOpen}
        onClose={() =>
          setPoOverageDialogState({ isOpen: false, executionIdentityKeys: [], overageByExecutionIdentityKey: {} })
        }
        title={t('automaticInvoices.dialogs.poOverage.title', {
          defaultValue: 'Purchase Order Limit Overages',
        })}
        message={
          <div className="space-y-2">
            <p>
              {t('automaticInvoices.dialogs.poOverage.batchDescription', {
                defaultValue: 'One or more invoices would exceed a Purchase Order authorized amount. What do you want to do?',
              })}
            </p>
            <ul className="list-disc pl-5">
              {Object.entries(poOverageDialogState.overageByExecutionIdentityKey).map(([id, info]) => (
                <li key={id}>
                  {t('automaticInvoices.dialogs.poOverage.batchItem', {
                    clientName: info.clientName,
                    amount: money(info.overageCents, info.currencyCode ?? undefined),
                    defaultValue: `${info.clientName}: over by ${money(info.overageCents, info.currencyCode ?? undefined)}`,
                  })}
                  {info.poNumber ? ` (${formatPoLabel(info.poNumber)})` : ''}
                </li>
              ))}
            </ul>
          </div>
        }
        confirmLabel={t('automaticInvoices.dialogs.poOverage.continue', { defaultValue: 'Continue' })}
        cancelLabel={t('common.actions.cancel', { defaultValue: 'Cancel' })}
        options={[
          {
            value: 'allow',
            label: t('automaticInvoices.dialogs.poOverage.allowOverages', {
              defaultValue: 'Allow overages (generate all invoices)',
            }),
          },
          {
            value: 'skip',
            label: t('automaticInvoices.dialogs.poOverage.skipInvoices', {
              defaultValue: 'Skip invoices that would overrun their PO',
            }),
          },
        ]}
        onConfirm={handlePoOverageBatchDecision}
      />

      <ConfirmationDialog
        id="po-overage-single-confirm"
        isOpen={poOverageSingleConfirm.isOpen}
        onClose={() =>
          setPoOverageSingleConfirm({
            isOpen: false,
            billingCycleId: null,
            executionIdentityKey: null,
            selectorInput: null,
            overageCents: 0,
            poNumber: null,
            currencyCode: null,
          })
        }
        title={t('automaticInvoices.dialogs.poOverage.title', {
          defaultValue: 'Purchase Order Limit Overages',
        })}
        message={
          <div className="space-y-2">
            <p>
              {t('automaticInvoices.dialogs.poOverage.singleDescription', {
                amount: money(poOverageSingleConfirm.overageCents, poOverageSingleConfirm.currencyCode ?? undefined),
                defaultValue:
                  `This invoice would exceed the Purchase Order authorized amount by ${money(poOverageSingleConfirm.overageCents, poOverageSingleConfirm.currencyCode ?? undefined)}.`,
              })}
            </p>
            {poOverageSingleConfirm.poNumber && (
              <p>
                {t('purchaseOrder.labels.number', { defaultValue: 'PO Number' })}: {poOverageSingleConfirm.poNumber}
              </p>
            )}
            <p>{t('automaticInvoices.dialogs.poOverage.proceedAnyway', { defaultValue: 'Proceed anyway?' })}</p>
          </div>
        }
        confirmLabel={t('automaticInvoices.dialogs.poOverage.proceedConfirm', { defaultValue: 'Proceed Anyway' })}
        cancelLabel={t('common.actions.cancel', { defaultValue: 'Cancel' })}
        onConfirm={handlePoOverageSingleConfirm}
      />

      <ConfirmationDialog
        id="calendar-month-end-close-confirmation"
        isOpen={monthEndCloseGroup !== null}
        onClose={() => {
          if (!isMonthEndClosing) {
            setMonthEndCloseGroup(null);
          }
        }}
        onConfirm={handleCalendarMonthEndClose}
        title={t('automaticInvoices.monthEndClose.title', {
          servicePeriod: monthEndCloseGroup?.parentSummary.servicePeriodLabel ?? '',
          defaultValue: 'Close this period at month end?',
        })}
        message={
          <div className="space-y-2" data-testid="calendar-month-end-close-warning">
            <p>
              {t('automaticInvoices.monthEndClose.warning', {
                servicePeriod: monthEndCloseGroup?.parentSummary.servicePeriodLabel ?? '',
                defaultValue:
                  `This generates the arrears invoice for ${monthEndCloseGroup?.parentSummary.servicePeriodLabel ?? 'the period'} `
                  + 'now, on its final calendar day, instead of waiting for the invoice window to open tomorrow.',
              })}
            </p>
            <p className="font-medium text-warning">
              {t('automaticInvoices.monthEndClose.omissionWarning', {
                defaultValue: 'Time or usage entries recorded after this close will NOT be included on the invoice.',
              })}
            </p>
          </div>
        }
        confirmLabel={isMonthEndClosing
          ? t('manualInvoices.actions.processing', { defaultValue: 'Processing...' })
          : t('automaticInvoices.monthEndClose.confirm', {
            defaultValue: 'Generate at month end',
          })}
        cancelLabel={t('common.actions.cancel', { defaultValue: 'Cancel' })}
        isConfirming={isMonthEndClosing}
      />

      <Dialog
        isOpen={skipPeriodTarget !== null}
        onClose={() => {
          if (!isSkippingPeriod) {
            setSkipPeriodTarget(null);
            setSkipPeriodError(null);
          }
        }}
        title={t('automaticInvoices.skip.dialogTitle', {
          defaultValue: 'Skip service period',
        })}
        className="max-w-md"
        footer={(
          <div className="flex justify-end space-x-2">
            <Button
              id="cancel-skip-period-button"
              variant="outline"
              onClick={() => {
                setSkipPeriodTarget(null);
                setSkipPeriodError(null);
              }}
              disabled={isSkippingPeriod}
            >
              {t('common.actions.cancel', { defaultValue: 'Cancel' })}
            </Button>
            <Button
              id="confirm-skip-period-button"
              onClick={handleConfirmSkipPeriod}
              disabled={isSkippingPeriod}
            >
              {isSkippingPeriod
                ? t('automaticInvoices.skip.confirming', { defaultValue: 'Skipping…' })
                : t('automaticInvoices.skip.confirmAction', { defaultValue: 'Skip period' })}
            </Button>
          </div>
        )}
      >
        <DialogContent>
          <div className="space-y-3 text-sm" data-testid="skip-period-dialog-content">
            <p className="text-muted-foreground">
              {t('automaticInvoices.skip.dialogDescription', {
                defaultValue: 'No invoice will be created for this period. Any approved time logged into this period later will bill on the next invoice.',
              })}
            </p>
            {skipPeriodTarget ? (
              <dl className="space-y-1.5 rounded-md border border-border bg-[rgb(var(--color-card))] p-3">
                <div className="flex justify-between gap-4">
                  <dt className="text-muted-foreground">
                    {t('automaticInvoices.skip.labels.client', { defaultValue: 'Client' })}
                  </dt>
                  <dd className="font-medium text-right">{skipPeriodTarget.clientName}</dd>
                </div>
                <div className="flex justify-between gap-4">
                  <dt className="text-muted-foreground">
                    {t('automaticInvoices.skip.labels.contractLine', { defaultValue: 'Contract line' })}
                  </dt>
                  <dd className="font-medium text-right">{skipPeriodTarget.contractLineLabel}</dd>
                </div>
                <div className="flex justify-between gap-4">
                  <dt className="text-muted-foreground">
                    {t('automaticInvoices.skip.labels.period', { defaultValue: 'Service period' })}
                  </dt>
                  <dd className="font-medium text-right">{skipPeriodTarget.periodLabel}</dd>
                </div>
              </dl>
            ) : null}
            {skipPeriodError ? (
              <Alert variant="destructive" data-testid="skip-period-error">
                <AlertDescription>{skipPeriodError}</AlertDescription>
              </Alert>
            ) : null}
          </div>
        </DialogContent>
      </Dialog>
      </>
  // Removed TooltipProvider closing tag
  );
};

export default AutomaticInvoices;
