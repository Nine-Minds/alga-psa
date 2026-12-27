import { createTenantKnex, tenantDb, withTransaction } from '@alga-psa/db';
import { getImageUrlInternal } from './imageUrl';
import type { Knex } from 'knex';

/**
 * Entity types that can have associated images
 */
export type EntityType = 'user' | 'contact' | 'client' | 'tenant' | 'team';

/**
 * Logo variant. 'default' is the light-surface logo every existing row carries;
 * 'dark' is the optional logo used on dark surfaces. 'wide'/'wide-dark' are the
 * optional landscape wordmarks (Enterprise white-labeling) and 'favicon' is the
 * browser tab icon. The column is plain text, so no migration is involved.
 */
export type EntityLogoVariant = 'default' | 'dark' | 'wide' | 'wide-dark' | 'favicon';

/**
 * Retrieves the image URL for an entity (user avatar, contact avatar, client logo).
 *
 * @param entityType The type of entity ('user', 'contact', or 'client')
 * @param entityId The ID of the entity
 * @param tenant The tenant context
 * @param logoVariant Which logo variant to read (defaults to the light logo)
 * @returns A promise resolving to the image URL string, or null if no image is found
 */
export async function getEntityImageUrl(
  entityType: EntityType,
  entityId: string,
  tenant: string,
  logoVariant: EntityLogoVariant = 'default',
  transaction?: Knex.Transaction,
): Promise<string | null> {
  try {
    const knex = transaction ?? (await createTenantKnex(tenant)).knex;

    // Wrap database queries in a transaction for consistency
    const result = await withTransaction(knex, async (trx: Knex.Transaction) => {
      const tenantScopedTable = (table: string) => tenantDb(trx, tenant).table(table);

      // Query for document association
      let query = tenantScopedTable('document_associations')
        .where({
          entity_id: entityId,
          entity_type: entityType
        });

      query = query
        .andWhere('is_entity_logo', true)
        .andWhere('entity_logo_variant', logoVariant);

      const association = await query.first();

      // If no association found, return null (this is expected - many entities don't have logos)
      if (!association?.document_id) {
        return null;
      }

      // Get the file_id and updated_at from the documents table within the same transaction
      const documentRecord = await tenantScopedTable('documents')
        .select('file_id', 'updated_at')
        .where({
          document_id: association.document_id
        })
        .first();

      // If no document record or no file_id, return null (document may have been deleted)
      if (!documentRecord?.file_id) {
        return null;
      }

      return { file_id: documentRecord.file_id, updated_at: documentRecord.updated_at };
    });

    // If no result was found, return null
    if (!result || !result.file_id) {
      return null;
    }

    // Use the existing getImageUrl function to get the URL
    // Pass tenant to avoid circular dependency (getImageUrlInternal -> getCurrentUser -> getUserWithRoles -> getUserAvatarUrl)
    const imageUrl = await getImageUrlInternal(result.file_id, tenant);

    if (imageUrl) {
      // Add the document's updated_at timestamp for cache busting
      // This ensures the URL changes only when the document is actually updated
      const timestamp = result.updated_at ? new Date(result.updated_at).getTime() : 0;
      return `${imageUrl}${imageUrl.includes('?') ? '&' : '?'}t=${timestamp}`;
    }

    return null;
  } catch (error) {
    console.error(`[AvatarUtils] Failed to retrieve image URL for ${entityType} (ID: ${entityId}):`, {
      operation: 'getEntityImageUrl',
      entityType,
      entityId,
      tenant,
      errorMessage: error instanceof Error ? error.message : 'Unknown error',
      errorStack: error instanceof Error ? error.stack : undefined,
      errorName: error instanceof Error ? error.name : undefined
    });
    return null;
  }
}

/**
 * Convenience function to get a user's avatar URL
 */
export async function getUserAvatarUrl(
  userId: string,
  tenant: string
): Promise<string | null> {
  return getEntityImageUrl('user', userId, tenant);
}

/**
 * Convenience function to get a contact's avatar URL
 */
export async function getContactAvatarUrl(
  contactId: string,
  tenant: string
): Promise<string | null> {
  return getEntityImageUrl('contact', contactId, tenant);
}

/**
 * Convenience function to get a client's logo URL
 */
export async function getClientLogoUrl(
  clientId: string,
  tenant: string
): Promise<string | null> {
  return getEntityImageUrl('client', clientId, tenant);
}

/**
 * Logo for a client on a generated document (invoice, quote, sales order),
 * where there is room for the full wordmark: the 'wide' variant when the
 * square mark was cut from one, otherwise the square mark itself.
 */
