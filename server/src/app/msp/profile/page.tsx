'use client';

import React from 'react';
import UserProfile from '@/components/settings/profile/UserProfile';
import { DashboardOnboardingSectionPreference } from '@alga-psa/onboarding/components';
import { useProduct } from '@/context/ProductContext';
import { isOnboardingPreferenceEligible } from '@/components/settings/profile/profileTabEligibility';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { PageHeader } from '@alga-psa/ui/components/PageHeader';

export default function ProfilePage() {
  const { t } = useTranslation('msp/settings');
  const { surfaceKind } = useProduct();
  return (
    <div className="container mx-auto p-4">
      <PageHeader className="mb-6" title={t('profile.pageTitle')} />
      <UserProfile />
      {isOnboardingPreferenceEligible(surfaceKind) && <DashboardOnboardingSectionPreference />}
    </div>
  );
}
