/**
 * Site audit service (mobile 2.0 FR16, web surfaces).
 *
 * A run snapshots the assets expected at a client location, collects marks as
 * the technician walks the site, and on completion turns the gap between
 * expected and present into `missing` items, one `asset_history` row per
 * touched asset (change_type 'audit') and the asset's last-audit columns.
 *
 * It lives in the package — not under server/ — because both the v1 REST
 * controller (through a thin adapter) and this package's `use server` actions
 * drive the same lifecycle; packages cannot import server code, so the service
 * raises {@link AssetAuditError} codes and each caller maps them.
 *
 * Every query is tenant-scoped (Citus) and every write that must agree with
 * another runs inside one transaction.
 */

import { Knex } from 'knex';
import { BaseService, ServiceContext, tenantDb, withTransaction } from '@alga-psa/db';
import {
  createAssetReadContext,
  filterAssetsAllowedForAction,
  filterReadableAssets,
  isAssetActionAllowed,
  isAssetClientActionAllowed,
  isAssetClientReadAllowed,
  type AssetAuthUser,
  type AssetAuthorizationInput,
  type AssetReadAuthorizationContext,
} from '@alga-psa/authorization/assetReadAuthorization';
import type {
  AssetAuditItemRecord,
  AssetAuditItemResult,
  AssetAuditListFilters,
  AssetAuditRecord,
  AssetAuditWithItems,
} from '@alga-psa/types';
import { AssetAuditError } from './errors';

export type {
  AssetAuditItemMethod,
  AssetAuditItemRecord,
  AssetAuditItemResult,
  AssetAuditRecord,
  AssetAuditStatus,
  AssetAuditWithItems,
} from '@alga-psa/types';

/** What `start` takes. Structurally the v1 `createAssetAuditSchema` payload. */
export interface CreateAssetAuditInput {
  client_id: string;
  /** null audits the client's assets that have no location. */
  location_id?: string | null;
  /** Status slugs in scope; empty means every status. */
  statuses?: string[];
  notes?: string | null;
}

/** What `markItem` takes. Structurally the v1 `markAssetAuditItemSchema` payload. */
export interface MarkAssetAuditItemInput {
  asset_id: string;
  /** The caller's intent; an asset outside the snapshot is stored as unexpected. */
  result?: 'present' | 'unexpected';
  method?: 'scan' | 'manual' | 'register';
}

export interface AssetAuditScope {
  client_id: string;
  location_id: string | null;
  statuses?: string[] | null;
}

function scoped(conn: Knex | Knex.Transaction, tenant: string, table: string): Knex.QueryBuilder<any, any> {
  return tenantDb(conn, tenant).table(table) as Knex.QueryBuilder<any, any>;
}

function isValidUserType(value: unknown): value is AssetAuthUser['user_type'] {
  return value === 'internal' || value === 'client' || value === 'service';
}

export class AssetAuditService extends BaseService<any> {
  constructor() {
    super({
      tableName: 'asset_audits',
      primaryKey: 'audit_id',
      tenantColumn: 'tenant',
      defaultSort: 'started_at',
      defaultOrder: 'desc',
    });
  }

  /**
   * Snapshot the assets expected in scope and open the audit. `location_id`
   * null audits the client's assets that have no location, which is what a
   * tenant that never filled locations in actually has.
   */
  async start(data: CreateAssetAuditInput, context: ServiceContext): Promise<AssetAuditWithItems> {
    const knex = await this.getDbForContext(context);

    return withTransaction(knex, async (trx) => {
      const authCtx = await this.authContext(trx, context);
      const expected: AssetAuthorizationInput[] = await this.scopeQuery(trx, context.tenant, {
        client_id: data.client_id,
        location_id: data.location_id ?? null,
        statuses: data.statuses ?? null,
      }).select('asset_id', 'client_id');

      await this.requireScopeUpdateAllowed(trx, context.tenant, authCtx, data.client_id, expected);

      const [audit] = await scoped(trx, context.tenant, 'asset_audits')
        .insert({
          tenant: context.tenant,
          client_id: data.client_id,
          location_id: data.location_id ?? null,
          status: 'in_progress',
          started_by: context.userId,
          expected_count: expected.length,
          statuses: data.statuses && data.statuses.length > 0 ? JSON.stringify(data.statuses) : null,
          notes: data.notes ?? null,
        })
        .returning('*');

      if (expected.length > 0) {
        await scoped(trx, context.tenant, 'asset_audit_items').insert(
          expected.map((asset) => ({
            tenant: context.tenant,
            audit_id: audit.audit_id,
            asset_id: asset.asset_id,
            result: 'expected',
          })),
        );
      }

      return {
        ...(await this.loadAudit(trx, context.tenant, audit.audit_id)),
        items: await this.loadItems(trx, context.tenant, audit.audit_id),
      };
    });
  }

