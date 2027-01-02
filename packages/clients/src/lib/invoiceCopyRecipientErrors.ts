import { RecordMutationNotFoundError } from '@alga-psa/authorization/recordMutationAuthorization';
import { InvoiceCopyRecipientError } from '@alga-psa/shared/billingClients/invoiceCopyRecipients';
import {
  actionError,
  permissionError,
  type ActionMessageError,
  type ActionPermissionError,
} from '@alga-psa/ui/lib/errorHandling';

export type InvoiceCopyRecipientActionError = ActionMessageError | ActionPermissionError;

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

export function copyRecipientErrorFrom(error: unknown): InvoiceCopyRecipientActionError | null {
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
