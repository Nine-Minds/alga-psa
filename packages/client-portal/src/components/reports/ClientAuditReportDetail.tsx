'use client';

import { useCallback, useEffect, useMemo, useState } from 'react';
import Link from 'next/link';
import { ArrowLeft } from 'lucide-react';
import type { ColumnDefinition } from '@alga-psa/types';
import { Button } from '@alga-psa/ui/components/Button';
import { CustomTabs } from '@alga-psa/ui/components/CustomTabs';
import { DataTable } from '@alga-psa/ui/components/DataTable';
import { PrintableTable, type PrintableTableColumn } from '@alga-psa/ui/components/PrintableTable';
import { csvFilename, type CsvDocument } from '@alga-psa/ui/lib/csv';
import {
  getErrorMessage,
  isActionMessageError,
  isActionPermissionError,
} from '@alga-psa/ui/lib/errorHandling';
import { useFormatters, useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { useRegisterReportCsv } from '@alga-psa/ui/lib/reportCsv';
import {
  getClientSharedAudit,
  type ClientSharedAuditDetail as ClientSharedAuditDetailData,
  type ClientSharedAuditItem,
} from '@alga-psa/client-portal/actions';
import {
  PortalReportLoading,
  PortalReportMetrics,
  PortalReportPrintHeader,
  PortalReportPrintMetrics,
  PortalReportPrintRoot,
} from './reportChrome';

const isReturnedActionError = (
  value: unknown,
): value is { readonly actionError: string } | { readonly permissionError: string } =>
  isActionMessageError(value) || isActionPermissionError(value);

type TranslateFn = (key: string, options?: Record<string, unknown>) => string;

const TYPE_KEYS: Record<string, { key: string; defaultValue: string }> = {
  workstation: { key: 'devices.types.workstation', defaultValue: 'Workstations' },
  server: { key: 'devices.types.server', defaultValue: 'Servers' },
  mobile_device: { key: 'devices.types.mobile', defaultValue: 'Mobile' },
  printer: { key: 'devices.types.printer', defaultValue: 'Printers' },
  network_device: { key: 'devices.types.network', defaultValue: 'Network' },
};

type Section = 'present' | 'missing' | 'unexpected';

const SECTIONS: Section[] = ['present', 'missing', 'unexpected'];

const PAGE_SIZE = 25;

function typeLabelFor(slug: string | null | undefined, t: TranslateFn): string {
  if (!slug) return '—';
  const entry = TYPE_KEYS[slug];
  return entry ? t(entry.key, { defaultValue: entry.defaultValue }) : slug.replace(/[_-]+/g, ' ');
}

function sectionLabelFor(section: Section, t: TranslateFn): string {
  switch (section) {
    case 'present':
      return t('reports.audits.sections.present', { defaultValue: 'Devices found' });
    case 'missing':
      return t('reports.audits.sections.missing', { defaultValue: 'Devices not found' });
    default:
      return t('reports.audits.sections.unexpected', { defaultValue: 'Devices not expected here' });
  }
}

function redactedLabelFor(t: TranslateFn): string {
  return t('reports.audits.redactedDevice', { defaultValue: 'A device that is not in your inventory' });
}

function serialOf(item: ClientSharedAuditItem): string {
  return item.device ? [item.device.serial_number, item.device.asset_tag].filter(Boolean).join(' / ') : '';
}

/**
 * One shared site audit: what the walk found, what it could not find, and what
 * was on site that it did not expect.
 *
 * A device in the "unexpected" list that is not part of this client's inventory
 * is shown as an unnamed row — it is somebody else's equipment, and the count
 * is the whole of what this client needs from it. The three lists are read the
 * way the MSP reads them: counted in the header, then one segment at a time.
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
  const [section, setSection] = useState<Section>('present');
  const [page, setPage] = useState(1);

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

  const typeLabel = useCallback((slug: string | null | undefined) => typeLabelFor(slug, t), [t]);
  const sectionLabel = useCallback((value: Section) => sectionLabelFor(value, t), [t]);
  const redactedLabel = redactedLabelFor(t);

  // The shell's Export CSV button exports all three lists, not just the open segment.
  useRegisterReportCsv(useMemo(() => (audit ? () => buildAuditCsv(audit, t) : null), [audit, t]));

  const printColumns = useMemo<PrintableTableColumn<ClientSharedAuditItem>[]>(
    () => [
      {
        key: 'device',
        header: t('reports.warranty.columns.device', { defaultValue: 'Device' }),
        render: (row) => (row.device ? row.device.name || row.device.asset_id : redactedLabel),
      },
      {
        key: 'type',
        header: t('devices.columns.type', { defaultValue: 'Type' }),
        render: (row) => (row.device ? typeLabel(row.device.asset_type) : '—'),
      },
      {
        key: 'serial',
        header: t('reports.warranty.columns.serial', { defaultValue: 'Serial / tag' }),
        render: (row) => serialOf(row) || '—',
      },
      {
        key: 'location',
        header: t('devices.columns.location', { defaultValue: 'Location' }),
        render: (row) => (row.device ? row.device.location || '—' : '—'),
      },
    ],
    [t, typeLabel, redactedLabel],
  );

  const columns = useMemo<ColumnDefinition<ClientSharedAuditItem>[]>(
    () => [
      {
        title: t('reports.warranty.columns.device', { defaultValue: 'Device' }),
        dataIndex: 'asset_id',
        // The id is a uuid, so sorting it would shuffle the list rather than order it by name.
        sortable: false,
        render: (_value: string | null, row: ClientSharedAuditItem) =>
          row.device ? (
            <span className="font-medium text-[rgb(var(--color-text-900))]">
              {row.device.name || row.device.asset_id}
            </span>
          ) : (
            <span className="italic text-[rgb(var(--color-text-500))]">{redactedLabel}</span>
          ),
      },
      {
        title: t('devices.columns.type', { defaultValue: 'Type' }),
        dataIndex: 'device',
        id: 'device_type',
        sortable: false,
        render: (_value: unknown, row: ClientSharedAuditItem) =>
          row.device ? typeLabelFor(row.device.asset_type, t) : '—',
      },
      {
        title: t('reports.warranty.columns.serial', { defaultValue: 'Serial / tag' }),
        dataIndex: 'device',
        id: 'device_serial',
        sortable: false,
        render: (_value: unknown, row: ClientSharedAuditItem) => serialOf(row) || '—',
      },
      {
        title: t('devices.columns.location', { defaultValue: 'Location' }),
        dataIndex: 'device',
        id: 'device_location',
        sortable: false,
        render: (_value: unknown, row: ClientSharedAuditItem) => (row.device ? row.device.location || '—' : '—'),
      },
    ],
    [t, redactedLabel],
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

  const backLink = (
    <Button id={`${id}-list-button`} asChild variant="ghost" size="sm">
      <Link prefetch={false} href="/client-portal/reports/audits">
        <ArrowLeft className="mr-1 h-4 w-4" />
        {t('reports.audits.backToList', { defaultValue: 'Back to site audits' })}
      </Link>
    </Button>
  );

  if (error) {
    return (
      <div id={`${id}-error`} role="alert" className="rounded-md border border-[rgb(var(--color-border-200))] p-6">
        <p className="text-sm text-[rgb(var(--color-text-700))]">{error}</p>
      </div>
    );
  }

  if (missing) {
    return (
      <div
        id={`${id}-unavailable`}
        className="flex flex-col items-center gap-3 rounded-md border border-[rgb(var(--color-border-200))] py-10 text-center"
      >
        <p className="text-sm text-[rgb(var(--color-text-600))]">
          {t('reports.audits.unavailable', { defaultValue: 'This site audit is no longer available.' })}
        </p>
        <Button id={`${id}-back-button`} asChild variant="outline" size="sm">
          <Link prefetch={false} href="/client-portal/reports/audits">
            {t('reports.audits.backToList', { defaultValue: 'Back to site audits' })}
          </Link>
        </Button>
      </div>
    );
  }

  if (!audit) return <PortalReportLoading id={`${id}-loading`} />;

  const auditDate = formatDate(audit.completed_at ?? audit.started_at, {
    dateStyle: 'medium',
    timeStyle: 'short',
  });
  const location = audit.location || t('reports.audits.noLocation', { defaultValue: 'All locations' });
  const title = t('reports.audits.detailTitle', { defaultValue: 'Site audit' });
  const subtitle = t('reports.audits.detailSubtitle', {
    defaultValue: '{{location}} — {{date}}',
    location,
    date: auditDate,
  });
  // The lists carry a capped number of devices while the counts above cover the
  // whole walk, so say which is which rather than let a reader add up rows.
  const truncatedNote = audit.truncated
    ? t('reports.audits.truncated', {
        defaultValue:
          'Showing {{count}} devices, with any missing or unexpected ones first; the counts above cover the whole audit.',
        count: audit.present.length + audit.missing.length + audit.unexpected.length,
      })
    : null;
  const items = audit[section];

  return (
    <div id={id} className="space-y-4">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div>
          <p className="text-sm font-medium text-[rgb(var(--color-text-900))]">{location}</p>
          <p className="text-sm text-[rgb(var(--color-text-500))]">
            {t('reports.audits.auditedOn', { defaultValue: 'Audited {{date}}', date: auditDate })}
          </p>
        </div>
        {backLink}
      </div>

      <PortalReportMetrics metrics={metrics} />

      {truncatedNote ? (
        <p id={`${id}-truncated`} className="text-xs text-[rgb(var(--color-text-500))]">
          {truncatedNote}
        </p>
      ) : null}

      {/* One list at a time with its count on the tab, the way the MSP reads the same three
          segments — three stacked tables made the page a scroll past mostly empty ones. */}
      <CustomTabs
        idPrefix={`${id}-segments`}
        value={section}
        onTabChange={(value) => {
          setSection(value as Section);
          setPage(1);
        }}
        tabs={SECTIONS.map((key) => ({
          id: key,
          label: (
            <span className="inline-flex items-center gap-1.5">
              {sectionLabel(key)}
              <span className="rounded-full bg-[rgb(var(--color-border-100))] px-1.5 text-xs">
                {audit[key].length}
              </span>
            </span>
          ),
          content: null,
        }))}
      />

      {items.length === 0 ? (
        <p id={`${id}-section-${section}-empty`} className="rounded-md border border-[rgb(var(--color-border-200))] p-4 text-sm text-[rgb(var(--color-text-500))]">
          {t('reports.audits.sectionEmpty', { defaultValue: 'Nothing in this list.' })}
        </p>
      ) : (
        <div id={`${id}-section-${section}`}>
          <DataTable
            id={`${id}-items-table`}
            data={items}
            columns={columns}
            pagination
            currentPage={page}
            pageSize={PAGE_SIZE}
            onPageChange={setPage}
          />
        </div>
      )}

      <PortalReportPrintRoot>
        <PortalReportPrintHeader title={title} subtitle={subtitle} />
        <PortalReportPrintMetrics metrics={metrics} />
        {truncatedNote ? <p>{truncatedNote}</p> : null}
        {SECTIONS.map((key) => (
          <PrintableTable
            key={key}
            title={`${sectionLabel(key)} (${audit[key].length})`}
            rows={audit[key]}
            columns={printColumns}
            getRowKey={(row) => row.asset_id ?? `${key}-${audit[key].indexOf(row)}`}
            emptyMessage={t('reports.audits.sectionEmpty', { defaultValue: 'Nothing in this list.' })}
          />
        ))}
      </PortalReportPrintRoot>
    </div>
  );
}

/** All three lists, whichever segment is open on screen. */
export function buildAuditCsv(audit: ClientSharedAuditDetailData, t: TranslateFn): CsvDocument {
  const redacted = redactedLabelFor(t);
  return {
    filename: csvFilename(['site-audit', audit.audit_id]),
    sections: [
      {
        title: t('reports.audits.detailTitle', { defaultValue: 'Site audit' }),
        headers: [
          t('reports.audits.columns.result', { defaultValue: 'Result' }),
          t('reports.warranty.columns.device', { defaultValue: 'Device' }),
          t('devices.columns.type', { defaultValue: 'Type' }),
          t('reports.warranty.columns.serial', { defaultValue: 'Serial / tag' }),
          t('devices.columns.location', { defaultValue: 'Location' }),
        ],
        rows: SECTIONS.flatMap((section) =>
          audit[section].map((item) => [
            sectionLabelFor(section, t),
            item.device ? item.device.name : redacted,
            item.device ? typeLabelFor(item.device.asset_type, t) : '',
            serialOf(item),
            item.device ? item.device.location : '',
          ]),
        ),
      },
    ],
  };
}

export default ClientAuditReportDetail;
