'use client';

import BackNav from '@alga-psa/ui/components/BackNav';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@alga-psa/ui/components/Card';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { ProviderCredentialsWorkbench } from '@alga-psa/integrations/components/settings/integrations/ProviderCredentialsWorkbench';

/**
 * Customer-owned Google / Microsoft application credentials for a co-managed
 * workspace.
 *
 * Scope is deliberately one capability wide. `/msp/settings/integrations` hosts
 * the same workbench, but also accounting, RMM, payments and the other
 * integration categories the co-managed capability boundary excludes, so that
 * route stays denied and this route renders the provider workbench alone.
 *
 * The workbench and every server action beneath it are the ones PSA uses; this
 * component adds no persistence and relaxes no guard. Product boundary is the
 * route rule, RBAC is `system_settings:update` inside the actions, and tenant
 * ownership and secret redaction are the actions' own.
 */
export default function CoManagedProviderSetup(): React.JSX.Element {
  const { t } = useTranslation('msp/settings');
  const isEnterpriseEdition = process.env.NEXT_PUBLIC_EDITION === 'enterprise';

  return (
    <div className="mx-auto max-w-5xl space-y-4 px-6 py-6">
      <Card>
        <CardHeader>
          <div className="flex items-center gap-3">
            <BackNav id="co-managed-providers-back-to-email" href="/msp/settings/email" backTo="emailSettings" />
            <div className="min-w-0 space-y-1.5">
              <CardTitle>{t('coManaged.providers.title', { defaultValue: 'Email and identity providers' })}</CardTitle>
              <CardDescription>
                {t('coManaged.providers.description', {
                  defaultValue:
                    'Register your own Google or Microsoft application for inbound email, and staff sign-in. These credentials belong to your workspace.',
                })}
              </CardDescription>
            </div>
          </div>
        </CardHeader>
        <CardContent>
          <ProviderCredentialsWorkbench canUseTeams={isEnterpriseEdition} isEnterpriseEdition={isEnterpriseEdition} />
        </CardContent>
      </Card>
    </div>
  );
}
