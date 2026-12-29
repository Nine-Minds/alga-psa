'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { Download } from 'lucide-react';
import type { ColumnDefinition } from '@alga-psa/types';
import type { CoManagedTicketQueueItem, CoManagedTicketQueuePage, CoManagedTicketQueueRequest } from '@alga-psa/co-managed';
import {
  buildTicketListHref,
  isQualifiedHandbackEligible,
  isTicketQueueSort,
  normalizeTicketListPageSize,
  parseTicketListWorkspace,
  switchTicketListView,
  ticketListDetailHref,
  ticketListIdentityFromQueueItem,
  ticketListIdentityKey,
  ticketListWorkspaceToken,
  TICKET_LIST_CLIENT_PARAM,
  TICKET_LIST_DIRECTION_PARAM,
  TICKET_LIST_MAX_SEARCH_LENGTH,
  TICKET_LIST_SEARCH_PARAM,
  TICKET_LIST_SIGNAL_PARAM,
  TICKET_LIST_SORT_PARAM,
  TICKET_LIST_STATE_PARAM,
  TICKET_LIST_WORKSPACE_PARAM,
  type QualifiedTicketListScope,
  type TicketListPresentation,
  type TicketQueueSignal,
  type TicketQueueView,
} from '@alga-psa/tickets/lib';
import { Badge } from '@alga-psa/ui/components/Badge';
import { Button } from '@alga-psa/ui/components/Button';
import { Checkbox } from '@alga-psa/ui/components/Checkbox';
import { DataTable } from '@alga-psa/ui/components/DataTable';
import { ShareActionsMenu } from '@alga-psa/ui/components/ShareActionsMenu';
import {
  ListCard,
  ListCardBody,
  ListPage,
  ListPageHeading,
  ListToolbarSurface,
} from '@alga-psa/ui/components/ListToolbar';
import ViewSwitcher from '@alga-psa/ui/components/ViewSwitcher';
import { useCapability } from '@alga-psa/ui/hooks';
import { useFormatters, useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { exportCoManagedTicketQueueAction, getCoManagedTicketQueueAction } from '@/lib/actions/coManagedTicketQueueActions';
import CoManagedTicketHandbackComposer, { type HandbackTarget } from './CoManagedTicketHandbackComposer';
import { ListFilterToolbar } from '@alga-psa/ui/components/ListFilterToolbar';
import { clientFilter, selectFilter } from '@alga-psa/ui/components/ListFilters';
import { useListController } from '@alga-psa/ui/hooks/useListController';

export interface QualifiedTicketListProps {
  /** Parsed from the URL by the route. The list reads the rest of the URL itself. */
  view: TicketQueueView;
  idPrefix?: string;
}

/** More pages exist iff the rows up to and including this page do not cover the total. */
export function queueHasMore(result: Pick<CoManagedTicketQueuePage, 'page' | 'pageSize' | 'totalCount'>): boolean {
  return result.page * result.pageSize < result.totalCount;
}

const SORT_COLUMN: Record<TicketListPresentation['sort'], string> = {
  updated: 'updated_at', created: 'updated_at', title: 'title', number: 'ticket_number',
};

/** The route's URL contract names the sort in its own way. */
function upgradeAddress(address: URLSearchParams) {
  const sort = address.get(TICKET_LIST_SORT_PARAM);
  const direction = address.get(TICKET_LIST_DIRECTION_PARAM);
  if (!sort && !direction) return;
  address.set('sort', sort ?? 'updated');
  address.set('direction', direction ?? 'desc');
  address.delete(TICKET_LIST_SORT_PARAM);
  address.delete(TICKET_LIST_DIRECTION_PARAM);
}

/** The request this list reads and exports: everything the URL says, nothing it does not. */
export function queueRequestFromUrlState(scope: QualifiedTicketListScope, presentation: TicketListPresentation): CoManagedTicketQueueRequest {
  return {
    view: scope.view,
    ...(typeof scope.workspace === 'object' ? { workspaceTenant: scope.workspace.tenant } : {}),
    ...(presentation.clientId ? { clientId: presentation.clientId } : {}),
    ...(presentation.searchQuery ? { search: presentation.searchQuery } : {}),
    ...(presentation.signal ? { signal: presentation.signal } : {}),
    state: presentation.state,
    sort: presentation.sort,
    direction: presentation.direction,
    page: presentation.page,
    pageSize: presentation.pageSize,
  };
}

/**
 * The Customer Tickets list (`/msp/tickets/customer`).
 *
 * All list state lives in the URL, through the list controller. Pages do not accumulate:
 * each read is one page, and `hasMore` is whether that page reaches the total.
 *
 * Selection (and with it the handback composer) exists only when a visible row can be
 * handed back, as decided server-side per row (`canHandBack`). A read-only viewer
 * gets a list with no checkboxes, no select-all and no composer.
 */
export default function QualifiedTicketList({ view, idPrefix = 'customer-tickets' }: QualifiedTicketListProps) {
  const { t } = useTranslation('msp/licensing');
  const { formatDate } = useFormatters();
  const router = useRouter();
  // Handback is a write: the server decides per row (canHandBack), and the capability must also admit it.
  const { admitted } = useCapability('co-managed');
  const [workspaces, setWorkspaces] = useState<CoManagedTicketQueuePage['workspaces'] | null>(null);
  const [result, setResult] = useState<CoManagedTicketQueuePage | null>(null);
  const [error, setError] = useState<'load' | 'export' | null>(null);
  const [exporting, setExporting] = useState(false);
  const [refresh, setRefresh] = useState(0);
  const [selectedKeys, setSelectedKeys] = useState<string[]>([]);
  const generation = useRef(0);

  const signals: Record<TicketQueueSignal, string> = {
    escalated_unassigned: t('coManaged.queue.signals.escalatedUnassigned', 'Escalated, unassigned'),
    awaiting_reply: t('coManaged.queue.signals.awaitingReply', 'Awaiting your reply'),
  };
  // Workspace options come from the admitted read's own answer, never a separate tenant list.
  // The selected one is kept even if it vanished, so the user sees an empty, resettable result.
  const unavailable = t('coManaged.queue.unavailableWorkspace', 'Unavailable workspace');
  const workspaceFilter = (selected?: string) => {
    const options = [
      { value: 'all', label: t('coManaged.queue.allWorkspaces', 'All workspaces') },
      ...(workspaces ?? []).map(({ tenant, name }) => ({ value: tenant.toLowerCase(), label: name })),
    ];
    if (selected && workspaces && !options.some(({ value }) => value === selected)) options.push({ value: selected, label: unavailable });
    return selectFilter({
      key: TICKET_LIST_WORKSPACE_PARAM,
      name: t('coManaged.queue.workspace', 'Workspace'),
      all: 'all',
      optionsLoadLater: true,
      options,
    });
  };
  const stateFilter = selectFilter({
    key: TICKET_LIST_STATE_PARAM,
    name: t('coManaged.queue.state', 'Status'),
    defaultValue: 'open',
    options: (['open', 'closed', 'all'] as const).map(value => ({ value, label: t(`coManaged.queue.${value}`) })),
  });
  const signalFilter = selectFilter({
    key: TICKET_LIST_SIGNAL_PARAM,
    name: '',
    all: '',
    options: [{ value: '', label: '' }, ...(Object.keys(signals) as TicketQueueSignal[]).map(value => ({ value, label: signals[value] }))],
  });
  const list = useListController({
    id: idPrefix,
    search: { placeholder: t('coManaged.queue.searchPlaceholder', 'Search by number or title') },
    filters: [
      {
        ...workspaceFilter(),
        parse: ([raw]) => ticketListWorkspaceToken(parseTicketListWorkspace(raw)),
        valueText: (value, text) => workspaceFilter(value).valueText(value, text),
        render: (control) => workspaceFilter(control.value).render(control),
      },
      stateFilter,
      // A callout and the record of a client link here with these two.
      { ...signalFilter, chipText: value => (value ? signals[value] : ''), linkOnly: true },
      { ...clientFilter({ key: TICKET_LIST_CLIENT_PARAM, name: t('coManaged.queue.client', 'Client') }), linkOnly: true },
    ],
    defaultSort: { by: 'updated', direction: 'desc' },
    address: { searchKey: TICKET_LIST_SEARCH_PARAM, upgrade: upgradeAddress },
  });
  const { query, setPage } = list;
  const scope = useMemo<QualifiedTicketListScope>(
    () => ({ kind: 'qualified', view, workspace: parseTicketListWorkspace(query.values.workspace) }),
    [query, view],
  );
  const presentation = useMemo<TicketListPresentation>(() => ({
    clientId: query.values.clientId || undefined,
    searchQuery: query.search.slice(0, TICKET_LIST_MAX_SEARCH_LENGTH),
    state: query.values.queueState,
    signal: query.values.signal || undefined,
    sort: isTicketQueueSort(query.sort?.by) ? query.sort.by : 'updated',
    direction: query.sort?.direction ?? 'desc',
    page: query.page,
    pageSize: normalizeTicketListPageSize(query.pageSize),
  }), [query]);
  const request = useMemo(() => queueRequestFromUrlState(scope, presentation), [scope, presentation]);
  const requestKey = JSON.stringify(request);

  useEffect(() => {
    const current = ++generation.current;
    setResult(null);
    setError(null);
    setSelectedKeys([]);
    void getCoManagedTicketQueueAction(JSON.parse(requestKey) as CoManagedTicketQueueRequest)
      .then(page => { if (generation.current === current) { setResult(page); setWorkspaces(page.workspaces); } })
      .catch(() => { if (generation.current === current) setError('load'); });
    return () => { generation.current += 1; };
  }, [requestKey, refresh]);

  // A page past the end (a stale link, or rows that left the queue) lands on the last page instead of an empty one.
  useEffect(() => {
    if (!result || result.items.length || result.totalCount === 0 || result.page <= 1) return;
    setPage(Math.max(1, Math.ceil(result.totalCount / result.pageSize)));
  }, [result, setPage]);

  const exportTickets = useCallback(async () => {
    if (exporting) return;
    const current = generation.current;
    const { page: _page, pageSize: _pageSize, ...filters } = request;
    setExporting(true);
    try {
      const exported = await exportCoManagedTicketQueueAction(filters);
      const url = URL.createObjectURL(new Blob([exported.csv], { type: 'text/csv;charset=utf-8' }));
      const link = document.createElement('a');
      link.id = `${idPrefix}-export-download`;
      link.href = url;
      link.download = exported.filename;
      document.body.appendChild(link);
      try { link.click(); } finally { link.remove(); setTimeout(() => URL.revokeObjectURL(url), 0); }
    } catch {
      if (generation.current === current) setError('export');
    } finally {
      setExporting(false);
    }
  }, [exporting, idPrefix, request]);

  const returnTo = buildTicketListHref(scope, presentation, { includeClient: true });
  const detailHref = useCallback((item: CoManagedTicketQueueItem) =>
    `${ticketListDetailHref(ticketListIdentityFromQueueItem(item))}?returnTo=${encodeURIComponent(returnTo)}`, [returnTo]);

  const items = result?.items ?? [];
  const unknown = t('coManaged.ticket.restricted', 'Restricted ticket');
  const keyOf = (item: CoManagedTicketQueueItem) => ticketListIdentityKey(ticketListIdentityFromQueueItem(item));
  const eligible = useMemo(() => admitted ? items.filter(isQualifiedHandbackEligible) : [], [admitted, items]);
  const eligibleKeys = useMemo(() => new Set(eligible.map(keyOf)), [eligible]);
  const selectedSet = useMemo(() => new Set(selectedKeys), [selectedKeys]);
  const selected = eligible.filter(item => selectedSet.has(keyOf(item)));
  const allSelected = eligible.length > 0 && selected.length === eligible.length;
  const targets = useMemo<HandbackTarget[]>(() => selected.map(item => ({
    key: keyOf(item),
    label: `${item.workspaceName} · ${[item.fields.ticket_number, item.fields.title].filter(Boolean).join(' · ') || unknown}`,
    tenant: item.tenant,
    relationshipId: item.relationshipId as string,
    ticketId: item.ticketId,
    expectedRevision: item.fields.work_revision as number,
  })), [selected, unknown]);

  const columns = useMemo<ColumnDefinition<CoManagedTicketQueueItem>[]>(() => {
    const selection: ColumnDefinition<CoManagedTicketQueueItem> = {
      title: (
        <div className="flex items-center justify-center" onClick={event => event.stopPropagation()}>
          <Checkbox
            id={`${idPrefix}-select-all`}
            aria-label={t('coManaged.queue.bulkHandback.selectAll', 'Select all returnable tickets')}
            checked={allSelected}
            indeterminate={selected.length > 0 && !allSelected}
            onChange={(event: React.ChangeEvent<HTMLInputElement>) => setSelectedKeys(event.target.checked ? [...eligibleKeys] : [])}
            className="m-0"
            skipRegistration
          />
        </div>
      ),
      dataIndex: 'selection',
      width: '48px',
      sortable: false,
      render: (_value, record) => {
        const key = keyOf(record);
        if (!eligibleKeys.has(key)) return null;
        return (
          <div className="flex items-center justify-center" onClick={event => event.stopPropagation()}>
            <Checkbox
              id={`${idPrefix}-select-${key}`}
              aria-label={t('coManaged.queue.bulkHandback.selectRow', 'Select ticket')}
              checked={selectedSet.has(key)}
              onChange={(event: React.ChangeEvent<HTMLInputElement>) =>
                setSelectedKeys(previous => event.target.checked ? [...previous, key] : previous.filter(existing => existing !== key))}
              className="m-0"
              skipRegistration
            />
          </div>
        );
      },
    };
    return [
      // No row can be handed back => no selection column at all (a read-only viewer).
      ...(eligible.length ? [selection] : []),
      {
        title: t('coManaged.queue.columns.ticket', 'Ticket'),
        dataIndex: 'ticket_number',
        render: (_value, record) => (
          <Link
            href={detailHref(record)}
            prefetch={false}
            className="text-primary underline underline-offset-2"
            onClick={event => event.stopPropagation()}
          >
            {record.fields.ticket_number ?? unknown}
          </Link>
        ),
      },
      { title: t('coManaged.queue.columns.title', 'Title'), dataIndex: 'title', render: (_value, record) => record.fields.title ?? unknown },
      { title: t('coManaged.queue.columns.workspace', 'Workspace'), dataIndex: 'workspace', sortable: false, render: (_value, record) => record.workspaceName },
      { title: t('coManaged.queue.columns.state', 'Status'), dataIndex: 'status_name', sortable: false, render: (_value, record) => record.fields.status_name ?? unknown },
      { title: t('coManaged.queue.columns.priority', 'Priority'), dataIndex: 'priority_name', sortable: false, render: (_value, record) => record.fields.priority_name ?? unknown },
      {
        title: t('coManaged.queue.columns.responsibility', 'Responsible organization'),
        dataIndex: 'responsibility',
        sortable: false,
        render: (_value, record) => (
          <div className="flex flex-col gap-0.5">
            <span>{record.fields.responsibility ? t(`coManaged.queue.organizations.${record.fields.responsibility}`) : unknown}</span>
            {record.fields.responsibility === 'customer' && record.fields.has_msp_assignment === true && (
              <Badge variant="secondary">{t('coManaged.queue.mspAlsoAssigned', 'MSP also assigned')}</Badge>
            )}
          </div>
        ),
      },
      {
        title: t('coManaged.queue.columns.updated', 'Updated'),
        dataIndex: 'updated_at',
        render: (_value, record) => record.fields.updated_at ? formatDate(new Date(record.fields.updated_at)) : unknown,
      },
    ];
    // eslint-disable-next-line react-hooks/exhaustive-deps -- keyOf is pure; items drive eligibility
  }, [allSelected, detailHref, eligible.length, eligibleKeys, formatDate, idPrefix, selected.length, selectedSet, t, unknown]);

  const selectView = (next: TicketQueueView) => {
    if (next === view) return;
    router.replace(buildTicketListHref(switchTicketListView(scope, next), { ...presentation, page: 1, signal: undefined }, { includeClient: true }));
  };

  return (
    <ListPage id={idPrefix} data-automation-id={idPrefix}>
      <ListPageHeading
        title={t('coManaged.customerTickets.title', 'Customer tickets')}
        subtitle={t(`coManaged.queue.${view}Description`)}
        actions={(
          <ShareActionsMenu
            id={`${idPrefix}-share`}
            disabled={!result || exporting}
            actions={[{
              id: `${idPrefix}-export`,
              icon: Download,
              label: t(exporting ? 'coManaged.queue.exporting' : 'coManaged.queue.export', exporting ? 'Exporting…' : 'Export CSV'),
              onSelect: () => { void exportTickets(); },
              disabled: !result || exporting,
            }]}
          />
        )}
      />
      <ViewSwitcher
        aria-label={t('coManaged.queue.view', 'View')}
        className="mb-head"
        currentView={view}
        onChange={selectView}
        options={(['working', 'oversight'] as const).map(candidate => ({
          value: candidate,
          id: `${idPrefix}-view-${candidate}`,
          label: t(`coManaged.queue.${candidate}`, candidate === 'working' ? 'Working queue' : 'Customer oversight'),
        }))}
      />
      <ListCard>
        <ListToolbarSurface id={`${idPrefix}-toolbar`}>
          <ListFilterToolbar controller={list} />
        </ListToolbarSurface>
        <ListCardBody>
          {error ? (
            <div role="alert" className="flex flex-wrap items-center gap-toolbar text-destructive">
              <span>{t(error === 'export' ? 'coManaged.queue.exportError' : 'coManaged.queue.loadError')}</span>
              <Button id={`${idPrefix}-retry`} type="button" variant="outline" size="sm" onClick={() => { setError(null); setRefresh(value => value + 1); }}>
                {t('coManaged.queue.retry', 'Retry')}
              </Button>
            </div>
          ) : !result ? (
            <p role="status">{t('coManaged.ticket.loading', 'Loading…')}</p>
          ) : (
            <>
              <p role="status" className="text-sm text-[rgb(var(--color-text-500))]">
                {t('coManaged.queue.counts', { count: result.totalCount, open: result.openCount, closed: result.closedCount })}
              </p>
              {targets.length > 0 && (
                <div className="mt-head">
                  <CoManagedTicketHandbackComposer
                    idPrefix={`${idPrefix}-handback`}
                    targets={targets}
                    onDone={() => setRefresh(value => value + 1)}
                  />
                </div>
              )}
              {!result.items.length ? (
                <p className="mt-head">{list.isFiltered
                  ? t('coManaged.queue.empty', 'No permitted tickets match these filters.')
                  : t('coManaged.queue.emptyUnfiltered', 'No customer tickets to show yet.')}</p>
              ) : (
                <div className="mt-head">
                  <DataTable
                    id={`${idPrefix}-table`}
                    data={result.items}
                    columns={columns}
                    pagination={true}
                    {...list.table}
                    totalItems={result.totalCount}
                    sortBy={SORT_COLUMN[presentation.sort]}
                    sortDirection={presentation.direction}
                    onSortChange={(columnId, direction) => list.table.onSortChange(
                      columnId === 'title' ? 'title' : columnId === 'ticket_number' ? 'number' : 'updated',
                      direction,
                    )}
                    onRowClick={record => router.push(detailHref(record))}
                    rowClassName={() => 'cursor-pointer'}
                  />
                </div>
              )}
            </>
          )}
        </ListCardBody>
      </ListCard>
    </ListPage>
  );
}