  /**
   * How many assets the audit would snapshot right now. Powers the start
   * dialog's live expected count, counted off the same predicate and
   * authorization checks `start` uses so the preview can never disagree with
   * the snapshot or act as a count oracle.
   */
  async previewScope(scope: AssetAuditScope, context: ServiceContext): Promise<number> {
    const knex = await this.getDbForContext(context);
    const authCtx = await this.authContext(knex, context);
    const expected: AssetAuthorizationInput[] = await this.scopeQuery(knex, context.tenant, scope).select(
      'asset_id',
      'client_id',
    );
    await this.requireScopeUpdateAllowed(knex, context.tenant, authCtx, scope.client_id, expected);
    return expected.length;
  }

  /**
   * Record a mark. Idempotent on (tenant, audit, asset): re-marking an asset
   * that is already present keeps the first `marked_at`. An asset outside the
   * snapshot is stored as `unexpected` whatever the caller asked for, so the
   * summary can never claim a device was expected here.
   */
  async markItem(
    auditId: string,
    data: MarkAssetAuditItemInput,
    context: ServiceContext,
  ): Promise<AssetAuditWithItems> {
    const knex = await this.getDbForContext(context);

    return withTransaction(knex, async (trx) => {
      const authCtx = await this.authContext(trx, context);
      const { audit } = await this.requireInProgress(trx, context.tenant, authCtx, auditId);

      const asset = (await scoped(trx, context.tenant, 'assets')
        .where({ asset_id: data.asset_id })
        .first('asset_id', 'client_id')) as AssetAuthorizationInput | undefined;
      if (!asset || !(await isAssetActionAllowed(trx, context.tenant, authCtx, asset, 'update'))) {
        throw new AssetAuditError('not_found', 'Asset not found');
      }

      const existing = await scoped(trx, context.tenant, 'asset_audit_items')
        .where({ audit_id: auditId, asset_id: data.asset_id })
        .first('result', 'marked_at');

      // An `unexpected` row proves the asset was never in scope, so re-scanning
      // it must not promote it. An asset with no row at all can still be
      // present: a device registered (or moved in) during the walk joins the
      // scope after the snapshot was taken, and the audit then expects it.
      const inSnapshot = Boolean(existing) && existing.result !== 'unexpected';
      const joinedScope = !existing && (await this.isInScope(trx, context.tenant, audit, data.asset_id));
      const result: AssetAuditItemResult = inSnapshot || joinedScope ? 'present' : 'unexpected';
      const method = data.method ?? 'manual';

      if (existing && existing.result === result && existing.marked_at) {
        return this.countedResult(trx, context.tenant, audit);
      }

      // Citus rejects non-IMMUTABLE functions in the DO UPDATE SET of an insert
      // on a distributed table, so the mark time is bound as a value.
      const markedAt = new Date().toISOString();

      await scoped(trx, context.tenant, 'asset_audit_items')
        .insert({
          tenant: context.tenant,
          audit_id: auditId,
          asset_id: data.asset_id,
          result,
          method,
          marked_at: markedAt,
          marked_by: context.userId,
        })
        .onConflict(['tenant', 'audit_id', 'asset_id'])
        .merge({
          result,
          method,
          marked_at: markedAt,
          marked_by: context.userId,
        });

      // A late arrival widens the expected set, so expected stays present +
      // missing once the run is closed.
      if (joinedScope) {
        await scoped(trx, context.tenant, 'asset_audits')
          .where({ audit_id: auditId })
          .update({ expected_count: Number(audit.expected_count ?? 0) + 1 });
      }

      return this.countedResult(trx, context.tenant, audit);
    });
  }

