'use client';

import React from 'react';
import { Alert, AlertDescription } from '@alga-psa/ui/components/Alert';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import type { SalesbuildrFeatureUser } from '../../../../lib/actions/integrations/salesbuildrActions';

/** Whose name a feature works under. Null until it has been saved once. */
export function SalesbuildrFeatureUserNote({ id, user }: { id: string; user: SalesbuildrFeatureUser | null }): React.JSX.Element {
  const { t } = useTranslation('msp/integrations');
  if (user && !user.usable) {
    return (
      <Alert variant="warning" id={id}>
        <AlertDescription>
          {user.name ? t('integrations.salesbuildr.settings.owner.unusable', { name: user.name }) : t('integrations.salesbuildr.settings.owner.missing')}
        </AlertDescription>
      </Alert>
    );
  }
  return (
    <p id={id} className="text-xs text-muted-foreground">
      {user ? t('integrations.salesbuildr.settings.owner.current', { name: user.name }) : t('integrations.salesbuildr.settings.owner.you')}
    </p>
  );
}
