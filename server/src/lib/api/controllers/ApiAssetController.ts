/**
 * Asset API Controller V2
 * Handles HTTP requests for asset-related operations
 */

import { loadAssetExportHolders, EMPTY_ASSET_EXPORT_HOLDER } from '../services/assetExportHolders';
import { hasApiContextPermission } from '../middleware/apiContextPermission';
import { NextRequest, NextResponse } from 'next/server';
import { AssetService } from '../services/AssetService';
import {
  createAssetWithExtensionSchema,
  updateAssetSchema,
  assetListQuerySchema,
  createAssetRelationshipSchema,
  createAssetDocumentSchema,
  createMaintenanceScheduleSchema,
  updateMaintenanceScheduleSchema,
  recordMaintenanceSchema,
  assetSearchSchema,
  bulkUpdateAssetSchema,
  bulkAssetStatusSchema,
  linkAssetTicketSchema
} from '../schemas/asset';
import { createApiResponse, createErrorResponse, createPaginatedResponse } from '../utils/response';
import { getHateoasLinks } from '../utils/hateoas';
import { requireRequestContext } from '../utils/requestContext';
import { ApiContext } from '../middleware/apiMiddleware';
import { ProductAccessError, getTenantProduct } from '@/lib/productAccess';
import { resolveProductApiBehavior } from '@/lib/productSurfaceRegistry';
import { getConnection } from '../../db/db';
import { tenantDb, withTransaction } from '@alga-psa/db';
import { authorizeAndRedactDocuments, isDocumentFieldRedacted } from '@shared/lib/documentAuthorization';
import { hasPermission } from '../../auth/rbac';
import { guardAssetRead, readAssetGateProjection, readAssetProjection } from './assetReadGuard';
import {
  authorizeApiResource,
  projectApiResourceRead,
  projectApiResourceReads,
  reprojectUnderDecision,
  reprojectUnderDecisions,
  type AuthorizedProjection,
} from './authorizationKernel';
import {
  ASSET_ASSIGNMENT_SOURCE,
  ASSET_MAINTENANCE_HISTORY_SOURCE,
  ASSET_MAINTENANCE_SCHEDULE_SOURCE,
  ASSET_RECORD_SOURCE,
  ASSET_DOCUMENTS_RESPONSE_SOURCE,
  ASSET_RELATIONSHIP_SOURCE,
  ASSET_TICKETS_RESPONSE_SOURCE,
} from '@alga-psa/authorization/recordProjectionDescriptors';
import { authorizeAssetCreate, authorizeAssetTransition, resolveAssetAuthorizationRecords, resolveAuthorizationSubjectForUser } from '@alga-psa/assets/lib/assetReadAuthorization';
import { buildProjectedPage } from '@alga-psa/authorization/pagination';
import { getAuthorizationKernel } from 'server/src/lib/authorization/kernel';
import { RequestLocalAuthorizationCache } from '@alga-psa/authorization/kernel';
import { NotFoundError } from '../middleware/apiErrors';
import type { Knex } from 'knex';
import type { AuthorizationRecord } from '@alga-psa/authorization/kernel/contracts';

type AssetAction = { resource: 'asset' | 'ticket' | 'document'; action: 'read' | 'create' | 'update' | 'delete' };
type AssetChecks = readonly [AssetAction, ...AssetAction[]];
const ASSET_READ = [{ resource: 'asset', action: 'read' }] as const satisfies AssetChecks;
const ASSET_CREATE = [{ resource: 'asset', action: 'create' }] as const satisfies AssetChecks;
const ASSET_UPDATE = [{ resource: 'asset', action: 'update' }] as const satisfies AssetChecks;
const ASSET_UPDATE_RELATED_READ = [...ASSET_UPDATE, ...ASSET_READ] as const satisfies AssetChecks;
const ASSET_DELETE = [{ resource: 'asset', action: 'delete' }] as const satisfies AssetChecks;
const ASSET_TICKET_READ = [...ASSET_READ, { resource: 'ticket', action: 'read' }] as const satisfies AssetChecks;
const ASSET_DOCUMENT_ASSOCIATE = [{ resource: 'asset', action: 'update' }, { resource: 'document', action: 'update' }] as const satisfies AssetChecks;
const ASSET_TICKET_LINK = [{ resource: 'asset', action: 'update' }, { resource: 'ticket', action: 'update' }] as const satisfies AssetChecks;

const ASSET_PERMISSION_REQUIREMENTS = [
  { resource: 'asset', action: 'read' },
  { resource: 'asset', action: 'update' },
  { resource: 'ticket', action: 'read' },
] as const;

export class ApiAssetController {
  private assetService: AssetService;

  constructor() {
    this.assetService = new AssetService();
  }

  getPermissionRequirements(): Array<{ resource: string; action: string }> {
    return [...ASSET_PERMISSION_REQUIREMENTS];
  }

  private async requireAllowedContext(req: NextRequest): Promise<ApiContext> {
    const context = requireRequestContext(req);
    const pathname = new URL(req.url).pathname;
    const productCode = await getTenantProduct(context.tenant);
    const behavior = resolveProductApiBehavior(productCode, pathname);
    if (behavior === 'denied') {
      throw new ProductAccessError(`api_route:${pathname}`, productCode);
    }
    return context;
  }

  private async authorize<T = never>(
    req: NextRequest,
    checks: AssetChecks,
    resolveBeforeAuthorization?: (context: ApiContext) => Promise<T | null>,
  ): Promise<{ context: ApiContext; denied: NextResponse | null; resolved?: T | null }> {
    const context = requireRequestContext(req);
    const pathname = new URL(req.url).pathname;
    const productCode = await getTenantProduct(context.tenant);
    const behavior = resolveProductApiBehavior(productCode, pathname);

    if (behavior === 'denied') {
      throw new ProductAccessError(`api_route:${pathname}`, productCode);
    }
    if (!context.user) return { context, denied: createErrorResponse('User context required', 401, 'UNAUTHORIZED') };
    // Association-ID routes must hide missing and foreign-tenant associations
    // before evaluating the caller's resource permissions.
    const resolved = resolveBeforeAuthorization ? await resolveBeforeAuthorization(context) : undefined;
    const knex = await getConnection(context.tenant);
    for (const { resource, action } of checks) {
      if (!await hasApiContextPermission(context, resource, action, knex)) {
        return { context, denied: createErrorResponse(`Permission denied: Cannot ${action} ${resource}`, 403, 'FORBIDDEN'), resolved };
      }
    }
    return { context, denied: null, resolved };
  }

