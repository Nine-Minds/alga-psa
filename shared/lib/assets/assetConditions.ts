import type { Knex } from 'knex';
import { z } from 'zod';
import { tenantDb } from '@alga-psa/db';
import {
  ASSET_RECORD_SOURCE,
  assetSecurityRecordSource,
  createRecordProjectionPolicy,
  type RedactableRecordSource,
} from '@alga-psa/authorization/recordProjection';

/**
 * "Which devices match this condition?" — one schema and one query, shared by
 * the `assets.find` workflow action and the asset rules on recurring tickets.
 * Both must answer identically, so neither owns the SQL.
 *
 * Two rules hold everywhere in here:
 *
 * 1. **Unknown never matches.** A device whose signal is NULL — no RMM agent,
 *    a provider that does not report that field, a disk with capacity but no
 *    used space — is not selected by a condition on it. "Reboot older than 30
 *    days" must not ticket every device the agent has never reported a boot
 *    time for. SQL comparisons against NULL are already unknown, so the
 *    predicates below inherit this; the derived patch counts restate it.
 * 2. **Conditions AND together.** Every condition supplied narrows the set.
 *    An empty condition set matches every asset the scope allows.
 *
 * Only columns every RMM provider populates are offered. There is no stored
 * "reboot pending" flag anywhere in the schema, so no condition claims one.
 *
 * Every signal here is the last one an agent reported, not a live reading. The
 * derived patch counts additionally require a current agent (see
 * ASSET_PENDING_PATCHES_SQL); for the rest, scope with `rmm_managed: true`
 * when a device that no longer has an agent should not be selected on its
 * leftover readings.
 */

/** `assets.agent_status`, as written by the RMM sync. A closed set: every provider is normalised to it. */
export const ASSET_AGENT_STATUSES = ['online', 'offline', 'overdue', 'unknown'] as const;

/**
 * The `antivirus_status` vocabulary the product itself uses — NinjaOne is
 * normalised to it (getAntivirusInfo) and `assetSummary` reads 'at_risk' to
 * raise a security issue.
 *
 * Deliberately NOT an enum on the condition: it is a suggestion, not a
 * constraint. Level.io copies the provider's own word through
 * (`device.security.antivirus_status` → 'good'), and the column is a plain
 * varchar(50) with no check constraint, so a fleet can legitimately store
 * values outside this list. An enum here would make those devices
 * unselectable while pretending the stored data were normalised.
 */
export const ASSET_ANTIVIRUS_STATUSES = ['protected', 'at_risk', 'unknown'] as const;

/**
 * `asset_statuses.kind` values that mean the device has left service whoever
 * defined the status. Only `archived`: the status-registry migration
 * (server/migrations/20261009121000_create_asset_statuses.cjs) inserted every
 * pre-existing free-text `assets.status` value as a CUSTOM status of kind
 * `undeployable` so nothing was lost, and it never writes `archived`. So an
 * MSP who typed "Deployed" into that column before the registry existed now
 * owns an `undeployable` status describing live hardware, while `archived` can
 * only have been chosen deliberately.
 *
 * Must stay in step with the asset_statuses_kind_check constraint; kept local
 * rather than imported so this module stays free of a packages/assets
 * dependency.
 */
export const ASSET_OUT_OF_SERVICE_STATUS_KINDS = ['archived'] as const;

/**
 * Kinds that mean out of service on a BUILTIN status, where the kind is the
 * product's own statement rather than a migration's fallback: `inactive` is
 * `undeployable` and `retired` is `archived` in every tenant.
 */
export const ASSET_BUILTIN_OUT_OF_SERVICE_STATUS_KINDS = ['undeployable', 'archived'] as const;

const dayWindow = z.number().int().min(1).max(3650);

