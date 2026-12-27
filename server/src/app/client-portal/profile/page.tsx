'use client';

import React from 'react';
import { ClientProfile, useSetClientPortalHeader } from '@alga-psa/client-portal/components';
import { SettingsPageFrame } from '@alga-psa/ui/components/SettingsPageFrame';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';

export default function ProfilePage() {
  const { t } = useTranslation('client-portal');
  // The title stands on the page, so the top bar shows none.
  useSetClientPortalHeader({ title: '' });

  return (
    <SettingsPageFrame edge="shell" title={t('profile.title')} subtitle={t('profile.pageDescription')}>
      <ClientProfile />
    </SettingsPageFrame>
  );
}
