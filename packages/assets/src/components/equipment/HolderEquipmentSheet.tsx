'use client';

import React, { useMemo } from 'react';
import Link from 'next/link';
import { ArrowLeft } from 'lucide-react';
import type {
  HolderEquipmentResult,
  HolderHeldAccessory,
  HolderHeldAsset,
  HolderHeldComponent,
  HolderHeldLicenseSeat,
} from '@alga-psa/types';
import { Button } from '@alga-psa/ui/components/Button';
import { PrintButton } from '@alga-psa/ui/components/PrintButton';
import { PrintableDetailHeader, type PrintableDetailField } from '@alga-psa/ui/components/PrintableDetailHeader';
import { PrintableSummary, type PrintableSummaryMetric } from '@alga-psa/ui/components/PrintableSummary';
import { PrintableTable, type PrintableTableColumn } from '@alga-psa/ui/components/PrintableTable';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { useAssetStatusRegistry } from '../shared/useAssetStatusOptions';
import { assetStatusLabel } from '../../lib/assetStatus';
import { formatLicenseDate } from '../licenses/licenseUiUtils';
import {
  formatCheckoutInstant,
  formatExpectedCheckinDate,
} from '../checkouts/checkoutUiUtils';

export interface HolderEquipmentSheetProps {
  equipment: HolderEquipmentResult;
  backHref?: string;
}

