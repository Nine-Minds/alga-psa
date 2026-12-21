'use client';

import React, { useCallback, useEffect, useMemo, useState } from 'react';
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
import { useI18n, useTranslation } from '@alga-psa/ui/lib/i18n/client';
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

function formatDate(value: string | null | undefined): string {
  if (!value) return '—';
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? value : d.toLocaleDateString();
}

function formatDateTime(value: string | null | undefined): string {
  if (!value) return '—';
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? value : d.toLocaleString();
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

function humanizeCode(code: string): string {
  return code
    .replace(/_/g, ' ')
    .replace(/\b\w/g, (ch) => ch.toUpperCase());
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
  const { locale } = useI18n();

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
      setError(err instanceof Error ? err.message : 'Failed to load billing issue queue.');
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
        setError(payload?.error || 'Failed to load issue history.');
        setIssueDetail(null);
        return;
      }
      setIssueDetail(payload.data);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load issue history.');
    } finally {
      setDetailLoading(false);
    }
  }, []);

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
        setError(payload?.error || `Failed to ${reasonDialog.mode} issue.`);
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
        setError(payload?.error || 'Failed to retry reconciliation.');
        return;
      }

      const resolvedCount = payload.data?.reconciliationSync?.resolvedIssues?.length ?? 0;
      setActionNotice(
        resolvedCount > 0
          ? t('marketplaceIssues.notices.retryCleared', {
              defaultValue: 'Retry complete: {{count}} issue(s) cleared after re-evaluation.',
              count: resolvedCount,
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
        setError('Unable to determine mapping target for this issue.');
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
        setError(payload?.error || 'Failed to apply mapping repair.');
        return;
      }

      const evaluated = payload.data?.reEvaluation?.evaluatedBindingIds?.length ?? 0;
      const resolved = payload.data?.reEvaluation?.resolvedIssues?.length ?? 0;
      setActionNotice(
        t('marketplaceIssues.notices.mapped', {
          defaultValue:
            'Mapping updated. Re-evaluated {{evaluated}} affected binding(s) and cleared {{resolved}} issue(s); unrelated clients and drafts were not modified.',
          evaluated,
          resolved,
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

  return (
    <div className="space-y-6" id="marketplace-billing-issue-queue">
      {/* Header & Summary */}
      <Card>
        <CardHeader className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
          <div>
            <CardTitle className="flex items-center gap-2">
              <ShieldAlert className="h-5 w-5 text-primary" />
              {t('marketplaceIssues.title', {
                defaultValue: 'Marketplace Billing Issue Queue',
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
                <p className="text-xs text-muted-foreground">Open Exceptions</p>
                <p className="mt-1 text-xl font-semibold">{summary.openIssuesCount}</p>
              </div>
              <div className="rounded-lg border border-[rgb(var(--color-border-200))] bg-[rgb(var(--color-card))] p-3">
                <p className="text-xs text-muted-foreground">Blocking Billing Holds</p>
                <p className="mt-1 text-xl font-semibold">{summary.blockingHoldsCount}</p>
              </div>
              <div className="rounded-lg border border-[rgb(var(--color-border-200))] bg-[rgb(var(--color-card))] p-3">
                <p className="text-xs text-muted-foreground">Acknowledged (Held)</p>
                <p className="mt-1 text-xl font-semibold">{summary.acknowledgedIssuesCount}</p>
              </div>
              <div className="rounded-lg border border-[rgb(var(--color-border-200))] bg-[rgb(var(--color-card))] p-3">
                <p className="text-xs text-muted-foreground">Unmapped / Ambiguous Subjects</p>
                <p className="mt-1 text-xl font-semibold">{summary.openMappingReviewsCount}</p>
              </div>
              <div className="rounded-lg border border-[rgb(var(--color-border-200))] bg-[rgb(var(--color-card))] p-3">
                <p className="text-xs text-muted-foreground">Expected Unused Capacity</p>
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
                placeholder="Search by client, contract, product, or subject..."
              />
            </div>
            <select
              id="marketplace-issues-status-filter"
              aria-label="Issue status filter"
              value={statusFilter}
              onChange={(e) =>
                setStatusFilter(
                  e.target.value as 'active' | 'open' | 'acknowledged' | 'resolved' | 'all'
                )
              }
              className="rounded-md border border-[rgb(var(--color-border-200))] bg-[rgb(var(--color-card))] px-3 py-2 text-sm"
            >
              <option value="active">Open &amp; Acknowledged</option>
              <option value="open">Open only</option>
              <option value="acknowledged">Acknowledged only</option>
              <option value="resolved">Resolved only</option>
              <option value="all">All statuses</option>
            </select>
            <select
              id="marketplace-issues-severity-filter"
              aria-label="Issue severity filter"
              value={severityFilter}
              onChange={(e) =>
                setSeverityFilter(e.target.value as 'all' | 'blocking' | 'warning')
              }
              className="rounded-md border border-[rgb(var(--color-border-200))] bg-[rgb(var(--color-card))] px-3 py-2 text-sm"
            >
              <option value="all">All severities</option>
              <option value="blocking">Blocking holds</option>
              <option value="warning">Warnings</option>
            </select>
          </div>
        </CardContent>
      </Card>

      {/* Section 1: Actionable Reconciliation Exceptions */}
      <Card id="marketplace-actionable-issues-section">
        <CardHeader>
          <CardTitle className="flex items-center gap-2 text-lg">
            <AlertTriangle className="h-4 w-4 text-amber-600 dark:text-amber-400" />
            {t('marketplaceIssues.sections.actionable', {
              defaultValue: 'Actionable Billing Exceptions',
            })}
          </CardTitle>
          <CardDescription>
            Exceptions that block derived charges, require missing/stale evidence recovery, or indicate quantity/pricing discrepancies.
          </CardDescription>
        </CardHeader>
        <CardContent>
          {filteredIssues.length === 0 ? (
            <p className="py-6 text-center text-sm text-muted-foreground" id="marketplace-no-issues">
              No actionable billing exceptions match the current filters.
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
                          {issue.status}
                        </Badge>
                        <Badge
                          variant={issue.severity === 'blocking' ? 'error' : 'warning'}
                          size="sm"
                        >
                          {issue.blocksBilling ? 'Billing Hold' : issue.severity}
                        </Badge>
                        <Badge variant="outline" size="sm">
                          {humanizeCode(issue.issueCode)}
                        </Badge>
                        {issue.affectsDerivedCharge && issue.blocksBilling && (
                          <Badge variant="error" size="sm">
                            Held Derived Charge
                          </Badge>
                        )}
                        {issue.reopenCount > 0 && (
                          <Badge variant="warning" size="sm">
                            Reopened {issue.reopenCount}×
                          </Badge>
                        )}
                      </div>
                    </div>

                    <div className="text-xs text-muted-foreground sm:text-right">
                      <div>
                        Period: {formatDate(issue.periodStart)} – {formatDate(issue.periodEnd)}
                      </div>
                      <div>
                        First occurred: {formatDateTime(issue.firstOccurredAt)} ({issue.occurrenceCount}{' '}
                        occurrence{issue.occurrenceCount === 1 ? '' : 's'})
                      </div>
                    </div>
                  </div>

                  <p className="text-sm">{issue.summary}</p>

                  {/* Quantity & Pricing Comparison Strip */}
                  <div className="grid grid-cols-2 gap-2 rounded-md bg-muted/40 p-3 text-xs sm:grid-cols-5">
                    <div>
                      <span className="text-muted-foreground">Procured</span>
                      <div className="font-medium">
                        {issue.quantities.procured !== null
                          ? `${issue.quantities.procured} ${issue.quantities.unitOfMeasure}`
                          : '—'}
                      </div>
                    </div>
                    <div>
                      <span className="text-muted-foreground">Assigned / Usage</span>
                      <div className="font-medium">
                        {issue.quantities.assigned !== null
                          ? `${issue.quantities.assigned} ${issue.quantities.unitOfMeasure}`
                          : '—'}
                      </div>
                    </div>
                    <div>
                      <span className="text-muted-foreground">Contracted</span>
                      <div className="font-medium">
                        {issue.quantities.contracted !== null
                          ? `${issue.quantities.contracted} ${issue.quantities.unitOfMeasure}`
                          : '—'}
                      </div>
                    </div>
                    <div>
                      <span className="text-muted-foreground">Billed</span>
                      <div className="font-medium">
                        {issue.quantities.billed !== null
                          ? `${issue.quantities.billed} ${issue.quantities.unitOfMeasure}`
                          : '—'}
                      </div>
                    </div>
                    <div>
                      <span className="text-muted-foreground">Derived Rate</span>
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
                    <div className="rounded-md border border-amber-300 bg-amber-50/70 px-3 py-2 text-xs text-amber-900 dark:border-amber-500/40 dark:bg-amber-500/10 dark:text-amber-200">
                      <strong>Acknowledged</strong> by {issue.acknowledgedBy || 'operator'} on{' '}
                      {formatDateTime(issue.acknowledgedAt)}: &ldquo;{issue.acknowledgedReason}&rdquo;
                      {issue.blocksBilling
                        ? ' — Billing hold remains active; acknowledgement does not supply cost or authorize a held charge.'
                        : ''}
                    </div>
                  )}

                  {issue.status === 'resolved' && issue.resolutionReason && (
                    <div className="rounded-md border border-emerald-300 bg-emerald-50/70 px-3 py-2 text-xs text-emerald-900 dark:border-emerald-500/40 dark:bg-emerald-500/10 dark:text-emerald-200">
                      <strong>Resolved</strong> ({issue.resolutionKind || 'resolved'}) by{' '}
                      {issue.resolvedBy || 'system'} on {formatDateTime(issue.resolvedAt)}: &ldquo;
                      {issue.resolutionReason}&rdquo;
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
                      Contract: {issue.contractName}
                    </a>

                    {issue.links.sourceEvidenceHref && (
                      <a
                        id={`marketplace-issue-evidence-link-${issue.issueId}`}
                        href={issue.links.sourceEvidenceHref}
                        className="inline-flex items-center gap-1 text-primary underline"
                      >
                        <Link2 className="h-3.5 w-3.5" />
                        Source Evidence ({issue.connectionDisplayName || issue.providerDisplayName || 'Source'})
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
                        Draft {draft.invoiceNumber} (
                        {formatMoneyMinor(draft.totalAmountMinorUnits, draft.currencyCode, locale)})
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
                      History ({issue.historyCount})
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
                            Map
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
                          Retry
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
                            Acknowledge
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
                          Resolve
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
              defaultValue: 'Unmapped & Ambiguous Subjects',
            })}
          </CardTitle>
          <CardDescription>
            Resolve unmapped or ambiguous offers, accounts, subscriptions, and pools directly from the queue. Only affected bindings and drafts are re-evaluated.
          </CardDescription>
        </CardHeader>
        <CardContent>
          {filteredReviews.length === 0 ? (
            <p className="py-4 text-center text-sm text-muted-foreground" id="marketplace-no-reviews">
              No unmapped or ambiguous subjects require review.
            </p>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-left text-sm">
                <thead className="border-b border-[rgb(var(--color-border-200))] text-xs uppercase text-muted-foreground">
                  <tr>
                    <th className="py-2 pr-4">Subject</th>
                    <th className="py-2 pr-4">Kind / Status</th>
                    <th className="py-2 pr-4">Source &amp; Reason</th>
                    <th className="py-2 pr-4">Affected Contracts &amp; Drafts</th>
                    <th className="py-2 text-right">Action</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[rgb(var(--color-border-200))]">
                  {filteredReviews.map((review) => (
                    <tr key={review.reviewId} id={`marketplace-review-row-${review.reviewId}`}>
                      <td className="py-3 pr-4">
                        <div className="font-medium">{review.subjectDisplayName}</div>
                        {review.externalSku && (
                          <div className="text-xs text-muted-foreground">
                            SKU: {review.externalSku}
                          </div>
                        )}
                      </td>
                      <td className="py-3 pr-4">
                        <div className="flex flex-wrap gap-1.5">
                          <Badge variant="outline" size="sm">
                            {humanizeCode(review.subjectKind)}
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
                            {review.reviewStatus}
                          </Badge>
                        </div>
                      </td>
                      <td className="py-3 pr-4">
                        <div className="text-xs">{review.reasonDetail}</div>
                        <div className="mt-1 flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                          {review.connectionDisplayName && (
                            <span>{review.connectionDisplayName}</span>
                          )}
                          <span>Seen {review.occurrenceCount}×</span>
                          {review.sourceEvidenceHref && (
                            <a
                              id={`marketplace-review-evidence-${review.reviewId}`}
                              href={review.sourceEvidenceHref}
                              className="text-primary underline"
                            >
                              Inspect Source
                            </a>
                          )}
                        </div>
                      </td>
                      <td className="py-3 pr-4 text-xs">
                        {review.affectedContracts.length === 0 &&
                        review.affectedDraftInvoices.length === 0 ? (
                          <span className="text-muted-foreground">None linked yet</span>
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
                                  Draft {d.invoiceNumber}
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
                            Map
                          </Button>
                        ) : review.resolvedTargetDisplayName ? (
                          <span className="text-xs text-muted-foreground">
                            Mapped to {review.resolvedTargetDisplayName}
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
            <Info className="h-4 w-4 text-sky-600 dark:text-sky-400" />
            {t('marketplaceIssues.sections.expectedVariances', {
              defaultValue: 'Expected Variances & Normal Unused Pool Capacity',
            })}
          </CardTitle>
          <CardDescription>
            Informational pool residuals, committed minimums, and cost-only attributions. These are normal operating differences — not actionable billing exceptions or holds.
          </CardDescription>
        </CardHeader>
        <CardContent>
          {expectedVariances.length === 0 ? (
            <p className="py-4 text-center text-sm text-muted-foreground">
              No expected variances or unused pool capacity recorded for active periods.
            </p>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-left text-sm">
                <thead className="border-b border-[rgb(var(--color-border-200))] text-xs uppercase text-muted-foreground">
                  <tr>
                    <th className="py-2 pr-4">Client / Contract / Product</th>
                    <th className="py-2 pr-4">Classification</th>
                    <th className="py-2 pr-4">Procured vs. Assigned / Residual</th>
                    <th className="py-2 pr-4">Period</th>
                    <th className="py-2 text-right">Contract</th>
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
                          {humanizeCode(ev.code)}
                        </Badge>
                        <div className="mt-1 text-xs text-muted-foreground">{ev.message}</div>
                      </td>
                      <td className="py-3 pr-4 text-xs">
                        <div>Procured: {ev.procuredQuantity ?? '—'} {ev.unitOfMeasure}</div>
                        <div>Assigned: {ev.assignedQuantity ?? '—'} {ev.unitOfMeasure}</div>
                        {ev.poolResidualQuantity !== null && (
                          <div className="font-medium">
                            Unused Pool Capacity: {ev.poolResidualQuantity} {ev.unitOfMeasure}
                          </div>
                        )}
                      </td>
                      <td className="py-3 pr-4 text-xs text-muted-foreground">
                        {formatDate(ev.periodStart)} – {formatDate(ev.periodEnd)}
                      </td>
                      <td className="py-3 text-right text-xs">
                        <a
                          id={`marketplace-expected-contract-${ev.bindingId}`}
                          href={ev.contractHref}
                          className="text-primary underline"
                        >
                          Open Contract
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
                  ? `Issue History — ${issueDetail.issue.clientName} · ${issueDetail.issue.serviceName}`
                  : 'Issue History'}
              </CardTitle>
              {issueDetail && (
                <CardDescription>
                  First occurred {formatDateTime(issueDetail.issue.firstOccurredAt)} · Current state:{' '}
                  {issueDetail.issue.status} · Reopened {issueDetail.issue.reopenCount} time(s)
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
              Close
            </Button>
          </CardHeader>
          <CardContent>
            {detailLoading ? (
              <div className="flex items-center gap-2 py-4 text-sm text-muted-foreground">
                <Spinner size="sm" />
                <span>Loading chronological issue history...</span>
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
                          #{entry.sequenceNumber} {entry.eventType}
                        </Badge>
                        <span>
                          {entry.fromStatus ? `${entry.fromStatus} → ${entry.toStatus}` : entry.toStatus}
                        </span>
                        {entry.resolutionKind && (
                          <Badge variant="secondary" size="sm">
                            {entry.resolutionKind}
                          </Badge>
                        )}
                      </div>
                      <span className="text-muted-foreground">
                        {formatDateTime(entry.occurredAt)}
                      </span>
                    </div>
                    <p className="mt-1.5 text-sm">{entry.reason}</p>
                    {entry.actor && (
                      <p className="mt-1 text-muted-foreground">Actor: {entry.actor}</p>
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
            ? 'Acknowledge Billing Issue'
            : 'Resolve Billing Issue'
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
              Cancel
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
                ? 'Saving...'
                : reasonDialog?.mode === 'acknowledge'
                  ? 'Confirm Acknowledgement'
                  : 'Confirm Resolution'}
            </Button>
          </div>
        }
      >
        <DialogContent>
          <form id="marketplace-reason-form" onSubmit={handleSubmitReason} className="mt-2 space-y-4">
            {reasonDialog?.mode === 'acknowledge' && (
              <Alert id="marketplace-acknowledge-hold-warning">
                <AlertDescription>
                  Acknowledging records operator review only. It does <strong>not</strong> clear
                  active billing holds, supply missing cost, or authorize a held derived charge.
                </AlertDescription>
              </Alert>
            )}
            <div className="space-y-1.5">
              <Label htmlFor="marketplace-reason-textarea">
                Reason (required)
              </Label>
              <TextArea
                id="marketplace-reason-textarea"
                value={reasonText}
                onChange={(e) => setReasonText(e.target.value)}
                rows={4}
                placeholder={
                  reasonDialog?.mode === 'acknowledge'
                    ? 'Explain why this exception is acknowledged and what follow-up is pending...'
                    : 'Explain how this exception was resolved...'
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
            ? `Map Subject — ${mapDialog.review.subjectDisplayName}`
            : mapDialog?.issue
              ? mapDialog.issue.supplierOfferId
                ? `Map Offer — ${mapDialog.issue.offerDisplayName || mapDialog.issue.serviceName}`
                : `Map Subject — ${mapDialog.issue.subjectDisplayName || mapDialog.issue.serviceName}`
              : 'Map Subject'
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
              Cancel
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
              {submittingMap ? 'Applying...' : 'Save Mapping & Re-evaluate'}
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
                <Label htmlFor="marketplace-map-target-kind">Mapping Target Type</Label>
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
                  className="w-full rounded-md border border-[rgb(var(--color-border-200))] bg-[rgb(var(--color-card))] px-3 py-2 text-sm"
                >
                  {mapDialog?.review?.subjectKind === 'account' ? (
                    <>
                      <option value="client">Client</option>
                      <option value="shared_pool">Shared Licence Pool</option>
                    </>
                  ) : mapDialog?.review?.subjectKind === 'subscription_term' ||
                    mapDialog?.issue?.subjectFamily === 'subscription_term' ? (
                    <>
                      <option value="product">Product</option>
                      <option value="supplier_offer">Supplier Offer</option>
                    </>
                  ) : (
                    <option value="product">Product</option>
                  )}
                </select>
              </div>
            )}

            {mapTargetKind !== 'shared_pool' && (
              <div className="space-y-1.5">
                <Label htmlFor="marketplace-map-target-select">
                  {mapTargetKind === 'client'
                    ? 'Target Client'
                    : mapTargetKind === 'supplier_offer'
                      ? 'Target Supplier Offer'
                      : 'Target Product'}
                </Label>
                <select
                  id="marketplace-map-target-select"
                  value={mapTargetId}
                  onChange={(e) => setMapTargetId(e.target.value)}
                  className="w-full rounded-md border border-[rgb(var(--color-border-200))] bg-[rgb(var(--color-card))] px-3 py-2 text-sm"
                  required
                >
                  <option value="">Select target...</option>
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
              <Label htmlFor="marketplace-map-note-textarea">Resolution Note (optional)</Label>
              <TextArea
                id="marketplace-map-note-textarea"
                value={mapNote}
                onChange={(e) => setMapNote(e.target.value)}
                rows={3}
                placeholder="Note why this mapping was selected..."
              />
            </div>

            <p className="text-xs text-muted-foreground">
              Saving repairs this mapping, replays retained observations, and re-evaluates only the
              affected bindings and drafts.
            </p>
          </form>
        </DialogContent>
      </Dialog>
    </div>
  );
};

export default MarketplaceBillingIssueQueueTab;
