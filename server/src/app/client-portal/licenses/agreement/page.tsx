import type { Metadata } from 'next';
import { redirect } from 'next/navigation';
import { getServerTranslation } from '@alga-psa/ui/lib/i18n/serverOnly';
import { getCurrentUser } from '@alga-psa/user-composition/actions';
import { isFeatureFlagEnabled } from '@alga-psa/core';
import { isLicenseDistributionTenant } from '@alga-psa/licensing';
import AgreementAcceptancePage from '@alga-psa/client-portal/components/agreements/AgreementAcceptancePage';

const CLICKWRAP_RELEASE_FLAG = 'release-v1.5-feature';

export async function generateMetadata(): Promise<Metadata> {
  const { t } = await getServerTranslation(undefined, 'metadata');

  return {
    title: t('clientPortal.licenses.agreementTitle', {
      defaultValue: 'Accept Master Terms',
    }),
  };
}

// Clickwrap acceptance for the Master Terms (29.8.73). Behind the release flag:
// when the flag is off the route behaves like it does not exist (redirect back
// to the dashboard), matching the neighbouring client-portal gated routes.
export default async function AgreementPage() {
  const user = await getCurrentUser();
  // Distribution tenant only, checked before the flag (sync, no I/O).
  const enabled =
    !!user &&
    isLicenseDistributionTenant(user.tenant) &&
    (await isFeatureFlagEnabled(CLICKWRAP_RELEASE_FLAG, {
      tenantId: user.tenant,
      userId: user.user_id,
    }));

  if (!enabled) {
    redirect('/client-portal/dashboard');
  }

  return <AgreementAcceptancePage />;
}
