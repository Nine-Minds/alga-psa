'use client';

import CoManagedSeatTrial from '@enterprise/components/co-managed/CoManagedSeatTrial';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { useSeatTrialOffer } from './useSeatTrialOffer';

/**
 * The trial card with its own offer read, for pages that show no Enable chooser (the overview).
 * `standalone` adds the page header for the trial-only root, where nothing else on the page carries one.
 */
export default function CoManagedSeatTrialSection({ clientId, onChanged, standalone }: {
  clientId?: string; onChanged?: () => void; standalone?: boolean;
}) {
  const { t } = useTranslation('msp/licensing');
  const { offer, reload } = useSeatTrialOffer(clientId);
  const card = <CoManagedSeatTrial offer={offer} onReload={reload} clientId={clientId} onChanged={onChanged} />;
  if (!standalone) return card;
  return <div id="co-managed-seat-trial-overview" className="min-w-0 max-w-5xl space-y-6">
    <header>
      <h1 className="text-3xl font-bold text-[rgb(var(--color-text-900))]">{t('coManaged.title')}</h1>
      <p className="mt-2 max-w-3xl text-sm leading-relaxed text-[rgb(var(--color-text-500))]">{t('coManaged.description')}</p>
    </header>
    {card}
  </div>;
}
