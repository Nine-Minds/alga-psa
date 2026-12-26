// server/src/components/settings/SettingsPage.tsx
'use client'

/* global process */

import React, { Suspense, useEffect, useMemo, useState } from 'react';
import dynamic from 'next/dynamic';
import { Settings, Users, MessageSquare, Bell, Puzzle, FlaskConical } from 'lucide-react';
import type { TabContent } from "@alga-psa/ui/components/CustomTabs";
import { FeatureUpgradeNotice } from '@alga-psa/ui/components/tier-gating/FeatureUpgradeNotice';
import GeneralSettings from './general/GeneralSettings';
import SettingsTabSkeleton from '@alga-psa/ui/components/skeletons/SettingsTabSkeleton';
import { SettingsPageFrame } from '@alga-psa/ui/components/SettingsPageFrame';
import { UnsavedChangesProvider } from "@alga-psa/ui";
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import NotificationsTab from './general/NotificationsTab';
import ExtensionManagement from '@/components/settings/extensions/ExtensionManagement';
import { useTier } from '@/context/TierContext';
import { TIER_FEATURES, FEATURE_MINIMUM_TIER } from '@alga-psa/types';
import { useProduct } from '@/context/ProductContext';
import { getAllowedSettingsTabIds } from '@/lib/settingsProductTabs';
import { getSettingsTab } from './settingsTabsRegistry';

// Heavy settings tabs have moved to their own /msp/settings/<id> route segments so a route
// only pulls the feature graph it renders (see settingsTabsRegistry.ts). The tabs that remain
// here are the general landing tab, the already-lazy (dynamic, ssr:false) tabs — which barely
// touch the server-reference manifest — plus notifications and extensions.

function TicketingSettingsLoading() {
  const { t } = useTranslation('msp/settings');
  return <SettingsTabSkeleton title={t('tabs.ticketingSettings')} description={t('tabs.loadingTicketing')} />;
}

function TeamManagementLoading() {
  const { t } = useTranslation('msp/settings');
  return <SettingsTabSkeleton title={t('tabs.teamManagement')} description={t('tabs.loadingTeam')} showTabs={false} />;
}

function ExperimentalFeaturesLoading() {
  const { t } = useTranslation('msp/settings');
  return <SettingsTabSkeleton title={t('tabs.experimentalFeatures')} description={t('tabs.loadingExperimental')} showTabs={false} />;
}

// Dynamic imports for heavy settings components
const TicketingSettings = dynamic(() => import('./general/TicketingSettings'), {
  loading: () => <TicketingSettingsLoading />,
  ssr: false
});

const TeamManagement = dynamic(() => import('./general/TeamManagement'), {
  loading: () => <TeamManagementLoading />,
  ssr: false
});

const ExperimentalFeaturesSettings = dynamic(() => import('./general/ExperimentalFeaturesSettings'), {
  loading: () => <ExperimentalFeaturesLoading />,
  ssr: false
});

import { useSearchParams } from 'next/navigation';

type SettingsTabContent = TabContent & {
  requiredFeature?: TIER_FEATURES;
  /** The body renders `SettingsPageFrame` itself, because its header changes with what it shows. */
  ownFrame?: boolean;
};

// Wrapper component with UnsavedChangesProvider
type SettingsPageProps = {
  initialTabParam?: string;
};

const SettingsPage = ({ initialTabParam }: SettingsPageProps): React.JSX.Element => {
  const { t } = useTranslation('msp/settings');
  return (
    <UnsavedChangesProvider
      dialogTitle={t('unsavedChanges.title')}
      dialogMessage={t('unsavedChanges.message')}
    >
      <SettingsPageContent initialTabParam={initialTabParam} />
    </UnsavedChangesProvider>
  );
};

