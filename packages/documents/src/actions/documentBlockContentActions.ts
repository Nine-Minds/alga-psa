'use server';

import { isDocumentAssociationCreateAllowed } from '@alga-psa/authorization/recordCreateAuthorization';
import { createTenantKnex, tenantDb, withTransaction } from '@alga-psa/db';
import { withAuth, hasPermission } from '@alga-psa/auth';
import { Knex } from 'knex';
import { v4 as uuidv4 } from 'uuid';
import Document from '../models/document';
import DocumentAssociation from '@alga-psa/documents/models/documentAssociation';
import { CacheFactory } from '../cache/CacheFactory';
import type { DocumentInsert, IDocument, IDocumentAssociationInput } from '@alga-psa/types';
import { publishEvent } from '@alga-psa/event-bus/publishers';
import { publishWorkflowEvent } from '@alga-psa/event-bus/publishers';
import { buildDocumentAssociatedPayload } from '@alga-psa/workflow-streams';
import { getAuthorizedDocumentById } from './documentActions';
import { isDocumentFieldRedacted } from '@shared/lib/documentAuthorization';
import { permissionError, isActionPermissionError } from '@alga-psa/ui/lib/errorHandling';
import {
  documentActionErrorFrom,
  type DocumentActionError,
} from './documentActionErrors';
import { assertEntityAssociationAllowed, type AssociationEntityType } from '../lib/entityAssociationPolicy';
import { authorizeAssetAssociationWrite } from '../lib/assetAssociationAuthorization';
import { resolveToggleAudience } from '@shared/lib/documentAudienceWriter';
import { seatHomeClientForUnattachedDocument } from '../lib/seatDocumentHome';

interface BlockContentInput {
  block_data: any; // JSON data from block editor
  version_id?: string;
}

interface DocumentBlockContent {
  content_id: string;
  block_data: unknown;
  version_id: string | null;
  created_at: Date | string;
  updated_at: Date | string;
}

interface CreateBlockDocumentInput extends BlockContentInput {
  document_name: string;
  /** @deprecated Compatibility only; must match the authenticated principal. */
  user_id?: string;
  type_id?: string;
  entityId?: string;
  entityType?: AssociationEntityType;
  folder_path?: string | null;
}

function tenantScopedTable(
  conn: Knex | Knex.Transaction,
  table: string,
  tenant: string,
): Knex.QueryBuilder {
  return tenantDb(conn, tenant).table(table);
}

async function publishDocumentUpdatedSearchEvent(
  tenant: string,
  documentId: string,
  userId: string | undefined,
  changedFields: string[],
  source: string,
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
        changedFields,
      },
    });
  } catch (eventError) {
    console.error(`[${source}] Failed to publish DOCUMENT_UPDATED search event:`, eventError);
  }
}

