'use client';

import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import type { PreflightCarriedSummary } from '@/lib/migrations/types';

interface MigrationCarriedSummaryProps {
  carried: PreflightCarriedSummary | null | undefined;
}

/**
 * What ticket history this package brings with it: dates, authors and the
 * source system's own ticket numbers. Shown before the run (so an operator can
 * see it in the plan) and after it (so the results say what was kept).
 * Rendered only when the package stages tickets or comments.
 */
const MigrationCarriedSummary = ({ carried }: MigrationCarriedSummaryProps): React.JSX.Element | null => {
  const { t } = useTranslation('msp/settings');
  if (!carried) {
    return null;
  }

  const entries: Array<{ key: string; label: string; value: number }> = [
    {
      key: 'ticketCreatedAt',
      label: t('importExport.migration.carried.ticketCreatedAt', { defaultValue: 'Tickets keeping their original open date' }),
      value: carried.ticketsWithCreatedAt,
    },
    {
      key: 'ticketClosedAt',
      label: t('importExport.migration.carried.ticketClosedAt', { defaultValue: 'Tickets keeping their original close date' }),
      value: carried.ticketsWithClosedAt,
    },
    {
      key: 'ticketSourceNumber',
      label: t('importExport.migration.carried.ticketSourceNumber', { defaultValue: 'Tickets keeping the source system number' }),
      value: carried.ticketsWithSourceNumber,
    },
    {
      key: 'commentCreatedAt',
      label: t('importExport.migration.carried.commentCreatedAt', { defaultValue: 'Comments keeping their original date' }),
      value: carried.commentsWithCreatedAt,
    },
    {
      key: 'commentAuthor',
      label: t('importExport.migration.carried.commentAuthor', { defaultValue: 'Comments keeping a named author' }),
      value: carried.commentsWithResolvableAuthor,
    },
  ];

  return (
    <div className="space-y-2">
      <h4 className="text-sm font-medium text-foreground">
        {t('importExport.migration.carried.title', { defaultValue: 'History carried over' })}
      </h4>
      <p className="text-sm text-muted-foreground">
        {t('importExport.migration.carried.description', {
          defaultValue:
            'Imported tickets and comments keep these from the source system. A record whose dates cannot be applied still imports, with a warning, using the import time instead.',
        })}
      </p>
      <dl className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
        {entries.map((entry) => (
          <div key={entry.key} className="rounded-md border border-border bg-card p-3">
            <dt className="text-xs uppercase tracking-wide text-muted-foreground">{entry.label}</dt>
            <dd className="mt-1 text-lg font-semibold tabular-nums text-foreground">{entry.value}</dd>
          </div>
        ))}
      </dl>
    </div>
  );
};

export default MigrationCarriedSummary;