  /**
   * Undo a mark. An expected asset goes back to `expected`; an unexpected one
   * was never in scope, so its row is removed outright.
   */
  async unmarkItem(auditId: string, assetId: string, context: ServiceContext): Promise<AssetAuditWithItems> {
    const knex = await this.getDbForContext(context);

    return withTransaction(knex, async (trx) => {
      const authCtx = await this.authContext(trx, context);
      const { audit } = await this.requireInProgress(trx, context.tenant, authCtx, auditId);

      const item = await scoped(trx, context.tenant, 'asset_audit_items')
        .where({ audit_id: auditId, asset_id: assetId })
        .first('result');
      if (!item) {
        throw new AssetAuditError('not_found', 'Audit item not found');
      }

      const asset = (await scoped(trx, context.tenant, 'assets')
        .where({ asset_id: assetId })
        .first('asset_id', 'client_id')) as AssetAuthorizationInput | undefined;
      if (!asset || !(await isAssetActionAllowed(trx, context.tenant, authCtx, asset, 'update'))) {
        throw new AssetAuditError('not_found', 'Audit item not found');
      }

      if (item.result === 'unexpected') {
        await scoped(trx, context.tenant, 'asset_audit_items')
          .where({ audit_id: auditId, asset_id: assetId })
          .delete();
      } else {
        await scoped(trx, context.tenant, 'asset_audit_items')
          .where({ audit_id: auditId, asset_id: assetId })
          .update({ result: 'expected', method: null, marked_at: null, marked_by: null });
      }

      return this.countedResult(trx, context.tenant, audit);
    });
  }

  /**
   * Close the audit: what was expected and never seen becomes `missing`, the
   * counts are written, and each present or missing asset gets a history row
   * plus its last-audit columns — all in one transaction, so a failure leaves
   * the audit open with no partial trail.
   */
  async complete(auditId: string, context: ServiceContext): Promise<AssetAuditWithItems> {
    const knex = await this.getDbForContext(context);

    return withTransaction(knex, async (trx) => {
      const authCtx = await this.authContext(trx, context);
      const { audit, itemAssets } = await this.requireInProgress(trx, context.tenant, authCtx, auditId);

      await this.requireAuditUpdateAllowed(trx, context.tenant, authCtx, audit, itemAssets);

      await scoped(trx, context.tenant, 'asset_audit_items')
        .where({ audit_id: auditId, result: 'expected' })
        .update({ result: 'missing' });

      const items: AssetAuditItemRecord[] = await scoped(trx, context.tenant, 'asset_audit_items')
        .where({ audit_id: auditId })
        .select('asset_id', 'result', 'method');

      const presentCount = items.filter((item) => item.result === 'present').length;
      const missingCount = items.filter((item) => item.result === 'missing').length;
      const unexpectedCount = items.filter((item) => item.result === 'unexpected').length;

      const nowIso = new Date().toISOString();
      // A 500-device site would be 1000 round trips one row at a time, so the
      // trail goes in as one insert and one update per result.
      const audited = items.filter((item) => item.result !== 'unexpected');
      if (audited.length > 0) {
        await scoped(trx, context.tenant, 'asset_history').insert(
          audited.map((item) => ({
            tenant: context.tenant,
            asset_id: item.asset_id,
            changed_by: context.userId,
            change_type: 'audit',
            changes: JSON.stringify({
              audit_id: auditId,
              result: item.result,
              location_id: audit.location_id,
              method: item.method ?? null,
            }),
          })),
        );
      }
      for (const result of ['present', 'missing'] as const) {
        const assetIds = audited.filter((item) => item.result === result).map((item) => item.asset_id);
        if (assetIds.length === 0) continue;
        await scoped(trx, context.tenant, 'assets')
          .whereIn('asset_id', assetIds)
          .update({ last_audited_at: nowIso, last_audit_result: result });
      }

      await scoped(trx, context.tenant, 'asset_audits')
        .where({ audit_id: auditId })
        .update({
          status: 'completed',
          completed_at: nowIso,
          present_count: presentCount,
          missing_count: missingCount,
          unexpected_count: unexpectedCount,
          updated_at: nowIso,
        });

      return {
        ...(await this.loadAudit(trx, context.tenant, auditId)),
        items: await this.loadItems(trx, context.tenant, auditId),
      };
    });
  }

