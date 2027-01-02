import type { AuthorizationRecord } from '@alga-psa/authorization/kernel';
/**
 * Asset API Service
 * Handles all asset-related database operations for the REST API
 */

import { Knex } from 'knex';
import { BaseService, ServiceContext, ListOptions, ListResult, tenantDb, withTransaction, type TenantScopedQuery } from '@alga-psa/db';
import {
  CreateAssetData,
  CreateAssetWithExtensionData,
  UpdateAssetData,
  AssetFilterData,
  CreateAssetRelationshipData,
  CreateAssetDocumentData,
  CreateMaintenanceScheduleData,
  UpdateMaintenanceScheduleData,
  RecordMaintenanceData,
  AssetSearchData,
  AssetExportQuery,
  WorkstationAssetData,
  NetworkDeviceAssetData,
  ServerAssetData,
  MobileDeviceAssetData,
  PrinterAssetData,
  parseAssetExtensionData
} from '../schemas/asset';
import { publishEvent, publishWorkflowEvent } from 'server/src/lib/eventBus/publishers';
import { buildAssetCreatedPayload, buildAssetUpdatedPayload } from '@alga-psa/workflow-streams';
import { NotFoundError, ConflictError, ValidationError } from '../middleware/apiMiddleware';
import { resolveWritableAssetType, resolveAttributeSchemaForWrite, validateAttributesForWrite, attributesMergeExpression, serializeAttributesForInsert } from '@alga-psa/assets/lib/assetAttributeWrites';
import { advanceMaintenanceDate, parseCustomRecurrence } from '@alga-psa/assets/lib/maintenanceRecurrence';
import { EXTENSION_TABLE_BY_ASSET_TYPE, isTypedAssetWriteError } from '@alga-psa/assets/lib/assetTypeAttributes';
import { validateAssetStatusSlug } from '@alga-psa/assets/lib/assetStatusRegistry';
import {
  compileTenantScopedResourceReadAuthorizationSql,
  resolveDefaultBuiltinRelationshipRules,
  type RelationshipSqlAdapter,
} from '@alga-psa/authorization/kernel';
import { resolveBundleNarrowingRulesForEvaluation } from '@alga-psa/authorization/bundles/service';
import { assetClosedFields, assetColumnsOpenTo, resolveAuthorizationSubjectForUser } from '@alga-psa/authorization/assetReadAuthorization';
import { isAssetAssigneeError, setAssetAssignee } from '@alga-psa/assets/lib/assetAssignment';
import { getAuthorizedAssetGroupSummary, removeAssetFromAnyGroup } from '@alga-psa/assets/lib/assetGroups';
import { hydrateAssetIdentityDetails } from '@alga-psa/assets/lib/assetIdentityDerivation';
import type { AssetAuthUser } from '@alga-psa/assets/lib/assetReadAuthorization';
import { authorizeApiResource, createPredicateGuard } from '../controllers/authorizationKernel';
import { authorizeTicketRecordAccess } from '@alga-psa/authorization/ticketRecordAuthorization';
import { assertAuthorizedAssociationTarget } from '@shared/lib/documentAssociationTargetAuthorization';
import { assertBillingProfileForClient } from '@alga-psa/shared/models/assetBillingProfileModel';
import { claimAssetTag, prepareAssetIdentity, normalizeAssetTag, assetTagClaimsRequired } from '@alga-psa/shared/services/assetNumbering';

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function validationDetails(issues: Array<{ key: string; code: string; message: string }>) {
  return issues.map((issue) => ({ path: ['attributes', issue.key], code: issue.code, message: issue.message }));
}

function hasExtensionData(data: Record<string, unknown> | undefined): data is Record<string, unknown> {
  return !!data && Object.keys(data).length > 0;
}

function validateExtensionData(assetType: string, data: Record<string, unknown>): Record<string, unknown> {
  const parsed = parseAssetExtensionData(assetType, data);
  if (!parsed) {
    throw new ValidationError('Invalid extension_data', [
      { path: ['extension_data'], code: 'unsupported_asset_type', message: `Asset type '${assetType}' has no extension data` }
    ]);
  }
  if (!parsed.success) {
    throw new ValidationError('Invalid extension_data', parsed.error.issues.map((issue) => ({
      path: ['extension_data', ...issue.path],
      code: issue.code,
      message: issue.message
    })));
  }
  return parsed.data;
}

function mapInvalidAssetTypeError(error: unknown, slug: string): unknown {
  if (isTypedAssetWriteError(error)) {
    try {
      const parsed = JSON.parse((error as Error).message);
      if (parsed.kind === 'invalid_asset_type') {
        const message = `Unknown asset_type '${slug}'`;
        return new ValidationError(message, [{ path: ['asset_type'], code: 'invalid_asset_type', message }]);
      }
    } catch {
      // Keep unrelated errors intact if their message is not typed JSON.
    }
  }
  return error;
}

async function resolveRestAssetType(knex: Knex, tenant: string, slug: string) {
  try {
    return await resolveWritableAssetType(knex, tenant, slug);
  } catch (error) {
    throw mapInvalidAssetTypeError(error, slug);
  }
}

async function resolveRestAttributeSchema(
  knex: Knex,
  tenant: string,
  input: { nextAssetType?: string; storedAssetType?: string; attributesProvided: boolean }
) {
  try {
    return await resolveAttributeSchemaForWrite(knex, tenant, input);
  } catch (error) {
    throw mapInvalidAssetTypeError(error, input.nextAssetType ?? input.storedAssetType ?? '');
  }
}

function scopedTable<Row extends object = Record<string, any>>(
  conn: Knex | Knex.Transaction,
  tenant: string,
  tableExpression: string
): Knex.QueryBuilder<any, any> {
  return tenantDb(conn, tenant).table<Row>(tableExpression) as Knex.QueryBuilder<any, any>;
}

export class AssetService extends BaseService<any> {
  constructor() {
    super({
      tableName: 'assets',
      primaryKey: 'asset_id',
      tenantColumn: 'tenant',
      softDelete: true,
      auditFields: {
        createdBy: 'created_by',
        updatedBy: 'updated_by',
        createdAt: 'created_at',
        updatedAt: 'updated_at'
      },
      searchableFields: ['asset_tag', 'name', 'serial_number', 'location', 'manufacturer', 'model'],
      defaultSort: 'created_at',
      defaultOrder: 'desc'
    });
  }

  /**
   * `search` across `searchableFields`. This override never reaches
   * BaseService.applyFilters, which is the only other consumer of that option,
   * so the free-text box on the REST/mobile asset list is applied here.
   */
  private applySearch(query: Knex.QueryBuilder<any, any>, search: string): void {
    if (this.searchableFields.length === 0) return;
    const fields = this.searchableFields;
    const table = this.tableName;
    query.where((subQuery) => {
      fields.forEach((field, index) => {
        if (index === 0) {
          subQuery.whereILike(`${table}.${field}`, `%${search}%`);
        } else {
          subQuery.orWhereILike(`${table}.${field}`, `%${search}%`);
        }
      });
    });
  }

  /**
   * Range keys the asset list accepts: the common created_ and updated_ keys
   * plus the purchase-date and warranty windows. Any other `_from`/`_to` key is
   * rejected by `applyRangeFilters`.
   */
  protected rangeFilterColumns(): Record<string, string> {
    return {
      ...super.rangeFilterColumns(),
      created_from: `${this.tableName}.created_at`,
      created_to: `${this.tableName}.created_at`,
      updated_from: `${this.tableName}.updated_at`,
      updated_to: `${this.tableName}.updated_at`,
      purchase_date_from: `${this.tableName}.purchase_date`,
      purchase_date_to: `${this.tableName}.purchase_date`,
      warranty_end_from: `${this.tableName}.warranty_end_date`,
      warranty_end_to: `${this.tableName}.warranty_end_date`,
    };
  }

  async list(options: ListOptions, context: ServiceContext, filters?: AssetFilterData): Promise<ListResult<any>> {
    const knex = await this.getDbForContext(context);
    const applyReadScope = await this.resolveAssetReadScope(knex, context);
    const closedFields = applyReadScope.closedFields;
    const columns = await assetColumnsOpenTo(knex, closedFields, this.tableName) ?? [`${this.tableName}.*`];
    const query = scopedTable(knex, context.tenant, this.tableName);
    applyReadScope(query);

    // Apply filters through the policy guard: a filter over a column the caller's redactions hide matches nothing.
    // LEVERAGE: pattern filter-key-to-response-field — see ProjectService.list / TicketService.TICKET_FILTER_RESPONSE_FIELD.
    const guard = await createPredicateGuard(knex, context, 'asset');
    const T = this.tableName;
    if (filters) {
      if (filters.search) {
        guard.search(query, this.searchableFields.map((field) => `${T}.${field}`), String(filters.search));
      }
      // Common and asset-specific ranges use the same guard as scalar filters. The count query is cloned below
      // after all predicates have been composed, so it observes the same fail-closed range decisions.
      this.applyRangeFilters(query, filters, undefined, (q, column, operator, value) => {
        guard.filter(q, column, (builder, readableColumn) => {
          if (operator === '>=') builder.where(readableColumn, '>=', value as any);
          else builder.where(readableColumn, '<=', value as any);
        });
      });
      if (filters.asset_tag) {
        guard.filter(query, `${T}.asset_tag`, (q, c) => { q.where(c, 'ilike', `%${filters.asset_tag}%`); });
      }
      if (filters.name) {
        guard.filter(query, `${T}.name`, (q, c) => { q.where(c, 'ilike', `%${filters.name}%`); });
      }
      if (filters.client_id) {
        guard.filter(query, `${T}.client_id`, (q, c) => { q.where(c, filters.client_id); });
      }
      if (filters.location_id) {
        guard.filter(query, `${T}.location_id`, (q, c) => { q.where(c, filters.location_id); });
      }
      if (filters.contact_name_id) {
        guard.filter(query, `${T}.contact_name_id`, (q, c) => { q.where(c, filters.contact_name_id); });
      }
      if (filters.manufacturer) {
        guard.filter(query, `${T}.manufacturer`, (q, c) => { q.where(c, 'ilike', `%${filters.manufacturer}%`); });
      }
      if (filters.model) {
        guard.filter(query, `${T}.model`, (q, c) => { q.where(c, 'ilike', `%${filters.model}%`); });
      }
      if (filters.vendor_id) {
        guard.filter(query, `${T}.vendor_id`, (q, c) => { q.where(c, filters.vendor_id); });
      }
      // Filtering on a closed field would disclose it by inference, so the filter is not applied.
      if (filters.billing_profile_id && !closedFields.includes('billing_profile_id')) {
        guard.filter(query, `${T}.billing_profile_id`, (q, c) => { q.where(c, filters.billing_profile_id); });
      }
      if (filters.asset_type) {
        guard.filter(query, `${T}.asset_type`, (q, c) => { q.where(c, filters.asset_type); });
      }
      if (filters.status) {
        guard.filter(query, `${T}.status`, (q, c) => { q.where(c, filters.status); });
      }
      if (filters.location) {
        guard.filter(query, `${T}.location`, (q, c) => { q.where(c, 'ilike', `%${filters.location}%`); });
      }
      if (filters.client_name) {
        tenantDb(knex, context.tenant).tenantJoin(query, 'clients', 'assets.client_id', 'clients.client_id');
        guard.filter(query, 'clients.client_name', (q, c) => { q.where(c, 'ilike', `%${filters.client_name}%`); });
      }
      if (filters.has_warranty !== undefined) {
        guard.filter(query, `${T}.warranty_end_date`, (q, c) => {
          if (filters.has_warranty) q.whereNotNull(c); else q.whereNull(c);
        });
      }
      if (filters.warranty_expired !== undefined) {
        guard.filter(query, `${T}.warranty_end_date`, (q, c) => {
          if (filters.warranty_expired) {
            q.where(c, '<', new Date());
          } else {
            q.where(function() {
              this.where(c, '>=', new Date()).orWhereNull(c);
            });
          }
        });
      }
    }

    const countQuery = query.clone().clearSelect().clearOrder();

    // Add joins for additional data
    tenantDb(knex, context.tenant).tenantJoin(query, 'clients', 'assets.client_id', 'clients.client_id', {
      type: 'left',
    });
    tenantDb(knex, context.tenant).tenantJoin(query, 'vendors', 'assets.vendor_id', 'vendors.vendor_id', {
      type: 'left',
    });
    query
      .select(
        ...columns,
        'clients.client_name',
        'vendors.vendor_name',
        knex.raw(`
          CASE
            WHEN ${this.tableName}.warranty_end_date IS NULL THEN 'no_warranty'
            WHEN ${this.tableName}.warranty_end_date < NOW() THEN 'expired'
            WHEN ${this.tableName}.warranty_end_date < NOW() + INTERVAL '30 days' THEN 'expiring_soon'
            ELSE 'active'
          END as warranty_status
        `)
      );

    // Apply pagination
    const page = options.page || 1;
    const limit = options.limit || 25;
    const offset = (page - 1) * limit;

    query.limit(limit).offset(offset);

    // Apply sorting
    // Ordering by a closed field would disclose its ranking, so it falls back to the default order.
    const sortField = options.sort && !closedFields.includes(options.sort) ? options.sort : 'created_at';
    const sortOrder = options.order || 'desc';
    query.orderBy(sortField, sortOrder);

    const [data, [{ count }]] = await Promise.all([
      query,
      countQuery.count('* as count')
    ]);

    const identityByAsset = await hydrateAssetIdentityDetails(knex, context.tenant, data, {
      authUser: this.toAssetAuthUser(context),
      closedFields,
    });
    const hydratedData = data.map((row: any) => ({
      ...row,
      ...(identityByAsset.get(row.asset_id) ?? {}),
    }));

    return {
      data: hydratedData,
      total: parseInt(count as string)
    };
  }

