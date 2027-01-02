'use server';

/**
 * Contact Notes Actions
 *
 * Server actions for managing BlockNote-formatted notes on contacts.
 * Uses the document system with a 1:1 relationship (contacts.notes_document_id).
 */

import { authorizeRecordMutation } from '@alga-psa/authorization/recordMutationAuthorization';
import { createTenantKnex, tenantDb } from '@alga-psa/db';
import { registerAfterCommit, withTransaction } from '@alga-psa/db';
import { Knex } from 'knex';
import { withAuth } from '@alga-psa/auth';
import { getBlockContent } from '@alga-psa/block-content/actions/blockContentActions';
import { createBlockDocumentAs, updateBlockContentAs } from '@alga-psa/block-content/lib/blockContentWrites';
import type { IDocument } from '@alga-psa/types';
import { publishEvent, publishWorkflowEvent } from '@alga-psa/event-bus/publishers';
import { buildNoteCreatedPayload } from '@alga-psa/workflow-streams';
import { assertMspPermission } from '../../lib/authHelpers';
import {
  actionError,
  isActionMessageError,
  isActionPermissionError,
  permissionError,
  type ActionMessageError,
  type ActionPermissionError,
} from '@alga-psa/ui/lib/errorHandling';

export interface ContactNoteContent {
  document: IDocument | null;
  blockData: unknown | null;
  lastUpdated: string | null;
}

type ContactNoteActionError = ActionMessageError | ActionPermissionError;

function contactNoteActionErrorFrom(error: unknown): ContactNoteActionError | null {
  if (isActionPermissionError(error) || isActionMessageError(error)) {
    return error as ContactNoteActionError;
  }
  if (!(error instanceof Error)) {
    return null;
  }
  if (error.message.includes('Permission denied')) {
    return permissionError(error.message);
  }
  if (error.message === 'Contact not found') {
    return actionError('Contact not found', 'msp/contacts:errors.contact.notFound');
  }
  return null;
}

/**
 * Keep the search index in step with note edits. The block-content helpers in
 * @alga-psa/block-content do not fire document events, so without this a note
 * stays unsearchable until the nightly search:reconcile run.
 */
async function publishNoteDocumentUpdated(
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
    console.error('[saveContactNote] Failed to publish DOCUMENT_UPDATED search event:', eventError);
  }
}

/**
 * Get note content for a contact
 * Returns the BlockNote content if the contact has a linked notes document
 */