  /**
   * Abandon the run; only an open audit can be cancelled. Nothing is written to
   * the assets — but what the walk did see is kept on the row, because a
   * cancelled audit is terminal and its counts would otherwise read as zero in
   * the lists for good while the detail still showed the marks.
   */
  async cancel(auditId: string, context: ServiceContext): Promise<AssetAuditWithItems> {
    const knex = await this.getDbForContext(context);

    return withTransaction(knex, async (trx) => {
      const authCtx = await this.authContext(trx, context);
      const { audit, itemAssets } = await this.requireInProgress(trx, context.tenant, authCtx, auditId);

      await this.requireAuditUpdateAllowed(trx, context.tenant, authCtx, audit, itemAssets);

      await scoped(trx, context.tenant, 'asset_audits')
        .where({ audit_id: auditId })
        .update({ status: 'cancelled', updated_at: new Date().toISOString() });

      return this.countedResult(trx, context.tenant, audit);
    });
  }

  async get(auditId: string, context: ServiceContext): Promise<AssetAuditWithItems> {
    const knex = await this.getDbForContext(context);
    const authCtx = await this.authContext(knex, context);
    const audit = await this.loadAudit(knex, context.tenant, auditId);
    await this.requireReadableAudit(knex, context.tenant, authCtx, audit);
    return {
      ...audit,
      items: await this.loadItems(knex, context.tenant, auditId),
    };
  }