  private toAssetAuthUser(context: ServiceContext): AssetAuthUser | null {
    const requestUser = context.user as (AssetAuthUser & { clientId?: string | null }) | undefined;
    if (!requestUser?.user_id) return null;
    return {
      user_id: requestUser.user_id,
      user_type: requestUser.user_type === 'client' ? 'client' : requestUser.user_type === 'service' ? 'service' : 'internal',
      clientId: requestUser.clientId,
      apiKeyId: context.apiKeyId ?? null,
      roles: requestUser.roles,
    };
  }

  async getById(id: string, context: ServiceContext): Promise<any | null> {
    const knex = await this.getDbForContext(context);
    return withTransaction(knex, async (trx) => {
      const closedFields = await this.closedFieldsFor(trx, context);
      const columns = await assetColumnsOpenTo(trx, closedFields, this.tableName) ?? [`${this.tableName}.*`];
      const query = scopedTable(trx, context.tenant, this.tableName)
        .where({ [`${this.tableName}.${this.primaryKey}`]: id });
      tenantDb(trx, context.tenant).tenantJoin(query, 'clients', 'assets.client_id', 'clients.client_id', { type: 'left' });
      tenantDb(trx, context.tenant).tenantJoin(query, 'vendors', 'assets.vendor_id', 'vendors.vendor_id', { type: 'left' });
      tenantDb(trx, context.tenant).tenantJoin(query, 'contacts', 'assets.contact_name_id', 'contacts.contact_name_id', { type: 'left' });

      const asset = await query.select(
        ...columns,
        'clients.client_name',
        'vendors.vendor_name',
        'contacts.full_name as contact_name',
        trx.raw(`
          CASE
            WHEN ${this.tableName}.warranty_end_date IS NULL THEN 'no_warranty'
            WHEN ${this.tableName}.warranty_end_date < NOW() THEN 'expired'
            WHEN ${this.tableName}.warranty_end_date < NOW() + INTERVAL '30 days' THEN 'expiring_soon'
            ELSE 'active'
          END as warranty_status
        `)
      )
      .first();

      if (!asset) return null;

      const groupUser = this.toAssetAuthUser(context);
      asset.group = groupUser
        ? await getAuthorizedAssetGroupSummary(trx, context.tenant, groupUser, id)
        : null;
      const identityByAsset = await hydrateAssetIdentityDetails(trx, context.tenant, [asset], {
        authUser: groupUser,
        closedFields,
      });
      Object.assign(asset, identityByAsset.get(asset.asset_id) ?? {});
      return asset;
    });
  }

  /**
   * The record context the authorization kernel evaluates for an asset read.
   * Mirrors `resolveAssetAuthorizationRecords` in the assets package (assignees
   * and teams come from asset_associations). Tenant-scoped: another tenant's id
   * resolves to null.
   */
  async getAuthorizationRecord(id: string, context: ServiceContext): Promise<Record<string, any> | null> {
    const knex = await this.getDbForContext(context);
    return this.loadAuthorizationRecord(knex, context.tenant, id);
  }

  private async loadAuthorizationRecord(
    knex: Knex | Knex.Transaction,
    tenant: string,
    id: string,
    lock = false,
  ): Promise<Record<string, any> | null> {
    const assetQuery = scopedTable(knex, tenant, this.tableName)
      .where({ asset_id: id })
      .select('asset_id', 'client_id');
    const asset = await (lock ? assetQuery.forUpdate() : assetQuery).first();
    if (!asset) return null;

    const associations: Array<{ entity_type: string; entity_id: string }> = await scopedTable(
      knex,
      tenant,
      'asset_associations',
    )
      .where({ asset_id: id })
      .orderByRaw('created_at ASC NULLS LAST')
      .orderBy('entity_id', 'asc')
      .select('entity_type', 'entity_id');

    const assignedUserIds = associations.filter((a) => a.entity_type === 'user').map((a) => a.entity_id);
    const teamIds = associations.filter((a) => a.entity_type === 'team').map((a) => a.entity_id);
    return {
      id: asset.asset_id,
      ownerUserId: assignedUserIds[0] ?? null,
      assignedUserIds,
      clientId: asset.client_id ?? null,
      teamIds,
    };
  }

  /**
   * Inside the write transaction: lock the asset row and require an `update` kernel decision on it.
   * A missing and a refused asset answer the same 404.
   */
  private async authorizeAssetUpdateInTransaction(
    trx: Knex.Transaction,
    context: ServiceContext,
    assetId: string,
  ): Promise<void> {
    const record = await this.loadAuthorizationRecord(trx, context.tenant, assetId, true);
    // Like the ticket and document checks below, a write with no loaded principal is refused rather than crashing.
    const allowed = record && context.user && await authorizeApiResource({
      knex: trx,
      tenant: context.tenant,
      user: context.user,
      apiKeyId: context.apiKeyId,
      resource: 'asset',
      action: 'update',
      recordContext: record as any,
    });
    if (!allowed) throw new NotFoundError('Asset not found');
  }

  /**
   * Inside the write transaction: lock the ticket row and require an `update` decision from the shared ticket
   * record authorization. A missing and a refused ticket answer the same 404, so the response does not reveal
   * whether a ticket exists.
   */
  private async authorizeTicketUpdateInTransaction(
    trx: Knex.Transaction,
    context: ServiceContext,
    ticketId: string,
  ): Promise<void> {
    const ticketRow = UUID_PATTERN.test(ticketId)
      ? await scopedTable(trx, context.tenant, 'tickets')
        .where({ ticket_id: ticketId })
        .forUpdate()
        .first(
          'ticket_id', 'assigned_to', 'entered_by', 'client_id', 'board_id',
          'assigned_team_id', 'contact_name_id', 'contact_group_id', 'billing_profile_id', 'attributes',
        )
      : undefined;
    if (!ticketRow || !context.user) throw new NotFoundError('Ticket not found');
    try {
      await authorizeTicketRecordAccess({
        trx,
        tenant: context.tenant,
        // createTicketAuthorizationContext reads the key id snake_case to load the key's bundle rules.
        user: { ...context.user, api_key_id: context.apiKeyId ?? context.user.api_key_id ?? null },
        ticketId,
        action: 'update',
        ticketRow,
      });
    } catch (error) {
      if (error instanceof Error && error.message.startsWith('Permission denied')) {
        throw new NotFoundError('Ticket not found');
      }
      throw error;
    }
  }

  /**
   * Inside the write transaction: lock the document row and require the shared document update decision
   * (coarse document:update plus the per-record document policy). Missing and refused answer the same 404.
   */
  private async authorizeDocumentUpdateInTransaction(
    trx: Knex.Transaction,
    context: ServiceContext,
    documentId: string,
  ): Promise<void> {
    const document = UUID_PATTERN.test(documentId)
      ? await scopedTable(trx, context.tenant, 'documents')
        .where({ document_id: documentId })
        .forUpdate()
        .first('document_id')
      : undefined;
    const allowed = document && context.user && await assertAuthorizedAssociationTarget(
      trx, context.tenant, context.user, 'document', documentId, 'update',
    );
    if (!allowed) throw new NotFoundError('Document not found');
  }

  async getWithDetails(id: string, context: ServiceContext): Promise<any | null> {
    const asset = await this.getById(id, context);
    if (!asset) return null;

    // The auxiliary sub-objects are best-effort: a failing join (some carry
    // legacy schema drift) must degrade to empty, never 500 the whole asset.
    const settle = async <T>(work: Promise<T>, fallback: T): Promise<T> => {
      try {
        return await work;
      } catch (error) {
        console.error(`[AssetService.getWithDetails] sub-query failed for asset ${id}:`, error);
        return fallback;
      }
    };

    const [client, extensionData, relationships, documents, maintenanceSchedules] = await Promise.all([
      settle(this.getAssetClient(asset.client_id, context), null),
      settle(this.getAssetExtensionData(id, asset.asset_type, context), null),
      settle(this.getAssetRelationships(id, context), [] as any[]),
      settle(this.getAssetDocuments(id, context), [] as any[]),
      settle(this.getMaintenanceSchedules(id, context), [] as any[]),
    ]);

    return {
      ...asset,
      client,
      extension_data: extensionData,
      relationships,
      documents,
      maintenance_schedules: maintenanceSchedules
    };
  }

