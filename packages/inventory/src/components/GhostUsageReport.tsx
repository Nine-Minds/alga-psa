'use client';

import Link from 'next/link';

import { buildGhostUsageCsv, ghostVerdictLabel } from '../lib/GhostUsageReportCsv';
export { buildGhostUsageCsv } from '../lib/GhostUsageReportCsv';

import React, { useEffect, useMemo, useState } from 'react';
import { DataTable } from '@alga-psa/ui/components/DataTable';
import { Button } from '@alga-psa/ui/components/Button';
import { DatePicker } from '@alga-psa/ui/components/DatePicker';
import { Label } from '@alga-psa/ui/components/Label';
import { Badge } from '@alga-psa/ui/components/Badge';
import { Switch } from '@alga-psa/ui/components/Switch';
import { PrintButton } from '@alga-psa/ui/components/PrintButton';
import { PrintableDetailHeader } from '@alga-psa/ui/components/PrintableDetailHeader';
import { PrintableSummary } from '@alga-psa/ui/components/PrintableSummary';
import { PrintableTable, type PrintableTableColumn } from '@alga-psa/ui/components/PrintableTable';
import CustomSelect from '@alga-psa/ui/components/CustomSelect';
import {
  ListCard,
  ListPage,
  ListPageHeading,
  ListToolbarRow,
  ListToolbarSurface,
} from '@alga-psa/ui/components/ListToolbar';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { toast } from 'react-hot-toast';
import type { ColumnDefinition } from '@alga-psa/types';
import {
  getErrorMessage,
  isActionMessageError,
  isActionPermissionError,
  type ActionMessageError,
  type ActionPermissionError,
} from '@alga-psa/ui/lib/errorHandling';
import {
  getGhostUsageReport,
  setGhostUsageDisposition,
  type GhostUsageFilters,
  type GhostUsageReportResult,
  type GhostUsageCandidateRow,
  type GhostUsageAiStatus,
  type GhostRunResult,
  type GhostDisposition,
} from '../actions';
import { isReportAccessRefusal } from '@alga-psa/reporting/catalog/reportRefusal';
import InventoryReportNoAccess from './InventoryReportNoAccess';
import { dateFromString, dateToString } from '@alga-psa/ui/lib/dateInput';
import { useRegisterReportCsv } from '@alga-psa/ui/lib/reportCsv';
import type { HostedReportProps } from '@alga-psa/ui/lib/reportHost';

/**
 * Ghost-usage report (PRD §16/§17): the tickets a hardware shop closed with no part
 * recorded — the cost it may have eaten silently. A deterministic CE funnel (closed →
 * in scope → has materials → ghost candidates) plus an opt-in EE/AI triage lane whose
 * server actions arrive as props (D12) so this package never imports @ee. The AI lane
 * is strictly additive: if its status fetch fails or the gates are off, the CE report
 * stands on its own.
 */

const DEFAULT_WINDOW_DAYS = 90;
const CLASSIFY_BATCH = 25;
type GhostUsageActionError = ActionMessageError | ActionPermissionError;

const isGhostUsageActionError = (value: unknown): value is GhostUsageActionError =>
  isActionMessageError(value) || isActionPermissionError(value);

const isoDaysAgo = (days: number): string => {
  const d = new Date();
  d.setDate(d.getDate() - days);
  return d.toISOString().slice(0, 10);
};

// available/enabled all false: what we assume when the AI status probe fails, so a
// flaky EE endpoint hides the AI lane rather than breaking the whole page (§17.1).
const AI_UNAVAILABLE: GhostUsageAiStatus = {
  edition_ok: false,
  addon_ok: false,
  enabled: false,
  available: false,
  can_run: false,
};


