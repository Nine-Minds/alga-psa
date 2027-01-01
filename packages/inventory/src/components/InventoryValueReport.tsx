'use client';

import { formatCurrencyFromMinorUnits } from '@alga-psa/core/formatters';
import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { DataTable } from '@alga-psa/ui/components/DataTable';
import { PrintButton } from '@alga-psa/ui/components/PrintButton';
import { PrintableDetailHeader } from '@alga-psa/ui/components/PrintableDetailHeader';
import { PrintableTable, type PrintableTableColumn } from '@alga-psa/ui/components/PrintableTable';
import { ListPage, ListPageActions, ListPageHeading } from '@alga-psa/ui/components/ListToolbar';
import type { ColumnDefinition } from '@alga-psa/types';
import { useFormatters, useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { getErrorMessage, isActionMessageError, isActionPermissionError } from '@alga-psa/ui/lib/errorHandling';
import { downloadCsv } from '@alga-psa/ui/lib/csv';
import { useRegisterReportCsv } from '@alga-psa/ui/lib/reportCsv';
import type { HostedReportProps } from '@alga-psa/ui/lib/reportHost';
import { isReportAccessRefusal } from '@alga-psa/reporting/catalog/reportRefusal';
import { Download } from 'lucide-react';
import {
  inventoryValueDetailReport,
  type InventoryValueDetailReport as InventoryValueDetailReportData,
  type InventoryValueDetailRow,
} from '../actions/inventoryReportingActions';
import { UNASSIGNED_LOCATION_ID } from '../lib/stockLocationDisplay';
import InventoryReportNoAccess from './InventoryReportNoAccess';
import { buildInventoryValueCsv, type InventoryValueCsvLabels } from './inventoryValueCsv';

/**
 * Inventory value (F-INV1): stock on hand at cost, by product and location.
 *
 * Totals are listed one per currency — a serialized unit records the currency
 * it was bought in, and adding those together would produce a stock value that
 * is true in no currency.
 *
 * Hosted in the reports hub the frame carries the title, Print and Export CSV,
 * so those step aside and the CSV is handed to the hub instead; on
 * `/msp/inventory/value` nothing changes.
 */

export function InventoryValueReport({ hostedRange }: HostedReportProps = {}) {
  const { t } = useTranslation('features/inventory');
  const { locale } = useFormatters();
  const [report, setReport] = useState<InventoryValueDetailReportData | null>(null);
  const [loading, setLoading] = useState(true);
  const [failed, setFailed] = useState(false);
  const [noAccess, setNoAccess] = useState<string | null>(null);
  const hosted = hostedRange !== undefined;

  const money = useCallback(
    (cents: number, currency: string) => formatCurrencyFromMinorUnits(cents, locale, currency),
    [locale],
  );

  const run = useCallback(async () => {
    setLoading(true);
    setFailed(false);
    setNoAccess(null);
    try {
      const result = await inventoryValueDetailReport();
      // A refusal from the report catalog stands in place of the report, with its own sentence: telling a
      // viewer who was refused that there is "no stock on hand" is a false statement about their shelves.
      if (isReportAccessRefusal(result)) {
        setReport(null);
        setNoAccess(getErrorMessage(result));
        return;
      }
      if (isActionMessageError(result) || isActionPermissionError(result)) {
        setReport(null);
        setFailed(true);
        return;
      }
      setReport(result);
    } catch {
      setReport(null);
      setFailed(true);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void run();
  }, [run]);

  const locationLabel = useCallback(
    (row: InventoryValueDetailRow): string =>
      row.location_id === UNASSIGNED_LOCATION_ID
        ? t('inventoryValue.unassignedLocation', 'No location')
        : row.location_name,
    [t],
  );

  const csvLabels: InventoryValueCsvLabels = useMemo(
    () => ({
      product: t('inventoryValue.columns.product', 'Product'),
      sku: t('inventoryValue.columns.sku', 'SKU'),
      location: t('inventoryValue.columns.location', 'Location'),
      serialized: t('inventoryValue.columns.serialized', 'Serialized'),
      quantity: t('inventoryValue.columns.quantity', 'On hand'),
      unitCost: t('inventoryValue.columns.unitCost', 'Unit cost'),
      value: t('inventoryValue.columns.value', 'Value at cost'),
      currency: t('inventoryValue.columns.currency', 'Currency'),
      totalsRow: t('inventoryValue.totalsRow', 'Total'),
      yes: t('inventoryValue.serializedYes', 'Yes'),
      no: t('inventoryValue.serializedNo', 'No'),
      perUnit: t('inventoryValue.perUnitCost', 'Per unit'),
      unassignedLocation: t('inventoryValue.unassignedLocation', 'No location'),
    }),
    [t],
  );

  // One builder, two buttons: the hub's Export CSV when hosted, this screen's own when standalone.
  const csvDocument = useMemo(
    () => (report ? () => buildInventoryValueCsv(report, csvLabels) : null),
    [csvLabels, report],
  );
  useRegisterReportCsv(csvDocument);
  const handleCsvDownload = useCallback(() => {
    if (csvDocument) downloadCsv(csvDocument());
  }, [csvDocument]);

  const rows = report?.rows ?? [];

  const columns: ColumnDefinition<InventoryValueDetailRow>[] = useMemo(
    () => [
      {
        title: csvLabels.product,
        dataIndex: 'service_name',
        kind: 'name',
        id: 'product',
        render: (value: any, record: InventoryValueDetailRow) => (
          <div className="flex items-center gap-toolbar">
            <span>{value || t('common.emptyValue', '—')}</span>
            {record.sku ? <span className="font-identifier text-xs text-[rgb(var(--color-text-500))]">{record.sku}</span> : null}
          </div>
        ),
      },
      {
        title: csvLabels.location,
        dataIndex: 'location_name',
        kind: 'text',
        keep: 3,
        id: 'location',
        render: (_value: any, record: InventoryValueDetailRow) => locationLabel(record),
      },
      {
        title: csvLabels.quantity,
        dataIndex: 'quantity',
        kind: 'number',
        keep: 2,
        id: 'quantity',
        render: (value: any) => <span className="tabular-nums">{Number(value ?? 0)}</span>,
      },
      {
        title: csvLabels.unitCost,
        dataIndex: 'unit_cost',
        kind: 'number',
        keep: 4,
        id: 'unitCost',
        render: (_value: any, record: InventoryValueDetailRow) => (
          <span className="tabular-nums">
            {record.unit_cost === null ? csvLabels.perUnit : money(record.unit_cost, record.currency_code)}
          </span>
        ),
      },
      {
        title: csvLabels.value,
        dataIndex: 'value_cents',
        kind: 'number',
        keep: 1,
        id: 'value',
        render: (_value: any, record: InventoryValueDetailRow) => (
          <span className="tabular-nums">{money(record.value_cents, record.currency_code)}</span>
        ),
      },
    ],
    [csvLabels, locationLabel, money, t],
  );

  const printColumns: PrintableTableColumn<InventoryValueDetailRow>[] = useMemo(
    () => [
      {
        key: 'product',
        header: csvLabels.product,
        render: (row) => [row.service_name || t('common.emptyValue', '—'), row.sku].filter(Boolean).join(' · '),
      },
      { key: 'location', header: csvLabels.location, render: (row) => locationLabel(row) },
      { key: 'quantity', header: csvLabels.quantity, className: 'text-right', render: (row) => row.quantity },
      {
        key: 'unitCost',
        header: csvLabels.unitCost,
        className: 'text-right',
        render: (row) => (row.unit_cost === null ? csvLabels.perUnit : money(row.unit_cost, row.currency_code)),
      },
      {
        key: 'value',
        header: csvLabels.value,
        className: 'text-right',
        render: (row) => money(row.value_cents, row.currency_code),
      },
    ],
    [csvLabels, locationLabel, money, t],
  );

  const emptyMessage = t('inventoryValue.empty', 'No stock on hand.');

  if (noAccess) {
    return (
      <div id="inventory-value-report-page">
        <InventoryReportNoAccess id="inventory-value-no-access" message={noAccess} />
      </div>
    );
  }

  return (
    <ListPage edge="shell" id="inventory-value-report-page">
      {hosted ? null : (
        <ListPageHeading
          title={t('inventoryValue.title', 'Inventory value')}
          subtitle={t('inventoryValue.subtitle', 'Stock on hand valued at cost, by product and location.')}
          actions={
            <ListPageActions
              id="inventory-value"
              secondary={[
                {
                  id: 'inventory-value-csv',
                  label: t('inventoryValue.actions.csv', 'Download CSV'),
                  icon: Download,
                  onSelect: handleCsvDownload,
                  disabled: !report || loading,
                },
                {
                  id: 'inventory-value-refresh',
                  label: loading ? t('common.refreshing', 'Refreshing…') : t('common.refresh', 'Refresh'),
                  onSelect: run,
                  disabled: loading,
                },
              ]}
              primary={<PrintButton id="inventory-value-print" variant="outline" disabled={!report || loading} />}
            />
          }
        />
      )}

      {report ? (
        // Totals are derived from the rows, so with no stock there is nothing to total: one sentence,
        // not an empty tile above an empty table.
        rows.length === 0 ? (
          <p className="text-sm text-[rgb(var(--color-text-500))]" id="inventory-value-empty">{emptyMessage}</p>
        ) : (
          <>
            <div className="mb-block grid grid-cols-1 gap-block md:grid-cols-3" id="inventory-value-totals">
              {report.totals.map((total) => (
                <div className="rounded border border-[rgb(var(--color-border-200))] p-tile" key={total.currency_code}>
                  <div className="text-xs text-[rgb(var(--color-text-500))]">
                    {t('inventoryValue.totalForCurrency', 'Stock value ({{currency}})', {
                      currency: total.currency_code,
                    })}
                  </div>
                  <div className="text-xl font-semibold tabular-nums">
                    {money(total.value_cents, total.currency_code)}
                  </div>
                  <div className="text-xs text-[rgb(var(--color-text-500))]">
                    {t('inventoryValue.unitsOnHand', '{{count}} on hand', { count: total.quantity })}
                  </div>
                </div>
              ))}
            </div>

            <DataTable id="inventory-value-table" data={rows} columns={columns} />
          </>
        )
      ) : loading ? (
        <p className="text-sm text-[rgb(var(--color-text-500))]">{t('inventoryValue.loading', 'Loading inventory value…')}</p>
      ) : failed ? (
        <p role="alert">{t('inventoryValue.runFailed', "Couldn't run the inventory value report.")}</p>
      ) : null}

      {report && <div className="app-print-root app-print-only" id="inventory-value-print-root">
        <PrintableDetailHeader
          title={t('inventoryValue.title', 'Inventory value')}
          subtitle={t('inventoryValue.subtitle', 'Stock on hand valued at cost, by product and location.')}
          fields={(report?.totals ?? []).map((total) => ({
            label: t('inventoryValue.totalForCurrency', 'Stock value ({{currency}})', {
              currency: total.currency_code,
            }),
            value: money(total.value_cents, total.currency_code),
          }))}
        />
        <PrintableTable
          rows={rows}
          columns={printColumns}
          getRowKey={(row) => `${row.service_id}-${row.location_id}-${row.currency_code}-${row.is_serialized}`}
          emptyMessage={emptyMessage}
        />
      </div>}
    </ListPage>
  );
}

export default InventoryValueReport;
