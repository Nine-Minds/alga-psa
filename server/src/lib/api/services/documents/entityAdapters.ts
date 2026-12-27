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
import { hasApiContextPermission } from '../../middleware/apiContextPermission';
import { projectApiResourceRead, type AuthorizedProjection } from '../../controllers/authorizationKernel';
import { createProjectActionDecider } from '@alga-psa/authorization/projectRecordAuthorization';
import { createAssetReadContext, isAssetMutationAllowed } from '@alga-psa/authorization/assetReadAuthorization';
import { authorizeTicketRecordMutation, TicketRecordReadDeniedError } from '@alga-psa/authorization/ticketRecordAuthorization';
import { AssetService } from '../AssetService';
import { createClientScopeContext } from '@alga-psa/authorization/clientScopeAuthorization';
import { subjectFromServiceContext } from '../serviceContextSubject';
import { ProductAccessError, getTenantProduct } from '@/lib/productAccess';
import { resolveProductApiBehavior } from '@/lib/productSurfaceRegistry';
import {
  ForbiddenError,
  NotFoundError,
  type ApiContext,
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
  assertCanAttach(context: ApiContext, entityId: string, knex: Knex): Promise<void>;
  /** Folder the document is filed in, or undefined for none. */
  resolveFolder(knex: Knex, tenant: string, entityId: string): Promise<string | undefined>;
  /** Extra columns for the `documents` row (e.g. client visibility for comment-attachment drafts). */
  documentOverrides?(options: AttachHookOptions): Partial<IDocument> & { is_client_visible?: boolean };
  /** Runs inside the document transaction, after the document and association rows are inserted. */
  inTransaction?(args: InTransactionArgs): Promise<void>;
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
  context: ApiContext,
  resource: string,
  knex: Knex,
): Promise<void> {
  const allowed = await hasApiContextPermission(context, resource, 'update', knex);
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
    async assertCanAttach(context, entityId, knex) {
      await assertRbacUpdate(context, rbacResource, knex);
      await assertRowExists(knex, context.tenant, table, idColumn, entityId, label);
      if (scopeResource) {
        // Same predicate as ClientService/ContactService; an out-of-scope target is indistinguishable from a missing one.
        const scope = await createClientScopeContext(knex, context.tenant, subjectFromServiceContext(context as any));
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
  async assertCanAttach(context, ticketId, knex) {
    await assertRbacUpdate(context, 'ticket', knex);
    const authorize = async (trx: Knex.Transaction) => {
      try {
        await authorizeTicketRecordMutation({
          trx, tenant: context.tenant, ticketId, action: 'update',
          principal: { user: subjectFromServiceContext(context) },
          viaPrincipalUserId: context.viaPrincipalUserId,
          requireUpdatePermission: true,
        });
      } catch (error) {
        if (error instanceof TicketRecordReadDeniedError || (error instanceof Error && error.message === 'Ticket not found')) {
          throw new NotFoundError('Ticket not found');
        }
        if (error instanceof Error && error.message.startsWith('Permission denied')) {
          throw new ForbiddenError(error.message);
        }
        throw error;
      }
    };
    if (knex.isTransaction) await authorize(knex as Knex.Transaction);
    else await knex.transaction(authorize);
  },
  async resolveFolder(knex, tenant, ticketId) {
    const folder = await tenantDb(knex, tenant)
      .table('document_folders')
      .where({ entity_id: ticketId, entity_type: 'ticket', folder_path: '/Tickets/Attachments' })
      .select('folder_path')
      .first();
    return folder?.folder_path ?? undefined;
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
async function loadTaskProject(context: ApiContext, taskId: string, knex: Knex) {
  const db = tenantDb(knex, context.tenant);
  const query = db.table('project_tasks as pt').where({ 'pt.task_id': taskId });
  db.tenantJoin(query, 'project_phases as pp', 'pt.phase_id', 'pp.phase_id');
  db.tenantJoin(query, 'projects as p', 'pp.project_id', 'p.project_id');
  if (knex.isTransaction) query.forShare();
  const project = await query.first<Record<string, any>>('p.*');
  if (!project) throw new NotFoundError('Task not found');
  return project;
}

async function projectTaskReadDecision(context: ApiContext, knex: Knex, project: Record<string, any>) {
  const projection = await projectApiResourceRead({
    knex, tenant: context.tenant, user: context.user, apiKeyId: context.apiKeyId,
    kind: 'project', record: project,
  });
  if (!projection) throw new NotFoundError('Task not found');
  return projection;
}

export async function authorizeProjectTaskRead(
  { context }: AuthenticatedApiRequest,
  taskId: string,
  knex: Knex,
): Promise<AuthorizedProjection<Record<string, any>>> {
  return projectTaskReadDecision(context, knex, await loadTaskProject(context, taskId, knex));
}

export async function authorizeProjectTaskMutation(context: ApiContext, taskId: string, knex: Knex) {
  const project = await loadTaskProject(context, taskId, knex);
  const read = await projectTaskReadDecision(context, knex, project);
  const decide = await createProjectActionDecider(knex, context.tenant, subjectFromServiceContext(context), 'update');
  if (!(await decide(project)).allowed) throw new ForbiddenError('Permission denied: Cannot update project');
  return read;
}

const projectTaskAdapter: EntityAdapter = {
  entityType: 'project_task',
  rbacResource: 'project',
  productApiPath: '/api/v1/projects',
  portalVisible: true,
  documentOverrides: visibilityOverrides,
  async assertCanAttach(context, taskId, knex) {
    await assertRbacUpdate(context, 'project', knex);
    await authorizeProjectTaskMutation(context, taskId, knex);
  },
  resolveFolder: (knex, tenant, taskId) => firstEntityFolder(knex, tenant, 'project_task', taskId),
};

const assetAdapter: EntityAdapter = {
  entityType: 'asset',
  rbacResource: 'asset',
  productApiPath: '/api/v1/assets',
  async assertCanAttach(context, assetId, knex) {
    await assertRbacUpdate(context, 'asset', knex);
    if (!await hasApiContextPermission(context, 'asset', 'read', knex)) {
      throw new ForbiddenError('Permission denied: Cannot read asset');
    }
    if (knex.isTransaction) {
      await tenantDb(knex, context.tenant).table('assets').where({ asset_id: assetId }).forShare().first('asset_id');
    }
    const record = await new AssetService().getAuthorizationRecord(assetId, { ...context, db: knex });
    const projection = record && await projectApiResourceRead({
      knex, tenant: context.tenant, user: context.user, apiKeyId: context.apiKeyId,
      kind: 'asset', record, recordContext: record,
    });
    if (!projection || !record) throw new NotFoundError('Asset not found');
    const subject = await createAssetReadContext(knex, context.tenant, subjectFromServiceContext(context));
    if (!await isAssetMutationAllowed(knex, context.tenant, subject, {
      asset_id: assetId, client_id: record.clientId,
    }, 'update')) throw new ForbiddenError('Permission denied: Cannot update asset');
  },
  resolveFolder: (knex, tenant, assetId) => firstEntityFolder(knex, tenant, 'asset', assetId),
};

/** Products are `service_catalog` rows under the `service` permission. No portal page shows their documents. */
const productAdapter: EntityAdapter = {
  entityType: 'product',
  rbacResource: 'service',
  productApiPath: '/api/v1/products',
  async assertCanAttach(context, productId, knex) {
    await assertRbacUpdate(context, 'service', knex);
    const product = await tenantDb(knex, context.tenant).table('service_catalog')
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

