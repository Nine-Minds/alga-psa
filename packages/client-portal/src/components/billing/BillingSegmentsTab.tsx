'use client';

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ChevronDown, ChevronRight, Download } from 'lucide-react';
import { Button } from '@alga-psa/ui/components/Button';
import { Card } from '@alga-psa/ui/components/Card';
import CustomSelect from '@alga-psa/ui/components/CustomSelect';
import { Label } from '@alga-psa/ui/components/Label';
import { PrintButton } from '@alga-psa/ui/components/PrintButton';
import { PrintableDetailHeader } from '@alga-psa/ui/components/PrintableDetailHeader';
import { PrintableTable, type PrintableTableColumn } from '@alga-psa/ui/components/PrintableTable';
import { Skeleton } from '@alga-psa/ui/components/Skeleton';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import {
  getPortalChargesForBillingProfile,
  getPortalSpendByBillingProfile,
  type PortalSegmentChargeRow,
  type PortalSegmentSpend,
  type PortalSegmentSpendRow,
} from '../../actions/client-portal-actions/client-billing-segments';
import { csvFilename, downloadCsv, segmentsCsv } from './usageExportCsv';

/**
 * Organisation-wide spend with a per-segment breakdown (F071, F072, F073).
 *
 * The whole point of the portal side of this feature is that a manager over
 * several separately-billed entities gets *both* views from one login: the
 * organisation total, and which part of it belongs to which entity. So the
 * total and the breakdown are shown together, from one query, rather than as
 * two screens the reader has to reconcile.
 *
 * The tab is not rendered at all for a client with one profile — see
 * `BillingOverview`, which only adds it when the segment list has more than one
 * entry (F077).
 */

const ALL_SEGMENTS = '__all__';

interface BillingSegmentsTabProps {
  /** Takes minor units, the form every amount below arrives in. */
  formatCurrency: (amountInMinorUnits: number, currencyCode?: string) => string;
  formatDate: (value: string) => string;
  /** The portal's own currency, for a client that has not been given one. */
  portalCurrencyCode: string;
  clientName?: string;
}

function lastTwelveMonths(): { start: string; end: string } {
  const now = new Date();
  const end = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1));
  const start = new Date(Date.UTC(now.getUTCFullYear() - 1, now.getUTCMonth() + 1, 1));
  return {
    start: start.toISOString().slice(0, 10),
    end: end.toISOString().slice(0, 10),
  };
}

