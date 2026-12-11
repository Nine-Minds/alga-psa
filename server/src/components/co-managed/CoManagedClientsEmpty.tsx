'use client';

import { Users } from 'lucide-react';
import { Button } from '@alga-psa/ui/components/Button';
import { EmptyState } from '@alga-psa/ui/components/EmptyState';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';

/** The co-managed clients table with no rows: a search that matched nothing, or no clients yet. */
export function CoManagedClientsEmpty({ search, onClearSearch }: { search: string; onClearSearch?: () => void }) {
  const { t } = useTranslation('msp/licensing');
  const searching = search.trim().length > 0;
  return <div id="co-managed-overview-empty" className="rounded-xl border border-[rgb(var(--color-border-200))] bg-[rgb(var(--color-card))]">
    <EmptyState icon={<Users className="h-6 w-6" />}
      title={searching
        ? t('coManaged.overview.empty', { defaultValue: 'No co-managed clients match this search.' })
        : t('coManaged.overview.emptyNone', { defaultValue: 'No co-managed clients yet' })}
      description={searching ? undefined : t('coManaged.overview.emptyNoneDescription',
        { defaultValue: 'Open a client record and set up co-managed IT on its Co-managed tab to see it here.' })}
      action={searching && onClearSearch
        ? <Button id="co-managed-overview-clear-search" variant="outline" size="sm" onClick={onClearSearch}>
            {t('coManaged.overview.clearSearch', { defaultValue: 'Clear search' })}</Button>
        : undefined} />
  </div>;
}
