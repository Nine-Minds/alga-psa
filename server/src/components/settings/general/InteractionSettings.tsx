'use client';


import React, { useState, useEffect } from 'react';
import { useSearchParams } from 'next/navigation';
import CustomTabs from '@alga-psa/ui/components/CustomTabs';
import { useTabCrumb } from '@alga-psa/ui/components/RecordCrumb';
import InteractionTypesSettings from './InteractionTypeSettings';
import InteractionStatusSettings from './InteractionStatusSettings';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';

const INTERACTION_TAB_IDS = ['interaction-types', 'interaction-statuses'] as const;
const DEFAULT_INTERACTION_TAB = 'interaction-types';

const InteractionSettings = (): React.JSX.Element => {
  const { t } = useTranslation('msp/settings');
  const searchParams = useSearchParams();
  const sectionParam = searchParams?.get('section');

  // Determine initial active tab based on URL parameter
  const [activeTab, setActiveTab] = useState<string>(() => {
    const requestedTab = sectionParam?.toLowerCase();
    return requestedTab && INTERACTION_TAB_IDS.includes(requestedTab as typeof INTERACTION_TAB_IDS[number])
      ? requestedTab
      : DEFAULT_INTERACTION_TAB;
  });

  // Follow the URL when it changes (back/forward, deep links). A click sets the
  // tab first and the router reports the new URL later, so this must not run on
  // tab changes: it would put the old tab back and load both tabs again.
  useEffect(() => {
    const requestedTab = sectionParam?.toLowerCase();
    const targetTab = requestedTab && INTERACTION_TAB_IDS.includes(requestedTab as typeof INTERACTION_TAB_IDS[number])
      ? requestedTab
      : DEFAULT_INTERACTION_TAB;
    setActiveTab((currentTab) => (currentTab === targetTab ? currentTab : targetTab));
  }, [sectionParam]);

  const tabs = [
    {
      id: 'interaction-types',
      label: t('interactions.tabs.types'),
      content: <InteractionTypesSettings />
    },
    {
      id: 'interaction-statuses',
      label: t('interactions.tabs.statuses'),
      content: <InteractionStatusSettings />
    }
  ];
  useTabCrumb(tabs.find((tab) => tab.id === activeTab)?.label);

  const updateURL = (tabId: string) => {
    // Build new URL with tab and section parameters
    const currentSearchParams = new URLSearchParams(window.location.search);

    if (tabId !== DEFAULT_INTERACTION_TAB) {
      currentSearchParams.set('section', tabId);
    } else {
      currentSearchParams.delete('section');
    }

    // Stay on this route's path: server actions post to the current URL.
    const query = currentSearchParams.toString();
    const newUrl = query
      ? `${window.location.pathname}?${query}`
      : window.location.pathname;

    window.history.pushState({}, '', newUrl);
  };

  return (
    <div className="p-6 bg-[rgb(var(--color-app-ground))] min-h-screen">
      <h2 className="text-xl font-bold mb-4 text-gray-800">{t('interactions.title')}</h2>
      <CustomTabs
        tabs={tabs}
        defaultTab={activeTab}
        onTabChange={(tabId) => {
          setActiveTab(tabId);
          updateURL(tabId);
        }}
      />
    </div>
  );
};

export default InteractionSettings;
