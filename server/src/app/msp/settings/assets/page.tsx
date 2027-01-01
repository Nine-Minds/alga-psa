import type { Metadata } from 'next';
import { SettingsTab } from '@/components/settings/SettingsTab';
import { settingsTabMetadata } from '@/components/settings/settingsTabMetadata';
import { SettingsSections } from '@alga-psa/ui/components/SettingsSection';
import AssetTypesManager from '@alga-psa/assets/components/settings/AssetTypesManager';
import AssetStatusesManager from '@alga-psa/assets/components/settings/AssetStatusesManager';
import RemoteAccessLinksManager from '@alga-psa/assets/components/settings/RemoteAccessLinksManager';
import AssetNumberingSettings from '@alga-psa/assets/components/settings/AssetNumberingSettings';
import AssetCheckoutSettings from '@alga-psa/assets/components/settings/AssetCheckoutSettings';

export async function generateMetadata(): Promise<Metadata> {
  return settingsTabMetadata('assets');
}

export default function AssetsSettingsRoute() {
  return (
    <SettingsTab tabId="assets">
      <SettingsSections>
        <AssetTypesManager />
        <AssetStatusesManager />
        <AssetNumberingSettings />
        <AssetCheckoutSettings />
        <RemoteAccessLinksManager />
      </SettingsSections>
    </SettingsTab>
  );
}
