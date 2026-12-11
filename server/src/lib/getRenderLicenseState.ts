import 'server-only';

import { cache } from 'react';
import { getLicenseStateRow, resolveSelfHostTier } from '@alga-psa/licensing';

/**
 * The install's license_state row, read once per request. The MSP layout's self-host check and the
 * directory shell's license status both need it. Reads only: mutations and their post-write status reads
 * keep calling getLicenseStateRow directly, so nothing in a request can see a row older than its own write.
 */
export const getRenderLicenseStateRow = cache(() => getLicenseStateRow());

/** Same answer as isSelfHostLicensing() (false when the row cannot be read), from the shared read. */
export async function isSelfHostLicensingForRender(): Promise<boolean> {
  try {
    return resolveSelfHostTier(await getRenderLicenseStateRow()) !== null;
  } catch {
    return false;
  }
}
