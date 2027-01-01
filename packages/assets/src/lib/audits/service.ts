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
import type {
  AssetAuditItemRecord,
  AssetAuditItemResult,
  AssetAuditListFilters,
  AssetAuditRecord,
  AssetAuditWithItems,
} from '@alga-psa/types';
import {
  createAssetReadContext,
  filterAssetsAllowedForAction,
  isAssetClientActionAllowed,
  isAssetMutationAllowed,
  type AssetAuthorizationInput,
  type AssetReadAuthorizationContext,
} from '../assetReadAuthorization';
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
  /** Requested result for callers that support explicit registration of an unexpected asset. */
  result?: 'present' | 'unexpected';
  method?: 'scan' | 'manual' | 'register';
}

export interface AssetAuditScope {
  client_id: string;
  location_id: string | null;
  statuses?: string[] | null;
}

/**
 * An extra restriction the caller applies to a list, resolved from who is
 * asking rather than from the request. Kept off {@link AssetAuditListFilters}
 * on purpose: those filters are parsed from user input, and a client limit that
 * could be sent in would be no limit at all.
 */
export interface AssetAuditListRestriction {
  /**
   * The caller's own client predicate, applied to both the rows and the count.
   * Given the client-id column to narrow, because the two queries name it
   * differently (the row query joins, so it qualifies).
   */
  narrow?: (query: Knex.QueryBuilder<any, any>, clientColumn: string) => void;
}

const AUDIT_LIST_BATCH = 100;
const AUDIT_ITEM_BATCH = 500;

