import type { ClientCrossFeatureCallbacks } from '@alga-psa/clients/context/ClientCrossFeatureContext';

// Keep optional reads out of Next's Server Action queue so they cannot delay writes.
async function fetchContacts<T>(roster: 'default' | 'locations', clientId: string, sourceProjectId: string | undefined, denied: T): Promise<T> {
  const query = new URLSearchParams({ roster, clientId });
  if (sourceProjectId) query.set('sourceProjectId', sourceProjectId);
  const response = await fetch(`/api/clients/quick-view/contacts?${query}`, { cache: 'no-store' });
  if (response.status === 403) return denied;
  if (!response.ok) throw new Error('Quick View contacts are unavailable');
  return response.json();
}

export const loadQuickViewContacts: NonNullable<ClientCrossFeatureCallbacks['loadClientQuickViewContacts']> =
  (clientId, sourceProjectId) => fetchContacts('default', clientId, sourceProjectId, []);

export const loadQuickViewLocationContacts: NonNullable<ClientCrossFeatureCallbacks['loadClientQuickViewLocationContacts']> =
  (clientId, sourceProjectId) => fetchContacts('locations', clientId, sourceProjectId, {});
