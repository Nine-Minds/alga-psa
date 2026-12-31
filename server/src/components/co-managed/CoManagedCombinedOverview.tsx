'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import Link from 'next/link';
import { Alert, AlertDescription } from '@alga-psa/ui/components/Alert';
import { Button } from '@alga-psa/ui/components/Button';
import { DataTable } from '@alga-psa/ui/components/DataTable';
import { BentoStat } from '@alga-psa/ui/components/bento';
import { Badge } from '@alga-psa/ui/components/Badge';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import type { ColumnDefinition } from '@alga-psa/types';
import { getCoManagedCombinedOverviewAction } from '@/lib/actions/coManagedSeatActions';
import { CoManagedClientsEmpty } from './CoManagedClientsEmpty';

type Page = Awaited<ReturnType<typeof getCoManagedCombinedOverviewAction>>;
type Row = Page['rows'][number];
const PAGE_SIZE = 20;

/**
 * The overview's table when the seat shape is open: workspace and seat arrangements in one list, with
 * the pool's totals beside it. Client name and link, never an id. It replaces the workspace-only table
 * and its pool line; with the seat capability closed the overview renders the original instead.
 */
export default function CoManagedCombinedOverview({ search, admitted, showPool = true, onClearSearch }: {
  search: string; admitted: boolean;
  onClearSearch?: () => void;
  /** False when the page already shows the pool (the purchase panel): the totals are not repeated above the table. */
  showPool?: boolean;
}) {
  const { t } = useTranslation('msp/licensing');
  const [page, setPage] = useState(1);
  const [result, setResult] = useState<Page | null>(null);
  const [error, setError] = useState(false);
  const generation = useRef(0);

  useEffect(() => { setPage(1); }, [search]);
  useEffect(() => {
    const current = ++generation.current;
    void getCoManagedCombinedOverviewAction({ search, page, pageSize: PAGE_SIZE }).then(
      (next) => { if (generation.current === current) { setResult(next); setError(false); } },
      () => { if (generation.current === current) { setResult(null); setError(true); } },
    );
    return () => { generation.current += 1; };
  }, [search, page]);

  const hrefFor = useCallback((row: Row) => `/msp/clients/${encodeURIComponent(row.clientId)}?tab=co-managed${row.relationshipId
    ? `&relationshipId=${encodeURIComponent(row.relationshipId)}` : ''}`, []);
  const name = (row: Row) => row.clientName ?? t('coManaged.overview.unnamed', { defaultValue: 'Client' });

  const columns: ColumnDefinition<Row>[] = [
    { title: t('coManaged.overview.client', { defaultValue: 'Client' }), dataIndex: 'clientName', kind: 'name', sortable: false,
      render: (_value, row) => admitted
        ? <Link id={`co-managed-overview-client-${row.key}`} className="font-semibold text-[rgb(var(--color-primary-700))] hover:underline" href={hrefFor(row)}>{name(row)}</Link>
        : <span className="font-semibold">{name(row)}</span> },
    { title: t('coManaged.overview.accessType', { defaultValue: 'Access type' }), dataIndex: 'shape', kind: 'status', keep: 2, sortable: false,
      render: (_value, row) => <span className="inline-flex items-center gap-toolbar">
        {row.shape === 'seat'
          ? t('coManaged.seat.chooser.seat', { defaultValue: 'Seat' })
          : t('coManaged.seat.chooser.workspace', { defaultValue: 'Workspace' })}
        {row.trial && <Badge variant="info" size="sm">{t('coManaged.overview.trialBadge', { defaultValue: 'Free trial' })}</Badge>}
      </span> },
    { title: t('coManaged.overview.state', { defaultValue: 'State' }), dataIndex: 'state', kind: 'status', keep: 1, sortable: false,
      render: (_value, row) => row.shape === 'seat'
        ? t(`coManaged.seat.states.${row.state}`, { defaultValue: row.state })
        : t(`coManaged.provisioning.states.${row.state}`, { defaultValue: row.state }) },
    { title: t('coManaged.overview.seatsUsed', { defaultValue: 'Seats used' }), dataIndex: 'usedSeats', kind: 'number', keep: 3, sortable: false,
      render: (_value, row) => row.usedSeats ?? '—' },
    { title: t('coManaged.overview.seatsAllocated', { defaultValue: 'Seats allocated' }), dataIndex: 'seats', kind: 'number', keep: 4, sortable: false,
      render: (_value, row) => row.trial
        ? t('coManaged.overview.trialSeats', { total: row.seats, defaultValue: '{{total}} (trial)' })
        : row.seats },
    { title: t('coManaged.overview.actions', { defaultValue: 'Actions' }), dataIndex: 'key', kind: 'actions', id: 'actions', sortable: false,
      render: (_value, row) => admitted ? <Button id={`co-managed-overview-manage-${row.key}`} variant="outline" size="xs" className="!inline-flex items-center" asChild>
        <Link href={hrefFor(row)}>{t('coManaged.client.viewDetails', { defaultValue: 'View details' })}</Link></Button> : null },
  ];

  return (
    <div id="co-managed-combined-overview" className="space-y-head">
      {result && showPool && (
        <div id="co-managed-overview-pool" className="flex flex-wrap gap-block">
          <BentoStat value={result.pool.purchased} label={t('coManaged.capacity', { defaultValue: 'Purchased' })} />
          <BentoStat value={result.pool.allocated} label={t('coManaged.allocated', { defaultValue: 'Allocated to clients' })} />
          <BentoStat value={result.pool.available} label={t('coManaged.available', { defaultValue: 'Available' })} />
        </div>
      )}
      {error && <Alert variant="destructive"><AlertDescription id="co-managed-overview-error">
        {t('coManaged.overview.loadError', { defaultValue: 'Could not load co-managed clients.' })}</AlertDescription></Alert>}
      {!result && !error && <p role="status">{t('coManaged.loading')}</p>}
      {result && result.rows.length === 0 && <CoManagedClientsEmpty search={search} onClearSearch={onClearSearch} />}
      {result && result.rows.some(row => row.trial) && <p id="co-managed-overview-trial-note" className="text-xs text-[rgb(var(--color-text-500))]">
        {t('coManaged.overview.trialNote', { defaultValue: 'Free-trial seats are not taken from your purchased seat pool.' })}</p>}
      {result && result.rows.length > 0 && <DataTable id="co-managed-client-overview" data={result.rows} columns={columns}
        pagination currentPage={page} onPageChange={setPage} pageSize={PAGE_SIZE} totalItems={result.totalCount} />}
    </div>
  );
}
