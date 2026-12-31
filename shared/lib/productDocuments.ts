/**
 * Documents attached to catalog products (`document_associations.entity_type = 'product'`).
 *
 * The picture of a product is the attached image marked with `is_entity_logo`, or the oldest attached
 * image when none is marked. The column name is historical: its unique index already allows one marked
 * row per entity, and every reader of it filters by `entity_type`, so logo and avatar lookups never
 * see a product row.
 */
import type { Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';

export const PRODUCT_DOCUMENT_ENTITY_TYPE = 'product';

/** HEIC/HEIF files can be attached, but the preview job cannot decode them, so they are never the picture. */
const UNREADABLE_IMAGE_MIME_TYPES = ['image/heic', 'image/heif', 'image/heic-sequence', 'image/heif-sequence'];

export function isProductImageMimeType(mimeType: string | null | undefined): boolean {
  const mime = mimeType?.toLowerCase() ?? '';
  return mime.startsWith('image/') && !UNREADABLE_IMAGE_MIME_TYPES.includes(mime);
}

export interface ProductImage {
  document_id: string;
  /** True when a user chose this image; false when it is only the oldest one. */
  is_marked: boolean;
}

/** Lock the product so it cannot be deleted before the caller commits. False when it does not exist. */
export async function lockProductForDocuments(
  trx: Knex.Transaction,
  tenant: string,
  productId: string,
): Promise<boolean> {
  const row = await tenantDb(trx, tenant).table('service_catalog')
    .where({ service_id: productId, item_kind: 'product' })
    .forShare()
    .first('service_id');
  return Boolean(row);
}

/**
 * The picture of each product, in one query. Only images with a generated thumbnail count.
 * `applyReadScope` narrows the `documents` rows to those the viewer may read.
 */
export async function findProductImages(
  conn: Knex | Knex.Transaction,
  tenant: string,
  productIds: readonly string[],
  applyReadScope?: (query: Knex.QueryBuilder) => void,
): Promise<Map<string, ProductImage>> {
  if (productIds.length === 0) return new Map();
  const db = tenantDb(conn, tenant);
  const query = db.table('document_associations as da');
  db.tenantJoin(query, 'documents', 'da.document_id', 'documents.document_id');
  query
    .where('da.entity_type', PRODUCT_DOCUMENT_ENTITY_TYPE)
    .whereIn('da.entity_id', [...productIds])
    .whereILike('documents.mime_type', 'image/%')
    .whereNotNull('documents.thumbnail_file_id');
  applyReadScope?.(query);
  const rows: Array<{ entity_id: string; document_id: string; is_marked: boolean }> = await query
    .distinctOn('da.entity_id')
    .select('da.entity_id', 'da.document_id', conn.raw('coalesce(da.is_entity_logo, false) as is_marked'))
    .orderByRaw('da.entity_id, coalesce(da.is_entity_logo, false) desc, da.created_at, documents.entered_at, da.association_id');
  return new Map(rows.map((row) => [row.entity_id, { document_id: row.document_id, is_marked: row.is_marked }]));
}

/**
 * The picture a new quote line takes from a product: the marked image, else the oldest. An image whose
 * preview is still being made counts only when it is marked or nothing else is ready. No viewer scope:
 * whoever builds the quote gets the product's picture, as they get its price.
 */
export async function findProductImageDocumentId(
  conn: Knex | Knex.Transaction,
  tenant: string,
  productId: string,
): Promise<string | null> {
  const db = tenantDb(conn, tenant);
  const query = db.table('document_associations as da');
  db.tenantJoin(query, 'documents', 'da.document_id', 'documents.document_id');
  const row = await query
    .where({ 'da.entity_type': PRODUCT_DOCUMENT_ENTITY_TYPE, 'da.entity_id': productId })
    .whereILike('documents.mime_type', 'image/%')
    .whereRaw('lower(documents.mime_type) <> all(?::text[])', [UNREADABLE_IMAGE_MIME_TYPES])
    .orderByRaw('coalesce(da.is_entity_logo, false) desc, (documents.preview_file_id is not null) desc, da.created_at, documents.entered_at, da.association_id')
    .first('da.document_id');
  return row?.document_id ?? null;
}

export type MarkProductImageResult = 'marked' | 'not_attached' | 'not_an_image';

/** Mark one attached image as the product picture. The caller authorizes and has locked the product. */
export async function markProductImage(
  trx: Knex.Transaction,
  tenant: string,
  productId: string,
  documentId: string,
): Promise<MarkProductImageResult> {
  const db = tenantDb(trx, tenant);
  const links = () => db.table('document_associations')
    .where({ entity_type: PRODUCT_DOCUMENT_ENTITY_TYPE, entity_id: productId });

  // Every link of the product is locked, so two users marking different images cannot both succeed.
  const rows: Array<{ association_id: string; document_id: string }> = await links()
    .orderBy('association_id')
    .forUpdate()
    .select('association_id', 'document_id');
  const link = rows.find((row) => row.document_id === documentId);
  if (!link) return 'not_attached';
  const document = await db.table('documents').where({ document_id: documentId }).first('mime_type');
  if (!isProductImageMimeType(document?.mime_type)) return 'not_an_image';

  await links().where({ is_entity_logo: true }).update({ is_entity_logo: false });
  await links().where({ association_id: link.association_id }).update({ is_entity_logo: true });
  return 'marked';
}

/**
 * Remove a deleted product's document links. The documents stay in the library. Associations have no
 * foreign key to products, so every product delete calls this, in the same transaction and after the
 * catalog row is deleted: that delete waits for a concurrent attach (see lockProductForDocuments), so
 * the attached link is already visible here.
 */
export async function detachProductDocuments(
  trx: Knex | Knex.Transaction,
  tenant: string,
  productId: string,
): Promise<void> {
  await tenantDb(trx, tenant).table('document_associations')
    .where({ entity_type: PRODUCT_DOCUMENT_ENTITY_TYPE, entity_id: productId })
    .delete();
}
