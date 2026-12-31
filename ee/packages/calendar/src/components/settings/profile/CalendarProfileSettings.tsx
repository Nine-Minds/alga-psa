'use client';

import { SettingsSections } from '@alga-psa/ui/components/SettingsSection';
import CalendarSharingSettings from '@alga-psa/scheduling/components/schedule/sharing/CalendarSharingSettings';
import {
  CalendarIntegrationsSettings,
  type CalendarIntegrationsSettingsProps,
} from '../../calendar/CalendarIntegrationsSettings';

export default function CalendarProfileSettings({ getMicrosoftAdminConsentUrl }: CalendarIntegrationsSettingsProps = {}) {
  return (
    <SettingsSections>
      <CalendarSharingSettings />
      <CalendarIntegrationsSettings getMicrosoftAdminConsentUrl={getMicrosoftAdminConsentUrl} />
    </SettingsSections>
  );
}
