'use client';

import { useTranslation } from '@alga-psa/ui/lib/i18n/client';

/** What a contact loses when it moves to another client, shown before the change is saved. */
export function ClientChangeImpactMessage({ locationCount, groupName }: { locationCount: number; groupName: string | null }) {
  const { t } = useTranslation('msp/contacts');
  return (
    <div className="space-y-2">
      {locationCount > 0 && (
        <p>
          {t('contactLocations.clientChange.message', {
            defaultValue: 'This removes {{count}} location link(s). Locations belong to a client, so they cannot follow the contact.',
            count: locationCount,
          })}
        </p>
      )}
      {groupName && (
        <p>
          {t('contactLocations.clientChange.groupMessage', {
            defaultValue: 'This removes the contact from the group “{{group}}”. Contact groups belong to a client, so they cannot follow the contact.',
            group: groupName,
          })}
        </p>
      )}
    </div>
  );
}
