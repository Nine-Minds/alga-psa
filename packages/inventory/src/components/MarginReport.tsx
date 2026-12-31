'use client';

import { buildMarginCsv } from '../lib/MarginReportCsv';
export { buildMarginCsv } from '../lib/MarginReportCsv';

import React, { useEffect, useMemo, useState } from 'react';
import { DataTable } from '@alga-psa/ui/components/DataTable';
import { Button } from '@alga-psa/ui/components/Button';
import { DatePicker } from '@alga-psa/ui/components/DatePicker';
import { Label } from '@alga-psa/ui/components/Label';
import { PrintButton } from '@alga-psa/ui/components/PrintButton';
import { PrintableDetailHeader } from '@alga-psa/ui/components/PrintableDetailHeader';
import { PrintableSummary } from '@alga-psa/ui/components/PrintableSummary';
import { PrintableTable, type PrintableTableColumn } from '@alga-psa/ui/components/PrintableTable';
import {
  ListCard,
  ListPage,
  ListPageHeading,
  ListToolbarRow,
  ListToolbarSurface,
} from '@alga-psa/ui/components/ListToolbar';
import { toast } from 'react-hot-toast';
import type { ColumnDefinition } from '@alga-psa/types';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { getErrorMessage, isActionMessageError, isActionPermissionError } from '@alga-psa/ui/lib/errorHandling';
import { dateFromString, dateToString } from '@alga-psa/ui/lib/dateInput';
import { useRegisterReportCsv } from '@alga-psa/ui/lib/reportCsv';
import type { HostedReportProps } from '@alga-psa/ui/lib/reportHost';
import { marginReport, type MarginReport as MarginReportData, type MarginReportRow } from '../actions';
import { CurrencyFormatProvider, useCurrencyFormat } from './dashboard/shared';
import { isReportAccessRefusal } from '@alga-psa/reporting/catalog/reportRefusal';
import InventoryReportNoAccess from './InventoryReportNoAccess';

/**
 * Margin report (F042/F043): per-service revenue, COGS, and margin from sales-driven
 * consume movements, over an optional date window. Read-only; internal (owner) view.
 */

type InventoryTranslator = ReturnType<typeof useTranslation>['t'];

const pct = (t: InventoryTranslator, value: number | null | undefined): string =>
  value == null ? t('common.emptyValue', '—') : `${value.toFixed(1)}%`;

/** "From — To", or "All time" when the window is open-ended. */
const rangeLabel = (t: InventoryTranslator, from: string, to: string): string => {
  if (!from && !to) return t('common.allTime', 'All time');
  return `${from || t('common.allTime', 'All time')} — ${to || t('common.today', 'Today')}`;
};

