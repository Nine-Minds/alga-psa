/**
 * Server-side capability gate for shared multi-client Entra directory writes.
 *
 * Enabled (`true`) by default now that sibling-aware storage, resolver, sync,
 * portal, co-managed lifecycle, API, and UI slices are in place.
 *
 * Rollback kill switch: set to `false` and redeploy to close multi-client
 * mapping writes, multi-sibling unmap/remap, and multi-mapping proposed
 * preflights while retaining all persisted sibling data and single-client
 * behavior (see `ee/docs/runbooks/entra-shared-directory-rollback.md`).
 * Never controlled by client requests or query parameters.
 */
export const ENTRA_SHARED_DIRECTORY_WRITES_ENABLED = true;

export function isEntraSharedDirectoryWritesEnabled(): boolean {
  return ENTRA_SHARED_DIRECTORY_WRITES_ENABLED;
}
