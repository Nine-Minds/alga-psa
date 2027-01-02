'use client';

import React, { useEffect, useState, useCallback, useMemo } from 'react';
import { useSearchParams } from 'next/navigation';
import { ActivityFilters, ActivityPriority, ISO8601String, NotificationActivity } from "@alga-psa/types";
import { Button } from "@alga-psa/ui/components/Button";
import { Alert, AlertDescription } from "@alga-psa/ui/components/Alert";
import { SettingsSection } from "@alga-psa/ui/components/SettingsSection";
import { fetchNotificationActivities } from "@alga-psa/client-portal/actions";
import { getUnreadCountAction } from "@alga-psa/notifications/actions";
import { NotificationDetailView } from "@alga-psa/notifications/components";
import { getCurrentUser } from "@alga-psa/user-composition/actions";
import { Badge } from "@alga-psa/ui/components/Badge";
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import CustomTabs from '@alga-psa/ui/components/CustomTabs';
import { useDrawer } from '@alga-psa/ui';
import { ClientNotificationCard } from './ClientNotificationCard';
import { ListFilterToolbar } from '@alga-psa/ui/components/ListFilterToolbar';
import { dateRangeFilter, selectFilter, type ListDateRange } from '@alga-psa/ui/components/ListFilters';
import { useListController } from '@alga-psa/ui/hooks/useListController';

const NOTIFICATION_TAB_IDS = ['unread', 'all', 'read'] as const;
const DEFAULT_NOTIFICATION_TAB = 'unread';

const PRIORITIES = {
  high: ActivityPriority.HIGH,
  normal: ActivityPriority.MEDIUM,
  low: ActivityPriority.LOW,
};

/** Whole days in UTC. A period without a first day is its last day alone. */
function periodFilters({ from, to }: ListDateRange): Partial<ActivityFilters> {
  const start = from || to;
  return {
    ...(start ? { dateRangeStart: `${start}T00:00:00.000Z` as ISO8601String } : {}),
    ...(to ? { dateRangeEnd: `${to}T23:59:59.000Z` as ISO8601String } : {}),
  };
}

