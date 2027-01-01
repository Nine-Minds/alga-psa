'use client';


import React, { createContext, useContext, useState, useCallback, ReactNode, useMemo } from 'react';
import { useRouter } from 'next/navigation';
import dynamic from 'next/dynamic';
import { Activity, ActivityType, ScheduleActivity } from "@alga-psa/types";
import { useDrawer } from "@alga-psa/ui";
import { useActivitiesCache } from "../hooks/useActivitiesCache";
import { ActivitiesCacheProvider, useActivitiesInvalidationSignal } from "../hooks/ActivitiesCacheProvider";

// Loaded lazily: the drawer pulls in the rich-text editor and notification UI,
// which are only needed once the user opens an activity.
const ActivityDetailViewerDrawer = dynamic(
  () => import('./ActivityDetailViewerDrawer').then((m) => m.ActivityDetailViewerDrawer),
  { ssr: false }
);

/**
 * Context for managing activity drawer state
 */
interface ActivityDrawerContextType {
  openActivityDrawer: (activity: Activity) => void;
  selectedActivityId: string | null;
}

const ActivityDrawerContext = createContext<ActivityDrawerContextType | undefined>(undefined);

/**
 * Provider component for managing activity drawer state
 * This component provides a method to open the drawer with a specific activity
 * and renders the ActivityDetailViewerDrawer when an activity is selected
 */
export function ActivityDrawerProvider({ children }: { children: ReactNode }) {
  // The shared cache must wrap the inner provider because it also consumes the cache hook.
  return (
    <ActivitiesCacheProvider>
      <ActivityDrawerProviderInner>{children}</ActivityDrawerProviderInner>
    </ActivitiesCacheProvider>
  );
}

function ActivityDrawerProviderInner({ children }: { children: ReactNode }) {
  const { openDrawer, closeDrawer } = useDrawer();
  const router = useRouter();
  const [selectedActivity, setSelectedActivity] = useState<Activity | null>(null);
  const { invalidateCache } = useActivitiesCache();
  const { notifyInvalidated } = useActivitiesInvalidationSignal();
  
  // Memoize the selectedActivityId to prevent unnecessary re-renders
  const selectedActivityId = useMemo(() =>
    selectedActivity ? selectedActivity.id : null
  , [selectedActivity]);
  
  // Create stable callback functions for drawer actions
  const handleClose = useCallback(() => {
    setSelectedActivity(null);
    closeDrawer();
  }, [closeDrawer]);
  
  const handleActionComplete = useCallback(() => {
    // Handle action completion (e.g., refresh data)
    if (selectedActivity) {
      // Invalidate cache for this activity type to ensure fresh data.
      // invalidateCache takes a key substring, not an options object — passing
      // one stringified to "[object Object]", matched no cache key, and left the
      // dashboard showing stale data after an action completed. Every other call
      // site passes the bare ActivityType.
      invalidateCache(selectedActivity.type);
    }
    // Tell the list (subscribed to the shared invalidation version) to refetch.
    notifyInvalidated();
    setSelectedActivity(null);
    closeDrawer();
  }, [closeDrawer, invalidateCache, notifyInvalidated, selectedActivity]);
  
  const openActivityDrawer = useCallback((activity: Activity) => {
    // Marketing publish items are not schedule entries, so the schedule drawer
    // cannot load them — their "view" is the posts queue they link to.
    if (
      activity.type === ActivityType.SCHEDULE &&
      (activity as any).workItemType === 'marketing_post' &&
      activity.link
    ) {
      router.push(activity.link);
      return;
    }

    setSelectedActivity(activity);
    // Opportunity-step activities carry their deal in relatedEntities (the
    // activity id is the step_id, not the opportunity). Hand the drawer the
    // opportunity id so it can render the deal summary panel.
    const relatedOpportunityId = activity.relatedEntities?.find(
      (entity) => entity.type === 'opportunity'
    )?.id;
    openDrawer(
      <ActivityDetailViewerDrawer
        activityType={activity.type}
        activityId={activity.id}
        scheduleEntryId={activity.type === ActivityType.SCHEDULE
          ? (activity as ScheduleActivity).originalEntryId
          : undefined}
        occurrenceStart={activity.type === ActivityType.SCHEDULE
          ? (activity as ScheduleActivity).occurrenceStart
          : undefined}
        workItemType={(activity as any).workItemType}
        relatedOpportunityId={relatedOpportunityId}
        onClose={handleClose}
        onActionComplete={handleActionComplete}
      />
    );
  }, [openDrawer, handleClose, handleActionComplete, router]);
  
  // Memoize the context value to prevent unnecessary re-renders
  const contextValue = useMemo(() => ({
    openActivityDrawer,
    selectedActivityId
  }), [openActivityDrawer, selectedActivityId]);
  
  return (
    <ActivityDrawerContext value={contextValue}>
      {children}
    </ActivityDrawerContext>
  );
}

/**
 * Hook for accessing the activity drawer context
 * This hook must be used within an ActivityDrawerProvider
 */
export const useActivityDrawer = () => {
  const context = useContext(ActivityDrawerContext);
  if (!context) {
    throw new Error('useActivityDrawer must be used within an ActivityDrawerProvider');
  }
  return context;
};
