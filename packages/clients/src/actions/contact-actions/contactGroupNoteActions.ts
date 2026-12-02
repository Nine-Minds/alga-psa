'use server';

/**
 * Contact Group Notes Actions
 *
 * Server actions for BlockNote-formatted notes on contact groups. Mirrors
 * contactNoteActions exactly: a 1:1 relationship through
 * contact_groups.notes_document_id, documents created through the block-content
 * helper with a `contact_group` association (authorization rides the existing
 * `contact` grants, like the rest of the group surface).
 */

import { createTenantKnex, tenantDb, withTransaction } from '@alga-psa/db';
import { Knex } from 'knex';
import { withAuth } from '@alga-psa/auth';
import {
  createBlockDocument,
  getBlockContent,
  updateBlockContent,
} from '@alga-psa/block-content/actions/blockContentActions';
import type { IDocument } from '@alga-psa/types';
import { publishEvent } from '@alga-psa/event-bus/publishers';
import { hasPermissionAsync } from '../../lib/authHelpers';
import { revalidateGroupPaths } from './contactGroupRevalidation';
import {
  actionError,
  isActionMessageError,
  isActionPermissionError,
  permissionError,
  type ActionMessageError,
  type ActionPermissionError,
} from '@alga-psa/ui/lib/errorHandling';

export interface ContactGroupNoteContent {
  document: IDocument | null;
  blockData: unknown | null;
  lastUpdated: string | null;
}

type GroupNoteActionUser = {
  user_id: string;
  tenant?: string;
  user_type?: string | null;
  clientId?: string | null;
  contact_id?: string | null;
};

type GroupNoteActionError = ActionMessageError | ActionPermissionError;

function groupNoteActionErrorFrom(error: unknown): GroupNoteActionError | null {
  if (isActionPermissionError(error) || isActionMessageError(error)) {
    return error as GroupNoteActionError;
  }
  if (!(error instanceof Error)) return null;
  if (error.message.includes('Permission denied')) return permissionError(error.message);
  if (error.message === 'Contact group not found') {
    return actionError('Contact group not found', 'msp/contacts:errors.contactGroup.notFound');
  }
  return null;
}

async function assertGroupNotePermission(user: GroupNoteActionUser, action: 'read' | 'update'): Promise<void> {
  if (user.user_type !== 'internal' || !(await hasPermissionAsync(user, 'contact', action))) {
    throw new Error(`Permission denied: Cannot ${action} contact groups`);
  }
}

/**
 * Keep the search index in step with note edits (same reasoning as the contact
 * note helper: block-content writes fire no document events on their own).
 */
async function publishGroupNoteDocumentUpdated(
  tenant: string,
  documentId: string,
  userId: string,
): Promise<void> {
  try {
    const occurredAt = new Date().toISOString();
    await publishEvent({
      eventType: 'DOCUMENT_UPDATED',
      payload: {
        tenantId: tenant,
        occurredAt,
        documentId,
        updatedByUserId: userId,
        updatedAt: occurredAt,
        changedFields: ['content'],
      },
    });
  } catch (eventError) {
    console.error('[saveContactGroupNote] Failed to publish DOCUMENT_UPDATED search event:', eventError);
  }
}

/**
 * Get note content for a group. Returns empty content when the group has no
 * linked notes document yet — the editor's first save creates it.
 */
export const getContactGroupNoteContent = withAuth(async (
  user: GroupNoteActionUser,
  { tenant },
  groupId: string,
): Promise<ContactGroupNoteContent | GroupNoteActionError> => {
  try {
    await assertGroupNotePermission(user, 'read');
  } catch (error) {
    const expected = groupNoteActionErrorFrom(error);
    if (expected) return expected;
    throw error;
  }

  const { knex } = await createTenantKnex();

  try {
    const group = await tenantDb(knex, tenant).table('contact_groups')
      .where({ group_id: groupId })
      .select('notes_document_id')
      .first();

    if (!group) throw new Error('Contact group not found');

    if (!group.notes_document_id) {
      return { document: null, blockData: null, lastUpdated: null };
    }

    const document = await tenantDb(knex, tenant).table('documents')
      .where({ document_id: group.notes_document_id })
      .first() as IDocument | undefined;

    if (!document) {
      return { document: null, blockData: null, lastUpdated: null };
    }

    const blockContent = await getBlockContent(group.notes_document_id);
    if (isActionPermissionError(blockContent) || isActionMessageError(blockContent)) {
      return blockContent as GroupNoteActionError;
    }

    let parsedBlockData: unknown | null = null;
    if (blockContent?.block_data) {
      if (typeof blockContent.block_data === 'string') {
        try {
          parsedBlockData = JSON.parse(blockContent.block_data);
        } catch {
          // If parsing fails, return the raw string so the editor can still display something.
          parsedBlockData = blockContent.block_data;
        }
      } else {
        parsedBlockData = blockContent.block_data;
      }
    }

    return {
      document,
      blockData: parsedBlockData,
      lastUpdated: blockContent?.updated_at || document.updated_at || null,
    };
  } catch (error) {
    console.error('Error getting contact group note content:', error);
    const expected = groupNoteActionErrorFrom(error);
    if (expected) return expected;
    throw error;
  }
});

