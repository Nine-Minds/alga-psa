'use client';

import React, { useCallback, useMemo, useState } from 'react';
import useSWR from 'swr';
import { MoreVertical } from 'lucide-react';
import {
  CUSTODY_QUEUE_TABS,
  type ColumnDefinition,
  type CustodyQueueTab,
  type ICustodyQueueFilters,
  type ICustodyQueueRow,
} from '@alga-psa/types';
import { Button } from '@alga-psa/ui/components/Button';
import { CustomTabs } from '@alga-psa/ui/components/CustomTabs';
import { DataTable } from '@alga-psa/ui/components/DataTable';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@alga-psa/ui/components/DropdownMenu';
import {
  ListCard,
  ListCardBody,
  ListPage,
  ListPageHeading,
  ListToolbarSurface,
} from '@alga-psa/ui/components/ListToolbar';
import { ListFilterToolbar } from '@alga-psa/ui/components/ListFilterToolbar';
import { clientFilter, selectFilter, toggleFilter, userFilter } from '@alga-psa/ui/components/ListFilters';
import { useListController } from '@alga-psa/ui/hooks/useListController';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { formatCalendarDate, getCurrentDateInUserTimeZone } from '@alga-psa/core';
import { listCustodyQueue } from '../../actions/assetCustodyActions';
import { useAssetCrossFeature } from '../../context/AssetCrossFeatureContext';
import { formatCustodyPlace, isFollowUpOverdue } from '../../lib/custodyDisplay';
import { custodyOutcome, useCustodyLocations, useCustodyUsers } from './custodyClient';
import { usePartyLabels, usePurposeOptions } from './CustodyFields';
import { CustodyStepDialog, type CustodyDialogKind } from './CustodyDialogs';

const DEFAULT_PAGE_SIZE = 25;

