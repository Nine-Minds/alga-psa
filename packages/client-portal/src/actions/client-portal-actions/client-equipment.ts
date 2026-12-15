'use server';

import type { Knex } from 'knex';
import { headers } from 'next/headers';
import { createTenantKnex, withTransaction } from '@alga-psa/db';
import { withAuth, type AuthContext } from '@alga-psa/auth';
import { isClientUserType, type IUserWithRoles } from '@alga-psa/types';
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
 */

const MSP_REJECTED = () =>
  permissionError('Permission denied: Only client portal users can view their equipment', 'client-portal:equipment.errors.portalOnly');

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
    await withTransaction(knex, (trx: Knex.Transaction) =>
      decidePortalCheckoutAcceptance(trx, tenant, contactId, checkoutId, decision, input ?? ({} as MyCheckoutDecisionInput), request),
    );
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
