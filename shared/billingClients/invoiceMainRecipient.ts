import type { Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';
import { isValidEmail } from '@alga-psa/core';

/**
 * Whether invoices find a main recipient besides what the settings form edits, so the form can add
 * its own unsaved values and warn when nobody is left:
 *
 *   - for a client, besides its billing contact and billing email: an email on an active billing or
 *     default location;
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

  if (billingProfileId) {
    const profile = await db.table('client_billing_profiles')
      .where({ billing_profile_id: billingProfileId, client_id: clientId })
      .first('billing_contact_id', 'bill_to_location_id');
    const client = await db.table('clients')
      .where({ client_id: clientId })
      .first('billing_contact_id', 'billing_email');
    if (isValidEmail(client?.billing_email)) return true;

    const contactIds = [profile?.billing_contact_id, client?.billing_contact_id].filter(Boolean);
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
  }

  return anyValid(await db.table('client_locations')
    .where({ client_id: clientId, is_active: true })
    .andWhere((used) => {
      used.where('is_billing_address', true).orWhere('is_default', true);
    })
    .select('email'));
}
