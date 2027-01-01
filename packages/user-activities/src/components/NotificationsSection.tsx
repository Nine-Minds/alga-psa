'use client';


import React, { useEffect, useState, useCallback, useRef, useMemo } from 'react';
import { useSearchParams } from 'next/navigation';
import { ActivityFilters, ActivityPriority, NotificationActivity } from "@alga-psa/types";
import { Button } from "@alga-psa/ui/components/Button";
import { Card, CardContent, CardHeader, CardTitle } from "@alga-psa/ui/components/Card";
import { NotificationCard } from "./NotificationCard";
import { fetchNotificationActivities, fetchNotificationActivitiesPaged } from "@alga-psa/user-activities/actions";
import { useActivityDrawer } from "./ActivityDrawerProvider";
import { getCurrentUser } from "@alga-psa/user-composition/actions";
import { Badge } from "@alga-psa/ui/components/Badge";
import Pagination from '@alga-psa/ui/components/Pagination';
import { useInternalNotifications } from "@alga-psa/notifications/hooks";
import { useSession } from 'next-auth/react';
import { ListFilterToolbar } from '@alga-psa/ui/components/ListFilterToolbar';
import { dateRangeFilter, selectFilter } from '@alga-psa/ui/components/ListFilters';
import { useListController } from '@alga-psa/ui/hooks/useListController';
import CustomTabs from '@alga-psa/ui/components/CustomTabs';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';

interface NotificationsSectionProps {
  limit?: number;
  onViewAll?: () => void;
  noCard?: boolean;
  /**
   * Full-view mode (task 29.8.46): render the numbered server-side pager and
   * priority filter chips instead of the fixed 5-item preview.
   */
  fullMode?: boolean;
}

const DEFAULT_TAB = 'unread';
// Page size for the full-view server-side pagination.
const FULL_MODE_PAGE_SIZE = 20;

// Stored notification priority 'normal' is ActivityPriority.MEDIUM.
const PRIORITIES = {
  high: ActivityPriority.HIGH,
  normal: ActivityPriority.MEDIUM,
  low: ActivityPriority.LOW,
};