// Main content component
const SettingsPageContent = ({ initialTabParam }: SettingsPageProps): React.JSX.Element =>  {
  const { t } = useTranslation('msp/settings');
  const searchParams = useSearchParams();
  const tabParam = searchParams?.get('tab') ?? initialTabParam;
  const { hasFeature } = useTier();
  const { productCode } = useProduct();
  const isAlgaDesk = productCode === 'algadesk';
  const allowedTabIds = useMemo(() => getAllowedSettingsTabIds(productCode), [productCode]);

  const baseTabContent: SettingsTabContent[] = [
    {
      id: 'general',
      label: t('tabs.general'),
      icon: Settings,
      content: <GeneralSettings />,
    },
    {
      id: 'experimental-features',
      label: t('tabs.experimentalFeatures'),
      icon: FlaskConical,
      content: (
        <Suspense
          fallback={
            <SettingsTabSkeleton
              title={t('tabs.experimentalFeatures')}
              description={t('tabs.loadingExperimental')}
              showTabs={false}
            />
          }
        >
          <ExperimentalFeaturesSettings />
        </Suspense>
      ),
    },
    {
      id: 'teams',
      label: t('tabs.teams'),
      icon: Users,
      content: (
        <Suspense fallback={<SettingsTabSkeleton title={t('tabs.teamManagement')} description={t('tabs.loadingTeam')} showTabs={false} />}>
          <TeamManagement />
        </Suspense>
      ),
    },
    {
      id: 'ticketing',
      label: t('tabs.ticketing'),
      icon: MessageSquare,
      content: (
        <Suspense fallback={<SettingsTabSkeleton title={t('tabs.ticketingSettings')} description={t('tabs.loadingTicketing')} />}>
          <TicketingSettings />
        </Suspense>
      ),
    },
    {
      id: 'notifications',
      label: t('tabs.notifications'),
      icon: Bell,
      content: <NotificationsTab />,
      ownFrame: true,
    },
  ];

  // Always include an "Extensions" tab.
  // - EE: full Manage + Install sub-tabs
  // - OSS: enterprise-only stub
  const extensionsTab: SettingsTabContent = {
    id: 'extensions',
    label: t('tabs.extensions'),
    icon: Puzzle,
    requiredFeature: TIER_FEATURES.EXTENSIONS,
    content: <ExtensionManagement />,
    ownFrame: true,
  };

  const allTabs = useMemo(() => {
    const tabs = [...baseTabContent, extensionsTab];
    if (!isAlgaDesk) {
      return tabs;
    }

    return tabs.filter((tab) => allowedTabIds.has(tab.id));
  }, [allowedTabIds, baseTabContent, extensionsTab, isAlgaDesk]);

  const initialTabId = useMemo(() => {
    const requestedTab = tabParam?.toLowerCase();

    if (requestedTab && allTabs.some(tab => tab.id === requestedTab)) {
      return requestedTab;
    }

    return 'general';
  }, [allTabs, tabParam]);

  const [activeTab, setActiveTab] = useState<string>(initialTabId);

  useEffect(() => {
    setActiveTab((prev) => (prev === initialTabId ? prev : initialTabId));
  }, [initialTabId]);

  const activeTabContent = allTabs.find(tab => tab.id === activeTab);
  const isLocked = Boolean(activeTabContent?.requiredFeature && !hasFeature(activeTabContent.requiredFeature));
  const activeTabBody = useMemo(() => {
    if (!activeTabContent) {
      return null;
    }

    if (isLocked && activeTabContent.requiredFeature) {
      return (
        <FeatureUpgradeNotice
          // TabContent.label is ReactNode (it can carry inline chrome like a
          // count pill); the notice needs plain text, so fall back to the id.
          featureName={typeof activeTabContent.label === 'string' ? activeTabContent.label : activeTabContent.id}
          requiredTier={FEATURE_MINIMUM_TIER[activeTabContent.requiredFeature]}
        />
      );
    }

    return activeTabContent.content;
  }, [activeTabContent, isLocked]);

  if (activeTabContent?.ownFrame && !isLocked) {
    return <>{activeTabBody}</>;
  }

  const meta = getSettingsTab(activeTab);
  return (
    <SettingsPageFrame
      title={t(meta?.headingKey ?? meta?.labelKey ?? 'tabs.settingsFallback')}
      subtitle={meta?.descriptionKey ? t(meta.descriptionKey) : undefined}
    >
      {activeTabBody}
    </SettingsPageFrame>
  );
};

export default SettingsPage;