function MarginReportBody({
  report,
  t,
  rangeSubtitle,
}: {
  report: MarginReportData;
  t: InventoryTranslator;
  rangeSubtitle: string;
}) {
  const { money } = useCurrencyFormat();
  const rows: MarginReportRow[] = report.rows ?? [];

  const columns: ColumnDefinition<MarginReportRow>[] = [
    {
      title: t('margin.columns.product', 'Product'),
      dataIndex: 'service_name',
      kind: 'name',
      render: (v: any, rec) => (
        <div className="flex items-center gap-toolbar">
          <span>{v || t('common.emptyValue', '—')}</span>
          {rec.sku ? <span className="font-identifier text-xs text-gray-500">{rec.sku}</span> : null}
        </div>
      ),
    },
    { title: t('margin.columns.qtySold', 'Qty sold'), dataIndex: 'qty_sold', kind: 'number', keep: 5, render: (v: any) => <span className="tabular-nums">{Number(v ?? 0)}</span> },
    { title: t('margin.columns.revenue', 'Revenue'), dataIndex: 'revenue_cents', kind: 'number', keep: 2, render: (v: any) => <span className="tabular-nums">{money(v)}</span> },
    { title: t('margin.columns.cogs', 'COGS'), dataIndex: 'cogs_cents', kind: 'number', keep: 4, render: (v: any) => <span className="tabular-nums">{money(v)}</span> },
    { title: t('margin.columns.margin', 'Margin'), dataIndex: 'margin_cents', kind: 'number', keep: 1, render: (v: any) => <span className="tabular-nums">{money(v)}</span> },
    { title: t('margin.columns.marginPct', 'Margin %'), dataIndex: 'margin_pct', kind: 'number', keep: 3, render: (v: any) => <span className="tabular-nums">{pct(t, v)}</span> },
  ];

  const printColumns: PrintableTableColumn<MarginReportRow>[] = [
    {
      key: 'product',
      header: t('margin.columns.product', 'Product'),
      render: (row) => [row.service_name || t('common.emptyValue', '—'), row.sku].filter(Boolean).join(' · '),
    },
    { key: 'qtySold', header: t('margin.columns.qtySold', 'Qty sold'), render: (row) => Number(row.qty_sold ?? 0) },
    { key: 'revenue', header: t('margin.columns.revenue', 'Revenue'), render: (row) => money(row.revenue_cents) },
    { key: 'cogs', header: t('margin.columns.cogs', 'COGS'), render: (row) => money(row.cogs_cents) },
    { key: 'margin', header: t('margin.columns.margin', 'Margin'), render: (row) => money(row.margin_cents) },
    { key: 'marginPct', header: t('margin.columns.marginPct', 'Margin %'), render: (row) => pct(t, row.margin_pct) },
  ];

  return (
    <>
      <div className="mb-block grid grid-cols-2 gap-block md:grid-cols-4" id="margin-report-totals">
        <div className="rounded border p-tile">
          <div className="text-xs text-gray-500">{t('margin.metrics.revenue', 'Revenue')}</div>
          <div className="text-xl font-semibold tabular-nums">{money(report.total_revenue_cents)}</div>
        </div>
        <div className="rounded border p-tile">
          <div className="text-xs text-gray-500">{t('margin.metrics.cogs', 'COGS')}</div>
          <div className="text-xl font-semibold tabular-nums">{money(report.total_cogs_cents)}</div>
        </div>
        <div className="rounded border p-tile">
          <div className="text-xs text-gray-500">{t('margin.metrics.margin', 'Margin')}</div>
          <div className="text-xl font-semibold tabular-nums">{money(report.total_margin_cents)}</div>
        </div>
        <div className="rounded border p-tile">
          <div className="text-xs text-gray-500">{t('margin.metrics.marginPct', 'Margin %')}</div>
          <div className="text-xl font-semibold tabular-nums">{pct(t, report.total_margin_pct)}</div>
        </div>
      </div>

      {rows.length === 0 ? (
        <p className="text-sm text-gray-500">{t('margin.empty', 'No sales-driven margin in this window.')}</p>
      ) : (
        <DataTable id="margin-report-table" data={rows} columns={columns} />
      )}

      <div className="app-print-root app-print-only" id="margin-report-print">
        <PrintableDetailHeader
          title={t('margin.title', 'Margin report')}
          subtitle={t('margin.subtitle', 'Revenue, cost of goods sold, and margin per product from fulfilled sales orders.')}
          fields={[{ label: t('common.period', 'Period'), value: rangeSubtitle }]}
        />
        <PrintableSummary
          metrics={[
            { label: t('margin.metrics.revenue', 'Revenue'), value: money(report.total_revenue_cents) },
            { label: t('margin.metrics.cogs', 'COGS'), value: money(report.total_cogs_cents) },
            { label: t('margin.metrics.margin', 'Margin'), value: money(report.total_margin_cents) },
            { label: t('margin.metrics.marginPct', 'Margin %'), value: pct(t, report.total_margin_pct) },
          ]}
        />
        <PrintableTable
          rows={rows}
          columns={printColumns}
          getRowKey={(row) => row.service_id ?? row.sku ?? row.service_name}
          emptyMessage={t('margin.empty', 'No sales-driven margin in this window.')}
        />
      </div>
    </>
  );
}

