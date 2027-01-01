'use client';

import React, { useEffect, useState } from 'react';
import { useSearchParams } from 'next/navigation';
import CustomTabs from '@alga-psa/ui/components/CustomTabs';
import { ServiceHistoryTab } from './tabs/ServiceHistoryTab';
import { SoftwareInventoryTab } from './tabs/SoftwareInventoryTab';
import { MaintenanceSchedulesTab } from './tabs/MaintenanceSchedulesTab';
import { RelatedAssetsTab } from './tabs/RelatedAssetsTab';
import { DocumentsPasswordsTab } from './tabs/DocumentsPasswordsTab';
import { AssetTimeline } from './AssetTimeline';
import type { Asset } from '@alga-psa/types';
import { History, LayoutGrid, CalendarDays, Network, Lock } from 'lucide-react';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';

interface AssetDetailTabsProps {
  asset: Asset;
}

const DEFAULT_TAB = 'service-history';

export const AssetDetailTabs: React.FC<AssetDetailTabsProps> = ({ asset }) => {
  const { t } = useTranslation('msp/assets');
  const searchParams = useSearchParams();
  const tabParam = searchParams?.get('tab');

  // Determine initial active tab based on URL parameter
  const [activeTab, setActiveTab] = useState<string>(() => tabParam?.toLowerCase() || DEFAULT_TAB);

  // Follow the URL when it changes (back/forward, deep links). A click sets the
  // tab first and the router reports the new URL later, so this must not run on
  // tab changes: it would put the old tab back and load both tabs again.
  useEffect(() => {
    const targetTab = tabParam?.toLowerCase() || DEFAULT_TAB;
    setActiveTab((currentTab) => (currentTab === targetTab ? currentTab : targetTab));
  }, [tabParam]);

  const updateURL = (tabId: string) => {
    // Build new URL with tab parameter
    const currentSearchParams = new URLSearchParams(window.location.search);

    if (tabId !== DEFAULT_TAB) {
      currentSearchParams.set('tab', tabId);
    } else {
      currentSearchParams.delete('tab');
    }

    // Construct the new URL preserving the current path
    const newUrl = currentSearchParams.toString()
      ? `${window.location.pathname}?${currentSearchParams.toString()}`
      : window.location.pathname;

    window.history.pushState({}, '', newUrl);
  };

  const handleTabChange = (tabId: string) => {
    setActiveTab(tabId);
    updateURL(tabId);
  };

  const tabs = [
    {
      id: 'service-history',
      label: t('assetDetailTabs.tabs.serviceHistory', { defaultValue: 'Service history' }),
      icon: History,
      content: <ServiceHistoryTab asset={asset} />
    },
    {
      id: 'software',
      label: t('assetDetailTabs.tabs.software', { defaultValue: 'Software' }),
      icon: LayoutGrid,
      content: <SoftwareInventoryTab asset={asset} />
    },
    {
      id: 'maintenance',
      label: t('assetDetailTabs.tabs.maintenance', { defaultValue: 'Maintenance' }),
      icon: CalendarDays,
      content: <MaintenanceSchedulesTab assetId={asset.asset_id} />
    },
    {
      id: 'related-assets',
      label: t('assetDetailTabs.tabs.relatedAssets', { defaultValue: 'Related assets' }),
      icon: Network,
      content: <RelatedAssetsTab asset={asset} />
    },
    {
      id: 'documents-passwords',
      label: t('assetDetailTabs.tabs.documentsPasswords', {
        defaultValue: 'Documents & passwords'
      }),
      icon: Lock,
      content: <DocumentsPasswordsTab asset={asset} />
    },
    {
      // Replaces the old Audit Log tab: record changes are one lane of a
      // merged spine, alongside service, maintenance and system milestones.
      id: 'timeline',
      label: t('assetDetailTabs.tabs.timeline', { defaultValue: 'Timeline' }),
      icon: History,
      content: <AssetTimeline id="asset-detail-timeline" asset={asset} />
    }
  ];

  return (
    <div className="mt-block">
      <CustomTabs
        defaultTab={activeTab}
        tabs={tabs}
        onTabChange={handleTabChange}
      />
    </div>
  );
};