export const assetConditionsSchema = z.object({
  pending_patches_at_least: z
    .number()
    .int()
    .min(1)
    .max(100_000)
    .optional()
    .describe(
      'Matches when the device reports at least this many pending patches. The count is the OS + software split when either is reported, otherwise the single pending_patches total — the same derivation the asset detail page shows. Devices with no RMM agent never match.'
    ),
  has_failed_patches: z
    .boolean()
    .optional()
    .describe(
      'True matches devices reporting more than zero failed patches; false matches devices reporting exactly zero. Devices that report no failed-patch count at all match neither.'
    ),
  agent_status: z
    .enum(ASSET_AGENT_STATUSES)
    .optional()
    .describe(
      "Matches the agent status recorded by the RMM sync. 'unknown' matches only devices stored with that literal status, never devices with no status at all."
    ),
  not_seen_for_days: dayWindow
    .optional()
    .describe('Matches devices last seen by the RMM longer ago than this many days. Devices never seen do not match.'),
  last_reboot_older_than_days: dayWindow
    .optional()
    .describe('Matches devices whose last reported reboot is older than this many days. Devices with no reported reboot time do not match.'),
  warranty_ends_within_days: z
    .number()
    .int()
    .min(0)
    .max(3650)
    .optional()
    .describe(
      'Matches devices whose warranty_end_date falls on or before this many days from now — already-expired warranties included. Devices with no warranty end date do not match.'
    ),
  disk_utilization_at_least_percent: z
    .number()
    .min(1)
    .max(100)
    .optional()
    .describe(
      'Matches devices with at least one disk measured at or above this utilisation. Disks reported with capacity only (no used space) are ignored rather than read as 0%.'
    ),
  antivirus_status: z
    .string()
    .min(1)
    .max(50)
    .optional()
    .describe(
      `Matches the antivirus status stored on the device's workstation or server record, ignoring case. AlgaPSA's own vocabulary is ${ASSET_ANTIVIRUS_STATUSES.join(', ')}, but a provider that reports its own word (Level.io sends values such as good) is stored verbatim, so this accepts any stored value. Devices reporting no antivirus status do not match.`
    ),
});

export type AssetConditions = z.infer<typeof assetConditionsSchema>;

/**
 * Which devices the conditions are evaluated over. `rmm_managed` mirrors
 * `applyAssetListFilters`: managed means both rmm_provider and rmm_device_id
 * are present, so a half-written mapping does not count as managed.
 *
 * `include_out_of_service` is the one place this deliberately differs from the
 * MSP asset list, which shows every status. A device keeps its last reported
 * patch counts after it is retired, so a monthly "ticket the devices with
 * pending updates" run would raise work for hardware that left the floor
 * months ago. Retired and inactive devices are therefore excluded unless asked
 * for — but only where the registry says so unambiguously; see
 * ASSET_OUT_OF_SERVICE_STATUS_KINDS for why a custom `undeployable` status
 * does not count.
 */
export const assetConditionScopeSchema = z.object({
  client_id: z.string().uuid().optional().describe('Restrict to one client'),
  asset_type: z.string().min(1).optional().describe('Restrict to one asset type slug, e.g. workstation'),
  asset_types: z.array(z.string().min(1)).optional().describe('Restrict to any of several asset type slugs'),
  rmm_managed: z.boolean().optional().describe('True restricts to RMM-managed devices, false to unmanaged ones'),
  include_out_of_service: z
    .boolean()
    .optional()
    .describe(
      'Include devices that have left service: the builtin Inactive and Retired statuses, and any tenant status of kind archived. Off by default, so automation does not raise work for hardware that is no longer on the floor. Devices with no status, a status the registry does not define, or a custom status of kind undeployable are always included — statuses carried over from before the status registry existed were all recorded as undeployable, so that kind alone does not mean a device has left service.'
    ),
});

export type AssetConditionScope = z.infer<typeof assetConditionScopeSchema>;

/**
 * Where a paged read left off, in the order {@link buildAssetConditionQuery}
 * imposes. A cursor, not an offset: a caller that has to scan past rows a
 * record-level decision refuses would otherwise re-sort and re-skip the whole
 * matching set on every page.
 */
