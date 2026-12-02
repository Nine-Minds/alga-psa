'use client';

import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import type { PreflightCarriedSummary } from '@/lib/migrations/types';

interface MigrationCarriedSummaryProps {
  carried: PreflightCarriedSummary | null | undefined;
  retained?: boolean;
}

/**
 * What ticket history this package brings with it: dates, authors and the
 * source system's own ticket numbers. Shown before the run (so an operator can
 * see it in the plan) and after it (so the results say what was kept).
 * Rendered only when the package stages tickets or comments.
 */
const MigrationCarriedSummary = ({ carried, retained = false }: MigrationCarriedSummaryProps): React.JSX.Element | null => {
  const { t } = useTranslation('msp/settings');
  if (!carried) {
    return null;
  }

  const section = retained ? 'carried' : 'sourceHistory';
  const entries: Array<{ key: string; label: string; value: number }> = [
    {
      key: 'ticketCreatedAt',
      label: t(`importExport.migration.${section}.ticketCreatedAt`, { defaultValue: retained ? 'Tickets keeping their original open date' : 'Tickets with an opening date' }),
      value: carried.ticketsWithCreatedAt,
    },
    {
      key: 'ticketClosedAt',
      label: t(`importExport.migration.${section}.ticketClosedAt`, { defaultValue: retained ? 'Tickets keeping their original close date' : 'Tickets with a closing date' }),
      value: carried.ticketsWithClosedAt,
    },
    {
      key: 'ticketSourceNumber',
      label: t(`importExport.migration.${section}.ticketSourceNumber`, { defaultValue: retained ? 'Tickets keeping the source system number' : 'Tickets with a source number' }),
      value: carried.ticketsWithSourceNumber,
    },
    {
      key: 'commentCreatedAt',
      label: t(`importExport.migration.${section}.commentCreatedAt`, { defaultValue: retained ? 'Comments keeping their original date' : 'Comments with a date' }),
      value: carried.commentsWithCreatedAt,
    },
    {
      key: 'commentAuthor',
      label: t(`importExport.migration.${section}.commentAuthor`, { defaultValue: retained ? 'Comments keeping a named author' : 'Comments with author information' }),
      value: carried.commentsWithResolvableAuthor,
    },
  ];

  return (
    <div className="space-y-2">
      <h4 className="text-sm font-medium text-foreground">
        {t(`importExport.migration.${section}.title`, { defaultValue: retained ? 'History retained' : 'History in the source package' })}
      </h4>
      <p className="text-sm text-muted-foreground">
        {t(`importExport.migration.${section}.description`, {
          defaultValue:
            retained ? 'Counts verified against saved records for this import, including records reused on a re-run. Failed or discarded values are excluded.' : 'Source-package counts before applying. Invalid dates or conflicting numbers may not be retained; review the warnings and results.',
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