/**
 * Save note content for a group: update the linked document, or create one
 * (with its `contact_group` association) and link it on first save.
 */
export const saveContactGroupNote = withAuth(async (
  user: GroupNoteActionUser,
  { tenant },
  groupId: string,
  blockData: unknown,
): Promise<{ document_id: string } | GroupNoteActionError> => {
  try {
    await assertGroupNotePermission(user, 'update');
    if (!groupId) throw new Error('VALIDATION_ERROR: Group ID is required');
  } catch (error) {
    const expected = groupNoteActionErrorFrom(error);
    if (expected) return expected;
    throw error;
  }

  const { knex } = await createTenantKnex();

  try {
    const group = await tenantDb(knex, tenant).table('contact_groups')
      .where({ group_id: groupId })
      .select('group_id', 'name', 'notes_document_id')
      .first();

    if (!group) throw new Error('Contact group not found');

    if (group.notes_document_id) {
      const updateResult = await updateBlockContent(group.notes_document_id, {
        block_data: blockData,
        user_id: user.user_id,
      });
      if (isActionPermissionError(updateResult) || isActionMessageError(updateResult)) {
        return updateResult as GroupNoteActionError;
      }

      await publishGroupNoteDocumentUpdated(tenant, group.notes_document_id, user.user_id);
      revalidateGroupPaths(undefined, groupId);

      return { document_id: group.notes_document_id };
    }

    const createResult = await createBlockDocument({
      document_name: `${group.name} Notes`,
      user_id: user.user_id,
      block_data: blockData,
      entityId: groupId,
      entityType: 'contact_group',
    });
    if (isActionPermissionError(createResult) || isActionMessageError(createResult)) {
      return createResult as GroupNoteActionError;
    }
    const { document_id } = createResult;

    await tenantDb(knex, tenant).table('contact_groups')
      .where({ group_id: groupId })
      .update({
        notes_document_id: document_id,
        updated_at: knex.fn.now(),
      });

    await publishGroupNoteDocumentUpdated(tenant, document_id, user.user_id);
    revalidateGroupPaths(undefined, groupId);

    return { document_id };
  } catch (error) {
    console.error('Error saving contact group note:', error);
    const expected = groupNoteActionErrorFrom(error);
    if (expected) return expected;
    throw error;
  }
});

/**
 * Delete notes for a group: removes the link and optionally deletes the
 * document (block content → associations → document, in FK order).
 */
export const deleteContactGroupNote = withAuth(async (
  user: GroupNoteActionUser,
  { tenant },
  groupId: string,
  deleteDocument: boolean = false,
): Promise<void | GroupNoteActionError> => {
  try {
    await assertGroupNotePermission(user, 'update');
    if (!groupId) throw new Error('VALIDATION_ERROR: Group ID is required');
  } catch (error) {
    const expected = groupNoteActionErrorFrom(error);
    if (expected) return expected;
    throw error;
  }

  const { knex } = await createTenantKnex();

  try {
    const group = await tenantDb(knex, tenant).table('contact_groups')
      .where({ group_id: groupId })
      .select('notes_document_id')
      .first();

    if (!group || !group.notes_document_id) return; // No notes to delete

    await withTransaction(knex, async (trx: Knex.Transaction) => {
      await tenantDb(trx, tenant).table('contact_groups')
        .where({ group_id: groupId })
        .update({
          notes_document_id: null,
          updated_at: trx.fn.now(),
        });

      if (deleteDocument) {
        // Delete block content first (due to FK)
        await tenantDb(trx, tenant).table('document_block_content')
          .where({ document_id: group.notes_document_id })
          .delete();

        // Delete document associations
        await tenantDb(trx, tenant).table('document_associations')
          .where({ document_id: group.notes_document_id })
          .delete();

        // Delete the document
        await tenantDb(trx, tenant).table('documents')
          .where({ document_id: group.notes_document_id })
          .delete();
      }
    });

    revalidateGroupPaths(undefined, groupId);
  } catch (error) {
    console.error('Error deleting contact group note:', error);
    const expected = groupNoteActionErrorFrom(error);
    if (expected) return expected;
    throw error;
  }
});
