'use client';

import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { useRouter, useSearchParams } from 'next/navigation';
import { ListDetailLayout } from '@alga-psa/ui/components/ListDetailLayout';
import { Button } from '@alga-psa/ui/components/Button';
import { Card } from '@alga-psa/ui/components/Card';
import { ListCard, ListCardBody, ListToolbarSurface } from '@alga-psa/ui/components/ListToolbar';
import { ListFilterToolbar } from '@alga-psa/ui/components/ListFilterToolbar';
import { dateRangeFilter, selectFilter, textFilter } from '@alga-psa/ui/components/ListFilters';
import { useListController } from '@alga-psa/ui/hooks/useListController';
import { useFormatters, useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { Badge } from '@alga-psa/ui/components/Badge';
import { DataTable } from '@alga-psa/ui/components/DataTable';
import type { ColumnDefinition } from '@alga-psa/types';
import { TextArea } from '@alga-psa/ui/components/TextArea';
import { toast } from 'react-hot-toast';
import {
  WORKFLOW_LAUNCH_SKIP_REASON_LABEL_KEYS,
  isWorkflowLaunchSkipReason
} from '@alga-psa/workflows/lib/workflowLaunchSkipReasons';
import { workflowExportNotice } from './workflowExportNotice';
import { mapWorkflowServerError } from './workflowServerErrors';
import {
  exportWorkflowEventsAction,
  getWorkflowEventAction,
  listWorkflowEventSummaryAction,
  listWorkflowEventsPagedAction,
  listEventLaunchSkipsAction,
  type EventLaunchSkipItem
} from '@alga-psa/workflows/actions';
import {
  useFormatWorkflowEventStatus,
  useWorkflowEventStatusOptions,
} from '@alga-psa/workflows/hooks/useWorkflowEnumOptions';
import WorkflowRunDetailsPanel from '../workflow-run-studio/WorkflowRunDetailsPanel';

type WorkflowEventRecord = {
  event_id: string;
  event_name: string;
  correlation_key?: string | null;
  payload_schema_ref?: string | null;
  schema_ref_conflict?: { submission: string; catalog: string } | null;
  created_at: string;
  processed_at?: string | null;
  matched_run_id?: string | null;
  matched_wait_id?: string | null;
  matched_step_path?: string | null;
  error_message?: string | null;
  payload?: Record<string, unknown> | null;
  status: 'matched' | 'unmatched' | 'error';
};

type WorkflowEventSortBy = 'created_at' | 'processed_at' | 'event_name' | 'correlation_key' | 'status';

type WorkflowEventDetailResponse = {
  event: WorkflowEventRecord;
  wait?: {
    wait_id: string;
    status: string;
    timeout_at?: string | null;
    resolved_at?: string | null;
    step_path?: string | null;
    wait_type?: string | null;
  } | null;
  run?: {
    run_id: string;
    status: string;
    workflow_id: string;
    workflow_version: number;
  } | null;
};

type WorkflowEventSummary = {
  total: number;
  matched: number;
  unmatched: number;
  error: number;
};

const EVENT_STATUS_VARIANTS: Record<WorkflowEventRecord['status'], 'success' | 'warning' | 'error'> = {
  matched: 'success',
  unmatched: 'warning',
  error: 'error'
};

const ADDRESS_PREFIX = 'events.';

/** A link to the events of one type names it as the catalog does, `eventType`. */
const upgradeAddress = (address: URLSearchParams) => {
  const eventType = address.get('eventType');
  if (eventType === null) return;
  address.delete('eventType');
  address.set(`${ADDRESS_PREFIX}search`, eventType);
};

const useFormatDateTime = () => {
  const { formatDate } = useFormatters();
  return useCallback(
    (value?: string | null) => {
      if (!value) return '—';
      const date = new Date(value);
      if (Number.isNaN(date.getTime())) return value;
      return formatDate(date, { dateStyle: 'medium', timeStyle: 'short' });
    },
    [formatDate]
  );
};

const payloadPreview = (payload?: Record<string, unknown> | null) => {
  if (!payload || Object.keys(payload).length === 0) return '—';
  const text = JSON.stringify(payload);
  if (text.length <= 140) return text;
  return `${text.slice(0, 140)}...`;
};

interface WorkflowEventListProps {
  isActive: boolean;
  canAdmin?: boolean;
}

const WorkflowEventList: React.FC<WorkflowEventListProps> = ({ isActive, canAdmin = false }) => {
  const { t } = useTranslation('msp/workflows');
  const formatDateTime = useFormatDateTime();
  const formatWorkflowEventStatus = useFormatWorkflowEventStatus();
  const workflowEventStatusOptions = useWorkflowEventStatusOptions();

  const list = useListController({
    id: 'workflow-events',
    search: { placeholder: t('eventList.filters.eventNamePlaceholder', { defaultValue: 'Event name…' }) },
    filters: [
      textFilter({ key: 'correlationKey', name: t('eventList.filters.correlationKeyLabel', { defaultValue: 'Correlation key' }) }),
      selectFilter({
        key: 'status',
        name: t('eventList.filters.statusLabel', { defaultValue: 'Status' }),
        all: 'all',
        options: [{ value: 'all', label: t('filters.allStatuses', { defaultValue: 'All statuses' }) }, ...workflowEventStatusOptions],
      }),
      dateRangeFilter({ key: 'created', name: t('eventList.table.columns.created', { defaultValue: 'Created' }) }),
    ],
    defaultSort: { by: 'created_at', direction: 'desc' },
    pageSize: 25,
    address: { prefix: ADDRESS_PREFIX, upgrade: upgradeAddress },
  });
  const { query } = list;
  const { correlationKey, status, created } = query.values;

  const [events, setEvents] = useState<WorkflowEventRecord[]>([]);
  const [isLoading, setIsLoading] = useState(false);
  const [summary, setSummary] = useState<WorkflowEventSummary | null>(null);
  const [totalItems, setTotalItems] = useState(0);

  // Selection lives in the URL (?eventId=<uuid>) so deep links, Close and Back stay consistent.
  const router = useRouter();
  const searchParams = useSearchParams();
  const selectedEventId = searchParams?.get('eventId') || null;
  const selectEvent = useCallback(
    (eventId: string | null) => {
      const params = new URLSearchParams(searchParams?.toString() ?? '');
      if (eventId) {
        params.set('eventId', eventId);
      } else {
        params.delete('eventId');
      }
      const query = params.toString();
      const pathname = window.location.pathname;
      // scroll: false — selecting an event must not jump the page to the top.
      router.replace(query ? `${pathname}?${query}` : pathname, { scroll: false });
    },
    [router, searchParams]
  );
  const [launchSkips, setLaunchSkips] = useState<EventLaunchSkipItem[]>([]);
  const [eventDetail, setEventDetail] = useState<WorkflowEventDetailResponse | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [selectedRunId, setSelectedRunId] = useState<string | null>(null);
  const handleRunDetailsClose = useCallback(() => setSelectedRunId(null), []);

  // One effect owns the event list. It re-runs whenever any query field changes — filters,
  // sort, and pagination all flow through here, so they never fight each other.
  useEffect(() => {
    if (!isActive) return;
    let cancelled = false;
    setIsLoading(true);
    listWorkflowEventsPagedAction({
      eventName: query.search || undefined,
      correlationKey: correlationKey || undefined,
      status,
      from: created.from || undefined,
      to: created.to || undefined,
      page: query.page,
      pageSize: query.pageSize,
      sortBy: query.sort?.by as WorkflowEventSortBy | undefined,
      sortDirection: query.sort?.direction
    })
      .then((data) => {
        if (cancelled) return;
        setEvents((data as any)?.items ?? []);
        setTotalItems(Number((data as any)?.totalItems ?? 0));
      })
      .catch((error) => {
        if (cancelled) return;
        toast.error(mapWorkflowServerError(t, error, t('eventList.toasts.loadEventsFailed', {
          defaultValue: 'Failed to load workflow events',
        })));
      })
      .finally(() => {
        if (!cancelled) setIsLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [isActive, query, correlationKey, status, created, t]);

  // Summary is a breakdown of every status, so it ignores the status filter and pagination.
  useEffect(() => {
    if (!isActive) return;
    let cancelled = false;
    listWorkflowEventSummaryAction({
      eventName: query.search || undefined,
      correlationKey: correlationKey || undefined,
      from: created.from || undefined,
      to: created.to || undefined
    })
      .then((data) => {
        if (!cancelled) setSummary(data as WorkflowEventSummary);
      })
      .catch(() => {
        if (!cancelled) setSummary(null);
      });
    return () => {
      cancelled = true;
    };
  }, [isActive, query.search, correlationKey, created]);

  const fetchEventDetail = useCallback(async (eventId: string) => {
    setDetailLoading(true);
    try {
      const data = (await getWorkflowEventAction({ eventId })) as WorkflowEventDetailResponse;
      setEventDetail(data);
      setSelectedRunId(null);
    } catch (error) {
      toast.error(mapWorkflowServerError(t, error, t('eventList.toasts.loadEventDetailFailed', {
        defaultValue: 'Failed to load event detail',
      })));
      setEventDetail(null);
      setSelectedRunId(null);
    } finally {
      setDetailLoading(false);
    }
  }, [t]);

  useEffect(() => {
    if (!selectedEventId) {
      setEventDetail(null);
      return;
    }
    fetchEventDetail(selectedEventId);
  }, [fetchEventDetail, selectedEventId]);

  useEffect(() => {
    if (!selectedEventId) {
      setLaunchSkips([]);
      return;
    }
    let cancelled = false;
    (async () => {
      try {
        const items = await listEventLaunchSkipsAction({ eventId: selectedEventId });
        if (!cancelled) setLaunchSkips(items);
      } catch (error) {
        // Advisory section; the rest of the detail panel stays usable.
        console.error('Failed to load workflow launch skips for event', error);
        if (!cancelled) setLaunchSkips([]);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [selectedEventId]);

  const handleExport = async (format: 'csv' | 'json') => {
    try {
      const result = await exportWorkflowEventsAction({
        format,
        eventName: query.search || undefined,
        correlationKey: correlationKey || undefined,
        status: status !== 'all' ? status : undefined,
        from: created.from || undefined,
        to: created.to || undefined,
        limit: 1000,
        cursor: 0
      });
      const blob = new Blob([result.body], { type: result.contentType });
      const url = window.URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = url;
      link.download = result.filename;
      link.click();
      window.URL.revokeObjectURL(url);
      toast.success(workflowExportNotice(t, result, t('eventList.toasts.exportReady', { defaultValue: 'Event export ready' })));
    } catch (error) {
      toast.error(mapWorkflowServerError(t, error, t('eventList.toasts.exportFailed', {
        defaultValue: 'Failed to export events',
      })));
    }
  };

  const detailPayload = useMemo(() => {
    if (!eventDetail?.event.payload) return '';
    try {
      return JSON.stringify(eventDetail.event.payload, null, 2);
    } catch {
      return '';
    }
  }, [eventDetail]);

  const columns: ColumnDefinition<WorkflowEventRecord>[] = useMemo(() => {
    return [
      {
        title: t('eventList.table.columns.event', { defaultValue: 'Event' }),
        dataIndex: 'event_name',
        kind: 'name',
        sortable: true,
        render: (value: unknown, record: WorkflowEventRecord) => (
          <div className="min-w-0">
            <div className="font-medium text-[rgb(var(--color-text-900))] truncate">{record.event_name}</div>
          </div>
        )
      },
      {
        title: t('eventList.table.columns.correlation', { defaultValue: 'Correlation' }),
        dataIndex: 'correlation_key',
        kind: 'identifier',
        keep: 4,
        sortable: true,
        render: (value: unknown, record: WorkflowEventRecord) => (
          <div className="font-identifier text-xs truncate">{record.correlation_key ?? t('eventList.common.emptyValue', { defaultValue: '—' })}</div>
        )
      },
      {
        title: t('eventList.table.columns.schema', { defaultValue: 'Schema' }),
        dataIndex: 'payload_schema_ref',
        kind: 'text',
        keep: 5,
        sortable: false,
        render: (value: unknown, record: WorkflowEventRecord) => (
            <div className="text-[11px] text-[rgb(var(--color-text-600))]">
              <div className="font-identifier truncate">{record.payload_schema_ref ?? t('eventList.common.emptyValue', { defaultValue: '—' })}</div>
              {record.schema_ref_conflict && (
              <div className="text-[10px] text-[rgb(var(--color-status-warning))]">
                {t('eventList.table.schemaConflict', { defaultValue: 'catalog ≠ submission' })}
              </div>
            )}
          </div>
        )
      },
      {
        title: t('eventList.table.columns.status', { defaultValue: 'Status' }),
        dataIndex: 'status',
        keep: 1,
        sortable: true,
        kind: 'status',
        render: (value: unknown, record: WorkflowEventRecord) => (
          <Badge variant={EVENT_STATUS_VARIANTS[record.status]}>
            {formatWorkflowEventStatus(record.status)}
          </Badge>
        )
      },
      {
        title: t('eventList.table.columns.matchedRun', { defaultValue: 'Matched run' }),
        dataIndex: 'matched_run_id',
        kind: 'identifier',
        keep: 3,
        sortable: false,
        render: (value: unknown, record: WorkflowEventRecord) => (
          <div className="font-identifier text-xs truncate">{record.matched_run_id ?? t('eventList.common.emptyValue', { defaultValue: '—' })}</div>
        )
      },
      {
        title: t('eventList.table.columns.payload', { defaultValue: 'Payload' }),
        dataIndex: 'payload',
        kind: 'longText',
        keep: 6,
        sortable: false,
        render: (value: unknown, record: WorkflowEventRecord) => (
          <div className="text-xs text-[rgb(var(--color-text-600))] truncate">
            {payloadPreview(record.payload)}
          </div>
        )
      },
      {
        title: t('eventList.table.columns.created', { defaultValue: 'Created' }),
        dataIndex: 'created_at',
        keep: 2,
        sortable: true,
        kind: 'date',
        render: (value: unknown, record: WorkflowEventRecord) => (
          <div className="truncate">{formatDateTime(record.created_at)}</div>
        )
      }
    ];
  }, [formatDateTime, formatWorkflowEventStatus, t]);

  return (
    <ListDetailLayout
      id="workflow-events-layout"
      onBack={() => selectEvent(null)}
      backTo="workflowEvents"
      list={
      <ListCard className="flex min-h-0 flex-col">
        <ListToolbarSurface>
          <ListFilterToolbar
            controller={list}
            end={
              <>
                <Button id="workflow-events-export-csv" variant="outline" size="sm" onClick={() => handleExport('csv')}>
                  {t('eventList.actions.exportCsv', { defaultValue: 'Export CSV' })}
                </Button>
                <Button id="workflow-events-export-json" variant="outline" size="sm" onClick={() => handleExport('json')}>
                  {t('eventList.actions.exportJson', { defaultValue: 'Export JSON' })}
                </Button>
              </>
            }
          />
          {summary && (
            <div className="mt-head flex flex-wrap items-center gap-toolbar text-xs text-gray-500">
              <span>{t('eventList.summary.total', { defaultValue: 'Total' })}: {summary.total}</span>
              <Badge variant="success">{t('eventList.summary.matched', { defaultValue: 'Matched' })}: {summary.matched}</Badge>
              <Badge variant="warning">{t('eventList.summary.unmatched', { defaultValue: 'Unmatched' })}: {summary.unmatched}</Badge>
              <Badge variant="error">{t('eventList.summary.errors', { defaultValue: 'Errors' })}: {summary.error}</Badge>
            </div>
          )}
        </ListToolbarSurface>

        <ListCardBody className="min-h-0 overflow-y-auto">
          {isLoading && <div className="text-sm text-gray-500 py-list-row">{t('eventList.states.loading', { defaultValue: 'Loading events...' })}</div>}

          {!isLoading && events.length === 0 && (
            <div className="text-center text-sm text-gray-500 py-empty">{t('eventList.states.empty', { defaultValue: 'No workflow events found.' })}</div>
          )}

          <DataTable
            key={`${query.page}-${query.pageSize}`}
            id="workflow-events-table"
            data={events}
            columns={columns}
            pagination={true}
            {...list.table}
            totalItems={totalItems}
            onRowClick={(row) => selectEvent((row as WorkflowEventRecord).event_id)}
            rowClassName={(row) =>
              (row as WorkflowEventRecord).event_id === selectedEventId
                ? 'bg-table-selected'
                : ''
            }
          />
        </ListCardBody>
      </ListCard>
      }
      detail={selectedEventId ? (
        <>
          <Card id="workflow-event-detail-panel" className="p-card space-y-field">
            <div className="flex items-center justify-between">
              <div className="text-sm font-semibold">{t('eventList.detail.title', { defaultValue: 'Event detail' })}</div>
              <Button id="workflow-event-detail-close" variant="ghost" onClick={() => selectEvent(null)}>
                {t('eventList.actions.close', { defaultValue: 'Close' })}
              </Button>
            </div>
            {detailLoading && <div className="text-sm text-gray-500">{t('eventList.detail.loading', { defaultValue: 'Loading event detail...' })}</div>}
            {!detailLoading && eventDetail && (
              <>
                <div className="text-xs text-gray-500">{t('eventList.detail.eventIdLabel', { defaultValue: 'Event ID' })}</div>
                <div id="workflow-event-detail-event-id" className="text-xs font-identifier">
                  {eventDetail.event.event_id}
                </div>
                <div className="text-xs text-gray-500">{t('eventList.detail.statusLabel', { defaultValue: 'Status' })}</div>
                <Badge
                  id="workflow-event-detail-status"
                  variant={EVENT_STATUS_VARIANTS[eventDetail.event.status]}
                >
                  {formatWorkflowEventStatus(eventDetail.event.status)}
                </Badge>
                <div className="text-xs text-gray-500">{t('eventList.detail.eventNameLabel', { defaultValue: 'Event name' })}</div>
                <div className="text-sm">{eventDetail.event.event_name}</div>
                <div className="text-xs text-gray-500">{t('eventList.detail.correlationKeyLabel', { defaultValue: 'Correlation key' })}</div>
                <div id="workflow-event-detail-correlation" className="text-sm font-identifier">
                  {eventDetail.event.correlation_key ?? t('eventList.common.emptyValue', { defaultValue: '—' })}
                </div>
                <div className="text-xs text-gray-500">{t('eventList.detail.payloadSchemaRefLabel', { defaultValue: 'Payload schema ref' })}</div>
                <div className="text-sm font-identifier break-all">
                  {eventDetail.event.payload_schema_ref ?? t('eventList.common.emptyValue', { defaultValue: '—' })}
                </div>
                {eventDetail.event.schema_ref_conflict && (
                  <div className="rounded border border-warning/30 bg-warning/10 p-inset text-[11px] text-warning-foreground">
                    {t('eventList.detail.schemaConflict', {
                      defaultValue: 'Schema ref conflict: catalog {{catalog}} vs submission {{submission}}',
                      catalog: eventDetail.event.schema_ref_conflict.catalog,
                      submission: eventDetail.event.schema_ref_conflict.submission,
                    })}
                  </div>
                )}
                <div className="text-xs text-gray-500">{t('eventList.detail.createdLabel', { defaultValue: 'Created' })}</div>
                <div className="text-sm">{formatDateTime(eventDetail.event.created_at)}</div>
                <div className="text-xs text-gray-500">{t('eventList.detail.processedLabel', { defaultValue: 'Processed' })}</div>
                <div className="text-sm">{formatDateTime(eventDetail.event.processed_at ?? null)}</div>
                {eventDetail.event.error_message && (
                  <div className="text-sm text-destructive">{t('eventList.detail.errorLine', {
                    defaultValue: 'Error: {{message}}',
                    message: eventDetail.event.error_message,
                  })}</div>
                )}
                {launchSkips.length > 0 && (
                  <div id="workflow-event-detail-launch-skips" className="space-y-head">
                    <div className="text-xs text-gray-500">
                      {t('eventList.detail.launchSkips.title', { defaultValue: 'Workflows not launched' })}
                    </div>
                    <ul className="space-y-board-card">
                      {launchSkips.map((skip, index) => (
                        <li
                          key={`${skip.workflowKey ?? skip.workflowName ?? 'workflow'}-${skip.reason}-${index}`}
                          className="rounded border border-[rgb(var(--color-border-200))] p-inset space-y-fact"
                        >
                          <div className="flex flex-wrap items-center gap-toolbar">
                            <span className="text-sm font-medium">
                              {skip.workflowName ?? t('eventList.detail.launchSkips.unknownWorkflow', { defaultValue: 'Deleted workflow' })}
                            </span>
                            <Badge variant={skip.intentional ? 'default-muted' : 'warning'}>
                              {isWorkflowLaunchSkipReason(skip.reason)
                                ? t(WORKFLOW_LAUNCH_SKIP_REASON_LABEL_KEYS[skip.reason], { defaultValue: skip.reason })
                                : skip.reason}
                            </Badge>
                            {skip.intentional && (
                              <span className="text-xs text-gray-500">
                                {t('eventList.detail.launchSkips.intentional', { defaultValue: 'Intentional' })}
                              </span>
                            )}
                          </div>
                          <div className="text-xs text-gray-600 break-words">{skip.message}</div>
                        </li>
                      ))}
                    </ul>
                  </div>
                )}
                {eventDetail.wait && (
                  <div className="space-y-fact">
                    <div className="text-xs text-gray-500">{t('eventList.detail.waitLabel', { defaultValue: 'Wait' })}</div>
                    <div id="workflow-event-detail-wait-id" className="text-xs">
                      {t('eventList.detail.waitIdLine', { defaultValue: 'Wait ID: {{waitId}}', waitId: eventDetail.wait.wait_id })}
                    </div>
                    <div id="workflow-event-detail-wait-status" className="text-xs">
                      {t('eventList.detail.waitStatusLine', { defaultValue: 'Status: {{status}}', status: eventDetail.wait.status })}
                    </div>
                    <div className="text-xs">{t('eventList.detail.waitTimeoutLine', { defaultValue: 'Timeout: {{value}}', value: formatDateTime(eventDetail.wait.timeout_at ?? null) })}</div>
                    <div className="text-xs">{t('eventList.detail.waitResolvedLine', { defaultValue: 'Resolved: {{value}}', value: formatDateTime(eventDetail.wait.resolved_at ?? null) })}</div>
                    <div className="text-xs">{t('eventList.detail.waitStepLine', { defaultValue: 'Step: {{value}}', value: eventDetail.wait.step_path ?? t('eventList.common.emptyValue', { defaultValue: '—' }) })}</div>
                  </div>
                )}
                {eventDetail.run && (
                  <div className="space-y-head">
                    <div className="text-xs text-gray-500">{t('eventList.detail.matchedRunLabel', { defaultValue: 'Matched run' })}</div>
                    <div id="workflow-event-detail-run-id" className="text-xs font-identifier">
                      {eventDetail.run.run_id}
                    </div>
                    <div id="workflow-event-detail-run-status" className="text-xs">
                      {t('eventList.detail.runStatusLine', { defaultValue: 'Status: {{status}}', status: eventDetail.run.status })}
                    </div>
                    <Button
                      id="workflow-event-view-run"
                      variant="outline"
                      onClick={() => setSelectedRunId(eventDetail.run?.run_id ?? null)}
                    >
                      {t('eventList.actions.viewRunDetails', { defaultValue: 'View run details' })}
                    </Button>
                  </div>
                )}
                <TextArea
                  id="workflow-event-payload"
                  label={t('eventList.detail.payloadLabel', { defaultValue: 'Payload' })}
                  value={detailPayload}
                  readOnly
                  rows={8}
                  className="font-code text-xs"
                />
              </>
            )}
          </Card>

          {selectedRunId && (
            <WorkflowRunDetailsPanel
              runId={selectedRunId}
              canAdmin={canAdmin}
              onClose={handleRunDetailsClose}
            />
          )}
        </>
      ) : null}
    />
  );
};

export default WorkflowEventList;
