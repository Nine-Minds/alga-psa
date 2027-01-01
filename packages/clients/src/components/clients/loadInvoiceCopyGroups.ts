import { listClientContactGroups } from '@alga-psa/clients/actions';
import type { InvoiceCopyGroupMember } from '@alga-psa/shared/billingClients/invoiceCopyRecipientRules';
import { isActionMessageError, isActionPermissionError } from '@alga-psa/ui/lib/errorHandling';

export interface InvoiceCopyGroup {
  group_id: string;
  name: string;
  members: InvoiceCopyGroupMember[];
}

/**
 * The contact groups "Also send invoices to" can be filled from. Never rejects: somebody who may not
 * read contacts, or a failed read, gets no groups and the rest of the billing screen works as before.
 */
export async function loadInvoiceCopyGroups(clientId: string): Promise<InvoiceCopyGroup[]> {
  try {
    const result = await listClientContactGroups(clientId);
    if (isActionPermissionError(result) || isActionMessageError(result)) return [];
    return result.groups.map(({ group_id, name, members }) => ({ group_id, name, members }));
  } catch (error) {
    console.error('Failed to load contact groups for invoice copies:', error);
    return [];
  }
}