export interface AssetConditionCursor {
  name: string | null;
  asset_id: string;
}

export interface AssetConditionQueryOptions {
  /**
   * Connection or transaction the query runs on. Taken instead of a prebuilt
   * TenantDb because the derived patch counts and the disk-utilisation
   * predicate are raw fragments, which need the connection to bind.
   */
  conn: Knex | Knex.Transaction;
  tenant: string;
  /** Injected clock, so every day-window cutoff in one call shares an instant. */
  now: Date;
  conditions?: AssetConditions | null;
  scope?: AssetConditionScope | null;
  /** Resume after this row instead of at the first match. */
  after?: AssetConditionCursor | null;
}

const WORKSTATION = 'wa';
const SERVER = 'sa';

/** The extension column, from whichever of the two extension rows exists. */
function extension(column: string, fallback?: string): string {
  const coalesced = `COALESCE("${WORKSTATION}"."${column}", "${SERVER}"."${column}")`;
  return fallback === undefined ? coalesced : `COALESCE("${WORKSTATION}"."${column}", "${SERVER}"."${column}", ${fallback})`;
}

/**
 * The pending count the product already shows, in SQL: the OS + software split
 * when either is reported, else the single total. Null for an unmanaged device,
 * matching `patchSummary` in packages/assets — a stale count left on a device
 * whose agent was removed is not a pending patch.
 */
const PATCH_SPLIT = `(${extension('pending_os_patches', '0')} + ${extension('pending_software_patches', '0')})`;
export const ASSET_PENDING_PATCHES_SQL = `CASE
    WHEN "assets"."rmm_provider" IS NULL THEN NULL
    WHEN ${PATCH_SPLIT} > 0 THEN ${PATCH_SPLIT}
    ELSE ${extension('pending_patches')}
  END`;
export const ASSET_FAILED_PATCHES_SQL = `CASE WHEN "assets"."rmm_provider" IS NULL THEN NULL ELSE ${extension('failed_patches')} END`;

const LAST_REBOOT_SQL = extension('last_reboot_at');
const ANTIVIRUS_SQL = extension('antivirus_status');

/**
 * disk_usage as an array no matter what the provider wrote: an object or a
 * scalar would make `jsonb_array_elements` raise rather than not match.
 */
const DISK_USAGE_SQL = `CASE WHEN jsonb_typeof(${extension('disk_usage')}) = 'array' THEN ${extension('disk_usage')} ELSE '[]'::jsonb END`;

/**
 * Row-local EXISTS over this device's own disk array — no table is read, so
 * the predicate stays inside the single-shard plan Citus routes the
 * tenant-scoped query to. A disk with no numeric utilization_percent is
 * skipped, never read as zero.
 */
const DISK_UTILIZATION_PREDICATE = `EXISTS (
    SELECT 1 FROM jsonb_array_elements(${DISK_USAGE_SQL}) AS disk(entry)
    WHERE jsonb_typeof(disk.entry -> 'utilization_percent') = 'number'
      AND (disk.entry ->> 'utilization_percent')::numeric >= ?
  )`;

/** The assets query the conditions are applied to, with its extension rows and client joined. */
export function assetConditionBaseQuery(options: Pick<AssetConditionQueryOptions, 'conn' | 'tenant'>): Knex.QueryBuilder {
  const db = tenantDb(options.conn, options.tenant);
  const query = db.table('assets');
  // Every join carries the tenant predicate: under Citus a join without the
  // shard key fans out across shards.
  db.tenantJoin(query, `workstation_assets as ${WORKSTATION}`, `${WORKSTATION}.asset_id`, 'assets.asset_id', { type: 'left' });
  db.tenantJoin(query, `server_assets as ${SERVER}`, `${SERVER}.asset_id`, 'assets.asset_id', { type: 'left' });
  db.tenantJoin(query, 'clients', 'clients.client_id', 'assets.client_id', { type: 'left' });
  return query;
}

