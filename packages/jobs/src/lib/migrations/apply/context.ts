import type { Knex } from 'knex';
import { getUserWithRoles, tenantDb } from '@alga-psa/db';
import { hasPermission } from '@alga-psa/auth/rbac';
import type { AmpEntityType } from '@alga-psa/migration-spec';
import { seatSubjects } from '../technicianUserMapping';
import { MigrationLedger } from './MigrationLedger';
import { validateTicketBoardConfiguration } from './ticketBoardConfiguration';
import { loadBaseline } from '../tenantImportFreshness';
import { ownRows } from '../ownRows';
import { tenantImportScope } from '../types';
import type { MigrationJobConfiguration, MigrationTargetPolicies, TicketMigrationConfiguration } from '../types';
import { isMspPrincipalUserType, type AssetTypeField } from '@alga-psa/types';
import type { ContactCreateActor } from '@alga-psa/shared/models/contactCreateCommand';

/** Records named by a code or a word instead of an id, and the packaged field it is in. The UUID-only ledger keeps a surrogate for them. */
export const NATURAL_KEYS: Partial<Record<AmpEntityType, string>> = { tax_regions: 'code', attribute_definitions: 'name' };

/**
 * Shared state for one application run. Reference resolution goes through the
 * identity ledger — package_record_id → staged source key → applied target —
 * so it survives worker restarts and resumed runs.
 */
export class ApplierContext {
  private readonly referenceCache = new Map<string, string | null>();
  private readonly assetTypeFieldCache = new Map<string, AssetTypeField[]>();
  private readonly boardSelectionCache = new Map<string, string[]>();
  private contactActor: ContactCreateActor | undefined;

  constructor(
    readonly tenant: string,
    readonly migrationJobId: string,
    readonly attempt: number,
    readonly actorUserId: string,
    readonly configuration: MigrationJobConfiguration,
    readonly ledger: MigrationLedger,
    readonly targetPolicies?: MigrationTargetPolicies,
    /**
     * The package manifest's `source_system`. Used as the realm of a carried
     * source ticket number and as the organization of a carried comment author
     * who named none, so imported history says where it came from.
     */
    readonly sourceSystem?: string | null
  ) {}

  private baseline: Map<string, Set<string>> | undefined;
  private readonly baselineRows = new Map<string, Record<string, any>[]>();

  /** Who admitted this run into their own tenant; undefined for any other import. */
  get admittedBy(): string | undefined {
    return tenantImportScope(this.targetPolicies)?.admittedBy;
  }

  private replacedRows: Map<string, string> | undefined;

  /** The row here that this packaged product, vendor, stock location or supplier offer replaces, when the admin agreed to it. */
  replacedRow(entity: string, packageRecordId: string): string | undefined {
    this.replacedRows ??= new Map(tenantImportScope(this.targetPolicies)?.replaces?.records.map(row => [`${row.entity}:${row.packageRecordId}`, row.id]));
    return this.replacedRows.get(`${entity}:${packageRecordId}`);
  }

  private codeLosers: Set<string> | undefined;

  /** Whether a product here may lose a code to a packaged one: it is replaced itself, or the admin agreed to this. */
  mayLoseCode(serviceId: string): boolean {
    const { records = [], codes = [] } = tenantImportScope(this.targetPolicies)?.replaces ?? {};
    this.codeLosers ??= new Set([...records, ...codes].map(row => row.id));
    return this.codeLosers.has(serviceId);
  }

  /** Whether a tenant admin's import found this row in the tenant when it started. */
  async wasThereBefore(trx: Knex, table: string, id: string): Promise<boolean> {
    if (!this.admittedBy) return false;
    this.baseline ??= new Map(Object.entries(await loadBaseline(trx, this.tenant, this.migrationJobId)).map(([name, ids]) => [name, new Set(ids)]));
    return Boolean(this.baseline.get(table)?.has(id));
  }

  /** The rows of a settings table that were there before, read once: an import only ever adds to them. */
  async rowsFromBefore(trx: Knex, table: string, key: string): Promise<Record<string, any>[]> {
    const known = this.baselineRows.get(table);
    if (known) return known;
    const rows: Record<string, any>[] = [];
    for (const row of await ownRows(tenantDb(trx, this.tenant), table)) {
      if (await this.wasThereBefore(trx, table, String(row[key]))) rows.push(row);
    }
    this.baselineRows.set(table, rows);
    return rows;
  }

  private readonly tableColumns = new Map<string, Promise<Record<string, Knex.ColumnInfo>>>();

  /** The columns of a table here, read once per run. */
  columns(trx: Knex, table: string): Promise<Record<string, Knex.ColumnInfo>> {
    let columns = this.tableColumns.get(table);
    // A builder runs again whenever it is awaited; a promise does not.
    if (!columns) this.tableColumns.set(table, columns = Promise.resolve(trx(table).columnInfo() as unknown as Promise<Record<string, Knex.ColumnInfo>>));
    return columns;
  }

  private actor: Awaited<ReturnType<typeof getUserWithRoles>> | undefined;

