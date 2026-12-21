'use server';

import type { Knex } from 'knex';
import { headers } from 'next/headers';
import { createTenantKnex, withTransaction } from '@alga-psa/db';
import { hasPermission, withAuth, type AuthContext } from '@alga-psa/auth';
import { isClientUserType, type IUserWithRoles } from '@alga-psa/types';
import { getCheckoutAcceptanceReceiptEnqueuer } from '@alga-psa/shared/utils/checkoutAcceptanceEmailSeam';
import { actionError, permissionError } from '@alga-psa/ui/lib/errorHandling';
import { getClientContactVisibilityContext } from './visibilityResolver';
import { clientPortalActionErrorFrom, type ClientPortalActionError } from './clientPortalActionErrors';
import {
  decidePortalCheckoutAcceptance,
  loadPortalEquipment,
  PortalEquipmentError,
  type PortalAcceptanceDecision,
  type PortalEquipmentResult,
} from '../../lib/portalEquipment';

/*
 * Portal "My equipment" (S39). Deliberately not gated on the `asset-checkout` flag, like the S31 acceptance
 * functions: the flag controls whether the page and nav item exist; with it off nothing links here.
 * Both actions reject MSP users and take the contact from the session, never from an argument.
 *
 * Authorization: the contact is scoped with getClientContactVisibilityContext (own client only), and the
 * caller must hold the client-facing `asset_checkout:read` permission (seeded for client Admin, Finance and
 * User by migration 20261214140000). We seed a permission rather than use the asset kernel because client
 * roles hold no `asset:*` permission (`asset` is msp-only in the catalog), so a kernel decision would deny
 * every portal user and empty the page. `asset_checkout:read` is narrower than `asset:read`, which would
 * also unhide asset-linked documents in the portal. Granting it exposes nothing while the flag is off.
 */

const MSP_REJECTED = () =>
  permissionError('Permission denied: Only client portal users can view their equipment', 'client-portal:equipment.errors.portalOnly');

const PERMISSION_DENIED = () =>
  permissionError('Permission denied: You do not have access to equipment', 'client-portal:equipment.errors.permissionDenied');

function portalContactId(user: IUserWithRoles): string | null {
  if (!isClientUserType(user.user_type)) return null;
  return user.contact_id ?? null;
}

export interface MyCheckoutDecisionInput {
  signerName?: string | null;
  comment?: string | null;
  /** The hash of the agreement text the contact was shown. */
  agreementHash: string;
}

/** Pending acceptances plus everything the signed-in contact holds, directly or effectively. */
export const getMyEquipment = withAuth(async (
  user: IUserWithRoles,
  { tenant }: AuthContext,
): Promise<PortalEquipmentResult | ClientPortalActionError> => {
  if (!isClientUserType(user.user_type)) return MSP_REJECTED();
  const contactId = portalContactId(user);
  if (!contactId) return permissionError('Unauthorized: Contact information not found');

  try {
    const { knex } = await createTenantKnex();
    if (!(await hasPermission(user, 'asset_checkout', 'read', knex))) return PERMISSION_DENIED();
    return await withTransaction(knex, async (trx: Knex.Transaction) => {
      const visibility = await getClientContactVisibilityContext(trx, tenant, contactId);
      return loadPortalEquipment(trx, tenant, visibility);
    });
  } catch (error) {
    const mapped = clientPortalActionErrorFrom(error);
    if (mapped) return mapped;
    throw error;
  }
});

/** Accept or decline one of the signed-in contact's own pending checkouts (`method: 'portal'`). */
export const decideMyCheckoutAcceptance = withAuth(async (
  user: IUserWithRoles,
  { tenant }: AuthContext,
  checkoutId: string,
  decision: PortalAcceptanceDecision,
  input: MyCheckoutDecisionInput,
): Promise<{ decision: PortalAcceptanceDecision } | ClientPortalActionError> => {
  if (!isClientUserType(user.user_type)) return MSP_REJECTED();
  const contactId = portalContactId(user);
  if (!contactId) return permissionError('Unauthorized: Contact information not found');

  const requestHeaders = await headers();
  const request = {
    ip: requestHeaders.get('x-forwarded-for')?.split(',')[0]?.trim() ?? requestHeaders.get('x-real-ip'),
    userAgent: requestHeaders.get('user-agent'),
  };

  try {
    const { knex } = await createTenantKnex();
    if (!(await hasPermission(user, 'asset_checkout', 'read', knex))) return PERMISSION_DENIED();
    const result = await withTransaction(knex, async (trx: Knex.Transaction) => {
      // Re-derive the contact inside the transaction; the decision applies only to this contact's own pending checkouts.
      const visibility = await getClientContactVisibilityContext(trx, tenant, contactId);
      return decidePortalCheckoutAcceptance(trx, tenant, visibility.contactId, checkoutId, decision, input ?? ({} as MyCheckoutDecisionInput), request);
    });
    // PRD D6: a receipt is stored on accept. Queued after commit through the server-registered enqueuer;
    // a queueing failure never undoes the acceptance.
    if (result?.created && result.decision?.decision === 'accepted') {
      try {
        await getCheckoutAcceptanceReceiptEnqueuer()?.(tenant, result.decision.decision_id);
      } catch (error) {
        console.error('Failed to queue the acceptance receipt:', error instanceof Error ? error.message : 'unknown');
      }
    }
    return { decision };
  } catch (error) {
    if (error instanceof PortalEquipmentError) {
      switch (error.code) {
        case 'not_found':
          return actionError('This request could not be found.', 'client-portal:equipment.errors.notFound');
        case 'agreement_changed':
          return actionError('The agreement has changed. Reload the page and review it again.', 'client-portal:equipment.errors.agreementChanged');
        case 'no_longer_pending':
          return actionError('This request is no longer awaiting a decision.', 'client-portal:equipment.errors.noLongerPending');
        default:
          return actionError(error.message, 'client-portal:equipment.errors.invalidInput');
      }
    }
    const mapped = clientPortalActionErrorFrom(error);
    if (mapped) return mapped;
    throw error;
  }
});
