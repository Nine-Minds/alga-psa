'use client';

import { useEffect, useState } from 'react';
import Link from 'next/link';
import { ClipboardCheck } from 'lucide-react';
import { Button } from '@alga-psa/ui/components/Button';
import { Card, CardContent } from '@alga-psa/ui/components/Card';
import { Skeleton } from '@alga-psa/ui/components/Skeleton';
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
import { useSetClientPortalHeader } from '../layout/ClientPortalPageContext';

const isReturnedActionError = (
  value: unknown,
): value is { readonly actionError: string } | { readonly permissionError: string } =>
  isActionMessageError(value) || isActionPermissionError(value);

const PAGE_SIZE = 25;

/**
 * The site audits the provider has shared with this client, newest first.
 *
 * A run only appears here once the MSP shares it, and disappears again the
 * moment they stop: the server filters on that at read time.
 */
export function ClientAuditReportList({ id = 'client-audit-report-list' }: { id?: string }) {
  const { t } = useTranslation('client-portal');
  const { formatDate } = useFormatters();
  const [audits, setAudits] = useState<ClientSharedAuditSummary[] | null>(null);
  const [total, setTotal] = useState(0);
  const [page, setPage] = useState(1);
  const [error, setError] = useState<string | null>(null);
  const [restricted, setRestricted] = useState(false);

  useSetClientPortalHeader({
    title: t('reports.audits.title', { defaultValue: 'Site audits' }),
  });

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

  if (error) {
    return (
      <div id={`${id}-error`} role="alert" className="rounded-md border border-[rgb(var(--color-border-200))] p-6">
        <p className="text-sm text-[rgb(var(--color-text-700))]">{error}</p>
      </div>
    );
  }

  if (!audits) {
    return (
      <div id={`${id}-loading`} className="space-y-3">
        <Skeleton className="h-16" />
        <Skeleton className="h-16" />
        <Skeleton className="h-16" />
      </div>
    );
  }

  if (audits.length === 0) {
    return (
      <Card id={`${id}-empty`}>
        <CardContent className="flex flex-col items-center gap-2 py-10 text-center">
          <ClipboardCheck className="h-8 w-8 text-[rgb(var(--color-text-400))]" />
          <p className="text-sm text-[rgb(var(--color-text-600))]">
            {restricted
              ? t('reports.audits.emptyRestricted', {
                  defaultValue:
                    'A site audit covers every device at a location, so it is shown only to people who can see all of your devices. Your access is limited to some of them.',
                })
              : t('reports.audits.empty', {
                  defaultValue: 'Your provider has not shared a site audit with you yet.',
                })}
          </p>
        </CardContent>
      </Card>
    );
  }

  const lastPage = Math.max(1, Math.ceil(total / PAGE_SIZE));

  return (
    <div id={id} className="space-y-3">
      <p className="text-sm text-[rgb(var(--color-text-500))]">
        {t('reports.audits.intro', {
          defaultValue: 'Each audit lists the devices found at a site, and the ones that were not.',
        })}
      </p>
      <ul className="space-y-3">
        {audits.map((audit) => (
          <li key={audit.audit_id}>
            <Link
              prefetch={false}
              id={`${id}-open-${audit.audit_id}`}
              href={`/client-portal/reports/audits/${audit.audit_id}`}
              className="block rounded-md border border-[rgb(var(--color-border-200))] p-4 hover:border-[rgb(var(--color-primary-400))]"
            >
              <div className="flex flex-wrap items-baseline justify-between gap-2">
                <span className="font-medium text-[rgb(var(--color-text-900))]">
                  {audit.location
                    || t('reports.audits.noLocation', { defaultValue: 'All locations' })}
                </span>
                <span className="text-sm text-[rgb(var(--color-text-500))]">
                  {formatDate(audit.completed_at ?? audit.started_at, { dateStyle: 'medium', timeStyle: 'short' })}
                </span>
              </div>
              <div className="mt-2 flex flex-wrap gap-4 text-sm text-[rgb(var(--color-text-600))]">
                <span>
                  {t('reports.audits.counts.present', { defaultValue: 'Found: {{count}}', count: audit.present_count })}
                </span>
                <span className={audit.missing_count > 0 ? 'font-medium text-[rgb(var(--color-accent-700))]' : undefined}>
                  {t('reports.audits.counts.missing', { defaultValue: 'Missing: {{count}}', count: audit.missing_count })}
                </span>
                <span>
                  {t('reports.audits.counts.unexpected', {
                    defaultValue: 'Unexpected: {{count}}',
                    count: audit.unexpected_count,
                  })}
                </span>
              </div>
            </Link>
          </li>
        ))}
      </ul>
      {lastPage > 1 ? (
        <div className="flex items-center justify-between gap-2">
          <Button
            id={`${id}-previous-button`}
            variant="outline"
            size="sm"
            disabled={page <= 1}
            onClick={() => setPage((current) => Math.max(1, current - 1))}
          >
            {t('reports.actions.previous', { defaultValue: 'Previous' })}
          </Button>
          <span className="text-sm text-[rgb(var(--color-text-500))]">
            {t('reports.audits.pageOf', { defaultValue: 'Page {{page}} of {{total}}', page, total: lastPage })}
          </span>
          <Button
            id={`${id}-next-button`}
            variant="outline"
            size="sm"
            disabled={page >= lastPage}
            onClick={() => setPage((current) => Math.min(lastPage, current + 1))}
          >
            {t('reports.actions.next', { defaultValue: 'Next' })}
          </Button>
        </div>
      ) : null}
    </div>
  );
}

export default ClientAuditReportList;
