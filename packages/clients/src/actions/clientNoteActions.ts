'use server';

/**
 * Client Notes Actions
 *
 * Server actions for managing BlockNote-formatted notes on clients.
 * Uses the document system with a 1:1 relationship (companies.notes_document_id).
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
import { assertMspPermission } from '../lib/authHelpers';
import {
  actionError,
  isActionMessageError,
  isActionPermissionError,
  permissionError,
  type ActionMessageError,
  type ActionPermissionError,
} from '@alga-psa/ui/lib/errorHandling';

export interface ClientNoteContent {
  document: IDocument | null;
  blockData: unknown | null;
  lastUpdated: string | null;
}

type ClientNoteActionError = ActionMessageError | ActionPermissionError;

function clientNoteActionErrorFrom(error: unknown): ClientNoteActionError | null {
  if (isActionPermissionError(error) || isActionMessageError(error)) {
    return error as ClientNoteActionError;
  }
  if (!(error instanceof Error)) {
    return null;
  }
  if (error.message.includes('Permission denied')) {
    return permissionError(error.message);
  }
  if (error.message === 'Client not found') {
    return actionError('Client not found', 'msp/clients:errors.client.notFound');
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
    console.error('[saveClientNote] Failed to publish DOCUMENT_UPDATED search event:', eventError);
  }
}

/**
 * Get note content for a client
 * Returns the BlockNote content if the client has a linked notes document
 */
export const getClientNoteContent = withAuth(async (
  user,
  { tenant },
  clientId: string
): Promise<ClientNoteContent | ClientNoteActionError> => {
  try {
    await assertMspPermission(user, 'client', 'read', 'Permission denied: Cannot read clients');
  } catch (error) {
    const expected = clientNoteActionErrorFrom(error);
    if (expected) return expected;
    throw error;
  }

  const { knex } = await createTenantKnex();

  try {
    // Get the client to find notes_document_id
    const client = await tenantDb(knex, tenant).table('clients')
      .where({ client_id: clientId })
      .select('notes_document_id')
      .first();

    if (!client) {
      throw new Error('Client not found');
    }

    // If no notes document exists yet, return empty content
    if (!client.notes_document_id) {
      return {
        document: null,
        blockData: null,
        lastUpdated: null,
      };
    }

    // Get the document
    const document = await tenantDb(knex, tenant).table('documents')
      .where({ document_id: client.notes_document_id })
      .first() as IDocument | undefined;

    if (!document) {
      return {
        document: null,
        blockData: null,
        lastUpdated: null,
      };
    }

    // Get the block content
    const blockContent = await getBlockContent(client.notes_document_id);
    if (isActionPermissionError(blockContent) || isActionMessageError(blockContent)) return blockContent as ClientNoteActionError;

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
    console.error('Error getting client note content:', error);
    const expected = clientNoteActionErrorFrom(error);
    if (expected) return expected;
    throw error;
  }
});

/**
 * Save note content for a client
 * Creates a new document if one doesn't exist, or updates the existing one
 */
export const saveClientNote = withAuth(async (
  user,
  { tenant },
  clientId: string,
  blockData: unknown
): Promise<{ document_id: string } | ClientNoteActionError> => {
  try {
    await assertMspPermission(user, 'client', 'update', 'Permission denied: Cannot update clients');
  } catch (error) {
    const expected = clientNoteActionErrorFrom(error);
    if (expected) return expected;
    throw error;
  }

  const { knex } = await createTenantKnex();

  try {
    return await withTransaction(knex, async (trx: Knex.Transaction) => {
      const client = await authorizeRecordMutation(trx, {
        tenant, user, resourceType: 'client', action: 'update', recordId: clientId,
      });

      if (client.notes_document_id) {
        // Update existing document
        const updateResult = await updateBlockContentAs(user, tenant, client.notes_document_id, {
          block_data: blockData,
          user_id: user.user_id,
        }, trx);
        if (isActionPermissionError(updateResult) || isActionMessageError(updateResult)) return updateResult as ClientNoteActionError;

        registerAfterCommit(trx, () => publishNoteDocumentUpdated(tenant, client.notes_document_id, user.user_id));

        return { document_id: client.notes_document_id };
      } else {
        // Create new document and link to client
        const createResult = await createBlockDocumentAs(user, tenant, {
          document_name: `${client.client_name} Notes`,
          user_id: user.user_id,
          block_data: blockData,
          entityId: clientId,
          entityType: 'client',
        }, trx);
        if (isActionPermissionError(createResult) || isActionMessageError(createResult)) return createResult as ClientNoteActionError;
        const { document_id } = createResult;

        // Update client with notes_document_id
        await tenantDb(trx, tenant).table('clients')
          .where({ client_id: clientId })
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
              entityType: 'client',
              entityId: clientId,
              createdByUserId: user.user_id,
              createdAt: occurredAt,
              visibility: 'internal',
              bodyPreview: blockData,
            }),
            ctx: { tenantId: tenant, occurredAt, actor: { actorType: 'USER' as const, actorUserId: user.user_id } },
            idempotencyKey: `note_created:client:${clientId}:${document_id}`,
          });

          await publishNoteDocumentUpdated(tenant, document_id, user.user_id);
        });

        return { document_id };
      }
    });
  } catch (error) {
    console.error('Error saving client note:', error);
    const expected = clientNoteActionErrorFrom(error);
    if (expected) return expected;
    throw error;
  }
});

/**
 * Delete notes for a client
 * Removes the link and optionally deletes the document
 */
export const deleteClientNote = withAuth(async (
  user,
  { tenant },
  clientId: string,
  deleteDocument: boolean = false
): Promise<void | ClientNoteActionError> => {
  try {
    await assertMspPermission(user, 'client', 'update', 'Permission denied: Cannot update clients');
  } catch (error) {
    const expected = clientNoteActionErrorFrom(error);
    if (expected) return expected;
    throw error;
  }

  const { knex } = await createTenantKnex();

  try {
    await withTransaction(knex, async (trx: Knex.Transaction) => {
      const client = await authorizeRecordMutation(trx, {
        tenant, user, resourceType: 'client', action: 'update', recordId: clientId,
      });
      if (!client.notes_document_id) return;

      // Unlink the document from the client
      await tenantDb(trx, tenant).table('clients')
        .where({ client_id: clientId })
        .update({
          notes_document_id: null,
          updated_at: trx.fn.now(),
        });

      // Optionally delete the document entirely
      if (deleteDocument) {
        // Delete block content first (due to FK)
        await tenantDb(trx, tenant).table('document_block_content')
          .where({ document_id: client.notes_document_id })
          .delete();

        // Delete document associations
        await tenantDb(trx, tenant).table('document_associations')
          .where({ document_id: client.notes_document_id })
          .delete();

        // Delete the document
        await tenantDb(trx, tenant).table('documents')
          .where({ document_id: client.notes_document_id })
          .delete();
      }
    });
  } catch (error) {
    console.error('Error deleting client note:', error);
    const expected = clientNoteActionErrorFrom(error);
    if (expected) return expected;
    throw error;
  }
});
