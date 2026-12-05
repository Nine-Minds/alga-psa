'use client';

import { useCallback, useEffect, useMemo, useState } from 'react';
import Link from 'next/link';
import { Download } from 'lucide-react';
import { Button } from '@alga-psa/ui/components/Button';
import { Card, CardContent } from '@alga-psa/ui/components/Card';
import { PrintButton } from '@alga-psa/ui/components/PrintButton';
import { PrintableTable, type PrintableTableColumn } from '@alga-psa/ui/components/PrintableTable';
import { Skeleton } from '@alga-psa/ui/components/Skeleton';
import {
  getErrorMessage,
  isActionMessageError,
  isActionPermissionError,
} from '@alga-psa/ui/lib/errorHandling';
import { useFormatters, useTranslation } from '@alga-psa/ui/lib/i18n/client';
import {
  getClientSharedAudit,
  type ClientSharedAuditDetail as ClientSharedAuditDetailData,
  type ClientSharedAuditItem,
} from '@alga-psa/client-portal/actions';
import { useSetClientPortalHeader } from '../layout/ClientPortalPageContext';
import {
  PortalReportMetrics,
  PortalReportPrintHeader,
  PortalReportPrintMetrics,
  PortalReportPrintRoot,
} from './reportChrome';
import { csvCell, downloadCsv } from './reportCsv';

const isReturnedActionError = (
  value: unknown,
): value is { readonly actionError: string } | { readonly permissionError: string } =>
  isActionMessageError(value) || isActionPermissionError(value);

const TYPE_KEYS: Record<string, { key: string; defaultValue: string }> = {
  workstation: { key: 'devices.types.workstation', defaultValue: 'Workstations' },
  server: { key: 'devices.types.server', defaultValue: 'Servers' },
  mobile_device: { key: 'devices.types.mobile', defaultValue: 'Mobile' },
  printer: { key: 'devices.types.printer', defaultValue: 'Printers' },
  network_device: { key: 'devices.types.network', defaultValue: 'Network' },
};

type Section = 'present' | 'missing' | 'unexpected';

const SECTIONS: Section[] = ['present', 'missing', 'unexpected'];

/**
 * One shared site audit: what the walk found, what it could not find, and what
 * was on site that it did not expect.
 *
 * A device in the "unexpected" list that is not part of this client's inventory
 * is shown as an unnamed row — it is somebody else's equipment, and the count
 * is the whole of what this client needs from it.
 */
