'use client';

import { useEffect, useMemo, useState } from 'react';
import { useRouter } from 'next/navigation';
import { ClipboardCheck } from 'lucide-react';
import type { ColumnDefinition } from '@alga-psa/types';
import { DataTable } from '@alga-psa/ui/components/DataTable';
import {
  getErrorMessage,
  isActionMessageError,
  isActionPermissionError,
} from '@alga-psa/ui/lib/errorHandling';
import { useFormatters, useTranslation } from '@alga-psa/ui/lib/i18n/client';
import {
  listClientSharedAudits,
  type ClientSharedAuditSummary,
} from '@alga-psa/client-portal/actions';
import { PortalReportLoading } from './reportChrome';

const isReturnedActionError = (
  value: unknown,
): value is { readonly actionError: string } | { readonly permissionError: string } =>
  isActionMessageError(value) || isActionPermissionError(value);

const PAGE_SIZE = 25;

/**
 * The site audits the provider has shared with this client, newest first.
 *
 * A run only appears here once the MSP shares it, and disappears again the
 * moment they stop: the server filters on that at read time. Same table, same
 * columns and the same row-opens-the-run behaviour as the MSP's audit list.
 */
export function ClientAuditReportList({ id = 'client-audit-report-list' }: { id?: string }) {
  const router = useRouter();
  const { t } = useTranslation('client-portal');
  const { formatDate } = useFormatters();
  const [audits, setAudits] = useState<ClientSharedAuditSummary[] | null>(null);
  const [total, setTotal] = useState(0);
  const [page, setPage] = useState(1);
  const [error, setError] = useState<string | null>(null);
  const [restricted, setRestricted] = useState(false);

  useEffect(() => {
    let cancelled = false;
    setAudits(null);
    (async () => {
      try {
        const result = await listClientSharedAudits({ page, limit: PAGE_SIZE });
        if (cancelled) return;
        if (isReturnedActionError(result)) {
          setError(getErrorMessage(result));
          return;
        }
        setAudits(result.audits);
        setTotal(result.total);
        setRestricted(result.restrictedByAssetScope);
      } catch {
        if (!cancelled) {
          setError(t('reports.errors.load', { defaultValue: 'This report could not be loaded. Please try again.' }));
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [page, t]);

  const columns = useMemo<ColumnDefinition<ClientSharedAuditSummary>[]>(
    () => [
      {
        title: t('devices.columns.location', { defaultValue: 'Location' }),
        dataIndex: 'location',
        render: (value: string | null) => (
          <span className="font-medium text-[rgb(var(--color-text-900))]">
            {value || t('reports.audits.noLocation', { defaultValue: 'All locations' })}
          </span>
        ),
      },
      {
        title: t('reports.audits.columns.audited', { defaultValue: 'Audited' }),
        dataIndex: 'completed_at',
        render: (_value: string | null, row: ClientSharedAuditSummary) =>
          formatDate(row.completed_at ?? row.started_at, { dateStyle: 'medium', timeStyle: 'short' }),
      },
      {
        title: t('reports.audits.sections.present', { defaultValue: 'Devices found' }),
        dataIndex: 'present_count',
      },
      {
        title: t('reports.audits.sections.missing', { defaultValue: 'Devices not found' }),
        dataIndex: 'missing_count',
        render: (value: number) => (
          <span className={value > 0 ? 'font-medium text-[rgb(var(--color-accent-700))]' : undefined}>{value}</span>
        ),
      },
      {
        title: t('reports.audits.sections.unexpected', { defaultValue: 'Devices not expected here' }),
        dataIndex: 'unexpected_count',
      },
    ],
    [t, formatDate],
  );

  if (error) {
    return (
      <div id={`${id}-error`} role="alert" className="rounded-md border border-[rgb(var(--color-border-200))] p-6">
        <p className="text-sm text-[rgb(var(--color-text-700))]">{error}</p>
      </div>
    );
  }

  if (!audits) return <PortalReportLoading id={`${id}-loading`} metrics={0} />;

  if (audits.length === 0) {
    return (
      <div
        id={`${id}-empty`}
        className="flex flex-col items-center gap-2 rounded-md border border-[rgb(var(--color-border-200))] py-10 text-center"
      >
        <ClipboardCheck className="h-8 w-8 text-[rgb(var(--color-text-400))]" />
        <p className="max-w-prose text-sm text-[rgb(var(--color-text-600))]">
          {restricted
            ? t('reports.audits.emptyRestricted', {
                defaultValue:
                  'A site audit covers every device at a location, so it is shown only to people who can see all of your devices. Your access is limited to some of them.',
              })
            : t('reports.audits.empty', {
                defaultValue: 'Your provider has not shared a site audit with you yet.',
              })}
        </p>
      </div>
    );
  }

  return (
    <div id={id} className="space-y-3">
      <p className="text-sm text-[rgb(var(--color-text-500))]">
        {t('reports.audits.intro', {
          defaultValue: 'Each audit lists the devices found at a site, and the ones that were not.',
        })}
      </p>
      <DataTable
        id={`${id}-table`}
        data={audits}
        columns={columns}
        pagination
        currentPage={page}
        pageSize={PAGE_SIZE}
        totalItems={total}
        onPageChange={setPage}
        onRowClick={(audit) => router.push(`/client-portal/reports/audits/${audit.audit_id}`)}
      />
    </div>
  );
}

export default ClientAuditReportList;
