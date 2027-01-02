'use client';

import type { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { SERVICE_REQUEST_EXECUTION_STATUSES } from '@alga-psa/shared/lib/serviceRequests/executionStatus';
import type { RecentActivity, RecentActivityType } from '../../actions/client-portal-actions/dashboard';

/**
 * Resolve the i18n key for an activity row. Some types have status-specific
 * variants (`quote.accepted`, `appointment.declined`); fall back to the
 * type-only key when the status doesn't have a dedicated translation.
 *
 * For types with status variants the locale uses a nested object shape
 * (`titles.quote.{sent,accepted,…,_default}`); the type-only types
 * (`ticket`, `invoice`, `asset`, `project`) keep a flat string.
 */
function activityTitleKey(activity: RecentActivity): string {
  const validStatusByType: Partial<Record<RecentActivityType, ReadonlySet<string>>> = {
    quote: new Set(['sent', 'accepted', 'rejected', 'expired']),
    service_request: new Set(SERVICE_REQUEST_EXECUTION_STATUSES),
    appointment: new Set(['pending', 'approved', 'declined', 'cancelled']),
  };
  const allowed = validStatusByType[activity.type];
  if (allowed) {
    if (activity.status && allowed.has(activity.status)) {
      return `dashboard.activity.titles.${activity.type}.${activity.status}`;
    }
    return `dashboard.activity.titles.${activity.type}._default`;
  }
  return `dashboard.activity.titles.${activity.type}`;
}

export function DashboardActivityTitle({ activity, t }: {
  activity: RecentActivity;
  t: ReturnType<typeof useTranslation>['t'];
}) {
  const name = activity.type === 'service_request' && !activity.name
    ? t('myRequests.unnamedRequest', { ns: 'client-portal/service-requests' })
    : activity.name ?? activity.title;
  return t(activityTitleKey(activity), { defaultValue: activity.title, name });
}
