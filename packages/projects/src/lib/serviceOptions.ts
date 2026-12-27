import type { CatalogChoice } from '@alga-psa/authorization/catalogQuery';
import { getServices } from '../actions/serviceCatalogActions';

/**
 * The service catalog for a project form's service picker, or an empty list when the lookup fails.
 *
 * The name picker needs MSP `service:read` and honors the project's catalog operation gate.
 * The selection is optional, so the rest of the form can still load after a refusal.
 */
export async function loadServiceOptions(): Promise<CatalogChoice[]> {
  try {
    const response = await getServices(1, 999);
    return response.services;
  } catch (error) {
    console.warn('Service catalog unavailable for this user; the service picker is left empty.', error);
    return [];
  }
}
