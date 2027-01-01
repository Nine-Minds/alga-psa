'use client';

import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { SettingsFact, SettingsFacts, SettingsPart } from '@alga-psa/ui/components/SettingsSection';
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
    <SettingsPart
      title={t(`importExport.migration.${section}.title`, { defaultValue: retained ? 'History retained' : 'History in the source package' })}
      help={t(`importExport.migration.${section}.description`, {
        defaultValue:
          retained ? 'Counts verified against saved records for this import, including records reused on a re-run. Failed or discarded values are excluded.' : 'Source-package counts before applying. Invalid dates or conflicting numbers may not be retained; review the warnings and results.',
      })}
    >
      <SettingsFacts>
        {entries.map((entry) => (
          <SettingsFact key={entry.key} label={entry.label}>
            <span className="font-medium tabular-nums">{entry.value}</span>
          </SettingsFact>
        ))}
      </SettingsFacts>
    </SettingsPart>
  );
};

export default MigrationCarriedSummary;
