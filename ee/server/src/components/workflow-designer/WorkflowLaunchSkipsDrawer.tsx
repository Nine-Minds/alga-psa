'use client';

import React, { useCallback, useEffect, useMemo, useState } from 'react';
import Link from 'next/link';
import { Badge } from '@alga-psa/ui/components/Badge';
import { DataTable } from '@alga-psa/ui/components/DataTable';
import Drawer from '@alga-psa/ui/components/Drawer';
import { ListFilterToolbar } from '@alga-psa/ui/components/ListFilterToolbar';
import { selectFilter } from '@alga-psa/ui/components/ListFilters';
import { useListController } from '@alga-psa/ui/hooks/useListController';
import { useFormatters, useTranslation } from '@alga-psa/ui/lib/i18n/client';
import type { ColumnDefinition } from '@alga-psa/types';
import {
  getWorkflowLaunchSkipSummaryAction,
  listWorkflowLaunchSkipsPagedAction,
  type WorkflowLaunchSkipListItem,
  type WorkflowLaunchSkipSummary,
} from '@alga-psa/workflows/actions';
import {
  WORKFLOW_LAUNCH_SKIP_REASON_HINT_KEYS,
  WORKFLOW_LAUNCH_SKIP_REASON_LABEL_KEYS,
  isWorkflowLaunchSkipReason,
  type WorkflowLaunchSkipReason,
} from '@alga-psa/workflows/lib/workflowLaunchSkipReasons';

const WINDOW_MS = {
  '24h': 24 * 60 * 60 * 1000,
  '7d': 7 * 24 * 60 * 60 * 1000,
  '30d': 30 * 24 * 60 * 60 * 1000,
};

type Props = {
  workflowId: string;
  isOpen: boolean;
  onClose: () => void;
};

type ValidationIssue = { path?: string; message?: string; code?: string };