export async function getClientDocumentLogoUrl(
  clientId: string,
  tenant: string
): Promise<string | null> {
  return (await getEntityImageUrl('client', clientId, tenant, 'wide'))
    ?? getEntityImageUrl('client', clientId, tenant);
}

/**
 * Convenience function to get a team's avatar URL
 */
export async function getTeamAvatarUrl(
  teamId: string,
  tenant: string
): Promise<string | null> {
  return getEntityImageUrl('team', teamId, tenant);
}

/**
 * Batch function to get image URLs for multiple entities at once.
 * This is more efficient than calling getEntityImageUrl multiple times in a loop.
 *
 * @param entityType The type of entity ('user', 'contact', or 'client')
 * @param entityIds Array of entity IDs
 * @param tenant The tenant context
 * @returns A promise resolving to a Map of entityId -> imageUrl (or null)
 */
export async function getEntityImageUrlsBatch(
  entityType: EntityType,
  entityIds: string[],
  tenant: string,
  logoVariant: EntityLogoVariant = 'default'
): Promise<Map<string, string | null>> {
  const result = new Map<string, string | null>();

  // Initialize all IDs with null
  entityIds.forEach(id => result.set(id, null));

  if (entityIds.length === 0) {
    return result;
  }

  try {
    const { knex } = await createTenantKnex(tenant);
    const tenantScopedTable = (table: string) => tenantDb(knex, tenant).table(table);

    // Get all associations in one query
    const associations = await tenantScopedTable('document_associations')
      .select('entity_id', 'document_id')
      .whereIn('entity_id', entityIds)
      .andWhere({
        entity_type: entityType,
        is_entity_logo: true,
        entity_logo_variant: logoVariant
      }) as Array<{ entity_id: string; document_id: string }>;

    if (associations.length === 0) {
      return result;
    }

    // Get all documents in one query, including updated_at for cache busting
    const documentIds = associations.map(a => a.document_id);
    const documents = await tenantScopedTable('documents')
      .select('document_id', 'file_id', 'updated_at')
      .whereIn('document_id', documentIds) as Array<{
        document_id: string;
        file_id: string | null;
        updated_at: Date | string | null;
      }>;

    // LEVERAGE: pattern entity-image-url-batch — same assoc -> documents -> external_files batch lives in packages/user-composition/src/lib/avatarUtils.ts
    // Create maps for quick lookup
    const docToFileMap = new Map(documents.map(d => [d.document_id, { file_id: d.file_id, updated_at: d.updated_at }]));
    const entityToDocMap = new Map(associations.map(a => [a.entity_id, a.document_id]));

    // Resolve every referenced file in ONE query (constant query count regardless
    // of how many entities were passed), instead of one external_files lookup each.
    const fileIds = Array.from(
      new Set(documents.map(d => d.file_id).filter((id): id is string => Boolean(id)))
    );
    const imageFileIds = new Set<string>();
    if (fileIds.length > 0) {
      const files = await tenantScopedTable('external_files')
        .select('file_id', 'mime_type')
        .whereIn('file_id', fileIds) as Array<{ file_id: string; mime_type: string | null }>;
      for (const file of files) {
        if (file.mime_type?.startsWith('image/')) {
          imageFileIds.add(file.file_id);
        }
      }
    }

    // Build URLs in memory; only existing image files get one (same as getImageUrlCore).
    for (const [entityId, documentId] of entityToDocMap) {
      const docInfo = docToFileMap.get(documentId);
      if (docInfo?.file_id && imageFileIds.has(docInfo.file_id)) {
        // Add the document's updated_at timestamp for cache busting
        const timestamp = docInfo.updated_at ? new Date(docInfo.updated_at).getTime() : 0;
        result.set(entityId, `/api/documents/view/${docInfo.file_id}?t=${timestamp}`);
      }
    }

    return result;
  } catch (error) {
    console.error(`[getEntityImageUrlsBatch] Failed to retrieve image URLs for ${entityType}:`, {
      operation: 'getEntityImageUrlsBatch',
      entityType,
      entityCount: entityIds.length,
      tenant,
      errorMessage: error instanceof Error ? error.message : 'Unknown error'
    });
    return result;
  }
}

/**
 * Convenience function to get multiple client logo URLs at once
 */
export async function getClientLogoUrlsBatch(
  clientIds: string[],
  tenant: string
): Promise<Map<string, string | null>> {
  return getEntityImageUrlsBatch('client', clientIds, tenant);
}

/**
 * Convenience function to get multiple contact avatar URLs at once
 */
export async function getContactAvatarUrlsBatch(
  contactIds: string[],
  tenant: string
): Promise<Map<string, string | null>> {
  return getEntityImageUrlsBatch('contact', contactIds, tenant);
}
