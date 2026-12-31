'use client';

import React from 'react';
import { Alert, AlertDescription } from '@alga-psa/ui/components/Alert';
import { SettingsSection } from '@alga-psa/ui/components/SettingsSection';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { MspSsoLoginDomainsSettings } from '@alga-psa/integrations/components/settings/integrations/MspSsoLoginDomainsSettings';
import {
  getMspSsoTenantCredentialStatus,
  type MspSsoTenantCredentialStatusResult,
} from '@alga-psa/integrations/actions/integrations/mspSsoDomainActions';

/**
 * Advanced, collapsed-by-default section under Security → Single Sign-On that hosts the
 * tenant-level login-domain routing panel (the "custom identity provider" path). Until the
 * tenant has its own IdP credentials (a Keycloak realm, or its own Google / Microsoft app) the
 * panel is inert — we say so explicitly with an info notice rather than leaving admins to
 * discover it has no effect.
 */
export function MspSsoAdvancedSection(): React.JSX.Element {
  const { t } = useTranslation('msp/profile');
  const [expanded, setExpanded] = React.useState(false);
  const [status, setStatus] = React.useState<MspSsoTenantCredentialStatusResult | null>(null);

  // Load credential status lazily, the first time the section is expanded.
  React.useEffect(() => {
    if (!expanded || status) return;
    let cancelled = false;
    (async () => {
      const result = await getMspSsoTenantCredentialStatus();
      if (!cancelled) setStatus(result);
    })();
    return () => {
      cancelled = true;
    };
  }, [expanded, status]);

  const showInertNotice = Boolean(status?.success && !status.google && !status.microsoft && !status.keycloak);

  return (
    <SettingsSection
      title={t('security.sso.advanced.title', { defaultValue: 'Advanced: custom identity provider routing' })}
      description={t('security.sso.advanced.description', {
        defaultValue:
          'Route MSP login SSO to your own identity provider using verified login domains. Required when staff sign in through your own Keycloak realm or your own Google / Microsoft application.',
      })}
      collapse={{
        id: 'msp-sso-advanced-toggle',
        collapsed: !expanded,
        onToggle: () => setExpanded((prev) => !prev),
      }}
    >
      {showInertNotice && (
        <Alert variant="info">
          <AlertDescription>
            {t('security.sso.advanced.inertNotice', {
              defaultValue:
                'No tenant identity provider is configured, so domain claims currently have no effect. Configure Keycloak above, or on Enterprise Edition your Google / Microsoft app credentials, then claim your staff login domain here.',
            })}
          </AlertDescription>
        </Alert>
      )}
      <MspSsoLoginDomainsSettings />
    </SettingsSection>
  );
}

export default MspSsoAdvancedSection;
