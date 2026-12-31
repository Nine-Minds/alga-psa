import type { Knex } from 'knex';
import type { IUser } from '@alga-psa/types';
import { liveSeatClientId } from '@shared/lib/humanWork/seatAssigneeAudience';
import { getDocumentUploadTargets, type DocumentUploadTarget } from './documentPermissions';

/**
 * The client a co-managed seat technician's new, unattached document is filed under; `null` for any other
 * creation.
 *
 * A seat technician reads a document only through their own client (see `SEAT_AUTHORITY_POLICY.document`), so a
 * document they create with no association (the Documents page's "Add document" or "Upload" with "No
 * association") would be stored and then refused back to them: missing from their list, and refused by the live
 * editor. Filing it under their client, client-visible, makes it theirs to read. It widens nothing: the caller
 * still asks the kernel whether the technician may create a document for that client.
 *
 * Only an internal user is looked up, and `liveSeatClientId` costs no statement for a loaded MSP staff row.
 */
export async function seatHomeClientForUnattachedDocument(
  trx: Knex.Transaction,
  tenant: string,
  user: IUser,
  target: DocumentUploadTarget & { commentAttachmentDraft?: boolean },
): Promise<string | null> {
  if (user.user_type !== 'internal' || target.commentAttachmentDraft) return null;
  if (getDocumentUploadTargets(target).length > 0) return null;
  return liveSeatClientId(trx, tenant, user);
}