function daysBefore(now: Date, days: number): string {
  return new Date(now.getTime() - days * 86_400_000).toISOString();
}

function daysAfter(now: Date, days: number): string {
  return new Date(now.getTime() + days * 86_400_000).toISOString();
}

/**
 * The scope predicates, AND-ed onto the query.
 *
 * Out-of-service devices are excluded with a correlated NOT EXISTS rather than
 * a join: it costs nothing on the calls that do not ask for it, and it has the
 * NULL semantics a scope needs in the opposite direction to a condition — a
 * device whose status is null, names a status the registry does not define, or
 * names a custom status the registry only inferred a kind for, is KEPT. A
 * scope must not silently hide assets. The tenant is bound inside the subquery
 * as well as outside so Citus can route it to one shard (asset_statuses is
 * tenant-distributed and colocated with assets).
 */
export function applyAssetConditionScope(
  query: Knex.QueryBuilder,
  options: Pick<AssetConditionQueryOptions, 'conn' | 'tenant' | 'scope'>
): Knex.QueryBuilder {
  // Note the default holds with no scope at all: omitting the scope must not
  // widen the selection to retired hardware.
  const scope = options.scope ?? {};

  if (!scope.include_out_of_service) {
    query.whereNotExists(
      options.conn
        .select(options.conn.raw('1'))
        .from('asset_statuses')
        .where('asset_statuses.tenant', options.tenant)
        .whereRaw('"asset_statuses"."slug" = "assets"."status"')
        .where(function leftService() {
          this.whereIn('asset_statuses.kind', [...ASSET_OUT_OF_SERVICE_STATUS_KINDS])
            .orWhere(function builtinLifecycle() {
              this.where('asset_statuses.is_builtin', true)
                .whereIn('asset_statuses.kind', [...ASSET_BUILTIN_OUT_OF_SERVICE_STATUS_KINDS]);
            });
        })
    );
  }

  if (scope.client_id) {
    query.where('assets.client_id', scope.client_id);
  }

  const types = Array.from(new Set(scope.asset_types?.length ? scope.asset_types : scope.asset_type ? [scope.asset_type] : []));
  if (types.length === 1) {
    query.where('assets.asset_type', types[0]);
  } else if (types.length > 1) {
    query.whereIn('assets.asset_type', types);
  }

  if (scope.rmm_managed !== undefined) {
    if (scope.rmm_managed) {
      query.whereNotNull('assets.rmm_provider').whereNotNull('assets.rmm_device_id');
    } else {
      query.where(function unmanaged() {
        this.whereNull('assets.rmm_provider').orWhereNull('assets.rmm_device_id');
      });
    }
  }

  return query;
}

/**
 * The condition predicates, AND-ed onto a query built by
 * {@link assetConditionBaseQuery}. Supplying no condition adds no predicate.
 */