  private async authorizeRecord(
    context: ApiContext,
    assetId: string,
    action: 'read' | 'update' | 'delete',
  ): Promise<NextResponse | null> {
    const record = await this.resolveAuthorizationRecord(context, assetId);
    if (!record) return createErrorResponse('Asset not found', 404, 'NOT_FOUND');
    return this.authorizeRecordContext(context, action, record);
  }

  private async assetAuthorizationContext(knex: Knex, context: ApiContext) {
    const requestCache = new RequestLocalAuthorizationCache();
    return {
      subject: await resolveAuthorizationSubjectForUser(knex, context.tenant, context.user!, context.apiKeyId, requestCache),
      authorizationKernel: await getAuthorizationKernel(),
      requestCache,
    };
  }

  private async resolveAuthorizationRecord(
    context: ApiContext,
    assetId: string,
  ): Promise<AuthorizationRecord | null> {
    return this.assetService.getAuthorizationRecord(assetId, context);
  }

  private async authorizeRecordContext(
    context: ApiContext,
    action: AssetAction['action'],
    recordContext: AuthorizationRecord,
  ): Promise<NextResponse | null> {
    const knex = await getConnection(context.tenant);
    const authorization = await this.assetAuthorizationContext(knex, context);
    const allowed = action === 'create'
      ? await authorizeAssetCreate(knex, authorization, recordContext)
      : action === 'read'
        ? (await authorization.authorizationKernel.authorizeResource({
          ...authorization, resource: { type: 'asset', action }, record: recordContext, knex,
        })).allowed
        : await authorizeAssetTransition(knex, authorization, { current: recordContext }, action);
    return allowed ? null : createErrorResponse('Asset not found', 404, 'NOT_FOUND');
  }

  /**
   * Authorizes and redacts asset-shaped rows (list, search, export). Rows the caller may not read, or whose
   * identifier is redacted, are dropped. Everything these routes serialize comes from the returned projections.
   */
  private async projectAssetRows(
    context: ApiContext,
    rows: Record<string, any>[],
  ): Promise<AuthorizedProjection<Record<string, any>>[]> {
    if (rows.length === 0) return [];
    const knex = await getConnection(context.tenant);
    const records = await resolveAssetAuthorizationRecords(knex, context.tenant, rows as any);
    const out: AuthorizedProjection<Record<string, any>>[] = [];
    for (const row of rows) {
      const recordContext = records.get(row.asset_id);
      if (!recordContext) continue;
      const projection = await projectApiResourceRead({
        knex,
        tenant: context.tenant,
        user: context.user,
        apiKeyId: (context as any).apiKeyId,
        kind: 'asset',
        record: row,
        recordContext,
      });
      if (projection) out.push(projection);
    }
    return out;
  }

  /**
   * GET /api/v2/assets - List assets
   */
  async list(req: NextRequest): Promise<NextResponse> {
    const { context, denied: authDenied } = await this.authorize(req, ASSET_READ);
    if (authDenied) return authDenied;
    const query = Object.fromEntries(new URL(req.url).searchParams.entries());

    // Validate query parameters
    const validation = assetListQuerySchema.safeParse(query);
    if (!validation.success) {
      return createErrorResponse('Invalid query parameters', 400, 'VALIDATION_ERROR', validation.error.issues);
    }

    const { page, limit, sort, order, ...filters } = validation.data;
    const listOptions = {
      page,
      limit,
      sort,
      order: order as 'asc' | 'desc' | undefined
    };
    
    // Totals exclude rows the caller cannot read, so pagination never reveals how many were hidden.
    const result = await buildProjectedPage<Record<string, any>, AuthorizedProjection<Record<string, any>>>({
      page: page || 1,
      limit: limit || 25,
      fetchPage: (sourcePage, sourceLimit) =>
        this.assetService.list({ ...listOptions, page: sourcePage, limit: sourceLimit }, context, filters),
      projectRecord: async (row) => (await this.projectAssetRows(context, [row]))[0] ?? null,
    });

    // Add HATEOAS links to each asset
    const assetsWithLinks = result.data.map(asset => ({
      ...asset,
      _links: getHateoasLinks('asset', asset.asset_id)
    }));

    return createPaginatedResponse(assetsWithLinks, {
      page: page || 1,
      limit: limit || 25,
      total: result.total
    });
  }

  /**
   * GET /api/v2/assets/{id} - Get asset details
   */
  async getById(req: NextRequest, params: { id: string }): Promise<NextResponse> {
    const context = await this.requireAllowedContext(req);
    // One kernel decision: it authorizes the asset and redacts the detailed record that is serialized.
    const { projection: asset, denied } = await readAssetProjection(
      context,
      params.id,
      this.assetService,
      () => this.assetService.getWithDetails(params.id, context),
    );
    if (denied) return denied;

    const relationships = await this.projectAssetRelationships(context, asset, (asset as any).relationships ?? []);

    const documents = await this.projectAssetDocuments(context, asset, (asset as any).documents ?? []);

    return createApiResponse({
      ...asset,
      relationships,
      documents,
      _links: getHateoasLinks('asset', params.id)
    });
  }