export function GhostUsageReport({
  getAiStatus,
  setAiEnabled,
  runAiClassification,
  hostedRange,
  initialFilters,
  initialClosedFrom,
  onFiltersChange,
}: {
  initialClosedFrom?: string;
  initialFilters?: Pick<GhostUsageFilters, 'boardIds' | 'categoryIds'>;
  onFiltersChange?: (filters: { boardIds: string[]; categoryIds: string[] }) => void;
  /**
   * The EE/AI triage lane's server actions, which live in server/src because they read edition,
   * add-on and tenant opt-in. Optional: the reports hub is a package and cannot reach them, so there
   * the AI lane is simply absent and the CE funnel — the report itself — stands on its own, exactly as
   * it does when the status probe fails. "Open on its own screen" leads to the lane.
   */
  getAiStatus?: () => Promise<GhostUsageAiStatus | GhostUsageActionError>;
  setAiEnabled?: (enabled: boolean) => Promise<GhostUsageAiStatus | GhostUsageActionError>;
  runAiClassification?: (filters?: GhostUsageFilters, opts?: { limit?: number }) => Promise<GhostRunResult | GhostUsageActionError>;
} & HostedReportProps) {
  const { t } = useTranslation('features/inventory');
  const shortDate = (iso: string | null): string =>
    iso ? new Date(iso).toLocaleDateString(undefined, { dateStyle: 'medium' }) : t('common.emptyValue', '—');
  const [report, setReport] = useState<GhostUsageReportResult | null>(null);
  const [loading, setLoading] = useState(true);
  const [noAccess, setNoAccess] = useState<string | null>(null);
  const [aiStatus, setAiStatus] = useState<GhostUsageAiStatus | null>(null);
  const [aiBusy, setAiBusy] = useState(false);
  const [boardId, setBoardId] = useState((initialFilters?.boardIds ?? []).join(','));
  const [categoryId, setCategoryId] = useState((initialFilters?.categoryIds ?? []).join(','));
  const [ownFrom, setOwnFrom] = useState<string>(() => initialClosedFrom ?? isoDaysAgo(DEFAULT_WINDOW_DAYS));
  const [ownTo, setOwnTo] = useState('');
  // Hosted in the reports hub: the hub owns the window, the heading and the export buttons; the board
  // and category filters stay, because they are this report's own filters and not a window.
  const hosted = hostedRange !== undefined;
  const from = hostedRange ? hostedRange.from : ownFrom;
  const to = hostedRange ? hostedRange.to : ownTo;
  const [busyRows, setBusyRows] = useState<Set<string>>(() => new Set());

  const currentFilters = (): GhostUsageFilters => ({
    boardIds: boardId ? boardId.split(',') : [],
    categoryIds: categoryId ? categoryId.split(',') : [],
    closedFrom: from || null,
    timeZone: hostedRange?.timeZone,
    closedTo: to || null,
  });

  useEffect(() => {
    onFiltersChange?.({ boardIds: boardId ? boardId.split(',') : [], categoryIds: categoryId ? categoryId.split(',') : [] });
    // Notify only when the selected filters change.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [boardId, categoryId]);

  const runReport = async (filters: GhostUsageFilters) => {
    setLoading(true);
    try {
      const result = await getGhostUsageReport(filters);
      // A refusal from the report catalog stands in place of the report, with its own sentence, rather
      // than as a red toast over an empty screen. An ordinary failure stays a toast, over the filters
      // that are still on screen to change.
      if (isReportAccessRefusal(result)) {
        setReport(null);
        setNoAccess(getErrorMessage(result));
        return;
      }
      if (isGhostUsageActionError(result)) {
        toast.error(getErrorMessage(result));
        return;
      }
      setNoAccess(null);
      setReport(result);
    } catch (e: any) {
      toast.error(e?.message || t('ghostUsage.runFailed', "Couldn't run the ghost-usage report."));
    } finally {
      setLoading(false);
    }
  };

  const loadAiStatus = async () => {
    if (!getAiStatus) {
      setAiStatus(AI_UNAVAILABLE);
      return;
    }
    try {
      const status = await getAiStatus();
      setAiStatus(isGhostUsageActionError(status) ? AI_UNAVAILABLE : status);
    } catch {
      setAiStatus(AI_UNAVAILABLE); // AI probe failing must never break the CE report
    }
  };

  useEffect(() => {
    void runReport(currentFilters());
    void loadAiStatus();
    // The hub changing the window re-runs the report; standalone the deps never change and this is the
    // same mount-once effect it always was.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [hostedRange?.from, hostedRange?.to, hostedRange?.timeZone]);

  useRegisterReportCsv(
    useMemo(
      () => (report ? () => buildGhostUsageCsv(report, { from, to }, t, shortDate) : null),
      // eslint-disable-next-line react-hooks/exhaustive-deps
      [report, from, to, t],
    ),
  );

  const run = () => void runReport(currentFilters());
  const refresh = () => {
    void runReport(currentFilters());
    void loadAiStatus();
  };

  const handleToggle = async (next: boolean) => {
    if (!setAiEnabled) return;
    setAiBusy(true);
    try {
      const status = await setAiEnabled(next);
      if (isGhostUsageActionError(status)) {
        toast.error(getErrorMessage(status));
        return;
      }
      setAiStatus(status);
      toast.success(status.enabled ? t('ghostUsage.ai.toggledOn', 'AI triage on.') : t('ghostUsage.ai.toggledOff', 'AI triage off.'));
    } catch (e: any) {
      toast.error(e?.message || t('ghostUsage.ai.toggleFailed', "Couldn't change the AI triage setting."));
    } finally {
      setAiBusy(false);
    }
  };

  const runClassification = async () => {
    if (!runAiClassification) return;
    setAiBusy(true);
    try {
      const r = await runAiClassification(currentFilters(), { limit: CLASSIFY_BATCH });
      if (isGhostUsageActionError(r)) {
        toast.error(getErrorMessage(r));
        return;
      }
      if (!r.attempted) {
        const reason = r.reason ? ` (${r.reason})` : '';
        toast.error(t('ghostUsage.ai.didNotRun', "AI triage didn't run{{reason}}.", { reason }));
      } else {
        toast.success(
          t('ghostUsage.ai.classifiedSummary', 'Classified {{classified}} (unclear {{unclear}}, failed {{failed}}, remaining {{remaining}})', {
            classified: r.classified,
            unclear: r.unclear,
            failed: r.failed,
            remaining: r.remaining_unclassified,
          }),
        );
        await runReport(currentFilters());
      }
    } catch (e: any) {
      toast.error(e?.message || t('ghostUsage.ai.runFailed', 'AI triage failed.'));
    } finally {
      setAiBusy(false);
    }
  };

  const disposition = async (reviewId: string, next: GhostDisposition) => {
    setBusyRows((prev) => new Set(prev).add(reviewId));
    try {
      const result = await setGhostUsageDisposition({ review_id: reviewId, disposition: next });
      if (isGhostUsageActionError(result)) {
        toast.error(getErrorMessage(result));
        return;
      }
      toast.success(
        next === 'confirmed'
          ? t('ghostUsage.disposition.confirmed', 'Confirmed — moved to the worklist.')
          : next === 'dismissed'
            ? t('ghostUsage.disposition.dismissed', 'Dismissed.')
            : t('ghostUsage.disposition.reopened', 'Reopened.'),
      );
      await runReport(currentFilters());
    } catch (e: any) {
      toast.error(e?.message || t('ghostUsage.updateFailed', "Couldn't update this ticket."));
    } finally {
      setBusyRows((prev) => {
        const nextSet = new Set(prev);
        nextSet.delete(reviewId);
        return nextSet;
      });
    }
  };

  const boardOptions = [
    { value: '', label: t('ghostUsage.filters.allBoards', 'All boards') },
    ...(report?.boards ?? []).map((b) => ({ value: b.board_id, label: b.board_name })),
  ];
  const categoryOptions = [
    { value: '', label: t('ghostUsage.filters.allCategories', 'All categories') },
    ...(report?.categories ?? []).map((c) => ({
      value: c.category_id,
      label: `${c.parent_category ? '— ' : ''}${c.category_name}`,
    })),
  ];
  // Schedules can select several boards/categories. Preserve that selection in
  // the existing single picker until the reader chooses a replacement.
  for (const [selected, options] of [[boardId, boardOptions], [categoryId, categoryOptions]] as const) {
    if (selected.includes(',')) options.push({
      value: selected,
      label: selected.split(',').map((id) => options.find((option) => option.value === id)?.label ?? id).join(', '),
    });
  }

  const verdictCell = (rec: GhostUsageCandidateRow) => {
    if (!rec.ai_classification) return <span className="text-gray-400">{t('common.emptyValue', '—')}</span>;
    const pct = rec.ai_confidence != null ? ` ${Math.round(rec.ai_confidence * 100)}%` : '';
    const badge =
      rec.ai_classification === 'hardware_missing' ? (
        <Badge variant="warning" size="sm">{t('ghostUsage.verdict.hardwareMissing', 'Hardware missing')}{pct}</Badge>
      ) : rec.ai_classification === 'no_hardware' ? (
        <Badge variant="secondary" size="sm">{t('ghostUsage.verdict.noHardware', 'No hardware')}{pct}</Badge>
      ) : (
        <Badge variant="secondary" size="sm">{t('ghostUsage.verdict.unclear', 'Unclear')}{pct}</Badge>
      );
    return (
      <div className="space-y-title">
        {badge}
        {rec.ai_reason && (
          <div className="text-xs text-gray-500 truncate" title={rec.ai_reason}>
            {rec.ai_reason}
          </div>
        )}
      </div>
    );
  };

  const candidateActions = (rec: GhostUsageCandidateRow) => {
    const rid = rec.review_id;
    if (rid && rec.disposition === 'pending') {
      const busy = busyRows.has(rid);
      return (
        <div className="flex gap-toolbar">
          <Button
            id={`ghost-usage-confirm-${rid}`}
            variant="default"
            size="sm"
            disabled={busy}
            onClick={() => disposition(rid, 'confirmed')}
          >
            {t('common.confirm', 'Confirm')}
          </Button>
          <Button
            id={`ghost-usage-dismiss-${rid}`}
            variant="ghost"
            size="sm"
            disabled={busy}
            onClick={() => disposition(rid, 'dismissed')}
          >
            {t('ghostUsage.actions.dismiss', 'Dismiss')}
          </Button>
        </div>
      );
    }
    return (
      <a
        id={`ghost-usage-open-${rec.ticket_id}`}
        href={`/msp/tickets/${rec.ticket_id}`}
        target="_blank"
        rel="noreferrer"
        className="text-sm text-primary-600 underline"
      >
        {t('ghostUsage.actions.openTicket', 'Open ticket')}
      </a>
    );
  };

  const worklistActions = (rec: GhostUsageCandidateRow) => {
    const rid = rec.review_id;
    const busy = rid ? busyRows.has(rid) : false;
    return (
      <div className="flex items-center gap-toolbar">
        <a
          id={`ghost-usage-worklist-open-${rec.ticket_id}`}
          href={`/msp/tickets/${rec.ticket_id}`}
          target="_blank"
          rel="noreferrer"
          className="text-sm text-primary-600 underline"
        >
          {t('ghostUsage.actions.openTicketAddMaterial', 'Open ticket · add material')}
        </a>
        {rid && (
          <Button
            id={`ghost-usage-reopen-${rid}`}
            variant="ghost"
            size="sm"
            disabled={busy}
            onClick={() => disposition(rid, 'pending')}
          >
            {t('ghostUsage.actions.reopen', 'Reopen')}
          </Button>
        )}
      </div>
    );
  };

  const baseColumns: ColumnDefinition<GhostUsageCandidateRow>[] = [
    {
      title: t('ghostUsage.columns.ticketNumber', 'Ticket #'),
      dataIndex: 'ticket_number',
      kind: 'identifier',
      render: (_v: any, rec) => (
        <a
          id={`ghost-usage-ticket-${rec.ticket_id}`}
          href={`/msp/tickets/${rec.ticket_id}`}
          target="_blank"
          rel="noreferrer"
          className="text-primary-600 underline tabular-nums"
        >
          {rec.ticket_number}
        </a>
      ),
    },
    {
      title: t('ghostUsage.columns.title', 'Title'),
      dataIndex: 'title',
      kind: 'name',
      keep: 1,
      render: (v: any) => (
        <span className="block truncate" title={v || ''}>
          {v || t('common.emptyValue', '—')}
        </span>
      ),
    },
    { title: t('ghostUsage.columns.board', 'Board'), dataIndex: 'board_name', kind: 'text', keep: 7, render: (v: any) => v || t('common.emptyValue', '—') },
    { title: t('ghostUsage.columns.category', 'Category'), dataIndex: 'category_name', kind: 'text', keep: 8, render: (v: any) => v || t('common.emptyValue', '—') },
    { title: t('ghostUsage.columns.client', 'Client'), dataIndex: 'client_name', kind: 'text', keep: 2, render: (v: any) => v || t('common.emptyValue', '—') },
    { title: t('ghostUsage.columns.closed', 'Closed'), dataIndex: 'closed_at', kind: 'date', keep: 4, render: (v: any) => shortDate(v) },
    { title: t('ghostUsage.columns.closedBy', 'Closed by'), dataIndex: 'closed_by_name', kind: 'person', keep: 5, render: (v: any) => v || t('common.emptyValue', '—') },
    { title: t('ghostUsage.columns.assignedTo', 'Assigned to'), dataIndex: 'assigned_to_name', kind: 'person', keep: 6, render: (v: any) => v || t('common.emptyValue', '—') },
  ];

  const candidateColumns: ColumnDefinition<GhostUsageCandidateRow>[] = [
    ...baseColumns,
    { title: t('ghostUsage.columns.aiVerdict', 'AI verdict'), dataIndex: 'ai_classification', kind: 'status', keep: 3, render: (_v: any, rec) => verdictCell(rec) },
    // Row buttons cannot end in "…": wide enough for them in every language.
    { title: t('common.actions', 'Actions'), dataIndex: 'review_id', kind: 'actions', keep: 'always', minWidth: '250px', render: (_v: any, rec) => candidateActions(rec) },
  ];

  const worklistColumns: ColumnDefinition<GhostUsageCandidateRow>[] = [
    ...baseColumns,
    // Row buttons cannot end in "…": wide enough for them in every language.
    { title: t('common.actions', 'Actions'), dataIndex: 'ticket_id', kind: 'actions', keep: 'always', minWidth: '470px', render: (_v: any, rec) => worklistActions(rec) },
  ];

  // Print drops the links/badges/action buttons and keeps the evidence columns.
  const printBaseColumns: PrintableTableColumn<GhostUsageCandidateRow>[] = [
    { key: 'ticketNumber', header: t('ghostUsage.columns.ticketNumber', 'Ticket #'), render: (row) => row.ticket_number },
    { key: 'title', header: t('ghostUsage.columns.title', 'Title'), render: (row) => row.title || t('common.emptyValue', '—') },
    { key: 'board', header: t('ghostUsage.columns.board', 'Board'), render: (row) => row.board_name || t('common.emptyValue', '—') },
    { key: 'category', header: t('ghostUsage.columns.category', 'Category'), render: (row) => row.category_name || t('common.emptyValue', '—') },
    { key: 'client', header: t('ghostUsage.columns.client', 'Client'), render: (row) => row.client_name || t('common.emptyValue', '—') },
    { key: 'closed', header: t('ghostUsage.columns.closed', 'Closed'), render: (row) => shortDate(row.closed_at) },
    { key: 'closedBy', header: t('ghostUsage.columns.closedBy', 'Closed by'), render: (row) => row.closed_by_name || t('common.emptyValue', '—') },
    { key: 'assignedTo', header: t('ghostUsage.columns.assignedTo', 'Assigned to'), render: (row) => row.assigned_to_name || t('common.emptyValue', '—') },
  ];

  const printCandidateColumns: PrintableTableColumn<GhostUsageCandidateRow>[] = [
    ...printBaseColumns,
    { key: 'aiVerdict', header: t('ghostUsage.columns.aiVerdict', 'AI verdict'), render: (row) => ghostVerdictLabel(row, t) },
  ];

  const funnel = report?.funnel;
  const funnelDenom = Math.max(funnel?.closed_in_scope ?? 0, 1);
  const funnelStages = funnel
    ? [
        { label: t('ghostUsage.funnel.closedInWindow', 'Closed in window'), value: funnel.closed_in_scope, href: report?.funnelLinks?.closed_in_scope, key: 'closed_in_scope', amber: false },
        { label: t('ghostUsage.funnel.inHardwareScope', 'In hardware scope'), value: funnel.hardware_scoped, href: report?.funnelLinks?.hardware_scoped, key: 'hardware_scoped', amber: false },
        { label: t('ghostUsage.funnel.hasMaterials', 'Has materials'), value: funnel.with_consumption, href: report?.funnelLinks?.with_consumption, key: 'with_consumption', amber: false },
        { label: t('ghostUsage.funnel.ghostCandidates', 'Ghost candidates'), value: funnel.candidates, href: report?.funnelLinks?.candidates, key: 'candidates', amber: true },
      ]
    : [];

  if (noAccess) {
    return (
      <div id="ghost-usage-page">
        <InventoryReportNoAccess id="ghost-usage-no-access" message={noAccess} />
      </div>
    );
  }

  return (
    <ListPage edge="shell" id="ghost-usage-page">
      {hosted ? null : (
      <ListPageHeading
        title={t('ghostUsage.title', 'Ghost usage')}
        subtitle={t('ghostUsage.subtitle', 'Closed hardware tickets with no recorded parts — work the shop may have eaten.')}
        actions={
          <>
            <PrintButton id="ghost-usage-print" variant="outline" disabled={!report || loading} />
            <Button id="ghost-usage-refresh" variant="outline" onClick={refresh} disabled={loading}>
              {loading ? t('common.refreshing', 'Refreshing…') : t('common.refresh', 'Refresh')}
            </Button>
          </>
        }
      />
      )}

      <ListCard className="mb-block">
        <ListToolbarSurface>
          <ListToolbarRow className="items-end">
            <div className="w-52">
              <label className="block text-sm font-medium mb-label">{t('ghostUsage.filters.board', 'Board')}</label>
              <CustomSelect
                id="ghost-usage-board"
                options={boardOptions}
                value={boardId}
                onValueChange={(v) => setBoardId(v)}
              />
            </div>
            <div className="w-56">
              <label className="block text-sm font-medium mb-label">{t('ghostUsage.filters.category', 'Category')}</label>
              <CustomSelect
                id="ghost-usage-category"
                options={categoryOptions}
                value={categoryId}
                onValueChange={(v) => setCategoryId(v)}
              />
            </div>
            {hosted ? null : (
              <>
                <div>
                  <Label className="block mb-label" htmlFor="ghost-usage-from">{t('common.from', 'From')}</Label>
                  <DatePicker id="ghost-usage-from" label={t('common.from', 'From')} clearable className="w-40" value={dateFromString(ownFrom)} onChange={(date) => setOwnFrom(dateToString(date))} />
                </div>
                <div>
                  <Label className="block mb-label" htmlFor="ghost-usage-to">{t('common.to', 'To')}</Label>
                  <DatePicker id="ghost-usage-to" label={t('common.to', 'To')} clearable className="w-40" value={dateFromString(ownTo)} onChange={(date) => setOwnTo(dateToString(date))} />
                </div>
              </>
            )}
            <Button id="ghost-usage-run" onClick={run} disabled={loading}>
              {loading ? t('common.running', 'Running…') : t('common.runReport', 'Run report')}
            </Button>
          </ListToolbarRow>
        </ListToolbarSurface>
      </ListCard>

      {loading && !report && <p className="text-sm text-gray-500">{t('ghostUsage.loading', 'Loading ghost candidates…')}</p>}
      {!loading && !report && (
        <p className="text-sm text-red-700">{t('ghostUsage.loadError', "Couldn't load the ghost-usage report. Try Refresh.")}</p>
      )}

      {report && funnel && (
        <>
          <div className="space-y-block">
            <div className="space-y-head" id="ghost-usage-funnel">
              {funnelStages.map((stage) => {
                const content = (
                  <>
                    <span className="w-36 shrink-0 text-sm">{stage.label}</span>
                    <div aria-hidden="true" className="flex-1 h-5 rounded overflow-hidden bg-gray-100">
                      <div
                        className={`h-full ${stage.amber ? 'bg-amber-400' : 'bg-[rgb(var(--color-primary-400))]'}`}
                        style={{ width: `${(stage.value / funnelDenom) * 100}%` }}
                      />
                    </div>
                    <span className={`w-12 text-right text-sm tabular-nums ${stage.amber ? 'font-semibold text-amber-700' : 'text-gray-700'}`}>
                      {stage.value}
                    </span>
                  </>
                );
                return stage.href ? (
                  <Link
                    key={stage.key}
                    id={`ghost-usage-${stage.key.replaceAll('_', '-')}-tickets`}
                    href={stage.href}
                    className="flex items-center gap-block rounded-sm text-[rgb(var(--color-primary-600))] underline underline-offset-4 focus-visible:outline focus-visible:outline-2"
                  >
                    {content}
                  </Link>
                ) : (
                  <div key={stage.key} className="flex items-center gap-block text-gray-600">{content}</div>
                );
              })}
            </div>

            {getAiStatus ? (
            <div className="rounded border p-card space-y-head" id="ghost-usage-ai-card">
              {aiStatus === null ? (
                <p className="text-sm text-gray-400">{t('ghostUsage.ai.checking', 'Checking AI availability…')}</p>
              ) : !aiStatus.available ? (
                <p className="text-sm text-gray-500">{t('ghostUsage.ai.requiresEnterprise', 'AI triage requires Pro and the AI Assistant add-on.')}</p>
              ) : (
                <>
                  <Switch
                    id="ghost-usage-ai-toggle"
                    checked={aiStatus.enabled}
                    disabled={aiBusy}
                    onCheckedChange={handleToggle}
                    label={t('ghostUsage.ai.toggleLabel', 'AI triage — classify candidate tickets with the AI add-on')}
                  />
                  <div className="flex items-center gap-block">
                    <Button
                      id="ghost-usage-ai-run"
                      variant="soft"
                      size="sm"
                      disabled={!aiStatus.can_run || aiBusy}
                      onClick={runClassification}
                    >
                      {aiBusy ? t('ghostUsage.ai.classifying', 'Classifying…') : t('ghostUsage.ai.classifyCandidates', 'Classify candidates')}
                    </Button>
                    <span className="text-xs text-gray-500">{t('ghostUsage.ai.batchHint', 'Runs on up to {{count}} candidates per pass.', { count: CLASSIFY_BATCH })}</span>
                  </div>
                </>
              )}
            </div>
            ) : null}

            <div className="space-y-label">
              <div className="text-sm text-gray-600" id="ghost-usage-candidate-count">
                {funnel.candidates === 1
                  ? t('ghostUsage.candidateCount', '{{count}} ghost candidate', { count: funnel.candidates })
                  : t('ghostUsage.candidateCountPlural', '{{count}} ghost candidates', { count: funnel.candidates })}
                {report.candidates.length >= report.candidate_cap
                  ? t('ghostUsage.candidateCapNote', ' (showing first {{cap}})', { cap: report.candidate_cap })
                  : ''}
              </div>
              {report.candidates.length === 0 ? (
                <p className="text-sm text-gray-500">{t('ghostUsage.noCandidates', 'No ghost candidates — nothing looks eaten.')}</p>
              ) : (
                <DataTable id="ghost-usage-candidates-table" data={report.candidates} columns={candidateColumns} />
              )}
            </div>

            {report.worklist.length > 0 && (
              <div className="space-y-label">
                <h2 className="text-sm font-semibold text-gray-700">{t('ghostUsage.worklistTitle', 'Confirmed — record the material')}</h2>
                <DataTable id="ghost-usage-worklist-table" data={report.worklist} columns={worklistColumns} />
              </div>
            )}
          </div>

          <div className="app-print-root app-print-only" id="ghost-usage-print-region">
            <PrintableDetailHeader
              title={t('ghostUsage.title', 'Ghost usage')}
              subtitle={t('ghostUsage.subtitle', 'Closed hardware tickets with no recorded parts — work the shop may have eaten.')}
              fields={[
                { label: t('common.from', 'From'), value: from || t('common.allTime', 'All time') },
                { label: t('common.to', 'To'), value: to || t('common.today', 'Today') },
                { label: t('ghostUsage.filters.board', 'Board'), value: boardOptions.find((o) => o.value === boardId)?.label },
                { label: t('ghostUsage.filters.category', 'Category'), value: categoryOptions.find((o) => o.value === categoryId)?.label },
              ]}
            />
            <PrintableSummary metrics={funnelStages.map((s) => ({ label: s.label, value: s.value }))} />
            <PrintableTable
              title={t('ghostUsage.candidatesTitle', 'Ghost candidates')}
              subtitle={report.candidates.length >= report.candidate_cap
                ? t('ghostUsage.candidateCapNote', ' (showing first {{cap}})', { cap: report.candidate_cap })
                : undefined}
              rows={report.candidates}
              columns={printCandidateColumns}
              getRowKey={(row) => row.ticket_id}
              emptyMessage={t('ghostUsage.noCandidates', 'No ghost candidates — nothing looks eaten.')}
            />
            {report.worklist.length > 0 && (
              <PrintableTable
                title={t('ghostUsage.worklistTitle', 'Confirmed — record the material')}
                rows={report.worklist}
                columns={printBaseColumns}
                getRowKey={(row) => row.ticket_id}
                emptyMessage={t('common.emptyValue', '—')}
              />
            )}
          </div>
        </>
      )}
    </ListPage>
  );
}