export function applyAssetConditions(
  query: Knex.QueryBuilder,
  options: AssetConditionQueryOptions
): Knex.QueryBuilder {
  applyAssetConditionScope(query, options);

  const conditions = options.conditions;
  if (!conditions) return query;

  if (conditions.pending_patches_at_least !== undefined) {
    query.whereRaw(`(${ASSET_PENDING_PATCHES_SQL}) >= ?`, [conditions.pending_patches_at_least]);
  }

  if (conditions.has_failed_patches !== undefined) {
    // `false` asks for a reported zero, not for "nothing reported".
    query.whereRaw(`(${ASSET_FAILED_PATCHES_SQL}) ${conditions.has_failed_patches ? '>' : '='} 0`);
  }

  if (conditions.agent_status !== undefined) {
    query.where('assets.agent_status', conditions.agent_status);
  }

  if (conditions.not_seen_for_days !== undefined) {
    query.whereRaw('"assets"."last_seen_at" < ?::timestamptz', [daysBefore(options.now, conditions.not_seen_for_days)]);
  }

  if (conditions.last_reboot_older_than_days !== undefined) {
    query.whereRaw(`${LAST_REBOOT_SQL} < ?::timestamptz`, [daysBefore(options.now, conditions.last_reboot_older_than_days)]);
  }

  if (conditions.warranty_ends_within_days !== undefined) {
    query.whereRaw('"assets"."warranty_end_date" <= ?::timestamptz', [daysAfter(options.now, conditions.warranty_ends_within_days)]);
  }

  if (conditions.disk_utilization_at_least_percent !== undefined) {
    query.whereRaw(DISK_UTILIZATION_PREDICATE, [conditions.disk_utilization_at_least_percent]);
  }

  if (conditions.antivirus_status !== undefined) {
    // Case-insensitive: providers whose own word is copied through are not
    // consistent about case ('good' vs 'Good'), and a condition that misses on
    // capitalisation would read as "no device is at risk".
    query.whereRaw(`lower(${ANTIVIRUS_SQL}) = lower(?)`, [conditions.antivirus_status]);
  }

  return query;
}

/** The raw row shape {@link selectAssetConditionSignals} returns. */
export interface AssetConditionRow {
  asset_id: string;
  name: string | null;
  asset_tag: string | null;
  client_id: string | null;
  client_name: string | null;
  asset_type: string | null;
  agent_status: string | null;
  last_seen_at: Date | string | null;
  warranty_end_date: Date | string | null;
  pending_patches: number | string | null;
  failed_patches: number | string | null;
  last_reboot_at: Date | string | null;
  antivirus_status: string | null;
  disk_usage: unknown;
}

/**
 * The identity columns plus every signal a condition can match on, so a
 * matched asset can be described without a second read.
 */
export function selectAssetConditionSignals(
  query: Knex.QueryBuilder,
  options: Pick<AssetConditionQueryOptions, 'conn'>
): Knex.QueryBuilder {
  return query.select(
    'assets.asset_id',
    'assets.name',
    'assets.asset_tag',
    'assets.client_id',
    'clients.client_name',
    'assets.asset_type',
    'assets.agent_status',
    'assets.last_seen_at',
    'assets.warranty_end_date',
    options.conn.raw(`${ASSET_PENDING_PATCHES_SQL} as pending_patches`),
    options.conn.raw(`${ASSET_FAILED_PATCHES_SQL} as failed_patches`),
    options.conn.raw(`${LAST_REBOOT_SQL} as last_reboot_at`),
    options.conn.raw(`${ANTIVIRUS_SQL} as antivirus_status`),
    options.conn.raw(`${DISK_USAGE_SQL} as disk_usage`)
  );
}

/**
 * Scope + conditions + signal columns + the stable order a capped read needs.
 * Name first so a truncated list is the same truncated list next run.
 *
 * `after` resumes with a row comparison on the same two columns the order is
 * built from, which is exactly the predicate the (name, asset_id) order can be
 * satisfied from. `assets.name` has been NOT NULL since 20241112031330, so the
 * empty-string fallback only keeps the comparison total.
 */
export function buildAssetConditionQuery(options: AssetConditionQueryOptions): Knex.QueryBuilder {
  const query = assetConditionBaseQuery(options);
  applyAssetConditions(query, options);
  selectAssetConditionSignals(query, options);
  if (options.after) {
    query.whereRaw('("assets"."name", "assets"."asset_id") > (?, ?::uuid)', [
      options.after.name ?? '',
      options.after.asset_id,
    ]);
  }
  return query.orderBy('assets.name', 'asc').orderBy('assets.asset_id', 'asc');
}

export interface AssetConditionSignals {
  pending_patches: number | null;
  failed_patches: number | null;
  agent_status: string | null;
  last_seen_at: string | null;
  last_reboot_at: string | null;
  warranty_end_date: string | null;
  warranty_days_remaining: number | null;
  disk_utilization_percent: number | null;
  antivirus_status: string | null;
}

