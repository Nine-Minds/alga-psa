import type { ActivityFilters } from '@alga-psa/types';

const MAX_CLIENTS = 100;

/** The clients an activity list is narrowed to; none means every client. `clientId` is the older single choice. */
export function activityClientIds(filters: Pick<ActivityFilters, 'clientId' | 'clientIds'>): string[] {
  const chosen = filters.clientIds ?? [filters.clientId];
  return [...new Set(chosen.filter((id): id is string => !!id))].slice(0, MAX_CLIENTS);
}