  async create(
    data: CreateAssetWithExtensionData,
    context: ServiceContext,
    authorize?: (trx: Knex.Transaction, clientId: string) => Promise<void>,
  ): Promise<any> {
    // LEVERAGE: friction rest-asset-write-path — converge REST writes with createAssetRecord/updateAssetRecord for shared history and workflow behavior.
    const { extension_data, attributes, asset_number_reservation_id: reservationId, ...assetData } = data;
    const knex = await this.getDbForContext(context);

    const typeEntry = await resolveRestAssetType(knex, context.tenant, assetData.asset_type);
    const issues = validateAttributesForWrite(typeEntry, attributes, 'create');
    if (issues.length) throw new ValidationError('Invalid asset attributes', validationDetails(issues));
    const extensionData = hasExtensionData(extension_data)
      ? validateExtensionData(assetData.asset_type, extension_data)
      : undefined;

    if (assetData.location_id) {
      await this.assertLocationBelongsToClient(knex, context.tenant, assetData.client_id, assetData.location_id);
    }
    if (assetData.contact_name_id) {
      await this.assertContactBelongsToClient(knex, context.tenant, assetData.client_id, assetData.contact_name_id);
    }
    if (assetData.vendor_id) {
      await this.assertVendorExists(knex, context.tenant, assetData.vendor_id);
    }
    await this.assertValidStatus(knex, context.tenant, assetData.status);
    if (assetData.billing_profile_id) {
      await this.assertBillingProfile(knex, context.tenant, assetData.client_id, assetData.billing_profile_id);
    }
    if (assetData.purchase_cost !== undefined && assetData.purchase_cost !== null && !assetData.purchase_cost_currency) {
      assetData.purchase_cost_currency = await this.resolveTenantCurrency(knex, context.tenant);
    }

    // FR-C3: the assignee is applied through setAssetAssignee (source `api`)
    // so the open asset_assignments row is written with it.
    const { contact_name_id: requestedContactId, ...assetColumns } = assetData as Record<string, any>;

    const assetRecord = {
      ...assetColumns,
      contact_name_id: null,
      ...(attributes !== undefined ? { attributes: serializeAttributesForInsert(attributes) } : {}),
      tenant: context.tenant,
      created_at: new Date(),
      updated_at: new Date()
    };

    // One transaction: a rejected assignee must not leave an asset behind
    // without the contact the caller asked for, and a failed extension write
    // must not leave a committed asset with no extension row.
    const asset = await withTransaction(knex, async (trx) => {
      await authorize?.(trx, assetColumns.client_id);
      const identity = await prepareAssetIdentity(trx, {
        tenant: context.tenant,
        clientId: assetColumns.client_id,
        assetTag: assetColumns.asset_tag,
        reservationId,
        authorizeReservation: authorize && (clientId => authorize(trx, clientId)),
      });
      const [created] = await scopedTable(trx, context.tenant, this.tableName)
        .insert({ ...assetRecord, ...identity })
        .returning('*');

      if (requestedContactId) {
        await this.applyAssignee(trx, context, created.asset_id, requestedContactId);
      }

      if (extensionData) {
        await this.upsertExtensionData(created.asset_id, created.asset_type, extensionData, context, trx);
      }
      return created;
    });

    // Publish event
    await publishWorkflowEvent({
      eventType: 'ASSET_CREATED',
      payload: buildAssetCreatedPayload({
        assetId: asset.asset_id,
        clientId: asset.client_id || undefined,
        createdByUserId: context.userId,
        createdAt: asset.created_at,
        assetType: asset.asset_type,
        serialNumber: asset.serial_number,
      }),
      ctx: {
        tenantId: context.tenant,
        occurredAt: asset.created_at,
        actor: { actorType: 'USER', actorUserId: context.userId },
      },
    });

    return this.getWithDetails(asset.asset_id, context);
  }

  async update(
    id: string,
    data: UpdateAssetData,
    context: ServiceContext,
    authorize?: (trx: Knex.Transaction, current: AuthorizationRecord, proposed?: Partial<AuthorizationRecord>) => Promise<void>,
  ): Promise<any> {
    // LEVERAGE: friction rest-asset-write-path — converge REST writes with createAssetRecord/updateAssetRecord for shared history and workflow behavior.
    const knex = await this.getDbForContext(context);
    const updateData: Record<string, unknown> = { ...data };
    const attributes = data.attributes as Record<string, unknown> | undefined;
    const extensionInput = data.extension_data;
    delete updateData.attributes;
    delete updateData.extension_data;

    const needsCurrent =
      data.location_id !== undefined ||
      data.contact_name_id !== undefined ||
      data.status !== undefined ||
      data.client_id !== undefined;
    const needsAssetContext =
      needsCurrent || data.attributes !== undefined || data.asset_type !== undefined || hasExtensionData(extensionInput);

    const current = needsAssetContext
      ? await scopedTable(knex, context.tenant, this.tableName)
          .where({ [this.primaryKey]: id })
          .first('client_id', 'location_id', 'contact_name_id', 'asset_type', 'status', 'billing_profile_id')
      : null;

    if (needsAssetContext && !current) {
      throw new NotFoundError('Asset not found');
    }

    if (needsAssetContext) {
      const entry = await resolveRestAttributeSchema(knex, context.tenant, {
        nextAssetType: data.asset_type,
        storedAssetType: current!.asset_type,
        attributesProvided: attributes !== undefined,
      });
      const issues = attributes !== undefined ? validateAttributesForWrite(entry, attributes, 'merge') : [];
      if (issues.length) throw new ValidationError('Invalid asset attributes', validationDetails(issues));
      if (attributes !== undefined) updateData.attributes = attributesMergeExpression(knex, attributes);
    }

    const effectiveAssetType = data.asset_type ?? current?.asset_type;
    const extensionData = hasExtensionData(extensionInput)
      ? validateExtensionData(effectiveAssetType, extensionInput)
      : undefined;

    if (data.location_id) {
      const clientId = data.client_id || current?.client_id;
      if (!clientId) {
        throw new NotFoundError('Asset not found');
      }
      await this.assertLocationBelongsToClient(knex, context.tenant, clientId, data.location_id);
    } else if (
      data.client_id &&
      current?.client_id &&
      data.client_id !== current.client_id &&
      current.location_id &&
      data.location_id === undefined
    ) {
      // Client changed without an explicit new location — clear the stale link
      // so the asset doesn't keep pointing at the previous client's location.
      updateData.location_id = null;
    }

    if (data.contact_name_id) {
      const clientId = data.client_id || current?.client_id;
      if (!clientId) {
        throw new NotFoundError('Asset not found');
      }
      await this.assertContactBelongsToClient(knex, context.tenant, clientId, data.contact_name_id);
    } else if (
      data.client_id &&
      current?.client_id &&
      data.client_id !== current.client_id &&
      current.contact_name_id &&
      data.contact_name_id === undefined
    ) {
      // Client changed without an explicit new assignee — the old contact
      // belongs to the previous client, so clear it.
      updateData.contact_name_id = null;
    }

    if (data.vendor_id) {
      await this.assertVendorExists(knex, context.tenant, data.vendor_id);
    }
    if (data.status !== undefined) {
      await this.assertValidStatus(knex, context.tenant, data.status, current?.status);
    }
    if (data.billing_profile_id) {
      const clientId = data.client_id || current?.client_id;
      if (!clientId) throw new NotFoundError('Asset not found');
      await this.assertBillingProfile(knex, context.tenant, clientId, data.billing_profile_id);
    } else if (
      data.client_id &&
      current?.client_id &&
      data.client_id !== current.client_id &&
      data.billing_profile_id === undefined
    ) {
      // FR-F1: a profile belongs to one client, so the move clears it.
      updateData.billing_profile_id = null;
    }
    if (data.purchase_cost !== undefined) {
      if (data.purchase_cost === null) {
        updateData.purchase_cost_currency = null;
      } else if (!data.purchase_cost_currency) {
        updateData.purchase_cost_currency = await this.resolveTenantCurrency(knex, context.tenant);
      }
    }

    // FR-C3: the assignee leaves the column patch and goes through the helper.
    const assigneeProvided = Object.prototype.hasOwnProperty.call(updateData, 'contact_name_id');
    const nextContactId = assigneeProvided ? (updateData.contact_name_id as string | null) : undefined;
    delete updateData.contact_name_id;

    updateData.updated_at = new Date();

    const before = await scopedTable(knex, context.tenant, this.tableName)
      .where({ [this.primaryKey]: id })
      .first();

    // One transaction for the columns, the group removal, the assignee and the
    // extension row: separately, a failed assignment left the client move
    // committed without its FR-E5 group removal (or the other way round), and a
    // failed extension write left the rest of the same PUT committed.
    const after = await withTransaction(knex, async (trx) => {
      if (authorize) {
        const currentRecord = await this.loadAuthorizationRecord(trx, context.tenant, id, true);
        if (!currentRecord) throw new NotFoundError('Asset not found');
        await authorize(trx, currentRecord, data.client_id === undefined ? undefined : { clientId: data.client_id });
      }
      if (Object.prototype.hasOwnProperty.call(updateData, 'asset_tag')) {
        const physicalTag = String(updateData.asset_tag ?? '');
        const normalizedTag = normalizeAssetTag(physicalTag);
        updateData.asset_tag_normalized = normalizedTag || null;
        if (normalizedTag !== normalizeAssetTag(String(before?.asset_tag ?? ''))) {
          updateData.asset_tag_legacy_exempt = false;
          updateData.asset_tag_managed = await assetTagClaimsRequired(trx, context.tenant);
          await claimAssetTag(trx, { tenant: context.tenant, assetTag: physicalTag, ownerKind: 'asset', ownerId: id });
        }
      }
      const [updated] = await scopedTable(trx, context.tenant, this.tableName)
        .where({ [this.primaryKey]: id })
        .update(updateData)
        .returning('*');

      if (!updated) {
        throw new NotFoundError('Asset not found');
      }

      if (
        data.client_id &&
        current?.client_id &&
        data.client_id !== current.client_id
      ) {
        // FR-E5: the group belongs to the old client.
        await removeAssetFromAnyGroup(trx, context.tenant, id, { actorUserId: context.userId });
      }

      if (nextContactId !== undefined) {
        await this.applyAssignee(trx, context, id, nextContactId);
      }

      if (extensionData) {
        // A retype moves the extension row to the new type's table; the old
        // one goes with the type it belonged to.
        if (data.asset_type && current?.asset_type && data.asset_type !== current.asset_type) {
          await this.deleteExtensionData(id, current.asset_type, context, trx);
        }
        await this.upsertExtensionData(id, effectiveAssetType, extensionData, context, trx);
      }

      return updated;
    });

    // Publish event
    const resolvedClientId =
      (typeof (after as any)?.client_id === 'string' && (after as any).client_id)
      || (typeof (before as any)?.client_id === 'string' && (before as any).client_id)
      || undefined;
    const updatePayload = buildAssetUpdatedPayload({
      assetId: id,
      ...(resolvedClientId ? { clientId: resolvedClientId } : {}),
      before: (before ?? {}) as Record<string, unknown>,
      after: after as Record<string, unknown>,
      updatedPaths: Object.keys(updateData).filter((key) => key !== 'updated_at'),
      updatedByUserId: context.userId,
      updatedAt: updateData.updated_at as Date,
    });
    if (updatePayload.updatedFields || updatePayload.changes) {
      await publishWorkflowEvent({
        eventType: 'ASSET_UPDATED',
        payload: updatePayload,
        ctx: {
          tenantId: context.tenant,
          occurredAt: updateData.updated_at as Date,
          actor: { actorType: 'USER', actorUserId: context.userId },
        },
      });
    }

    const asset = await this.getById(id, context);
    if (!asset) {
      throw new NotFoundError('Asset not found');
    }

    return asset;
  }

  private async assertLocationBelongsToClient(
    knex: Knex,
    tenant: string,
    clientId: string,
    locationId: string
  ): Promise<void> {
    const location = await scopedTable(knex, tenant, 'client_locations')
      .where({
        client_id: clientId,
        location_id: locationId,
        is_active: true,
      })
      .first('location_id');

    if (!location) {
      throw new ValidationError('Selected location is not available for this client');
    }
  }