  /**
   * Audits newest first, narrowed by client, location, status and a started_at
   * range. Mobile sends client only; the web list sends the rest.
   *
   * Audits are filtered for record-level asset read visibility then paged in
   * memory (the same trade-off as `listCustodyQueue`), so totals and pages
   * always agree with the visible set. A large audit table will require a SQL
   * predicate in a later slice.
   */
  async list(
    options: AssetAuditListFilters,
    context: ServiceContext,
  ): Promise<{ data: AssetAuditRecord[]; total: number }> {
    const knex = await this.getDbForContext(context);
    const authCtx = await this.authContext(knex, context);
    const page = options.page && options.page > 0 ? options.page : 1;
    const limit = options.limit && options.limit > 0 ? Math.min(options.limit, 100) : 25;

    const candidates: AssetAuditRecord[] = await this.applyListFilters(
      this.namedAuditQuery(knex, context.tenant),
      options,
      'asset_audits.',
    ).orderBy('asset_audits.started_at', 'desc');

    if (candidates.length === 0) {
      return { data: [], total: 0 };
    }

    const candidateAuditIds = candidates.map((audit) => audit.audit_id);
    const itemRows: Array<{ audit_id: string; asset_id: string }> = await scoped(
      knex,
      context.tenant,
      'asset_audit_items',
    )
      .whereIn('audit_id', candidateAuditIds)
      .select('audit_id', 'asset_id');

    const itemAssetIdsByAudit = new Map<string, string[]>();
    const allAssetIds = new Set<string>();
    for (const row of itemRows) {
      let ids = itemAssetIdsByAudit.get(row.audit_id);
      if (!ids) {
        ids = [];
        itemAssetIdsByAudit.set(row.audit_id, ids);
      }
      ids.push(row.asset_id);
      allAssetIds.add(row.asset_id);
    }

    const assetById = new Map<string, AssetAuthorizationInput>();
    if (allAssetIds.size > 0) {
      const assetRows: AssetAuthorizationInput[] = await scoped(knex, context.tenant, 'assets')
        .whereIn('asset_id', Array.from(allAssetIds))
        .select('asset_id', 'client_id');
      for (const row of assetRows) {
        assetById.set(row.asset_id, { asset_id: row.asset_id, client_id: row.client_id ?? null });
      }
    }

    const readableAssetIds = new Set(
      assetById.size > 0
        ? (await filterReadableAssets(knex, context.tenant, authCtx, Array.from(assetById.values()))).map(
            (asset) => asset.asset_id,
          )
        : [],
    );

    const clientReadAllowed = new Map<string, boolean>();
    const missingAssetReadable = new Map<string, boolean>();
    const visible: AssetAuditRecord[] = [];

    for (const audit of candidates) {
      const itemAssetIds = itemAssetIdsByAudit.get(audit.audit_id);
      if (!itemAssetIds || itemAssetIds.length === 0) {
        let allowed = clientReadAllowed.get(audit.client_id);
        if (allowed === undefined) {
          allowed = await isAssetClientReadAllowed(knex, authCtx, audit.client_id);
          clientReadAllowed.set(audit.client_id, allowed);
        }
        if (allowed) {
          visible.push(audit);
        }
        continue;
      }

      let allReadable = true;
      for (const assetId of itemAssetIds) {
        if (assetById.has(assetId)) {
          if (!readableAssetIds.has(assetId)) {
            allReadable = false;
            break;
          }
          continue;
        }
        // Defensively evaluate a deleted asset against the audit's client_id so
        // missing rows never bypass client- or team-level read narrowing.
        const fallbackKey = `${assetId}:${audit.client_id}`;
        let fallbackAllowed = missingAssetReadable.get(fallbackKey);
        if (fallbackAllowed === undefined) {
          const allowed = await filterReadableAssets(knex, context.tenant, authCtx, [
            { asset_id: assetId, client_id: audit.client_id },
          ]);
          fallbackAllowed = allowed.length === 1;
          missingAssetReadable.set(fallbackKey, fallbackAllowed);
        }
        if (!fallbackAllowed) {
          allReadable = false;
          break;
        }
      }
      if (allReadable) {
        visible.push(audit);
      }
    }

    return {
      data: visible.slice((page - 1) * limit, page * limit),
      total: visible.length,
    };
  }

  /**
   * A mutation's answer, with the audit row's result counts brought in step
   * with its items first.
   *
   * Those columns are what every list reads, while the detail page counts the
   * items it was given. `complete` has always written them, but nothing else
   * did: an open run read as 0 present in the list while the detail showed the
   * marks, and a cancelled run kept that disagreement for good. The update is
   * only issued when a count actually moved.
   */
  private async countedResult(
    conn: Knex | Knex.Transaction,
    tenant: string,
    audit: AssetAuditRecord,
  ): Promise<AssetAuditWithItems> {
    const items = await this.loadItems(conn, tenant, audit.audit_id);
    const counts = {
      present_count: items.filter((item) => item.result === 'present').length,
      missing_count: items.filter((item) => item.result === 'missing').length,
      unexpected_count: items.filter((item) => item.result === 'unexpected').length,
    };
    const moved = (Object.keys(counts) as Array<keyof typeof counts>).some(
      (key) => Number((audit as unknown as Record<string, unknown>)[key] ?? 0) !== counts[key],
    );
    if (moved) {
      await scoped(conn, tenant, 'asset_audits').where({ audit_id: audit.audit_id }).update(counts);
    }
    return { ...(await this.loadAudit(conn, tenant, audit.audit_id)), items };
  }

  /** The shared list predicates, applied to both the row and the count query. */
  private applyListFilters(
    query: Knex.QueryBuilder<any, any>,
    options: AssetAuditListFilters,
    prefix: string,
  ): Knex.QueryBuilder<any, any> {
    if (options.client_id) query.where({ [`${prefix}client_id`]: options.client_id });
    if (options.no_location) {
      query.whereNull(`${prefix}location_id`);
    } else if (options.location_id) {
      query.where({ [`${prefix}location_id`]: options.location_id });
    }
    if (options.status) query.where({ [`${prefix}status`]: options.status });
    // Day boundaries arrive as instants the caller computed in the viewer's
    // time zone; filtering on started_at keeps "audits started that day".
    if (options.started_from) query.where(`${prefix}started_at`, '>=', options.started_from);
    if (options.started_to) query.where(`${prefix}started_at`, '<=', options.started_to);
    return query;
  }