  private async projectAssetRelationships(
    context: ApiContext,
    parentProjection: AuthorizedProjection<Record<string, any>>,
    relationships: Record<string, any>[],
  ): Promise<AuthorizedProjection<Record<string, any>>[]> {
    if (relationships.length === 0) return [];
    const knex = await getConnection(context.tenant);
    const projected: AuthorizedProjection<Record<string, any>>[] = [];
    for (const relationship of relationships) {
      const parentVisible = reprojectUnderDecision(parentProjection, relationship, ASSET_RELATIONSHIP_SOURCE);
      if (!parentVisible || typeof parentVisible.related_asset_id !== 'string') continue;

      const recordContext = await this.assetService.getAuthorizationRecord(
        parentVisible.related_asset_id,
        { ...context, db: knex } as ApiContext,
      );
      if (!recordContext) continue;

      const relatedProjection = await projectApiResourceRead({
        knex,
        tenant: context.tenant,
        user: context.user,
        apiKeyId: (context as any).apiKeyId,
        kind: 'asset',
        record: parentVisible as Record<string, any>,
        recordContext: recordContext as any,
        source: ASSET_RELATIONSHIP_SOURCE,
      });
      if (relatedProjection) projected.push(relatedProjection);
    }
    return projected;
  }

  /**
   * POST /api/v2/assets - Create new asset
   */
  async create(req: NextRequest): Promise<NextResponse> {
    const { context, denied: authDenied } = await this.authorize(req, ASSET_CREATE);
    if (authDenied) return authDenied;
    const data = await req.json();

    // Validate request body
    const validation = createAssetWithExtensionSchema.safeParse(data);
    if (!validation.success) {
      return createErrorResponse('Invalid request data', 400, 'VALIDATION_ERROR', validation.error.issues);
    }

    const recordDenied = await this.authorizeRecordContext(context, 'create', { clientId: validation.data.client_id });
    if (recordDenied) return recordDenied;
    const asset = await this.assetService.create(validation.data, context, async (trx, clientId) => {
      const authorization = await this.assetAuthorizationContext(trx, context);
      if (!await authorizeAssetCreate(trx, authorization, { clientId })) throw new NotFoundError('Asset not found');
    });

    return createApiResponse({
      ...asset,
      _links: getHateoasLinks('asset', asset.asset_id)
    }, 201);
  }

  /**
   * PUT /api/v2/assets/{id} - Update asset
   */
  async update(req: NextRequest, params: { id: string }): Promise<NextResponse> {
    const context = await this.requireAllowedContext(req);
    const permissionDenied = await this.requirePermissions(context, [{ resource: 'asset', action: 'update' }]);
    if (permissionDenied) return permissionDenied;

    const data = await req.json();
    
    // Validate request body
    const validation = updateAssetSchema.safeParse(data);
    if (!validation.success) {
      return createErrorResponse('Invalid request data', 400, 'VALIDATION_ERROR', validation.error.issues);
    }

    const result = await this.updateAuthorizedAssets(context, [{ assetId: params.id, data: validation.data }]);
    if (result.denied) return result.denied;
    if (result.assets === null) return createApiResponse(null);
    const [projection] = result.assets;
    
    return createApiResponse({
      ...projection,
      _links: getHateoasLinks('asset', projection.asset_id)
    });
  }

  /**
   * DELETE /api/v2/assets/{id} - Delete asset
   */
  async delete(req: NextRequest, params: { id: string }): Promise<NextResponse> {
    const { context, denied: authDenied } = await this.authorize(req, ASSET_DELETE);
    if (authDenied) return authDenied;

    const recordDenied = await this.authorizeRecord(context, params.id, 'delete');
    if (recordDenied) return recordDenied;
    await this.assetService.delete(params.id, context);

    return new NextResponse(null, { status: 204 });
  }

  /**
   * GET /api/v2/assets/{id}/relationships - List asset relationships
   */
  async listRelationships(req: NextRequest, params: { id: string }): Promise<NextResponse> {
    const context = await this.requireAllowedContext(req);
    const { projection: parent, denied } = await readAssetProjection(
      context,
      params.id,
      this.assetService,
      async () => ({ asset_id: params.id }),
    );
    if (denied) return denied;

    const relationships = await this.assetService.getAssetRelationships(params.id, context);
    return createApiResponse(await this.projectAssetRelationships(context, parent, relationships));
  }

  /**
   * FR-C8: GET /api/v1/assets/{id}/assignments — the asset's assignment
   * history. An asset of another tenant is a 404, not an empty list, so a probe
   * cannot tell the difference between "no history" and "not yours".
   */
  async listAssignments(req: NextRequest, params: { id: string }): Promise<NextResponse> {
    const { context, denied: authDenied } = await this.authorize(req, ASSET_TICKET_READ);
    if (authDenied) return authDenied;
    const { projection: asset, denied } = await readAssetProjection(
      context,
      params.id,
      this.assetService,
      async () => ({ asset_id: params.id }),
    );
    if (denied) return denied;

    const assignments = await this.assetService.getAssetAssignments(params.id, context);
    const projected = assignments
      .map((assignment) => reprojectUnderDecision(asset, assignment, ASSET_ASSIGNMENT_SOURCE))
      .filter((assignment): assignment is AuthorizedProjection<Record<string, any>> => assignment !== null);
    return createApiResponse(projected);
  }

  /** FR-B4: GET /api/v1/asset-statuses — the tenant's status registry. */
  async listStatuses(req: NextRequest): Promise<NextResponse> {
    const { context, denied: authDenied } = await this.authorize(req, ASSET_TICKET_READ);
    if (authDenied) return authDenied;

    const includeArchived = new URL(req.url).searchParams.get('include_archived') === 'true';
    const statuses = await this.assetService.listAssetStatuses(context, { includeArchived });
    return createApiResponse(statuses);
  }

  // Enforce read permission for each resource the caller's response exposes.
  // Returns a 403 error response on the first denial, or null when allowed.
  private async requireReadPermissions(
    context: ApiContext,
    resources: Array<'asset' | 'ticket'>,
  ): Promise<NextResponse | null> {
    if (!context.user) {
      return createErrorResponse('User context required', 401, 'UNAUTHORIZED');
    }
    const knex = await getConnection(context.tenant);
    for (const resource of resources) {
      if (!ASSET_PERMISSION_REQUIREMENTS.some((requirement) => requirement.resource === resource && requirement.action === 'read')) {
        throw new Error(`Undeclared asset-controller permission: ${resource}:read`);
      }
      const allowed = await hasPermission(context.user, resource, 'read', knex);
      if (!allowed) {
        return createErrorResponse(`Permission denied: Cannot read ${resource}`, 403, 'FORBIDDEN');
      }
    }
    return null;
  }

