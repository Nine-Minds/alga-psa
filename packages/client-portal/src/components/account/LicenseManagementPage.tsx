'use client';

import { useEffect, useState } from 'react';
import { useSession } from 'next-auth/react';
import { useRouter } from 'next/navigation';
import { Button } from '@alga-psa/ui/components/Button';
import { SettingsPageFrame } from '@alga-psa/ui/components/SettingsPageFrame';
import { SettingsPart, SettingsRow, SettingsSection } from '@alga-psa/ui/components/SettingsSection';
import Link from 'next/link';
import { SwitchToMSPButton } from './SwitchToMSPButton';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { useSetClientPortalHeader } from '../layout/ClientPortalPageContext';

export default function LicenseManagementPage() {
  const { data: session, status } = useSession();
  const router = useRouter();
  const { t } = useTranslation('client-portal');
  const { t: tCommon } = useTranslation('common');
  const [isLoading, setIsLoading] = useState(true);
  // The title stands on the page, so the top bar shows none.
  useSetClientPortalHeader({ title: '' });

  useEffect(() => {
    if (status === 'loading') return;

    if (!session?.user?.tenant) {
      router.push('/auth/client-portal/signin');
      return;
    }

    // For now, assume all users with a session can access this page
    // The actual permission check is done in the layout via checkClientPortalPermissions
    setIsLoading(false);
  }, [session, status, router]);

  return (
    <SettingsPageFrame
      edge="shell"
      title={t('account.licenseManagement.title')}
      subtitle={t('account.licenseManagement.subtitle')}
    >
      {isLoading || status === 'loading' ? (
        <p className="text-sm text-muted-foreground">{tCommon('common.loading', 'Loading...')}</p>
      ) : (
        <SettingsSection
          title={t('account.licenseManagement.howToPurchaseTitle')}
          description={t('account.licenseManagement.howToPurchaseDescription')}
        >
          <ol className="list-decimal space-y-head pl-indent text-sm">
            <li>{t('account.licenseManagement.step1')}</li>
            <li>{t('account.licenseManagement.step2')}</li>
            <li>{t('account.licenseManagement.step3')}</li>
            <li>{t('account.licenseManagement.step4')}</li>
          </ol>
          <SettingsPart
            title={t('account.licenseManagement.needHelpTitle')}
            help={t('account.licenseManagement.needHelpDescription')}
          >
            <SettingsRow>
              <Link href="/client-portal/dashboard">
                <Button variant="outline" id="back-to-dashboard-btn">
                  {t('account.licenseManagement.backToDashboard')}
                </Button>
              </Link>
              <SwitchToMSPButton />
            </SettingsRow>
          </SettingsPart>
        </SettingsSection>
      )}
    </SettingsPageFrame>
  );
}