  /**
   * The audit's scope as a query over `assets`: one client, one location (or
   * none at all) and, when given, a set of status slugs.
   */
  private scopeQuery(
    conn: Knex | Knex.Transaction,
    tenant: string,
    scope: AssetAuditScope,
  ): Knex.QueryBuilder<any, any> {
    const query = scoped(conn, tenant, 'assets').where({ client_id: scope.client_id });
    if (scope.location_id) {
      query.where({ location_id: scope.location_id });
    } else {
      query.whereNull('location_id');
    }
    const statuses = Array.isArray(scope.statuses) ? scope.statuses : [];
    if (statuses.length > 0) {
      query.whereIn('status', statuses);
    }
    return query;
  }

  /** Is this one asset inside the audit's scope right now? */
  private async isInScope(
    conn: Knex | Knex.Transaction,
    tenant: string,
    audit: AssetAuditRecord,
    assetId: string,
  ): Promise<boolean> {
    const asset = await this.scopeQuery(conn, tenant, audit).where({ asset_id: assetId }).first('asset_id');
    return Boolean(asset);
  }

  /**
   * The audit row with the client, location and starter names the lists show.
   * The web list has a "Started by" column; resolving the name here keeps it
   * one query instead of a per-row user lookup.
   */
  private namedAuditQuery(conn: Knex | Knex.Transaction, tenant: string): Knex.QueryBuilder<any, any> {
    const db = tenantDb(conn, tenant);
    const query = db.table('asset_audits');
    db.tenantJoin(query, 'clients', 'asset_audits.client_id', 'clients.client_id', { type: 'left' });
    db.tenantJoin(query, 'client_locations', 'asset_audits.location_id', 'client_locations.location_id', {
      type: 'left',
    });
    db.tenantJoin(query, 'users as started_by_user', 'asset_audits.started_by', 'started_by_user.user_id', {
      type: 'left',
    });
    return query.select(
      'asset_audits.*',
      'clients.client_name',
      'client_locations.location_name',
      (conn as Knex).raw(
        "NULLIF(TRIM(CONCAT(started_by_user.first_name, ' ', started_by_user.last_name)), '') as started_by_name",
      ),
    ) as Knex.QueryBuilder<any, any>;
  }

  private async loadAudit(
    conn: Knex | Knex.Transaction,
    tenant: string,
    auditId: string,
  ): Promise<AssetAuditRecord> {
    const audit = await this.namedAuditQuery(conn, tenant).where({ 'asset_audits.audit_id': auditId }).first();
    if (!audit) {
      throw new AssetAuditError('not_found', 'Audit not found');
    }
    return audit as AssetAuditRecord;
  }