export function BillingSegmentsTab({
  formatCurrency,
  formatDate,
  portalCurrencyCode,
  clientName,
}: BillingSegmentsTabProps) {
  const { t } = useTranslation('client-portal');
  const [period] = useState(() => lastTwelveMonths());
  const [spend, setSpend] = useState<PortalSegmentSpend | null>(null);
  const [isLoading, setIsLoading] = useState(true);
  const [selectedSegment, setSelectedSegment] = useState<string>(ALL_SEGMENTS);
  const [charges, setCharges] = useState<PortalSegmentChargeRow[]>([]);
  const [chargesLoading, setChargesLoading] = useState(false);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      setIsLoading(true);
      try {
        const result = await getPortalSpendByBillingProfile({
          periodStart: period.start,
          periodEnd: period.end,
        });
        if (!cancelled && !('actionError' in (result as any)) && !('permissionError' in (result as any))) {
          setSpend(result as PortalSegmentSpend);
        }
      } finally {
        if (!cancelled) setIsLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [period]);

  // An invoice line shown under the wrong billing entity is the one mistake a
  // per-segment export must not make, so the previous segment's lines are
  // dropped before the next fetch starts, and a reply a newer selection has
  // already overtaken is ignored rather than written over it.
  const chargesRequestRef = useRef<string | null>(null);

  const loadCharges = useCallback(
    async (billingProfileId: string) => {
      chargesRequestRef.current = billingProfileId;
      setCharges([]);
      setChargesLoading(true);
      try {
        const result = await getPortalChargesForBillingProfile({
          billingProfileId,
          periodStart: period.start,
          periodEnd: period.end,
        });
        if (chargesRequestRef.current !== billingProfileId) return;
        setCharges(Array.isArray(result) ? result : []);
      } finally {
        if (chargesRequestRef.current === billingProfileId) {
          setChargesLoading(false);
        }
      }
    },
    [period],
  );

  useEffect(() => {
    if (selectedSegment === ALL_SEGMENTS) {
      // Collapsing the drill-down ends the wait, whether or not the fetch it
      // started has answered yet: that reply is now stale and will leave the
      // flag alone, so this is the only place it can come back down. Without
      // it the export and print buttons stay disabled for good.
      chargesRequestRef.current = null;
      setCharges([]);
      setChargesLoading(false);
      return;
    }
    void loadCharges(selectedSegment);
  }, [selectedSegment, loadCharges]);

  // `invoice_charges` sums are minor units and `formatCurrency` takes minor
  // units, so they go straight across: dividing here would show a hundredth of
  // the amount on screen and in print while the CSV carried the real figure.
  // A client with no currency of its own is billed in the portal's.
  const currency = spend?.currencyCode ?? portalCurrencyCode;
  const money = (minorUnits: number) => formatCurrency(minorUnits, currency);

  const options = useMemo(
    () => [
      {
        value: ALL_SEGMENTS,
        label: t('billing.segments.allSegments', { defaultValue: 'Whole organisation' }),
      },
      ...(spend?.rows ?? []).map((row) => ({
        value: row.billingProfileId,
        label: row.name,
      })),
    ],
    [spend, t],
  );

  const visibleRows = useMemo(() => {
    if (!spend) return [];
    if (selectedSegment === ALL_SEGMENTS) return spend.rows;
    return spend.rows.filter((row) => row.billingProfileId === selectedSegment);
  }, [spend, selectedSegment]);

  // Only the drill-down the reader has open belongs in the export; the closed
  // segments are rows on screen, not charge lists. While the lines are still
  // loading the card shows a skeleton, so the export carries no charge section
  // either — and the buttons below wait, so the reader gets the whole
  // drill-down rather than a file that silently omits it.
  const openCharges = selectedSegment === ALL_SEGMENTS || chargesLoading ? [] : charges;

  const handleExportCsv = useCallback(() => {
    downloadCsv(
      csvFilename('billing-by-segment', period.start, period.end),
      segmentsCsv(
        {
          rows: visibleRows,
          organizationTotal: spend?.organizationTotal ?? 0,
          currencyCode: currency,
          charges: openCharges,
        },
        t,
      ),
    );
  }, [visibleRows, spend, currency, openCharges, period, t]);

  const periodLabel = t('billing.segments.periodLabel', {
    start: formatDate(period.start),
    end: formatDate(period.end),
    defaultValue: '{{start}} to {{end}}',
  });

  const spendPrintColumns: PrintableTableColumn<PortalSegmentSpendRow>[] = [
    {
      key: 'name',
      header: t('billing.segments.columns.segment', { defaultValue: 'Segment' }),
      render: (row) => row.name,
    },
    {
      key: 'total',
      header: t('billing.segments.columns.total', { defaultValue: 'Total' }),
      render: (row) => money(row.total),
    },
    {
      key: 'share',
      header: t('billing.segments.columns.share', { defaultValue: 'Share %' }),
      render: (row) =>
        spend && spend.organizationTotal > 0
          ? `${Math.round((row.total / spend.organizationTotal) * 100)}%`
          : '',
    },
  ];

  const chargePrintColumns: PrintableTableColumn<PortalSegmentChargeRow>[] = [
    {
      key: 'description',
      header: t('billing.segments.columns.description', { defaultValue: 'Description' }),
      render: (row) => row.description ?? '',
    },
    {
      key: 'invoiceNumber',
      header: t('billing.segments.columns.invoiceNumber', { defaultValue: 'Invoice number' }),
      render: (row) => row.invoiceNumber ?? '',
    },
    {
      key: 'invoiceDate',
      header: t('billing.segments.columns.invoiceDate', { defaultValue: 'Invoice date' }),
      render: (row) => (row.invoiceDate ? formatDate(row.invoiceDate) : ''),
    },
    {
      key: 'amount',
      header: t('billing.segments.columns.amount', { defaultValue: 'Amount' }),
      render: (row) => money(row.netAmount),
    },
  ];

  if (isLoading) {
    return <Skeleton className="h-48 w-full" />;
  }

  return (
    <div className="space-y-block">
      <Card className="p-card">
        <div className="mb-head flex flex-wrap items-end justify-between gap-field">
          <div>
            <p className="text-sm text-gray-500">
              {t('billing.segments.organizationTotalLabel', {
                defaultValue: 'Total across your organisation',
              })}
            </p>
            <p className="text-2xl font-semibold">{money(spend?.organizationTotal ?? 0)}</p>
            <p className="text-xs text-gray-500">
              {t('billing.segments.periodLabel', {
                start: formatDate(period.start),
                end: formatDate(period.end),
                defaultValue: '{{start}} to {{end}}',
              })}
            </p>
          </div>
          <div className="flex flex-wrap items-end gap-toolbar">
            <div className="w-64">
              <Label htmlFor="portal-segment-select">
                {t('billing.segments.selectorLabel', { defaultValue: 'Show' })}
              </Label>
              <CustomSelect
                id="portal-segment-select"
                value={selectedSegment}
                onValueChange={setSelectedSegment}
                options={options}
              />
            </div>
            <Button
              id="export-segments-csv-button"
              variant="outline"
              disabled={visibleRows.length === 0 || chargesLoading}
              onClick={handleExportCsv}
            >
              <Download className="h-4 w-4" />
              {t('billing.export.csv', { defaultValue: 'Export CSV' })}
            </Button>
            <PrintButton id="print-segments-button" variant="outline" disabled={chargesLoading} />
          </div>
        </div>

        {visibleRows.length === 0 ? (
          <p className="py-empty text-center text-sm text-gray-500">
            {t('billing.segments.empty', {
              defaultValue: 'No billed charges in this period.',
            })}
          </p>
        ) : (
          <ul className="divide-y divide-gray-200">
            {visibleRows.map((row) => {
              const isOpen = selectedSegment === row.billingProfileId;
              const share =
                spend && spend.organizationTotal > 0
                  ? Math.round((row.total / spend.organizationTotal) * 100)
                  : null;
              return (
                <li key={row.billingProfileId} className="py-list-row">
                  <button
                    type="button"
                    className="flex w-full items-center justify-between gap-block text-left"
                    onClick={() =>
                      setSelectedSegment(isOpen ? ALL_SEGMENTS : row.billingProfileId)
                    }
                  >
                    <span className="flex items-center gap-toolbar font-medium">
                      {isOpen ? (
                        <ChevronDown className="h-4 w-4" />
                      ) : (
                        <ChevronRight className="h-4 w-4" />
                      )}
                      {row.name}
                    </span>
                    <span className="text-right">
                      <span className="block font-medium">{money(row.total)}</span>
                      {share !== null && (
                        <span className="block text-xs text-gray-500">{share}%</span>
                      )}
                    </span>
                  </button>
                </li>
              );
            })}
          </ul>
        )}
      </Card>

      {selectedSegment !== ALL_SEGMENTS && (
        <Card className="p-card">
          <h4 className="mb-head text-sm font-medium">
            {t('billing.segments.chargesTitle', { defaultValue: 'Charges in this segment' })}
          </h4>
          {chargesLoading ? (
            <Skeleton className="h-24 w-full" />
          ) : charges.length === 0 ? (
            <p className="text-sm text-gray-500">
              {t('billing.segments.noCharges', { defaultValue: 'No charges in this period.' })}
            </p>
          ) : (
            <ul className="divide-y divide-gray-100 text-sm">
              {charges.map((charge) => (
                <li key={charge.itemId} className="flex items-baseline justify-between gap-block py-list-row">
                  <div className="min-w-0">
                    <div className="truncate">{charge.description}</div>
                    <div className="text-xs text-gray-500">
                      {charge.invoiceNumber}
                      {charge.invoiceDate ? ` · ${formatDate(charge.invoiceDate)}` : ''}
                    </div>
                  </div>
                  <div className="shrink-0 font-medium">{money(charge.netAmount)}</div>
                </li>
              ))}
            </ul>
          )}
        </Card>
      )}

      {/* Print view: the same breakdown without the selector or the portal
          chrome, headed by who and when it is for. */}
      <div className="app-print-root app-print-only">
        <PrintableDetailHeader
          title={t('billing.segments.title', { defaultValue: 'Billing by segment' })}
          fields={[
            { label: t('billing.export.client', { defaultValue: 'Client' }), value: clientName },
            { label: t('billing.export.period', { defaultValue: 'Period' }), value: periodLabel },
            {
              label: t('billing.segments.organizationTotalLabel', {
                defaultValue: 'Total across your organisation',
              }),
              value: money(spend?.organizationTotal ?? 0),
            },
          ]}
        />
        <PrintableTable
          rows={visibleRows}
          columns={spendPrintColumns}
          getRowKey={(row) => row.billingProfileId}
          emptyMessage={t('billing.segments.empty', {
            defaultValue: 'No billed charges in this period.',
          })}
        />
        {openCharges.length > 0 && (
          <PrintableTable
            title={t('billing.segments.chargesTitle', { defaultValue: 'Charges in this segment' })}
            rows={openCharges}
            columns={chargePrintColumns}
            getRowKey={(row) => row.itemId}
          />
        )}
      </div>
    </div>
  );
}

export default BillingSegmentsTab;
