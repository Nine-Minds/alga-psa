'use client';

import React from 'react';
import { AlertTriangle } from 'lucide-react';
import type { IInactiveLineWorkNotice } from '@alga-psa/types';
import { Alert, AlertDescription } from '@alga-psa/ui/components/Alert';
import { DataTable } from '@alga-psa/ui/components/DataTable';
import { useFormatters, useTranslation } from '@alga-psa/ui/lib/i18n/client';

interface InactiveLineWorkNoticesProps {
  notices: IInactiveLineWorkNotice[];
}

/** Uninvoiced time and usage of removed or deactivated contract lines: no invoice includes it. */
export function InactiveLineWorkNotices({ notices }: InactiveLineWorkNoticesProps) {
  const { t } = useTranslation('msp/invoicing');
  const { formatDate, formatNumber } = useFormatters();

  if (notices.length === 0) return null;

  return (
    <Alert variant="warning" className="mb-block" data-testid="inactive-line-work-notices">
      <AlertDescription>
        <div className="flex items-start gap-toolbar">
          <AlertTriangle className="mt-title h-4 w-4 shrink-0" />
          <div className="w-full space-y-block">
            <h4 className="font-semibold">
              {t('automaticInvoices.inactiveLineWork.title', { defaultValue: 'Not billed: work on inactive contract lines' })}
            </h4>
            <p className="text-sm text-muted-foreground">
              {t('automaticInvoices.inactiveLineWork.description', {
                defaultValue: 'This approved time and usage was never invoiced, and its contract line was removed or deactivated. No invoice will include it while the line is inactive.',
              })}
            </p>
            <DataTable
              id="inactive-line-work-notices-table"
              data={notices}
              columns={[
                {
                  title: t('automaticInvoices.lateTime.columns.client', { defaultValue: 'Client' }),
                  dataIndex: 'clientName',
                  kind: 'name',
                  render: (value) => (value as string | null) ?? '',
                },
                {
                  title: t('automaticInvoices.inactiveLineWork.columns.contractLine', { defaultValue: 'Contract line' }),
                  dataIndex: 'contractLineName',
                  kind: 'text',
                  keep: 1,
                  render: (value) => (value as string | null) ?? '',
                },
                {
                  title: t('automaticInvoices.lateTime.columns.service', { defaultValue: 'Service' }),
                  dataIndex: 'serviceName',
                  kind: 'text',
                  keep: 4,
                  render: (value, record: IInactiveLineWorkNotice) =>
                    [value as string | null, record.workItemLabel].filter(Boolean).join(' · '),
                },
                {
                  title: t('automaticInvoices.lateTime.columns.technician', { defaultValue: 'Technician' }),
                  dataIndex: 'technicianName',
                  kind: 'person',
                  keep: 5,
                  render: (value) => (value as string | null) ?? '',
                },
                {
                  title: t('automaticInvoices.lateTime.columns.workDate', { defaultValue: 'Work date' }),
                  dataIndex: 'workDate',
                  kind: 'date',
                  keep: 3,
                  render: (value) => formatDate(value as string, { timeZone: 'UTC', year: 'numeric', month: 'short', day: 'numeric' }),
                },
                {
                  title: t('automaticInvoices.inactiveLineWork.columns.quantity', { defaultValue: 'Quantity' }),
                  dataIndex: 'quantity',
                  kind: 'number',
                  keep: 2,
                  render: (value, record: IInactiveLineWorkNotice) => record.kind === 'time'
                    ? t('automaticInvoices.inactiveLineWork.hours', { defaultValue: '{{hours}} h', hours: formatNumber(Number(value) / 60, { minimumFractionDigits: 2, maximumFractionDigits: 2 }) })
                    : [formatNumber(Number(value)), record.unitOfMeasure].filter(Boolean).join(' '),
                },
              ]}
            />
          </div>
        </div>
      </AlertDescription>
    </Alert>
  );
}

export default InactiveLineWorkNotices;