export function NotificationsSection({ limit = 5, onViewAll, noCard = false, fullMode = false }: NotificationsSectionProps) {
  const { t } = useTranslation('msp/user-activities');
  const { data: session } = useSession();
  const searchParams = useSearchParams();
  const notificationTabParam = searchParams?.get('notificationTab');

  const [activities, setActivities] = useState<NotificationActivity[]>([]);
  const [loading, setLoading] = useState(true);
  const { openActivityDrawer } = useActivityDrawer();
  const [error, setError] = useState<string | null>(null);

  // Determine initial tab from URL or default to "Unread"
  const initialTab = useMemo(() => {
    return notificationTabParam?.toLowerCase() || DEFAULT_TAB;
  }, [notificationTabParam]);

  const [activeTab, setActiveTab] = useState<string>(initialTab);

  // The Unread/All/Read tabs are the read-state control, so there is no filter for it.
  const list = useListController({
    id: 'notification-activities',
    filters: [
      selectFilter({
        key: 'category',
        name: t('sections.notifications.filterDialog.fields.category', { defaultValue: 'Category' }),
        all: 'all',
        options: [
          { value: 'all', label: t('sections.notifications.filterDialog.fields.allCategories', { defaultValue: 'All categories' }) },
          ...(['tickets', 'projects', 'invoices', 'system'] as const).map((value) => ({
            value,
            label: t(`sections.notifications.filterDialog.fields.categories.${value}`, {
              defaultValue: value.charAt(0).toUpperCase() + value.slice(1),
            }),
          })),
        ],
      }),
      selectFilter({
        key: 'priority',
        name: t('sections.notifications.priority.label', { defaultValue: 'Priority' }),
        all: 'all',
        options: (['all', 'high', 'normal', 'low'] as const).map((value) => ({
          value,
          label: t(`sections.notifications.priority.${value}`, {
            defaultValue: value.charAt(0).toUpperCase() + value.slice(1),
          }),
        })),
      }),
      dateRangeFilter({
        key: 'period',
        name: t('sections.notifications.filterDialog.fields.dateRange', { defaultValue: 'Date range' }),
      }),
    ],
    address: { prefix: 'notifications.' },
  });
  const { query, setPage } = list;
  const currentPage = query.page;
  const notificationFilters = useMemo<Partial<ActivityFilters>>(() => {
    const { category, priority, period } = query.values;
    // A period without a start is its last day.
    const from = period.from || period.to;
    return {
      // The default tab: show unread only
      ...(activeTab === 'all' ? {} : { isClosed: activeTab === 'read' }),
      // LEVERAGE: friction notification-category-in-search — category is smuggled through ActivityFilters.search, which processActivities also treats as a title/description substring
      ...(category !== 'all' ? { search: category } : {}),
      ...(priority !== 'all' ? { priority: [PRIORITIES[priority]] } : {}),
      ...(from ? { dateRangeStart: `${from}T00:00:00.000Z` } : {}),
      ...(period.to ? { dateRangeEnd: `${period.to}T23:59:59.000Z` } : {}),
    };
  }, [query.values, activeTab]);

  // Full-view (flag-on) server-side pagination state.
  const [totalCount, setTotalCount] = useState(0);

  // Use real-time notifications hook to detect changes
  const tenant = session?.user?.tenant;
  const userId = session?.user?.id;
  const realTimeHook = useInternalNotifications({
    tenant: tenant || '',
    userId: userId || '',
    limit: 1, // We only need this to detect changes, not to display
    enablePolling: true
  });

  // Track previous unread count to detect changes
  const prevUnreadCountRef = useRef<number>(realTimeHook.unreadCount);
  const prevNotificationCountRef = useRef<number>(realTimeHook.notifications.length);

  // Fetch initial activities
  const loadActivities = useCallback(async (filters: Partial<ActivityFilters>) => {
    try {
      setLoading(true);
      setError(null);

      if (fullMode) {
        // Full view (flag on): server-side paginated window + total count. The
        // underlying fetch already orders newest-first (chronological).
        const offset = (currentPage - 1) * FULL_MODE_PAGE_SIZE;
        const { activities: paged, total } = await fetchNotificationActivitiesPaged(
          filters,
          offset,
          FULL_MODE_PAGE_SIZE
        );
        setActivities(paged);
        setTotalCount(total);
      } else {
        // Fetch notification activities using current filters
        const result = await fetchNotificationActivities(filters);

        // Sort by creation date (newest first)
        const sortedActivities = result.sort((a: NotificationActivity, b: NotificationActivity) => {
          return new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime();
        });

        setActivities(sortedActivities.slice(0, limit));
      }
    } catch (err) {
      console.error('Error loading notification activities:', err);
      setError(t('sections.notifications.errors.loadFailed', { defaultValue: 'Failed to load notification activities. Please try again later.' }));
    } finally {
      setLoading(false);
    }
  }, [limit, fullMode, currentPage]);

  // Load activities initially and when filters change
  useEffect(() => {
    loadActivities(notificationFilters);
  }, [notificationFilters, loadActivities]);

  // Follow the URL when it changes (back/forward, deep links). A click sets the
  // tab first and the router reports the new URL later, so this must not run on
  // tab changes: it would put the old tab back.
  useEffect(() => {
    const tabId = notificationTabParam?.toLowerCase() || DEFAULT_TAB;
    if (tabId !== activeTab) {
      setActiveTab(tabId);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- runs on URL changes only; see above
  }, [notificationTabParam]);

  // Watch for changes in real-time notifications and auto-refresh
  useEffect(() => {
    // Skip initial render
    if (prevUnreadCountRef.current === undefined) {
      prevUnreadCountRef.current = realTimeHook.unreadCount;
      prevNotificationCountRef.current = realTimeHook.notifications.length;
      return;
    }

    // Check if unread count or notification count changed
    const unreadCountChanged = prevUnreadCountRef.current !== realTimeHook.unreadCount;
    const notificationCountChanged = prevNotificationCountRef.current !== realTimeHook.notifications.length;

    if (unreadCountChanged || notificationCountChanged) {
      console.log('Notifications changed, auto-refreshing list...');
      loadActivities(notificationFilters);
      prevUnreadCountRef.current = realTimeHook.unreadCount;
      prevNotificationCountRef.current = realTimeHook.notifications.length;
    }
  }, [realTimeHook.unreadCount, realTimeHook.notifications.length, loadActivities, notificationFilters]);

  const handleRefresh = () => {
    // Reload activities with the current filters
    loadActivities(notificationFilters);
    // Real-time hook will automatically update unread count
  };

  // Handle tab change to update URL
  const handleTabChange = (tabId: string) => {
    setActiveTab(tabId);
    setPage(1);

    // Update URL with the new tab
    if (typeof window !== 'undefined') {
      const params = new URLSearchParams(window.location.search);
      if (tabId !== DEFAULT_TAB) {
        params.set('notificationTab', tabId);
      } else {
        params.delete('notificationTab');
      }
      const newUrl = params.toString()
        ? `${window.location.pathname}?${params.toString()}`
        : window.location.pathname;
      window.history.pushState({}, '', newUrl);
    }
  };

  const headerContent = (
    <div className="flex flex-row items-center justify-between px-card-x pb-card-head pt-card-y">
      <div className="flex items-center gap-toolbar">
        {!noCard && <h3 className="text-lg font-semibold">{t('sections.notifications.title', { defaultValue: 'Notifications' })}</h3>}
        {realTimeHook.unreadCount > 0 && (
          <Badge variant="primary">
            {realTimeHook.unreadCount}
          </Badge>
        )}
      </div>
      <div className="flex items-center gap-toolbar">
        <Button
          id="refresh-notifications-button"
          variant="outline"
          size="sm"
          onClick={handleRefresh}
          disabled={loading}
          aria-label={t('sections.notifications.ariaLabels.refresh', { defaultValue: 'Refresh notifications' })}
        >
          {t('sections.notifications.actions.refresh', { defaultValue: 'Refresh' })}
        </Button>
        <Button
          id="view-all-notifications-button"
          variant="outline"
          size="sm"
          onClick={onViewAll}
        >
          {t('sections.notifications.actions.viewAll', { defaultValue: 'View all' })}
        </Button>
      </div>
    </div>
  );

  // Render notifications content
  const renderNotifications = () => {
    const body = (() => {
      if (loading) {
        return (
          <div className="flex justify-center items-center h-40">
            <p className="text-gray-500">{t('sections.notifications.states.loading', { defaultValue: 'Loading notification activities...' })}</p>
          </div>
        );
      }

      if (error) {
        return (
          <div className="flex justify-center items-center h-40">
            <p className="text-destructive">{error}</p>
          </div>
        );
      }

      if (activities.length === 0) {
        return (
          <div className="flex justify-center items-center h-40">
            <p className="text-gray-500">{t('sections.notifications.states.empty', { defaultValue: 'No notification activities found' })}</p>
          </div>
        );
      }

      return (
        <div className="grid grid-cols-1 gap-block">
          {activities.map(activity => (
            <NotificationCard
              key={activity.id}
              activity={activity}
              onViewDetails={() => openActivityDrawer(activity)}
              onActionComplete={handleRefresh}
            />
          ))}
        </div>
      );
    })();

    const inlineFilters = <ListFilterToolbar controller={list} className="mb-block" />;

    // Preview mode: inline filters above the fixed-size list.
    if (!fullMode) {
      return (
        <div>
          {inlineFilters}
          {body}
        </div>
      );
    }

    // Full view: inline filters above the list, numbered server-side pager below.
    return (
      <div>
        {inlineFilters}
        {body}
        {totalCount > FULL_MODE_PAGE_SIZE && (
          <Pagination
            id="notification-activities-pagination"
            totalItems={totalCount}
            itemsPerPage={FULL_MODE_PAGE_SIZE}
            currentPage={currentPage}
            onPageChange={setPage}
            variant="clients"
            className="mt-block"
          />
        )}
      </div>
    );
  };

  const tabContent = [
    {
      id: 'unread',
      label: t('sections.notifications.tabs.unread', { defaultValue: 'Unread' }),
      content: renderNotifications()
    },
    {
      id: 'all',
      label: t('sections.notifications.tabs.all', { defaultValue: 'All' }),
      content: renderNotifications()
    },
    {
      id: 'read',
      label: t('sections.notifications.tabs.read', { defaultValue: 'Read' }),
      content: renderNotifications()
    }
  ];

  const tabStyles = {
    trigger: "px-4 py-2 text-sm font-medium text-gray-500 hover:text-gray-700 hover:border-gray-300 focus:outline-none focus:text-gray-700 focus:border-gray-300 border-b-2 border-transparent",
    activeTrigger: "data-[state=active]:border-primary-500 data-[state=active]:text-primary-500"
  };

  const bodyContent = (
    <div className="px-card-x pb-card-y">
      <CustomTabs
        tabs={tabContent}
        defaultTab={activeTab}
        onTabChange={handleTabChange}
        tabStyles={tabStyles}
      />
    </div>
  );

  if (noCard) {
    return (
      <>
        {headerContent}
        {bodyContent}
      </>
    );
  }

  return (
    <Card id="notifications-activities-card">
      <CardHeader className="flex flex-row items-center justify-between pb-2">
        <div className="flex items-center gap-toolbar">
          <CardTitle>{t('sections.notifications.title', { defaultValue: 'Notifications' })}</CardTitle>
          {realTimeHook.unreadCount > 0 && (
            <Badge variant="primary">
              {realTimeHook.unreadCount}
            </Badge>
          )}
        </div>
        <div className="flex items-center gap-toolbar">
          <Button
            id="refresh-notifications-button"
            variant="outline"
            size="sm"
            onClick={handleRefresh}
            disabled={loading}
            aria-label={t('sections.notifications.ariaLabels.refresh', { defaultValue: 'Refresh notifications' })}
          >
            {t('sections.notifications.actions.refresh', { defaultValue: 'Refresh' })}
          </Button>
          <Button
            id="view-all-notifications-button"
            variant="outline"
            size="sm"
            onClick={onViewAll}
          >
            {t('sections.notifications.actions.viewAll', { defaultValue: 'View all' })}
          </Button>
        </div>
      </CardHeader>
      <CardContent>
        <CustomTabs
          tabs={tabContent}
          defaultTab={activeTab}
          onTabChange={handleTabChange}
          tabStyles={tabStyles}
        />
      </CardContent>
    </Card>
  );
}