function scoped(conn: Knex | Knex.Transaction, tenant: string, table: string): Knex.QueryBuilder<any, any> {
  return tenantDb(conn, tenant).table(table) as Knex.QueryBuilder<any, any>;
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
      const expected = await this.authorizedScope(trx, context, {
        client_id: data.client_id,
        location_id: data.location_id ?? null,
        statuses: data.statuses ?? null,
      });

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
   * dialog's live expected count, counted off the same predicate `start` uses
   * so the preview can never disagree with the snapshot.
   */
  async previewScope(scope: AssetAuditScope, context: ServiceContext): Promise<number> {
    const knex = await this.getDbForContext(context);
    return withTransaction(knex, async (trx) => (await this.authorizedScope(trx, context, scope)).length);
  }

  /**
   * Record a mark. Idempotent on (tenant, audit, asset): re-marking an asset
   * that is already present keeps the first `marked_at`. An explicit add
   * can record an authorized asset that was outside the snapshot.
   */
  async markItem(
    auditId: string,
    data: MarkAssetAuditItemInput,
    context: ServiceContext,
    options: { allowNewItem?: boolean } = {},
  ): Promise<AssetAuditWithItems> {
    const knex = await this.getDbForContext(context);

    return withTransaction(knex, async (trx) => {
      const { audit, authorization } = await this.authorizeAudit(trx, context, auditId, 'read', true);

      const existing = await scoped(trx, context.tenant, 'asset_audit_items')
        .where({ audit_id: auditId, asset_id: data.asset_id })
        .first('result', 'marked_at');
      const explicitUnexpected = data.result === 'unexpected';
      const registration = data.method === 'register' && !explicitUnexpected;
      if (!existing && !options.allowNewItem && !explicitUnexpected && !registration) {
        throw new AssetAuditError('not_found', 'Audit item not found');
      }
      await this.requireItemUpdate(trx, context.tenant, authorization, data.asset_id);

      // Mobile registration can extend the expected list with a newly created,
      // in-scope asset. An explicit unexpected mark stays outside that list.
      const inSnapshot = Boolean(existing) && existing.result !== 'unexpected';
      let joinedScope = false;
      if (!existing && !explicitUnexpected) {
        const candidate = this.scopeQuery(trx, context.tenant, audit).where({ asset_id: data.asset_id });
        if (registration && !options.allowNewItem) candidate.where('created_at', '>=', audit.started_at);
        joinedScope = Boolean(await candidate.first('asset_id'));
        if (registration && !options.allowNewItem && !joinedScope) {
          throw new AssetAuditError('not_found', 'Audit item not found');
        }
      }
      this.assertInProgress(audit);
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
      const { audit, authorization } = await this.requireInProgress(trx, context, auditId, 'read');

      const item = await scoped(trx, context.tenant, 'asset_audit_items')
        .where({ audit_id: auditId, asset_id: assetId })
        .first('result');
      if (!item) {
        throw new AssetAuditError('not_found', 'Audit item not found');
      }

      await this.requireItemUpdate(trx, context.tenant, authorization, assetId);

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
      const { audit } = await this.requireInProgress(trx, context, auditId, 'update');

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
      const { audit } = await this.requireInProgress(trx, context, auditId, 'update');

      await scoped(trx, context.tenant, 'asset_audits')
        .where({ audit_id: auditId })
        .update({ status: 'cancelled', updated_at: new Date().toISOString() });

      return this.countedResult(trx, context.tenant, audit);
    });
  }

  /**
   * Share a completed run with the client's portal, or take it back.
   *
   * Only a completed audit can be shared: an open walk has unmarked devices
   * that would read as missing, and a cancelled one found nothing it can
   * stand behind. Un-sharing nulls both columns, and because every portal read
   * filters on `portal_shared_at is not null` at query time, it takes the run
   * off the portal immediately — nothing was ever copied anywhere.
   */
  async setPortalShared(
    auditId: string,
    shared: boolean,
    context: ServiceContext,
  ): Promise<AssetAuditWithItems> {
    const knex = await this.getDbForContext(context);

    return withTransaction(knex, async (trx) => {
      const { audit } = await this.authorizeAudit(trx, context, auditId, 'update', true);
      if (audit.status !== 'completed') {
        throw new AssetAuditError('conflict', `Only a completed audit can be shared with the client portal; this one is ${audit.status}`);
      }

      // Bound as values: Citus rejects non-IMMUTABLE functions in an UPDATE SET
      // on a distributed table.
      const nowIso = new Date().toISOString();
      await scoped(trx, context.tenant, 'asset_audits')
        .where({ audit_id: auditId })
        .update({
          portal_shared_at: shared ? nowIso : null,
          portal_shared_by: shared ? context.userId : null,
          updated_at: nowIso,
        });

      return {
        ...(await this.loadAudit(trx, context.tenant, auditId)),
        items: await this.loadItems(trx, context.tenant, auditId),
      };
    });
  }

  async get(auditId: string, context: ServiceContext): Promise<AssetAuditWithItems> {
    const knex = await this.getDbForContext(context);
    return withTransaction(knex, async (trx) => {
      await this.authorizeAudit(trx, context, auditId, 'read');
      return {
        ...(await this.loadAudit(trx, context.tenant, auditId)),
        items: await this.loadItems(trx, context.tenant, auditId),
      };
    });
  }

  /**
   * Audits newest first, narrowed by client, location, status and a started_at
   * range. Walk bounded batches and count only fully visible audits. Retain
   * just the requested page.
   */
  async list(
    options: AssetAuditListFilters,
    context: ServiceContext,
    restriction: AssetAuditListRestriction = {},
  ): Promise<{ data: AssetAuditRecord[]; total: number }> {
    const knex = await this.getDbForContext(context);
    const page = options.page && options.page > 0 ? options.page : 1;
    const limit = options.limit && options.limit > 0 ? Math.min(options.limit, 100) : 25;

    return withTransaction(knex, async (trx) => {
      const { tenant } = context;
      const authorization = await this.authorization(trx, context);
      const pageStart = (page - 1) * limit;
      const data: AssetAuditRecord[] = [];
      let total = 0;
      let cursor: { started_at_cursor: string; audit_id: string } | undefined;

      for (;;) {
        const batch = this.applyListFilters(this.namedAuditQuery(trx, tenant), options, 'asset_audits.');
        restriction.narrow?.(batch, 'asset_audits.client_id');
        if (cursor) {
          batch.whereRaw('(asset_audits.started_at, asset_audits.audit_id) < (?, ?)', [
            cursor.started_at_cursor, cursor.audit_id,
          ]);
        }
        const rows: Array<AssetAuditRecord & { started_at_cursor: string }> = await batch
          .select(trx.raw('asset_audits.started_at::text as started_at_cursor'))
          .orderBy([{ column: 'asset_audits.started_at', order: 'desc' }, { column: 'asset_audits.audit_id', order: 'desc' }])
          .limit(AUDIT_LIST_BATCH);
        if (!rows.length) break;

        const visibleClients = new Set<string>();
        for (const clientId of new Set(rows.map((row) => row.client_id))) {
          if (await isAssetClientActionAllowed(trx, tenant, authorization, clientId, 'read')) visibleClients.add(clientId);
        }
        const candidates = rows.filter((row) => visibleClients.has(row.client_id));
        const hidden = await this.hiddenAudits(trx, tenant, authorization, candidates.map((row) => row.audit_id));
        for (const { started_at_cursor, ...row } of candidates) {
          if (hidden.has(row.audit_id)) continue;
          if (total >= pageStart && data.length < limit) data.push(row);
          total++;
        }

        if (rows.length < AUDIT_LIST_BATCH) break;
        cursor = rows[rows.length - 1];
      }
      return { data, total };
    });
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

  private async authorization(trx: Knex.Transaction, context: ServiceContext) {
    if (!context.user?.user_id) throw new AssetAuditError('not_found', 'Audit not found');
    return createAssetReadContext(trx, context.tenant, context.user);
  }

  private async authorizedScope(trx: Knex.Transaction, context: ServiceContext, scope: AssetAuditScope) {
    const { tenant } = context;
    const authorization = await this.authorization(trx, context);
    const client = await scoped(trx, tenant, 'clients').where({ client_id: scope.client_id }).first('client_id');
    if (!client || !await isAssetClientActionAllowed(trx, tenant, authorization, scope.client_id, 'update')) {
      throw new AssetAuditError('not_found', 'Audit not found');
    }
    if (scope.location_id) {
      const location = await scoped(trx, tenant, 'client_locations')
        .where({ client_id: scope.client_id, location_id: scope.location_id }).first('location_id');
      if (!location) throw new AssetAuditError('not_found', 'Audit not found');
    }
    const assets: AssetAuthorizationInput[] = await this.scopeQuery(trx, tenant, scope).select('asset_id', 'client_id');
    return filterAssetsAllowedForAction(trx, tenant, authorization, assets, 'update');
  }

  private auditAssets(trx: Knex.Transaction, tenant: string, auditIds: string[]) {
    const db = tenantDb(trx, tenant);
    const rows = db.table('asset_audit_items as i').whereIn('i.audit_id', auditIds);
    db.tenantJoin(rows, 'assets as a', 'i.asset_id', 'a.asset_id', { type: 'left' });
    return rows.select<Array<AssetAuthorizationInput & { audit_id: string }>>('i.audit_id', 'a.asset_id', 'a.client_id');
  }

  private async hiddenAudits(
    trx: Knex.Transaction,
    tenant: string,
    authorization: AssetReadAuthorizationContext,
    auditIds: string[],
  ): Promise<Set<string>> {
    const hidden = new Set<string>();
    let cursor: { audit_id: string; item_asset_id: string } | undefined;
    while (auditIds.length) {
      const query = this.auditAssets(trx, tenant, auditIds);
      if (cursor) query.whereRaw('(i.audit_id, i.asset_id) > (?, ?)', [cursor.audit_id, cursor.item_asset_id]);
      const links: Array<{ audit_id: string; item_asset_id: string; asset_id: string | null; client_id: string | null }> =
        await query.select('i.asset_id as item_asset_id').orderBy(['i.audit_id', 'i.asset_id']).limit(AUDIT_ITEM_BATCH);

      const assets = new Map<string, AssetAuthorizationInput>();
      for (const { audit_id, asset_id, client_id } of links) {
        if (asset_id && !hidden.has(audit_id)) assets.set(asset_id, { asset_id, client_id });
      }
      const allowed = await filterAssetsAllowedForAction(trx, tenant, authorization, [...assets.values()], 'read');
      const allowedIds = new Set(allowed.map((asset) => asset.asset_id));
      for (const link of links) {
        if (!link.asset_id || !allowedIds.has(link.asset_id)) hidden.add(link.audit_id);
      }

      if (links.length < AUDIT_ITEM_BATCH || hidden.size === auditIds.length) break;
      cursor = links[links.length - 1];
    }
    return hidden;
  }

  private async authorizeAudit(
    trx: Knex.Transaction,
    context: ServiceContext,
    auditId: string,
    action: 'read' | 'update',
    lockForWrite = false,
  ) {
    const { tenant } = context;
    const query = scoped(trx, tenant, 'asset_audits').where({ audit_id: auditId });
    const audit: AssetAuditRecord | undefined = await (lockForWrite ? query.forUpdate() : query.forShare()).first('*');
    if (!audit) throw new AssetAuditError('not_found', 'Audit not found');

    const authorization = await this.authorization(trx, context);
    if (!await isAssetClientActionAllowed(trx, tenant, authorization, audit.client_id, lockForWrite ? 'update' : 'read')) {
      throw new AssetAuditError('not_found', 'Audit not found');
    }
    const rows = await this.auditAssets(trx, tenant, [auditId]);
    const existing = rows.filter((row) => row.asset_id);
    const assets: AssetAuthorizationInput[] = action === 'update' && existing.length
      ? await scoped(trx, tenant, 'assets').whereIn('asset_id', existing.map((row) => row.asset_id))
        .orderBy('asset_id').forUpdate().select('asset_id', 'client_id')
      : existing;
    const allowed = await filterAssetsAllowedForAction(trx, tenant, authorization, assets, action);
    if (allowed.length !== rows.length) throw new AssetAuditError('not_found', 'Audit not found');
    return { audit, authorization };
  }

  private async requireInProgress(
    trx: Knex.Transaction,
    context: ServiceContext,
    auditId: string,
    action: 'read' | 'update',
  ) {
    const result = await this.authorizeAudit(trx, context, auditId, action, true);
    this.assertInProgress(result.audit);
    return result;
  }

  private assertInProgress(audit: AssetAuditRecord) {
    if (audit.status !== 'in_progress') {
      throw new AssetAuditError('conflict', `Audit is ${audit.status}`);
    }
  }

  private async requireItemUpdate(
    trx: Knex.Transaction,
    tenant: string,
    authorization: AssetReadAuthorizationContext,
    assetId: string,
  ) {
    const asset = await scoped(trx, tenant, 'assets').where({ asset_id: assetId }).forUpdate().first('asset_id', 'client_id');
    if (!asset || !await isAssetMutationAllowed(trx, tenant, authorization, asset, 'update')) {
      throw new AssetAuditError('not_found', 'Audit item not found');
    }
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
