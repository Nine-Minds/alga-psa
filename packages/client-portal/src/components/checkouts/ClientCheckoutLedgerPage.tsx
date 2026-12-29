'use client';

/**
 * S40 (F067): read-only checkout ledger for client-scope portal users. No edit, check-in or other mutation
 * control exists here; the server action denies unless `asset-checkout` is on and the user is client scope.
 */

import { useEffect, useRef, useState } from 'react';
import type { ColumnDefinition } from '@alga-psa/types';
import { Badge } from '@alga-psa/ui/components/Badge';
import CustomSelect from '@alga-psa/ui/components/CustomSelect';
import { DataTable } from '@alga-psa/ui/components/DataTable';
import { Skeleton } from '@alga-psa/ui/components/Skeleton';
import { ClipboardList } from 'lucide-react';
import {
  listClientCheckoutLedger,
  type ClientCheckoutLedgerRow,
  type ClientCheckoutLedgerStatus,
  type ListClientCheckoutLedgerResponse,
} from '@alga-psa/client-portal/actions';
import { useTranslation, useFormatters } from '@alga-psa/ui/lib/i18n/client';
import { getErrorMessage, isActionMessageError, isActionPermissionError } from '@alga-psa/ui/lib/errorHandling';
import {
  ListCard,
  ListCardBody,
  ListPage,
  ListPageHeading,
  ListToolbarRow,
  ListToolbarSurface,
} from '@alga-psa/ui/components/ListToolbar';
import { useSetClientPortalHeader } from '../layout/ClientPortalPageContext';

type TranslateFn = ReturnType<typeof useTranslation>['t'];
type ItemKindFilter = ClientCheckoutLedgerRow['item_kind'] | 'all';
type StatusFilter = ClientCheckoutLedgerStatus | 'all';

const PAGE_SIZE = 10;

const isReturnedActionError = (
  value: unknown,
): value is { readonly actionError: string } | { readonly permissionError: string } =>
  isActionMessageError(value) || isActionPermissionError(value);

function itemKindLabel(kind: ClientCheckoutLedgerRow['item_kind'], t: TranslateFn) {
  switch (kind) {
    case 'asset':
      return t('checkouts.itemKinds.asset', 'Asset');
    case 'license':
      return t('checkouts.itemKinds.license', 'License seat');
    default:
      return t('checkouts.itemKinds.product', 'Product');
  }
}

function holderLabel(row: ClientCheckoutLedgerRow, t: TranslateFn) {
  if (row.holder_kind === 'user') return t('checkouts.holderProviderStaff', 'Provider staff');
  return row.holder_name || t('checkouts.notAvailable', 'N/A');
}