export function ClientNotificationsList() {
  const { t: tProfile } = useTranslation('client-portal');
  const { t: tCommon } = useTranslation('common');
  const searchParams = useSearchParams();
  const tabParam = searchParams?.get('tab');

  // Get translated tab labels
  const unreadTabLabel = tProfile('notifications.tabs.unread', 'Unread');
  const allTabLabel = tProfile('notifications.tabs.all', 'All');
  const readTabLabel = tProfile('notifications.tabs.read', 'Read');

  // Determine initial tab from URL or default to "unread"
  const initialTab = useMemo(() => {
    const requestedTab = tabParam?.toLowerCase();
    if (requestedTab && NOTIFICATION_TAB_IDS.includes(requestedTab as typeof NOTIFICATION_TAB_IDS[number])) {
      return requestedTab;
    }
    return DEFAULT_NOTIFICATION_TAB;
  }, [tabParam]);

  const [activities, setActivities] = useState<NotificationActivity[]>([]);
  const [loading, setLoading] = useState(true);
  const { openDrawer, closeDrawer } = useDrawer();
  const [error, setError] = useState<string | null>(null);
  const [activeTab, setActiveTab] = useState<string>(initialTab);

  const list = useListController({
    id: 'client-notifications',
    filters: [
      selectFilter({
        key: 'category',
        name: tProfile('notifications.filters.categoryLabel', { defaultValue: 'Category' }),
        all: 'all',
        options: [
          { value: 'all', label: tProfile('notifications.filters.allCategories', { defaultValue: 'All categories' }) },
          { value: 'tickets', label: tProfile('notifications.categories.tickets', { defaultValue: 'Tickets' }) },
          { value: 'projects', label: tProfile('notifications.categories.projects', { defaultValue: 'Projects' }) },
          { value: 'invoices', label: tProfile('notifications.categories.invoices', { defaultValue: 'Invoices' }) },
          { value: 'system', label: tProfile('notifications.categories.system', { defaultValue: 'System' }) },
        ],
      }),
      selectFilter({
        key: 'priority',
        name: tProfile('notifications.filters.priorityLabel', { defaultValue: 'Priority' }),
        all: 'all',
        options: [
          { value: 'all', label: tProfile('notifications.filters.allPriorities', { defaultValue: 'All priorities' }) },
          { value: 'high', label: tProfile('notifications.preferences.priority.high', { defaultValue: 'High' }) },
          { value: 'normal', label: tProfile('notifications.preferences.priority.normal', { defaultValue: 'Normal' }) },
          { value: 'low', label: tProfile('notifications.preferences.priority.low', { defaultValue: 'Low' }) },
        ],
      }),
      dateRangeFilter({ key: 'period', name: tProfile('notifications.filters.dateRangeLabel', { defaultValue: 'Date range' }) }),
    ],
    address: { prefix: 'notifications.' },
  });
  const { values } = list.query;
  // The tabs say read or unread, the filter row narrows each of them.
  const notificationFilters = useMemo<Partial<ActivityFilters>>(() => ({
    ...(activeTab === 'all' ? {} : { isClosed: activeTab === 'read' }),
    ...(values.category === 'all' ? {} : { search: values.category }),
    ...(values.priority === 'all' ? {} : { priority: [PRIORITIES[values.priority]] }),
    ...periodFilters(values.period),
  }), [activeTab, values]);
  const [unreadCount, setUnreadCount] = useState<number>(0);

  // Follow the URL when it changes (back/forward, deep links). A click sets the
  // tab first and the router reports the new URL later, so this must not run on
  // tab changes: it would put the old tab back.
  useEffect(() => {
    const requestedTab = tabParam?.toLowerCase();
    const targetTab = requestedTab && NOTIFICATION_TAB_IDS.includes(requestedTab as typeof NOTIFICATION_TAB_IDS[number])
      ? requestedTab
      : DEFAULT_NOTIFICATION_TAB;

    setActiveTab(targetTab);
  }, [tabParam]);

  // Fetch initial activities
  const loadActivities = useCallback(async (filters: Partial<ActivityFilters>) => {
    try {
      setLoading(true);
      setError(null);

      // Fetch notification activities using current filters
      const result = await fetchNotificationActivities(filters);

      // Sort by creation date (newest first)
      const sortedActivities = result.sort((a: NotificationActivity, b: NotificationActivity) => {
        return new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime();
      });

      setActivities(sortedActivities);
    } catch (err) {
      console.error('Error loading notification activities:', err);
      setError(tProfile('notifications.preferences.loadError', 'Failed to load preferences'));
    } finally {
      setLoading(false);
    }
  }, [tProfile]);

  // Fetch unread count
  const loadUnreadCount = useCallback(async () => {
    try {
      const user = await getCurrentUser();
      if (user) {
        const result = await getUnreadCountAction(user.tenant, user.user_id);
        setUnreadCount(result.unread_count);
      }
    } catch (err) {
      console.error('Error loading unread count:', err);
    }
  }, []);

  // Load activities initially and when filters change
  useEffect(() => {
    loadActivities(notificationFilters);
    loadUnreadCount();
  }, [notificationFilters, loadActivities, loadUnreadCount]);

  const handleRefresh = () => {
    // Reload activities with the current filters
    loadActivities(notificationFilters);
    loadUnreadCount();
  };

  const handleOpenNotification = useCallback((activity: NotificationActivity) => {
    openDrawer(
      <NotificationDetailView
        notification={activity}
        onClose={() => closeDrawer()}
      />
    );
  }, [closeDrawer, openDrawer]);

  // Handle tab change to update the list and URL
  const handleTabChange = (tabId: string) => {
    setActiveTab(tabId);

    // Update URL with the new tab
    if (typeof window !== 'undefined') {
      const params = new URLSearchParams(window.location.search);

      if (tabId === DEFAULT_NOTIFICATION_TAB) {
        // Default tab - remove from URL
        params.delete('tab');
      } else {
        params.set('tab', tabId);
      }

      const basePath = window.location.pathname;
      const newUrl = params.toString()
        ? `${basePath}?${params.toString()}`
        : basePath;
      window.history.pushState({}, '', newUrl);
    }
  };

  // Render notifications content
  const renderNotifications = () => {
    if (loading) {
      return (
        <p className="text-sm text-muted-foreground">{tCommon('common.loading')}</p>
      );
    }

    if (error) {
      return (
        <Alert variant="destructive">
          <AlertDescription>{error}</AlertDescription>
        </Alert>
      );
    }

    if (activities.length === 0) {
      return (
        <p className="text-sm text-muted-foreground">{tProfile('notifications.noNotifications')}</p>
      );
    }

    return (
      <div className="grid grid-cols-1 gap-field">
        {activities.map(activity => (
          <ClientNotificationCard
            key={activity.id}
            activity={activity}
            onActionComplete={handleRefresh}
            onOpen={handleOpenNotification}
          />
        ))}
      </div>
    );
  };

  const tabContent = [
    {
      id: 'unread',
      label: unreadTabLabel,
      content: renderNotifications()
    },
    {
      id: 'all',
      label: allTabLabel,
      content: renderNotifications()
    },
    {
      id: 'read',
      label: readTabLabel,
      content: renderNotifications()
    }
  ];

  const tabStyles = {
    trigger: "px-4 py-2 text-sm font-medium text-gray-500 hover:text-gray-700 hover:border-gray-300 focus:outline-none focus:text-gray-700 focus:border-gray-300 border-b-2 border-transparent",
    activeTrigger: "data-[state=active]:border-blue-500 data-[state=active]:text-blue-600"
  };

  return (
    <SettingsSection
      title={(
        <span className="flex items-center gap-toolbar">
          {tProfile('notifications.title')}
          {unreadCount > 0 && (
            <Badge variant="default" className="bg-blue-500">
              {unreadCount}
            </Badge>
          )}
        </span>
      )}
      description={tProfile('notifications.description')}
      actions={(
        <Button
          id="refresh-notifications-button"
          variant="outline"
          onClick={handleRefresh}
          disabled={loading}
          aria-label={tCommon('common.refresh', 'Refresh')}
        >
          {tCommon('common.refresh', 'Refresh')}
        </Button>
      )}
    >
      <ListFilterToolbar controller={list} />

      {/* Tabs for filtering notifications */}
      <CustomTabs
        tabs={tabContent}
        defaultTab={activeTab}
        onTabChange={handleTabChange}
        tabStyles={tabStyles}
      />
    </SettingsSection>
  );
}
