/**
 * The document-creation half of an upload, for bytes that are already stored and recorded.
 *
 * Shared by `uploadDocument` (the web action, which stores the bytes first) and the resumable
 * upload route (which stores them chunk by chunk): once a file is committed and has its
 * `external_files` row, filing it, creating the document row, associating it to its entity,
 * publishing events and queuing previews is the same job. Callers authorize before storing bytes;
 * target authorization is rechecked inside the document transaction.
 *
 * Deliberately not part of the `'use server'` action module: these helpers must never become
 * client-callable server actions.
 */
import { canWriteAttachmentTicket } from '@shared/lib/ticketCommentAttachments';
import { DESCRIPTION_SESSIONS, lockTaskDescriptionSession, type TaskDescriptionUploadScope } from '@shared/lib/taskDescriptionUploadSession';
import { serves } from '@alga-psa/core/capability';
import type { ContentAudience } from '@shared/lib/contentAudience';
import { folderAudienceForCreation, resolveDocumentCreationAudience, type DocumentAuthorKind } from '@shared/lib/documentCreationAudience';
import { liveSeatClientId } from '@shared/lib/humanWork/seatAssigneeAudience';
import type { Knex } from 'knex';
import { v4 as uuidv4 } from 'uuid';
import { hasPermission } from '@alga-psa/auth';
import { isDocumentAssociationCreateAllowed } from '@alga-psa/authorization/recordCreateAuthorization';
import { tenantDb, withTransaction } from '@alga-psa/db';
import DocumentAssociation from '@alga-psa/documents/models/documentAssociation';
import { publishEvent, publishWorkflowEvent } from '@alga-psa/event-bus/publishers';
import { buildDocumentAssociatedPayload } from '@alga-psa/workflow-streams';
import { permissionError } from '@alga-psa/ui/lib/errorHandling';
import type { ActionPermissionError } from '@alga-psa/ui/lib/errorHandling';
import type { IDocument, IDocumentAssociation, IDocumentAssociationInput, IUser } from '@alga-psa/types';
import { INLINE_IMAGE_FOLDER_PATH } from './editorImageUpload';
import { ensureInlineImageFolder } from './inlineImageFiling';
import { authorizeAssetAssociationWrite } from './assetAssociationAuthorization';
import { scheduleDocumentPreviews } from './documentPreviewJob';
import { areDocumentUploadTargetsAuthorized, getDocumentUploadTargets, type DocumentUploadTarget } from './documentPermissions';
import { seatHomeClientForUnattachedDocument } from './seatDocumentHome';

// LEVERAGE: pattern action-permission-error-guard — identical guard lives in documentActions.ts (not exportable from a 'use server' module); one shared export in @alga-psa/ui/lib/errorHandling would replace both.
export function isActionPermissionErrorResult(value: unknown): value is ActionPermissionError {
  return Boolean(value) && typeof value === 'object' && typeof (value as { permissionError?: unknown }).permissionError === 'string';
}

// LEVERAGE: pattern tenant-scoped-table — document actions and shared authorization repeat this typed facade.
function tenantScopedTable(
  conn: Knex | Knex.Transaction,
  table: string,
  tenant: string,
): Knex.QueryBuilder {
  return tenantDb(conn, tenant).table(table);
}