export function ClientCheckoutLedgerPage() {
  const { t } = useTranslation('client-portal');
  const { formatDate } = useFormatters();

  useSetClientPortalHeader({ title: t('checkouts.pageTitle', 'Checkouts') }, [t]);

  const [statusFilter, setStatusFilter] = useState<StatusFilter>('all');
  const [kindFilter, setKindFilter] = useState<ItemKindFilter>('all');
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(PAGE_SIZE);
  const [response, setResponse] = useState<ListClientCheckoutLedgerResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const requestIdRef = useRef(0);

  useEffect(() => {
    const id = ++requestIdRef.current;
    setLoading(true);
    void (async () => {
      try {
        const result = await listClientCheckoutLedger({
          page,
          limit: pageSize,
          ...(statusFilter !== 'all' ? { status: statusFilter } : {}),
          ...(kindFilter !== 'all' ? { item_kind: kindFilter } : {}),
        });
        if (requestIdRef.current !== id) return;
        if (isReturnedActionError(result)) {
          setError(getErrorMessage(result) || t('checkouts.loadError', 'Failed to load checkouts'));
          setResponse(null);
        } else {
          setError(null);
          setResponse(result);
        }
      } catch {
        if (requestIdRef.current === id) {
          setError(t('checkouts.loadError', 'Failed to load checkouts'));
        }
      } finally {
        if (requestIdRef.current === id) setLoading(false);
      }
    })();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [page, pageSize, statusFilter, kindFilter]);

  const formatDay = (value: string | null) => {
    if (!value) return '—';
    const date = new Date(value);
    return Number.isNaN(date.getTime())
      ? '—'
      : formatDate(date, { year: 'numeric', month: '2-digit', day: '2-digit' });
  };

  const columns: ColumnDefinition<ClientCheckoutLedgerRow>[] = [
    {
      title: t('checkouts.columns.item', 'Item'),
      dataIndex: 'item_name',
      width: '220px',
      minWidth: '160px',
      sortable: false,
      render: (_: unknown, row) => (
        <div className="min-w-0">
          <div className="font-medium">{row.item_name || t('checkouts.unknownItem', 'Unknown item')}</div>
          {row.item_identifier ? (
            <div className="text-xs text-[rgb(var(--color-text-600))]">{row.item_identifier}</div>
          ) : null}
        </div>
      ),
    },
    {
      title: t('checkouts.columns.kind', 'Type'),
      dataIndex: 'item_kind',
      keep: 5,
      sortable: false,
      render: (_: unknown, row) => itemKindLabel(row.item_kind, t),
    },
    {
      title: t('checkouts.columns.quantity', 'Qty'),
      dataIndex: 'quantity',
      keep: 4,
      width: '72px',
      minWidth: '64px',
      sortable: false,
    },
    {
      title: t('checkouts.columns.heldBy', 'Held by'),
      dataIndex: 'holder_name',
      keep: 3,
      sortable: false,
      render: (_: unknown, row) => holderLabel(row, t),
    },
    {
      title: t('checkouts.columns.checkedOut', 'Checked out'),
      dataIndex: 'checked_out_at',
      keep: 6,
      sortable: false,
      render: (value: string | null) => formatDay(value),
    },
    {
      title: t('checkouts.columns.expectedBack', 'Expected back'),
      dataIndex: 'expected_checkin_at',
      keep: 2,
      sortable: false,
      render: (value: string | null) => formatDay(value),
    },
    {
      title: t('checkouts.columns.checkedIn', 'Returned'),
      dataIndex: 'checked_in_at',
      keep: 7,
      sortable: false,
      render: (value: string | null) => formatDay(value),
    },
    {
      title: t('checkouts.columns.status', 'Status'),
      dataIndex: 'state',
      keep: 1,
      // Room for the state badge and the acceptance badge side by side; the table does not wrap cells.
      width: '240px',
      minWidth: '220px',
      sortable: false,
      render: (_: unknown, row) => (
        <div className="flex flex-wrap items-center gap-1">
          {row.is_overdue ? (
            <Badge variant="error">{t('checkouts.status.overdue', 'Overdue')}</Badge>
          ) : row.state === 'open' ? (
            <Badge variant="warning">{t('checkouts.status.open', 'Open')}</Badge>
          ) : (
            <Badge variant="success">{t('checkouts.status.closed', 'Closed')}</Badge>
          )}
          {row.acceptance_state !== 'not_required' ? (
            <Badge variant="outline">{t(`checkouts.acceptance.${row.acceptance_state}`, row.acceptance_state)}</Badge>
          ) : null}
        </div>
      ),
    },
  ];

  const rows = response?.checkouts ?? [];
  const total = response?.total ?? 0;
  const filtered = statusFilter !== 'all' || kindFilter !== 'all';
  const showEmptyState = !loading && !error && rows.length === 0;

  return (
    <ListPage edge="shell" id="client-checkout-ledger">
      <ListPageHeading
        title={t('nav.checkouts', { defaultValue: 'Checkouts' })}
      />
      <ListCard>
        <ListToolbarSurface>
          <ListToolbarRow>
            <CustomSelect
              id="checkouts-status-filter"
              data-automation-id="checkouts-status-filter"
              value={statusFilter}
              onValueChange={(v) => {
                setStatusFilter(v as StatusFilter);
                setPage(1);
              }}
              options={[
                { value: 'all', label: t('checkouts.filters.allStatuses', 'All statuses') },
                { value: 'open', label: t('checkouts.status.open', 'Open') },
                { value: 'overdue', label: t('checkouts.status.overdue', 'Overdue') },
                { value: 'closed', label: t('checkouts.status.closed', 'Closed') },
              ]}
            />
            <CustomSelect
              id="checkouts-kind-filter"
              data-automation-id="checkouts-kind-filter"
              value={kindFilter}
              onValueChange={(v) => {
                setKindFilter(v as ItemKindFilter);
                setPage(1);
              }}
              options={[
                { value: 'all', label: t('checkouts.filters.allKinds', 'All types') },
                { value: 'asset', label: t('checkouts.itemKinds.asset', 'Asset') },
                { value: 'license', label: t('checkouts.itemKinds.license', 'License seat') },
                { value: 'product', label: t('checkouts.itemKinds.product', 'Product') },
              ]}
            />
          </ListToolbarRow>
        </ListToolbarSurface>
        <ListCardBody>
          {error ? (
            <div className="p-card text-center text-sm text-[rgb(var(--color-text-600))]" role="alert">
              {error}
            </div>
          ) : loading && !response ? (
            <div className="space-y-head" data-automation-id="checkouts-loading">
              {Array.from({ length: 5 }).map((_, i) => (
                <Skeleton key={i} className="h-10 w-full" />
              ))}
            </div>
          ) : showEmptyState ? (
            <div className="p-card text-center" data-automation-id="checkouts-empty">
              <ClipboardList className="mx-auto mb-head h-12 w-12 text-[rgb(var(--color-text-400))]" />
              <div className="text-base font-medium text-[rgb(var(--color-text-900))]">
                {filtered
                  ? t('checkouts.empty.filteredTitle', 'No checkouts match these filters')
                  : t('checkouts.empty.title', 'No checkouts yet')}
              </div>
              <p className="mt-label text-sm text-[rgb(var(--color-text-600))]">
                {t('checkouts.empty.body', 'Equipment, licenses and products lent to your organization will appear here.')}
              </p>
            </div>
          ) : (
            <DataTable
              id="client-portal-checkouts-table"
              data={rows}
              columns={columns}
              pagination
              currentPage={page}
              onPageChange={setPage}
              pageSize={pageSize}
              onItemsPerPageChange={(size) => {
                setPageSize(size);
                setPage(1);
              }}
              totalItems={total}
              manualSorting={true}
            />
          )}
        </ListCardBody>
      </ListCard>
    </ListPage>
  );
}

export default ClientCheckoutLedgerPage;