export default function WorkflowLaunchSkipsDrawer({ workflowId, isOpen, onClose }: Props) {
  const { t } = useTranslation('msp/workflows');
  const { formatDate, formatRelativeTime } = useFormatters();

  const [summary, setSummary] = useState<WorkflowLaunchSkipSummary | null>(null);
  const [items, setItems] = useState<WorkflowLaunchSkipListItem[]>([]);
  const [totalItems, setTotalItems] = useState(0);
  const [loadError, setLoadError] = useState(false);
  const [expandedSkipId, setExpandedSkipId] = useState<string | null>(null);

  const reasonLabel = useCallback(
    (reason: string) =>
      isWorkflowLaunchSkipReason(reason)
        ? t(WORKFLOW_LAUNCH_SKIP_REASON_LABEL_KEYS[reason], { defaultValue: reason })
        : reason,
    [t]
  );

  const total = (counted?: { total: number }) => (counted ? ` (${counted.total})` : '');
  // The reasons differ between the two groups, so only those of the shown one can be chosen.
  const reasonFilter = (reasons: ReadonlyArray<{ reason: string }> = []) => selectFilter({
    key: 'reason',
    name: t('designer.launchSkips.drawer.reasonLabel', { defaultValue: 'Reason' }),
    all: 'all',
    optionsLoadLater: true,
    options: [
      { value: 'all', label: t('designer.launchSkips.drawer.allReasons', { defaultValue: 'All reasons' }) },
      ...reasons.map(({ reason }) => ({ value: reason, label: reasonLabel(reason) })),
    ],
  });
  const list = useListController({
    id: 'workflow-launch-skips',
    filters: [
      selectFilter({
        key: 'window',
        name: t('designer.launchSkips.drawer.windowLabel', { defaultValue: 'Time window' }),
        defaultValue: '7d',
        options: [
          { value: '24h', label: t('designer.launchSkips.drawer.window.24h', { defaultValue: 'Last 24 hours' }) },
          { value: '7d', label: t('designer.launchSkips.drawer.window.7d', { defaultValue: 'Last 7 days' }) },
          { value: '30d', label: t('designer.launchSkips.drawer.window.30d', { defaultValue: 'Last 30 days' }) },
        ],
      }),
      selectFilter({
        key: 'group',
        name: t('designer.launchSkips.drawer.groupLabel', { defaultValue: 'Type' }),
        defaultValue: 'attention',
        options: [
          {
            value: 'attention',
            label: `${t('designer.launchSkips.drawer.groupAttention', { defaultValue: 'Needs attention' })}${total(summary?.alarming)}`,
          },
          {
            value: 'guarded',
            label: `${t('designer.launchSkips.drawer.groupGuarded', { defaultValue: 'Guarded / paused (intentional)' })}${total(summary?.intentional)}`,
          },
        ],
      }),
      {
        ...reasonFilter([...(summary?.alarming.byReason ?? []), ...(summary?.intentional.byReason ?? [])]),
        render: (control) =>
          reasonFilter((control.values?.group === 'guarded' ? summary?.intentional : summary?.alarming)?.byReason).render(control),
      },
    ],
    adjust: (next, previous) => (next.group === previous.group ? next : { ...next, reason: 'all' }),
    // The drawer is in here, so the list does not know that it stands in one.
    address: false,
  });
  const { page, pageSize, values: { window: windowKey, group, reason } } = list.query;

  const intentional = group === 'guarded';
  const groupSummary = summary ? (intentional ? summary.intentional : summary.alarming) : null;

  useEffect(() => {
    setExpandedSkipId(null);
  }, [windowKey, group, reason]);

  useEffect(() => {
    if (!isOpen) return;
    let cancelled = false;
    const from = new Date(Date.now() - WINDOW_MS[windowKey]).toISOString();
    (async () => {
      try {
        const [nextSummary, nextList] = await Promise.all([
          getWorkflowLaunchSkipSummaryAction({ workflowId, from }),
          listWorkflowLaunchSkipsPagedAction({
            workflowId,
            from,
            intentional,
            ...(reason !== 'all' ? { reason } : {}),
            page,
            pageSize,
          }),
        ]);
        if (cancelled) return;
        setSummary(nextSummary);
        setItems(nextList.items);
        setTotalItems(nextList.totalItems);
        setLoadError(false);
      } catch (error) {
        console.error('Failed to load workflow launch skips', error);
        if (!cancelled) setLoadError(true);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [isOpen, workflowId, windowKey, intentional, reason, page, pageSize]);

  const columns: ColumnDefinition<WorkflowLaunchSkipListItem>[] = useMemo(
    () => [
      {
        title: t('designer.launchSkips.drawer.columns.received', { defaultValue: 'Received' }),
        dataIndex: 'createdAt',
        kind: 'date',
        render: (_value: unknown, record: WorkflowLaunchSkipListItem) => (
          <span title={formatDate(record.createdAt, { dateStyle: 'medium', timeStyle: 'short' })}>
            {formatRelativeTime(record.createdAt)}
          </span>
        ),
      },
      {
        title: t('designer.launchSkips.drawer.columns.event', { defaultValue: 'Event' }),
        dataIndex: 'eventDisplayName',
        kind: 'name',
        keep: 1,
        render: (_value: unknown, record: WorkflowLaunchSkipListItem) => record.eventDisplayName || record.eventName,
      },
      {
        title: t('designer.launchSkips.drawer.columns.reason', { defaultValue: 'Reason' }),
        dataIndex: 'reason',
        kind: 'status',
        keep: 2,
        render: (_value: unknown, record: WorkflowLaunchSkipListItem) => (
          <Badge variant={record.intentional ? 'default-muted' : 'warning'} className="whitespace-normal text-left">
            {reasonLabel(record.reason)}
          </Badge>
        ),
      },
      {
        title: t('designer.launchSkips.drawer.columns.message', { defaultValue: 'Message' }),
        dataIndex: 'message',
        kind: 'longText',
        keep: 3,
        render: (_value: unknown, record: WorkflowLaunchSkipListItem) => (
          <span className="line-clamp-2 text-sm" title={record.message}>
            {record.message}
          </span>
        ),
      },
    ],
    [formatDate, formatRelativeTime, reasonLabel, t]
  );

  const renderExpanded = (record: WorkflowLaunchSkipListItem) => {
    if (record.skipId !== expandedSkipId) return null;
    const issues = Array.isArray(record.details?.issues) ? (record.details!.issues as ValidationIssue[]) : [];
    return (
      <div className="space-y-2 p-3 text-sm" data-testid="launch-skip-expanded">
        <div className="whitespace-pre-wrap break-words">{record.message}</div>
        {issues.length > 0 && (
          <div>
            <div className="text-xs font-medium text-[rgb(var(--color-text-600))]">
              {t('designer.launchSkips.drawer.issuesTitle', { defaultValue: 'Validation issues' })}
            </div>
            <ul className="list-disc pl-5">
              {issues.map((issue, index) => (
                <li key={`${issue.path ?? ''}-${index}`}>
                  <span className="font-mono text-xs">
                    {issue.path || t('designer.launchSkips.drawer.issueRoot', { defaultValue: '(payload)' })}
                  </span>
                  {': '}
                  {issue.message}
                </li>
              ))}
            </ul>
          </div>
        )}
        {/* The event id appears only inside the link target, never as visible text. */}
        <Link
          id="workflow-launch-skips-open-event"
          className="text-sm text-[rgb(var(--color-primary-600))] underline"
          href={`/msp/workflow-control?section=events&eventId=${encodeURIComponent(record.eventId)}`}
        >
          {t('designer.launchSkips.drawer.openEvent', { defaultValue: 'Open event' })}
        </Link>
      </div>
    );
  };

  return (
    <Drawer id="workflow-launch-skips-drawer" isOpen={isOpen} onClose={onClose} width="720px">
      <div className="space-y-4 p-1">
        <h2 className="text-lg font-semibold">
          {t('designer.launchSkips.drawer.title', { defaultValue: 'Skipped events' })}
        </h2>

        <ListFilterToolbar controller={list} />

        {loadError && (
          <div className="text-sm text-destructive">
            {t('designer.launchSkips.drawer.loadError', { defaultValue: 'Failed to load skipped events.' })}
          </div>
        )}

        {groupSummary && groupSummary.byReason.length > 0 && (
          <ul id="workflow-launch-skips-summary" className="space-y-2">
            {groupSummary.byReason.map((entry) => (
              <li key={entry.reason} className="rounded border border-[rgb(var(--color-border-200))] p-3">
                <div className="flex items-center justify-between gap-2">
                  <div className="flex items-center gap-2">
                    <span className="font-medium">{reasonLabel(entry.reason)}</span>
                    <Badge variant={intentional ? 'default-muted' : 'warning'}>{entry.count}</Badge>
                  </div>
                  {entry.lastSkippedAt && (
                    <span className="text-xs text-[rgb(var(--color-text-600))]">
                      {t('designer.launchSkips.drawer.lastSeen', {
                        when: formatRelativeTime(entry.lastSkippedAt),
                        defaultValue: 'Last seen {{when}}',
                      })}
                    </span>
                  )}
                </div>
                {isWorkflowLaunchSkipReason(entry.reason) && (
                  <p className="mt-1 text-sm text-[rgb(var(--color-text-600))]">
                    {t(WORKFLOW_LAUNCH_SKIP_REASON_HINT_KEYS[entry.reason as WorkflowLaunchSkipReason], { defaultValue: '' })}
                  </p>
                )}
              </li>
            ))}
          </ul>
        )}

        <DataTable
          id="workflow-launch-skips-table"
          persistPageSize={false}
          data={items}
          columns={columns}
          pagination
          {...list.paging}
          totalItems={totalItems}
          onRowClick={(record: WorkflowLaunchSkipListItem) =>
            setExpandedSkipId((current) => (current === record.skipId ? null : record.skipId))
          }
          expandedRowRender={renderExpanded}
        />
        {!loadError && totalItems === 0 && (
          <div className="text-sm text-[rgb(var(--color-text-600))]">
            {t('designer.launchSkips.drawer.empty', { defaultValue: 'No skipped events in this window.' })}
          </div>
        )}
      </div>
    </Drawer>
  );
}