  /**
   * Re-checks the actor's permission inside the apply run. The AMP run is
   * asynchronous, so the server action's check alone is not enough: the
   * permission may have changed, or the job may have been scheduled by other
   * means. Throws when the actor lacks it.
   */
  async requirePermission(trx: Knex.Transaction, resource: string, action: string) {
    if (this.actor === undefined) {
      this.actor = await getUserWithRoles(this.actorUserId, this.tenant);
    }
    const historyWrite = action === 'create' && (resource === 'billing' || resource === 'time_entry');
    if (!this.actor || this.actor.is_inactive
      || (historyWrite && (this.actor.tenant !== this.tenant || !isMspPrincipalUserType(this.actor.user_type)
        || await seatSubjects(tenantDb(trx, this.tenant)).where({ user_id: this.actorUserId }).first()))
      || !(await hasPermission(this.actor, resource, action, trx))) {
      if (historyWrite || resource === 'vendor') throw new Error(`AMP_PERMISSION_DENIED:${resource}:${action}`);
      throw new Error(`Permission denied: ${resource}:${action} is required to apply this import.`);
    }
    return this.actor;
  }

  /**
   * The run's actor as the contact create command reads it, loaded once per run. `actorUserId` is the user who
   * started the run (migrationActions `requirePermission('manage')` -> `migration_apply` job `userId`); the
   * command resolves roles, bundles and scope from the ids itself. A missing user throws, so the record fails.
   */
  async contactCreateActor(trx: Knex.Transaction): Promise<ContactCreateActor> {
    if (this.contactActor) return this.contactActor;
    const row = await tenantDb(trx, this.tenant)
      .table('users')
      .where({ user_id: this.actorUserId })
      .first<{ user_id: string; user_type: ContactCreateActor['user_type'] }>('user_id', 'user_type');
    if (!row) throw new Error('Migration actor user was not found; the contact cannot be created.');
    this.contactActor = { user_id: row.user_id, user_type: row.user_type, tenant: this.tenant } as ContactCreateActor;
    return this.contactActor;
  }

  /**
   * Re-check the board values a record actually resolved to, against the same
   * board ownership rules preflight used. Every ticket in a run resolves to
   * one of a handful of combinations, so each distinct one costs its four
   * queries once per run rather than once per ticket.
   */
  async boardSelectionErrors(
    trx: Knex.Transaction,
    selection: TicketMigrationConfiguration
  ): Promise<string[]> {
    const key = JSON.stringify([
      selection.boardId,
      selection.defaultRequesterClientId ?? null,
      selection.defaultStatusId ?? null,
      selection.defaultPriorityId ?? null,
      selection.defaultCategoryId ?? null,
      selection.defaultSubcategoryId ?? null,
    ]);
    const cached = this.boardSelectionCache.get(key);
    if (cached !== undefined) return cached;
    const errors = await validateTicketBoardConfiguration(trx, this.tenant, selection);
    this.boardSelectionCache.set(key, errors);
    return errors;
  }

  async assetTypeFields(trx: Knex.Transaction, slug: string): Promise<AssetTypeField[]> {
    const cached = this.assetTypeFieldCache.get(slug);
    if (cached) return cached;
    const { getAssetTypeBySlug } = await import('@alga-psa/assets/lib/assetTypeRegistry');
    const type = await getAssetTypeBySlug(trx, this.tenant, slug);
    const fields = type?.fields_schema ?? [];
    this.assetTypeFieldCache.set(slug, fields);
    return fields;
  }

  /**
   * Resolve a package reference to the Alga entity id it was applied as, or
   * null when the referenced record has not been applied (e.g. it failed in
   * an earlier phase).
   */
  async resolveReference(
    trx: Knex.Transaction,
    entityType: AmpEntityType,
    packageRecordId: string
  ): Promise<string | null> {
    const cacheKey = `${entityType}:${packageRecordId}`;
    const cached = this.referenceCache.get(cacheKey);
    if (cached !== undefined) {
      return cached;
    }

    // References are revisited through the durable ledger after eviction.
    if (this.referenceCache.size >= 1000) this.referenceCache.clear();
    const db = tenantDb(trx, this.tenant);
    const staged = await db
      .table('migration_staged_records')
      .where({
        migration_job_id: this.migrationJobId,
        entity_type: entityType,
        package_record_id: packageRecordId,
      })
      .first();
    if (!staged) {
      this.referenceCache.set(cacheKey, null);
      return null;
    }

    const mapping = await this.ledger.findMapping(trx, {
      namespace: staged.namespace,
      entityType,
      sourceRecordId: staged.source_record_id,
    });
    const naturalKey = NATURAL_KEYS[entityType];
    const targetId = mapping && naturalKey
      ? (typeof staged.payload === 'string' ? JSON.parse(staged.payload) : staged.payload)[naturalKey]
      : mapping?.targetEntityId ?? null;
    this.referenceCache.set(cacheKey, targetId);
    return targetId;
  }

  /**
   * Resolve a source client name against this tenant's existing clients. Used
   * by a single-sheet contacts import, which carries a client name rather than
   * an in-package reference. Returns null when no client matches; the caller
   * falls back to the configured default and records a diagnostic.
   */
  async resolveClientByName(trx: Knex.Transaction, name: string): Promise<string | null> {
    const normalized = name.trim().toLowerCase();
    if (!normalized) {
      return null;
    }
    const db = tenantDb(trx, this.tenant);
    const row = await db
      .table('clients')
      .whereRaw('LOWER(client_name) = ?', [normalized])
      .select('client_id')
      .first();
    return row?.client_id ?? null;
  }
}
