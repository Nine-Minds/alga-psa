'use client';

/**
 * CE Stub for Account Management Page
 * In CE builds, this page shows a placeholder
 */

import React from 'react';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { ListPageHeading, ListPage } from '@alga-psa/ui/components/ListToolbar';
import AccountManagement from '../../../components/settings/account/AccountManagement';

export default function AccountPage() {
  const { t } = useTranslation('msp/account');

  return (
    <ListPage>
      <ListPageHeading title={t('page.title')} />
      <div className="space-y-block">
        <AccountManagement />
      </div>
    </ListPage>
  );
}