  // Enforce a specific action per resource. Returns a 403 on the first denial,
  // or null when all checks pass.
  private async requirePermissions(
    context: ApiContext,
    checks: Array<{ resource: 'asset' | 'ticket'; action: string }>,
  ): Promise<NextResponse | null> {
    if (!context.user) {
      return createErrorResponse('User context required', 401, 'UNAUTHORIZED');
    }
    const knex = await getConnection(context.tenant);
    for (const { resource, action } of checks) {
      if (!ASSET_PERMISSION_REQUIREMENTS.some((requirement) => requirement.resource === resource && requirement.action === action)) {
        throw new Error(`Undeclared asset-controller permission: ${resource}:${action}`);
      }
      const allowed = await hasPermission(context.user, resource, action, knex);
      if (!allowed) {
        return createErrorResponse(`Permission denied: Cannot ${action} ${resource}`, 403, 'FORBIDDEN');
      }
    }
    return null;
  }

  /** Authorize every target before any mutation; callers must first enforce asset:update RBAC. */
  private async authorizeAssetUpdateTargets(
    context: ApiContext,
    updates: ReadonlyArray<{ assetId: string; data: Record<string, any> }>,
  ): Promise<{
    denied: NextResponse | null;
    gates: Map<string, AuthorizedProjection<Record<string, any>>> | null;
  }> {
    const knex = await getConnection(context.tenant);
    const uniqueIds = [...new Set(updates.map(({ assetId }) => assetId))];
    const records = await Promise.all(uniqueIds.map((id) => this.assetService.getAuthorizationRecord(id, context)));
    if (records.some((record) => record === null)) {
      return { denied: createErrorResponse('Asset not found', 404, 'NOT_FOUND'), gates: new Map() };
    }

    const byId = new Map(uniqueIds.map((id, index) => [id, records[index]!]));
    const authorization = await this.assetAuthorizationContext(knex, context);
    for (const { assetId, data } of updates) {
      const proposed = data.client_id === undefined ? undefined : { clientId: data.client_id };
      if (!await authorizeAssetTransition(knex, authorization, { current: byId.get(assetId)!, proposed })) {
        return { denied: createErrorResponse('Asset not found', 404, 'NOT_FOUND'), gates: new Map() };
      }
    }

    // A mutation grant does not imply a read grant. Update-only callers receive
    // an acknowledgment; no stored fields or links are serialized for them.
    if (!(await hasApiContextPermission(context, 'asset', 'read', knex))) {
      return { denied: null, gates: null };
    }

    const gates = await Promise.all(uniqueIds.map((id, index) => projectApiResourceRead({
      knex,
      tenant: context.tenant,
      user: context.user,
      apiKeyId: (context as any).apiKeyId,
      kind: 'asset',
      record: { asset_id: id },
      recordContext: records[index]!,
    })));
    if (gates.some((gate) => gate === null)) {
      return { denied: createErrorResponse('Asset not found', 404, 'NOT_FOUND'), gates: new Map() };
    }

    return {
      denied: null,
      gates: new Map(uniqueIds.map((id, index) => [id, gates[index]!])),
    };
  }

  /** Shared single/bulk write path: all policy gates precede writes; representations require read access. */
  private async updateAuthorizedAssets(
    context: ApiContext,
    updates: Array<{ assetId: string; data: Record<string, any> }>,
  ): Promise<{
    denied: NextResponse | null;
    assets: AuthorizedProjection<Record<string, any>>[] | null;
  }> {
    const authorization = await this.authorizeAssetUpdateTargets(context, updates);
    if (authorization.denied) return { denied: authorization.denied, assets: [] };

    const updatedRows = await Promise.all(updates.map(({ assetId, data }) =>
      this.assetService.update(assetId, data, context, async (trx, current, proposed) => {
        const authorization = await this.assetAuthorizationContext(trx, context);
        if (!await authorizeAssetTransition(trx, authorization, { current, proposed })) {
          throw new NotFoundError('Asset not found');
        }
      })));
    if (updatedRows.some((row) => row === null)) {
      return { denied: createErrorResponse('Asset not found', 404, 'NOT_FOUND'), assets: [] };
    }

    const gates = authorization.gates;
    if (gates === null) return { denied: null, assets: null };
    const assets = updatedRows.map((row, index) => {
      const gate = gates.get(updates[index].assetId);
      return gate && row ? reprojectUnderDecision(gate, row, ASSET_RECORD_SOURCE) : null;
    });
    if (assets.some((asset) => asset === null)) {
      return { denied: createErrorResponse('Asset not found', 404, 'NOT_FOUND'), assets: [] };
    }
    return { denied: null, assets: assets as AuthorizedProjection<Record<string, any>>[] };
  }

  /**
   * GET /api/v1/assets/{id}/tickets - List tickets linked to an asset
   */
  async listTickets(req: NextRequest, params: { id: string }): Promise<NextResponse> {
    const { context, denied: authDenied } = await this.authorize(req, ASSET_TICKET_READ);
    if (authDenied) return authDenied;

    // Response joins ticket data onto an asset — require read on both resources.
    const { projection: assetGate, denied } = await readAssetGateProjection(
      context, params.id, this.assetService, ['ticket'],
    );
    if (denied) return denied;

    // Ticket-owned fields: each ticket is redacted under the caller's ticket policy; hidden tickets are dropped.
    const tickets = await this.assetService.getAssetTickets(params.id, context);
    const knex = await getConnection(context.tenant);
    const ticketProjections = await projectApiResourceReads({
      knex,
      tenant: context.tenant,
      user: context.user,
      apiKeyId: (context as any).apiKeyId,
      kind: 'ticket',
      records: tickets,
    });
    const projectionsByTicketId = new Map(ticketProjections.map((projection) => [projection.ticket_id, projection]));
    const visible = tickets.flatMap((ticket) => {
      const ticketProjection = projectionsByTicketId.get(ticket.ticket_id);
      if (!ticketProjection) return [];
      const projection = reprojectUnderDecisions(
        [assetGate, ticketProjection], ticket, ASSET_TICKETS_RESPONSE_SOURCE,
      );
      return projection ? [projection] : [];
    });

    return createApiResponse(visible);
  }

