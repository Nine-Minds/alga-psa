import type { Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';
import { isValidEmail } from '@alga-psa/core';
import {
  contactGroupBelongsToClient,
  resolveActiveContactGroupRecipients,
} from '@alga-psa/shared/models/contactGroups';

export type InvoiceBillingRecipientSource =
  | 'profile_billing_contact_group'
  | 'profile_billing_contact'
  | 'profile_billing_email'
  | 'profile_location'
  | 'billing_contact_group'
  | 'billing_contact'
  | 'billing_email'
  | 'billing_location'
  | 'default_location'
  | 'none';

export interface InvoiceBillingRecipientAddress {
  email: string;
  name: string;
}

export interface InvoiceBillingRecipient {
  clientId: string;
  clientName: string;
  /** First entry of `recipients` ('' when there is none). */
  recipientEmail: string;
  /** Name of the first entry of `recipients` (or the client/bill-to name). */
  recipientName: string;
  /**
   * Everyone the billing mail goes to, in order. A billing contact group
   * resolves to all of its active members with a valid email; every other
   * source is exactly one entry. Empty only for `recipientSource: 'none'`.
   * Senders put the first entry in `to` and the rest in `cc`; surfaces that
   * can hold only one address (e.g. a Stripe customer email) use the first.
   */
  recipients: InvoiceBillingRecipientAddress[];
  recipientSource: InvoiceBillingRecipientSource;
}

export interface ResolveInvoiceBillingRecipientInput {
  knexOrTrx: Knex | Knex.Transaction;
  tenantId: string;
  clientId: string;
  /**
   * The billing profile the invoice bills. A segmented client's profile — the
   * shape a merged-in client takes — carries its own AP contact and address,
   * and sending its invoice to the parent's inbox is the whole point of
   * segmenting. Omitted (or a profile with nothing filled in) falls straight
   * through to the client chain below, so an unsegmented client is untouched.
   */
  billingProfileId?: string | null;
}

/**
 * Resolves the billing-recipient email for an invoice with a single,
 * tenant-scoped precedence shared by email preview, direct delivery, scheduled
 * delivery, and Stripe customer creation:
 *
 *   0. The invoice's billing profile, when one was supplied: its billing
 *      contact group, then its billing contact, then its billing_email, then
 *      its bill-to location's email.
 *      Every profile field is nullable and NULL means "inherit", so a profile
 *      that sets nothing adds no step at all.
 *   1. The client's billing contact group (clients.billing_contact_group_id):
 *      every active member with a valid email, in the group's saved order.
 *      The group must be active and belong to the client; a group with no
 *      usable member falls through exactly like an unusable billing contact.
 *   1b. Valid email on the active billing contact belonging to the client
 *      (clients.billing_contact_id).
 *   2. Valid clients.billing_email.
 *   3. Valid active billing-location email (is_billing_address = true),
 *      oldest created_at first with location_id as the stable tiebreaker.
 *   4. Valid active default-location email (is_default = true), using the
 *      same stable location ordering.
 *   5. No recipient.
 *
 * A billing contact row with a blank/invalid email never blocks the next
 * candidate. Every read is scoped to the supplied tenant.
 */
export async function resolveInvoiceBillingRecipient(
  input: ResolveInvoiceBillingRecipientInput
): Promise<InvoiceBillingRecipient> {
  const { knexOrTrx, tenantId, clientId, billingProfileId } = input;
  const db = tenantDb(knexOrTrx, tenantId);

  const trimmedIfValid = (email: string | null | undefined): string | null => {
    if (!isValidEmail(email)) return null;
    return (email as string).trim();
  };

  const firstValidLocationEmail = (
    locations: Array<{ email?: string | null }>
  ): string | null => {
    for (const location of locations) {
      const email = trimmedIfValid(location.email);
      if (email) return email;
    }
    return null;
  };

  const client = await db
    .table('clients')
    .where({ client_id: clientId })
    .select('client_id', 'client_name', 'billing_contact_id', 'billing_contact_group_id', 'billing_email')
    .first<{
      client_id: string;
      client_name: string;
      billing_contact_id?: string | null;
      billing_contact_group_id?: string | null;
      billing_email?: string | null;
    }>();

  if (!client) {
    return {
      clientId,
      clientName: '',
      recipientEmail: '',
      recipientName: '',
      recipients: [],
      recipientSource: 'none',
    };
  }

  const single = (
    email: string,
    name: string,
    recipientSource: InvoiceBillingRecipientSource,
  ): InvoiceBillingRecipient => ({
    clientId: client.client_id,
    clientName: client.client_name,
    recipientEmail: email,
    recipientName: name,
    recipients: [{ email, name }],
    recipientSource,
  });

  // Active members with a valid email, deduplicated case-insensitively, in the
  // group's saved order. A group of another client resolves to nothing.
  const groupRecipientsFor = async (
    groupId: string,
    fallbackName: string,
  ): Promise<InvoiceBillingRecipientAddress[]> => {
    if (!(await contactGroupBelongsToClient(knexOrTrx, tenantId, groupId, client.client_id))) {
      return [];
    }
    const members = await resolveActiveContactGroupRecipients(knexOrTrx, tenantId, groupId);
    const seen = new Set<string>();
    const recipients: InvoiceBillingRecipientAddress[] = [];
    for (const member of members) {
      const email = trimmedIfValid(member.email);
      if (!email) continue;
      const key = email.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      recipients.push({ email, name: member.full_name?.trim() || fallbackName });
    }
    return recipients;
  };

  const fromGroup = (
    recipients: InvoiceBillingRecipientAddress[],
    recipientSource: InvoiceBillingRecipientSource,
  ): InvoiceBillingRecipient => ({
    clientId: client.client_id,
    clientName: client.client_name,
    recipientEmail: recipients[0].email,
    recipientName: recipients[0].name,
    recipients,
    recipientSource,
  });

  const contactEmailFor = async (
    contactNameId: string
  ): Promise<{ email: string; name: string | null } | null> => {
    const contact = await db
      .table('contacts')
      .where({ contact_name_id: contactNameId, client_id: client.client_id })
      .andWhere((qb) => {
        qb.where('is_inactive', false).orWhereNull('is_inactive');
      })
      .first<{ email?: string | null; full_name?: string | null }>();

    const email = trimmedIfValid(contact?.email);
    return email ? { email, name: contact?.full_name?.trim() || null } : null;
  };

  // The profile the invoice bills, when it carries its own AP identity.
  const profile = billingProfileId
    ? await db
        .table('client_billing_profiles')
        .where({ billing_profile_id: billingProfileId, client_id: client.client_id })
        .first<{
          bill_to_name?: string | null;
          billing_contact_id?: string | null;
          billing_contact_group_id?: string | null;
          billing_email?: string | null;
          bill_to_location_id?: string | null;
        }>()
    : undefined;

  // The bill-to name is what the profile prints on the invoice, so it is also
  // who the invoice is addressed to; NULL keeps inheriting the client name.
  const recipientNameFallback = profile?.bill_to_name?.trim() || client.client_name;

  if (profile?.billing_contact_group_id) {
    const groupRecipients = await groupRecipientsFor(profile.billing_contact_group_id, recipientNameFallback);
    if (groupRecipients.length > 0) {
      return fromGroup(groupRecipients, 'profile_billing_contact_group');
    }
  }

  if (profile?.billing_contact_id) {
    const profileContact = await contactEmailFor(profile.billing_contact_id);
    if (profileContact) {
      return single(profileContact.email, profileContact.name || recipientNameFallback, 'profile_billing_contact');
    }
  }

  const profileBillingEmail = trimmedIfValid(profile?.billing_email);
  if (profileBillingEmail) {
    return single(profileBillingEmail, recipientNameFallback, 'profile_billing_email');
  }

  if (profile?.bill_to_location_id) {
    const billToLocation = await db
      .table('client_locations')
      .where({ location_id: profile.bill_to_location_id, client_id: client.client_id })
      .first<{ email?: string | null }>('email');

    const billToLocationEmail = trimmedIfValid(billToLocation?.email);
    if (billToLocationEmail) {
      return single(billToLocationEmail, recipientNameFallback, 'profile_location');
    }
  }

  if (client.billing_contact_group_id) {
    const groupRecipients = await groupRecipientsFor(client.billing_contact_group_id, recipientNameFallback);
    if (groupRecipients.length > 0) {
      return fromGroup(groupRecipients, 'billing_contact_group');
    }
  }

  if (client.billing_contact_id) {
    const billingContact = await contactEmailFor(client.billing_contact_id);
    if (billingContact) {
      return single(billingContact.email, billingContact.name || recipientNameFallback, 'billing_contact');
    }
  }

  const billingEmail = trimmedIfValid(client.billing_email);
  if (billingEmail) {
    return single(billingEmail, recipientNameFallback, 'billing_email');
  }

  const billingLocations = await db
    .table('client_locations')
    .where({ client_id: clientId, is_billing_address: true, is_active: true })
    .select<{ email?: string | null }[]>('email')
    .orderBy('created_at', 'asc')
    .orderBy('location_id', 'asc');

  const billingLocationEmail = firstValidLocationEmail(billingLocations);
  if (billingLocationEmail) {
    return single(billingLocationEmail, recipientNameFallback, 'billing_location');
  }

  const defaultLocations = await db
    .table('client_locations')
    .where({ client_id: clientId, is_default: true, is_active: true })
    .select<{ email?: string | null }[]>('email')
    .orderBy('created_at', 'asc')
    .orderBy('location_id', 'asc');

  const defaultLocationEmail = firstValidLocationEmail(defaultLocations);
  if (defaultLocationEmail) {
    return single(defaultLocationEmail, recipientNameFallback, 'default_location');
  }

  return {
    clientId: client.client_id,
    clientName: client.client_name,
    recipientEmail: '',
    recipientName: recipientNameFallback,
    recipients: [],
    recipientSource: 'none',
  };
}
