'use client';

import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { useRouter } from 'next/navigation';
import { AlertTriangle } from 'lucide-react';
import { describeRule } from '@alga-psa/shared/lib/recurrence';
import type { ColumnDefinition } from '@alga-psa/types';
import { Alert, AlertDescription } from '@alga-psa/ui/components/Alert';
import { Badge } from '@alga-psa/ui/components/Badge';
import { CreateButton } from '@alga-psa/ui/components/CreateButton';
import { DataTable } from '@alga-psa/ui/components/DataTable';
import DataTableSkeleton from '@alga-psa/ui/components/skeletons/DataTableSkeleton';
import { ListPage, ListPageHeading } from '@alga-psa/ui/components/ListToolbar';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { listRecurringTicketDefinitions } from '../../actions/recurringTicketActions';
import type { RecurringDefinitionListItem } from '../../lib/recurring/types';
import { formatInstant, toDescribeTranslate, unwrapRecurring } from './recurringUi';
import { useRecurringTicketPermissions } from './useRecurringTicketPermissions';
import { ListFilterToolbar } from '@alga-psa/ui/components/ListFilterToolbar';
import { selectFilter } from '@alga-psa/ui/components/ListFilters';
import { useListController } from '@alga-psa/ui/hooks/useListController';

const FILTERS = ['active', 'paused', 'archived', 'all'] as const;

const STATUS_BADGE = { active: 'success', paused: 'warning', archived: 'default-muted' } as const;

/** Column widths of the loading skeleton, shaped like the table it stands in for. */
const SKELETON_CELLS = ['w-40', 'w-56', 'w-16', 'w-32', 'w-20'];

/** The recurring tickets list: schedule, clients, next due date and a warning when the last run failed. */
export function RecurringTicketsPage() {
  const { t, i18n } = useTranslation('features/tickets');
  const router = useRouter();
  const permissions = useRecurringTicketPermissions();
  const [items, setItems] = useState<RecurringDefinitionListItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const list = useListController({
    id: 'recurring-tickets',
    filters: [
      selectFilter({
        key: 'status',
        name: t('recurring.list.columns.status', 'Status'),
        defaultValue: 'active',
        options: FILTERS.map((value) => ({ value, label: t(`recurring.list.filter.${value}`, value) })),
      }),
    ],
  });
  const filter = list.query.values.status;

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      setItems(unwrapRecurring(await listRecurringTicketDefinitions(filter)));
    } catch (loadError) {
      // Includes the permission message: a user without `recurring_ticket:read` sees it instead of a table.
      setItems([]);
      setError(loadError instanceof Error ? loadError.message : String(loadError));
    } finally {
      setLoading(false);
    }
  }, [filter]);

  useEffect(() => { void load(); }, [load]);

  const openNew = useCallback(() => router.push('/msp/tickets/recurring/new'), [router]);

  const columns = useMemo<ColumnDefinition<RecurringDefinitionListItem>[]>(() => {
    const describeT = toDescribeTranslate((key, options) => t(key, options));
    return [
      {
        title: t('recurring.list.columns.name', 'Name'),
        dataIndex: 'name',
        kind: 'name',
        render: (value, row) => (
          <span className="flex items-center gap-toolbar">
            {value}
            {row.has_failure && (
              <span title={t('recurring.list.hasFailure', 'The latest run failed. Open it to see why.')}>
                <AlertTriangle
                  id={`recurring-list-failure-${row.definition_id}`}
                  className="h-4 w-4 text-[rgb(var(--color-status-warning))]"
                  aria-label={t('recurring.list.hasFailure', 'The latest run failed. Open it to see why.')}
                />
              </span>
            )}
          </span>
        ),
      },
      {
        title: t('recurring.list.columns.schedule', 'Schedule'),
        dataIndex: 'recurrence',
        kind: 'text',
        keep: 2,
        sortable: false,
        render: (_value, row) => describeRule(row.recurrence, describeT),
      },
      { title: t('recurring.list.columns.clients', 'Clients'), dataIndex: 'client_count', kind: 'number', keep: 4 },
      {
        title: t('recurring.list.columns.nextDue', 'Next due'),
        dataIndex: 'next_due_at',
        kind: 'date',
        keep: 1,
        render: (value, row) => formatInstant(value, i18n.language, row.time_zone) || '—',
      },
      {
        title: t('recurring.list.columns.status', 'Status'),
        dataIndex: 'status',
        kind: 'status',
        keep: 3,
        render: (value: RecurringDefinitionListItem['status']) => (
          <Badge variant={STATUS_BADGE[value]}>{t(`recurring.status.${value}`, value)}</Badge>
        ),
      },
    ];
  }, [t, i18n.language]);

  return (
    <ListPage id="recurring-tickets-page">
      <ListPageHeading
        title={t('recurring.list.title', 'Recurring tickets')}
        actions={
          permissions.create && (
            <CreateButton id="recurring-tickets-new" type="button" onClick={openNew} label={t('recurring.list.new', 'New recurring ticket')} />
          )
        }
      />

      <div className="space-y-head">
        <ListFilterToolbar controller={list} />
        {error && <Alert id="recurring-tickets-error" variant="destructive"><AlertDescription>{error}</AlertDescription></Alert>}

        {loading ? (
          <DataTableSkeleton
            id="recurring-tickets-loading"
            label={t('recurring.loading', 'Loading…')}
            columnWidths={SKELETON_CELLS}
          />
        ) : (
          <>
            <DataTable
              id="recurring-tickets-table"
              data={items}
              columns={columns}
              pagination
              {...list.paging}
              onRowClick={(row) => list.openRecord(`/msp/tickets/recurring/${row.definition_id}`)}
            />
            {!error && items.length === 0 && (
              <div className="flex flex-col items-center gap-block p-card text-center">
                <p id="recurring-tickets-empty" className="max-w-md text-sm text-[rgb(var(--color-text-500))]">
                  {t('recurring.list.empty', 'No recurring tickets here yet.')}
                </p>
                {permissions.create && (
                  <CreateButton id="recurring-tickets-empty-new" type="button" onClick={openNew} label={t('recurring.list.new', 'New recurring ticket')} />
                )}
              </div>
            )}
          </>
        )}
      </div>
    </ListPage>
  );
}

export default RecurringTicketsPage;