  /**
   * POST /api/v1/assets/{id}/tickets - Link a ticket to an asset
   */
  async linkTicket(req: NextRequest, params: { id: string }): Promise<NextResponse> {
    const { context, denied: authDenied } = await this.authorize(req, ASSET_TICKET_LINK);
    if (authDenied) return authDenied;

    // Linking a ticket changes the ticket's related-asset association, so both
    // the asset and ticket mutation permissions are required.
    const denied = await this.authorizeRecord(context, params.id, 'update');
    if (denied) return denied;

    const data = await req.json();
    const validation = linkAssetTicketSchema.safeParse(data);
    if (!validation.success) {
      return createErrorResponse('Invalid request data', 400, 'VALIDATION_ERROR', validation.error.issues);
    }

    const association = await this.assetService.linkTicket(params.id, validation.data, context);

    return createApiResponse(association, 201);
  }

  /**
   * DELETE /api/v1/assets/{id}/tickets/{ticketId} - Unlink a ticket from an asset
   */
  async unlinkTicket(req: NextRequest, params: { id: string; ticketId: string }): Promise<NextResponse> {
    const { context, denied: authDenied } = await this.authorize(req, ASSET_TICKET_LINK);
    if (authDenied) return authDenied;

    const denied = await this.authorizeRecord(context, params.id, 'update');
    if (denied) return denied;

    await this.assetService.unlinkTicket(params.id, params.ticketId, context);

    return new NextResponse(null, { status: 204 });
  }

  /**
   * POST /api/v2/assets/{id}/relationships - Create asset relationship
   */
  async createRelationship(req: NextRequest, params: { id: string }): Promise<NextResponse> {
    const { context, denied: authDenied } = await this.authorize(req, ASSET_UPDATE_RELATED_READ);
    if (authDenied) return authDenied;
    const data = await req.json();

    // Validate request body
    const validation = createAssetRelationshipSchema.safeParse(data);
    if (!validation.success) {
      return createErrorResponse('Invalid request data', 400, 'VALIDATION_ERROR', validation.error.issues);
    }

    const denied = await this.authorizeRecord(context, params.id, 'update');
    if (denied) return denied;
    const relatedDenied = await this.authorizeRecord(context, validation.data.related_asset_id, 'read');
    if (relatedDenied) return relatedDenied;
    const relationship = await this.assetService.createRelationship(params.id, validation.data, context);

    return createApiResponse(relationship, 201);
  }

  /**
   * DELETE /api/v2/assets/relationships/{relationshipId} - Delete asset relationship
   */
  async deleteRelationship(req: NextRequest, params: { relationshipId: string }): Promise<NextResponse> {
    const { context, denied: authDenied, resolved: assetIds } = await this.authorize(
      req,
      ASSET_UPDATE_RELATED_READ,
      async (authorizationContext) => {
        const ids = await this.assetService.getRelationshipAssetIds(params.relationshipId, authorizationContext);
        if (!ids) return null;
        const records = await Promise.all(ids.map((id) => this.resolveAuthorizationRecord(authorizationContext, id)));
        if (records.some((record) => record === null)) return null;
        return { records: records as AuthorizationRecord[] };
      },
    );
    if (!assetIds) return createErrorResponse('Asset relationship not found', 404, 'NOT_FOUND');
    if (authDenied) return authDenied;

    const targetDenied = await this.authorizeRecordContext(context, 'update', assetIds.records[0]);
    if (targetDenied) return targetDenied;
    const relatedDenied = await this.authorizeRecordContext(context, 'read', assetIds.records[1]);
    if (relatedDenied) return relatedDenied;
    await this.assetService.deleteRelationship(params.relationshipId, context);

    return new NextResponse(null, { status: 204 });
  }

  /**
   * GET /api/v2/assets/{id}/documents - List asset documents
   */
  async listDocuments(req: NextRequest, params: { id: string }): Promise<NextResponse> {
    const context = await this.requireAllowedContext(req);
    const { projection: assetGate, denied } = await readAssetGateProjection(context, params.id, this.assetService);
    if (denied) return denied;

    const associations = await this.assetService.getAssetDocuments(params.id, context);
    return createApiResponse(await this.projectAssetDocuments(context, assetGate, associations));
  }

  /**
   * Document-owned fields (name, size, MIME type, upload time) are decided per document by the shared document
   * read policy, which also redacts; a document the caller cannot read is dropped even when it is attached to an
   * asset they can read. The asset gate then governs the asset-owned part of each row.
   */
  private async projectAssetDocuments(
    context: ApiContext,
    assetGate: AuthorizedProjection<Record<string, any>>,
    associations: Record<string, any>[],
  ): Promise<AuthorizedProjection<Record<string, any>>[]> {
    if (associations.length === 0) return [];
    const knex = await getConnection(context.tenant);
    const readable = await withTransaction(knex, async (trx) => {
      const documentIds = [...new Set(associations.map((row) => row.document_id as string))];
      const documents = await tenantDb(trx, context.tenant).table('documents')
        .whereIn('document_id', documentIds)
        .select('document_id', 'created_by', 'is_client_visible', 'document_name', 'file_size', 'mime_type', 'entered_at');
      const authorized = await authorizeAndRedactDocuments(
        trx, context.tenant, { ...context.user, tenant: context.tenant } as any, documents as any[],
      );
      return new Map(authorized.map((document) => [document.document_id, document as Record<string, any>]));
    });

    return associations.flatMap((association) => {
      const document = readable.get(association.document_id);
      if (!document) return [];
      const row = this.redactDocumentRow(association, document);
      const projection = reprojectUnderDecisions([assetGate], row, ASSET_DOCUMENTS_RESPONSE_SOURCE);
      return projection ? [projection] : [];
    });
  }

