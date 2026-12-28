export class ExtensionUpdateBlockedError extends Error {
  code = 'SCHEDULE_REMAP_FAILED';
  missing: Array<{ scheduleId: string; method: string; path: string }>;

  constructor(missing: Array<{ scheduleId: string; method: string; path: string }>) {
    super('Extension update blocked: one or more schedules reference endpoints missing in target version');
    this.name = 'ExtensionUpdateBlockedError';
    this.missing = missing;
  }
}

/** The tenant holds no copy of the package this version runs from. */
export const EXTENSION_BUNDLE_NOT_AVAILABLE_CODE = 'EXTENSION_BUNDLE_NOT_AVAILABLE';
/** Storage could not be asked whether the tenant holds a copy. */
export const EXTENSION_BUNDLE_CHECK_FAILED_CODE = 'EXTENSION_BUNDLE_CHECK_FAILED';

/** HTTP status for a refusal over the package of a version; undefined for any other outcome. */
export function bundleRefusalStatus(code: string | undefined): 409 | 503 | undefined {
  if (code === EXTENSION_BUNDLE_NOT_AVAILABLE_CODE) return 409;
  if (code === EXTENSION_BUNDLE_CHECK_FAILED_CODE) return 503;
  return undefined;
}