  /**
   * Resolve one record-level asset authorization context per service call.
   * Fails closed when `userId` is missing or the fallback `users` lookup finds
   * no valid user row.
   */
  private async authContext(
    conn: Knex | Knex.Transaction,
    context: ServiceContext,
  ): Promise<AssetReadAuthorizationContext> {
    const contextUserId = typeof context.userId === 'string' ? context.userId.trim() : '';
    if (!contextUserId) {
      throw new AssetAuditError('permission_denied', 'Permission denied');
    }

    const rawUser = context.user as (Partial<AssetAuthUser> & { api_key_id?: string | null }) | undefined;
    let authUser: AssetAuthUser;

    if (rawUser && isValidUserType(rawUser.user_type)) {
      const userId =
        typeof rawUser.user_id === 'string' && rawUser.user_id.trim().length > 0
          ? rawUser.user_id.trim()
          : contextUserId;
      const clientId = rawUser.clientId ?? rawUser.client_id ?? null;
      authUser = {
        user_id: userId,
        user_type: rawUser.user_type,
        clientId,
        client_id: clientId,
        apiKeyId: context.apiKeyId ?? rawUser.apiKeyId ?? rawUser.api_key_id ?? null,
        ...(rawUser.role_ids !== undefined ? { role_ids: rawUser.role_ids } : {}),
        ...(rawUser.roles !== undefined ? { roles: rawUser.roles } : {}),
      };
    } else {
      const userRow = (await scoped(conn, context.tenant, 'users')
        .where({ user_id: contextUserId })
        .first('user_id', 'user_type', 'client_id')) as
        | { user_id: string; user_type?: string | null; client_id?: string | null }
        | undefined;
      if (!userRow || !isValidUserType(userRow.user_type)) {
        throw new AssetAuditError('permission_denied', 'Permission denied');
      }
      const clientId = rawUser?.clientId ?? rawUser?.client_id ?? userRow.client_id ?? null;
      authUser = {
        user_id: userRow.user_id,
        user_type: userRow.user_type,
        clientId,
        client_id: clientId,
        apiKeyId: context.apiKeyId ?? rawUser?.apiKeyId ?? rawUser?.api_key_id ?? null,
        ...(rawUser?.role_ids !== undefined ? { role_ids: rawUser.role_ids } : {}),
        ...(rawUser?.roles !== undefined ? { roles: rawUser.roles } : {}),
      };
    }

    return createAssetReadContext(conn, context.tenant, authUser);
  }

  /**
   * Resolve `{ asset_id, client_id }` for every item in an audit via a separate
   * `whereIn` query on `assets` (never relying on a join, so unexpected items'
   * true `client_id` stays accurate). Items referencing a deleted asset fall
   * back defensively to `{ asset_id, client_id: audit.client_id }` so missing
   * rows never skip authorization.
   */
  private async loadAuditItemAssets(
    conn: Knex | Knex.Transaction,
    tenant: string,
    audit: Pick<AssetAuditRecord, 'audit_id' | 'client_id'>,
  ): Promise<AssetAuthorizationInput[]> {
    const itemRows: Array<{ asset_id: string }> = await scoped(conn, tenant, 'asset_audit_items')
      .where({ audit_id: audit.audit_id })
      .select('asset_id');
    const uniqueIds = Array.from(new Set(itemRows.map((row) => row.asset_id)));
    if (uniqueIds.length === 0) {
      return [];
    }

    const assetRows: AssetAuthorizationInput[] = await scoped(conn, tenant, 'assets')
      .whereIn('asset_id', uniqueIds)
      .select('asset_id', 'client_id');
    const assetById = new Map(
      assetRows.map((row) => [row.asset_id, { asset_id: row.asset_id, client_id: row.client_id ?? null }]),
    );

    return uniqueIds.map((assetId) => assetById.get(assetId) ?? { asset_id: assetId, client_id: audit.client_id });
  }

  /**
   * An audit with items is readable iff every item asset is readable; a
   * zero-item audit is readable iff `audit.client_id` is readable. Unreadable
   * audits always throw `not_found` to avoid an existence or status oracle.
   */
  private async requireReadableAudit(
    conn: Knex | Knex.Transaction,
    tenant: string,
    authCtx: AssetReadAuthorizationContext,
    audit: Pick<AssetAuditRecord, 'audit_id' | 'client_id'>,
  ): Promise<AssetAuthorizationInput[]> {
    const itemAssets = await this.loadAuditItemAssets(conn, tenant, audit);
    if (itemAssets.length === 0) {
      const readable = await isAssetClientReadAllowed(conn, authCtx, audit.client_id);
      if (!readable) {
        throw new AssetAuditError('not_found', 'Audit not found');
      }
      return itemAssets;
    }

    const readable = await filterReadableAssets(conn, tenant, authCtx, itemAssets);
    if (readable.length !== itemAssets.length) {
      throw new AssetAuditError('not_found', 'Audit not found');
    }
    return itemAssets;
  }

