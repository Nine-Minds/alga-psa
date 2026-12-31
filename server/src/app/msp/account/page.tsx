'use client';

import React from 'react';
import SeatTrialReturn from '@/components/co-managed/SeatTrialReturn';
import AccountManagement from '@/empty/components/settings/account/AccountManagement';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { SettingsPageFrame } from '@alga-psa/ui/components/SettingsPageFrame';
import { SettingsSections } from '@alga-psa/ui/components/SettingsSection';

export default function AccountPage() {
  const { t } = useTranslation('common');
  return (
    <SettingsPageFrame
      edge="bottom"
      title={t('pages.titles.accountManagement')}
      subtitle={t('pages.descriptions.accountManagement')}
    >
      <SettingsSections>
        <SeatTrialReturn />
        <AccountManagement />
      </SettingsSections>
    </SettingsPageFrame>
  );
}
