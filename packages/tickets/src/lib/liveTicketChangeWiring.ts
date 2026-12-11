import type { ChangedSinceLoad } from './changedSinceLoad';
import type { TicketListChange } from './listChangeFilters';

/**
 * Keep authoritative query reconciliation independent from in-memory classification.
 * Search and standard-category membership can change even when a
 * repeated or otherwise unclassifiable event does not alter the current state.
 */
export function handleTicketListChangeForDashboard(
  event: TicketListChange,
  state: ChangedSinceLoad,
  searchQuery: string,
  onStateChanged: () => void,
  reconcileCounts: () => void,
): boolean {
  const changed = state.record(event);
  if (changed) onStateChanged();
  if (state.hasFallback() || searchQuery.trim() || state.needsQueryReconciliation(event)) reconcileCounts();
  return changed;
}
