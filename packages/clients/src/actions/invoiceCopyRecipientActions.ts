'use server'

import { authorizeRecordMutation, RecordMutationNotFoundError } from '@alga-psa/authorization/recordMutationAuthorization';
import type { Knex } from 'knex';
import { withAuth } from '@alga-psa/auth';
import { CLIENT_BILLING_PERMISSION } from '@alga-psa/auth/lib/clientBillingProjection';
import { createClientScopeContext } from '@alga-psa/authorization/clientScopeAuthorization';
import { createTenantKnex, withTransaction } from '@alga-psa/db';
import {
  InvoiceCopyRecipientError,
  listInvoiceCopyRecipients,
  replaceInvoiceCopyRecipients,
  type InvoiceCopyRecipientInput,
  type InvoiceCopyRecipientRow,
} from '@alga-psa/shared/billingClients/invoiceCopyRecipients';
import { hasOtherInvoiceRecipient } from '@alga-psa/shared/billingClients/invoiceMainRecipient';
import { ContactModel } from '@alga-psa/shared/models/contactModel';
import type { IContact, IUserWithRoles } from '@alga-psa/types';
import {
  actionError,
  permissionError,
  type ActionMessageError,
  type ActionPermissionError,
} from '@alga-psa/ui/lib/errorHandling';
import { assertMspPermission } from '../lib/authHelpers';

export type InvoiceCopyRecipientActionError = ActionMessageError | ActionPermissionError;

/** A contact the list can take, with the addresses to choose from. */
export type InvoiceCopyRecipientCandidate = Pick<
  IContact,
  'contact_name_id' | 'client_id' | 'full_name' | 'email' | 'is_inactive' | 'additional_email_addresses'
>;

export interface InvoiceCopyRecipientsState {
  recipients: InvoiceCopyRecipientRow[];
  candidates: InvoiceCopyRecipientCandidate[];
  /** An invoice has a main recipient even without the billing contact and email the screen itself edits. */
  hasOtherMainRecipient: boolean;
}

const ERROR_KEYS: Record<InvoiceCopyRecipientError['code'], string> = {
  client_not_found: 'msp/clients:errors.client.notFound',
  profile_not_on_client: 'msp/clients:errors.billingProfile.notThisClient',
  limit_exceeded: 'msp/clients:errors.invoiceCopyRecipients.limit',
  invalid_recipient: 'msp/clients:errors.invoiceCopyRecipients.invalidRecipient',
  invalid_email: 'msp/clients:errors.invoiceCopyRecipients.invalidEmail',
  contact_not_on_client: 'msp/clients:errors.invoiceCopyRecipients.contactNotOnClient',
  address_not_on_contact: 'msp/clients:errors.invoiceCopyRecipients.addressNotOnContact',
  duplicate: 'msp/clients:errors.invoiceCopyRecipients.duplicate',
  no_copies_with_recipients: 'msp/clients:errors.invoiceCopyRecipients.noCopiesWithRecipients',
};

function copyRecipientErrorFrom(error: unknown): InvoiceCopyRecipientActionError | null {
  if (error instanceof RecordMutationNotFoundError) {
    return actionError(error.message, 'msp/clients:errors.client.notFound');
  }
  if (error instanceof InvoiceCopyRecipientError) {
    return actionError(error.message, ERROR_KEYS[error.code], error.params);
  }
  if (error instanceof Error && error.message.includes('Permission denied')) {
    return permissionError(error.message);
  }
  return null;
}

async function assertClientInScope(knex: Knex, tenant: string, user: IUserWithRoles, clientId: string): Promise<void> {
  const scope = await createClientScopeContext(knex, tenant, user);
  if (!(await scope.permits('client', clientId))) {
    throw new InvoiceCopyRecipientError('client_not_found', 'Client not found.');
  }
}

/**
 * The client's list, or one billing profile's own list. Nothing here is inherited. Needs `billing:read`
 * besides `client:read`, like the billing contact and billing email of a client.
 */
export const getInvoiceCopyRecipients = withAuth(async (
  user,
  { tenant },
  input: { clientId: string; billingProfileId?: string | null },
): Promise<InvoiceCopyRecipientsState | InvoiceCopyRecipientActionError> => {
  try {
    await assertMspPermission(user, 'client', 'read', 'Permission denied: Cannot read invoice copy recipients');
    await assertMspPermission(
      user, CLIENT_BILLING_PERMISSION.resource, CLIENT_BILLING_PERMISSION.action,
      'Permission denied: Cannot read invoice copy recipients',
    );
    const { knex } = await createTenantKnex();
    await assertClientInScope(knex, tenant, user as IUserWithRoles, input.clientId);
    return await withTransaction(knex, async (trx: Knex.Transaction) => {
      const recipients = await listInvoiceCopyRecipients(trx, tenant, input);
      const contacts = await ContactModel.getContactsByClient(input.clientId, tenant, trx);
      return {
        recipients,
        candidates: contacts.map((contact) => ({
          contact_name_id: contact.contact_name_id,
          client_id: contact.client_id,
          full_name: contact.full_name,
          email: contact.email,
          is_inactive: contact.is_inactive,
          additional_email_addresses: contact.additional_email_addresses ?? [],
        })),
        hasOtherMainRecipient: await hasOtherInvoiceRecipient(trx, tenant, input),
      };
    });
  } catch (error) {
    const expected = copyRecipientErrorFrom(error);
    if (expected) return expected;
    throw error;
  }
});

/** Replaces one list. `noCopies` applies to a billing profile and stores "no copies for this profile". */
export const saveInvoiceCopyRecipients = withAuth(async (
  user,
  { tenant },
  input: {
    clientId: string;
    billingProfileId?: string | null;
    recipients: InvoiceCopyRecipientInput[];
    noCopies?: boolean;
  },
): Promise<InvoiceCopyRecipientRow[] | InvoiceCopyRecipientActionError> => {
  try {
    await assertMspPermission(user, 'client', 'update', 'Permission denied: Cannot manage invoice copy recipients');
    const { knex } = await createTenantKnex();
    return await withTransaction(knex, async (trx: Knex.Transaction) => {
      await authorizeRecordMutation(trx, { tenant, user: user, resourceType: 'client', action: 'update', recordId: input.clientId });
      return replaceInvoiceCopyRecipients(trx, tenant, {
        clientId: input.clientId,
        billingProfileId: input.billingProfileId,
        rows: input.recipients,
        noCopies: input.noCopies,
        actorUserId: user.user_id,
      });
    });
  } catch (error) {
    const expected = copyRecipientErrorFrom(error);
    if (expected) return expected;
    throw error;
  }
});
