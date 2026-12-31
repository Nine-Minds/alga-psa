/**
 * Per-entity behaviour for attaching a document through the shared upload core.
 *
 * Adding an attachable entity (contract, opportunity, ...) is one entry in
 * ENTITY_ADAPTERS; neither the endpoint, the core nor the MCP tool changes.
 */
import type { Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';
import {
  TICKET_ACTIVITY_ACTOR,
  TICKET_ACTIVITY_ENTITY,
  TICKET_ACTIVITY_EVENT,
  TICKET_ACTIVITY_SOURCE,
  writeTicketActivity,
} from '@alga-psa/shared/lib/ticketActivity';
import { lockProductForDocuments } from '@alga-psa/shared/lib/productDocuments';
import type { IDocument } from 'server/src/interfaces/document.interface';
import { ATTACHABLE_ENTITY_TYPES } from '../../schemas/documentAttach';
import { hasPermission } from '../../../auth/rbac';
import { hasApiContextPermission } from '../../middleware/apiContextPermission';
import { projectApiResourceRead, type AuthorizedProjection } from '../../controllers/authorizationKernel';
import { assertAssetRecordAccess } from '../../controllers/assetReadGuard';
import { AssetService } from '../AssetService';
import type { TicketService } from '../TicketService';
import { assertTicketReadRbac, authorizeTicketDocuments, ticketNotFoundError } from '../../controllers/ticketDocumentAuthorization';
import { reprojectUnderDecision } from '../../controllers/authorizationKernel';
import { TICKET_DOCUMENT_DOWNLOAD_SOURCE } from '@alga-psa/authorization/recordProjectionDescriptors';
import { createClientScopeContext } from '@alga-psa/authorization/clientScopeAuthorization';
import { subjectFromServiceContext } from '../serviceContextSubject';
import { ProductAccessError, getTenantProduct } from '@/lib/productAccess';
import { resolveProductApiBehavior } from '@/lib/productSurfaceRegistry';
import {
  ForbiddenError,
  NotFoundError,
  type AuthenticatedApiRequest,
} from '../../middleware/apiMiddleware';

export { ATTACHABLE_ENTITY_TYPES };
export type AttachableEntityType = (typeof ATTACHABLE_ENTITY_TYPES)[number];

export function isAttachableEntityType(value: unknown): value is AttachableEntityType {
  return typeof value === 'string' && (ATTACHABLE_ENTITY_TYPES as readonly string[]).includes(value);
}

/** Options only the ticket multipart route can set; the JSON endpoint never passes them. */
export interface AttachHookOptions {
  commentAttachmentDraft?: boolean;
  /**
   * The caller asked for the document to be client-visible. Honoured only by adapters with
   * `portalVisible`; the core refuses it for the others. Never lowers a comment-attachment draft,
   * which is always visible.
   */
  isClientVisible?: boolean;
}

export interface InTransactionArgs {
  trx: Knex.Transaction;
  tenant: string;
  actorUserId: string;
  viaPrincipalUserId?: string | null;
  entityId: string;
  document: IDocument;
  options: AttachHookOptions;
}

/** A document the entity's own read gate admits, in the stable order `read_attachment` paginates. */
export interface ReadableDocument {
  document_id: string;
  association_created_at: string | null;
}

export interface ReadableDocumentList {
  /** Human label of the entity (e.g. the ticket number), or null when the gate redacted it. */
  entityLabel: string | null;
  documents: ReadableDocument[];
}

export interface EntityAdapter {
  entityType: AttachableEntityType;
  /** RBAC resource whose `update` permission is required to attach to this entity. */
  rbacResource: string;
  /**
   * API surface that represents this entity in the product-surface registry. The entity is
   * attachable for a tenant's product iff the registry allows this path for that product, so
   * availability follows the registry (algadesk: tickets/clients/contacts; PSA-only: the rest).
   */
  productApiPath: string;
  /**
   * True when a client-portal surface reads this entity's documents, so `is_client_visible`
   * means something. Requesting visibility on any other entity is refused (400).
   */
  portalVisible?: boolean;
  /** Throws NotFoundError / ForbiddenError. */
  assertCanAttach(apiRequest: AuthenticatedApiRequest, entityId: string, knex: Knex): Promise<void>;
  /** Folder the document is filed in, or undefined for none. */
  resolveFolder(knex: Knex, tenant: string, entityId: string): Promise<string | undefined>;
  /** Extra columns for the `documents` row (e.g. client visibility for comment-attachment drafts). */
  documentOverrides?(options: AttachHookOptions): Partial<IDocument> & { is_client_visible?: boolean };
  /** Runs inside the document transaction, after the document and association rows are inserted. */
  inTransaction?(args: InTransactionArgs): Promise<void>;
  /**
   * Reading (optional): only entities that implement all three members can be read through `read_attachment`.
   * `assertCanRead` is the row-independent read RBAC (ForbiddenError). The caller MUST run it before
   * `resolveEntityId`: resolving a human number is a lookup, and a lookup that answers before RBAC confirms
   * whether the number exists.
   * `resolveEntityId` maps what the caller typed (a UUID, or a human number) to the entity id; an unknown
   * value is a NotFoundError, indistinguishable from an entity the caller may not read.
   */
  assertCanRead?(apiRequest: AuthenticatedApiRequest, knex: Knex): Promise<void>;
  resolveEntityId?(apiRequest: AuthenticatedApiRequest, idOrNumber: string, knex: Knex): Promise<string>;
  /**
   * The entity's read gate, ending in the documents it admits. Throws ForbiddenError (RBAC) / NotFoundError
   * (missing or denied entity). Document-level gates (document:read, the document kernel) are applied by the caller.
   */
  listReadableDocuments?(apiRequest: AuthenticatedApiRequest, entityId: string, knex: Knex): Promise<ReadableDocumentList>;
}

/** Adapters that can be read through `read_attachment`. */
export function readableEntityTypes(): AttachableEntityType[] {
  return (Object.values(ENTITY_ADAPTERS) as EntityAdapter[])
    .filter((a) => typeof a.listReadableDocuments === 'function' && typeof a.assertCanRead === 'function')
    .map((a) => a.entityType);
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// TicketService imports attachDocument, which imports this module: construct it lazily to avoid the cycle.
let ticketServiceInstance: TicketService | undefined;
async function getTicketService(): Promise<TicketService> {
  if (!ticketServiceInstance) {
    const { TicketService: Service } = await import('../TicketService');
    ticketServiceInstance = new Service();
  }
  return ticketServiceInstance;
}

/**
 * Rejects an entity that the tenant's product does not expose, with the same error the
 * product gate raises elsewhere (403 PRODUCT_ACCESS_DENIED).
 */
export async function assertEntityAvailableForProduct(
  adapter: EntityAdapter,
  tenant: string,
): Promise<void> {
  const productCode = await getTenantProduct(tenant);
  if (resolveProductApiBehavior(productCode, adapter.productApiPath) === 'denied') {
    throw new ProductAccessError(`api_route:${adapter.productApiPath}`, productCode);
  }
}

async function assertRbacUpdate(
  apiRequest: AuthenticatedApiRequest,
  resource: string,
  knex: Knex,
): Promise<void> {
  const allowed = await hasApiContextPermission(apiRequest.context, resource, 'update', knex);
  if (!allowed) {
    throw new ForbiddenError(`Permission denied: Cannot update ${resource}`);
  }
}

async function assertRowExists(
  knex: Knex,
  tenant: string,
  table: string,
  idColumn: string,
  id: string,
  label: string,
): Promise<void> {
  const row = await tenantDb(knex, tenant).table(table).where({ [idColumn]: id }).select(idColumn).first();
  if (!row) {
    throw new NotFoundError(`${label} not found`);
  }
}

async function firstEntityFolder(
  knex: Knex,
  tenant: string,
  entityType: string,
  entityId: string,
): Promise<string | undefined> {
  const folder = await tenantDb(knex, tenant)
    .table('document_folders')
    .where({ entity_id: entityId, entity_type: entityType })
    .orderBy('folder_path', 'asc')
    .select('folder_path')
    .first();
  return folder?.folder_path ?? undefined;
}

/** `is_client_visible` for adapters that support it: a draft always wins, an explicit false never undoes it. */
function visibilityOverrides(options: AttachHookOptions): { is_client_visible?: boolean } {
  return options.commentAttachmentDraft || options.isClientVisible ? { is_client_visible: true } : {};
}

/** Simple entities: RBAC update + existence, filed under their first entity folder. */
function simpleAdapter(
  entityType: AttachableEntityType,
  rbacResource: string,
  productApiPath: string,
  table: string,
  idColumn: string,
  label: string,
  /** Client-owned entities: the caller's client scope also decides whether the target exists for them. */
  scopeResource?: 'client' | 'contact',
  portalVisible = false,
): EntityAdapter {
  return {
    entityType,
    rbacResource,
    productApiPath,
    portalVisible,
    ...(portalVisible ? { documentOverrides: visibilityOverrides } : {}),
    async assertCanAttach(apiRequest, entityId, knex) {
      await assertRbacUpdate(apiRequest, rbacResource, knex);
      await assertRowExists(knex, apiRequest.context.tenant, table, idColumn, entityId, label);
      if (scopeResource) {
        // Same predicate as ClientService/ContactService; an out-of-scope target is indistinguishable from a missing one.
        const scope = await createClientScopeContext(knex, apiRequest.context.tenant, subjectFromServiceContext(apiRequest.context as any));
        if (!(await scope.permits(scopeResource, entityId))) {
          throw new NotFoundError(`${label} not found`);
        }
      }
    },
    resolveFolder: (knex, tenant, entityId) => firstEntityFolder(knex, tenant, entityType, entityId),
  };
}

const ticketAdapter: EntityAdapter = {
  entityType: 'ticket',
  rbacResource: 'ticket',
  productApiPath: '/api/v1/tickets',
  portalVisible: true,
  async assertCanAttach(apiRequest, ticketId, knex) {
    await assertRbacUpdate(apiRequest, 'ticket', knex);
    const ticket = await tenantDb(knex, apiRequest.context.tenant)
      .table('tickets')
      .where({ ticket_id: ticketId })
      .first();
    if (!ticket) {
      throw ticketNotFoundError();
    }
    // Gate only (nothing from the ticket is serialized). Denied or suppressed => 404, not 403, so the id is not confirmed.
    const projection = await projectApiResourceRead({
      knex,
      tenant: apiRequest.context.tenant,
      user: apiRequest.context.user,
      apiKeyId: apiRequest.context.apiKeyId,
      kind: 'ticket',
      record: ticket as Record<string, any>,
    });
    if (projection === null) {
      throw ticketNotFoundError();
    }
  },
  async resolveFolder(knex, tenant, ticketId) {
    const folder = await tenantDb(knex, tenant)
      .table('document_folders')
      .where({ entity_id: ticketId, entity_type: 'ticket', folder_path: '/Tickets/Attachments' })
      .select('folder_path')
      .first();
    return folder?.folder_path ?? undefined;
  },
  assertCanRead: (apiRequest, knex) => assertTicketReadRbac(apiRequest, knex),
  async resolveEntityId(apiRequest, idOrNumber, knex) {
    const value = idOrNumber.trim();
    if (UUID_PATTERN.test(value)) return value.toLowerCase();
    // A ticket number such as SR000674. Tenant-scoped lookup only; every gate runs afterwards on the id.
    const row = await tenantDb(knex, apiRequest.context.tenant)
      .table('tickets')
      .whereRaw('upper(ticket_number) = ?', [value.toUpperCase()])
      .select('ticket_id')
      .first<{ ticket_id: string }>();
    if (!row) throw ticketNotFoundError();
    return row.ticket_id;
  },
  async listReadableDocuments(apiRequest, ticketId, knex) {
    const { ticketGate, documents } = await authorizeTicketDocuments(await getTicketService(), apiRequest, ticketId, knex);
    const admitted: ReadableDocument[] = [];
    for (const document of documents as Array<Record<string, any>>) {
      // The same two-step projection the REST download uses: the document, then its file metadata.
      const documentGate = reprojectUnderDecision(ticketGate, document, TICKET_DOCUMENT_DOWNLOAD_SOURCE);
      if (!documentGate) continue;
      const file = reprojectUnderDecision(
        documentGate,
        { fileName: document.document_name, mimeType: document.mime_type, disposition: 'attachment' as const },
        TICKET_DOCUMENT_DOWNLOAD_SOURCE,
      );
      if (!file) continue;
      const created = document.association_created_at;
      admitted.push({
        document_id: document.document_id,
        association_created_at: created ? new Date(created).toISOString() : null,
      });
    }
    // Stable key: getTicketDocuments orders by updated_at desc, which can reorder between calls.
    admitted.sort((a, b) => {
      const byTime = (a.association_created_at ?? '').localeCompare(b.association_created_at ?? '');
      return byTime !== 0 ? byTime : a.document_id.localeCompare(b.document_id);
    });
    const label = (ticketGate as Record<string, any>).ticket_number;
    return { entityLabel: typeof label === 'string' ? label : null, documents: admitted };
  },
  documentOverrides: visibilityOverrides,
  async inTransaction({ trx, tenant, actorUserId, viaPrincipalUserId, entityId, document, options }) {
    if (options.commentAttachmentDraft) {
      await tenantDb(trx, tenant).table('ticket_comment_attachments').insert({
        tenant,
        ticket_id: entityId,
        document_id: document.document_id,
        created_by: actorUserId,
        state: 'draft',
        expires_at: new Date(Date.now() + 86400000),
      });
    }
    // Activity-timeline entry. Written in the same transaction so the timeline row
    // never appears unless the document and its association were also persisted.
    await writeTicketActivity(trx, {
      tenant,
      ticketId: entityId,
      eventType: TICKET_ACTIVITY_EVENT.DOCUMENT_ATTACHED,
      entityType: TICKET_ACTIVITY_ENTITY.DOCUMENT,
      entityId: document.document_id,
      actor: { actorType: TICKET_ACTIVITY_ACTOR.USER, userId: actorUserId, viaPrincipalUserId },
      source: TICKET_ACTIVITY_SOURCE.API,
      details: {
        document_name: document.document_name,
        mime_type: document.mime_type,
        file_size: document.file_size,
      },
    });
  },
};

/**
 * The task is readable iff its parent project is (same rule as the project controller).
 * Denied or suppressed => 404 for the task. Returns the project decision so the task's documents
 * can be projected under it.
 */
export async function authorizeProjectTaskRead(
  apiRequest: AuthenticatedApiRequest,
  taskId: string,
  knex: Knex,
): Promise<AuthorizedProjection<Record<string, any>>> {
  const db = tenantDb(knex, apiRequest.context.tenant);
  const taskQuery = db.table('project_tasks as pt').where({ 'pt.task_id': taskId });
  db.tenantJoin(taskQuery, 'project_phases as pp', 'pt.phase_id', 'pp.phase_id');
  db.tenantJoin(taskQuery, 'projects as p', 'pp.project_id', 'p.project_id');
  const row = await taskQuery.first<Record<string, any>>('p.*');
  const projection = row
    ? await projectApiResourceRead({
        knex,
        tenant: apiRequest.context.tenant,
        user: apiRequest.context.user,
        apiKeyId: apiRequest.context.apiKeyId,
        kind: 'project',
        record: row,
      })
    : null;
  if (!projection) {
    throw new NotFoundError('Task not found');
  }
  return projection;
}

const projectTaskAdapter: EntityAdapter = {
  entityType: 'project_task',
  rbacResource: 'project',
  productApiPath: '/api/v1/projects',
  portalVisible: true,
  documentOverrides: visibilityOverrides,
  async assertCanAttach(apiRequest, taskId, knex) {
    await assertRbacUpdate(apiRequest, 'project', knex);
    await authorizeProjectTaskRead(apiRequest, taskId, knex);
  },
  resolveFolder: (knex, tenant, taskId) => firstEntityFolder(knex, tenant, 'project_task', taskId),
};

const assetAdapter: EntityAdapter = {
  entityType: 'asset',
  rbacResource: 'asset',
  productApiPath: '/api/v1/assets',
  async assertCanAttach(apiRequest, assetId, knex) {
    // Coarse write gate first (403 before any load), then the same record-level
    // read authorization the asset routes use. A missing and a denied asset both
    // answer 404 "Asset not found". TODO: move to isAssetActionAllowed once it lands.
    await assertRbacUpdate(apiRequest, 'asset', knex);
    await assertAssetRecordAccess(apiRequest.context, assetId, new AssetService());
  },
  resolveFolder: (knex, tenant, assetId) => firstEntityFolder(knex, tenant, 'asset', assetId),
};

/** Products are `service_catalog` rows under the `service` permission. No portal page shows their documents. */
const productAdapter: EntityAdapter = {
  entityType: 'product',
  rbacResource: 'service',
  productApiPath: '/api/v1/products',
  async assertCanAttach(apiRequest, productId, knex) {
    await assertRbacUpdate(apiRequest, 'service', knex);
    const product = await tenantDb(knex, apiRequest.context.tenant).table('service_catalog')
      .where({ service_id: productId, item_kind: 'product' })
      .first('service_id');
    if (!product) throw new NotFoundError('Product not found');
  },
  resolveFolder: (knex, tenant, productId) => firstEntityFolder(knex, tenant, 'product', productId),
  async inTransaction({ trx, tenant, entityId }) {
    // The association has no foreign key: refuse it if the product was deleted during the upload.
    if (!await lockProductForDocuments(trx, tenant, entityId)) throw new NotFoundError('Product not found');
  },
};

export const ENTITY_ADAPTERS: Record<AttachableEntityType, EntityAdapter> = {
  ticket: ticketAdapter,
  project_task: projectTaskAdapter,
  client: simpleAdapter('client', 'client', '/api/v1/clients', 'clients', 'client_id', 'Client', 'client', true),
  contact: simpleAdapter('contact', 'contact', '/api/v1/contacts', 'contacts', 'contact_name_id', 'Contact', 'contact'),
  asset: assetAdapter,
  product: productAdapter,
};