export function HolderEquipmentSheet({ equipment, backHref }: HolderEquipmentSheetProps) {
  const { t } = useTranslation('msp/assets');
  const { statuses: assetStatuses } = useAssetStatusRegistry();

  const { holder, summary, assets, license_seats: licenseSeats, accessories, components } = equipment;

  const holderKindLabel = useMemo(() => {
    switch (holder.holder_kind) {
      case 'contact':
        return t('holderEquipment.sheet.holderKinds.contact', { defaultValue: 'Contact' });
      case 'user':
        return t('holderEquipment.sheet.holderKinds.user', { defaultValue: 'MSP User' });
      case 'location':
        return t('holderEquipment.sheet.holderKinds.location', { defaultValue: 'Client Location' });
    }
  }, [holder.holder_kind, t]);

  const headerFields: PrintableDetailField[] = useMemo(() => [
    {
      label: t('holderEquipment.sheet.fields.holderType', { defaultValue: 'Holder Type' }),
      value: holderKindLabel,
    },
    ...(holder.client_name
      ? [{
          label: t('holderEquipment.sheet.fields.client', { defaultValue: 'Client' }),
          value: holder.client_name,
        }]
      : []),
    ...(holder.email
      ? [{
          label: t('holderEquipment.sheet.fields.email', { defaultValue: 'Email' }),
          value: holder.email,
        }]
      : []),
    ...(holder.location_address
      ? [{
          label: t('holderEquipment.sheet.fields.address', { defaultValue: 'Address' }),
          value: holder.location_address,
        }]
      : []),
    {
      label: t('holderEquipment.sheet.fields.generatedAt', { defaultValue: 'Generated' }),
      value: formatCheckoutInstant(holder.generated_at) ?? '',
    },
  ], [holder, holderKindLabel, t]);

  const summaryMetrics: PrintableSummaryMetric[] = useMemo(() => [
    {
      label: t('holderEquipment.sections.assets', { defaultValue: 'Assets' }),
      value: String(summary.asset_count),
    },
    {
      label: t('holderEquipment.sections.licenseSeats', { defaultValue: 'License seats' }),
      value: String(summary.license_seat_count),
    },
    {
      label: t('holderEquipment.sections.accessories', { defaultValue: 'Accessories' }),
      value: String(summary.accessory_quantity_total),
    },
    {
      label: t('holderEquipment.sections.components', { defaultValue: 'Components' }),
      value: String(summary.component_quantity_total),
    },
  ], [summary, t]);

  const dash = '—';

  const assetColumns: PrintableTableColumn<HolderHeldAsset>[] = useMemo(() => [
    {
      key: 'name',
      header: t('holderEquipment.sheet.columns.assetName', { defaultValue: 'Name' }),
      render: (row) => (
        <div>
          <div className="font-medium text-[rgb(var(--color-text-900))]">{row.asset_name}</div>
          {row.held_via_asset_name && (
            <div className="text-xs text-[rgb(var(--color-text-500))] print-muted">
              {t('holderEquipment.viaAsset', {
                defaultValue: 'Via {{asset}}',
                asset: row.held_via_asset_name,
              })}
            </div>
          )}
        </div>
      ),
    },
    {
      key: 'asset_tag',
      header: t('holderEquipment.sheet.columns.assetTag', { defaultValue: 'Asset Tag' }),
      render: (row) => row.asset_tag || dash,
    },
    {
      key: 'asset_type',
      header: t('holderEquipment.sheet.columns.type', { defaultValue: 'Type' }),
      render: (row) => row.asset_type || dash,
    },
    {
      key: 'serial_number',
      header: t('holderEquipment.sheet.columns.serialNumber', { defaultValue: 'Serial Number' }),
      render: (row) => row.serial_number || dash,
    },
    {
      key: 'status',
      header: t('holderEquipment.sheet.columns.status', { defaultValue: 'Status' }),
      render: (row) => assetStatusLabel(t, row.asset_status, assetStatuses) || dash,
    },
    {
      key: 'checked_out_at',
      header: t('holderEquipment.sheet.columns.checkedOut', { defaultValue: 'Checked Out' }),
      render: (row) => formatCheckoutInstant(row.checked_out_at) ?? dash,
    },
    {
      key: 'expected_checkin_at',
      header: t('holderEquipment.sheet.columns.dueDate', { defaultValue: 'Due Date' }),
      render: (row) => {
        const formatted = formatExpectedCheckinDate(row.expected_checkin_at);
        if (!formatted) return dash;
        if (row.is_overdue) {
          return `${formatted} (${t('holderEquipment.badges.overdue', { defaultValue: 'Overdue' })})`;
        }
        return formatted;
      },
    },
    {
      key: 'notes',
      header: t('holderEquipment.sheet.columns.notes', { defaultValue: 'Notes' }),
      render: (row) => row.checkout_note || dash,
    },
  ], [assetStatuses, t]);

  const licenseColumns: PrintableTableColumn<HolderHeldLicenseSeat>[] = useMemo(() => [
    {
      key: 'license_name',
      header: t('holderEquipment.sheet.columns.licenseName', { defaultValue: 'License' }),
      render: (row) => row.license_name,
    },
    {
      key: 'manufacturer',
      header: t('holderEquipment.sheet.columns.manufacturer', { defaultValue: 'Manufacturer' }),
      render: (row) => row.manufacturer || dash,
    },
    {
      key: 'expiration_date',
      header: t('holderEquipment.sheet.columns.expiration', { defaultValue: 'Expiration' }),
      render: (row) => formatLicenseDate(row.expiration_date) ?? dash,
    },
    {
      key: 'checked_out_at',
      header: t('holderEquipment.sheet.columns.checkedOut', { defaultValue: 'Checked Out' }),
      render: (row) => formatCheckoutInstant(row.checked_out_at) ?? dash,
    },
    {
      key: 'held_via',
      header: t('holderEquipment.sheet.columns.heldVia', { defaultValue: 'Held Via' }),
      render: (row) =>
        row.held_via_asset_name
          ?? t('holderEquipment.sheet.direct', { defaultValue: 'Direct' }),
    },
  ], [t]);

  const accessoryColumns: PrintableTableColumn<HolderHeldAccessory>[] = useMemo(() => [
    {
      key: 'product_name',
      header: t('holderEquipment.sheet.columns.accessoryName', { defaultValue: 'Accessory' }),
      render: (row) => row.product_name,
    },
    {
      key: 'quantity',
      header: t('holderEquipment.sheet.columns.quantity', { defaultValue: 'Quantity' }),
      render: (row) => String(row.quantity),
    },
    {
      key: 'origin_stock_location_name',
      header: t('holderEquipment.sheet.columns.originLocation', { defaultValue: 'Origin Location' }),
      render: (row) => row.origin_stock_location_name || dash,
    },
    {
      key: 'checked_out_at',
      header: t('holderEquipment.sheet.columns.checkedOut', { defaultValue: 'Checked Out' }),
      render: (row) => formatCheckoutInstant(row.checked_out_at) ?? dash,
    },
    {
      key: 'expected_checkin_at',
      header: t('holderEquipment.sheet.columns.dueDate', { defaultValue: 'Due Date' }),
      render: (row) => {
        const formatted = formatExpectedCheckinDate(row.expected_checkin_at);
        if (!formatted) return dash;
        if (row.is_overdue) {
          return `${formatted} (${t('holderEquipment.badges.overdue', { defaultValue: 'Overdue' })})`;
        }
        return formatted;
      },
    },
  ], [t]);

  const componentColumns: PrintableTableColumn<HolderHeldComponent>[] = useMemo(() => [
    {
      key: 'product_name',
      header: t('holderEquipment.sheet.columns.componentName', { defaultValue: 'Component' }),
      render: (row) => row.product_name,
    },
    {
      key: 'quantity',
      header: t('holderEquipment.sheet.columns.quantity', { defaultValue: 'Quantity' }),
      render: (row) => String(row.quantity),
    },
    {
      key: 'parent_asset',
      header: t('holderEquipment.sheet.columns.installedInAsset', { defaultValue: 'Installed In Asset' }),
      render: (row) =>
        row.parent_asset_tag
          ? `${row.parent_asset_name} (${row.parent_asset_tag})`
          : row.parent_asset_name,
    },
    {
      key: 'checked_out_at',
      header: t('holderEquipment.sheet.columns.checkedOut', { defaultValue: 'Checked Out' }),
      render: (row) => formatCheckoutInstant(row.checked_out_at) ?? dash,
    },
  ], [t]);

  return (
    <div className="mx-auto w-full max-w-5xl min-w-0 p-6 space-y-6">
      <div
        data-print-hide
        className="flex flex-wrap items-center justify-between gap-3 border-b border-[rgb(var(--color-border-200))] pb-4"
      >
        <div className="flex items-center gap-3">
          {backHref && (
            <Button id="equipment-sheet-back-button" variant="outline" size="sm" asChild>
              <Link href={backHref} id="equipment-sheet-back-link">
                <ArrowLeft className="h-4 w-4 mr-1.5" />
                {t('holderEquipment.sheet.back', { defaultValue: 'Back' })}
              </Link>
            </Button>
          )}
          <span className="text-sm text-[rgb(var(--color-text-500))]">
            {t('holderEquipment.sheet.previewCaption', {
              defaultValue: 'Printable equipment-held summary',
            })}
          </span>
        </div>

        <PrintButton
          id="print-equipment-sheet-button"
          variant="default"
          size="sm"
          label={t('holderEquipment.actions.printSheet', { defaultValue: 'Print equipment sheet' })}
        />
      </div>

      <div
        id="holder-equipment-sheet-region"
        data-print-region
        className="min-w-0 rounded-lg border border-[rgb(var(--color-border-200))] bg-[rgb(var(--color-card))] p-6 space-y-6 text-[rgb(var(--color-text-800))] [&_header]:!bg-transparent dark:[&_header]:!bg-transparent [&_h1]:text-2xl [&_h1]:font-bold [&_h1]:text-[rgb(var(--color-text-900))] [&_h2]:text-base [&_h2]:font-semibold [&_h2]:text-[rgb(var(--color-text-900))] [&_.app-print-table-section]:overflow-x-auto print:[&_.app-print-table-section]:overflow-visible [&_.app-print-summary_td_div:first-child]:!text-[rgb(var(--color-text-500))] dark:[&_.app-print-summary_td_div:first-child]:!text-[rgb(var(--color-text-400))] [&_table]:w-full [&_table]:border-collapse [&_th]:border-b [&_th]:border-[rgb(var(--color-border-200))] [&_th]:py-2 [&_th]:px-2 [&_th]:text-left [&_th]:text-xs [&_th]:font-semibold [&_th]:uppercase [&_th]:tracking-wider [&_th]:text-[rgb(var(--color-text-500))] [&_td]:border-b [&_td]:border-[rgb(var(--color-border-100))] [&_td]:py-2 [&_td]:px-2 [&_td]:text-sm [&_td]:align-top [&_.app-print-detail-header]:border-b [&_.app-print-detail-header]:border-[rgb(var(--color-border-200))] [&_.app-print-detail-header]:pb-4 [&_.app-print-detail-fields]:mt-3 [&_.app-print-detail-fields]:grid [&_.app-print-detail-fields]:grid-cols-1 [&_.app-print-detail-fields]:sm:grid-cols-2 [&_.app-print-detail-fields]:gap-x-6 [&_.app-print-detail-fields]:gap-y-2 [&_.app-print-detail-field_dt]:text-xs [&_.app-print-detail-field_dt]:font-semibold [&_.app-print-detail-field_dt]:uppercase [&_.app-print-detail-field_dt]:text-[rgb(var(--color-text-500))] [&_.app-print-detail-field_dd]:text-sm [&_.app-print-detail-field_dd]:text-[rgb(var(--color-text-800))] [&_.app-print-table-header]:mb-2 [&_.app-print-table-empty]:py-3 [&_.app-print-table-empty]:italic [&_.app-print-table-empty]:text-[rgb(var(--color-text-400))]"
      >
        <PrintableDetailHeader
          title={t('holderEquipment.sheet.title', {
            defaultValue: 'Equipment Held — {{name}}',
            name: holder.holder_name,
          })}
          subtitle={holderKindLabel}
          fields={headerFields}
        />

        <PrintableSummary metrics={summaryMetrics} className="app-print-summary" />

        <PrintableTable
          title={t('holderEquipment.sections.assets', { defaultValue: 'Assets' })}
          rows={assets}
          columns={assetColumns}
          getRowKey={(row) => row.checkout_id}
          emptyMessage={t('holderEquipment.sheet.empty.assets', {
            defaultValue: 'No assets currently held.',
          })}
        />

        <PrintableTable
          title={t('holderEquipment.sections.licenseSeats', { defaultValue: 'License seats' })}
          rows={licenseSeats}
          columns={licenseColumns}
          getRowKey={(row) => row.checkout_id}
          emptyMessage={t('holderEquipment.sheet.empty.licenseSeats', {
            defaultValue: 'No license seats currently held.',
          })}
        />

        <PrintableTable
          title={t('holderEquipment.sections.accessories', { defaultValue: 'Accessories' })}
          rows={accessories}
          columns={accessoryColumns}
          getRowKey={(row) => row.checkout_id}
          emptyMessage={t('holderEquipment.sheet.empty.accessories', {
            defaultValue: 'No accessories currently held.',
          })}
        />

        <PrintableTable
          title={t('holderEquipment.sheet.sections.components', {
            defaultValue: 'Components (Installed in Held Assets)',
          })}
          rows={components}
          columns={componentColumns}
          getRowKey={(row) => row.checkout_id}
          emptyMessage={t('holderEquipment.sheet.empty.components', {
            defaultValue: 'No components installed in held assets.',
          })}
        />
      </div>
    </div>
  );
}

export default HolderEquipmentSheet;