// Create a new document with block content
export const createBlockDocument = withAuth(async (
  user,
  { tenant },
  input: CreateBlockDocumentInput
): Promise<{ document_id: string; content_id: string } | DocumentActionError> => {
  if (!await hasPermission(user, 'document', 'create')) {
    return permissionError('Permission denied: Cannot create documents', 'documents:errors.permissions.create');
  }
  if (input.entityType === 'asset' && !await hasPermission(user, 'asset', 'update')) {
    return permissionError('Permission denied: Cannot update assets');
  }

  const { knex } = await createTenantKnex();

  if (input.user_id !== undefined && input.user_id !== user.user_id) {
    return permissionError('Permission denied: Cannot create documents for another user', 'documents:errors.permissions.create');
  }
  if (Boolean(input.entityId) !== Boolean(input.entityType)) {
    return permissionError('Permission denied: Cannot associate documents', 'documents:errors.permissions.associate');
  }
  try {
    if (input.entityId && input.entityType) {
      await assertEntityAssociationAllowed(knex, tenant, user, input.entityType, input.entityId);
    }
  } catch (error) {
    const expectedError = documentActionErrorFrom(error);
    if (expectedError) return expectedError;
    throw error;
  }

  try {
    let createdAssociation:
      | { documentId: string; entityId: string; entityType: string; associationId: string }
      | undefined;

    // Start transaction to ensure both document and block content are created atomically
    const result = await withTransaction(knex, async (trx: Knex.Transaction) => {
      if (input.entityId && input.entityType === 'asset') {
        const assetAuthorization = await authorizeAssetAssociationWrite(trx, tenant, user, input.entityId);
        if (assetAuthorization) return assetAuthorization;
      }
      if (input.entityId && input.entityType && !await isDocumentAssociationCreateAllowed(trx, {
        tenant,
        user,
        targets: [{ entityType: input.entityType, entityId: input.entityId }],
      })) {
        return permissionError('Permission denied: Cannot create documents', 'documents:errors.permissions.create');
      }
      // A seat technician's unattached document is filed under their own client, client-visible, so their seat's
      // read rules serve it back to them (see `seatHomeClientForUnattachedDocument`).
      const seatClientId = input.entityId || input.entityType
        ? null
        : await seatHomeClientForUnattachedDocument(trx, tenant, user, {});
      if (seatClientId && !await isDocumentAssociationCreateAllowed(trx, {
        tenant,
        user,
        targets: [{ entityType: 'client', entityId: seatClientId }],
      })) {
        return permissionError('Permission denied: Cannot create documents', 'documents:errors.permissions.create');
      }
      const associationTarget = input.entityId && input.entityType
        ? { entityId: input.entityId, entityType: input.entityType }
        : seatClientId ? { entityId: seatClientId, entityType: 'client' } : null;
      const documentId = uuidv4();

      // Create the document directly in the transaction
      // Visible only for a seat technician's unattached document (main's behaviour); otherwise the author's default.
      const audience = await resolveToggleAudience(trx, tenant, user, seatClientId !== null);
      if (audience.ok === false) {
        return permissionError(`Permission denied: Cannot store this document's audience (${audience.refusal})`, 'documents:errors.permissions.create');
      }
      const documentData: DocumentInsert = {
        document_id: documentId,
        document_name: input.document_name,
        user_id: user.user_id,
        created_by: user.user_id,
        tenant,
        type_id: input.type_id || null,
        folder_path: input.folder_path === null ? undefined : input.folder_path,
        order_number: 0,
        ...audience.columns,
      };

      const documentResult = await Document.insert(trx, documentData);

      // Create the block content
      const [blockContent] = await tenantScopedTable(trx, 'document_block_content', tenant)
        .insert({
          content_id: uuidv4(),
          document_id: documentResult.document_id,
          block_data: typeof input.block_data === 'string' ? input.block_data : JSON.stringify(input.block_data),
          version_id: input.version_id,
          tenant,
          created_at: trx.fn.now(),
          updated_at: trx.fn.now()
        })
        .returning('content_id');

      // If entity information is provided (or the seat technician's own client applies), create association
      if (associationTarget) {
        const associationData: IDocumentAssociationInput = {
          document_id: documentResult.document_id,
          entity_id: associationTarget.entityId,
          entity_type: associationTarget.entityType as IDocumentAssociationInput['entity_type'],
          tenant
        };
        const created = await DocumentAssociation.create(trx, associationData);
        createdAssociation = {
          documentId: documentResult.document_id,
          entityId: associationTarget.entityId,
          entityType: associationTarget.entityType,
          associationId: created.association_id,
        };
      }

      return {
        document_id: documentResult.document_id,
        document_name: input.document_name,
        content_id: blockContent.content_id,
        block_data: input.block_data
      };
    });

    if ('permissionError' in result) return result;

    if (createdAssociation) {
      try {
        const occurredAt = new Date().toISOString();
        await publishWorkflowEvent({
          eventType: 'DOCUMENT_ASSOCIATED',
          payload: buildDocumentAssociatedPayload({
            documentId: createdAssociation.documentId,
            entityType: createdAssociation.entityType,
            entityId: createdAssociation.entityId,
            associatedByUserId: user.user_id,
            associatedAt: occurredAt,
          }),
          ctx: {
            tenantId: tenant,
            occurredAt,
            actor: { actorType: 'USER', actorUserId: user.user_id },
          },
          idempotencyKey: `document_associated:${createdAssociation.associationId}`,
        });
      } catch (eventError) {
        console.error('[createBlockDocument] Failed to publish DOCUMENT_ASSOCIATED workflow event:', eventError);
      }
    }

    // After transaction commits successfully, publish event for mention notifications
    const dbUser = await tenantScopedTable(knex, 'users', tenant)
      .select('first_name', 'last_name')
      .where({ user_id: user.user_id })
      .first();

    const authorName = dbUser ? `${dbUser.first_name} ${dbUser.last_name}` : 'Unknown User';

    // Publish USER_MENTIONED_IN_DOCUMENT event
    try {
      await publishEvent({
        eventType: 'USER_MENTIONED_IN_DOCUMENT',
        payload: {
          tenantId: tenant,
          documentId: result.document_id,
          documentName: result.document_name,
          userId: user.user_id,
          content: typeof result.block_data === 'string' ? result.block_data : JSON.stringify(result.block_data)
        }
      });
      console.log(`[createBlockDocument] Published USER_MENTIONED_IN_DOCUMENT event for document:`, result.document_id);
    } catch (eventError) {
      console.error(`[createBlockDocument] Failed to publish USER_MENTIONED_IN_DOCUMENT event:`, eventError);
      // Don't throw - allow document creation to succeed even if event publishing fails
    }

    await publishDocumentUpdatedSearchEvent(
      tenant,
      result.document_id,
      user.user_id,
      ['document_name', 'content'],
      'createBlockDocument',
    );

    return {
      document_id: result.document_id,
      content_id: result.content_id
    };
  } catch (error) {
    console.error('Error creating block document:', error);
    const expectedError = documentActionErrorFrom(error);
    if (expectedError) {
      return expectedError;
    }
    throw error;
  }
});