  /** Applies the document policy's field redactions to the copied document metadata of an association row. */
  private redactDocumentRow(association: Record<string, any>, document: Record<string, any>): Record<string, any> {
    const copied = {
      original_filename: 'document_name', file_size: 'file_size', mime_type: 'mime_type', uploaded_at: 'entered_at',
    } as const;
    const row = { ...association, ...(association.document ? { document: { ...association.document } } : {}) };
    for (const [responseField, documentField] of Object.entries(copied)) {
      if (!isDocumentFieldRedacted(document, documentField)) continue;
      row[responseField] = null;
      if (row.document) row.document[responseField] = null;
    }
    return row;
  }

  /**
   * POST /api/v2/assets/{id}/documents - Associate document with asset
   */
  async associateDocument(req: NextRequest, params: { id: string }): Promise<NextResponse> {
    // The association is a change to the document's reach as well as to the asset, so the coarse
    // document:update permission is required in addition to asset:update. The per-record decisions on the
    // asset and the document run in the service's write transaction.
    const { context, denied: authDenied } = await this.authorize(req, ASSET_DOCUMENT_ASSOCIATE);
    if (authDenied) return authDenied;
    const data = await req.json();

    // Validate request body
    const validation = createAssetDocumentSchema.safeParse(data);
    if (!validation.success) {
      return createErrorResponse('Invalid request data', 400, 'VALIDATION_ERROR', validation.error.issues);
    }

    const denied = await this.authorizeRecord(context, params.id, 'update');
    if (denied) return denied;
    const association = await this.assetService.associateDocument(params.id, validation.data, context);

    return createApiResponse(association, 201);
  }

  /**
   * DELETE /api/v2/assets/documents/{associationId} - Remove document association
   */
  async removeDocumentAssociation(req: NextRequest, params: { associationId: string }): Promise<NextResponse> {
    const { context, denied: authDenied, resolved: assetId } = await this.authorize(
      req,
      ASSET_UPDATE,
      async (authorizationContext) => {
        const id = await this.assetService.getDocumentAssociationAssetId(params.associationId, authorizationContext);
        if (!id) return null;
        const record = await this.resolveAuthorizationRecord(authorizationContext, id);
        return record ? { id, record } : null;
      },
    );
    if (!assetId) return createErrorResponse('Asset document association not found', 404, 'NOT_FOUND');
    if (authDenied) return authDenied;

    const denied = await this.authorizeRecordContext(context, 'update', assetId.record);
    if (denied) return denied;
    await this.assetService.removeDocumentAssociation(params.associationId, context);

    return new NextResponse(null, { status: 204 });
  }

  /**
   * GET /api/v2/assets/{id}/maintenance - List maintenance schedules
   */
  async listMaintenanceSchedules(req: NextRequest, params: { id: string }): Promise<NextResponse> {
    const context = await this.requireAllowedContext(req);
    const { projection: asset, denied } = await readAssetProjection(
      context,
      params.id,
      this.assetService,
      async () => ({ asset_id: params.id }),
    );
    if (denied) return denied;

    const schedules = await this.assetService.getMaintenanceSchedules(params.id, context);
    const projected = schedules
      .map((schedule) => reprojectUnderDecision(asset, schedule, ASSET_MAINTENANCE_SCHEDULE_SOURCE))
      .filter((schedule): schedule is AuthorizedProjection<Record<string, any>> => schedule !== null);
    return createApiResponse(projected);
  }

  /**
   * POST /api/v2/assets/{id}/maintenance - Create maintenance schedule
   */
  async createMaintenanceSchedule(req: NextRequest, params: { id: string }): Promise<NextResponse> {
    const { context, denied: authDenied } = await this.authorize(req, ASSET_UPDATE);
    if (authDenied) return authDenied;
    const data = await req.json();

    // Validate request body
    const validation = createMaintenanceScheduleSchema.safeParse(data);
    if (!validation.success) {
      return createErrorResponse('Invalid request data', 400, 'VALIDATION_ERROR', validation.error.issues);
    }

    const denied = await this.authorizeRecord(context, params.id, 'update');
    if (denied) return denied;
    const schedule = await this.assetService.createMaintenanceSchedule(params.id, validation.data, context);

    return createApiResponse(schedule, 201);
  }

  /**
   * PUT /api/v2/assets/maintenance/{scheduleId} - Update maintenance schedule
   */
  async updateMaintenanceSchedule(req: NextRequest, params: { scheduleId: string }): Promise<NextResponse> {
    const context = await this.requireAllowedContext(req);
    const permissionDenied = await this.requirePermissions(context, [{ resource: 'asset', action: 'update' }]);
    if (permissionDenied) return permissionDenied;

    const data = await req.json();
    
    // Validate request body
    const validation = updateMaintenanceScheduleSchema.safeParse(data);
    if (!validation.success) {
      return createErrorResponse('Invalid request data', 400, 'VALIDATION_ERROR', validation.error.issues);
    }

    const existing = await this.assetService.getMaintenanceScheduleForUpdate(params.scheduleId, context);
    if (!existing) return createErrorResponse('Maintenance schedule not found', 404, 'NOT_FOUND');
    const authorization = await this.authorizeAssetUpdateTargets(context, [{ assetId: existing.asset_id, data: {} }]);
    if (authorization.denied) return authorization.denied;
    if (authorization.gates === null) {
      await this.assetService.updateMaintenanceSchedule(params.scheduleId, validation.data, context);
      return createApiResponse(null);
    }
    const assetGate = authorization.gates.get(existing.asset_id);
    const existingProjection = assetGate
      ? reprojectUnderDecision(assetGate, existing, ASSET_MAINTENANCE_SCHEDULE_SOURCE)
      : null;
    if (!existingProjection) return createErrorResponse('Maintenance schedule not found', 404, 'NOT_FOUND');

    const schedule = await this.assetService.updateMaintenanceSchedule(params.scheduleId, validation.data, context);
    const projection = reprojectUnderDecision(assetGate!, schedule, ASSET_MAINTENANCE_SCHEDULE_SOURCE);
    if (!projection) return createErrorResponse('Maintenance schedule not found', 404, 'NOT_FOUND');

    return createApiResponse(projection);
  }

