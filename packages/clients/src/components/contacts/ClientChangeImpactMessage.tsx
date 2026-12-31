'use client';

import { useTranslation } from '@alga-psa/ui/lib/i18n/client';

/** What a contact loses when it moves to another client, shown before the change is saved. */
export function ClientChangeImpactMessage({ locationCount, groupNames }: { locationCount: number; groupNames: string[] }) {
  const { t } = useTranslation('msp/contacts');
  return (
    <div className="space-y-text">
      {locationCount > 0 && (
        <p>
          {t('contactLocations.clientChange.message', {
            defaultValue: 'This removes {{count}} location link(s). Locations belong to a client, so they cannot follow the contact.',
            count: locationCount,
          })}
        </p>
      )}
      {groupNames.length > 0 && (
        <p data-record-list className="[overflow-wrap:anywhere]">
          {t('contactLocations.clientChange.groupsMessage', {
            defaultValue: 'This removes the contact from its contact groups: {{groups}}. Contact groups belong to a client, so they cannot follow the contact.',
            groups: groupNames.join(', '),
          })}
        </p>
      )}
    </div>
  );
}