  private async assertContactBelongsToClient(
    knex: Knex,
    tenant: string,
    clientId: string,
    contactNameId: string
  ): Promise<void> {
    const contact = await scopedTable(knex, tenant, 'contacts')
      .where({
        client_id: clientId,
        contact_name_id: contactNameId,
      })
      .whereNot({ contact_kind: 'shared_mailbox' })
      .first('contact_name_id');

    if (!contact) {
      throw new ValidationError('Selected contact is not available for this client');
    }
  }

  /**
   * FR-C3 / T099: REST writes record their assignment with source `api`, and a
   * shared-workspace member is rejected as a 400 rather than a 500.
   */
  private async applyAssignee(
    trx: Knex.Transaction,
    context: ServiceContext,
    assetId: string,
    contactId: string | null
  ): Promise<void> {
    try {
      await setAssetAssignee(trx, context.tenant, assetId, contactId, {
        actorUserId: context.userId,
        source: 'api',
      });
    } catch (error) {
      if (isAssetAssigneeError(error)) {
        throw new ValidationError(error.message, { contact_name_id: [error.message] });
      }
      throw error;
    }
  }

  /**
   * FR-B3: `status` must be an active tenant asset_statuses slug. An archived
   * status is accepted only when it is the value already stored.
   */
  private async assertValidStatus(
    knex: Knex,
    tenant: string,
    status: string | undefined,
    storedStatus?: string | null
  ): Promise<void> {
    if (status === undefined) return;
    const result = await validateAssetStatusSlug(knex, tenant, status, storedStatus);
    if (!result.ok) {
      const { error } = result as Extract<typeof result, { ok: false }>;
      throw new ValidationError(error.message, { status: [error.message] });
    }
  }

  /** FR-F1: the profile must belong to the row's client and be active. */
  private async assertBillingProfile(
    knex: Knex,
    tenant: string,
    clientId: string,
    billingProfileId: string
  ): Promise<void> {
    try {
      await assertBillingProfileForClient(knex, tenant, clientId, billingProfileId);
    } catch (error) {
      throw new ValidationError(
        error instanceof Error ? error.message : 'Selected billing profile is not available for this client',
        { billing_profile_id: ['Selected billing profile is not available for this client'] }
      );
    }
  }

  /** Suppliers come from the inventory `vendors` table (FR-A1). */
  private async assertVendorExists(knex: Knex, tenant: string, vendorId: string): Promise<void> {
    const vendor = await scopedTable(knex, tenant, 'vendors')
      .where({ vendor_id: vendorId })
      .first('vendor_id');

    if (!vendor) {
      throw new ValidationError('Selected vendor is not available');
    }
  }

  private async resolveTenantCurrency(knex: Knex, tenant: string): Promise<string> {
    const settings = await scopedTable(knex, tenant, 'default_billing_settings')
      .first('default_currency_code');
    return (settings?.default_currency_code as string | undefined) || 'USD';
  }

  /** Tenant default currency, read through the tenant-scoped query builder. */
  async getTenantDefaultCurrency(context: ServiceContext): Promise<string> {
    const knex = await this.getDbForContext(context);
    return this.resolveTenantCurrency(knex, context.tenant);
  }

  /**
   * Asset value is never summed across currencies: amounts are grouped by purchase_cost_currency (a missing
   * currency takes the tenant default). The single total is only reported when one currency is in play.
   * Shared by the projection and SQL statistics paths so both return the same shape.
   */
  private summarizeAssetValue(
    entries: Array<{ currency: string | null | undefined; amount: number }>,
    tenantCurrency: string | undefined,
  ): Record<string, any> {
    const byCurrency: Record<string, number> = {};
    for (const { currency, amount } of entries) {
      const code = currency || tenantCurrency;
      // Without a currency to file the amount under, any figure would be partial: omit rather than guess.
      if (!code) return {};
      byCurrency[code] = (byCurrency[code] ?? 0) + amount;
    }
    const codes = Object.keys(byCurrency);
    if (codes.length > 1) return { asset_value_by_currency: byCurrency };
    const totalCurrency = codes[0] ?? tenantCurrency;
    return {
      asset_value_by_currency: byCurrency,
      ...(totalCurrency
        ? { total_asset_value: byCurrency[totalCurrency] ?? 0, total_asset_value_currency: totalCurrency }
        : {}),
    };
  }

  private async assertAssetExists(
    knex: Knex | Knex.Transaction,
    tenant: string,
    assetId: string,
    message = 'Asset not found'
  ): Promise<void> {
    const asset = await scopedTable(knex, tenant, this.tableName)
      .where({ [this.primaryKey]: assetId })
      .first(this.primaryKey);

    if (!asset) {
      throw new NotFoundError(message);
    }
  }

  private async assertUserExists(
    knex: Knex | Knex.Transaction,
    tenant: string,
    userId: string,
    message: string
  ): Promise<void> {
    const user = await scopedTable(knex, tenant, 'users')
      .where({ user_id: userId })
      .first('user_id');

    if (!user) {
      throw new NotFoundError(message);
    }
  }

  private async assertMaintenanceScheduleForAsset(
    knex: Knex | Knex.Transaction,
    tenant: string,
    scheduleId: string,
    assetId: string
  ): Promise<void> {
    const schedule = await scopedTable(knex, tenant, 'asset_maintenance_schedules')
      .where({ schedule_id: scheduleId })
      .first('schedule_id', 'asset_id');

    if (!schedule) {
      throw new NotFoundError('Maintenance schedule not found');
    }

    if (schedule.asset_id !== assetId) {
      throw new ValidationError('Maintenance schedule does not belong to this asset');
    }
  }

  async delete(id: string, context: ServiceContext): Promise<void> {
    // Get asset type for cleanup
    const asset = await this.getById(id, context);
    if (!asset) {
      throw new NotFoundError('Asset not found');
    }

    // Delete extension data
    await this.deleteExtensionData(id, asset.asset_type, context);

    const knex = await this.getDbForContext(context);

    // Delete external entity mapping (e.g., NinjaOne device mapping)
    await scopedTable(knex, context.tenant, 'tenant_external_entity_mappings')
      .where({ alga_entity_type: 'asset', alga_entity_id: id })
      .del();

    // Delete main asset record (cascade will handle relationships, documents, etc.)
    await scopedTable(knex, context.tenant, this.tableName)
      .where({ [this.primaryKey]: id })
      .del();

    // Publish event
    await publishEvent({
      eventType: 'ASSET_DELETED',
      payload: {
        tenantId: context.tenant,
        assetId: id,
        ...(typeof asset.client_id === 'string' && asset.client_id.length > 0 ? { clientId: asset.client_id } : {}),
        userId: context.userId,
        timestamp: new Date().toISOString()
      }
    });
  }

  // Extension data management
  async getAssetExtensionData(assetId: string, assetType: string, context: ServiceContext): Promise<any | null> {
    const tableName = this.getExtensionTableName(assetType);
    if (!tableName) return null;

    const knex = await this.getDbForContext(context);
    return scopedTable(knex, context.tenant, tableName)
      .where({ asset_id: assetId })
      .first();
  }

