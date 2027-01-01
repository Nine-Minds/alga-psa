import type { Metadata } from 'next';
import { SettingsTab } from '@/components/settings/SettingsTab';
import { settingsTabMetadata } from '@/components/settings/settingsTabMetadata';
import TimeEntrySettings from '@alga-psa/scheduling/components/settings/time-entry/TimeEntrySettings';

export async function generateMetadata(): Promise<Metadata> {
  return settingsTabMetadata('time-entry');
}

export default function TimeEntrySettingsRoute() {
  return (
    <SettingsTab tabId="time-entry">
      <TimeEntrySettings />
    </SettingsTab>
  );
}
