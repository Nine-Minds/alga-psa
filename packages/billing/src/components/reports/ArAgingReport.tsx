'use client';

import { formatCurrencyFromMinorUnits } from '@alga-psa/core/formatters';
import { useCallback, useEffect, useMemo, useState } from 'react';
import Link from 'next/link';
import { ChevronDown, ChevronRight } from 'lucide-react';
import { DatePicker } from '@alga-psa/ui/components/DatePicker';
import { PrintableTable, type PrintableTableColumn } from '@alga-psa/ui/components/PrintableTable';
import { Skeleton } from '@alga-psa/ui/components/Skeleton';
import { dateFromString, dateToString } from '@alga-psa/ui/lib/dateInput';
import {
  getErrorMessage,
  isActionMessageError,
  isActionPermissionError,
} from '@alga-psa/ui/lib/errorHandling';
import { useFormatters, useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { useRegisterReportCsv } from '@alga-psa/ui/lib/reportCsv';
// The import-free sibling, never `billingProfileAr` itself: that module imports
// @alga-psa/db, and a value import from a 'use client' file puts knex (and `fs`)
// in the browser bundle, which fails the build for every /msp page.
import {
  AR_AGING_BUCKET_KEYS,
  type ArAgingBucketKey,
  type ArAgingClientRow,
  type ArAgingCurrencySection,
} from '@alga-psa/shared/billingClients/arAgingReport';
import { getArAgingReport, type ArAgingReport as ArAgingReportPayload } from '../../actions/arAgingReportActions';
import { buildArAgingCsv, type ArAgingCsvLabels } from './arAgingCsv';

/**
 * AR aging per client (five buckets, as of a date the reader picks).
 *
 * Currencies get a section each, because a totals row that added them together
 * would be the one number on the page nobody could act on.
 *
 * Mounted in the reports hub, which carries the title, Print and Export CSV —
 * so this draws neither, and hands the hub a CSV of whatever is on screen. The
 * as-of day stays here: it is this report's own control, and no window in the
 * hub's header could stand in for it, because what a client owes today includes
 * every invoice still unpaid from before any window.
 */

const isReportActionError = (value: unknown) =>
  isActionMessageError(value) || isActionPermissionError(value);

const BUCKET_LABELS: Record<ArAgingBucketKey, { key: string; defaultValue: string }> = {
  current: { key: 'arAging.buckets.current', defaultValue: 'Current' },
  d1To30: { key: 'arAging.buckets.d1To30', defaultValue: '1–30 days' },
  d31To60: { key: 'arAging.buckets.d31To60', defaultValue: '31–60 days' },
  d61To90: { key: 'arAging.buckets.d61To90', defaultValue: '61–90 days' },
  d90Plus: { key: 'arAging.buckets.d90Plus', defaultValue: '90+ days' },
};

type Translate = (key: string, options?: Record<string, unknown>) => string;

/** A YYYY-MM-DD calendar day in the viewer's locale, never shifted by their timezone. */
type FormatDay = (day: string) => string;

function ClientAgingRow({
  client,
  expanded,
  onToggle,
  money,
  formatDay,
  t,
}: {
  client: ArAgingClientRow;
  expanded: boolean;
  onToggle: () => void;
  money: (cents: number, currency: string) => string;
  formatDay: FormatDay;
  t: Translate;
}) {
  return (
    <>
      <tr className="cursor-pointer hover:bg-[rgb(var(--color-border-50))]" onClick={onToggle}>
        <td className="px-tile-x py-list-row">
          <button
            type="button"
            id={`ar-aging-client-${client.clientId}-${client.currencyCode}`}
            className="flex items-center gap-toolbar text-left"
            aria-expanded={expanded}
            onClick={(event) => {
              event.stopPropagation();
              onToggle();
            }}
          >
            {expanded ? (
              <ChevronDown className="h-4 w-4 shrink-0 text-[rgb(var(--color-text-500))]" />
            ) : (
              <ChevronRight className="h-4 w-4 shrink-0 text-[rgb(var(--color-text-500))]" />
            )}
            <span className="font-medium text-[rgb(var(--color-text-900))]">{client.clientName}</span>
          </button>
        </td>
        {AR_AGING_BUCKET_KEYS.map((bucket) => (
          <td key={bucket} className="whitespace-nowrap px-cell-x py-list-row text-right tabular-nums text-[rgb(var(--color-text-700))]">
            {money(client.buckets[bucket], client.currencyCode)}
          </td>
        ))}
        <td className="whitespace-nowrap px-cell-x py-list-row text-right font-medium tabular-nums text-[rgb(var(--color-text-900))]">
          {money(client.total, client.currencyCode)}
        </td>
      </tr>
      {expanded ? (
        <tr>
          <td colSpan={AR_AGING_BUCKET_KEYS.length + 2} className="border-t border-[rgb(var(--color-border-200))] bg-[rgb(var(--color-border-50))] p-0">
            <table className="min-w-full text-sm">
              <thead>
                <tr>
                  <th className="px-tile-x py-list-row text-left font-medium text-[rgb(var(--color-text-500))]">
                    {t('arAging.detail.invoice', { defaultValue: 'Invoice' })}
                  </th>
                  <th className="px-cell-x py-list-row text-left font-medium text-[rgb(var(--color-text-500))]">
                    {t('arAging.detail.dueDate', { defaultValue: 'Due' })}
                  </th>
                  <th className="px-cell-x py-list-row text-left font-medium text-[rgb(var(--color-text-500))]">
                    {t('arAging.detail.bucket', { defaultValue: 'Age' })}
                  </th>
                  <th className="px-cell-x py-list-row text-right font-medium text-[rgb(var(--color-text-500))]">
                    {t('arAging.detail.balance', { defaultValue: 'Balance' })}
                  </th>
                </tr>
              </thead>
              <tbody>
                {client.invoices.map((invoice) => (
                  <tr key={invoice.invoiceId}>
                    <td className="px-tile-x py-list-row">
                      <Link
                        id={`ar-aging-invoice-${invoice.invoiceId}`}
                        href={`/msp/invoices/${invoice.invoiceId}`}
                        className="text-[rgb(var(--color-primary-600))] hover:underline"
                      >
                        {invoice.invoiceNumber || invoice.invoiceId}
                      </Link>
                    </td>
                    <td className="px-cell-x py-list-row text-[rgb(var(--color-text-700))]">
                      {invoice.dueDate
                        ? formatDay(invoice.dueDate)
                        : t('arAging.detail.noDueDate', { defaultValue: 'No due date' })}
                    </td>
                    <td className="px-cell-x py-list-row text-[rgb(var(--color-text-700))]">
                      {t(BUCKET_LABELS[invoice.bucket].key, { defaultValue: BUCKET_LABELS[invoice.bucket].defaultValue })}
                    </td>
                    <td className="px-cell-x py-list-row text-right tabular-nums text-[rgb(var(--color-text-700))]">
                      {money(invoice.balance, client.currencyCode)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </td>
        </tr>
      ) : null}
    </>
  );
}

function CurrencySection({
  section,
  expanded,
  toggle,
  money,
  formatDay,
  t,
}: {
  section: ArAgingCurrencySection;
  expanded: Set<string>;
  toggle: (key: string) => void;
  money: (cents: number, currency: string) => string;
  formatDay: FormatDay;
  t: Translate;
}) {
  return (
    <section aria-label={`${section.currencyCode} ${t('arAging.title', { defaultValue: 'AR aging' })}`}>
      <h3 className="mb-head text-sm font-semibold text-[rgb(var(--color-text-900))]">
        {t('arAging.table.currencyHeading', { defaultValue: 'Currency' })}: {section.currencyCode}
      </h3>
      <div className="overflow-x-auto rounded-md border border-[rgb(var(--color-border-200))]">
        <table className="min-w-full divide-y divide-[rgb(var(--color-border-200))] text-sm" id={`ar-aging-table-${section.currencyCode}`}>
          <thead className="bg-[rgb(var(--color-border-100))]">
            <tr>
              <th className="px-tile-x py-list-row text-left font-medium text-[rgb(var(--color-text-600))]">
                {t('arAging.table.client', { defaultValue: 'Client' })}
              </th>
              {AR_AGING_BUCKET_KEYS.map((bucket) => (
                <th key={bucket} className="px-cell-x py-list-row text-right font-medium text-[rgb(var(--color-text-600))]">
                  {t(BUCKET_LABELS[bucket].key, { defaultValue: BUCKET_LABELS[bucket].defaultValue })}
                </th>
              ))}
              <th className="px-cell-x py-list-row text-right font-medium text-[rgb(var(--color-text-600))]">
                {t('arAging.table.total', { defaultValue: 'Total outstanding' })}
              </th>
            </tr>
          </thead>
          <tbody className="divide-y divide-[rgb(var(--color-border-200))]">
            {section.clients.map((client) => {
              const key = `${client.clientId}\u0000${client.currencyCode}`;
              return (
                <ClientAgingRow
                  key={key}
                  client={client}
                  expanded={expanded.has(key)}
                  onToggle={() => toggle(key)}
                  money={money}
                  formatDay={formatDay}
                  t={t}
                />
              );
            })}
            <tr className="bg-[rgb(var(--color-border-100))]">
              <td className="px-tile-x py-list-row font-semibold text-[rgb(var(--color-text-900))]">
                {t('arAging.table.totalsRow', { defaultValue: 'Total ({{currency}})', currency: section.currencyCode })}
              </td>
              {AR_AGING_BUCKET_KEYS.map((bucket) => (
                <td key={bucket} className="whitespace-nowrap px-cell-x py-list-row text-right font-medium tabular-nums text-[rgb(var(--color-text-900))]">
                  {money(section.totals[bucket], section.currencyCode)}
                </td>
              ))}
              <td className="whitespace-nowrap px-cell-x py-list-row text-right font-semibold tabular-nums text-[rgb(var(--color-text-900))]">
                {money(section.total, section.currencyCode)}
              </td>
            </tr>
          </tbody>
        </table>
      </div>
    </section>
  );
}

interface PrintRow {
  key: string;
  client: string;
  currencyCode: string;
  buckets: Record<ArAgingBucketKey, number>;
  total: number;
  isTotals: boolean;
}

export default function ArAgingReport() {
  const { t } = useTranslation('msp/reports');
  const { locale, formatCalendarDate } = useFormatters();
  const [asOf, setAsOf] = useState<string>('');
  const [report, setReport] = useState<ArAgingReportPayload | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [expanded, setExpanded] = useState<Set<string>>(new Set());

  const money = useCallback(
    (cents: number, currency: string) => formatCurrencyFromMinorUnits(cents, locale, currency),
    [locale],
  );

  // Due dates and the as-of day are calendar days, formatted the way every
  // sibling report formats them: an ISO string in a translated sentence is the
  // one piece of the page that stays in English.
  const formatDay = useCallback<FormatDay>((day: string) => formatCalendarDate(day), [formatCalendarDate]);

  useEffect(() => {
    let cancelled = false;
    setReport(null);
    setError(null);
    getArAgingReport(asOf ? { asOf } : {})
      .then((data) => {
        if (isReportActionError(data)) {
          if (!cancelled) setError(getErrorMessage(data));
          return;
        }
        if (!cancelled) setReport(data);
      })
      .catch((err) => {
        console.error('Failed to load AR aging report:', err);
        if (!cancelled) setError(t('arAging.errors.load', { defaultValue: 'Failed to load the AR aging report.' }));
      });
    return () => {
      cancelled = true;
    };
  }, [asOf, t]);

  const toggle = useCallback((key: string) => {
    setExpanded((previous) => {
      const next = new Set(previous);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  }, []);

  const csvLabels: ArAgingCsvLabels = useMemo(
    () => ({
      client: t('arAging.table.client', { defaultValue: 'Client' }),
      currency: t('arAging.table.currencyHeading', { defaultValue: 'Currency' }),
      current: t(BUCKET_LABELS.current.key, { defaultValue: BUCKET_LABELS.current.defaultValue }),
      d1To30: t(BUCKET_LABELS.d1To30.key, { defaultValue: BUCKET_LABELS.d1To30.defaultValue }),
      d31To60: t(BUCKET_LABELS.d31To60.key, { defaultValue: BUCKET_LABELS.d31To60.defaultValue }),
      d61To90: t(BUCKET_LABELS.d61To90.key, { defaultValue: BUCKET_LABELS.d61To90.defaultValue }),
      d90Plus: t(BUCKET_LABELS.d90Plus.key, { defaultValue: BUCKET_LABELS.d90Plus.defaultValue }),
      total: t('arAging.table.total', { defaultValue: 'Total outstanding' }),
      invoices: t('arAging.table.invoices', { defaultValue: 'Open invoices' }),
      totalsRow: t('arAging.csv.totalsRow', { defaultValue: 'Total' }),
      sectionTitle: (currencyCode: string) =>
        t('arAging.csv.sectionTitle', { defaultValue: 'AR aging ({{currency}})', currency: currencyCode }),
    }),
    [t],
  );

  // The hub's Export CSV button, handed a builder for exactly what loaded. No payload, no builder, and
  // the button stays disabled — so there is no path from it to data the server has not already served.
  useRegisterReportCsv(
    useMemo(
      () => (report ? () => buildArAgingCsv(report.sections, report.asOf, csvLabels) : null),
      [csvLabels, report],
    ),
  );

  const printRows: PrintRow[] = useMemo(() => {
    if (!report) return [];
    return report.sections.flatMap((section) => [
      ...section.clients.map((client): PrintRow => ({
        key: `${client.clientId}-${section.currencyCode}`,
        client: client.clientName,
        currencyCode: section.currencyCode,
        buckets: client.buckets,
        total: client.total,
        isTotals: false,
      })),
      {
        key: `totals-${section.currencyCode}`,
        client: t('arAging.csv.totalsRow', { defaultValue: 'Total' }),
        currencyCode: section.currencyCode,
        buckets: section.totals,
        total: section.total,
        isTotals: true,
      },
    ]);
  }, [report, t]);

  const printColumns: PrintableTableColumn<PrintRow>[] = useMemo(
    () => [
      { key: 'client', header: t('arAging.table.client', { defaultValue: 'Client' }), render: (row) => row.client },
      {
        key: 'currency',
        header: t('arAging.table.currencyHeading', { defaultValue: 'Currency' }),
        render: (row) => row.currencyCode,
      },
      ...AR_AGING_BUCKET_KEYS.map((bucket): PrintableTableColumn<PrintRow> => ({
        key: bucket,
        header: t(BUCKET_LABELS[bucket].key, { defaultValue: BUCKET_LABELS[bucket].defaultValue }),
        className: 'text-right',
        render: (row) => money(row.buckets[bucket], row.currencyCode),
      })),
      {
        key: 'total',
        header: t('arAging.table.total', { defaultValue: 'Total outstanding' }),
        className: 'text-right',
        render: (row) => money(row.total, row.currencyCode),
      },
    ],
    [money, t],
  );

  const emptyMessage = t('arAging.empty', { defaultValue: 'No outstanding balances as of this date.' });

  return (
    <div className="space-y-field">
      <div className="flex flex-col gap-field md:flex-row md:items-end md:justify-between">
        <p className="max-w-3xl text-sm text-[rgb(var(--color-text-500))]">
          {t('arAging.description', {
            defaultValue:
              'Outstanding invoice balances per client, aged from each invoice’s due date, net of applied credit and payments received. Refunds and reversals put the money back on the balance.',
          })}
        </p>
        <DatePicker
          id="ar-aging-as-of"
          label={t('arAging.asOf', { defaultValue: 'As of' })}
          value={dateFromString(asOf || report?.asOf)}
          maxDate={new Date()}
          onChange={(date) => setAsOf(dateToString(date))}
        />
      </div>

      {error ? (
        <p className="text-sm text-[rgb(var(--color-destructive))]" id="ar-aging-error">
          {error}
        </p>
      ) : !report ? (
        <div className="space-y-block">
          <Skeleton className="h-control" />
          <Skeleton className="h-72" />
        </div>
      ) : report.sections.length === 0 ? (
        <p className="rounded-md border border-[rgb(var(--color-border-200))] px-tile-x py-tile-y text-sm text-[rgb(var(--color-text-500))]">
          {emptyMessage}
        </p>
      ) : (
        <>
          <p className="text-xs text-[rgb(var(--color-text-500))]">
            {t('arAging.asOfNote', { defaultValue: 'Balances as of {{date}}.', date: formatDay(report.asOf) })}
          </p>
          {report.sections.map((section) => (
            <CurrencySection
              key={section.currencyCode}
              section={section}
              expanded={expanded}
              toggle={toggle}
              money={money}
              formatDay={formatDay}
              t={t}
            />
          ))}
        </>
      )}

      {report ? (
        <div className="app-print-root app-print-only">
          <header className="app-print-detail-header">
            <h1>{t('arAging.title', { defaultValue: 'AR aging' })}</h1>
            <p className="app-print-detail-subtitle">
              {t('arAging.asOfNote', {
                defaultValue: 'Balances as of {{date}}.',
                date: formatDay(report.asOf),
              })}
            </p>
          </header>
          <PrintableTable
            title={t('arAging.printTable', { defaultValue: 'Outstanding balances by client' })}
            subtitle={formatDay(report.asOf)}
            rows={printRows}
            columns={printColumns}
            getRowKey={(row) => row.key}
            emptyMessage={emptyMessage}
          />
        </div>
      ) : null}
    </div>
  );
}
