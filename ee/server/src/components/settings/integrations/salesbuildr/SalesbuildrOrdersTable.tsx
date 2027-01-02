'use client';

import React, { useEffect, useState } from 'react';
import Link from 'next/link';
import type { ColumnDefinition } from '@alga-psa/types';
import type { SalesbuildrInboundStatus } from '@alga-psa/ee-salesbuildr/lib/contracts';
import type { SalesbuildrOrderRow } from '@alga-psa/ee-salesbuildr/lib/inbound';
import { Alert, AlertDescription } from '@alga-psa/ui/components/Alert';
import { Badge, type BadgeVariant } from '@alga-psa/ui/components/Badge';
import { Button } from '@alga-psa/ui/components/Button';
import { DataTable } from '@alga-psa/ui/components/DataTable';
import { Label } from '@alga-psa/ui/components/Label';
import { SettingsSection } from '@alga-psa/ui/components/SettingsSection';
import { Switch } from '@alga-psa/ui/components/Switch';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import {
  ignoreSalesbuildrOrder,
  listSalesbuildrOrders,
  retrySalesbuildrOrder,
  type SalesbuildrStatus,
} from '../../../../lib/actions/integrations/salesbuildrActions';

const PAGE_SIZE = 10;

const STATUS_VARIANT: Record<SalesbuildrInboundStatus, BadgeVariant> = {
  pending_fetch: 'secondary', pending_apply: 'secondary', imported: 'success', attention: 'warning', failed: 'error', ignored: 'outline',
};

interface Props {
  summary: NonNullable<SalesbuildrStatus['orders']>;
  /** Changes when a run finishes, so the open page is read again. */
  refreshKey: string;
  describeError: (result: { error: string; detail?: string }) => string;
  formatTime: (value: string) => string;
  onChanged: () => Promise<void>;
  onRunRequested: () => Promise<void>;
}