export function MarginReport({ hostedRange }: HostedReportProps = {}) {
  const { t, i18n } = useTranslation('features/inventory');
  const [report, setReport] = useState<MarginReportData | null>(null);
  const [loading, setLoading] = useState(true);
  const [noAccess, setNoAccess] = useState<string | null>(null);
  const [ownFrom, setOwnFrom] = useState('');
  const [ownTo, setOwnTo] = useState('');
  // The reports hub owns the window (and the heading, and the export buttons) when it hosts this.
  const hosted = hostedRange !== undefined;
  const from = hostedRange ? hostedRange.from : ownFrom;
  const to = hostedRange ? hostedRange.to : ownTo;

  const run = async () => {
    setLoading(true);
    try {
      const result = await marginReport({ from: from || undefined, to: to || undefined, timeZone: hostedRange?.timeZone });
      // A refusal from the report catalog stands in place of the report, with its own sentence, rather
      // than as a red toast over an empty screen. An ordinary failure — an unparseable window — stays a
      // toast, so the pickers that caused it are still on screen to correct.
      if (isReportAccessRefusal(result)) {
        setReport(null);
        setNoAccess(getErrorMessage(result));
        return;
      }
      if (isActionMessageError(result) || isActionPermissionError(result)) {
        setReport(null);
        toast.error(getErrorMessage(result));
        return;
      }
      setNoAccess(null);
      setReport(result);
    } catch (e: any) {
      toast.error(e?.message || t('margin.runFailed', "Couldn't run the margin report."));
    } finally {
      setLoading(false);
    }
  };

  // Mount, then whenever the host changes the window. Standalone the bounds are this screen's own state
  // and "Run report" applies them, exactly as before.
  useEffect(() => {
    void run();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [hostedRange?.from, hostedRange?.to, hostedRange?.timeZone]);

  useRegisterReportCsv(
    useMemo(
      () => (report ? () => buildMarginCsv(report, { from, to }, t) : null),
      [report, from, to, t],
    ),
  );

  if (noAccess) {
    return (
      <div id="margin-report-page">
        <InventoryReportNoAccess id="margin-report-no-access" message={noAccess} />
      </div>
    );
  }

  return (
    <ListPage edge="shell" id="margin-report-page">
      {hosted ? null : (
      <ListPageHeading
        title={t('margin.title', 'Margin report')}
        subtitle={t('margin.subtitle', 'Revenue, cost of goods sold, and margin per product from fulfilled sales orders.')}
        actions={
          <>
            <PrintButton id="margin-report-print" variant="outline" disabled={!report || loading} />
            <Button id="margin-report-refresh" variant="outline" onClick={run} disabled={loading}>
              {loading ? t('common.refreshing', 'Refreshing…') : t('common.refresh', 'Refresh')}
            </Button>
          </>
        }
      />
      )}

      {hosted ? null : (
        <ListCard className="mb-block">
          <ListToolbarSurface>
            <ListToolbarRow className="items-end">
              <div>
                <Label className="block mb-label" htmlFor="margin-report-from">{t('common.from', 'From')}</Label>
                <DatePicker id="margin-report-from" label={t('common.from', 'From')} placeholder={t('common.from', 'From')} clearable className="w-40" value={dateFromString(ownFrom)} onChange={(date) => setOwnFrom(dateToString(date))} />
              </div>
              <div>
                <Label className="block mb-label" htmlFor="margin-report-to">{t('common.to', 'To')}</Label>
                <DatePicker id="margin-report-to" label={t('common.to', 'To')} placeholder={t('common.to', 'To')} clearable className="w-40" value={dateFromString(ownTo)} onChange={(date) => setOwnTo(dateToString(date))} />
              </div>
              <Button id="margin-report-run" onClick={run} disabled={loading}>
                {loading ? t('common.running', 'Running…') : t('common.runReport', 'Run report')}
              </Button>
            </ListToolbarRow>
          </ListToolbarSurface>
        </ListCard>
      )}

      {report ? (
        <CurrencyFormatProvider
          currencyCode={report.currency_code || 'USD'}
          locale={i18n.language || 'en'}
        >
          <MarginReportBody report={report} t={t} rangeSubtitle={rangeLabel(t, from, to)} />
        </CurrencyFormatProvider>
      ) : loading ? (
        <p className="text-sm text-gray-500">{t('margin.loading', 'Loading margin…')}</p>
      ) : (
        <p className="text-sm text-gray-500">{t('margin.empty', 'No sales-driven margin in this window.')}</p>
      )}
    </ListPage>
  );
}
