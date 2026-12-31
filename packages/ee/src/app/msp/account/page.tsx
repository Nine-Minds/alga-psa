'use client';

/**
 * CE Stub for Account Management Page
 * In CE builds, this page shows a placeholder
 */

import React from 'react';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { PageHeader } from '@alga-psa/ui/components/PageHeader';
import AccountManagement from '../../../components/settings/account/AccountManagement';

export default function AccountPage() {
  const { t } = useTranslation('msp/account');

  return (
    <div>
      <PageHeader className="mb-page-head" title={t('page.title')} />
      <AccountManagement />
    </div>
  );
}
