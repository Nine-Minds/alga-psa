/**
 * The permission rules for uploading a document to a target entity, shared by `uploadDocument`
 * and the resumable upload route so both refuse the same callers with the same messages.
 *
 * Not part of the `'use server'` action module: it must not become a client-callable action.
 */
import type { Knex } from 'knex';
import type { IUser } from '@alga-psa/types';
import { hasPermission } from '@alga-psa/auth';
import { permissionError } from '@alga-psa/ui/lib/errorHandling';
import type { ActionPermissionError } from '@alga-psa/ui/lib/errorHandling';
import { canWriteAttachmentTicket, expireCommentAttachmentDrafts } from '@shared/lib/ticketCommentAttachments';
import { canUploadDocument, type DocumentUploadTarget } from './documentPermissions';

export interface DocumentUploadAuthorizationOptions extends DocumentUploadTarget {
  commentAttachmentDraft?: boolean;
}

/**
 * A named target is always authorized: `document:create` alone never permits attaching to a record. The check is
 * `assertAuthorizedAssociationTarget` (existence, target update permission, the portal user's own client, record
 * scope), reached through `canUploadDocument`; do not add a path that returns before it.
 *
 * Resolves with `null` when `user` may upload to the target, or the same permission error
 * `uploadDocument` has always returned. A comment-attachment draft the user may not write to
 * throws `Permission denied: Cannot attach files to this ticket` (an authorization throw, which
 * callers map to a permission error), exactly as `uploadDocument` did before the extraction.
 * For a permitted draft it also expires stale drafts, as before.
 */
export async function assertDocumentUploadAllowed(
  user: IUser,
  tenant: string,
  knex: Knex,
  options: DocumentUploadAuthorizationOptions,
): Promise<ActionPermissionError | null> {
  if (options.commentAttachmentDraft) {
    if (options.ticketId) {
      if (!await hasPermission(user, 'ticket', 'update') ||
          !await canWriteAttachmentTicket(knex, tenant, user.user_id, options.ticketId)) {
        throw new Error('Permission denied: Cannot attach files to this ticket');
      }
    } else if (options.projectTaskId) {
      const canWriteTaskComment = await hasPermission(user, 'project_task', 'create') ||
        await hasPermission(user, 'project_task', 'update');
      if (!canWriteTaskComment) throw new Error('Permission denied: Cannot attach files to this project task');
    } else {
      throw new Error('Comment attachment drafts require a ticket or project task');
    }
  }

  // Mandatory for every target: it refuses a missing record, another client's record and a missing update grant.
  if (!await canUploadDocument(user, options)) {
    return permissionError('Permission denied: Cannot create documents', 'documents:errors.permissions.create');
  }
  if (options.assetId && !await hasPermission(user, 'asset', 'update')) {
    return permissionError('Permission denied: Cannot update assets');
  }

  if (options.commentAttachmentDraft) {
    await expireCommentAttachmentDrafts(knex, tenant);
  }
  return null;
}
