'use client';

import React, { useCallback, useMemo, useState } from 'react';
import Link from 'next/link';
import useSWR from 'swr';
import { toast } from 'react-hot-toast';
import { Download } from 'lucide-react';
import type { ColumnDefinition, CheckoutHolderKind, CheckoutItemKind } from '@alga-psa/types';
import { Badge } from '@alga-psa/ui/components/Badge';
import { Button } from '@alga-psa/ui/components/Button';
import { ClientPicker } from '@alga-psa/ui/components/ClientPicker';
import CustomSelect, { type SelectOption } from '@alga-psa/ui/components/CustomSelect';
import { DataTable } from '@alga-psa/ui/components/DataTable';
import { DatePicker } from '@alga-psa/ui/components/DatePicker';
import {
  ListCard,
  ListCardBody,
  ListPage,
  ListPageHeading,
  ListToolbarRow,
  ListToolbarSurface,
} from '@alga-psa/ui/components/ListToolbar';
import { downloadCsv } from '@alga-psa/ui/lib/csv';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { unwrapAssetActionResult } from '../../actions/assetActionErrors';
import { exportCheckoutLedger, listCheckoutLedger } from '../../actions/checkoutLedgerActions';
import type { CheckoutLedgerQuery, CheckoutLedgerRow, CheckoutLedgerSortColumn } from '../../lib/checkoutLedger';
import { buildCheckoutLedgerCsv, type CheckoutLedgerCsvLabels } from '../../lib/checkoutLedgerCsv';
import { CheckoutHolderChip } from './CheckoutHolderChip';
import {
  acceptanceBadgeVariant,
  acceptanceStateLabel,
  checkoutSourceLabel,
  DEFAULT_CHECKOUT_HOLDER_KINDS,
  formatCheckoutInstant,
  formatExpectedCheckinDate,
  holderKindLabel,
} from './checkoutUiUtils';

const ALL = 'all';
const DEFAULT_PAGE_SIZE = 25;
const ITEM_KINDS: readonly CheckoutItemKind[] = ['asset', 'license', 'product'];
const STATUS_FILTERS = ['open', 'overdue', 'closed'] as const;
const ACCEPTANCE_FILTERS = ['not_required', 'pending', 'accepted', 'declined'] as const;
const SORTABLE: readonly string[] = ['checked_out_at', 'expected_checkin_at', 'checked_in_at', 'acceptance_state', 'source'];

