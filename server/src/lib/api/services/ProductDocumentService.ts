/**
 * Documents attached to catalog products, for API-key clients. The controller checks the coarse
 * permissions; this service checks the product and each document.
 */
import type { Knex } from 'knex';
import { tenantDb, withTransaction } from '@alga-psa/db';
import { publishWorkflowEvent } from '@alga-psa/event-bus/publishers';
import { buildDocumentDetachedPayload } from '@alga-psa/workflow-streams';
import {
  findProductImages,
  lockProductForDocuments,
  markProductImage,
  PRODUCT_DOCUMENT_ENTITY_TYPE,
} from '@alga-psa/shared/lib/productDocuments';
import type { IDocument } from 'server/src/interfaces/document.interface';
import { NotFoundError, ValidationError, type AuthenticatedApiRequest } from '../middleware/apiMiddleware';
import { listEntityDocuments } from './documents/listEntityDocuments';

type ApiContext = AuthenticatedApiRequest['context'];

const LISTED_FIELDS = [
  'document_id', 'document_name', 'mime_type', 'file_size', 'type_name', 'folder_path',
  'created_by', 'created_by_full_name', 'entered_at', 'updated_at',
] as const;

export type ProductDocument = Partial<Pick<IDocument, (typeof LISTED_FIELDS)[number]>> & {
  /** The image shown as the product picture: the chosen one, otherwise the oldest attached image. */
  is_product_image: boolean;
};

const productTarget = (productId: string, documentId?: string) =>
  ({ entityType: PRODUCT_DOCUMENT_ENTITY_TYPE, entityId: productId, documentId });

export class ProductDocumentService {
  async listDocuments(knex: Knex, productId: string, context: ApiContext): Promise<ProductDocument[]> {
    const product = await tenantDb(knex, context.tenant).table('service_catalog')
      .where({ service_id: productId, item_kind: 'product' }).first('service_id');
    if (!product) throw new NotFoundError('Product not found');
    const documents = await listEntityDocuments(knex, productTarget(productId), context);
    const image = (await findProductImages(knex, context.tenant, [productId])).get(productId);
    return documents.map((document) => ({
      // A redacted field is absent from the document and stays absent here.
      ...Object.fromEntries(LISTED_FIELDS.filter((field) => field in document).map((field) => [field, document[field]])),
      is_product_image: document.document_id === image?.document_id,
    }));
  }

  async setPrimaryImage(knex: Knex, productId: string, documentId: string, context: ApiContext): Promise<void> {
    await withTransaction(knex, async (trx) => {
      await this.assertUpdatable(trx, productId, documentId, context);
      const result = await markProductImage(trx, context.tenant, productId, documentId);
      if (result === 'not_attached') throw new NotFoundError('Document not found');
      if (result === 'not_an_image') {
        throw new ValidationError('Validation failed', [
          { path: ['document_id'], message: 'The document must be an image the server can read, such as JPEG or PNG (not HEIC)' },
        ]);
      }
    });
  }

  async removeDocument(knex: Knex, productId: string, documentId: string, context: ApiContext): Promise<void> {
    const associationId = await withTransaction(knex, async (trx) => {
      await this.assertUpdatable(trx, productId, documentId, context);
      const [row] = await tenantDb(trx, context.tenant).table('document_associations')
        .where({ entity_type: PRODUCT_DOCUMENT_ENTITY_TYPE, entity_id: productId, document_id: documentId })
        .delete()
        .returning('association_id');
      if (!row) throw new NotFoundError('Document not found');
      return row.association_id as string;
    });

    const occurredAt = new Date().toISOString();
    try {
      await publishWorkflowEvent({
        eventType: 'DOCUMENT_DETACHED',
        payload: buildDocumentDetachedPayload({
          documentId,
          entityType: PRODUCT_DOCUMENT_ENTITY_TYPE,
          entityId: productId,
          detachedByUserId: context.userId,
          detachedAt: occurredAt,
          reason: 'manual_remove',
        }),
        ctx: { tenantId: context.tenant, occurredAt, actor: { actorType: 'USER', actorUserId: context.userId } },
        idempotencyKey: `document_detached:${associationId}`,
      });
    } catch (eventError) {
      console.error('[products] Failed to publish DOCUMENT_DETACHED workflow event:', eventError);
    }
  }

  private async assertUpdatable(trx: Knex.Transaction, productId: string, documentId: string, context: ApiContext) {
    if (!await lockProductForDocuments(trx, context.tenant, productId)) throw new NotFoundError('Product not found');
    const [document] = await listEntityDocuments(trx, productTarget(productId, documentId), context, 'update');
    if (!document) throw new NotFoundError('Document not found');
  }
}