export const getContactNoteContent = withAuth(async (
  user,
  { tenant },
  contactId: string
): Promise<ContactNoteContent | ContactNoteActionError> => {
  try {
    await assertMspPermission(user, 'contact', 'read', 'Permission denied: Cannot read contacts');
  } catch (error) {
    const expected = contactNoteActionErrorFrom(error);
    if (expected) return expected;
    throw error;
  }

  const { knex } = await createTenantKnex();

  try {
    // Get the contact to find notes_document_id
    const contact = await tenantDb(knex, tenant).table('contacts')
      .where({ contact_name_id: contactId })
      .select('notes_document_id')
      .first();

    if (!contact) {
      throw new Error('Contact not found');
    }

    // If no notes document exists yet, return empty content
    if (!contact.notes_document_id) {
      return {
        document: null,
        blockData: null,
        lastUpdated: null,
      };
    }

    // Get the document
    const document = await tenantDb(knex, tenant).table('documents')
      .where({ document_id: contact.notes_document_id })
      .first() as IDocument | undefined;

    if (!document) {
      return {
        document: null,
        blockData: null,
        lastUpdated: null,
      };
    }

    // Get the block content
    const blockContent = await getBlockContent(contact.notes_document_id);
    if (isActionPermissionError(blockContent) || isActionMessageError(blockContent)) return blockContent as ContactNoteActionError;

    let parsedBlockData: unknown | null = null;
    if (blockContent?.block_data) {
      if (typeof blockContent.block_data === 'string') {
        try {
          parsedBlockData = JSON.parse(blockContent.block_data);
        } catch (parseError) {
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
    console.error('Error getting contact note content:', error);
    const expected = contactNoteActionErrorFrom(error);
    if (expected) return expected;
    throw error;
  }
});

/**
 * Save note content for a contact
 * Creates a new document if one doesn't exist, or updates the existing one
 */
export const saveContactNote = withAuth(async (
  user,
  { tenant },
  contactId: string,
  blockData: unknown
): Promise<{ document_id: string } | ContactNoteActionError> => {
  try {
    await assertMspPermission(user, 'contact', 'update', 'Permission denied: Cannot update contacts');
  } catch (error) {
    const expected = contactNoteActionErrorFrom(error);
    if (expected) return expected;
    throw error;
  }

  const { knex } = await createTenantKnex();

  try {
    return await withTransaction(knex, async (trx: Knex.Transaction) => {
      const contact = await authorizeRecordMutation(trx, {
        tenant, user, resourceType: 'contact', action: 'update', recordId: contactId,
      });

      if (contact.notes_document_id) {
        // Update existing document
        const updateResult = await updateBlockContentAs(user, tenant, contact.notes_document_id, {
          block_data: blockData,
          user_id: user.user_id,
        }, trx);
        if (isActionPermissionError(updateResult) || isActionMessageError(updateResult)) return updateResult as ContactNoteActionError;

        registerAfterCommit(trx, () => publishNoteDocumentUpdated(tenant, contact.notes_document_id, user.user_id));

        return { document_id: contact.notes_document_id };
      } else {
        // Create new document and link to contact
        const createResult = await createBlockDocumentAs(user, tenant, {
          document_name: `${contact.full_name} Notes`,
          user_id: user.user_id,
          block_data: blockData,
          entityId: contactId,
          entityType: 'contact',
        }, trx);
        if (isActionPermissionError(createResult) || isActionMessageError(createResult)) return createResult as ContactNoteActionError;
        const { document_id } = createResult;

        // Update contact with notes_document_id
        await tenantDb(trx, tenant).table('contacts')
          .where({ contact_name_id: contactId })
          .update({
            notes_document_id: document_id,
            updated_at: trx.fn.now(),
          });

        registerAfterCommit(trx, async () => {
          const occurredAt = new Date().toISOString();
          await publishWorkflowEvent({
            eventType: 'NOTE_CREATED',
            payload: buildNoteCreatedPayload({
              noteId: document_id,
              entityType: 'contact',
              entityId: contactId,
              createdByUserId: user.user_id,
              createdAt: occurredAt,
              visibility: 'internal',
              bodyPreview: blockData,
            }),
            ctx: { tenantId: tenant, occurredAt, actor: { actorType: 'USER' as const, actorUserId: user.user_id } },
            idempotencyKey: `note_created:contact:${contactId}:${document_id}`,
          });

          await publishNoteDocumentUpdated(tenant, document_id, user.user_id);
        });

        return { document_id };
      }
    });
  } catch (error) {
    console.error('Error saving contact note:', error);
    const expected = contactNoteActionErrorFrom(error);
    if (expected) return expected;
    throw error;
  }
});

/**
 * Delete notes for a contact
 * Removes the link and optionally deletes the document
 */
export const deleteContactNote = withAuth(async (
  user,
  { tenant },
  contactId: string,
  deleteDocument: boolean = false
): Promise<void | ContactNoteActionError> => {
  try {
    await assertMspPermission(user, 'contact', 'update', 'Permission denied: Cannot update contacts');
  } catch (error) {
    const expected = contactNoteActionErrorFrom(error);
    if (expected) return expected;
    throw error;
  }

  const { knex } = await createTenantKnex();

  try {
    await withTransaction(knex, async (trx: Knex.Transaction) => {
      const contact = await authorizeRecordMutation(trx, {
        tenant, user, resourceType: 'contact', action: 'update', recordId: contactId,
      });
      if (!contact.notes_document_id) return;

      // Unlink the document from the contact
      await tenantDb(trx, tenant).table('contacts')
        .where({ contact_name_id: contactId })
        .update({
          notes_document_id: null,
          updated_at: trx.fn.now(),
        });

      // Optionally delete the document entirely
      if (deleteDocument) {
        // Delete block content first (due to FK)
        await tenantDb(trx, tenant).table('document_block_content')
          .where({ document_id: contact.notes_document_id })
          .delete();

        // Delete document associations
        await tenantDb(trx, tenant).table('document_associations')
          .where({ document_id: contact.notes_document_id })
          .delete();

        // Delete the document
        await tenantDb(trx, tenant).table('documents')
          .where({ document_id: contact.notes_document_id })
          .delete();
      }
    });
  } catch (error) {
    console.error('Error deleting contact note:', error);
    const expected = contactNoteActionErrorFrom(error);
    if (expected) return expected;
    throw error;
  }
});
