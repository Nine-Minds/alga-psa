'use client';

import React, { useCallback, useEffect, useMemo, useState } from 'react';
import type { TFunction } from 'i18next';
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from '@alga-psa/ui/components/Card';
import { Button } from '@alga-psa/ui/components/Button';
import { Badge } from '@alga-psa/ui/components/Badge';
import { Alert, AlertDescription } from '@alga-psa/ui/components/Alert';
import { Dialog, DialogContent } from '@alga-psa/ui/components/Dialog';
import { Input } from '@alga-psa/ui/components/Input';
import { Label } from '@alga-psa/ui/components/Label';
import { TextArea } from '@alga-psa/ui/components/TextArea';
import Spinner from '@alga-psa/ui/components/Spinner';
import { formatCurrencyFromMinorUnits } from '@alga-psa/core/formatters';
import { useFormatters, useTranslation } from '@alga-psa/ui/lib/i18n/client';
import {
  AlertTriangle,
  CheckCircle2,
  ExternalLink,
  History,
  Info,
  Link2,
  RefreshCw,
  ShieldAlert,
} from 'lucide-react';
import type {
  MarketplaceBillingIssueDetailView,
  MarketplaceBillingIssueQueueView,
  MarketplaceMappingReviewView,
  MarketplaceReconciliationIssueView,
  MarketplaceResolvedTargetKind,
} from '@enterprise/lib/integrations/marketplace';

interface IssueQueueApiResponse {
  success: boolean;
  data?: MarketplaceBillingIssueQueueView & {
    permissions?: { canRead: boolean; canMutate: boolean };
  };
  error?: string;
}

interface IssueDetailApiResponse {
  success: boolean;
  data?: MarketplaceBillingIssueDetailView & {
    permissions?: { canRead: boolean; canMutate: boolean };
  };
  error?: string;
}

function formatMoneyMinor(
  minorUnits: number | null | undefined,
  currencyCode: string | null | undefined,
  locale: string
): string {
  if (minorUnits === null || minorUnits === undefined) return '—';
  if (!currencyCode) return String(minorUnits);
  try {
    return formatCurrencyFromMinorUnits(minorUnits, locale || 'en', currencyCode);
  } catch {
    return `${minorUnits} ${currencyCode}`;
  }
}

// Stored codes stay untouched; an unknown code is shown as it is.
function issueStatusLabel(t: TFunction, value: string): string {
  switch (value) {
    case 'open':
      return t('marketplaceIssues.status.open', { defaultValue: 'Open' });
    case 'acknowledged':
      return t('marketplaceIssues.status.acknowledged', { defaultValue: 'Acknowledged' });
    case 'resolved':
      return t('marketplaceIssues.status.resolved', { defaultValue: 'Resolved' });
    default:
      return value;
  }
}

function severityLabel(t: TFunction, value: string): string {
  switch (value) {
    case 'blocking':
      return t('marketplaceIssues.severity.blocking', { defaultValue: 'Blocking' });
    case 'warning':
      return t('marketplaceIssues.severity.warning', { defaultValue: 'Warning' });
    default:
      return value;
  }
}

function issueCodeLabel(t: TFunction, value: string): string {
  switch (value) {
    case 'over_allocated':
      return t('marketplaceIssues.issueCodes.over_allocated', { defaultValue: 'Over-allocated' });
    case 'billed_quantity_variance':
      return t('marketplaceIssues.issueCodes.billed_quantity_variance', {
        defaultValue: 'Billed quantity variance',
      });
    case 'conflicting_identity_claim':
      return t('marketplaceIssues.issueCodes.conflicting_identity_claim', {
        defaultValue: 'Conflicting identity claim',
      });
    case 'unallocated_pool_assignment':
      return t('marketplaceIssues.issueCodes.unallocated_pool_assignment', {
        defaultValue: 'Unallocated pool assignment',
      });
    case 'missing_evidence':
      return t('marketplaceIssues.issueCodes.missing_evidence', { defaultValue: 'Missing evidence' });
    case 'stale_evidence':
      return t('marketplaceIssues.issueCodes.stale_evidence', { defaultValue: 'Stale evidence' });
    case 'incomplete_coverage':
      return t('marketplaceIssues.issueCodes.incomplete_coverage', {
        defaultValue: 'Incomplete coverage',
      });
    case 'missing_price_evidence':
      return t('marketplaceIssues.issueCodes.missing_price_evidence', {
        defaultValue: 'Missing price evidence',
      });
    case 'stale_price_evidence':
      return t('marketplaceIssues.issueCodes.stale_price_evidence', {
        defaultValue: 'Stale price evidence',
      });
    case 'currency_mismatch':
      return t('marketplaceIssues.issueCodes.currency_mismatch', { defaultValue: 'Currency mismatch' });
    case 'ambiguous_cost_basis':
      return t('marketplaceIssues.issueCodes.ambiguous_cost_basis', {
        defaultValue: 'Ambiguous cost basis',
      });
    case 'unit_mismatch':
      return t('marketplaceIssues.issueCodes.unit_mismatch', { defaultValue: 'Unit mismatch' });
    case 'overlapping_authority':
      return t('marketplaceIssues.issueCodes.overlapping_authority', {
        defaultValue: 'Overlapping authority',
      });
    default:
      return value;
  }
}

function varianceCodeLabel(t: TFunction, value: string): string {
  switch (value) {
    case 'expected_pool_residual':
      return t('marketplaceIssues.varianceCodes.expected_pool_residual', {
        defaultValue: 'Expected pool residual',
      });
    case 'expected_contracted_commitment':
      return t('marketplaceIssues.varianceCodes.expected_contracted_commitment', {
        defaultValue: 'Expected contracted commitment',
      });
    case 'expected_cost_only_attribution':
      return t('marketplaceIssues.varianceCodes.expected_cost_only_attribution', {
        defaultValue: 'Expected cost-only attribution',
      });
    default:
      return issueCodeLabel(t, value);
  }
}

function subjectKindLabel(t: TFunction, value: string): string {
  switch (value) {
    case 'offer':
      return t('marketplaceIssues.subjectKinds.offer', { defaultValue: 'Offer' });
    case 'account':
      return t('marketplaceIssues.subjectKinds.account', { defaultValue: 'Account' });
    case 'subscription_term':
      return t('marketplaceIssues.subjectKinds.subscription_term', {
        defaultValue: 'Subscription term',
      });
    case 'pool':
      return t('marketplaceIssues.subjectKinds.pool', { defaultValue: 'Pool' });
    default:
      return value;
  }
}

function reviewStatusLabel(t: TFunction, value: string): string {
  switch (value) {
    case 'unmapped':
      return t('marketplaceIssues.reviewStatus.unmapped', { defaultValue: 'Unmapped' });
    case 'ambiguous':
      return t('marketplaceIssues.reviewStatus.ambiguous', { defaultValue: 'Ambiguous' });
    case 'resolved':
      return t('marketplaceIssues.reviewStatus.resolved', { defaultValue: 'Resolved' });
    case 'dismissed':
      return t('marketplaceIssues.reviewStatus.dismissed', { defaultValue: 'Dismissed' });
    default:
      return value;
  }
}

function resolutionKindLabel(t: TFunction, value: string): string {
  switch (value) {
    case 'reconciliation_cleared':
      return t('marketplaceIssues.resolutionKinds.reconciliation_cleared', {
        defaultValue: 'Cleared by reconciliation',
      });
    case 'mapping_repaired':
      return t('marketplaceIssues.resolutionKinds.mapping_repaired', {
        defaultValue: 'Mapping repaired',
      });
    case 'operator_resolved':
      return t('marketplaceIssues.resolutionKinds.operator_resolved', {
        defaultValue: 'Resolved by operator',
      });
    default:
      return value;
  }
}

function historyEventLabel(t: TFunction, value: string): string {
  switch (value) {
    case 'opened':
      return t('marketplaceIssues.historyEvents.opened', { defaultValue: 'Opened' });
    case 'acknowledged':
      return t('marketplaceIssues.historyEvents.acknowledged', { defaultValue: 'Acknowledged' });
    case 'resolved':
      return t('marketplaceIssues.historyEvents.resolved', { defaultValue: 'Resolved' });
    case 'reopened':
      return t('marketplaceIssues.historyEvents.reopened', { defaultValue: 'Reopened' });
    default:
      return value;
  }
}