export async function publishDocumentUpdatedSearchEvent(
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

export async function ensureEntityFoldersInitializedInternal(
  knex: Knex | Knex.Transaction,
  tenant: string,
  entityId: string,
  entityType: string,
  createdBy: string | null | undefined
) {
  const existingFolders = await tenantScopedTable(knex, 'document_folders', tenant)
    .where('entity_id', entityId)
    .andWhere('entity_type', entityType)
    .select('folder_path', 'folder_id');

  const existingPaths = new Set(existingFolders.map((folder: { folder_path: string }) => folder.folder_path));

  const defaults = await tenantScopedTable(knex, 'document_default_folders', tenant)
    .where('entity_type', entityType)
    .select('folder_name', 'folder_path', 'is_client_visible', 'sort_order')
    .orderBy('sort_order', 'asc')
    .orderBy('folder_path', 'asc');

  if (defaults.length === 0) {
    return;
  }

  const pathToFolderId = new Map<string, string>();
  for (const folder of existingFolders as Array<{ folder_path: string; folder_id: string }>) {
    pathToFolderId.set(folder.folder_path, folder.folder_id);
  }

  const foldersToInsert = defaults
    .filter((item: { folder_path: string }) => !existingPaths.has(item.folder_path))
    .map((item: { folder_name: string; folder_path: string; is_client_visible: boolean }) => {
      const folderId = uuidv4();
      pathToFolderId.set(item.folder_path, folderId);

      const segments = item.folder_path.split('/').filter(Boolean);
      const parentPath = segments.length > 1 ? '/' + segments.slice(0, -1).join('/') : null;

      return {
        tenant,
        folder_id: folderId,
        folder_path: item.folder_path,
        folder_name: item.folder_name,
        parent_folder_id: parentPath ? pathToFolderId.get(parentPath) ?? null : null,
        entity_id: entityId,
        entity_type: entityType,
        is_client_visible: item.is_client_visible,
        created_by: createdBy ?? null,
      };
    });

  if (foldersToInsert.length > 0) {
    await tenantScopedTable(knex, 'document_folders', tenant).insert(foldersToInsert).onConflict().ignore();
  }
}

/** What `uploadDocument` accepts beyond the target entity. */
export interface DocumentUploadOptions extends DocumentUploadTarget {
  folder_path?: string | null;
  commentAttachmentDraft?: boolean;
  taskDescriptionUpload?: TaskDescriptionUploadScope;
  /** Forces client visibility — used for images embedded in client-facing content. */
  isClientVisible?: boolean;
}

export interface CreateDocumentFromCommittedFileInput {
  user: IUser;
  tenant: string;
  knex: Knex;
  /** The committed object, already recorded in `external_files`. */
  file: { file_id: string; storage_path: string };
  /** Display name, declared MIME type and size the document row carries. */
  name: string;
  mimeType: string;
  size: number;
  /** Result of the document-type lookup for `mimeType`. */
  documentType: { typeId: string; isShared: boolean };
  options: DocumentUploadOptions;
  /** An explicit audience for the new document. No caller passes one yet; the rule refuses what the author may not choose. */
  audience?: ContentAudience;
  /**
   * Runs inside the document transaction, after the document and its associations are written.
   * Throwing rolls the whole creation back (used to flip an upload session to `completed`
   * atomically with the document it produced).
   */
  withinTransaction?: (trx: Knex.Transaction, document: IDocument) => Promise<void>;
  /** Label for log lines. */
  source?: string;
}

export type CreateDocumentFromCommittedFileResult =
  | { success: true; document: IDocument }
  | ActionPermissionError;

export async function createDocumentFromCommittedFile(
  input: CreateDocumentFromCommittedFileInput,
): Promise<CreateDocumentFromCommittedFileResult> {
  const { user, tenant, knex, file: uploadResult, name, mimeType, size, options, documentType } = input;
  const source = input.source ?? 'createDocumentFromCommittedFile';
  const authenticatedUserId = user.user_id;
  const { typeId, isShared } = documentType;

  let createdAssociations: Array<{
    associationId: string;
    documentId: string;
    entityId: string;
    entityType: string;
  }> = [];

  // Use transaction for document creation and associations
  const result: { success: true; document: IDocument } | ActionPermissionError = await withTransaction(knex, async (trx: Knex.Transaction): Promise<{ success: true; document: IDocument } | ActionPermissionError> => {
    if (options.commentAttachmentDraft && options.ticketId
      && !await canWriteAttachmentTicket(trx, tenant, user.user_id, options.ticketId)) {
      return permissionError('Permission denied: Cannot attach files to this ticket');
    }
    const descriptionSession = options.taskDescriptionUpload
      ? await lockTaskDescriptionSession(trx, tenant, user, options.taskDescriptionUpload)
      : null;
    if (descriptionSession && descriptionSession.state !== 'open') throw new Error('Description upload session is closed');
    if (!await areDocumentUploadTargetsAuthorized(trx, tenant, user, options)) {
      return permissionError('Permission denied: Cannot access association target');
    }
    if (options.assetId) {
      const assetAuthorization = await authorizeAssetAssociationWrite(trx, tenant, user, options.assetId);
      if (assetAuthorization) return assetAuthorization;
    }
    // Refused before anything is written: the document row is part of the same create.
    if (!await isDocumentAssociationCreateAllowed(trx, {
      tenant,
      user,
      targets: getDocumentUploadTargets(options),
    })) {
      return permissionError('Permission denied: Cannot associate documents', 'documents:errors.permissions.associate');
    }
    // A seat technician's unattached document belongs to their own client, and is client-visible: documents reach a
    // seat only through its client, so an unattached one would be stored and never served back to its uploader.
    const seatClientId = await seatHomeClientForUnattachedDocument(trx, tenant, user, options);
    if (seatClientId && !await isDocumentAssociationCreateAllowed(trx, {
      tenant,
      user,
      targets: [{ entityType: 'client', entityId: seatClientId }],
    })) {
      return permissionError('Permission denied: Cannot associate documents', 'documents:errors.permissions.associate');
    }
    // Auto-file into entity folder if folder_path not set and entity context exists.
    // Callers without `document:create` (ticket-only grant) cannot choose an arbitrary folder or
    // trigger tenant-level folder creation (e.g. `/Knowledge Base/Attachments`); ignore their
    // `folder_path` so the upload falls through to automatic ticket folder filing.
    // Best-effort: never fails the upload, wraps in try/catch
    const canChooseFolder = options.folder_path
      ? await hasPermission(user, 'document', 'create', trx)
      : false;
    let resolvedFolderPath: string | undefined = canChooseFolder ? (options.folder_path || undefined) : undefined;

    // Inline editor images name a tenant-level folder that no wizard creates.
    // Provision it on first use so a customer never has to make it by hand,
    // and so a missing folder cannot quietly dump the image into the root.
    if (resolvedFolderPath === INLINE_IMAGE_FOLDER_PATH) {
      try {
        await ensureInlineImageFolder(trx, tenant, authenticatedUserId);
      } catch (folderError) {
        console.error(`[${source}] Failed to provision the inline image folder:`, folderError);
      }
    }

    if (!resolvedFolderPath) {
      try {
        const primaryEntity = options.ticketId ? { id: options.ticketId, type: 'ticket' }
          : options.projectTaskId ? { id: options.projectTaskId, type: 'project_task' }
          : options.contractId ? { id: options.contractId, type: 'contract' }
          : options.opportunityId ? { id: options.opportunityId, type: 'opportunity' }
          : options.clientId ? { id: options.clientId, type: 'client' }
          : options.assetId ? { id: options.assetId, type: 'asset' }
          : options.productId ? { id: options.productId, type: 'product' }
          : null;

        if (primaryEntity) {
          await ensureEntityFoldersInitializedInternal(
            trx,
            tenant,
            primaryEntity.id,
            primaryEntity.type,
            authenticatedUserId
          );

          const entityFolderQuery = () =>
            tenantScopedTable(trx, 'document_folders', tenant)
              .andWhere('entity_id', primaryEntity.id)
              .andWhere('entity_type', primaryEntity.type);

          if (primaryEntity.type === 'ticket') {
            const attachmentsFolder = await entityFolderQuery()
              .andWhere('folder_path', '/Tickets/Attachments')
              .select('folder_path')
              .first();

            if (attachmentsFolder) {
              resolvedFolderPath = attachmentsFolder.folder_path;
            }
          }

          if (!resolvedFolderPath) {
            // Fall back to the first entity-scoped folder for older setups.
            const entityFolder = await entityFolderQuery()
              .orderBy('folder_path', 'asc')
              .select('folder_path')
              .first();

            if (entityFolder) {
              resolvedFolderPath = entityFolder.folder_path;
            }
          }
        }
      } catch {
        // Silent failure — best-effort, never fails the upload
      }
    }

    // Create document record. The audience comes from one rule (author kind, explicit choice, folder, capability);
    // is_client_visible is derived from it. The legacy "force client-visible" inputs (the isClientVisible flag, a
    // comment-attachment draft, a seat's unattached document) are an explicit `requester` choice, which every
    // author may make, so today's values do not change.
    const authorKind: DocumentAuthorKind = user.user_type === 'client'
      ? 'requester'
      : (seatClientId ?? await liveSeatClientId(trx, tenant, user)) ? 'seat' : 'staff';
    // Product files are internal, whatever the caller or the target folder says.
    // A comment-attachment draft stays client-visible even with a product, as before (its flag overrode the product reset).
    const forcedVisible = options.commentAttachmentDraft === true
      || (!options.productId && (options.isClientVisible === true || seatClientId !== null));
    let folderAudience: ContentAudience | null = null;
    const readFolder = !forcedVisible && options.isClientVisible !== false && !options.productId
      && authorKind !== 'requester' && resolvedFolderPath;
    if (readFolder) {
      try {
        const folderQuery = tenantScopedTable(trx, 'document_folders', tenant)
          .select('audience', 'is_client_visible')
          .andWhere('folder_path', resolvedFolderPath);

        const entityId = options.ticketId || options.projectTaskId || options.contractId
          || options.opportunityId || options.clientId || options.assetId || options.productId;
        const entityType = options.ticketId ? 'ticket'
          : options.projectTaskId ? 'project_task'
          : options.contractId ? 'contract'
          : options.opportunityId ? 'opportunity'
          : options.clientId ? 'client'
          : options.assetId ? 'asset'
          : options.productId ? 'product'
          : null;

        if (entityId && entityType) {
          folderQuery.andWhere('entity_id', entityId).andWhere('entity_type', entityType);
        }

        const targetFolder = await folderQuery.first();
        // The folder toggle still writes only is_client_visible (S4 moves it to audience); honour both.
        folderAudience = folderAudienceForCreation(targetFolder);
      } catch {
        // Silent failure — best-effort, never fails the upload
      }
    }
    // A client-portal user never files a product document: product files are internal, and the requester default
    // would store them client-visible (main stores false). A comment-attachment draft keeps its requester precedence.
    if (authorKind === 'requester' && options.productId && !options.commentAttachmentDraft) {
      return permissionError('Permission denied: Client users cannot upload product documents');
    }
    // The explicit choice that actually reaches the rule: a forced-visible input or a product cancels the caller's.
    const explicitAudience: ContentAudience | null = forcedVisible
      ? 'requester'
      : (options.productId ? null : input.audience ?? null);
    // Ask the capability only when shared_it can be the result: a seat author (default), a shared_it folder, or an
    // explicit shared_it choice (e.g. staff). shared_it is holdable where EITHER co-managed capability is served:
    // 'co-managed' (relationship, entitlement or product) or 'co-managed-seat' (any seat arrangement; also admits
    // hosted trial sponsors that have no entitlement row). A cancelled explicit choice does not ask.
    const canHoldSharedIt = authorKind === 'seat' || folderAudience === 'shared_it' || explicitAudience === 'shared_it'
      ? (await serves('co-managed', tenant)).served || (await serves('co-managed-seat', tenant)).served
      : false;
    const resolved = resolveDocumentCreationAudience({
      author: authorKind,
      explicit: explicitAudience,
      folderAudience,
      canHoldSharedIt,
    });
    // `=== false`, not `!resolved.ok`: ee/server type-checks this file with strict off, where truthiness does not narrow the union.
    if (resolved.ok === false) {
      return permissionError(`Permission denied: Cannot store this document's audience (${resolved.refusal})`);
    }
    const audience = resolved.audience;
    const document: IDocument = {
      document_id: uuidv4(),
      document_name: name,
      type_id: isShared ? null : typeId,
      shared_type_id: isShared ? typeId : undefined,
      user_id: authenticatedUserId,
      order_number: 0,
      created_by: authenticatedUserId,
      tenant,
      file_id: uploadResult.file_id,
      storage_path: uploadResult.storage_path,
      mime_type: mimeType,
      file_size: size,
      folder_path: resolvedFolderPath,
      audience,
      is_client_visible: audience === 'requester',
    };

    await tenantScopedTable(trx, 'documents', tenant).insert(document);
    if (descriptionSession) {
      await tenantDb(trx, tenant).table(DESCRIPTION_SESSIONS)
        .where({ session_id: descriptionSession.session_id })
        .update({ document_ids: JSON.stringify([...descriptionSession.document_ids, document.document_id]) });
    }
    if (options.commentAttachmentDraft) {
      const draftEntity = options.ticketId
        ? { entity_type: 'ticket', entity_id: options.ticketId }
        : options.projectTaskId
          ? { entity_type: 'project_task', entity_id: options.projectTaskId }
          : null;
      if (!draftEntity) throw new Error('Comment attachment drafts require a ticket or project task.');
      await tenantDb(trx, tenant).table('comment_attachment_drafts').insert({
        tenant, ...draftEntity, document_id: document.document_id, file_id: document.file_id,
        created_by: authenticatedUserId, state: 'draft',
        expires_at: new Date(Date.now() + 24 * 60 * 60 * 1000),
      });
      // Keep legacy ticket comment attachment consumers in sync while ticket callers migrate.
      if (options.ticketId) await tenantDb(trx, tenant).table('ticket_comment_attachments').insert({
        tenant, ticket_id: options.ticketId, document_id: document.document_id,
        created_by: authenticatedUserId, state: 'draft',
        expires_at: new Date(Date.now() + 24 * 60 * 60 * 1000),
      });
    }
    const documentWithId = document;

    // Create associations if any entity IDs are provided
    const associations: IDocumentAssociationInput[] = [];

    if (options.ticketId) {
      associations.push({
        document_id: documentWithId.document_id,
        entity_id: options.ticketId,
        entity_type: 'ticket',
        tenant
      });

    }

    const clientId = options.clientId ?? seatClientId;
    if (clientId) {
      associations.push({
        document_id: documentWithId.document_id,
        entity_id: clientId,
        entity_type: 'client',
        tenant
      });
    }

    if (options.contactNameId) {
      associations.push({
        document_id: documentWithId.document_id,
        entity_id: options.contactNameId,
        entity_type: 'contact',
        tenant
      });
    }

    if (options.assetId) {
      associations.push({
        document_id: documentWithId.document_id,
        entity_id: options.assetId,
        entity_type: 'asset',
        tenant
      });
    }

    if (options.projectTaskId) {
      associations.push({
        document_id: documentWithId.document_id,
        entity_id: options.projectTaskId,
        entity_type: 'project_task',
        tenant
      });
    }

    if (options.parentDocumentId) {
      associations.push({
        document_id: documentWithId.document_id,
        entity_id: options.parentDocumentId,
        entity_type: 'document',
        tenant
      });
    }

    if (options.contractId) {
      associations.push({
        document_id: documentWithId.document_id,
        entity_id: options.contractId,
        entity_type: 'contract',
        tenant
      });
    }

    if (options.opportunityId) {
      associations.push({
        document_id: documentWithId.document_id,
        entity_id: options.opportunityId,
        entity_type: 'opportunity',
        tenant
      });
    }

    if (options.productId) {
      associations.push({
        document_id: documentWithId.document_id,
        entity_id: options.productId,
        entity_type: 'product',
        tenant
      });
    }

    // Create all associations
    if (associations.length > 0) {
      const created = await Promise.all(
        associations.map((association): Promise<Pick<IDocumentAssociation, "association_id">> =>
          DocumentAssociation.create(trx, association)
        )
      );
      createdAssociations = created.map((row, index) => ({
        associationId: row.association_id,
        documentId: associations[index]!.document_id,
        entityId: associations[index]!.entity_id,
        entityType: associations[index]!.entity_type,
      }));
    }

    if (input.withinTransaction) {
      await input.withinTransaction(trx, documentWithId);
    }

    return {
      success: true as const,
      document: documentWithId
    };
  });

  if (isActionPermissionErrorResult(result)) return result;
  const { document } = result;

  if (createdAssociations.length > 0) {
    const occurredAt = new Date().toISOString();
    await Promise.all(
      createdAssociations.map(async (association) => {
        try {
          await publishWorkflowEvent({
            eventType: 'DOCUMENT_ASSOCIATED',
            payload: buildDocumentAssociatedPayload({
              documentId: association.documentId,
              entityType: association.entityType,
              entityId: association.entityId,
              associatedByUserId: user.user_id,
              associatedAt: occurredAt,
            }),
            ctx: {
              tenantId: tenant,
              occurredAt,
              actor: { actorType: 'USER', actorUserId: user.user_id },
            },
            idempotencyKey: `document_associated:${association.associationId}`,
          });
        } catch (eventError) {
          console.error(`[${source}] Failed to publish DOCUMENT_ASSOCIATED workflow event:`, eventError);
        }
      })
    );
  }

  try {
    await publishDocumentUpdatedSearchEvent(
      tenant,
      document.document_id,
      user.user_id,
      ['document_name', 'file_id', 'storage_path'],
      source,
    );
  } catch (error) {
    console.error(`[${source}] Failed to publish search update:`, error);
  }

  // Previews are generated in the background from storage; the upload returns now and the UI
  // picks up thumbnail_file_id on its next refresh.
  await scheduleDocumentPreviews(tenant, document.document_id, user.user_id);

  return result;
}
