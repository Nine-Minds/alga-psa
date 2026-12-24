/**
 * Server-side capability gate for shared multi-client Entra directory writes.
 *
 * Kept closed (`false`) on `main` during the dark rollout until all sibling-aware
 * sync, portal, co-managed lifecycle, and UI slices are ready (opened in S17).
 * Never controlled by client requests or query parameters.
 */
export const ENTRA_SHARED_DIRECTORY_WRITES_ENABLED = false;

export function isEntraSharedDirectoryWritesEnabled(): boolean {
  return ENTRA_SHARED_DIRECTORY_WRITES_ENABLED;
}
