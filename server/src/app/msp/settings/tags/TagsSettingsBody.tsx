'use client';

import React from 'react';
import { SettingsSection } from '@alga-psa/ui/components/SettingsSection';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { TagDisplaySettings } from '@alga-psa/tags/components/TagDisplaySettings';

export default function TagsSettingsBody(): React.JSX.Element {
  const { t } = useTranslation('msp/settings');
  return (
    <SettingsSection
      title={t('tagDisplay.title', 'Display on chips')}
      description={t('tagDisplay.subtitle', 'Tags shown next to contacts and clients in ticket lists, ticket headers and pickers.')}
    >
      <TagDisplaySettings />
    </SettingsSection>
  );
}
