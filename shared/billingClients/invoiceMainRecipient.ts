import type { Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';
import { isValidEmail } from '@alga-psa/core';

/**
 * Whether invoices find a main recipient besides what the settings form edits, so the form can add
 * its own unsaved values and warn when nobody is left:
 *
 *   - for a client, besides its billing contact and billing email: its default billing profile's contact,
 *     billing email or bill-to location, because every generated invoice bills a profile and the default
 *     one unless something else applies; then an email on an active billing or default location;
 *   - for a billing profile, besides the profile's billing email: the profile's billing contact or
 *     bill-to location, then anything saved on the client.
 *
 * Steps through the same sources as `resolveInvoiceBillingRecipient`, which decides who an invoice is
 * addressed to and lives in `@alga-psa/billing`, out of reach of `@alga-psa/clients`. A source added
 * there belongs here too; the invoice copy recipients integration suite compares the two.
 */
export async function hasOtherInvoiceRecipient(
  knexOrTrx: Knex | Knex.Transaction,
  tenant: string,
  { clientId, billingProfileId }: { clientId: string; billingProfileId?: string | null },
): Promise<boolean> {
  const db = tenantDb(knexOrTrx, tenant);
  const anyValid = (rows: Array<{ email?: string | null }>) => rows.some((row) => isValidEmail(row.email));

  const profile = await db.table('client_billing_profiles')
    .where({ client_id: clientId, ...(billingProfileId ? { billing_profile_id: billingProfileId } : { is_default: true }) })
    .first('billing_contact_id', 'billing_email', 'bill_to_location_id');
  // The saved values of whichever of the two the form does not edit.
  const other = billingProfileId
    ? await db.table('clients').where({ client_id: clientId }).first('billing_contact_id', 'billing_email')
    : profile;
  if (isValidEmail(other?.billing_email)) return true;

  const contactIds = [profile?.billing_contact_id, other?.billing_contact_id].filter(Boolean);
  if (contactIds.length > 0 && anyValid(await db.table('contacts')
    .where({ client_id: clientId })
    .whereIn('contact_name_id', contactIds)
    .andWhere((active) => {
      active.where('is_inactive', false).orWhereNull('is_inactive');
    })
    .select('email'))) return true;

  if (profile?.bill_to_location_id && anyValid(await db.table('client_locations')
    .where({ location_id: profile.bill_to_location_id, client_id: clientId })
    .select('email'))) return true;

  return anyValid(await db.table('client_locations')
    .where({ client_id: clientId, is_active: true })
    .andWhere((used) => {
      used.where('is_billing_address', true).orWhere('is_default', true);
    })
    .select('email'));
}