  /**
   * DELETE /api/v2/assets/maintenance/{scheduleId} - Delete maintenance schedule
   */
  async deleteMaintenanceSchedule(req: NextRequest, params: { scheduleId: string }): Promise<NextResponse> {
    const { context, denied: authDenied } = await this.authorize(req, ASSET_UPDATE);
    if (authDenied) return authDenied;

    const assetId = await this.assetService.getMaintenanceScheduleAssetId(params.scheduleId, context);
    if (!assetId) return createErrorResponse('Maintenance schedule not found', 404, 'NOT_FOUND');
    const denied = await this.authorizeRecord(context, assetId, 'update');
    if (denied) return denied;
    await this.assetService.deleteMaintenanceSchedule(params.scheduleId, context);

    return new NextResponse(null, { status: 204 });
  }

  /**
   * POST /api/v2/assets/{id}/maintenance/record - Record maintenance performed
   */
  async recordMaintenance(req: NextRequest, params: { id: string }): Promise<NextResponse> {
    const { context, denied: authDenied } = await this.authorize(req, ASSET_UPDATE);
    if (authDenied) return authDenied;
    const data = await req.json();

    // Validate request body
    const validation = recordMaintenanceSchema.safeParse(data);
    if (!validation.success) {
      return createErrorResponse('Invalid request data', 400, 'VALIDATION_ERROR', validation.error.issues);
    }

    const denied = await this.authorizeRecord(context, params.id, 'update');
    if (denied) return denied;
    const maintenance = await this.assetService.recordMaintenance(params.id, validation.data, context);

    return createApiResponse(maintenance, 201);
  }

  /**
   * GET /api/v2/assets/{id}/history - Get maintenance history
   */
  async getMaintenanceHistory(req: NextRequest, params: { id: string }): Promise<NextResponse> {
    const context = await this.requireAllowedContext(req);
    const { projection: asset, denied } = await readAssetProjection(
      context,
      params.id,
      this.assetService,
      async () => ({ asset_id: params.id }),
    );
    if (denied) return denied;

    const history = await this.assetService.getMaintenanceHistory(params.id, context);
    const projected = history
      .map((entry) => reprojectUnderDecision(asset, entry, ASSET_MAINTENANCE_HISTORY_SOURCE))
      .filter((entry): entry is AuthorizedProjection<Record<string, any>> => entry !== null);
    return createApiResponse(projected);
  }

  /**
   * GET /api/v2/assets/search - Search assets
   */
  async search(req: NextRequest): Promise<NextResponse> {
    const { context, denied: authDenied } = await this.authorize(req, ASSET_READ);
    if (authDenied) return authDenied;
    const query = Object.fromEntries(new URL(req.url).searchParams.entries());

    // Validate query parameters
    const validation = assetSearchSchema.safeParse(query);
    if (!validation.success) {
      return createErrorResponse('Invalid query parameters', 400, 'VALIDATION_ERROR', validation.error.issues);
    }

    const assets = await this.projectAssetRows(context, await this.assetService.search(validation.data, context));

    const assetsWithLinks = assets.map(asset => ({
      ...asset,
      _links: getHateoasLinks('asset', asset.asset_id)
    }));

    return createApiResponse(assetsWithLinks);
  }

  /**
   * GET /api/v2/assets/export - Export assets
   */
  async export(req: NextRequest): Promise<NextResponse> {
    const { context, denied: authDenied } = await this.authorize(req, ASSET_READ);
    if (authDenied) return authDenied;
    const sp = new URL(req.url).searchParams;

    const format = sp.get('format') === 'json' ? 'json' : 'csv';
    // Set filters arrive as repeated or comma-separated query params.
    const multi = (key: string) => sp.getAll(key).flatMap((v) => v.split(',')).map((v) => v.trim()).filter(Boolean);
    const assetTypes = multi('asset_types');
    const statuses = multi('statuses');
    const clientIds = multi('client_ids');
    const fields = multi('fields');

    // Page through every asset for the tenant — list() defaults to 25 rows, so
    // an export must paginate rather than take only the first page.
    const pageSize = 200;
    const MAX_ROWS = 50000;
    let page = 1;
    let rows: any[] = [];
    while (rows.length < MAX_ROWS) {
      const result = await this.assetService.list({ page, limit: pageSize }, context);
      rows = rows.concat(result.data);
      if (result.data.length < pageSize || rows.length >= (result.total ?? rows.length)) break;
      page += 1;
    }

    // Project before filtering/serializing: nothing below sees a field or row the caller may not read.
    const projected: Record<string, any>[] = await this.projectAssetRows(context, rows);
    rows = projected;

    // Holder columns come from the open checkout ledger in one batched query (display names
    // only). They are added after projection so redaction has already run, and before `fields`
    // filtering so `fields=holder_name` works for both CSV and JSON.
    // The holder columns describe the same holder as the asset's own holder_kind/holder_id, so
    // they are only added where the projection left those visible: a row whose holder fields
    // were redacted must not get them back (or the holder's name) from the ledger.
    const holderVisible = (r: Record<string, any>) => 'holder_kind' in r && 'holder_id' in r;
    const holderAssetIds = rows.filter(holderVisible).map((r) => String(r.asset_id));
    const holders = holderAssetIds.length
      ? await loadAssetExportHolders(await getConnection(context.tenant), context.tenant, holderAssetIds)
      : new Map();
    rows = rows.map((r) =>
      holderVisible(r) ? { ...r, ...(holders.get(String(r.asset_id)) ?? EMPTY_ASSET_EXPORT_HOLDER) } : r,
    );

    // Apply the export-only set filters in memory (list() takes single-value filters).
    if (assetTypes.length) rows = rows.filter((r) => assetTypes.includes(r.asset_type));
    if (statuses.length) rows = rows.filter((r) => statuses.includes(r.status));
    if (clientIds.length) rows = rows.filter((r) => clientIds.includes(r.client_id));
    if (fields.length) {
      rows = rows.map((r) => Object.fromEntries(fields.filter((k) => k in r).map((k) => [k, r[k]])));
    }

    if (format === 'csv') {
      const csvData = this.convertToCSV(rows);
      return new NextResponse(csvData, {
        headers: {
          'Content-Type': 'text/csv',
          'Content-Disposition': 'attachment; filename=assets.csv'
        }
      });
    }

    return createApiResponse(rows);
  }

