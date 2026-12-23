'use client';


import React, { useState, useEffect } from 'react';
import { useSearchParams } from 'next/navigation';
import CustomTabs from '@alga-psa/ui/components/CustomTabs';
import { useTabCrumb } from '@alga-psa/ui/components/RecordCrumb';
import ChecklistTemplatesSettings from './ChecklistTemplatesSettings';
import ExternalSystemsSettings from './ExternalSystemsSettings';
import BoardsSettings from '@alga-psa/tickets/components/settings/BoardsSettings';
import CategoriesSettings from '@alga-psa/tickets/components/settings/CategoriesSettings';
import DisplaySettings from '@alga-psa/tickets/components/settings/DisplaySettings';
import NumberingSettings from '@alga-psa/reference-data/components/settings/NumberingSettings';
import PrioritySettings from '@alga-psa/reference-data/components/settings/PrioritySettings';
import { getSlaPolicies } from '@alga-psa/sla/actions/slaActions';
import { clearEmailSenderRoute, listEmailSenders, listSelectableSenders, setEmailSenderRoute } from '@alga-psa/integrations/emailSenderActions';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { useProduct } from '@/context/ProductContext';

const TICKETING_TAB_IDS = ['display', 'ticket-numbering', 'boards', 'priorities', 'categories', 'checklist-templates', 'external-systems'] as const;
const DEFAULT_TICKETING_TAB = 'display';

const TicketingSettingsRefactored = (): React.JSX.Element => {
  const { t } = useTranslation('msp/settings');
  const { isAlgaDesk } = useProduct();
  const searchParams = useSearchParams();
  const sectionParam = searchParams?.get('section');

  // Determine initial active tab based on URL parameter
  const [activeTab, setActiveTab] = useState<string>(() => {
    const requestedTab = sectionParam?.toLowerCase();
    return requestedTab && TICKETING_TAB_IDS.includes(requestedTab as typeof TICKETING_TAB_IDS[number])
      ? requestedTab
      : DEFAULT_TICKETING_TAB;
  });

  // Follow the URL when it changes (back/forward, deep links). A click sets the
  // tab first and the router reports the new URL later, so this must not run on
  // tab changes: it would put the old tab back and load both tabs again.
  useEffect(() => {
    const requestedTab = sectionParam?.toLowerCase();
    const targetTab = requestedTab && TICKETING_TAB_IDS.includes(requestedTab as typeof TICKETING_TAB_IDS[number])
      ? requestedTab
      : DEFAULT_TICKETING_TAB;
    setActiveTab((currentTab) => (currentTab === targetTab ? currentTab : targetTab));
  }, [sectionParam]);

  const tabs = [
    {
      id: 'display',
      label: t('ticketing.tabs.display'),
      content: <DisplaySettings />
    },
    {
      id: 'ticket-numbering',
      label: t('ticketing.tabs.ticketNumbering'),
      content: <NumberingSettings entityType="TICKET" />
    },
    {
      id: 'boards',
      label: t('ticketing.tabs.boards'),
      content: <BoardsSettings isAlgaDesk={isAlgaDesk} getSlaPolicies={getSlaPolicies} listEmailSenders={listEmailSenders} listSelectableSenders={listSelectableSenders} setEmailSenderRoute={setEmailSenderRoute} clearEmailSenderRoute={clearEmailSenderRoute} />
    },
    {
      id: 'priorities',
      label: t('ticketing.tabs.priorities'),
      content: <PrioritySettings initialPriorityType="ticket" />
    },
    {
      id: 'categories',
      label: t('ticketing.tabs.categories'),
      content: <CategoriesSettings />
    },
    {
      id: 'checklist-templates',
      label: t('ticketing.tabs.checklistTemplates'),
      content: <ChecklistTemplatesSettings />
    },
    {
      id: 'external-systems',
      label: t('ticketing.tabs.externalSystems'),
      content: <ExternalSystemsSettings />
    }
  ];
  useTabCrumb(tabs.find((tab) => tab.id === activeTab)?.label);

  const updateURL = (tabId: string) => {
    // Build new URL with tab and section parameters
    const currentSearchParams = new URLSearchParams(window.location.search);
    
    if (tabId !== DEFAULT_TICKETING_TAB) {
      currentSearchParams.set('section', tabId);
    } else {
      currentSearchParams.delete('section');
    }

    // Keep existing tab parameter
    const newUrl = currentSearchParams.toString() 
      ? `/msp/settings?${currentSearchParams.toString()}`
      : '/msp/settings?tab=ticketing';
    
    window.history.pushState({}, '', newUrl);
  };

  return (
    <div className="p-6 bg-[rgb(var(--color-app-ground))] min-h-screen">
      <h2 className="text-xl font-bold mb-4 text-gray-800">{t('ticketing.title')}</h2>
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

export default TicketingSettingsRefactored;