/** Orders heard of from Salesbuildr: what each became in AlgaPSA, or why it did not. */
export function SalesbuildrOrdersTable({ summary, refreshKey, describeError, formatTime, onChanged, onRunRequested }: Props): React.JSX.Element {
  const { t } = useTranslation('msp/integrations');
  const [attentionOnly, setAttentionOnly] = useState(false);
  const [page, setPage] = useState(1);
  const [reload, setReload] = useState(0);
  const [data, setData] = useState<{ rows: SalesbuildrOrderRow[]; total: number } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let current = true;
    listSalesbuildrOrders({ attentionOnly, page, pageSize: PAGE_SIZE })
      .then((result) => {
        if (!current) return;
        if (result.success === false) setError(describeError(result));
        else setData(result.data);
      })
      .catch(() => { if (current) setError(t('integrations.salesbuildr.errors.internal')); });
    return () => { current = false; };
  }, [attentionOnly, page, reload, refreshKey, describeError, t]);

  async function decide(row: SalesbuildrOrderRow, decision: 'retry' | 'ignore') {
    setBusy(true);
    setError(null);
    try {
      const input = { externalId: row.externalId };
      const result = decision === 'retry' ? await retrySalesbuildrOrder(input) : await ignoreSalesbuildrOrder(input);
      if (result.success === false) {
        setError(result.error === 'not_found' ? t('integrations.salesbuildr.orders.notWaiting') : describeError(result));
      } else {
        await (decision === 'retry' ? onRunRequested() : onChanged());
      }
      setReload((value) => value + 1);
    } catch {
      setError(t('integrations.salesbuildr.errors.internal'));
    } finally {
      setBusy(false);
    }
  }

  const outcome = ({ result }: SalesbuildrOrderRow): React.ReactNode => {
    if (!result) return null;
    const links = [
      result.quote_id && { key: 'quote', href: `/msp/billing?tab=quotes&quoteId=${result.quote_id}`, label: t('integrations.salesbuildr.orders.result.quote', { number: result.quote_number ?? '' }) },
      result.contract_id && { key: 'contract', href: `/msp/billing?tab=client-contracts&contractId=${result.contract_id}`, label: t('integrations.salesbuildr.orders.result.contract') },
      result.so_id && { key: 'sales-order', href: '/msp/inventory/sales-orders', label: t('integrations.salesbuildr.orders.result.salesOrder', { number: result.so_number ?? '' }) },
      result.ticket_id && { key: 'ticket', href: `/msp/tickets/${result.ticket_id}`, label: t('integrations.salesbuildr.orders.result.ticket', { number: result.ticket_number ?? '' }) },
      result.opportunity_id && { key: 'opportunity', href: `/msp/opportunities/${result.opportunity_id}`, label: t('integrations.salesbuildr.orders.result.opportunity') },
    ].filter((entry): entry is { key: string; href: string; label: string } => Boolean(entry));
    const notes = [
      ...(result.open_lines ? [t('integrations.salesbuildr.orders.result.openLines', { lines: result.open_lines })] : []),
      ...(result.not_done ?? []).map(({ step, code, refusal }) => [
        t(`integrations.salesbuildr.orders.steps.${step}`),
        refusal ? t(`integrations.salesbuildr.closeRefusals.${refusal.code}`, { count: refusal.count }) : t(`integrations.salesbuildr.orders.stepCodes.${code}`),
      ].join(' ')),
      ...(result.warnings ?? []).map((code) => t(`integrations.salesbuildr.orders.codes.${code}`)),
    ];
    return (
      <div className="space-y-fact">
        <div className="flex flex-wrap gap-x-toolbar gap-y-fact">
          {links.map(({ key, href, label }) => <Link key={key} href={href} className="text-sm text-primary-500 hover:underline">{label}</Link>)}
        </div>
        {notes.map((note) => <p key={note} className="text-xs text-muted-foreground">{note}</p>)}
      </div>
    );
  };

  const reason = ({ error: failure, triedAgain }: SalesbuildrOrderRow): string | null => {
    if (!failure) return null;
    const text = [t(`integrations.salesbuildr.orders.codes.${failure.code}`), triedAgain && t('integrations.salesbuildr.orders.triedAgain')].filter(Boolean).join(' ');
    return failure.detail ? `${text} (${failure.detail})` : text;
  };

  const columns: ColumnDefinition<SalesbuildrOrderRow>[] = [
    {
      title: t('integrations.salesbuildr.orders.columns.order'), dataIndex: 'number', kind: 'name', sortable: false,
      render: (_value, row) => (
        <div>
          <div className="font-medium">
            {row.link
              ? <a href={row.link} target="_blank" rel="noopener noreferrer" className="hover:underline">{row.number ?? row.externalId}</a>
              : row.number ?? row.externalId}
          </div>
          <div className="text-xs text-muted-foreground">{[row.title, row.company].filter(Boolean).join(' · ')}</div>
        </div>
      ),
    },
    { title: t('integrations.salesbuildr.orders.columns.received'), dataIndex: 'receivedAt', kind: 'date', keep: 2, sortable: false, render: (_value, row) => formatTime(row.receivedAt) },
    {
      title: t('integrations.salesbuildr.orders.columns.status'), dataIndex: 'status', kind: 'status', keep: 1, sortable: false,
      render: (_value, row) => (
        <div className="space-y-fact">
          <Badge variant={STATUS_VARIANT[row.status]}>{t(`integrations.salesbuildr.orders.statuses.${row.status}`)}</Badge>
          {row.error && <div id={`salesbuildr-order-problem-${row.externalId}`} className="text-xs text-destructive">{reason(row)}</div>}
          {outcome(row)}
        </div>
      ),
    },
    {
      title: t('integrations.salesbuildr.orders.columns.actions'), dataIndex: 'externalId', kind: 'actions', keep: 'always', sortable: false,
      // Row buttons cannot end in "…": wide enough for them in every language.
      minWidth: '230px',
      render: (_value, row) => (
        <div className="flex flex-wrap gap-toolbar">
          {['attention', 'failed', 'ignored'].includes(row.status) && (
            <Button id={`salesbuildr-order-retry-${row.externalId}`} size="xs" variant="outline" disabled={busy} onClick={() => void decide(row, 'retry')}>
              {t(row.status === 'ignored' ? 'integrations.salesbuildr.orders.importAnyway' : 'integrations.salesbuildr.orders.retry')}
            </Button>
          )}
          {['attention', 'failed'].includes(row.status) && (
            <Button id={`salesbuildr-order-ignore-${row.externalId}`} size="xs" variant="outline" disabled={busy} onClick={() => void decide(row, 'ignore')}>
              {t('integrations.salesbuildr.orders.ignore')}
            </Button>
          )}
        </div>
      ),
    },
  ];

  return (
    <SettingsSection
      id="salesbuildr-orders-card"
      title={t('integrations.salesbuildr.orders.title')}
      description={t('integrations.salesbuildr.orders.description')}
      wide
    >
      {error && <Alert variant="destructive" id="salesbuildr-orders-error"><AlertDescription>{error}</AlertDescription></Alert>}
      <p id="salesbuildr-orders-counts" className="text-sm text-muted-foreground">
        {t('integrations.salesbuildr.orders.counts', { imported: summary.imported, waiting: summary.waiting, attention: summary.attention })}
      </p>
      {summary.lastImported && (
        <p id="salesbuildr-orders-last" className="text-sm text-muted-foreground">
          {t('integrations.salesbuildr.orders.lastImported', {
            order: [summary.lastImported.number, summary.lastImported.title].filter(Boolean).join(' · '), time: formatTime(summary.lastImported.at),
          })}
        </p>
      )}
      <div className="flex items-center gap-toolbar">
        <Switch id="salesbuildr-orders-attention" checked={attentionOnly} onCheckedChange={(checked) => { setAttentionOnly(checked); setPage(1); }} />
        <Label htmlFor="salesbuildr-orders-attention">{t('integrations.salesbuildr.orders.attentionOnly')}</Label>
      </div>
      {data && data.rows.length === 0 ? (
        <p className="py-empty text-center text-sm text-muted-foreground">{t('integrations.salesbuildr.orders.empty')}</p>
      ) : data && (
        <DataTable
          id="salesbuildr-orders"
          data={data.rows}
          columns={columns}
          pagination
          currentPage={page}
          pageSize={PAGE_SIZE}
          totalItems={data.total}
          onPageChange={setPage}
        />
      )}
    </SettingsSection>
  );
}