  /**
   * GET /api/v2/assets/stats - Get asset statistics
   */
  async getStatistics(req: NextRequest): Promise<NextResponse> {
    const context = await this.requireAllowedContext(req);
    if (!context.user) return createErrorResponse('User context required', 401, 'UNAUTHORIZED');

    const knex = await getConnection(context.tenant);
    if (!(await hasPermission(context.user, 'asset', 'read', knex))) {
      return createErrorResponse('Permission denied: Cannot read asset', 403, 'FORBIDDEN');
    }

    // Page tenant rows and authorize each record before it can contribute to an aggregate.
    const pageSize = 200;
    const assets: AuthorizedProjection<Record<string, any>>[] = [];
    let page = 1;
    let fetched = 0;
    let sourceTotal = Number.POSITIVE_INFINITY;
    while (fetched < sourceTotal) {
      const result = await this.assetService.list({ page, limit: pageSize }, context);
      fetched += result.data.length;
      sourceTotal = result.total;
      assets.push(...await this.projectAssetRows(context, result.data));
      if (result.data.length < pageSize) break;
      page += 1;
    }

    const visibleAssetIds = assets.map((asset) => String(asset.asset_id));
    const [deployableStatusSlugs, maintenanceRows, tenantCurrency] = await Promise.all([
      this.assetService.getDeployableStatusSlugs(context),
      this.assetService.getMaintenanceSchedulesForAssets(context, visibleAssetIds),
      this.assetService.getTenantDefaultCurrency(context),
    ]);
    const schedulesByAsset = new Map<string, Array<Record<string, any>>>();
    for (const schedule of maintenanceRows) {
      const schedules = schedulesByAsset.get(schedule.asset_id) ?? [];
      schedules.push(schedule);
      schedulesByAsset.set(schedule.asset_id, schedules);
    }

    // Related schedules are projected under each asset's original decision before aggregate logic sees them.
    const projectionsWithSchedules: Record<string, any>[] = [];
    for (const asset of assets) {
      const projection = reprojectUnderDecision(asset, {
        ...asset,
        maintenance_schedules: schedulesByAsset.get(String(asset.asset_id)) ?? [],
      }, ASSET_RECORD_SOURCE);
      if (projection) projectionsWithSchedules.push(projection);
    }

    return createApiResponse(this.assetService.getStatisticsFromProjections(
      projectionsWithSchedules,
      deployableStatusSlugs,
      new Date(),
      tenantCurrency,
    ));
  }

  /**
   * PUT /api/v2/assets/bulk-update - Bulk update assets
   */
  async bulkUpdate(req: NextRequest): Promise<NextResponse> {
    const context = await this.requireAllowedContext(req);
    const permissionDenied = await this.requirePermissions(context, [{ resource: 'asset', action: 'update' }]);
    if (permissionDenied) return permissionDenied;

    const data = await req.json();
    
    // Validate request body
    const validation = bulkUpdateAssetSchema.safeParse(data);
    if (!validation.success) {
      return createErrorResponse('Invalid request data', 400, 'VALIDATION_ERROR', validation.error.issues);
    }

    const result = await this.updateAuthorizedAssets(context, validation.data.assets.map(({ asset_id, data: updateData }) =>
      ({ assetId: asset_id, data: updateData })));
    if (result.denied) return result.denied;

    return createApiResponse(result.assets, 200, { message: `Updated ${validation.data.assets.length} assets` });
  }

  /**
   * PUT /api/v2/assets/bulk-status - Bulk update asset status
   */
  async bulkStatusUpdate(req: NextRequest): Promise<NextResponse> {
    const context = await this.requireAllowedContext(req);
    const permissionDenied = await this.requirePermissions(context, [{ resource: 'asset', action: 'update' }]);
    if (permissionDenied) return permissionDenied;

    const data = await req.json();
    
    // Validate request body
    const validation = bulkAssetStatusSchema.safeParse(data);
    if (!validation.success) {
      return createErrorResponse('Invalid request data', 400, 'VALIDATION_ERROR', validation.error.issues);
    }

    const result = await this.updateAuthorizedAssets(context, validation.data.asset_ids.map((assetId: string) =>
      ({ assetId, data: { status: validation.data.status } })));
    if (result.denied) return result.denied;

    return createApiResponse(result.assets, 200, { message: `Updated status for ${validation.data.asset_ids.length} assets` });
  }

  // Helper method to convert data to CSV
  private convertToCSV(data: any[]): string {
    if (data.length === 0) return '';
    
    // Redactions can differ per row, so the header set is the union of the projected rows' keys.
    const headers = Array.from(new Set(data.flatMap((row) => Object.keys(row))));
    const csvHeaders = headers.join(',');
    const csvRows = data.map(row =>
      headers.map(header => {
        const value = row[header];
        // Escape quotes and wrap in quotes if contains comma
        if (typeof value === 'string' && (value.includes(',') || value.includes('"'))) {
          return `"${value.replace(/"/g, '""')}"`;
        }
        return value ?? '';
      }).join(',')
    );

    return [csvHeaders, ...csvRows].join('\n');
  }
}