function getIssueStatusBadgeVariant(
  status: MarketplaceReconciliationIssueView['status']
): 'error' | 'warning' | 'success' {
  if (status === 'open') return 'error';
  if (status === 'acknowledged') return 'warning';
  return 'success';
}

const MarketplaceBillingIssueQueueTab: React.FC = () => {
  const { t } = useTranslation('msp/billing');
  const { locale, formatDate, formatCalendarDate } = useFormatters();

  // Periods are stored as midnight UTC and name a day, so they must not shift with the viewer.
  const formatPeriodDay = (value: string | null | undefined): string => {
    if (!value) return '—';
    return Number.isNaN(Date.parse(value)) ? value : formatCalendarDate(value);
  };
  const formatDateTime = (value: string | null | undefined): string => {
    if (!value) return '—';
    return Number.isNaN(Date.parse(value))
      ? value
      : formatDate(value, { dateStyle: 'medium', timeStyle: 'short' });
  };

  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [actionNotice, setActionNotice] = useState<string | null>(null);
  const [queue, setQueue] = useState<MarketplaceBillingIssueQueueView | null>(null);
  const [canMutate, setCanMutate] = useState(false);

  // Filters
  const [statusFilter, setStatusFilter] = useState<'active' | 'open' | 'acknowledged' | 'resolved' | 'all'>('active');
  const [severityFilter, setSeverityFilter] = useState<'all' | 'blocking' | 'warning'>('all');
  const [searchQuery, setSearchQuery] = useState('');

  // Issue detail / history drawer-card
  const [selectedIssueId, setSelectedIssueId] = useState<string | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [issueDetail, setIssueDetail] = useState<MarketplaceBillingIssueDetailView | null>(null);

  // Acknowledge / Resolve dialog
  const [reasonDialog, setReasonDialog] = useState<{
    mode: 'acknowledge' | 'resolve';
    issue: MarketplaceReconciliationIssueView;
  } | null>(null);
  const [reasonText, setReasonText] = useState('');
  const [submittingReason, setSubmittingReason] = useState(false);

  // Map dialog (for unmapped/ambiguous mapping review OR issue's unmapped offer/subject)
  const [mapDialog, setMapDialog] = useState<{
    review?: MarketplaceMappingReviewView;
    issue?: MarketplaceReconciliationIssueView;
  } | null>(null);
  const [mapTargetKind, setMapTargetKind] = useState<MarketplaceResolvedTargetKind>('product');
  const [mapTargetId, setMapTargetId] = useState('');
  const [mapNote, setMapNote] = useState('');
  const [submittingMap, setSubmittingMap] = useState(false);

  // Retry busy state
  const [retryingIssueId, setRetryingIssueId] = useState<string | null>(null);

  const loadQueue = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const params = new URLSearchParams();
      if (statusFilter === 'all' || statusFilter === 'resolved') {
        params.set('includeResolved', 'true');
      }
      if (statusFilter === 'open' || statusFilter === 'acknowledged' || statusFilter === 'resolved') {
        params.set('status', statusFilter);
      } else if (statusFilter === 'all') {
        params.set('status', 'all');
      }
      if (severityFilter !== 'all') {
        params.set('severity', severityFilter);
      }

      const response = await fetch(`/api/billing/marketplace/issues?${params.toString()}`, {
        method: 'GET',
        credentials: 'same-origin',
        cache: 'no-store',
      });
      const payload = (await response.json().catch(() => null)) as IssueQueueApiResponse | null;
      if (!response.ok || !payload?.success || !payload.data) {
        setError(
          payload?.error ||
            t('marketplaceIssues.errors.loadFailed', {
              defaultValue: 'Failed to load marketplace billing issue queue.',
            })
        );
        setQueue(null);
        return;
      }
      setQueue(payload.data);
      setCanMutate(Boolean(payload.data.permissions?.canMutate));
    } catch (err) {
      setError(err instanceof Error ? err.message : t('marketplaceIssues.errors.loadFailed', {
        defaultValue: 'Failed to load marketplace billing issue queue.',
      }));
    } finally {
      setLoading(false);
    }
  }, [statusFilter, severityFilter, t]);

  useEffect(() => {
    void loadQueue();
  }, [loadQueue]);

  const loadIssueDetail = useCallback(async (issueId: string) => {
    setSelectedIssueId(issueId);
    setDetailLoading(true);
    setError(null);
    try {
      const response = await fetch(
        `/api/billing/marketplace/issues/${encodeURIComponent(issueId)}`,
        {
          method: 'GET',
          credentials: 'same-origin',
          cache: 'no-store',
        }
      );
      const payload = (await response.json().catch(() => null)) as IssueDetailApiResponse | null;
      if (!response.ok || !payload?.success || !payload.data) {
        setError(payload?.error || t('marketplaceIssues.errors.historyLoadFailed', {
          defaultValue: 'Failed to load issue history.',
        }));
        setIssueDetail(null);
        return;
      }
      setIssueDetail(payload.data);
    } catch (err) {
      setError(err instanceof Error ? err.message : t('marketplaceIssues.errors.historyLoadFailed', {
        defaultValue: 'Failed to load issue history.',
      }));
    } finally {
      setDetailLoading(false);
    }
  }, [t]);

  const openMapDialogForReview = (review: MarketplaceMappingReviewView) => {
    const defaultKind: MarketplaceResolvedTargetKind =
      review.subjectKind === 'account' ? 'client' : 'product';
    setMapTargetKind(defaultKind);
    const defaultTarget =
      review.candidates[0]?.targetId ??
      (defaultKind === 'client'
        ? queue?.lookupOptions.clients[0]?.clientId ?? ''
        : queue?.lookupOptions.products[0]?.serviceId ?? '');
    setMapTargetId(defaultTarget);
    setMapNote('');
    setMapDialog({ review });
  };

  const openMapDialogForIssue = (issue: MarketplaceReconciliationIssueView) => {
    setMapTargetKind('product');
    setMapTargetId(issue.serviceId || queue?.lookupOptions.products[0]?.serviceId || '');
    setMapNote('');
    setMapDialog({ issue });
  };

  const handleSubmitReason = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!reasonDialog) return;
    const trimmed = reasonText.trim();
    if (!trimmed) return;

    setSubmittingReason(true);
    setError(null);
    setActionNotice(null);
    try {
      const endpoint =
        reasonDialog.mode === 'acknowledge'
          ? `/api/billing/marketplace/issues/${encodeURIComponent(reasonDialog.issue.issueId)}/acknowledge`
          : `/api/billing/marketplace/issues/${encodeURIComponent(reasonDialog.issue.issueId)}/resolve`;

      const response = await fetch(endpoint, {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ reason: trimmed }),
      });
      const payload = (await response.json().catch(() => null)) as {
        success?: boolean;
        error?: string;
      } | null;
      if (!response.ok || !payload?.success) {
        setError(
          payload?.error ||
            (reasonDialog.mode === 'acknowledge'
              ? t('marketplaceIssues.errors.acknowledgeFailed', {
                defaultValue: 'Failed to acknowledge issue.',
              })
              : t('marketplaceIssues.errors.resolveFailed', {
                defaultValue: 'Failed to resolve issue.',
              }))
        );
        return;
      }

      const targetIssueId = reasonDialog.issue.issueId;
      setActionNotice(
        reasonDialog.mode === 'acknowledge'
          ? t('marketplaceIssues.notices.acknowledged', {
              defaultValue:
                'Issue acknowledged. Any active billing hold remains in effect until underlying evidence is repaired.',
            })
          : t('marketplaceIssues.notices.resolved', {
              defaultValue: 'Issue resolved and recorded in audit history.',
            })
      );
      setReasonDialog(null);
      setReasonText('');
      await loadQueue();
      if (selectedIssueId === targetIssueId) {
        await loadIssueDetail(targetIssueId);
      }
    } finally {
      setSubmittingReason(false);
    }
  };

  const handleRetryIssue = async (issue: MarketplaceReconciliationIssueView) => {
    setRetryingIssueId(issue.issueId);
    setError(null);
    setActionNotice(null);
    try {
      const response = await fetch(
        `/api/billing/marketplace/issues/${encodeURIComponent(issue.issueId)}/retry`,
        {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ retrySource: true }),
        }
      );
      const payload = (await response.json().catch(() => null)) as {
        success?: boolean;
        data?: { reconciliationSync?: { resolvedIssues?: unknown[] } };
        error?: string;
      } | null;
      if (!response.ok || !payload?.success) {
        setError(payload?.error || t('marketplaceIssues.errors.retryFailed', {
          defaultValue: 'Failed to retry reconciliation.',
        }));
        return;
      }

      const resolvedCount = payload.data?.reconciliationSync?.resolvedIssues?.length ?? 0;
      setActionNotice(
        resolvedCount > 0
          ? t('marketplaceIssues.notices.retryCleared', {
            count: resolvedCount,
            defaultValue: 'Retry complete: {{count}} issues cleared after re-evaluation.',
            defaultValue_one: 'Retry complete: {{count}} issue cleared after re-evaluation.',
          })
          : t('marketplaceIssues.notices.retryRefreshed', {
              defaultValue: 'Retry complete: issue evidence re-evaluated.',
            })
      );
      await loadQueue();
      if (selectedIssueId === issue.issueId) {
        await loadIssueDetail(issue.issueId);
      }
    } finally {
      setRetryingIssueId(null);
    }
  };

  const handleSubmitMap = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!mapDialog) return;
    setSubmittingMap(true);
    setError(null);
    setActionNotice(null);
    try {
      let body: Record<string, unknown>;
      if (mapDialog.review) {
        body = {
          mode: 'mapping_review',
          reviewId: mapDialog.review.reviewId,
          targetKind: mapTargetKind,
          targetId: mapTargetKind === 'shared_pool' ? null : mapTargetId || null,
          resolutionNote: mapNote.trim() || null,
        };
      } else if (mapDialog.issue?.supplierOfferId) {
        body = {
          mode: 'supplier_offer',
          supplierOfferId: mapDialog.issue.supplierOfferId,
          serviceId: mapTargetId,
          periodStart: mapDialog.issue.periodStart,
          periodEnd: mapDialog.issue.periodEnd,
          resolutionNote: mapNote.trim() || null,
        };
      } else if (
        mapDialog.issue?.subjectMappingId &&
        mapDialog.issue.subjectExternalIdentityId &&
        mapDialog.issue.subjectFamily &&
        (mapDialog.issue.subjectConnectionId || mapDialog.issue.connectionId)
      ) {
        body = {
          mode: 'subject_mapping',
          connectionId: mapDialog.issue.subjectConnectionId || mapDialog.issue.connectionId,
          externalIdentityId: mapDialog.issue.subjectExternalIdentityId,
          subjectKind: mapDialog.issue.subjectFamily,
          ...(mapTargetKind === 'supplier_offer'
            ? { supplierOfferId: mapTargetId }
            : { serviceId: mapTargetId }),
          unitOfMeasure: mapDialog.issue.unitOfMeasure,
          periodStart: mapDialog.issue.periodStart,
          periodEnd: mapDialog.issue.periodEnd,
          resolutionNote: mapNote.trim() || null,
        };
      } else {
        setError(t('marketplaceIssues.errors.mapTargetUnknown', {
          defaultValue: 'Unable to determine mapping target for this issue.',
        }));
        return;
      }

      const response = await fetch('/api/billing/marketplace/issues/map', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      const payload = (await response.json().catch(() => null)) as {
        success?: boolean;
        data?: {
          reEvaluation?: {
            evaluatedBindingIds?: string[];
            resolvedIssues?: unknown[];
          } | null;
        };
        error?: string;
      } | null;
      if (!response.ok || !payload?.success) {
        setError(payload?.error || t('marketplaceIssues.errors.mapFailed', {
          defaultValue: 'Failed to apply mapping repair.',
        }));
        return;
      }

      const evaluated = payload.data?.reEvaluation?.evaluatedBindingIds?.length ?? 0;
      const resolved = payload.data?.reEvaluation?.resolvedIssues?.length ?? 0;
      setActionNotice(
        t('marketplaceIssues.notices.mapped', {
          defaultValue:
            'Mapping updated. Re-evaluated: {{bindings}}. Cleared: {{issues}}. Unrelated clients and drafts were not modified.',
          bindings: t('marketplaceIssues.notices.mappedBindings', {
            count: evaluated,
            defaultValue: '{{count}} affected bindings',
            defaultValue_one: '{{count}} affected binding',
          }),
          issues: t('marketplaceIssues.notices.mappedIssues', {
            count: resolved,
            defaultValue: '{{count}} issues',
            defaultValue_one: '{{count}} issue',
          }),
        })
      );
      setMapDialog(null);
      setMapNote('');
      await loadQueue();
      if (selectedIssueId) {
        await loadIssueDetail(selectedIssueId);
      }
    } finally {
      setSubmittingMap(false);
    }
  };

  const filteredIssues = useMemo(() => {
    const list = queue?.issues ?? [];
    const term = searchQuery.trim().toLowerCase();
    if (!term) return list;
    return list.filter(
      (i) =>
        i.clientName.toLowerCase().includes(term) ||
        i.contractName.toLowerCase().includes(term) ||
        i.serviceName.toLowerCase().includes(term) ||
        i.summary.toLowerCase().includes(term) ||
        i.issueCode.toLowerCase().includes(term)
    );
  }, [queue?.issues, searchQuery]);

  const filteredReviews = useMemo(() => {
    const list = queue?.mappingReviews ?? [];
    const term = searchQuery.trim().toLowerCase();
    if (!term) return list;
    return list.filter(
      (r) =>
        r.subjectDisplayName.toLowerCase().includes(term) ||
        r.reasonDetail.toLowerCase().includes(term) ||
        (r.connectionDisplayName ?? '').toLowerCase().includes(term)
    );
  }, [queue?.mappingReviews, searchQuery]);

  if (loading && !queue) {
    return (
      <Card id="marketplace-billing-issues-loading">
        <CardContent className="py-8">
          <div className="flex flex-col items-center justify-center gap-2">
            <Spinner size="md" />
            <span className="text-sm text-muted-foreground">
              {t('marketplaceIssues.loading', {
                defaultValue: 'Loading billing issue queue...',
              })}
            </span>
          </div>
        </CardContent>
      </Card>
    );
  }

  const summary = queue?.summary;
  const expectedVariances = queue?.expectedVariances ?? [];
  const operatorName = t('marketplaceIssues.issue.operator', { defaultValue: 'operator' });
  const systemName = t('marketplaceIssues.issue.system', { defaultValue: 'system' });

  return (
    <div className="space-y-6" id="marketplace-billing-issue-queue">
      {/* Header & Summary */}
      <Card>
        <CardHeader className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
          <div>
            <CardTitle className="flex items-center gap-2">
              <ShieldAlert className="h-5 w-5 text-primary" />
              {t('marketplaceIssues.title', {
                defaultValue: 'Marketplace billing issue queue',
              })}
            </CardTitle>
            <CardDescription>
              {t('marketplaceIssues.description', {
                defaultValue:
                  'Compare procurement, assignment/usage, and contract-billed quantities over compatible periods, repair unmapped subjects, and resolve billing holds without disturbing unaffected clients.',
              })}
            </CardDescription>
          </div>
          <Button
            id="marketplace-issues-refresh-button"
            type="button"
            variant="outline"
            size="sm"
            onClick={() => void loadQueue()}
            disabled={loading}
          >
            <RefreshCw className="mr-1.5 h-4 w-4" />
            {t('marketplaceIssues.actions.refresh', { defaultValue: 'Refresh' })}
          </Button>
        </CardHeader>

        <CardContent className="space-y-4">
          {!canMutate && (
            <Alert id="marketplace-issues-readonly-notice">
              <AlertDescription>
                {t('marketplaceIssues.readOnlyNotice', {
                  defaultValue:
                    'Read-only view: you can inspect issues, evidence links, and audit history, but billing update permissions are required to map, retry, acknowledge, or resolve exceptions.',
                })}
              </AlertDescription>
            </Alert>
          )}

          {error && (
            <Alert variant="destructive" id="marketplace-issues-error">
              <AlertDescription>{error}</AlertDescription>
            </Alert>
          )}

          {actionNotice && (
            <Alert id="marketplace-issues-notice">
              <AlertDescription>{actionNotice}</AlertDescription>
            </Alert>
          )}

          {summary && (
            <div
              className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-5"
              id="marketplace-issues-summary"
            >
              <div className="rounded-lg border border-[rgb(var(--color-border-200))] bg-[rgb(var(--color-card))] p-3">
                <p className="text-xs text-muted-foreground">
                  {t('marketplaceIssues.summary.openExceptions', { defaultValue: 'Open exceptions' })}
                </p>
                <p className="mt-1 text-xl font-semibold">{summary.openIssuesCount}</p>
              </div>
              <div className="rounded-lg border border-[rgb(var(--color-border-200))] bg-[rgb(var(--color-card))] p-3">
                <p className="text-xs text-muted-foreground">
                  {t('marketplaceIssues.summary.blockingHolds', {
                    defaultValue: 'Blocking billing holds',
                  })}
                </p>
                <p className="mt-1 text-xl font-semibold">{summary.blockingHoldsCount}</p>
              </div>
              <div className="rounded-lg border border-[rgb(var(--color-border-200))] bg-[rgb(var(--color-card))] p-3">
                <p className="text-xs text-muted-foreground">
                  {t('marketplaceIssues.summary.acknowledgedHeld', {
                    defaultValue: 'Acknowledged (held)',
                  })}
                </p>
                <p className="mt-1 text-xl font-semibold">{summary.acknowledgedIssuesCount}</p>
              </div>
              <div className="rounded-lg border border-[rgb(var(--color-border-200))] bg-[rgb(var(--color-card))] p-3">
                <p className="text-xs text-muted-foreground">
                  {t('marketplaceIssues.summary.unmappedSubjects', {
                    defaultValue: 'Unmapped / ambiguous subjects',
                  })}
                </p>
                <p className="mt-1 text-xl font-semibold">{summary.openMappingReviewsCount}</p>
              </div>
              <div className="rounded-lg border border-[rgb(var(--color-border-200))] bg-[rgb(var(--color-card))] p-3">
                <p className="text-xs text-muted-foreground">
                  {t('marketplaceIssues.summary.expectedUnusedCapacity', {
                    defaultValue: 'Expected unused capacity',
                  })}
                </p>
                <p className="mt-1 text-xl font-semibold">{summary.expectedVariancesCount}</p>
              </div>
            </div>
          )}

          {/* Filters */}
          <div className="flex flex-wrap items-center gap-3">
            <div className="min-w-[200px] flex-1">
              <Input
                id="marketplace-issues-search-input"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                placeholder={t('marketplaceIssues.filters.searchPlaceholder', {
                  defaultValue: 'Search by client, contract, product, or subject...',
                })}
              />
            </div>
            <select
              id="marketplace-issues-status-filter"
              aria-label={t('marketplaceIssues.filters.statusLabel', {
                defaultValue: 'Issue status filter',
              })}
              value={statusFilter}
              onChange={(e) =>
                setStatusFilter(
                  e.target.value as 'active' | 'open' | 'acknowledged' | 'resolved' | 'all'
                )
              }
              className="rounded-md border border-[rgb(var(--color-border-200))] bg-[rgb(var(--color-card))] px-3 h-control text-sm"
            >
              <option value="active">
                {t('marketplaceIssues.filters.openAndAcknowledged', {
                  defaultValue: 'Open & acknowledged',
                })}
              </option>
              <option value="open">
                {t('marketplaceIssues.filters.openOnly', { defaultValue: 'Open only' })}
              </option>
              <option value="acknowledged">
                {t('marketplaceIssues.filters.acknowledgedOnly', { defaultValue: 'Acknowledged only' })}
              </option>
              <option value="resolved">
                {t('marketplaceIssues.filters.resolvedOnly', { defaultValue: 'Resolved only' })}
              </option>
              <option value="all">
                {t('marketplaceIssues.filters.allStatuses', { defaultValue: 'All statuses' })}
              </option>
            </select>
            <select
              id="marketplace-issues-severity-filter"
              aria-label={t('marketplaceIssues.filters.severityLabel', {
                defaultValue: 'Issue severity filter',
              })}
              value={severityFilter}
              onChange={(e) =>
                setSeverityFilter(e.target.value as 'all' | 'blocking' | 'warning')
              }
              className="rounded-md border border-[rgb(var(--color-border-200))] bg-[rgb(var(--color-card))] px-3 h-control text-sm"
            >
              <option value="all">
                {t('marketplaceIssues.filters.allSeverities', { defaultValue: 'All severities' })}
              </option>
              <option value="blocking">
                {t('marketplaceIssues.filters.blockingHolds', { defaultValue: 'Blocking holds' })}
              </option>
              <option value="warning">
                {t('marketplaceIssues.filters.warnings', { defaultValue: 'Warnings' })}
              </option>
            </select>
          </div>
        </CardContent>
      </Card>

      {/* Section 1: Actionable Reconciliation Exceptions */}
      <Card id="marketplace-actionable-issues-section">
        <CardHeader>
          <CardTitle className="flex items-center gap-2 text-lg">
            <AlertTriangle className="h-4 w-4 text-[rgb(var(--color-accent-700))]" />
            {t('marketplaceIssues.sections.actionable', {
              defaultValue: 'Actionable billing exceptions',
            })}
          </CardTitle>
          <CardDescription>
            {t('marketplaceIssues.sections.actionableDescription', {
              defaultValue: 'Exceptions that block derived charges, require missing/stale evidence recovery, or indicate quantity/pricing discrepancies.',
            })}
          </CardDescription>
        </CardHeader>
        <CardContent>
          {filteredIssues.length === 0 ? (
            <p className="py-6 text-center text-sm text-muted-foreground" id="marketplace-no-issues">
              {t('marketplaceIssues.empty.issues', {
                defaultValue: 'No actionable billing exceptions match the current filters.',
              })}
            </p>
          ) : (
            <div className="space-y-4">
              {filteredIssues.map((issue) => (
                <div
                  key={issue.issueId}
                  id={`marketplace-issue-card-${issue.issueId}`}
                  className="rounded-lg border border-[rgb(var(--color-border-200))] bg-[rgb(var(--color-card))] p-4 space-y-3"
                >
                  <div className="flex flex-col gap-2 sm:flex-row sm:items-start sm:justify-between">
                    <div className="space-y-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="font-semibold">{issue.clientName}</span>
                        <span className="text-muted-foreground">·</span>
                        <span className="font-medium">{issue.contractName}</span>
                        <span className="text-muted-foreground">·</span>
                        <span>{issue.serviceName}</span>
                      </div>
                      <div className="flex flex-wrap items-center gap-1.5">
                        <Badge variant={getIssueStatusBadgeVariant(issue.status)} size="sm">
                          {issueStatusLabel(t, issue.status)}
                        </Badge>
                        <Badge
                          variant={issue.severity === 'blocking' ? 'error' : 'warning'}
                          size="sm"
                        >
                          {issue.blocksBilling
                            ? t('marketplaceIssues.issue.billingHold', { defaultValue: 'Billing hold' })
                            : severityLabel(t, issue.severity)}
                        </Badge>
                        <Badge variant="outline" size="sm">
                          {issueCodeLabel(t, issue.issueCode)}
                        </Badge>
                        {issue.affectsDerivedCharge && issue.blocksBilling && (
                          <Badge variant="error" size="sm">
                            {t('marketplaceIssues.issue.heldDerivedCharge', {
                              defaultValue: 'Held derived charge',
                            })}
                          </Badge>
                        )}
                        {issue.reopenCount > 0 && (
                          <Badge variant="warning" size="sm">
                            {t('marketplaceIssues.issue.reopened', {
                              defaultValue: 'Reopened {{times}}×',
                              times: issue.reopenCount,
                            })}
                          </Badge>
                        )}
                      </div>
                    </div>

                    <div className="text-xs text-muted-foreground sm:text-right">
                      <div>
                        {t('marketplaceIssues.issue.period', {
                          defaultValue: 'Period: {{start}} – {{end}}',
                          start: formatPeriodDay(issue.periodStart),
                          end: formatPeriodDay(issue.periodEnd),
                        })}
                      </div>
                      <div>
                        {t('marketplaceIssues.issue.firstOccurred', {
                          count: issue.occurrenceCount,
                          defaultValue: 'First occurred: {{date}} ({{count}} occurrences)',
                          defaultValue_one: 'First occurred: {{date}} ({{count}} occurrence)',
                          date: formatDateTime(issue.firstOccurredAt),
                        })}
                      </div>
                    </div>
                  </div>

                  <p className="text-sm">{issue.summary}</p>

                  {/* Quantity & Pricing Comparison Strip */}
                  <div className="grid grid-cols-2 gap-2 rounded-md bg-muted/40 p-3 text-xs sm:grid-cols-5">
                    <div>
                      <span className="text-muted-foreground">
                        {t('marketplaceIssues.issue.procured', { defaultValue: 'Procured' })}
                      </span>
                      <div className="font-medium">
                        {issue.quantities.procured !== null
                          ? `${issue.quantities.procured} ${issue.quantities.unitOfMeasure}`
                          : '—'}
                      </div>
                    </div>
                    <div>
                      <span className="text-muted-foreground">
                        {t('marketplaceIssues.issue.assignedUsage', {
                          defaultValue: 'Assigned / usage',
                        })}
                      </span>
                      <div className="font-medium">
                        {issue.quantities.assigned !== null
                          ? `${issue.quantities.assigned} ${issue.quantities.unitOfMeasure}`
                          : '—'}
                      </div>
                    </div>
                    <div>
                      <span className="text-muted-foreground">
                        {t('marketplaceIssues.issue.contracted', { defaultValue: 'Contracted' })}
                      </span>
                      <div className="font-medium">
                        {issue.quantities.contracted !== null
                          ? `${issue.quantities.contracted} ${issue.quantities.unitOfMeasure}`
                          : '—'}
                      </div>
                    </div>
                    <div>
                      <span className="text-muted-foreground">
                        {t('marketplaceIssues.issue.billed', { defaultValue: 'Billed' })}
                      </span>
                      <div className="font-medium">
                        {issue.quantities.billed !== null
                          ? `${issue.quantities.billed} ${issue.quantities.unitOfMeasure}`
                          : '—'}
                      </div>
                    </div>
                    <div>
                      <span className="text-muted-foreground">
                        {t('marketplaceIssues.issue.derivedRate', { defaultValue: 'Derived rate' })}
                      </span>
                      <div className="font-medium">
                        {formatMoneyMinor(
                          issue.pricing.sellUnitRateMinorUnits,
                          issue.pricing.currencyCode,
                          locale
                        )}
                      </div>
                    </div>
                  </div>

                  {/* Acknowledgement / Resolution banner */}
                  {issue.status === 'acknowledged' && issue.acknowledgedReason && (
                    <div className="rounded-md chip-accent px-3 py-2 text-xs">
                      {issue.blocksBilling
                        ? t('marketplaceIssues.issue.acknowledgedHeldBanner', {
                          defaultValue: 'Acknowledged by {{actor}} on {{date}}: “{{reason}}” — Billing hold remains active; acknowledgement does not supply cost or authorize a held charge.',
                          actor: issue.acknowledgedBy || operatorName,
                          date: formatDateTime(issue.acknowledgedAt),
                          reason: issue.acknowledgedReason,
                        })
                        : t('marketplaceIssues.issue.acknowledgedBanner', {
                          defaultValue: 'Acknowledged by {{actor}} on {{date}}: “{{reason}}”',
                          actor: issue.acknowledgedBy || operatorName,
                          date: formatDateTime(issue.acknowledgedAt),
                          reason: issue.acknowledgedReason,
                        })}
                    </div>
                  )}

                  {issue.status === 'resolved' && issue.resolutionReason && (
                    <div className="rounded-md chip-secondary px-3 py-2 text-xs">
                      {issue.resolutionKind
                        ? t('marketplaceIssues.issue.resolvedKindBanner', {
                          defaultValue: 'Resolved ({{kind}}) by {{actor}} on {{date}}: “{{reason}}”',
                          kind: resolutionKindLabel(t, issue.resolutionKind),
                          actor: issue.resolvedBy || systemName,
                          date: formatDateTime(issue.resolvedAt),
                          reason: issue.resolutionReason,
                        })
                        : t('marketplaceIssues.issue.resolvedBanner', {
                          defaultValue: 'Resolved by {{actor}} on {{date}}: “{{reason}}”',
                          actor: issue.resolvedBy || systemName,
                          date: formatDateTime(issue.resolvedAt),
                          reason: issue.resolutionReason,
                        })}
                    </div>
                  )}

                  {/* Deep Links */}
                  <div className="flex flex-wrap items-center gap-3 text-xs">
                    <a
                      id={`marketplace-issue-contract-link-${issue.issueId}`}
                      href={issue.links.contractHref}
                      className="inline-flex items-center gap-1 text-primary underline"
                    >
                      <ExternalLink className="h-3.5 w-3.5" />
                      {t('marketplaceIssues.issue.contractLink', {
                        defaultValue: 'Contract: {{name}}',
                        name: issue.contractName,
                      })}
                    </a>

                    {issue.links.sourceEvidenceHref && (
                      <a
                        id={`marketplace-issue-evidence-link-${issue.issueId}`}
                        href={issue.links.sourceEvidenceHref}
                        className="inline-flex items-center gap-1 text-primary underline"
                      >
                        <Link2 className="h-3.5 w-3.5" />
                        {t('marketplaceIssues.issue.sourceEvidence', {
                          defaultValue: 'Source evidence ({{source}})',
                          source:
                            issue.connectionDisplayName ||
                            issue.providerDisplayName ||
                            t('marketplaceIssues.issue.sourceFallback', { defaultValue: 'Source' }),
                        })}
                      </a>
                    )}

                    {issue.links.affectedDraftInvoices.map((draft) => (
                      <a
                        key={draft.invoiceId}
                        id={`marketplace-issue-draft-link-${issue.issueId}-${draft.invoiceId}`}
                        href={draft.href}
                        className="inline-flex items-center gap-1 text-primary underline"
                      >
                        <ExternalLink className="h-3.5 w-3.5" />
                        {t('marketplaceIssues.issue.draftWithAmount', {
                          defaultValue: 'Draft {{number}} ({{amount}})',
                          number: draft.invoiceNumber,
                          amount: formatMoneyMinor(draft.totalAmountMinorUnits, draft.currencyCode, locale),
                        })}
                      </a>
                    ))}
                  </div>

                  {/* Actions */}
                  <div className="flex flex-wrap items-center justify-between gap-2 border-t border-[rgb(var(--color-border-200))] pt-3">
                    <Button
                      id={`marketplace-issue-history-button-${issue.issueId}`}
                      type="button"
                      size="sm"
                      variant="ghost"
                      onClick={() => void loadIssueDetail(issue.issueId)}
                    >
                      <History className="mr-1.5 h-3.5 w-3.5" />
                      {t('marketplaceIssues.actions.history', {
                        defaultValue: 'History ({{entries}})',
                        entries: issue.historyCount,
                      })}
                    </Button>

                    {canMutate && issue.status !== 'resolved' && (
                      <div className="flex flex-wrap items-center gap-2">
                        {(issue.supplierOfferId ||
                          (issue.subjectMappingId &&
                            issue.subjectExternalIdentityId &&
                            issue.subjectFamily &&
                            (issue.subjectConnectionId || issue.connectionId))) && (
                          <Button
                            id={`marketplace-issue-map-button-${issue.issueId}`}
                            type="button"
                            size="sm"
                            variant="outline"
                            onClick={() => openMapDialogForIssue(issue)}
                          >
                            {t('marketplaceIssues.actions.map', { defaultValue: 'Map' })}
                          </Button>
                        )}
                        <Button
                          id={`marketplace-issue-retry-button-${issue.issueId}`}
                          type="button"
                          size="sm"
                          variant="outline"
                          disabled={retryingIssueId === issue.issueId}
                          onClick={() => void handleRetryIssue(issue)}
                        >
                          <RefreshCw className="mr-1 h-3.5 w-3.5" />
                          {t('marketplaceIssues.actions.retry', { defaultValue: 'Retry' })}
                        </Button>
                        {issue.status === 'open' && (
                          <Button
                            id={`marketplace-issue-acknowledge-button-${issue.issueId}`}
                            type="button"
                            size="sm"
                            variant="secondary"
                            onClick={() => {
                              setReasonText('');
                              setReasonDialog({ mode: 'acknowledge', issue });
                            }}
                          >
                            {t('marketplaceIssues.actions.acknowledge', { defaultValue: 'Acknowledge' })}
                          </Button>
                        )}
                        <Button
                          id={`marketplace-issue-resolve-button-${issue.issueId}`}
                          type="button"
                          size="sm"
                          onClick={() => {
                            setReasonText('');
                            setReasonDialog({ mode: 'resolve', issue });
                          }}
                        >
                          <CheckCircle2 className="mr-1 h-3.5 w-3.5" />
                          {t('marketplaceIssues.actions.resolve', { defaultValue: 'Resolve' })}
                        </Button>
                      </div>
                    )}
                  </div>
                </div>
              ))}
            </div>
          )}
        </CardContent>
      </Card>

      {/* Section 2: Unmapped & Ambiguous Mapping Reviews */}
      <Card id="marketplace-mapping-reviews-section">
        <CardHeader>
          <CardTitle className="text-lg">
            {t('marketplaceIssues.sections.mappingReviews', {
              defaultValue: 'Unmapped & ambiguous subjects',
            })}
          </CardTitle>
          <CardDescription>
            {t('marketplaceIssues.sections.mappingReviewsDescription', {
              defaultValue: 'Resolve unmapped or ambiguous offers, accounts, subscriptions, and pools directly from the queue. Only affected bindings and drafts are re-evaluated.',
            })}
          </CardDescription>
        </CardHeader>
        <CardContent>
          {filteredReviews.length === 0 ? (
            <p className="py-4 text-center text-sm text-muted-foreground" id="marketplace-no-reviews">
              {t('marketplaceIssues.empty.reviews', {
                defaultValue: 'No unmapped or ambiguous subjects require review.',
              })}
            </p>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-left text-sm">
                <thead className="border-b border-[rgb(var(--color-border-200))] text-xs uppercase text-muted-foreground">
                  <tr>
                    <th className="py-2 pr-4">
                      {t('marketplaceIssues.reviews.columns.subject', { defaultValue: 'Subject' })}
                    </th>
                    <th className="py-2 pr-4">
                      {t('marketplaceIssues.reviews.columns.kindStatus', {
                        defaultValue: 'Kind / status',
                      })}
                    </th>
                    <th className="py-2 pr-4">
                      {t('marketplaceIssues.reviews.columns.sourceReason', {
                        defaultValue: 'Source & reason',
                      })}
                    </th>
                    <th className="py-2 pr-4">
                      {t('marketplaceIssues.reviews.columns.affected', {
                        defaultValue: 'Affected contracts & drafts',
                      })}
                    </th>
                    <th className="py-2 text-right">
                      {t('marketplaceIssues.reviews.columns.action', { defaultValue: 'Action' })}
                    </th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[rgb(var(--color-border-200))]">
                  {filteredReviews.map((review) => (
                    <tr key={review.reviewId} id={`marketplace-review-row-${review.reviewId}`}>
                      <td className="py-3 pr-4">
                        <div className="font-medium">{review.subjectDisplayName}</div>
                        {review.externalSku && (
                          <div className="text-xs text-muted-foreground">
                            {t('marketplaceIssues.reviews.sku', {
                              defaultValue: 'SKU: {{sku}}',
                              sku: review.externalSku,
                            })}
                          </div>
                        )}
                      </td>
                      <td className="py-3 pr-4">
                        <div className="flex flex-wrap gap-1.5">
                          <Badge variant="outline" size="sm">
                            {subjectKindLabel(t, review.subjectKind)}
                          </Badge>
                          <Badge
                            variant={
                              review.reviewStatus === 'resolved'
                                ? 'success'
                                : review.reviewStatus === 'ambiguous'
                                  ? 'warning'
                                  : 'error'
                            }
                            size="sm"
                          >
                            {reviewStatusLabel(t, review.reviewStatus)}
                          </Badge>
                        </div>
                      </td>
                      <td className="py-3 pr-4">
                        <div className="text-xs">{review.reasonDetail}</div>
                        <div className="mt-1 flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                          {review.connectionDisplayName && (
                            <span>{review.connectionDisplayName}</span>
                          )}
                          <span>
                            {t('marketplaceIssues.reviews.seen', {
                              defaultValue: 'Seen {{times}}×',
                              times: review.occurrenceCount,
                            })}
                          </span>
                          {review.sourceEvidenceHref && (
                            <a
                              id={`marketplace-review-evidence-${review.reviewId}`}
                              href={review.sourceEvidenceHref}
                              className="text-primary underline"
                            >
                              {t('marketplaceIssues.actions.inspectSource', {
                                defaultValue: 'Inspect source',
                              })}
                            </a>
                          )}
                        </div>
                      </td>
                      <td className="py-3 pr-4 text-xs">
                        {review.affectedContracts.length === 0 &&
                        review.affectedDraftInvoices.length === 0 ? (
                          <span className="text-muted-foreground">
                            {t('marketplaceIssues.reviews.noneLinked', {
                              defaultValue: 'None linked yet',
                            })}
                          </span>
                        ) : (
                          <div className="space-y-1">
                            {review.affectedContracts.map((c) => (
                              <div key={c.clientContractId}>
                                <a
                                  id={`marketplace-review-contract-${review.reviewId}-${c.clientContractId}`}
                                  href={c.contractHref}
                                  className="text-primary underline"
                                >
                                  {c.clientName} — {c.contractName}
                                </a>
                              </div>
                            ))}
                            {review.affectedDraftInvoices.map((d) => (
                              <div key={d.invoiceId}>
                                <a
                                  id={`marketplace-review-draft-${review.reviewId}-${d.invoiceId}`}
                                  href={d.href}
                                  className="text-primary underline"
                                >
                                  {t('marketplaceIssues.issue.draft', {
                                    defaultValue: 'Draft {{number}}',
                                    number: d.invoiceNumber,
                                  })}
                                </a>
                              </div>
                            ))}
                          </div>
                        )}
                      </td>
                      <td className="py-3 text-right">
                        {canMutate && review.reviewStatus !== 'resolved' ? (
                          <Button
                            id={`marketplace-map-review-button-${review.reviewId}`}
                            type="button"
                            size="sm"
                            onClick={() => openMapDialogForReview(review)}
                          >
                            {t('marketplaceIssues.actions.map', { defaultValue: 'Map' })}
                          </Button>
                        ) : review.resolvedTargetDisplayName ? (
                          <span className="text-xs text-muted-foreground">
                            {t('marketplaceIssues.reviews.mappedTo', {
                              defaultValue: 'Mapped to {{target}}',
                              target: review.resolvedTargetDisplayName,
                            })}
                          </span>
                        ) : null}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </CardContent>
      </Card>

      {/* Section 3: Expected Variances / Normal Unused Capacity (strictly separated from exceptions) */}
      <Card id="marketplace-expected-variances-section">
        <CardHeader>
          <CardTitle className="flex items-center gap-2 text-lg">
            <Info className="h-4 w-4 text-[rgb(var(--color-primary-700))]" />
            {t('marketplaceIssues.sections.expectedVariances', {
              defaultValue: 'Expected variances & normal unused pool capacity',
            })}
          </CardTitle>
          <CardDescription>
            {t('marketplaceIssues.sections.expectedVariancesDescription', {
              defaultValue: 'Informational pool residuals, committed minimums, and cost-only attributions. These are normal operating differences — not actionable billing exceptions or holds.',
            })}
          </CardDescription>
        </CardHeader>
        <CardContent>
          {expectedVariances.length === 0 ? (
            <p className="py-4 text-center text-sm text-muted-foreground">
              {t('marketplaceIssues.empty.variances', {
                defaultValue: 'No expected variances or unused pool capacity recorded for active periods.',
              })}
            </p>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-left text-sm">
                <thead className="border-b border-[rgb(var(--color-border-200))] text-xs uppercase text-muted-foreground">
                  <tr>
                    <th className="py-2 pr-4">
                      {t('marketplaceIssues.variances.columns.item', {
                        defaultValue: 'Client / contract / product',
                      })}
                    </th>
                    <th className="py-2 pr-4">
                      {t('marketplaceIssues.variances.columns.classification', {
                        defaultValue: 'Classification',
                      })}
                    </th>
                    <th className="py-2 pr-4">
                      {t('marketplaceIssues.variances.columns.quantities', {
                        defaultValue: 'Procured vs. assigned / residual',
                      })}
                    </th>
                    <th className="py-2 pr-4">
                      {t('marketplaceIssues.variances.columns.period', { defaultValue: 'Period' })}
                    </th>
                    <th className="py-2 text-right">
                      {t('marketplaceIssues.variances.columns.contract', { defaultValue: 'Contract' })}
                    </th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[rgb(var(--color-border-200))]">
                  {expectedVariances.map((ev) => (
                    <tr key={`${ev.bindingId}-${ev.code}`}>
                      <td className="py-3 pr-4">
                        <div className="font-medium">
                          {ev.clientName} · {ev.contractName}
                        </div>
                        <div className="text-xs text-muted-foreground">{ev.serviceName}</div>
                      </td>
                      <td className="py-3 pr-4">
                        <Badge variant="info" size="sm">
                          {varianceCodeLabel(t, ev.code)}
                        </Badge>
                        <div className="mt-1 text-xs text-muted-foreground">{ev.message}</div>
                      </td>
                      <td className="py-3 pr-4 text-xs">
                        <div>
                          {t('marketplaceIssues.variances.procured', {
                            defaultValue: 'Procured: {{quantity}}',
                            quantity: `${ev.procuredQuantity ?? '—'} ${ev.unitOfMeasure}`,
                          })}
                        </div>
                        <div>
                          {t('marketplaceIssues.variances.assigned', {
                            defaultValue: 'Assigned: {{quantity}}',
                            quantity: `${ev.assignedQuantity ?? '—'} ${ev.unitOfMeasure}`,
                          })}
                        </div>
                        {ev.poolResidualQuantity !== null && (
                          <div className="font-medium">
                            {t('marketplaceIssues.variances.unusedPool', {
                              defaultValue: 'Unused pool capacity: {{quantity}}',
                              quantity: `${ev.poolResidualQuantity} ${ev.unitOfMeasure}`,
                            })}
                          </div>
                        )}
                      </td>
                      <td className="py-3 pr-4 text-xs text-muted-foreground">
                        {formatPeriodDay(ev.periodStart)} – {formatPeriodDay(ev.periodEnd)}
                      </td>
                      <td className="py-3 text-right text-xs">
                        <a
                          id={`marketplace-expected-contract-${ev.bindingId}`}
                          href={ev.contractHref}
                          className="text-primary underline"
                        >
                          {t('marketplaceIssues.actions.openContract', {
                            defaultValue: 'Open contract',
                          })}
                        </a>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </CardContent>
      </Card>

      {/* Issue Audit History Detail Card */}
      {selectedIssueId && (
        <Card id="marketplace-issue-history-panel">
          <CardHeader className="flex flex-row items-center justify-between gap-2">
            <div>
              <CardTitle className="text-base">
                {issueDetail
                  ? t('marketplaceIssues.history.titleFor', {
                    defaultValue: 'Issue history — {{client}} · {{product}}',
                    client: issueDetail.issue.clientName,
                    product: issueDetail.issue.serviceName,
                  })
                  : t('marketplaceIssues.history.title', { defaultValue: 'Issue history' })}
              </CardTitle>
              {issueDetail && (
                <CardDescription>
                  {t('marketplaceIssues.history.summary', {
                    count: issueDetail.issue.reopenCount,
                    defaultValue: 'First occurred {{date}} · Current state: {{status}} · Reopened {{count}} times',
                    defaultValue_one: 'First occurred {{date}} · Current state: {{status}} · Reopened {{count}} time',
                    date: formatDateTime(issueDetail.issue.firstOccurredAt),
                    status: issueStatusLabel(t, issueDetail.issue.status),
                  })}
                </CardDescription>
              )}
            </div>
            <Button
              id="marketplace-close-history-button"
              type="button"
              size="sm"
              variant="ghost"
              onClick={() => {
                setSelectedIssueId(null);
                setIssueDetail(null);
              }}
            >
              {t('common:actions.close', { defaultValue: 'Close' })}
            </Button>
          </CardHeader>
          <CardContent>
            {detailLoading ? (
              <div className="flex items-center gap-2 py-4 text-sm text-muted-foreground">
                <Spinner size="sm" />
                <span>
                  {t('marketplaceIssues.history.loading', {
                    defaultValue: 'Loading chronological issue history...',
                  })}
                </span>
              </div>
            ) : issueDetail ? (
              <ol className="space-y-3" id="marketplace-issue-history-list">
                {issueDetail.history.map((entry) => (
                  <li
                    key={entry.historyId}
                    className="rounded-md border border-[rgb(var(--color-border-200))] bg-[rgb(var(--color-card))] p-3 text-xs"
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex items-center gap-2">
                        <Badge variant="outline" size="sm">
                          #{entry.sequenceNumber} {historyEventLabel(t, entry.eventType)}
                        </Badge>
                        <span>
                          {entry.fromStatus
                            ? `${issueStatusLabel(t, entry.fromStatus)} → ${issueStatusLabel(t, entry.toStatus)}`
                            : issueStatusLabel(t, entry.toStatus)}
                        </span>
                        {entry.resolutionKind && (
                          <Badge variant="secondary" size="sm">
                            {resolutionKindLabel(t, entry.resolutionKind)}
                          </Badge>
                        )}
                      </div>
                      <span className="text-muted-foreground">
                        {formatDateTime(entry.occurredAt)}
                      </span>
                    </div>
                    <p className="mt-1.5 text-sm">{entry.reason}</p>
                    {entry.actor && (
                      <p className="mt-1 text-muted-foreground">
                        {t('marketplaceIssues.history.actor', {
                          defaultValue: 'Actor: {{actor}}',
                          actor: entry.actor,
                        })}
                      </p>
                    )}
                  </li>
                ))}
              </ol>
            ) : null}
          </CardContent>
        </Card>
      )}

      {/* Acknowledge / Resolve Reason Dialog (sticky footer pattern) */}
      <Dialog
        isOpen={Boolean(reasonDialog)}
        onClose={() => setReasonDialog(null)}
        title={
          reasonDialog?.mode === 'acknowledge'
            ? t('marketplaceIssues.reasonDialog.acknowledgeTitle', {
              defaultValue: 'Acknowledge billing issue',
            })
            : t('marketplaceIssues.reasonDialog.resolveTitle', {
              defaultValue: 'Resolve billing issue',
            })
        }
        className="max-w-lg"
        footer={
          <div className="flex justify-end gap-2">
            <Button
              id="marketplace-reason-cancel-button"
              type="button"
              variant="ghost"
              onClick={() => setReasonDialog(null)}
            >
              {t('common:actions.cancel', { defaultValue: 'Cancel' })}
            </Button>
            <Button
              id="marketplace-reason-submit-button"
              type="button"
              disabled={submittingReason || !reasonText.trim()}
              onClick={() =>
                (
                  document.getElementById('marketplace-reason-form') as HTMLFormElement | null
                )?.requestSubmit()
              }
            >
              {submittingReason
                ? t('common:actions.saving')
                : reasonDialog?.mode === 'acknowledge'
                  ? t('marketplaceIssues.reasonDialog.confirmAcknowledge', {
                    defaultValue: 'Confirm acknowledgement',
                  })
                  : t('marketplaceIssues.reasonDialog.confirmResolve', {
                    defaultValue: 'Confirm resolution',
                  })}
            </Button>
          </div>
        }
      >
        <DialogContent>
          <form id="marketplace-reason-form" onSubmit={handleSubmitReason} className="mt-2 space-y-4">
            {reasonDialog?.mode === 'acknowledge' && (
              <Alert id="marketplace-acknowledge-hold-warning">
                <AlertDescription>
                  {t('marketplaceIssues.reasonDialog.holdWarning', {
                    defaultValue: 'Acknowledging records operator review only. It does not clear active billing holds, supply missing cost, or authorize a held derived charge.',
                  })}
                </AlertDescription>
              </Alert>
            )}
            <div className="space-y-1.5">
              <Label htmlFor="marketplace-reason-textarea">
                {t('marketplaceIssues.reasonDialog.reasonLabel', { defaultValue: 'Reason (required)' })}
              </Label>
              <TextArea
                id="marketplace-reason-textarea"
                value={reasonText}
                onChange={(e) => setReasonText(e.target.value)}
                rows={4}
                placeholder={
                  reasonDialog?.mode === 'acknowledge'
                    ? t('marketplaceIssues.reasonDialog.acknowledgePlaceholder', {
                      defaultValue: 'Explain why this exception is acknowledged and what follow-up is pending...',
                    })
                    : t('marketplaceIssues.reasonDialog.resolvePlaceholder', {
                      defaultValue: 'Explain how this exception was resolved...',
                    })
                }
                required
              />
            </div>
          </form>
        </DialogContent>
      </Dialog>

      {/* Map Unmapped / Ambiguous Subject Dialog (sticky footer pattern) */}
      <Dialog
        isOpen={Boolean(mapDialog)}
        onClose={() => setMapDialog(null)}
        title={
          mapDialog?.review
            ? t('marketplaceIssues.mapDialog.subjectTitle', {
              defaultValue: 'Map subject — {{name}}',
              name: mapDialog.review.subjectDisplayName,
            })
            : mapDialog?.issue
              ? mapDialog.issue.supplierOfferId
                ? t('marketplaceIssues.mapDialog.offerTitle', {
                  defaultValue: 'Map offer — {{name}}',
                  name: mapDialog.issue.offerDisplayName || mapDialog.issue.serviceName,
                })
                : t('marketplaceIssues.mapDialog.subjectTitle', {
                  defaultValue: 'Map subject — {{name}}',
                  name: mapDialog.issue.subjectDisplayName || mapDialog.issue.serviceName,
                })
              : t('marketplaceIssues.mapDialog.title', { defaultValue: 'Map subject' })
        }
        className="max-w-lg"
        footer={
          <div className="flex justify-end gap-2">
            <Button
              id="marketplace-map-cancel-button"
              type="button"
              variant="ghost"
              onClick={() => setMapDialog(null)}
            >
              {t('common:actions.cancel', { defaultValue: 'Cancel' })}
            </Button>
            <Button
              id="marketplace-map-submit-button"
              type="button"
              disabled={submittingMap || (mapTargetKind !== 'shared_pool' && !mapTargetId)}
              onClick={() =>
                (
                  document.getElementById('marketplace-map-form') as HTMLFormElement | null
                )?.requestSubmit()
              }
            >
              {submittingMap
                ? t('marketplaceIssues.mapDialog.applying', { defaultValue: 'Applying...' })
                : t('marketplaceIssues.mapDialog.submit', {
                  defaultValue: 'Save mapping & re-evaluate',
                })}
            </Button>
          </div>
        }
      >
        <DialogContent>
          <form id="marketplace-map-form" onSubmit={handleSubmitMap} className="mt-2 space-y-4">
            {(mapDialog?.review ||
              (!mapDialog?.issue?.supplierOfferId &&
                mapDialog?.issue?.subjectFamily === 'subscription_term')) && (
              <div className="space-y-1.5">
                <Label htmlFor="marketplace-map-target-kind">
                  {t('marketplaceIssues.mapDialog.targetTypeLabel', {
                    defaultValue: 'Mapping target type',
                  })}
                </Label>
                <select
                  id="marketplace-map-target-kind"
                  value={mapTargetKind}
                  onChange={(e) => {
                    const next = e.target.value as MarketplaceResolvedTargetKind;
                    setMapTargetKind(next);
                    if (next === 'shared_pool') {
                      setMapTargetId('');
                    } else if (next === 'client') {
                      setMapTargetId(queue?.lookupOptions.clients[0]?.clientId ?? '');
                    } else if (next === 'supplier_offer') {
                      setMapTargetId(queue?.lookupOptions.supplierOffers[0]?.supplierOfferId ?? '');
                    } else {
                      setMapTargetId(queue?.lookupOptions.products[0]?.serviceId ?? '');
                    }
                  }}
                  className="w-full rounded-md border border-[rgb(var(--color-border-200))] bg-[rgb(var(--color-card))] px-3 h-control text-sm"
                >
                  {mapDialog?.review?.subjectKind === 'account' ? (
                    <>
                      <option value="client">{t('marketplaceIssues.mapDialog.client', {
                        defaultValue: 'Client',
                      })}</option>
                      <option value="shared_pool">{t('marketplaceIssues.mapDialog.sharedPool', {
                        defaultValue: 'Shared licence pool',
                      })}</option>
                    </>
                  ) : mapDialog?.review?.subjectKind === 'subscription_term' ||
                    mapDialog?.issue?.subjectFamily === 'subscription_term' ? (
                    <>
                      <option value="product">{t('marketplaceIssues.mapDialog.product', {
                        defaultValue: 'Product',
                      })}</option>
                      <option value="supplier_offer">{t('marketplaceIssues.mapDialog.supplierOffer', {
                        defaultValue: 'Supplier offer',
                      })}</option>
                    </>
                  ) : (
                    <option value="product">{t('marketplaceIssues.mapDialog.product', {
                      defaultValue: 'Product',
                    })}</option>
                  )}
                </select>
              </div>
            )}

            {mapTargetKind !== 'shared_pool' && (
              <div className="space-y-1.5">
                <Label htmlFor="marketplace-map-target-select">
                  {mapTargetKind === 'client'
                    ? t('marketplaceIssues.mapDialog.targetClient', { defaultValue: 'Target client' })
                    : mapTargetKind === 'supplier_offer'
                      ? t('marketplaceIssues.mapDialog.targetSupplierOffer', {
                        defaultValue: 'Target supplier offer',
                      })
                      : t('marketplaceIssues.mapDialog.targetProduct', {
                        defaultValue: 'Target product',
                      })}
                </Label>
                <select
                  id="marketplace-map-target-select"
                  value={mapTargetId}
                  onChange={(e) => setMapTargetId(e.target.value)}
                  className="w-full rounded-md border border-[rgb(var(--color-border-200))] bg-[rgb(var(--color-card))] px-3 h-control text-sm"
                  required
                >
                  <option value="">
                    {t('marketplaceIssues.mapDialog.selectTarget', { defaultValue: 'Select target...' })}
                  </option>
                  {mapTargetKind === 'client'
                    ? (queue?.lookupOptions.clients ?? []).map((c) => (
                        <option key={c.clientId} value={c.clientId}>
                          {c.name}
                        </option>
                      ))
                    : mapTargetKind === 'supplier_offer'
                      ? (queue?.lookupOptions.supplierOffers ?? []).map((o) => (
                          <option key={o.supplierOfferId} value={o.supplierOfferId}>
                            {o.name}
                            {o.billingTerm ? ` (${o.billingTerm})` : ''}
                          </option>
                        ))
                      : (queue?.lookupOptions.products ?? []).map((p) => (
                          <option key={p.serviceId} value={p.serviceId}>
                            {p.name}
                            {p.sku ? ` (${p.sku})` : ''}
                          </option>
                        ))}
                </select>
              </div>
            )}

            <div className="space-y-1.5">
              <Label htmlFor="marketplace-map-note-textarea">
                {t('marketplaceIssues.mapDialog.noteLabel', {
                  defaultValue: 'Resolution note (optional)',
                })}
              </Label>
              <TextArea
                id="marketplace-map-note-textarea"
                value={mapNote}
                onChange={(e) => setMapNote(e.target.value)}
                rows={3}
                placeholder={t('marketplaceIssues.mapDialog.notePlaceholder', {
                  defaultValue: 'Note why this mapping was selected...',
                })}
              />
            </div>

            <p className="text-xs text-muted-foreground">
              {t('marketplaceIssues.mapDialog.help', {
                defaultValue: 'Saving repairs this mapping, replays retained observations, and re-evaluates only the affected bindings and drafts.',
              })}
            </p>
          </form>
        </DialogContent>
      </Dialog>
    </div>
  );
};

export default MarketplaceBillingIssueQueueTab;
