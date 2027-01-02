'use client';

import dynamic from 'next/dynamic';
import Spinner from '@alga-psa/ui/components/Spinner';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { getMicrosoftEmailAdminConsentUrl } from '../../../actions/integrations/microsoftEmailSetupActions';
import { isCalendarEnterpriseEdition } from '../../../lib/calendarAvailability';

function CalendarLoadingPlaceholder() {
  const { t } = useTranslation('msp/integrations');
  return (
    <div className="flex items-center gap-toolbar">
      <Spinner size="sm" />
      <span className="text-sm text-muted-foreground">
        {t('integrations.calendar.enterprise.loading', { defaultValue: 'Loading calendar settings...' })}
      </span>
    </div>
  );
}

const EnterpriseCalendarIntegrationsSettings = dynamic(
  () => import('@alga-psa/ee-calendar/components').then((mod) => mod.CalendarIntegrationsSettings),
  {
    loading: () => <CalendarLoadingPlaceholder />,
    ssr: false,
  }
);

export function CalendarEnterpriseIntegrationSettings() {
  if (!isCalendarEnterpriseEdition()) {
    return null;
  }

  return <EnterpriseCalendarIntegrationsSettings getMicrosoftAdminConsentUrl={getMicrosoftEmailAdminConsentUrl} />;
}
