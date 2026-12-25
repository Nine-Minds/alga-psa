'use client';

import React from 'react';
import SeatTrialReturn from '@/components/co-managed/SeatTrialReturn';
import AccountManagement from '@/empty/components/settings/account/AccountManagement';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { PageHeader } from '@alga-psa/ui/components/PageHeader';

export default function AccountPage() {
  const { t } = useTranslation('common');
  return (
    <div className="container mx-auto p-4">
      <PageHeader className="mb-6" title={t('pages.titles.accountManagement')} />
      <SeatTrialReturn />
      <AccountManagement />
    </div>
  );
}