function toNumber(value: unknown): number | null {
  if (value === null || value === undefined) return null;
  const parsed = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function toIso(value: Date | string | null | undefined): string | null {
  if (!value) return null;
  const parsed = new Date(value).getTime();
  return Number.isFinite(parsed) ? new Date(parsed).toISOString() : null;
}

/**
 * The fullest measured disk, read in JS from the row's own jsonb. Disks whose
 * utilisation the provider did not report are ignored — the same choice
 * `worstStorage` makes on the asset detail page.
 */
function maxDiskUtilization(diskUsage: unknown): number | null {
  const entries = typeof diskUsage === 'string' ? safeParse(diskUsage) : diskUsage;
  if (!Array.isArray(entries)) return null;
  let worst: number | null = null;
  for (const entry of entries) {
    if (!entry || typeof entry !== 'object') continue;
    const measured = (entry as { utilization_percent?: unknown }).utilization_percent;
    if (typeof measured !== 'number' || !Number.isFinite(measured)) continue;
    if (worst === null || measured > worst) worst = measured;
  }
  return worst;
}

function safeParse(value: string): unknown {
  try {
    return JSON.parse(value);
  } catch {
    return null;
  }
}

/** Whole days until the warranty ends; negative once it has lapsed. */
export function warrantyDaysRemainingFrom(warrantyEndDate: string | null, now: Date): number | null {
  if (!warrantyEndDate) return null;
  const end = new Date(warrantyEndDate).getTime();
  return Number.isFinite(end) ? Math.round((end - now.getTime()) / 86_400_000) : null;
}

export function toAssetConditionSignals(row: AssetConditionRow, now: Date): AssetConditionSignals {
  const warrantyEndDate = toIso(row.warranty_end_date);
  return {
    pending_patches: toNumber(row.pending_patches),
    failed_patches: toNumber(row.failed_patches),
    agent_status: row.agent_status ?? null,
    last_seen_at: toIso(row.last_seen_at),
    last_reboot_at: toIso(row.last_reboot_at),
    warranty_end_date: warrantyEndDate,
    warranty_days_remaining: warrantyDaysRemainingFrom(warrantyEndDate, now),
    disk_utilization_percent: maxDiskUtilization(row.disk_usage),
    antivirus_status: row.antivirus_status ?? null,
  };
}

/** Which signal each condition reads, so a caller can ask whether it may be read at all. */
export const ASSET_CONDITION_SIGNAL_FIELDS: Readonly<Record<keyof AssetConditions, keyof AssetConditionSignals>> = {
  pending_patches_at_least: 'pending_patches',
  has_failed_patches: 'failed_patches',
  agent_status: 'agent_status',
  not_seen_for_days: 'last_seen_at',
  last_reboot_older_than_days: 'last_reboot_at',
  warranty_ends_within_days: 'warranty_end_date',
  disk_utilization_at_least_percent: 'disk_utilization_percent',
  antivirus_status: 'antivirus_status',
};

/** A matched device with its identity, as the caller of a conditions query describes it. */
export interface AssetConditionSignalRecord extends AssetConditionSignals {
  asset_id: string;
  name: string | null;
  asset_tag: string | null;
  client_id: string | null;
  client_name: string | null;
  asset_type: string | null;
}

/**
 * Where each value in an {@link AssetConditionSignalRecord} came from, so the
 * asset read policy can be applied to the flattened row the way it is applied
 * to an asset the UI or REST returns.
 *
 * The signal columns are not `assets` columns: they are COALESCEd out of
 * `workstation_assets` / `server_assets`, which the canonical asset descriptor
 * declares as the `extension_data` child keyed by `asset_type`. Naming those
 * sources here is what makes a rule spelled `values.extension_data.failed_patches`
 * (the spelling the REST asset endpoints honour) reach this shape, and what
 * makes the derived values — days remaining from the warranty date, the worst
 * measured disk from the raw array — fall with their source rather than
 * outliving it. A derived field whose source is hidden becomes null; a hidden
 * identity suppresses the whole row.
 */
export function assetConditionSignalsRecordSource(assetType: string | null | undefined): RedactableRecordSource {
  const extension = assetSecurityRecordSource(assetType ?? '');
  const fromExtension = (field: string) => (extension ? [{ source: extension, field }] : []);
  const fromAsset = (field: string) => [{ source: ASSET_RECORD_SOURCE, field }];
  return {
    policySource: ASSET_RECORD_SOURCE,
    resource: ASSET_RECORD_SOURCE.resource,
    identifier: ASSET_RECORD_SOURCE.identifier,
    fields: {},
    derived: {
      name: fromAsset('name'),
      asset_tag: fromAsset('asset_tag'),
      client_id: fromAsset('client_id'),
      client_name: fromAsset('client_name'),
      asset_type: fromAsset('asset_type'),
      agent_status: fromAsset('agent_status'),
      last_seen_at: fromAsset('last_seen_at'),
      warranty_end_date: fromAsset('warranty_end_date'),
      warranty_days_remaining: fromAsset('warranty_end_date'),
      // The derivation reads the agent's presence and all three stored counts,
      // so hiding any one of them hides the count it could be reconstructed from.
      pending_patches: [
        ...fromAsset('rmm_provider'),
        ...fromExtension('pending_patches'),
        ...fromExtension('pending_os_patches'),
        ...fromExtension('pending_software_patches'),
      ],
      failed_patches: [...fromAsset('rmm_provider'), ...fromExtension('failed_patches')],
      last_reboot_at: fromExtension('last_reboot_at'),
      antivirus_status: fromExtension('antivirus_status'),
      disk_utilization_percent: fromExtension('disk_usage'),
    },
  };
}

export interface AssetConditionSignalProjection {
  /** The record as this reader may see it. */
  record: AssetConditionSignalRecord;
  /**
   * Whether this reader may read the named signal at all. A condition on a
   * signal they may not read must not select rows either: which devices came
   * back would otherwise report the hidden value.
   */
  readable: (field: keyof AssetConditionSignals) => boolean;
}

/**
 * One matched device under one read decision's field policy, or null when the
 * decision hides its identity and the row must be dropped rather than served.
 * A reader with no redactions is returned untouched and pays nothing.
 */
export function projectAssetConditionSignals(
  record: AssetConditionSignalRecord,
  redactedFields: readonly string[]
): AssetConditionSignalProjection | null {
  if (redactedFields.length === 0) return { record, readable: () => true };
  const source = assetConditionSignalsRecordSource(record.asset_type);
  const policy = createRecordProjectionPolicy(redactedFields, ASSET_RECORD_SOURCE);
  const projected = policy.project(record, source);
  if (projected === null) return null;
  // Rebuilt field by field out of the projection and nothing else: a value the
  // policy withheld has no path back from the raw row. Only the asset's own id
  // is taken from it, and a decision that hides the identity has already
  // returned null above.
  return {
    record: {
      asset_id: record.asset_id,
      name: projected.name ?? null,
      asset_tag: projected.asset_tag ?? null,
      client_id: projected.client_id ?? null,
      client_name: projected.client_name ?? null,
      asset_type: projected.asset_type ?? null,
      pending_patches: projected.pending_patches ?? null,
      failed_patches: projected.failed_patches ?? null,
      agent_status: projected.agent_status ?? null,
      last_seen_at: projected.last_seen_at ?? null,
      last_reboot_at: projected.last_reboot_at ?? null,
      warranty_end_date: projected.warranty_end_date ?? null,
      warranty_days_remaining: projected.warranty_days_remaining ?? null,
      disk_utilization_percent: projected.disk_utilization_percent ?? null,
      antivirus_status: projected.antivirus_status ?? null,
    },
    readable: (field) => policy.readable(field, source),
  };
}