  /**
   * Every array-shaped extension column is `jsonb`, but node-pg renders a bare
   * JS array as an array literal, which Postgres rejects with 22P02 for a json
   * column. Mirrors encodeExtensionJsonArrays in the internal asset actions.
   */
  private encodeExtensionJsonArrays(fields: Record<string, unknown>): Record<string, unknown> {
    const encoded: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(fields)) {
      encoded[key] = Array.isArray(value) ? JSON.stringify(value) : value;
    }
    return encoded;
  }

  async upsertExtensionData(
    assetId: string,
    assetType: string,
    data: any,
    context: ServiceContext,
    trx?: Knex
  ): Promise<void> {
    const tableName = this.getExtensionTableName(assetType);
    if (!tableName) return;

    // The extension tables carry no created_at/updated_at columns, and
    // tenant/asset_id are the Citus partition key + PK, so they cannot appear
    // in an UPDATE SET clause.
    const { tenant: _tenant, asset_id: _assetId, ...rest } = (data ?? {}) as Record<string, unknown>;
    const extensionFields = this.encodeExtensionJsonArrays(rest);

    const conn = trx ?? (await this.getDbForContext(context));
    const existing = await scopedTable(conn, context.tenant, tableName)
      .where({ asset_id: assetId })
      .first();

    if (existing) {
      if (Object.keys(extensionFields).length === 0) return;
      await scopedTable(conn, context.tenant, tableName)
        .where({ asset_id: assetId })
        .update(extensionFields);
    } else {
      await scopedTable(conn, context.tenant, tableName)
        .insert({ tenant: context.tenant, asset_id: assetId, ...extensionFields });
    }
  }

  async deleteExtensionData(
    assetId: string,
    assetType: string,
    context: ServiceContext,
    trx?: Knex
  ): Promise<void> {
    const tableName = this.getExtensionTableName(assetType);
    if (!tableName) return;

    const conn = trx ?? (await this.getDbForContext(context));
    await scopedTable(conn, context.tenant, tableName)
      .where({ asset_id: assetId })
      .del();
  }

  // Asset relationships. The table is directional (parent_asset_id/
  // child_asset_id); "relationships of X" are rows where X is on either side,
  // and the related asset is the other end. Resolved without a self-alias join.
  async getAssetRelationships(assetId: string, context: ServiceContext): Promise<any[]> {
    const knex = await this.getDbForContext(context);
    const rows = await scopedTable(knex, context.tenant, 'asset_relationships')
      .where((builder) => builder
        .where('parent_asset_id', assetId)
        .orWhere('child_asset_id', assetId))
      .select('*');
    if (rows.length === 0) return [];

    const relatedId = (row: any): string => (row.parent_asset_id === assetId ? row.child_asset_id : row.parent_asset_id);
    const relatedIds: string[] = [...new Set((rows as any[]).map(relatedId))];
    if (relatedIds.length === 0) return [];
    const relatedQuery = scopedTable(knex, context.tenant, 'assets').whereIn('asset_id', relatedIds);
    (await this.resolveAssetReadScope(knex, context))(relatedQuery);
    const related = await relatedQuery
      .select('asset_id', 'asset_tag', 'name', 'asset_type', 'status');
    const byId = new Map((related as any[]).map((asset) => [asset.asset_id, asset]));

    // Drop relationship rows before mapping: otherwise the relationship's own
    // IDs and type disclose the denied endpoint even when related fields are null.
    return rows.filter((row: any) => byId.has(relatedId(row))).map((row: any) => {
      const other: any = byId.get(relatedId(row));
      return {
        ...row,
        asset_id: row.parent_asset_id,
        relationship_id: this.relationshipIdentity(row.parent_asset_id, row.child_asset_id),
        related_asset_id: relatedId(row),
        direction: row.parent_asset_id === assetId ? 'child' : 'parent',
        asset_tag: other?.asset_tag ?? null,
        related_asset_name: other?.name ?? null,
        asset_type: other?.asset_type ?? null,
        status: other?.status ?? null,
      };
    });
  }

  /**
   * List tickets linked to an asset (asset_associations -> tickets).
   * Mirrors the assets.find_associated_tickets workflow action and the asset
   * detail UI, reading the same asset_associations table.
   */
  async getAssetTickets(assetId: string, context: ServiceContext): Promise<any[]> {
    const knex = await this.getDbForContext(context);
    const db = tenantDb(knex, context.tenant);
    const query = db.table('asset_associations as aa');
    db.tenantJoin(query, 'tickets as t', 't.ticket_id', 'aa.entity_id');
    db.tenantJoin(query, 'statuses as s', 't.status_id', 's.status_id', {
      type: 'left',
      rootTenantColumn: 't.tenant',
    });
    return query
      .where({
        'aa.asset_id': assetId,
        'aa.entity_type': 'ticket'
      })
      .select(
        't.ticket_id',
        't.ticket_number',
        't.title',
        't.status_id',
        's.name as status_name',
        't.is_closed',
        't.priority_id',
        't.assigned_to',
        't.client_id',
        't.board_id',
        't.entered_at',
        't.updated_at',
        'aa.relationship_type',
        'aa.notes as association_notes',
        'aa.created_at as linked_at'
      )
      .orderBy('t.updated_at', 'desc');
  }

  /**
   * Link a ticket to an asset by inserting an asset_associations row
   * (entity_type='ticket'). Same table the asset detail UI and getAssetTickets
   * read, so the link is immediately visible from both sides.
   */
  async linkTicket(
    assetId: string,
    data: { ticket_id: string; relationship_type?: string; notes?: string },
    context: ServiceContext
  ): Promise<any> {
    const knex = await this.getDbForContext(context);

    // Both endpoint decisions, the existence check and the insert share one transaction. The asset and the
    // ticket are locked first (asset, then ticket) so neither can change between the decision and the write.
    return withTransaction(knex, async (trx) => {
      await this.authorizeAssetUpdateInTransaction(trx, context, assetId);
      await this.authorizeTicketUpdateInTransaction(trx, context, data.ticket_id);

      const existing = await scopedTable(trx, context.tenant, 'asset_associations')
        .where({
          asset_id: assetId,
          entity_id: data.ticket_id,
          entity_type: 'ticket'
        })
        .first();
      if (existing) {
        throw new ConflictError('Ticket is already linked to this asset');
      }

      const [created] = await tenantDb(trx, context.tenant).table('asset_associations')
        .insert({
          tenant: context.tenant,
          asset_id: assetId,
          entity_id: data.ticket_id,
          entity_type: 'ticket',
          relationship_type: data.relationship_type || 'affected',
          notes: data.notes ?? null,
          created_by: context.userId,
          created_at: new Date().toISOString()
        })
        .returning('*');

      return created;
    });
  }

  /**
   * Remove the asset_associations row linking a ticket to an asset.
   */
  async unlinkTicket(assetId: string, ticketId: string, context: ServiceContext): Promise<void> {
    const knex = await this.getDbForContext(context);
    await withTransaction(knex, async (trx) => {
      await this.authorizeAssetUpdateInTransaction(trx, context, assetId);
      await this.authorizeTicketUpdateInTransaction(trx, context, ticketId);

      const deleted = await scopedTable(trx, context.tenant, 'asset_associations')
        .where({
          asset_id: assetId,
          entity_id: ticketId,
          entity_type: 'ticket'
        })
        .del();

      if (!deleted) {
        throw new NotFoundError('Asset-ticket association not found');
      }
    });
  }

  async createRelationship(assetId: string, data: CreateAssetRelationshipData, context: ServiceContext): Promise<any> {
    // Prevent circular relationships
    if (assetId === data.related_asset_id) {
      throw new ValidationError('Cannot create relationship with self');
    }

    // Check for existing relationship
    const knex = await this.getDbForContext(context);
    await this.assertAssetExists(knex, context.tenant, assetId);
    await this.assertAssetExists(knex, context.tenant, data.related_asset_id, 'Related asset not found');

    const parentAssetId = assetId;
    const childAssetId = data.related_asset_id;
    const existing = await scopedTable(knex, context.tenant, 'asset_relationships')
      .where({
        parent_asset_id: parentAssetId,
        child_asset_id: childAssetId
      })
      .first();

    if (existing) {
      throw new ConflictError('Relationship already exists');
    }

    const relationshipData = {
      parent_asset_id: parentAssetId,
      child_asset_id: childAssetId,
      relationship_type: data.relationship_type,
      tenant: context.tenant,
      created_at: new Date()
    };

    const [relationship] = await tenantDb(knex, context.tenant).table('asset_relationships')
      .insert(relationshipData)
      .returning('*');

    return {
      ...relationship,
      asset_id: parentAssetId,
      related_asset_id: childAssetId,
      relationship_id: this.relationshipIdentity(parentAssetId, childAssetId),
    };
  }

  private relationshipIdentity(parentAssetId: string, childAssetId: string): string {
    return `${parentAssetId}:${childAssetId}`;
  }

  private parseRelationshipIdentity(identity: string): [string, string] | null {
    const parts = identity.split(':');
    if (parts.length !== 2 || parts.some((part) => !/^[0-9a-f-]{36}$/i.test(part))) return null;
    return [parts[0], parts[1]];
  }

  async deleteRelationship(relationshipIdentity: string, context: ServiceContext): Promise<void> {
    const knex = await this.getDbForContext(context);
    const endpoints = this.parseRelationshipIdentity(relationshipIdentity);
    if (!endpoints) throw new NotFoundError('Asset relationship not found');
    const deleted = await scopedTable(knex, context.tenant, 'asset_relationships')
      .where({ parent_asset_id: endpoints[0], child_asset_id: endpoints[1] })
      .del();

    if (!deleted) {
      throw new NotFoundError('Asset relationship not found');
    }
  }

  async getRelationshipAssetIds(relationshipIdentity: string, context: ServiceContext): Promise<string[] | null> {
    const knex = await this.getDbForContext(context);
    const endpoints = this.parseRelationshipIdentity(relationshipIdentity);
    if (!endpoints) return null;
    const row = await scopedTable(knex, context.tenant, 'asset_relationships')
      .where({ parent_asset_id: endpoints[0], child_asset_id: endpoints[1] })
      .first('parent_asset_id', 'child_asset_id');
    return row ? [row.parent_asset_id, row.child_asset_id] : null;
  }

  // Asset documents
  async getAssetDocuments(assetId: string, context: ServiceContext): Promise<any[]> {
    const knex = await this.getDbForContext(context);
    const db = tenantDb(knex, context.tenant);
    const query = db.table('document_associations as da');
    db.tenantJoin(query, 'documents', 'da.document_id', 'documents.document_id');
    query.leftJoin('asset_document_associations as ada', function () {
      this.on('ada.document_id', '=', 'da.document_id')
        .andOn('ada.asset_id', '=', 'da.entity_id')
        .andOn('ada.tenant', '=', 'da.tenant');
    });
    // documents has no original_filename/uploaded_at: the upload name and time
    // live on external_files (absent for in-app documents), so fall back to the
    // document's own name and timestamps.
    db.tenantJoin(query, 'external_files', 'documents.file_id', 'external_files.file_id', { type: 'left' });
    const rows = await query
      .where({ 'da.entity_type': 'asset', 'da.entity_id': assetId })
      .select(
        'da.association_id', 'da.tenant', 'da.document_id', 'da.entity_type', 'da.entity_id', 'da.entity_id as asset_id', 'da.created_at',
        'ada.notes',
        knex.raw('COALESCE(external_files.original_name, documents.document_name) AS original_filename'),
        'documents.file_size',
        'documents.mime_type',
        knex.raw('COALESCE(external_files.created_at, documents.entered_at, documents.updated_at) AS uploaded_at')
      );
    return rows.map((row) => this.mapAssetDocumentAssociation(row));
  }

  private mapAssetDocumentAssociation(row: Record<string, any>) {
    const { original_filename, file_size, mime_type, uploaded_at, ...association } = row;
    const document = original_filename == null ? undefined : {
      document_id: association.document_id,
      original_filename,
      file_size,
      mime_type,
      uploaded_at,
    };
    return {
      association_id: association.association_id,
      entity_type: association.entity_type ?? 'asset',
      entity_id: association.entity_id ?? association.asset_id,
      asset_id: association.asset_id,
      document_id: association.document_id,
      notes: association.notes ?? null,
      created_at: association.created_at,
      tenant: association.tenant,
      original_filename,
      file_size,
      mime_type,
      uploaded_at,
      document,
    };
  }

  async associateDocument(assetId: string, data: CreateAssetDocumentData, context: ServiceContext): Promise<any> {
    const knex = await this.getDbForContext(context);

    return withTransaction(knex, async (trx) => {
      // Asset, then document: lock and decide both before the association is written.
      await this.authorizeAssetUpdateInTransaction(trx, context, assetId);
      await this.authorizeDocumentUpdateInTransaction(trx, context, data.document_id);
      const db = tenantDb(trx, context.tenant);
      const genericAssociation = {
        entity_type: 'asset', entity_id: assetId, document_id: data.document_id,
        tenant: context.tenant, created_at: new Date(),
      };
      const inserted = await db.table('document_associations')
        .insert(genericAssociation)
        .onConflict(['tenant', 'document_id', 'entity_id', 'entity_type'])
        .ignore()
        .returning('*');
      const genericRow = inserted[0] ?? await db.table('document_associations')
        .where({ entity_type: 'asset', entity_id: assetId, document_id: data.document_id })
        .first();

      const assetAssociation = {
        asset_id: assetId, document_id: data.document_id, notes: data.notes ?? null,
        tenant: context.tenant, created_by: context.userId, created_at: new Date(),
      };
      const associationRows = await db.table('asset_document_associations')
        .insert(assetAssociation)
        .onConflict(['tenant', 'asset_id', 'document_id'])
        .merge({ notes: data.notes ?? null, created_by: context.userId })
        .returning('*');

      return this.mapAssetDocumentAssociation({ ...associationRows[0], association_id: genericRow.association_id });
    });
  }

  async removeDocumentAssociation(associationId: string, context: ServiceContext): Promise<void> {
    const knex = await this.getDbForContext(context);
    const db = tenantDb(knex, context.tenant);
    const genericRow = await db.table('document_associations')
      .where({ association_id: associationId, entity_type: 'asset' })
      .first('entity_id', 'document_id');
    const assetRow = genericRow ? null : await db.table('asset_document_associations')
      .where({ association_id: associationId }).first('asset_id', 'document_id');
    const association = genericRow ?? (assetRow && { entity_id: assetRow.asset_id, document_id: assetRow.document_id });
    if (!association) {
      throw new NotFoundError('Asset document association not found');
    }

    await withTransaction(knex, async (trx) => {
      const scoped = tenantDb(trx, context.tenant);
      await scoped.table('document_associations').where({ entity_type: 'asset', entity_id: association.entity_id, document_id: association.document_id }).del();
      await scoped.table('asset_document_associations').where({ asset_id: association.entity_id, document_id: association.document_id }).del();
    });
  }

  async getDocumentAssociationAssetId(associationId: string, context: ServiceContext): Promise<string | null> {
    const knex = await this.getDbForContext(context);
    const db = tenantDb(knex, context.tenant);
    const genericRow = await db.table('document_associations')
      .where({ association_id: associationId, entity_type: 'asset' }).first('entity_id');
    if (genericRow) return genericRow.entity_id;
    const assetRow = await db.table('asset_document_associations')
      .where({ association_id: associationId }).first('asset_id');
    return assetRow?.asset_id ?? null;
  }

  // Maintenance management
  async getMaintenanceSchedules(assetId: string, context: ServiceContext): Promise<any[]> {
    const knex = await this.getDbForContext(context);
    // The schedule table has no assigned_to; it records created_by. Join on
    // that to surface who set the schedule up (nullable-safe left join).
    const query = scopedTable(knex, context.tenant, 'asset_maintenance_schedules')
      .where({
        'asset_maintenance_schedules.asset_id': assetId
      })
      .select(
        'asset_maintenance_schedules.*',
        knex.raw(`CONCAT(users.first_name, ' ', users.last_name) as created_by_name`)
      );
    tenantDb(knex, context.tenant).tenantJoin(query, 'users', 'asset_maintenance_schedules.created_by', 'users.user_id', {
      type: 'left',
    });
    return query;
  }

  /** Load a schedule before mutation so its owning asset can be authorized first. */
  async getMaintenanceScheduleForUpdate(scheduleId: string, context: ServiceContext): Promise<any | null> {
    const knex = await this.getDbForContext(context);
    return scopedTable(knex, context.tenant, 'asset_maintenance_schedules')
      .where({ schedule_id: scheduleId })
      .first();
  }

  async getMaintenanceScheduleAssetId(scheduleId: string, context: ServiceContext): Promise<string | null> {
    const schedule = await this.getMaintenanceScheduleForUpdate(scheduleId, context);
    return schedule?.asset_id ?? null;
  }

  async createMaintenanceSchedule(assetId: string, data: CreateMaintenanceScheduleData, context: ServiceContext): Promise<any> {
    const knex = await this.getDbForContext(context);
    this.assertCustomRecurrence(data.frequency, data.schedule_config);
    return knex.transaction(async (trx) => {
      await this.assertAssetExists(trx, context.tenant, assetId);
      const [schedule] = await scopedTable(trx, context.tenant, 'asset_maintenance_schedules')
        .insert({
          ...data,
          description: data.description ?? null,
          asset_id: assetId,
          tenant: context.tenant,
          created_by: context.userId,
          created_at: new Date(),
          updated_at: new Date()
        })
        .returning('*');

      await scopedTable(trx, context.tenant, 'asset_maintenance_notifications').insert({
        tenant: context.tenant,
        schedule_id: schedule.schedule_id,
        asset_id: assetId,
        notification_type: 'upcoming',
        notification_date: schedule.next_maintenance,
        notification_data: {
          schedule_name: schedule.schedule_name,
          maintenance_type: schedule.maintenance_type
        }
      });

      if (schedule.is_active) {
        await scopedTable(trx, context.tenant, 'asset_maintenance_occurrences').insert({
          tenant: context.tenant, schedule_id: schedule.schedule_id, asset_id: assetId,
          due_date: schedule.next_maintenance, status: 'open'
        });
      }
      return schedule;
    });
  }

  async updateMaintenanceSchedule(scheduleId: string, data: UpdateMaintenanceScheduleData, context: ServiceContext): Promise<any> {
    const knex = await this.getDbForContext(context);
    return knex.transaction(async (trx) => {
      const existing = await scopedTable(trx, context.tenant, 'asset_maintenance_schedules')
        .where({ schedule_id: scheduleId })
        .forUpdate()
        .first();
      if (!existing) {
        throw new NotFoundError('Maintenance schedule not found');
      }
      this.assertCustomRecurrence(data.frequency ?? existing.frequency, data.schedule_config ?? existing.schedule_config);

      const [schedule] = await scopedTable(trx, context.tenant, 'asset_maintenance_schedules')
        .where({ schedule_id: scheduleId })
        .update({ ...data, updated_at: new Date() })
        .returning('*');

      if (data.next_maintenance) {
        await scopedTable(trx, context.tenant, 'asset_maintenance_occurrences')
          .where({ schedule_id: scheduleId, status: 'open' })
          .update({ due_date: data.next_maintenance, updated_at: new Date() });
      }
      if (data.next_maintenance || data.schedule_name || data.maintenance_type) {
        await scopedTable(trx, context.tenant, 'asset_maintenance_notifications')
          .where({ schedule_id: scheduleId, is_sent: false })
          .update({
            notification_date: schedule.next_maintenance,
            notification_data: trx.raw(
              "notification_data || ?::jsonb",
              [JSON.stringify({ schedule_name: schedule.schedule_name, maintenance_type: schedule.maintenance_type })]
            )
          });
      }
      if (data.is_active === false && existing.is_active) {
        await scopedTable(trx, context.tenant, 'asset_maintenance_occurrences')
          .where({ schedule_id: scheduleId, status: 'open' })
          .update({ status: 'cancelled', closed_at: new Date(), closed_by: context.userId, updated_at: new Date() });
      } else if (data.is_active === true && !existing.is_active && !schedule.archived_at) {
        await scopedTable(trx, context.tenant, 'asset_maintenance_occurrences')
          .insert({
            tenant: context.tenant, schedule_id: scheduleId, asset_id: schedule.asset_id,
            due_date: schedule.next_maintenance, status: 'open'
          })
          .onConflict().ignore();
      }
      return schedule;
    });
  }

  async deleteMaintenanceSchedule(scheduleId: string, context: ServiceContext): Promise<void> {
    const knex = await this.getDbForContext(context);
    const deleted = await scopedTable(knex, context.tenant, 'asset_maintenance_schedules')
      .where({ schedule_id: scheduleId })
      .del();

    if (!deleted) {
      throw new NotFoundError('Maintenance schedule not found');
    }
  }

  async recordMaintenance(assetId: string, data: RecordMaintenanceData, context: ServiceContext): Promise<any> {
    const knex = await this.getDbForContext(context);
    await this.assertAssetExists(knex, context.tenant, assetId);
    const performedBy = data.performed_by ?? context.userId;
    await this.assertUserExists(knex, context.tenant, performedBy, 'Maintenance performer not found');
    await this.assertMaintenanceScheduleForAsset(knex, context.tenant, data.schedule_id, assetId);

    const performedAt = data.performed_at ?? new Date().toISOString();
    // Only these columns exist on asset_maintenance_history; the loose fields
    // (duration/cost/notes/parts) live inside the maintenance_data jsonb.
    const extras: Record<string, unknown> = { ...(data.maintenance_data ?? {}) };
    if (data.duration_hours !== undefined) extras.duration_hours = data.duration_hours;
    if (data.cost !== undefined) extras.cost = data.cost;
    if (data.notes !== undefined) extras.notes = data.notes;
    if (data.parts_used !== undefined) extras.parts_used = data.parts_used;

    // Supplying occurrence_id gives REST clients the same double-tap semantics
    // as the desktop completion action: retries address the original row and
    // fail once it has closed. Older clients still select the current open
    // occurrence by schedule for backwards compatibility.
    return knex.transaction(async (trx) => {
      const schedule = await scopedTable(trx, context.tenant, 'asset_maintenance_schedules')
        .where({ schedule_id: data.schedule_id, asset_id: assetId, is_active: true })
        .forUpdate()
        .first();
      if (!schedule || schedule.archived_at) throw new ConflictError('Maintenance schedule is inactive');
      const occurrenceQuery = scopedTable(trx, context.tenant, 'asset_maintenance_occurrences')
        .where({ schedule_id: data.schedule_id, asset_id: assetId });
      if (data.occurrence_id) {
        occurrenceQuery.where({ occurrence_id: data.occurrence_id });
      } else {
        occurrenceQuery.where({ status: 'open' });
      }
      const occurrence = await occurrenceQuery.forUpdate().first();
      if (!occurrence || occurrence.status !== 'open') {
        throw new ConflictError('Maintenance occurrence has already been closed');
      }
      const row = {
        tenant: context.tenant, asset_id: assetId, schedule_id: data.schedule_id,
        maintenance_type: data.maintenance_type,
        description: data.description ?? data.notes ?? `${data.maintenance_type} maintenance performed`,
        maintenance_data: JSON.stringify(extras), performed_at: performedAt,
        performed_by: performedBy, created_at: new Date()
      };
      const [maintenance] = await scopedTable(trx, context.tenant, 'asset_maintenance_history').insert(row).returning('*');
      const nextMaintenance = this.calculateNextMaintenanceDate(performedAt, schedule.frequency, schedule.frequency_interval, schedule.schedule_config);
      await scopedTable(trx, context.tenant, 'asset_maintenance_occurrences').where({ occurrence_id: occurrence.occurrence_id, status: 'open' }).update({ status: 'completed', history_id: maintenance.history_id, closed_at: new Date(), closed_by: performedBy, updated_at: new Date() });
      await scopedTable(trx, context.tenant, 'asset_maintenance_schedules').where({ schedule_id: data.schedule_id }).update({ last_maintenance: performedAt, next_maintenance: nextMaintenance, updated_at: new Date() });
      await scopedTable(trx, context.tenant, 'asset_maintenance_occurrences').insert({ tenant: context.tenant, schedule_id: schedule.schedule_id, asset_id: assetId, due_date: nextMaintenance, status: 'open' });
      return maintenance;
    });
  }

  async getMaintenanceHistory(assetId: string, context: ServiceContext): Promise<any[]> {
    const knex = await this.getDbForContext(context);
    const query = scopedTable(knex, context.tenant, 'asset_maintenance_history')
      .where({
        'asset_maintenance_history.asset_id': assetId
      })
      .select(
        'asset_maintenance_history.*',
        knex.raw(`CONCAT(users.first_name, ' ', users.last_name) as performed_by_user_name`)
      )
      .orderBy('performed_at', 'desc');
    tenantDb(knex, context.tenant).tenantJoin(query, 'users', 'asset_maintenance_history.performed_by', 'users.user_id', {
      type: 'left',
    });
    return query;
  }

  // Search and export
  async search(searchData: AssetSearchData, context: ServiceContext): Promise<any[]> {
    const knex = await this.getDbForContext(context);
    const applyReadScope = await this.resolveAssetReadScope(knex, context);
    const selectColumns = await assetColumnsOpenTo(knex, applyReadScope.closedFields, this.tableName) ?? [`${this.tableName}.*`];
    const db = tenantDb(knex, context.tenant);
    const query = db.table(this.tableName);
    applyReadScope(query);

    // Search columns/filters come from the policy guard: columns the caller's redactions hide drop out of the match
    // set, whether defaulted or named explicitly in `fields`.
    const tableName = this.tableName;
    const guard = await createPredicateGuard(knex, context, 'asset');
    // A field closed to the caller's seat is not matched either: a hit would disclose it by inference.
    const requestedFields = (searchData.fields ?? []).filter(field => !applyReadScope.closedFields.includes(field));
    const searchColumns = searchData.fields && searchData.fields.length > 0
      ? requestedFields.map(field => field === 'client_name'
          ? { column: 'clients.client_name', field: 'client_name' }
          : { column: `${tableName}.${field}`, field })
      : ['asset_tag', 'name', 'serial_number', 'location'].map(field => `${tableName}.${field}`);
    guard.search(query, searchColumns, searchData.query);

    // Apply filters
    if (searchData.asset_types && searchData.asset_types.length > 0) {
      guard.filter(query, `${tableName}.asset_type`, (q, c) => { q.whereIn(c, searchData.asset_types!); });
    }
    if (searchData.statuses && searchData.statuses.length > 0) {
      guard.filter(query, `${tableName}.status`, (q, c) => { q.whereIn(c, searchData.statuses!); });
    }
    if (searchData.client_ids && searchData.client_ids.length > 0) {
      guard.filter(query, `${tableName}.client_id`, (q, c) => { q.whereIn(c, searchData.client_ids!); });
    }

    // Add joins for searching
    db.tenantJoin(query, 'clients', 'assets.client_id', 'clients.client_id', { type: 'left' });
    query
      .select(...selectColumns, 'clients.client_name')
      .limit(searchData.limit || 25);

    const assets = await query;

    // Include extension data if requested
    if (searchData.include_extension_data) {
      return Promise.all(assets.map(async asset => ({
        ...asset,
        extension_data: await this.getAssetExtensionData(asset.asset_id, asset.asset_type, context)
      })));
    }

    return assets;
  }

  /**
   * FR-C8 / F071: the asset's assignment history, newest first, served from the `checkouts` ledger
   * (contact holders only; `requested` and `rejected` checkouts were never assignments). The keys are the legacy
   * `asset_assignments` keys: `assignment_id` is `checkouts.legacy_assignment_id` (the original
   * `asset_assignments.assignment_id`, durable across retirement of that table), falling back to `checkout_id` for
   * ledger-only assignments that never had a legacy row.
   */
  async getAssetAssignments(assetId: string, context: ServiceContext): Promise<any[]> {
    const knex = await this.getDbForContext(context);
    const query = scopedTable(knex, context.tenant, 'checkouts as co')
      .where({ 'co.item_kind': 'asset', 'co.item_id': assetId, 'co.holder_kind': 'contact' })
      .whereIn('co.state', ['open', 'closed'])
      .select(
        knex.raw('COALESCE(co.legacy_assignment_id, co.checkout_id) as assignment_id'),
        'co.item_id as asset_id',
        'co.holder_id as contact_name_id',
        'co.checked_out_at as assigned_at',
        'co.checked_out_by as assigned_by_user_id',
        'co.checked_in_at as unassigned_at',
        'co.checked_in_by as unassigned_by_user_id',
        'co.source',
        'co.checkout_note as note',
        'contacts.full_name as contact_name',
      );
    tenantDb(knex, context.tenant).tenantJoin(query, 'contacts', 'contacts.contact_name_id', 'co.holder_id', {
      type: 'left',
    });

    return query.orderBy('co.checked_out_at', 'desc').orderBy('co.checkout_id', 'desc');
  }

  /** FR-B4: the tenant's asset statuses, in display order. */
  async listAssetStatuses(
    context: ServiceContext,
    options?: { includeArchived?: boolean }
  ): Promise<any[]> {
    const knex = await this.getDbForContext(context);
    const query = scopedTable(knex, context.tenant, 'asset_statuses').select('*');
    if (!options?.includeArchived) query.where({ is_active: true });
    return query.orderBy('display_order', 'asc').orderBy('label', 'asc');
  }

  /** Aggregates only caller-authorized, already projected asset records. */
  // LEVERAGE: pattern asset-stats-dual-path — value grouping shared via summarizeAssetValue; getBasicStatistics (SQL) is the second path.
  getStatisticsFromProjections(
    assets: Array<Record<string, any>>,
    deployableStatusSlugs: readonly string[],
    now = new Date(),
    tenantCurrency?: string,
  ): Record<string, any> {
    const deployableStatuses = new Set(deployableStatusSlugs);
    const monthStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
    const warrantyHorizon = new Date(now.getTime() + 30 * 24 * 60 * 60 * 1000);
    const overdueHorizon = new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000);
    const dateValue = (value: unknown): Date | null => {
      if (value instanceof Date && !Number.isNaN(value.getTime())) return value;
      if (typeof value !== 'string' || !value) return null;
      const date = new Date(value);
      return Number.isNaN(date.getTime()) ? null : date;
    };
    const countBy = (field: string, fallback?: string) => {
      const result: Record<string, number> = {};
      for (const asset of assets) {
        if (!Object.hasOwn(asset, field)) continue;
        const value = asset[field];
        if ((value === null || value === undefined) && fallback === undefined) continue;
        const key = String(value ?? fallback);
        result[key] = (result[key] ?? 0) + 1;
      }
      return result;
    };

    const assetsAddedThisMonth = assets.reduce((count, asset) => {
      if (!Object.hasOwn(asset, 'created_at')) return count;
      const createdAt = dateValue(asset.created_at);
      return count + (createdAt && createdAt >= monthStart ? 1 : 0);
    }, 0);
    const visibleAges = assets.flatMap((asset) => {
      if (!Object.hasOwn(asset, 'purchase_date')) return [];
      const purchasedAt = dateValue(asset.purchase_date);
      return purchasedAt ? [Math.floor((now.getTime() - purchasedAt.getTime()) / 86_400_000)] : [];
    });
    // Value is reported only when every authorized asset exposes its cost and currency: a cost hidden by
    // redaction or closed to the caller's seat omits all value fields rather than reporting a partial total.
    const assetValueReadable = assets.every((asset) =>
      Object.hasOwn(asset, 'purchase_cost') && Object.hasOwn(asset, 'purchase_cost_currency'));
    const assetValue = assetValueReadable
      ? this.summarizeAssetValue(
          assets.flatMap((asset) => {
            if (asset.purchase_cost === null || asset.purchase_cost === undefined) return [];
            const amount = Number(asset.purchase_cost);
            return Number.isFinite(amount) ? [{ currency: asset.purchase_cost_currency, amount }] : [];
          }),
          tenantCurrency,
        )
      : {};

    let warrantyExpiringSoon = 0;
    let warrantyExpired = 0;
    let maintenanceDue = 0;
    let maintenanceOverdue = 0;
    for (const asset of assets) {
      if (Object.hasOwn(asset, 'warranty_end_date')) {
        const warrantyEnd = dateValue(asset.warranty_end_date);
        if (warrantyEnd && warrantyEnd < now) warrantyExpired += 1;
        else if (warrantyEnd && warrantyEnd >= now && warrantyEnd < warrantyHorizon) warrantyExpiringSoon += 1;
      }

      for (const schedule of asset.maintenance_schedules ?? []) {
        if (!Object.hasOwn(schedule, 'is_active') || !Object.hasOwn(schedule, 'next_maintenance')) continue;
        if (!schedule.is_active) continue;
        const nextMaintenance = dateValue(schedule.next_maintenance);
        if (!nextMaintenance) continue;
        if (nextMaintenance <= now) maintenanceDue += 1;
        if (nextMaintenance < overdueHorizon) maintenanceOverdue += 1;
      }
    }

    return {
      total_assets: assets.length,
      deployed_assets: assets.filter((asset) =>
        Object.hasOwn(asset, 'status') && deployableStatuses.has(String(asset.status)),
      ).length,
      assets_added_this_month: assetsAddedThisMonth,
      average_asset_age_days: visibleAges.length
        ? Math.round(visibleAges.reduce((sum, age) => sum + age, 0) / visibleAges.length)
        : null,
      ...assetValue,
      assets_by_type: countBy('asset_type'),
      assets_by_status: countBy('status', 'Unknown'),
      assets_by_client: countBy('client_name', 'Unknown'),
      warranty_expiring_soon: warrantyExpiringSoon,
      warranty_expired: warrantyExpired,
      maintenance_due: maintenanceDue,
      maintenance_overdue: maintenanceOverdue,
    };
  }

  /** Status definitions used when statistics are aggregated from authorized asset projections. */
  async getDeployableStatusSlugs(context: ServiceContext): Promise<string[]> {
    const knex = await this.getDbForContext(context);
    return scopedTable(knex, context.tenant, 'asset_statuses')
      .where({ kind: 'deployable' })
      .pluck('slug');
  }

  /** Related schedules are loaded only for asset ids the REST caller has already been authorized to read. */
  async getMaintenanceSchedulesForAssets(
    context: ServiceContext,
    assetIds: string[],
  ): Promise<Array<{ asset_id: string; schedule_id: string; next_maintenance: Date | string | null; is_active: boolean }>> {
    if (assetIds.length === 0) return [];
    const knex = await this.getDbForContext(context);
    return scopedTable(knex, context.tenant, 'asset_maintenance_schedules')
      .whereIn('asset_id', assetIds)
      .select('asset_id', 'schedule_id', 'next_maintenance', 'is_active');
  }

  // Helper methods
  private getExtensionTableName(assetType: string): string | null {
    return Object.hasOwn(EXTENSION_TABLE_BY_ASSET_TYPE, assetType)
      ? EXTENSION_TABLE_BY_ASSET_TYPE[assetType]
      : null;
  }

  // Shared with the UI actions so both paths advance schedules identically.
  private calculateNextMaintenanceDate(startDate: string, frequency: string, interval?: number, scheduleConfig?: unknown): Date {
    try {
      return advanceMaintenanceDate(startDate, frequency, interval || 1, scheduleConfig);
    } catch (error) {
      throw new ValidationError((error as Error).message);
    }
  }

  private assertCustomRecurrence(frequency: string | undefined, scheduleConfig: unknown): void {
    if (frequency !== 'custom') return;
    try {
      parseCustomRecurrence(scheduleConfig);
    } catch (error) {
      throw new ValidationError((error as Error).message);
    }
  }

  private async updateScheduleAfterMaintenance(scheduleId: string, performedAt: string, context: ServiceContext): Promise<void> {
    const knex = await this.getDbForContext(context);
    const schedule = await scopedTable(knex, context.tenant, 'asset_maintenance_schedules')
      .where({ schedule_id: scheduleId })
      .first();

    if (schedule) {
      const nextMaintenance = this.calculateNextMaintenanceDate(
        performedAt,
        schedule.frequency,
        schedule.frequency_interval,
        schedule.schedule_config
      );

      await scopedTable(knex, context.tenant, 'asset_maintenance_schedules')
        .where({ schedule_id: scheduleId })
        .update({
          last_maintenance: performedAt,
          next_maintenance: nextMaintenance,
          updated_at: new Date()
        });
    }
  }

  private async getAssetClient(clientId: string, context: ServiceContext): Promise<any> {
    const knex = await this.getDbForContext(context);
    return scopedTable(knex, context.tenant, 'clients')
      .where({ client_id: clientId })
      // clients holds only client_name/url/billing_email; contact email/phone
      // live on the client's locations/contacts, not here.
      .select('client_id', 'client_name', 'billing_email')
      .first();
  }


  async getStatistics(context: ServiceContext): Promise<any> {
    const knex = await this.getDbForContext(context);
    const applyReadScope = await this.resolveAssetReadScope(knex, context);
    const scopedContext = { ...context, assetReadScope: applyReadScope } as ServiceContext & { assetReadScope: (query: Knex.QueryBuilder) => void };
    // Aggregate value needs both the cost and its currency (same rule as getStatisticsFromProjections): with
    // either closed the value fields are omitted, never reported as 0 or as a partial total.
    const includeAssetValue = !applyReadScope.closedFields.includes('purchase_cost')
      && !applyReadScope.closedFields.includes('purchase_cost_currency');
    const [basicStats, typeStats, statusStats, clientStats, warrantyStats, maintenanceStats] = await Promise.all([
      this.getBasicStatistics(scopedContext, includeAssetValue),
      this.getAssetsByType(scopedContext),
      this.getAssetsByStatus(scopedContext),
      this.getAssetsByClient(scopedContext),
      this.getWarrantyStatistics(scopedContext),
      this.getMaintenanceStatistics(scopedContext)
    ]);

    return {
      ...basicStats,
      assets_by_type: typeStats,
      assets_by_status: statusStats,
      assets_by_client: clientStats,
      ...warrantyStats,
      ...maintenanceStats
    };
  }

  private async resolveReadSubject(knex: Knex, context: ServiceContext) {
    if (!context.user) return null;
    const apiKeyId = (context as ServiceContext & { apiKeyId?: string }).apiKeyId;
    return resolveAuthorizationSubjectForUser(
      knex,
      context.tenant,
      {
        ...context.user,
        user_id: context.user.user_id,
        user_type: context.user.user_type === 'client' ? 'client' : context.user.user_type === 'service' ? 'service' : 'internal',
        clientId: context.user.client_id ?? context.user.clientId,
        role_ids: [
          ...(Array.isArray(context.user.role_ids) ? context.user.role_ids : []),
          ...(Array.isArray(context.user.roles) ? context.user.roles.map((role: any) => typeof role === 'string' ? role : role?.role_id).filter(Boolean) : []),
        ],
      },
      apiKeyId,
    );
  }

  /**
   * The asset columns this caller's reads must not select (`SEAT_AUTHORITY_PROJECTION`), empty for everyone a
   * resolver does not close anything for. Reads leave them out of their SQL; `projectApiRecord` stays as the net.
   */
  private async closedFieldsFor(knex: Knex, context: ServiceContext): Promise<string[]> {
    const subject = await this.resolveReadSubject(knex, context);
    return subject ? assetClosedFields(subject) : [];
  }

  /** The read-scope predicate for the caller, carrying the fields closed to them so a read resolves the subject once. */
  private async resolveAssetReadScope(
    knex: Knex,
    context: ServiceContext
  ): Promise<((query: Knex.QueryBuilder) => void) & { closedFields: string[] }> {
    const subject = await this.resolveReadSubject(knex, context);
    if (!subject) {
      // A service call without an authenticated principal must never turn into
      // an unscoped collection query.
      return Object.assign((query: Knex.QueryBuilder) => { query.whereRaw('1 = 0'); }, { closedFields: [] as string[] });
    }
    const bundleRules = await resolveBundleNarrowingRulesForEvaluation(knex, {
      subject,
      resource: { type: 'asset', action: 'read' },
      knex,
    });
    const builtinRules = resolveDefaultBuiltinRelationshipRules({
      subject,
      resource: { type: 'asset', action: 'read' },
    });
    const adapter: RelationshipSqlAdapter = {
      clientColumn: 'assets.client_id',
      applyAssignedUsers: (query, ids) => this.applyAssetAssociationScope(query, ids, 'user'),
      applyOwnerUsers: (query, ids) => this.applyAssetOwnerScope(query, ids),
      applyTeams: (query, ids) => this.applyAssetAssociationScope(query, ids, 'team'),
    };
    const apply = (query: Knex.QueryBuilder) => {
      const tenantQuery: TenantScopedQuery = tenantDb(knex, context.tenant)
        .scoped(this.tableName)
        .withBuilder(query);
      const compiled = compileTenantScopedResourceReadAuthorizationSql(tenantQuery, {
        resourceType: 'asset',
        action: 'read',
        builtinRules,
        bundleRules,
        ctx: { subject, adapter },
      });
      if (compiled.supported === false) {
        // Never execute a partially compiled authorization predicate.
        throw new Error(`Unsupported asset read authorization predicate: ${compiled.reason}`);
      }
    };
    // Probe representability before applying the predicate to a caller query.
    const probe = tenantDb(knex, context.tenant).scoped(`${this.tableName} as assets`);
    const compiled = compileTenantScopedResourceReadAuthorizationSql(probe, {
      resourceType: 'asset', action: 'read', builtinRules, bundleRules,
      ctx: { subject, adapter },
    });
    if (compiled.supported === false) throw new Error(`Unsupported asset read authorization predicate: ${compiled.reason}`);
    return Object.assign(apply, { closedFields: assetClosedFields(subject) });
  }

  private applyAssetAssociationScope(query: Knex.QueryBuilder, ids: string[], entityType: 'user' | 'team'): void {
    const normalized = [...new Set(ids.filter(Boolean))];
    if (normalized.length === 0) {
      query.whereRaw('1 = 0');
      return;
    }
    query.whereExists(function assetAssociationScope(this: Knex.QueryBuilder) {
      this.select('auth_aa.asset_id')
        .from('asset_associations as auth_aa')
        .whereRaw('auth_aa.tenant = assets.tenant AND auth_aa.asset_id = assets.asset_id')
        .where('auth_aa.entity_type', entityType)
        .whereIn('auth_aa.entity_id', normalized);
    });
  }

  private applyAssetOwnerScope(query: Knex.QueryBuilder, ids: string[]): void {
    const normalized = [...new Set(ids.filter(Boolean))];
    if (normalized.length === 0) {
      query.whereRaw('1 = 0');
      return;
    }
    const placeholders = normalized.map(() => '?').join(', ');
    query.whereRaw(
      `(SELECT owner_aa.entity_id
          FROM asset_associations AS owner_aa
         WHERE owner_aa.tenant = assets.tenant
           AND owner_aa.asset_id = assets.asset_id
           AND owner_aa.entity_type = 'user'
         ORDER BY owner_aa.created_at ASC NULLS LAST, owner_aa.entity_id ASC
         LIMIT 1) IN (${placeholders})`,
      normalized,
    );
  }

  private applyAssetScopeFromContext(query: Knex.QueryBuilder, context: ServiceContext): void {
    const apply = (context as ServiceContext & { assetReadScope?: (query: Knex.QueryBuilder) => void }).assetReadScope;
    if (!apply) throw new Error('Asset read authorization scope was not initialized');
    apply(query);
  }

  // Helper methods
  private async getBasicStatistics(context: ServiceContext, includeAssetValue = true): Promise<any> {
    const knex = await this.getDbForContext(context);
    const stats = await scopedTable(knex, context.tenant, this.tableName)
      .modify((query) => this.applyAssetScopeFromContext(query, context))
      .select([
        knex.raw('COUNT(*) as total_assets'),
        knex.raw(`COUNT(CASE WHEN created_at >= date_trunc('month', NOW()) THEN 1 END) as assets_added_this_month`),
        knex.raw('AVG(EXTRACT(DAYS FROM NOW() - purchase_date)) as average_asset_age_days'),
      ])
      .first();

    // LEVERAGE: pattern asset-stats-dual-path — SQL GROUP BY feeding the same summarizeAssetValue as the projection path.
    let assetValue: Record<string, any> = {};
    if (includeAssetValue) {
      const valueRows: Array<{ currency: string | null; amount: string | null }> = await scopedTable(
        knex, context.tenant, this.tableName
      )
        .modify((query) => this.applyAssetScopeFromContext(query, context))
        .whereNotNull('purchase_cost')
        .groupBy('purchase_cost_currency')
        .select(['purchase_cost_currency as currency', knex.raw('SUM(purchase_cost) as amount')]);
      assetValue = this.summarizeAssetValue(
        valueRows.map((row) => ({ currency: row.currency, amount: parseFloat(row.amount ?? '0') })),
        await this.resolveTenantCurrency(knex, context.tenant),
      );
    }

    // FR-B5: "deployed" is every status whose kind is `deployable`, so a
    // tenant's custom "In use" counts and the literal `active` slug does not
    // have to be special.
    const deployed = await scopedTable(knex, context.tenant, this.tableName)
      .modify((query) => this.applyAssetScopeFromContext(query, context))
      .whereIn(
        'status',
        scopedTable(knex, context.tenant, 'asset_statuses').where({ kind: 'deployable' }).select('slug')
      )
      .count<{ count: string }>('asset_id as count')
      .first();

    return {
      total_assets: parseInt(stats?.total_assets || '0'),
      deployed_assets: parseInt(String(deployed?.count ?? '0')),
      assets_added_this_month: parseInt(stats?.assets_added_this_month || '0'),
      average_asset_age_days: stats?.average_asset_age_days ? Math.round(parseFloat(stats.average_asset_age_days)) : null,
      ...assetValue,
    };
  }

  private async getAssetsByType(context: ServiceContext): Promise<Record<string, number>> {
    const knex = await this.getDbForContext(context);
    const results = await scopedTable(knex, context.tenant, this.tableName)
      .modify((query) => this.applyAssetScopeFromContext(query, context))
      .groupBy('asset_type')
      .select('asset_type', knex.raw('COUNT(*) as count'));

    return results.reduce((acc, item) => {
      acc[item.asset_type] = parseInt(item.count);
      return acc;
    }, {} as Record<string, number>);
  }

  private async getAssetsByStatus(context: ServiceContext): Promise<Record<string, number>> {
    const knex = await this.getDbForContext(context);
    const results = await scopedTable(knex, context.tenant, this.tableName)
        .modify((query) => this.applyAssetScopeFromContext(query, context))
        .groupBy('status')
        .select('status', knex.raw('COUNT(*) as count'));

      return results.reduce((acc, item) => {
        const status = item.status ?? 'Unknown';
        acc[status] = parseInt(item.count);
        return acc;
      }, {} as Record<string, number>);
    }


  private async getAssetsByClient(context: ServiceContext): Promise<Record<string, number>> {
    const knex = await this.getDbForContext(context);
    const db = tenantDb(knex, context.tenant);
    const query = db.table(this.tableName);
    this.applyAssetScopeFromContext(query, context);
    db.tenantJoin(query, 'clients', 'assets.client_id', 'clients.client_id');
    const results = await query
      .groupBy('clients.client_name')
      .select('clients.client_name', knex.raw('COUNT(*) as count'))
      .limit(10) as unknown as Array<{ client_name: string; count: string }>;

    return results.reduce((acc, item) => {
      acc[item.client_name] = parseInt(item.count);
      return acc;
    }, {} as Record<string, number>);
  }

  private async getWarrantyStatistics(context: ServiceContext): Promise<any> {
    const knex = await this.getDbForContext(context);
    const stats = await scopedTable(knex, context.tenant, this.tableName)
      .modify((query) => this.applyAssetScopeFromContext(query, context))
      .select([
        knex.raw(`COUNT(CASE WHEN warranty_end_date < NOW() + INTERVAL '30 days' AND warranty_end_date >= NOW() THEN 1 END) as warranty_expiring_soon`),
        knex.raw(`COUNT(CASE WHEN warranty_end_date < NOW() THEN 1 END) as warranty_expired`)
      ])
      .first();

    return {
      warranty_expiring_soon: parseInt(stats?.warranty_expiring_soon || '0'),
      warranty_expired: parseInt(stats?.warranty_expired || '0')
    };
  }

  private async getMaintenanceStatistics(context: ServiceContext): Promise<any> {
    const knex = await this.getDbForContext(context);
    const statsQuery = scopedTable(knex, context.tenant, 'asset_maintenance_schedules');
    const assetScope = (context as ServiceContext & { assetReadScope?: (query: Knex.QueryBuilder) => void }).assetReadScope;
    if (assetScope) {
      const assets = scopedTable(knex, context.tenant, this.tableName).select('asset_id');
      assetScope(assets);
      statsQuery.whereIn('asset_id', assets);
    }
    const stats = await statsQuery
      .select([
        knex.raw(`COUNT(CASE WHEN next_maintenance <= NOW() AND is_active = true THEN 1 END) as maintenance_due`),
        knex.raw(`COUNT(CASE WHEN next_maintenance < NOW() - INTERVAL '7 days' AND is_active = true THEN 1 END) as maintenance_overdue`)
      ])
      .first();

    return {
      maintenance_due: parseInt(stats?.maintenance_due || '0'),
      maintenance_overdue: parseInt(stats?.maintenance_overdue || '0')
    };
  }
}
