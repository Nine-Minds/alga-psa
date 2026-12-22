'use server';

import { getSession } from '@alga-psa/auth';
import { createTenantKnex, tenantDb } from '@alga-psa/db';
import {
  createApplianceLicenseCheckout,
  type ApplianceLicenseTier,
  type ApplianceLicenseTransport,
} from '../appliance-license/checkout';

export interface PurchaseApplianceLicenseInput {
  submissionId: string;
  tier: ApplianceLicenseTier;
  seats: number;
  transport: ApplianceLicenseTransport;
}

export interface PurchaseApplianceLicenseResult {
  checkoutUrl: string;
}

/**
 * Authenticated direct-call entry: creates the checkout for the current session's
 * user and records the `stripe_session_<id>` stamp on the submission. The wired
 * path is the `license-order-stripe` SR execution provider (which calls
 * {@link createApplianceLicenseCheckout} and returns the stamp through the submit
 * service); this wrapper remains for any UI that creates the checkout directly.
 *
 * The effective client scope is never caller-selected: it is derived server-side
 * from the acting user's contact, and the submission must be one the acting user
 * authored for that same client. A caller-supplied client id would carry no
 * authority and is not part of the input contract.
 */
export async function purchaseApplianceLicense(
  input: PurchaseApplianceLicenseInput
): Promise<PurchaseApplianceLicenseResult> {
  const session = await getSession();
  if (!session?.user?.id || !session.user.tenant) throw new Error('Unauthorized');

  const { knex, tenant } = await createTenantKnex(session.user.tenant);
  if (!tenant || tenant !== session.user.tenant) throw new Error('Unauthorized');
  const db = tenantDb(knex, tenant);
  const user = await db.table('users').where({ user_id: session.user.id })
    .first('contact_id', 'user_type', 'is_inactive');
  if (user?.user_type !== 'client' || user.is_inactive || !user.contact_id) {
    throw new Error('A client portal user is required to purchase a license');
  }
  const contact = await db.table('contacts').where({ contact_name_id: user.contact_id })
    .first('client_id');
  const submission = await db.table('service_request_submissions')
    .where({ submission_id: input.submissionId, requester_user_id: session.user.id })
    .first('client_id');
  if (!contact?.client_id || !submission || submission.client_id !== contact.client_id) {
    throw new Error('Unauthorized purchase client or submission');
  }
  const { checkoutUrl, checkoutSessionId } = await createApplianceLicenseCheckout({
    knex,
    tenant,
    submissionId: input.submissionId,
    clientId: contact.client_id,
    requesterUserId: session.user.id,
    tier: input.tier,
    seats: input.seats,
    transport: input.transport,
  });

  await tenantDb(knex, tenant).table('service_request_submissions')
    .where({ submission_id: input.submissionId, requester_user_id: session.user.id, client_id: contact.client_id })
    .update({ workflow_execution_id: `stripe_session_${checkoutSessionId}`, updated_at: knex.fn.now() });

  return { checkoutUrl };
}
