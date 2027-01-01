'use client';

import React from 'react';
import UserProfile from '@/components/settings/profile/UserProfile';
import { DashboardOnboardingSectionPreference } from '@alga-psa/onboarding/components';
import { useProduct } from '@/context/ProductContext';
import { isOnboardingPreferenceEligible } from '@/components/settings/profile/profileTabEligibility';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { SettingsPageFrame } from '@alga-psa/ui/components/SettingsPageFrame';
import { SettingsSections } from '@alga-psa/ui/components/SettingsSection';

export default function ProfilePage() {
  const { t } = useTranslation('msp/settings');
  const { surfaceKind } = useProduct();
  return (
    <SettingsPageFrame
      edge="bottom"
      title={t('profile.pageTitle')}
      subtitle={t('profile.pageDescription')}
    >
      <SettingsSections>
        <UserProfile />
        {isOnboardingPreferenceEligible(surfaceKind) && <DashboardOnboardingSectionPreference />}
      </SettingsSections>
    </SettingsPageFrame>
  );
}