/** A local calendar date as `YYYY-MM-DD` (the ledger filters on whole days). */
function toDateOnly(date: Date | undefined): string | undefined {
  if (!date) return undefined;
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

/** Assets → Checkouts: the filterable checkout ledger with a names-only CSV export (F068 / F069). */
export function CheckoutLedger() {
  const { t } = useTranslation('msp/assets');
  const { t: tc } = useTranslation('common');

  const [itemKind, setItemKind] = useState<string>(ALL);
  const [holderKind, setHolderKind] = useState<string>(ALL);
  const [status, setStatus] = useState<string>(ALL);
  const [acceptance, setAcceptance] = useState<string>(ALL);
  const [clientId, setClientId] = useState<string | null>(null);
  const [clientFilterState, setClientFilterState] = useState<'all' | 'active' | 'inactive'>('all');
  const [clientTypeFilter, setClientTypeFilter] = useState<'all' | 'company' | 'individual'>('all');
  const [from, setFrom] = useState<Date | undefined>(undefined);
  const [to, setTo] = useState<Date | undefined>(undefined);
  const [sortBy, setSortBy] = useState<CheckoutLedgerSortColumn>('checked_out_at');
  const [sortDir, setSortDir] = useState<'asc' | 'desc'>('desc');
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(DEFAULT_PAGE_SIZE);
  const [isExporting, setIsExporting] = useState(false);

  const query = useMemo<CheckoutLedgerQuery>(() => ({
    item_kind: itemKind === ALL ? undefined : (itemKind as CheckoutItemKind),
    holder_kind: holderKind === ALL ? undefined : (holderKind as CheckoutHolderKind),
    client_id: clientId ?? undefined,
    status: status === ALL ? undefined : (status as (typeof STATUS_FILTERS)[number]),
    acceptance: acceptance === ALL ? undefined : (acceptance as (typeof ACCEPTANCE_FILTERS)[number]),
    from: toDateOnly(from),
    to: toDateOnly(to),
  }), [itemKind, holderKind, clientId, status, acceptance, from, to]);

  const { data, error, isLoading } = useSWR(
    ['checkout-ledger', query, sortBy, sortDir, page, pageSize],
    async () => unwrapAssetActionResult(await listCheckoutLedger({ ...query, sort_by: sortBy, sort_dir: sortDir, page, limit: pageSize })),
  );

  const filtersActive = Boolean(
    query.item_kind || query.holder_kind || query.client_id || query.status || query.acceptance || query.from || query.to,
  );

  const itemKindLabel = useCallback(
    (kind: CheckoutItemKind) => t(`checkoutLedger.itemKinds.${kind}`, { defaultValue: kind }),
    [t],
  );
  const statusLabel = useCallback(
    (state: string, isOverdue: boolean) => {
      if (state === 'requested') return t('assetCheckouts.badges.requested', { defaultValue: 'Requested' });
      if (state === 'rejected') return t('assetCheckouts.badges.rejected', { defaultValue: 'Rejected' });
      if (state === 'closed') return t('checkoutLedger.statuses.closed', { defaultValue: 'Closed' });
      return isOverdue
        ? t('checkoutLedger.statuses.overdue', { defaultValue: 'Overdue' })
        : t('checkoutLedger.statuses.open', { defaultValue: 'Open' });
    },
    [t],
  );

  const withAll = (label: string, options: SelectOption[]): SelectOption[] => [{ value: ALL, label }, ...options];

  const itemKindOptions = useMemo(
    () => withAll(
      t('checkoutLedger.filters.allItemKinds', { defaultValue: 'All item kinds' }),
      ITEM_KINDS.map((kind) => ({ value: kind, label: itemKindLabel(kind) })),
    ),
    [t, itemKindLabel],
  );
  const holderKindOptions = useMemo(
    () => withAll(
      t('checkoutLedger.filters.allHolderKinds', { defaultValue: 'All holder kinds' }),
      DEFAULT_CHECKOUT_HOLDER_KINDS.map((kind) => ({ value: kind, label: holderKindLabel(t, kind) })),
    ),
    [t],
  );
  const statusOptions = useMemo(
    () => withAll(
      t('checkoutLedger.filters.allStatuses', { defaultValue: 'All statuses' }),
      STATUS_FILTERS.map((value) => ({
        value,
        label: t(`checkoutLedger.statuses.${value}`, { defaultValue: value }),
      })),
    ),
    [t],
  );
  const acceptanceOptions = useMemo(
    () => withAll(
      t('checkoutLedger.filters.allAcceptance', { defaultValue: 'All acceptance states' }),
      ACCEPTANCE_FILTERS.map((value) => ({ value, label: acceptanceStateLabel(t, value) })),
    ),
    [t],
  );

  const resetPage = () => setPage(1);
  const clearFilters = () => {
    setItemKind(ALL);
    setHolderKind(ALL);
    setStatus(ALL);
    setAcceptance(ALL);
    setClientId(null);
    setFrom(undefined);
    setTo(undefined);
    resetPage();
  };

  const columns = useMemo<ColumnDefinition<CheckoutLedgerRow>[]>(() => [
    {
      title: t('checkoutLedger.columns.item', { defaultValue: 'Item' }),
      dataIndex: 'item_name',
      sortable: false,
      render: (_v: unknown, row: CheckoutLedgerRow) => {
        const name = row.item_name ?? itemKindLabel(row.item_kind);
        const href = row.item_kind === 'asset'
          ? `/msp/assets/${row.item_id}`
          : row.item_kind === 'license'
            ? `/msp/assets/licenses/${row.item_id}`
            : null;
        return (
          <div className="min-w-0">
            {href ? (
              <Link
                id={`checkout-ledger-item-${row.checkout_id}`}
                href={href}
                className="truncate font-medium text-[rgb(var(--color-primary-600))] hover:underline"
                onClick={(event) => event.stopPropagation()}
              >
                {name}
              </Link>
            ) : (
              <span id={`checkout-ledger-item-${row.checkout_id}`} className="truncate font-medium text-[rgb(var(--color-text-900))]">
                {name}
              </span>
            )}
            <div className="truncate text-xs text-[rgb(var(--color-text-500))]">
              {itemKindLabel(row.item_kind)}
              {row.quantity > 1 ? ` ${t('checkoutLedger.quantity', { quantity: row.quantity, defaultValue: '× {{quantity}}' })}` : ''}
            </div>
          </div>
        );
      },
    },
    {
      title: t('checkoutLedger.columns.holder', { defaultValue: 'Holder' }),
      dataIndex: 'holder_name',
      keep: 1,
      sortable: false,
      render: (_v: unknown, row: CheckoutLedgerRow) => (
        <div onClick={(event) => event.stopPropagation()}>
          <CheckoutHolderChip
            id={`checkout-ledger-holder-${row.checkout_id}`}
            holderKind={row.holder_kind}
            holderId={row.holder_id}
            holderName={row.holder_name}
            holderClientId={row.holder_client_id}
          />
        </div>
      ),
    },
    {
      title: t('checkoutLedger.columns.client', { defaultValue: 'Client' }),
      dataIndex: 'client_name',
      keep: 3,
      sortable: false,
      render: (_v: unknown, row: CheckoutLedgerRow) => row.client_name ?? '',
    },
    {
      title: t('checkoutLedger.columns.checkedOut', { defaultValue: 'Checked out' }),
      dataIndex: 'checked_out_at',
      kind: 'date',
      keep: 4,
      render: (_v: unknown, row: CheckoutLedgerRow) => (
        <div className="min-w-0">
          <div>{formatCheckoutInstant(row.checked_out_at) ?? ''}</div>
          {row.checked_out_by_name ? (
            <div className="truncate text-xs text-[rgb(var(--color-text-500))]">
              {t('assetCheckouts.panel.byActor', { name: row.checked_out_by_name, defaultValue: 'by {{name}}' })}
            </div>
          ) : null}
        </div>
      ),
    },
    {
      title: t('checkoutLedger.columns.due', { defaultValue: 'Due' }),
      dataIndex: 'expected_checkin_at',
      kind: 'date',
      keep: 2,
      render: (_v: unknown, row: CheckoutLedgerRow) => (
        <div className="flex flex-wrap items-center gap-2">
          <span>{formatExpectedCheckinDate(row.expected_checkin_at) ?? ''}</span>
          {row.is_overdue ? (
            <Badge id={`checkout-ledger-overdue-${row.checkout_id}`} variant="error">
              {t('assetCheckouts.badges.overdue', { defaultValue: 'Overdue' })}
            </Badge>
          ) : null}
        </div>
      ),
    },
    {
      title: t('checkoutLedger.columns.checkedIn', { defaultValue: 'Checked in' }),
      dataIndex: 'checked_in_at',
      kind: 'date',
      keep: 5,
      render: (_v: unknown, row: CheckoutLedgerRow) =>
        row.state === 'requested' || row.state === 'rejected' ? (
          <Badge id={`checkout-ledger-state-${row.checkout_id}`} variant={row.state === 'rejected' ? 'error' : 'warning'}>
            {statusLabel(row.state, false)}
          </Badge>
        ) : (
          formatCheckoutInstant(row.checked_in_at) ?? ''
        ),
    },
    {
      title: t('checkoutLedger.columns.acceptance', { defaultValue: 'Acceptance' }),
      dataIndex: 'acceptance_state',
      kind: 'status',
      keep: 6,
      render: (_v: unknown, row: CheckoutLedgerRow) => {
        const variant = acceptanceBadgeVariant(row.acceptance_state);
        return variant ? (
          <Badge id={`checkout-ledger-acceptance-${row.checkout_id}`} variant={variant}>
            {acceptanceStateLabel(t, row.acceptance_state)}
          </Badge>
        ) : null;
      },
    },
    {
      title: t('checkoutLedger.columns.source', { defaultValue: 'Source' }),
      dataIndex: 'source',
      keep: 8,
      render: (_v: unknown, row: CheckoutLedgerRow) => checkoutSourceLabel(t, row.source),
    },
    {
      title: t('checkoutLedger.columns.note', { defaultValue: 'Note' }),
      dataIndex: 'checkout_note',
      keep: 7,
      sortable: false,
      render: (_v: unknown, row: CheckoutLedgerRow) => (
        <span className="line-clamp-2 text-sm text-[rgb(var(--color-text-700))]">{row.checkout_note ?? ''}</span>
      ),
    },
  ], [t, itemKindLabel, statusLabel]);

  const csvLabels = useMemo<CheckoutLedgerCsvLabels>(() => ({
    headers: {
      item: t('checkoutLedger.columns.item', { defaultValue: 'Item' }),
      itemKind: t('checkoutLedger.filters.itemKind', { defaultValue: 'Item kind' }),
      quantity: t('checkoutLedger.columns.quantity', { defaultValue: 'Quantity' }),
      holder: t('checkoutLedger.columns.holder', { defaultValue: 'Holder' }),
      holderKind: t('checkoutLedger.filters.holderKind', { defaultValue: 'Holder kind' }),
      client: t('checkoutLedger.columns.client', { defaultValue: 'Client' }),
      checkedOut: t('checkoutLedger.columns.checkedOut', { defaultValue: 'Checked out' }),
      checkedOutBy: t('checkoutLedger.columns.checkedOutBy', { defaultValue: 'Checked out by' }),
      due: t('checkoutLedger.columns.due', { defaultValue: 'Due' }),
      checkedIn: t('checkoutLedger.columns.checkedIn', { defaultValue: 'Checked in' }),
      status: t('checkoutLedger.filters.status', { defaultValue: 'Status' }),
      acceptance: t('checkoutLedger.columns.acceptance', { defaultValue: 'Acceptance' }),
      source: t('checkoutLedger.columns.source', { defaultValue: 'Source' }),
      note: t('checkoutLedger.columns.note', { defaultValue: 'Note' }),
    },
    itemKind: itemKindLabel,
    holderKind: (kind) => holderKindLabel(t, kind),
    status: (state, isOverdue) => statusLabel(state, isOverdue),
    acceptance: (state) => acceptanceStateLabel(t, state),
    source: (source) => checkoutSourceLabel(t, source),
  }), [t, itemKindLabel, statusLabel]);

  const handleExport = async () => {
    setIsExporting(true);
    try {
      const result = unwrapAssetActionResult(await exportCheckoutLedger(query));
      downloadCsv(buildCheckoutLedgerCsv(result.rows, csvLabels));
      if (result.truncated) {
        toast(t('checkoutLedger.exportTruncated', {
          cap: result.cap,
          total: result.total,
          defaultValue: 'Only the first {{cap}} of {{total}} checkouts were exported. Narrow the filters to export the rest.',
        }));
      }
    } catch (err) {
      toast.error(err instanceof Error && err.message
        ? err.message
        : t('checkoutLedger.exportFailed', { defaultValue: 'Unable to export the checkout ledger.' }));
    } finally {
      setIsExporting(false);
    }
  };

  const rows = data?.rows ?? [];
  const exportLabel = tc('actions.exportCsv', { defaultValue: 'Export CSV' });

  return (
    <ListPage id="checkout-ledger-page">
      <ListPageHeading
        title={t('checkoutLedger.title', { defaultValue: 'Checkouts' })}
        actions={
          <Button
            id="checkout-ledger-export"
            variant="outline"
            onClick={handleExport}
            disabled={isExporting || isLoading || Boolean(error)}
            label={exportLabel}
          >
            <Download className="mr-2 h-4 w-4" />
            {exportLabel}
          </Button>
        }
      />

      <ListCard>
        <ListToolbarSurface>
          <ListToolbarRow className="items-end">
            <CustomSelect
              id="checkout-ledger-filter-item-kind"
              label={t('checkoutLedger.filters.itemKind', { defaultValue: 'Item kind' })}
              options={itemKindOptions}
              value={itemKind}
              onValueChange={(value) => { setItemKind(value); resetPage(); }}
            />
            <CustomSelect
              id="checkout-ledger-filter-holder-kind"
              label={t('checkoutLedger.filters.holderKind', { defaultValue: 'Holder kind' })}
              options={holderKindOptions}
              value={holderKind}
              onValueChange={(value) => { setHolderKind(value); resetPage(); }}
            />
            <div className="flex flex-col gap-label">
              <span className="text-sm font-medium text-[rgb(var(--color-text-700))]">
                {t('checkoutLedger.filters.client', { defaultValue: 'Client' })}
              </span>
              <ClientPicker
                id="checkout-ledger-filter-client"
                selectedClientId={clientId}
                onSelect={(id) => { setClientId(id); resetPage(); }}
                filterState={clientFilterState}
                onFilterStateChange={setClientFilterState}
                clientTypeFilter={clientTypeFilter}
                onClientTypeFilterChange={setClientTypeFilter}
                placeholder={t('checkoutLedger.filters.allClients', { defaultValue: 'All clients' })}
                fitContent
                triggerVariant="ghost"
                triggerSize="sm"
              />
            </div>
            <CustomSelect
              id="checkout-ledger-filter-status"
              label={t('checkoutLedger.filters.status', { defaultValue: 'Status' })}
              options={statusOptions}
              value={status}
              onValueChange={(value) => { setStatus(value); resetPage(); }}
            />
            <CustomSelect
              id="checkout-ledger-filter-acceptance"
              label={t('checkoutLedger.filters.acceptance', { defaultValue: 'Acceptance' })}
              options={acceptanceOptions}
              value={acceptance}
              onValueChange={(value) => { setAcceptance(value); resetPage(); }}
            />
            <div className="flex flex-col gap-label">
              <span className="text-sm font-medium text-[rgb(var(--color-text-700))]">
                {t('checkoutLedger.filters.from', { defaultValue: 'Checked out from' })}
              </span>
              <DatePicker
                id="checkout-ledger-filter-from"
                value={from}
                onChange={(date) => { setFrom(date); resetPage(); }}
                clearable
              />
            </div>
            <div className="flex flex-col gap-label">
              <span className="text-sm font-medium text-[rgb(var(--color-text-700))]">
                {t('checkoutLedger.filters.to', { defaultValue: 'Checked out to' })}
              </span>
              <DatePicker
                id="checkout-ledger-filter-to"
                value={to}
                onChange={(date) => { setTo(date); resetPage(); }}
                clearable
              />
            </div>
            {filtersActive ? (
              <Button id="checkout-ledger-clear-filters" variant="ghost" size="sm" onClick={clearFilters}>
                {t('checkoutLedger.filters.clear', { defaultValue: 'Clear filters' })}
              </Button>
            ) : null}
          </ListToolbarRow>
        </ListToolbarSurface>
        <ListCardBody>
          {error ? (
            <p id="checkout-ledger-error" role="alert" className="text-sm text-[rgb(var(--badge-error-text))]">
              {error instanceof Error && error.message
                ? error.message
                : t('checkoutLedger.loadError', { defaultValue: 'Unable to load the checkout ledger.' })}
            </p>
          ) : null}

          {isLoading ? (
            <p id="checkout-ledger-loading" className="text-sm text-[rgb(var(--color-text-500))]">
              {t('checkoutLedger.loading', { defaultValue: 'Loading checkouts…' })}
            </p>
          ) : null}

          <DataTable
            id="checkout-ledger-table"
            data={rows}
            columns={columns}
            pagination
            currentPage={page}
            pageSize={pageSize}
            totalItems={data?.total ?? 0}
            onPageChange={setPage}
            onItemsPerPageChange={(size) => { setPageSize(size); setPage(1); }}
            manualSorting
            sortBy={sortBy}
            sortDirection={sortDir}
            onSortChange={(column, direction) => {
              if (!SORTABLE.includes(column)) return;
              setSortBy(column as CheckoutLedgerSortColumn);
              setSortDir(direction);
              setPage(1);
            }}
          />
          {!isLoading && !error && rows.length === 0 ? (
            <p id="checkout-ledger-empty" className="text-sm text-[rgb(var(--color-text-500))]">
              {filtersActive
                ? t('checkoutLedger.emptyFiltered', { defaultValue: 'No checkouts match these filters.' })
                : t('checkoutLedger.empty', { defaultValue: 'No checkouts have been recorded yet.' })}
            </p>
          ) : null}
        </ListCardBody>
      </ListCard>
    </ListPage>
  );
}

export default CheckoutLedger;