export function ClientAuditReportDetail({
  auditId,
  id = 'client-audit-report',
}: {
  auditId: string;
  id?: string;
}) {
  const { t } = useTranslation('client-portal');
  const { formatDate } = useFormatters();
  const [audit, setAudit] = useState<ClientSharedAuditDetailData | null>(null);
  const [missing, setMissing] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useSetClientPortalHeader({
    title: t('reports.audits.detailTitle', { defaultValue: 'Site audit' }),
  });

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const result = await getClientSharedAudit(auditId);
        if (cancelled) return;
        if (isReturnedActionError(result)) {
          setError(getErrorMessage(result));
          return;
        }
        if (!result) {
          setMissing(true);
          return;
        }
        setAudit(result);
      } catch {
        if (!cancelled) {
          setError(t('reports.errors.load', { defaultValue: 'This report could not be loaded. Please try again.' }));
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [auditId, t]);

  const typeLabel = useCallback(
    (slug: string | null | undefined) => {
      if (!slug) return '—';
      const entry = TYPE_KEYS[slug];
      return entry ? t(entry.key, { defaultValue: entry.defaultValue }) : slug.replace(/[_-]+/g, ' ');
    },
    [t],
  );

  const redactedLabel = t('reports.audits.redactedDevice', {
    defaultValue: 'A device that is not in your inventory',
  });

  const columns = useMemo<PrintableTableColumn<ClientSharedAuditItem>[]>(
    () => [
      {
        key: 'device',
        header: t('reports.warranty.columns.device', { defaultValue: 'Device' }),
        render: (row) =>
          row.device
            ? row.device.name || row.device.asset_id
            : <span className="italic text-[rgb(var(--color-text-500))]">{redactedLabel}</span>,
      },
      {
        key: 'type',
        header: t('devices.columns.type', { defaultValue: 'Type' }),
        render: (row) => (row.device ? typeLabel(row.device.asset_type) : '—'),
      },
      {
        key: 'serial',
        header: t('reports.warranty.columns.serial', { defaultValue: 'Serial / tag' }),
        render: (row) =>
          row.device
            ? [row.device.serial_number, row.device.asset_tag].filter(Boolean).join(' / ') || '—'
            : '—',
      },
      {
        key: 'location',
        header: t('devices.columns.location', { defaultValue: 'Location' }),
        render: (row) => (row.device ? row.device.location || '—' : '—'),
      },
    ],
    [t, typeLabel, redactedLabel],
  );

  const sectionLabel = useCallback(
    (section: Section) => {
      switch (section) {
        case 'present':
          return t('reports.audits.sections.present', { defaultValue: 'Devices found' });
        case 'missing':
          return t('reports.audits.sections.missing', { defaultValue: 'Devices not found' });
        default:
          return t('reports.audits.sections.unexpected', { defaultValue: 'Devices not expected here' });
      }
    },
    [t],
  );

  const metrics = useMemo(() => {
    if (!audit) return [];
    return [
      { label: t('reports.audits.metrics.expected', { defaultValue: 'Devices expected' }), value: audit.expected_count },
      { label: sectionLabel('present'), value: audit.present_count },
      { label: sectionLabel('missing'), value: audit.missing_count },
      { label: sectionLabel('unexpected'), value: audit.unexpected_count },
    ];
  }, [audit, t, sectionLabel]);

  const exportCsv = useCallback(() => {
    if (!audit) return;
    const header = [
      t('reports.audits.columns.result', { defaultValue: 'Result' }),
      t('reports.warranty.columns.device', { defaultValue: 'Device' }),
      t('devices.columns.type', { defaultValue: 'Type' }),
      t('reports.warranty.columns.serial', { defaultValue: 'Serial / tag' }),
      t('devices.columns.location', { defaultValue: 'Location' }),
    ];
    const rows = SECTIONS.flatMap((section) =>
      audit[section].map((item) => [
        csvCell(sectionLabel(section)),
        csvCell(item.device ? item.device.name : redactedLabel),
        csvCell(item.device ? typeLabel(item.device.asset_type) : ''),
        csvCell(
          item.device ? [item.device.serial_number, item.device.asset_tag].filter(Boolean).join(' / ') : '',
        ),
        csvCell(item.device ? item.device.location : ''),
      ]),
    );
    downloadCsv(`site-audit-${audit.audit_id}.csv`, header, rows);
  }, [audit, t, sectionLabel, typeLabel, redactedLabel]);

  if (error) {
    return (
      <div id={`${id}-error`} role="alert" className="rounded-md border border-[rgb(var(--color-border-200))] p-6">
        <p className="text-sm text-[rgb(var(--color-text-700))]">{error}</p>
      </div>
    );
  }

  if (missing) {
    return (
      <Card id={`${id}-unavailable`}>
        <CardContent className="flex flex-col items-center gap-3 py-10 text-center">
          <p className="text-sm text-[rgb(var(--color-text-600))]">
            {t('reports.audits.unavailable', {
              defaultValue: 'This site audit is no longer available.',
            })}
          </p>
          <Button id={`${id}-back-button`} asChild variant="outline" size="sm">
            <Link prefetch={false} href="/client-portal/reports/audits">
              {t('reports.audits.backToList', { defaultValue: 'Back to site audits' })}
            </Link>
          </Button>
        </CardContent>
      </Card>
    );
  }

  if (!audit) {
    return (
      <div id={`${id}-loading`} className="space-y-4">
        <Skeleton className="h-20" />
        <Skeleton className="h-64" />
      </div>
    );
  }

  const auditDate = formatDate(audit.completed_at ?? audit.started_at, {
    dateStyle: 'medium',
    timeStyle: 'short',
  });
  const title = t('reports.audits.detailTitle', { defaultValue: 'Site audit' });
  const subtitle = t('reports.audits.detailSubtitle', {
    defaultValue: '{{location}} — {{date}}',
    location: audit.location || t('reports.audits.noLocation', { defaultValue: 'All locations' }),
    date: auditDate,
  });
  // The sections list a capped number of devices while the metrics above cover
  // the whole walk, so say which is which rather than let a reader add up rows.
  const truncatedNote = audit.truncated
    ? t('reports.audits.truncated', {
        defaultValue:
          'Showing {{count}} devices, with any missing or unexpected ones first; the counts above cover the whole audit.',
        count: audit.present.length + audit.missing.length + audit.unexpected.length,
      })
    : null;

  return (
    <div id={id} className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <p className="text-sm font-medium text-[rgb(var(--color-text-900))]">
            {audit.location || t('reports.audits.noLocation', { defaultValue: 'All locations' })}
          </p>
          <p className="text-sm text-[rgb(var(--color-text-500))]">
            {t('reports.audits.auditedOn', { defaultValue: 'Audited {{date}}', date: auditDate })}
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Button id={`${id}-list-button`} asChild variant="ghost" size="sm">
            <Link prefetch={false} href="/client-portal/reports/audits">
              {t('reports.audits.backToList', { defaultValue: 'Back to site audits' })}
            </Link>
          </Button>
          <Button id={`${id}-export-button`} variant="outline" size="sm" onClick={exportCsv}>
            <Download className="mr-1 h-4 w-4" />
            {t('reports.actions.exportCsv', { defaultValue: 'Export CSV' })}
          </Button>
          <PrintButton id={`${id}-print-button`} size="sm" variant="outline" />
        </div>
      </div>

      <PortalReportMetrics metrics={metrics} />

      {truncatedNote ? (
        <p id={`${id}-truncated`} className="text-xs text-[rgb(var(--color-text-500))]">
          {truncatedNote}
        </p>
      ) : null}

      {SECTIONS.map((section) => (
        <div
          key={section}
          id={`${id}-section-${section}`}
          className="rounded-md border border-[rgb(var(--color-border-200))]"
        >
          <div className="flex items-center justify-between gap-3 border-b border-[rgb(var(--color-border-200))] p-4">
            <h2
              className={`text-sm font-semibold ${
                section === 'missing' && audit.missing.length > 0
                  ? 'text-[rgb(var(--color-accent-700))]'
                  : 'text-[rgb(var(--color-text-900))]'
              }`}
            >
              {sectionLabel(section)}
            </h2>
            <span className="text-sm font-medium text-[rgb(var(--color-text-700))]">{audit[section].length}</span>
          </div>
          {audit[section].length === 0 ? (
            <p className="p-4 text-sm text-[rgb(var(--color-text-500))]">
              {t('reports.audits.sectionEmpty', { defaultValue: 'Nothing in this list.' })}
            </p>
          ) : (
            <div className="overflow-x-auto">
              <table className="min-w-full divide-y divide-[rgb(var(--color-border-200))] text-sm">
                <thead className="bg-[rgb(var(--color-border-100))]">
                  <tr>
                    {columns.map((column) => (
                      <th
                        key={column.key}
                        className="px-4 py-3 text-left font-medium text-[rgb(var(--color-text-600))]"
                      >
                        {column.header}
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody className="divide-y divide-[rgb(var(--color-border-200))]">
                  {audit[section].map((item, index) => (
                    <tr key={item.asset_id ?? `${section}-redacted-${index}`}>
                      {columns.map((column) => (
                        <td key={column.key} className="px-4 py-3 text-[rgb(var(--color-text-700))]">
                          {column.render(item)}
                        </td>
                      ))}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      ))}

      <PortalReportPrintRoot>
        <PortalReportPrintHeader title={title} subtitle={subtitle} />
        <PortalReportPrintMetrics metrics={metrics} />
        {truncatedNote ? <p>{truncatedNote}</p> : null}
        {SECTIONS.map((section) => (
          <PrintableTable
            key={section}
            title={`${sectionLabel(section)} (${audit[section].length})`}
            rows={audit[section]}
            columns={columns}
            getRowKey={(row) => row.asset_id ?? `${section}-${audit[section].indexOf(row)}`}
            emptyMessage={t('reports.audits.sectionEmpty', { defaultValue: 'Nothing in this list.' })}
          />
        ))}
      </PortalReportPrintRoot>
    </div>
  );
}

export default ClientAuditReportDetail;
