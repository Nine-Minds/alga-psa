'use client';


import { useState, useCallback, useEffect } from 'react';
import { useSearchParams } from 'next/navigation';
import { CustomTabs } from "@alga-psa/ui/components/CustomTabs";
import { SettingsPageFrame } from "@alga-psa/ui/components/SettingsPageFrame";
import { useTabCrumb } from "@alga-psa/ui/components/RecordCrumb";
import ViewSwitcher, { ViewSwitcherOption } from "@alga-psa/ui/components/ViewSwitcher";
import { NotificationSettings } from "@alga-psa/notifications/components/settings/NotificationSettings";
import { EmailTemplates } from "@alga-psa/notifications/components/settings/EmailTemplates";
import { EmailBrandingTab } from "@alga-psa/notifications/components/settings/EmailBrandingTab";
import { NotificationCategories } from "@alga-psa/notifications/components/settings/NotificationCategories";
import { InternalNotificationCategories } from "@alga-psa/notifications/components/settings/InternalNotificationCategories";
import { TelemetrySettings } from "@alga-psa/ui/components/settings/telemetry/TelemetrySettings";
import { useUnsavedChanges } from "@alga-psa/ui";
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { useProduct } from '@/context/ProductContext';

type NotificationView = 'email' | 'internal';

const EMAIL_NOTIFICATION_TAB_IDS = ['settings', 'email-templates', 'categories', 'telemetry'] as const;
const INTERNAL_NOTIFICATION_TAB_IDS = ['categories'] as const;

const ALGA_DESK_EMAIL_TAB_IDS = ['settings', 'categories', 'telemetry'] as const;

export default function NotificationsTab() {
  return <NotificationsTabContent />;
}

function NotificationsTabContent() {
  const { t } = useTranslation('msp/settings');
  const searchParams = useSearchParams();
  const viewParam = searchParams?.get('view');
  const sectionParam = searchParams?.get('section');
  const { productCode } = useProduct();
  const isAlgaDesk = productCode === 'algadesk';

  // Determine initial view based on URL parameter
  const getInitialView = (): NotificationView => {
    if (viewParam === 'internal') return 'internal';
    return 'email';
  };

  // Determine initial tab based on URL parameter and view
  const getInitialTab = (view: NotificationView): string => {
    const requestedTab = sectionParam?.toLowerCase();
    const emailTabIds = isAlgaDesk ? ALGA_DESK_EMAIL_TAB_IDS : EMAIL_NOTIFICATION_TAB_IDS;
    const validTabs: readonly string[] = view === 'email'
      ? [...emailTabIds, ...(isAlgaDesk ? [] : ['email-branding'])]
      : INTERNAL_NOTIFICATION_TAB_IDS;
    const defaultTab = view === 'email' ? 'settings' : 'categories';

    if (requestedTab && validTabs.includes(requestedTab)) {
      return requestedTab;
    }

    return defaultTab;
  };

  const initialView = getInitialView();
  const [currentView, setCurrentView] = useState<NotificationView>(initialView);
  const [currentTab, setCurrentTab] = useState<string>(getInitialTab(initialView));
  const { confirmNavigation } = useUnsavedChanges();

  // Follow the URL when it changes (back/forward, deep links). A click sets the
  // view and tab first and the router reports the new URL later, so this must not
  // run on those changes: it would put the old tab back and load both tabs again.
  useEffect(() => {
    const newView = getInitialView();
    const newTab = getInitialTab(newView);

    setCurrentView((view) => (view === newView ? view : newView));
    setCurrentTab((tab) => (tab === newTab ? tab : newTab));
    // eslint-disable-next-line react-hooks/exhaustive-deps -- the helpers read only these values
  }, [viewParam, sectionParam, isAlgaDesk]);

  // Update URL when view or tab changes
  const updateURL = useCallback((view: NotificationView, tabId: string) => {
    const currentSearchParams = new URLSearchParams(window.location.search);

    // Update view parameter
    if (view === 'internal') {
      currentSearchParams.set('view', 'internal');
    } else {
      currentSearchParams.delete('view');
    }

    // Update section parameter
    const defaultSlug = view === 'email' ? 'settings' : 'categories';

    if (tabId !== defaultSlug) {
      currentSearchParams.set('section', tabId);
    } else {
      currentSearchParams.delete('section');
    }

    // Keep the tab=notifications parameter
    if (!currentSearchParams.has('tab')) {
      currentSearchParams.set('tab', 'notifications');
    }

    const newUrl = `/msp/settings?${currentSearchParams.toString()}`;
    window.history.pushState({}, '', newUrl);
  }, []);

  const viewOptions: ViewSwitcherOption<NotificationView>[] = [
    { value: 'email', label: t('notifications.viewSwitcher.email') },
    { value: 'internal', label: t('notifications.viewSwitcher.internal') },
  ];

  // Handle view change with confirmation
  const handleViewChange = useCallback((newView: NotificationView) => {
    if (newView === currentView) return;

    confirmNavigation(() => {
      setCurrentView(newView);
      // Reset to first tab of new view
      const newTab = newView === 'email' ? 'settings' : 'categories';
      setCurrentTab(newTab);
      updateURL(newView, newTab);
    });
  }, [currentView, confirmNavigation, updateURL]);

  // Handle tab change with confirmation
  const handleTabChange = useCallback((newTab: string) => {
    if (newTab === currentTab) return;

    confirmNavigation(() => {
      setCurrentTab(newTab);
      updateURL(currentView, newTab);
    });
  }, [currentTab, currentView, confirmNavigation, updateURL]);

  const emailTabContent = [
    {
      id: 'settings',
      label: t('notifications.emailTabs.settings'),
      content: <NotificationSettings />,
    },
    ...(isAlgaDesk ? [] : [{
      id: 'email-templates',
      label: t('notifications.emailTabs.emailTemplates'),
      content: <EmailTemplates />,
    }]),
    ...(isAlgaDesk ? [] : [{
      id: 'email-branding',
      label: t('notifications.emailTabs.emailBranding'),
      content: <EmailBrandingTab />,
    }]),
    {
      id: 'categories',
      label: t('notifications.emailTabs.categories'),
      content: <NotificationCategories />,
    },
    {
      id: 'telemetry',
      label: t('notifications.emailTabs.telemetry'),
      content: <TelemetrySettings />,
    },
  ];

  const internalTabContent = [
    {
      id: 'categories',
      label: t('notifications.internalTabs.categories'),
      content: <InternalNotificationCategories />,
    },
  ];

  const visibleTabs = currentView === 'email' ? emailTabContent : internalTabContent;
  useTabCrumb(visibleTabs.find((tab) => tab.id === currentTab)?.label);

  return (
    <SettingsPageFrame
      title={t('notifications.title')}
      subtitle={currentView === 'email'
        ? t('notifications.description.email')
        : t('notifications.description.internal')}
      actions={(
        <ViewSwitcher
          currentView={currentView}
          onChange={handleViewChange}
          options={viewOptions}
        />
      )}
    >
      <CustomTabs
        key={currentView}
        tabs={visibleTabs}
        value={currentTab}
        onTabChange={handleTabChange}
      />
    </SettingsPageFrame>
  );
}