/** "Equipment in custody": open custody episodes the user can read, with the dialogs for each step. */
export function CustodyQueue() {
  const { t } = useTranslation('msp/assets');
  const crossFeature = useAssetCrossFeature();
  const purposes = usePurposeOptions();
  const parties = usePartyLabels();
  const users = useCustodyUsers();
  const { locations, canUpdate } = useCustodyLocations();

  const [tab, setTab] = useState<CustodyQueueTab>('all_open');
  const [action, setAction] = useState<{ kind: CustodyDialogKind; row: ICustodyQueueRow } | null>(null);

  const list = useListController({
    id: 'custody-queue',
    filters: [
      clientFilter({ key: 'clientId', name: t('custody.queue.filters.client', { defaultValue: 'Client' }) }),
      selectFilter({
        key: 'locationId',
        name: t('custody.queue.columns.location', { defaultValue: 'Location' }),
        options: [
          { value: '', label: t('custody.queue.filters.allLocations', { defaultValue: 'All locations' }) },
          ...locations.map((l) => ({ value: l.location_id, label: l.name })),
        ],
        optionsLoadLater: true,
        all: '',
      }),
      userFilter({
        key: 'holderId',
        name: t('custody.queue.filters.holder', { defaultValue: 'Holder' }),
        anyone: t('custody.queue.filters.anyHolder', { defaultValue: 'Any holder' }),
        users,
      }),
      selectFilter({
        key: 'purpose',
        name: t('custody.queue.columns.purpose', { defaultValue: 'Purpose' }),
        options: [{ value: '', label: t('custody.queue.filters.allPurposes', { defaultValue: 'All purposes' }) }, ...purposes],
        all: '',
      }),
      toggleFilter({ key: 'mine', name: t('custody.queue.filters.mine', { defaultValue: 'Mine' }) }),
    ],
    pageSize: DEFAULT_PAGE_SIZE,
  });
  const { page, pageSize, values: { clientId, locationId, holderId, purpose, mine } } = list.query;
  const filters: ICustodyQueueFilters = {
    tab,
    client_id: clientId || undefined,
    location_id: locationId || undefined,
    holder_user_id: holderId || undefined,
    purpose: purpose || undefined,
    mine: mine || undefined,
    page,
    pageSize,
  };

  const { data, error, isLoading, mutate } = useSWR(['custody', 'queue', filters], async () => {
    const outcome = custodyOutcome<import('@alga-psa/types').ICustodyQueuePage>(await listCustodyQueue(filters));
    if (!outcome.ok) throw new Error(outcome.message);
    return outcome.data;
  });

  const today = getCurrentDateInUserTimeZone();
  const withVendor = t('custody.card.withVendor', { defaultValue: 'With vendor' });

  const openAsset = useCallback((row: ICustodyQueueRow) => {
    window.location.assign(`/msp/assets/${row.asset_id}`);
  }, []);

  const menuItems = useCallback(
    (row: ICustodyQueueRow): Array<{ kind: CustodyDialogKind; label: string }> => {
      const items: Array<{ kind: CustodyDialogKind; label: string }> = [];
      if (row.state === 'in_office') {
        items.push(
          { kind: 'move', label: t('custody.actions.move', { defaultValue: 'Move' }) },
          { kind: 'handOff', label: t('custody.actions.handOff', { defaultValue: 'Hand off' }) },
          { kind: 'ship', label: t('custody.actions.ship', { defaultValue: 'Ship to vendor' }) }
        );
      } else {
        items.push({ kind: 'receiveBack', label: t('custody.actions.receiveBack', { defaultValue: 'Receive back' }) });
      }
      items.push(
        { kind: 'edit', label: t('custody.actions.edit', { defaultValue: 'Edit details' }) },
        { kind: 'return', label: t('custody.actions.returnToClient', { defaultValue: 'Return to client' }) }
      );
      return items;
    },
    [t]
  );

  const columns: ColumnDefinition<ICustodyQueueRow>[] = useMemo(
    () => [
      {
        title: t('custody.queue.columns.asset', { defaultValue: 'Asset' }),
        dataIndex: 'asset_name',
        kind: 'name',
        render: (_v: unknown, row: ICustodyQueueRow) => (
          <div className="min-w-0">
            <div className="truncate font-medium">{row.asset_name ?? '-'}</div>
            {row.asset_tag ? <div className="truncate text-xs text-[rgb(var(--color-text-400))]">{row.asset_tag}</div> : null}
          </div>
        ),
      },
      { title: t('custody.queue.columns.client', { defaultValue: 'Client' }), dataIndex: 'client_name', kind: 'text', keep: 2, render: (v: unknown) => (v as string) || '-' },
      {
        title: t('custody.queue.columns.location', { defaultValue: 'Location' }),
        dataIndex: 'location_name',
        kind: 'text',
        keep: 7,
        render: (_v: unknown, row: ICustodyQueueRow) =>
          row.state === 'with_vendor' ? (
            withVendor
          ) : (
            <span className="whitespace-normal break-words" title={formatCustodyPlace(row.location_name, row.bin) || undefined}>
              {formatCustodyPlace(row.location_name, row.bin) || '-'}
            </span>
          ),
      },
      {
        title: t('custody.queue.columns.holder', { defaultValue: 'Holder' }),
        dataIndex: 'holder_name',
        kind: 'person',
        keep: 3,
        render: (_v: unknown, row: ICustodyQueueRow) => (row.state === 'with_vendor' ? '-' : row.holder_name || '-'),
      },
      {
        title: t('custody.queue.columns.purpose', { defaultValue: 'Purpose' }),
        dataIndex: 'purpose',
        kind: 'text',
        keep: 8,
        render: (v: unknown) => purposes.find((p) => p.value === v)?.label ?? String(v ?? ''),
      },
      {
        title: t('custody.queue.columns.nextAction', { defaultValue: 'Next action' }),
        dataIndex: 'next_action_party',
        kind: 'text',
        keep: 1,
        render: (_v: unknown, row: ICustodyQueueRow) => (
          <div className="min-w-0">
            <div>{parties[row.next_action_party]}</div>
            {row.next_action_note ? <div className="truncate text-xs text-[rgb(var(--color-text-400))]">{row.next_action_note}</div> : null}
          </div>
        ),
      },
      {
        title: t('custody.queue.columns.followUp', { defaultValue: 'Follow up' }),
        dataIndex: 'follow_up_on',
        kind: 'date',
        keep: 4,
        render: (_v: unknown, row: ICustodyQueueRow) =>
          row.follow_up_on ? (
            <span className={isFollowUpOverdue(row.follow_up_on, today) ? 'text-red-600 dark:text-red-400' : undefined}>
              {formatCalendarDate(row.follow_up_on, 'MMM d, yyyy')}
            </span>
          ) : (
            '-'
          ),
      },
      { title: t('custody.queue.columns.daysHeld', { defaultValue: 'Days held' }), dataIndex: 'days_held', kind: 'number', keep: 5, render: (v: unknown) => String(v ?? 0) },
      {
        title: t('custody.queue.columns.ticket', { defaultValue: 'Ticket' }),
        dataIndex: 'ticket_number',
        kind: 'identifier',
        keep: 6,
        render: (_v: unknown, row: ICustodyQueueRow) =>
          row.ticket_id ? (
            <button
              id={`custody-ticket-link-${row.custody_id}`}
              type="button"
              className="text-[rgb(var(--color-primary-600))] hover:underline"
              onClick={(e) => {
                e.stopPropagation();
                void crossFeature.openTicketDetailsDrawer({ ticketId: row.ticket_id! });
              }}
            >
              {row.ticket_number ?? t('custody.card.openTicket', { defaultValue: 'Open ticket' })}
            </button>
          ) : (
            '-'
          ),
      },
      ...(canUpdate
        ? [
            {
              title: t('custody.queue.columns.actions', { defaultValue: 'Actions' }),
              dataIndex: 'custody_id',
              kind: 'actions',
              keep: 'always',
              sortable: false,
              render: (_v: unknown, row: ICustodyQueueRow) => (
                <DropdownMenu>
                  <DropdownMenuTrigger asChild>
                    <Button
                      id={`custody-actions-menu-${row.custody_id}`}
                      variant="ghost"
                      className="h-control w-control p-0"
                      onClick={(e) => e.stopPropagation()}
                    >
                      <span className="sr-only">{t('custody.queue.openMenu', { defaultValue: 'Open menu' })}</span>
                      <MoreVertical className="h-4 w-4" />
                    </Button>
                  </DropdownMenuTrigger>
                  <DropdownMenuContent align="end">
                    {menuItems(row).map((item) => (
                      <DropdownMenuItem
                        key={item.kind}
                        id={`${item.kind}-custody-menu-item-${row.custody_id}`}
                        className={item.kind === 'return' ? 'text-red-600 focus:text-red-600' : undefined}
                        onClick={(e) => {
                          e.stopPropagation();
                          setAction({ kind: item.kind, row });
                        }}
                      >
                        {item.label}
                      </DropdownMenuItem>
                    ))}
                  </DropdownMenuContent>
                </DropdownMenu>
              ),
            } as ColumnDefinition<ICustodyQueueRow>,
          ]
        : []),
    ],
    [t, withVendor, purposes, parties, today, crossFeature, canUpdate, menuItems]
  );

  const tabLabels: Record<CustodyQueueTab, string> = {
    all_open: t('custody.queue.tabs.all_open', { defaultValue: 'All open' }),
    in_office: t('custody.queue.tabs.in_office', { defaultValue: 'In office' }),
    waiting_on_vendor: t('custody.queue.tabs.waiting_on_vendor', { defaultValue: 'Waiting on vendor' }),
    waiting_on_client: t('custody.queue.tabs.waiting_on_client', { defaultValue: 'Waiting on client' }),
    overdue: t('custody.queue.tabs.overdue', { defaultValue: 'Overdue' }),
  };

  const tabs = CUSTODY_QUEUE_TABS.map((id) => ({
    id,
    label: (
      <span className="inline-flex items-center gap-1.5">
        {tabLabels[id]}
        <span className="rounded-full bg-[rgb(var(--color-border-100))] px-1.5 text-xs">{data?.tabCounts?.[id] ?? 0}</span>
      </span>
    ),
    content: null,
  }));

  return (
    <ListPage id="custody-queue">
      <ListPageHeading title={t('custody.queue.title', { defaultValue: 'Equipment in custody' })} />

      <CustomTabs
        idPrefix="custody-queue-tabs"
        tabs={tabs}
        value={tab}
        onTabChange={(v) => {
          setTab(v as CustodyQueueTab);
          list.setPage(1);
        }}
      />

      <ListCard>
        <ListToolbarSurface>
          <ListFilterToolbar controller={list} />
        </ListToolbarSurface>
        <ListCardBody>
          {error ? (
            <div id="custody-queue-error" role="alert" className="rounded-md border border-red-300 bg-red-50 p-tile text-sm text-red-700 dark:bg-red-950 dark:text-red-300">
              {error instanceof Error ? error.message : String(error)}
            </div>
          ) : null}

          <DataTable
            id="custody-queue-table"
            data={data?.rows ?? []}
            columns={columns}
            pagination
            {...list.paging}
            totalItems={data?.total ?? 0}
            onRowClick={openAsset}
            manualSorting={false}
          />
          {isLoading ? null : (data?.rows?.length ?? 0) === 0 && !error ? (
            <p id="custody-queue-empty" className="text-sm text-[rgb(var(--color-text-400))]">
              {t('custody.queue.empty', { defaultValue: 'No equipment is in custody for this view.' })}
            </p>
          ) : null}
        </ListCardBody>
      </ListCard>

      {action ? (
        <CustodyStepDialog
          kind={action.kind}
          custody={action.row}
          onClose={() => setAction(null)}
          onDone={() => {
            setAction(null);
            void mutate();
          }}
        />
      ) : null}
    </ListPage>
  );
}

export default CustodyQueue;