// Get document block content
export const getBlockContent = withAuth(async (user, { tenant }, documentId: string): Promise<DocumentBlockContent | null | DocumentActionError> => {
  const { knex } = await createTenantKnex();

  try {
    if (!await hasPermission(user, 'document', 'read')) {
      return permissionError('Permission denied: Cannot read documents', 'documents:errors.permissions.read');
    }

    const content = await withTransaction(knex, async (trx: Knex.Transaction) => {
      const authorizedDocument = await getAuthorizedDocumentById(trx, tenant, user, documentId);
      if (!authorizedDocument) {
        return permissionError('Permission denied: Cannot read documents', 'documents:errors.permissions.read');
      }
      if (isDocumentFieldRedacted(authorizedDocument, 'content')) {
        return null;
      }

      return tenantScopedTable(trx, 'document_block_content', tenant)
        .where({ document_id: documentId })
        .select('content_id', 'block_data', 'version_id', 'created_at', 'updated_at')
        .first();
    });

    if (isActionPermissionError(content)) {
      return content as DocumentActionError;
    }

    return content || null;
  } catch (error) {
    console.error('Error getting block content:', error);
    const expectedError = documentActionErrorFrom(error);
    if (expectedError) {
      return expectedError;
    }
    throw error;
  }
});

// Update or create document block content
export const updateBlockContent = withAuth(async (
  user,
  { tenant },
  documentId: string,
  input: BlockContentInput & { user_id: string }
): Promise<unknown | DocumentActionError> => {
  const { knex } = await createTenantKnex();

  try {
    if (!await hasPermission(user, 'document', 'update')) {
      return permissionError('Permission denied: Cannot update documents', 'documents:errors.permissions.update');
    }

    const result = await withTransaction(knex, async (trx: Knex.Transaction) => {
      const document = await getAuthorizedDocumentById(trx, tenant, user, documentId);

      if (!document) {
        return permissionError('Permission denied: Cannot update documents', 'documents:errors.permissions.update');
      }
      if (isDocumentFieldRedacted(document, 'content')) {
        return permissionError('Permission denied: Cannot update redacted document content', 'documents:errors.permissions.update');
      }

      // Check if block content exists
      const existingContent = await tenantScopedTable(trx, 'document_block_content', tenant)
        .where({ document_id: documentId })
        .first();

      if (existingContent) {
        // Capture old content before updating
        const oldContent = existingContent.block_data;

        // Update existing content
        const [updatedContent] = await tenantScopedTable(trx, 'document_block_content', tenant)
          .where({ document_id: documentId })
          .update({
            block_data: typeof input.block_data === 'string' ? input.block_data : JSON.stringify(input.block_data),
            version_id: input.version_id,
            updated_at: trx.fn.now()
          })
          .returning(['content_id', 'block_data', 'version_id']);

        // Update document's updated_at and edited_by
        await tenantScopedTable(trx, 'documents', tenant)
          .where({ document_id: documentId })
          .update({
            updated_at: trx.fn.now(),
            edited_by: user.user_id
          });

        // Invalidate the preview cache for this document
        const cache = CacheFactory.getPreviewCache(tenant);
        await cache.delete(documentId);
        console.log(`[updateBlockContent] Invalidated preview cache for document ${documentId}`);

        return { updatedContent, document, oldContent };
      } else {
        // Create new block content record
        const [newContent] = await tenantScopedTable(trx, 'document_block_content', tenant)
          .insert({
            content_id: uuidv4(),
            document_id: documentId,
            block_data: typeof input.block_data === 'string' ? input.block_data : JSON.stringify(input.block_data),
            version_id: input.version_id,
            tenant,
            created_at: trx.fn.now(),
            updated_at: trx.fn.now()
          })
          .returning(['content_id', 'block_data', 'version_id']);

        return { updatedContent: newContent, document };
      }
    });

    if (isActionPermissionError(result)) {
      return result as DocumentActionError;
    }

    // After transaction commits successfully, publish event
    // Get user details for event
    const dbUser = await tenantScopedTable(knex, 'users', tenant)
      .select('first_name', 'last_name')
      .where({ user_id: user.user_id })
      .first();

    const authorName = dbUser ? `${dbUser.first_name} ${dbUser.last_name}` : 'Unknown User';

    // Publish USER_MENTIONED_IN_DOCUMENT event for mention notifications
    try {
      const newContent = typeof input.block_data === 'string' ? input.block_data : JSON.stringify(input.block_data);

      // Build event payload with old and new content for updates
      const eventPayload: any = {
        tenantId: tenant,
        documentId: documentId,
        documentName: result.document.document_name,
        userId: user.user_id,
        content: newContent
      };

      // If this is an update (oldContent exists), include comparison data
      if (result.oldContent !== undefined) {
        eventPayload.oldContent = result.oldContent;
        eventPayload.newContent = newContent;
        eventPayload.isUpdate = true;
      }

      await publishEvent({
        eventType: 'USER_MENTIONED_IN_DOCUMENT',
        payload: eventPayload
      });
      console.log(`[updateBlockContent] Published USER_MENTIONED_IN_DOCUMENT event for document:`, documentId);
    } catch (eventError) {
      console.error(`[updateBlockContent] Failed to publish USER_MENTIONED_IN_DOCUMENT event:`, eventError);
      // Don't throw - allow document update to succeed even if event publishing fails
    }

    await publishDocumentUpdatedSearchEvent(
      tenant,
      documentId,
      user.user_id,
      ['content'],
      'updateBlockContent',
    );

    return result.updatedContent;
  } catch (error) {
    console.error('Error updating block content:', error);
    const expectedError = documentActionErrorFrom(error);
    if (expectedError) {
      return expectedError;
    }
    throw error;
  }
});

// Delete document block content
export const deleteBlockContent = withAuth(async (_user, { tenant }, documentId: string): Promise<void | DocumentActionError> => {
  const { knex } = await createTenantKnex();

  try {
    if (!await hasPermission(_user, 'document', 'delete')) {
      return permissionError('Permission denied: Cannot delete documents', 'documents:errors.permissions.delete');
    }

    const deletionResult = await withTransaction(knex, async (trx: Knex.Transaction) => {
      const authorizedDocument = await getAuthorizedDocumentById(trx, tenant, _user, documentId);
      if (!authorizedDocument) {
        return permissionError('Permission denied: Cannot delete documents', 'documents:errors.permissions.delete');
      }

      return tenantScopedTable(trx, 'document_block_content', tenant)
        .where({ document_id: documentId })
        .delete();
    });

    if (isActionPermissionError(deletionResult)) {
      return deletionResult as DocumentActionError;
    }

    await publishDocumentUpdatedSearchEvent(
      tenant,
      documentId,
      _user.user_id,
      ['content'],
      'deleteBlockContent',
    );
  } catch (error) {
    console.error('Error deleting block content:', error);
    const expectedError = documentActionErrorFrom(error);
    if (expectedError) {
      return expectedError;
    }
    throw error;
  }
});