  /**
   * Require atomic `update` authorization across every asset in an audit (or
   * `audit.client_id` for zero-item audits) before closing or cancelling it.
   */
  private async requireAuditUpdateAllowed(
    conn: Knex | Knex.Transaction,
    tenant: string,
    authCtx: AssetReadAuthorizationContext,
    audit: Pick<AssetAuditRecord, 'client_id'>,
    itemAssets: AssetAuthorizationInput[],
  ): Promise<void> {
    if (itemAssets.length === 0) {
      const clientAllowed = await isAssetClientActionAllowed(conn, tenant, authCtx, audit.client_id, 'update');
      if (!clientAllowed) {
        throw new AssetAuditError('permission_denied', 'Permission denied: Cannot update all assets in this audit');
      }
      return;
    }

    const allowed = await filterAssetsAllowedForAction(conn, tenant, authCtx, itemAssets, 'update');
    if (allowed.length !== itemAssets.length) {
      throw new AssetAuditError('permission_denied', 'Permission denied: Cannot update all assets in this audit');
    }
  }

  /** Require client-level and per-asset `update` authorization for a scope. */
  private async requireScopeUpdateAllowed(
    conn: Knex | Knex.Transaction,
    tenant: string,
    authCtx: AssetReadAuthorizationContext,
    clientId: string,
    assets: AssetAuthorizationInput[],
  ): Promise<void> {
    const clientAllowed = await isAssetClientActionAllowed(conn, tenant, authCtx, clientId, 'update');
    if (!clientAllowed) {
      throw new AssetAuditError('permission_denied', 'Permission denied: Cannot update assets in this audit scope');
    }
    if (assets.length > 0) {
      const allowed = await filterAssetsAllowedForAction(conn, tenant, authCtx, assets, 'update');
      if (allowed.length !== assets.length) {
        throw new AssetAuditError('permission_denied', 'Permission denied: Cannot update assets in this audit scope');
      }
    }
  }

  private async requireInProgress(
    conn: Knex | Knex.Transaction,
    tenant: string,
    authCtx: AssetReadAuthorizationContext,
    auditId: string,
  ): Promise<{ audit: AssetAuditRecord; itemAssets: AssetAuthorizationInput[] }> {
    const audit = await scoped(conn, tenant, 'asset_audits').where({ audit_id: auditId }).first('*');
    if (!audit) {
      throw new AssetAuditError('not_found', 'Audit not found');
    }
    // Check read visibility before status so an unreadable closed audit never
    // leaks its existence or status via a 409 Conflict.
    const itemAssets = await this.requireReadableAudit(conn, tenant, authCtx, audit);
    if (audit.status !== 'in_progress') {
      throw new AssetAuditError('conflict', `Audit is ${audit.status}`);
    }
    return { audit, itemAssets };
  }

  /**
   * Items joined to the asset identity the session, summary and web tables
   * show. `asset_type` is the registry slug — the web table resolves it to the
   * registry display name — and `marked_by_name` fills the "Marked by" column.
   */
  private async loadItems(
    conn: Knex | Knex.Transaction,
    tenant: string,
    auditId: string,
  ): Promise<AssetAuditItemRecord[]> {
    const db = tenantDb(conn, tenant);
    const query = db.table('asset_audit_items');
    db.tenantJoin(query, 'assets', 'asset_audit_items.asset_id', 'assets.asset_id', { type: 'left' });
    db.tenantJoin(query, 'users as marked_by_user', 'asset_audit_items.marked_by', 'marked_by_user.user_id', {
      type: 'left',
    });

    return query
      .where({ 'asset_audit_items.audit_id': auditId })
      .orderBy('assets.name', 'asc')
      .select(
        'asset_audit_items.asset_id',
        'asset_audit_items.result',
        'asset_audit_items.method',
        'asset_audit_items.marked_at',
        'asset_audit_items.marked_by',
        'assets.name as asset_name',
        'assets.asset_tag',
        'assets.serial_number',
        'assets.asset_type',
        'assets.client_id',
        'assets.location_id',
        'assets.location',
        (conn as Knex).raw(
          "NULLIF(TRIM(CONCAT(marked_by_user.first_name, ' ', marked_by_user.last_name)), '') as marked_by_name",
        ),
      ) as unknown as Promise<AssetAuditItemRecord[]>;
  }
}
