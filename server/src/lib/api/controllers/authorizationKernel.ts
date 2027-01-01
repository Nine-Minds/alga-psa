import { getAuthorizationKernel } from 'server/src/lib/authorization/kernel';
import { createApiRecordReads } from '@alga-psa/authorization/rest/recordReads';

export * from '@alga-psa/authorization/rest/recordReads';

/** The record reads of the REST API on the kernel of this server. */
export const {
  authorizeApiResource,
  projectApiResourceRead,
  projectApiResourceReads,
  resolveApiReadRedactions,
  createPredicateGuard,
} = createApiRecordReads(() => getAuthorizationKernel());
