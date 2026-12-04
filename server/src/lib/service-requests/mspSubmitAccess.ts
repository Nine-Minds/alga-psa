'use server';

import { getCurrentProductPrincipal } from '@/lib/productAccess';
import { resolveProductRouteBehavior } from '@/lib/productSurfaceRegistry';
import { resolveCurrentUserGrants } from '../auth/currentUserGrants';
import { MSP_SUBMIT_SERVICE_REQUEST_PATH } from './mspSubmitRoute';
import { grantsAllPermissions, MSP_SUBMIT_PERMISSION_KEYS } from './mspSubmitPermissions';

/**
 * Whether the signed-in user may use the submit-on-behalf door; shared by the page and every entry point.
 * Requires both that the product surface opens the submit route for this principal (closed for AlgaDesk,
 * co_managed and co-managed seats, so no entry point can lead to a 404 or upgrade page) and the submit permissions.
 * Server action ('use server') because the management page calls it from the client and the route check is server-only.
 */
export async function currentUserCanSubmitOnBehalf(): Promise<boolean> {
  const principal = await getCurrentProductPrincipal();
  if (resolveProductRouteBehavior(principal, MSP_SUBMIT_SERVICE_REQUEST_PATH) !== 'allowed') return false;
  return grantsAllPermissions(await resolveCurrentUserGrants(MSP_SUBMIT_PERMISSION_KEYS));
}
