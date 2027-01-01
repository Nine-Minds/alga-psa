import { cache } from 'react';
import { getHierarchicalLocaleAction } from '@alga-psa/tenancy/actions/locale-actions/getHierarchicalLocale';

/**
 * The root layout (via the registered server locale resolver) and the MSP layout both resolve the
 * caller's hierarchical locale during one render. cache() makes that a single lookup per request;
 * nothing outlives the request.
 */
export const getRenderHierarchicalLocale = cache(() => getHierarchicalLocaleAction());
