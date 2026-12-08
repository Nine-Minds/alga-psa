/**
 * The condition set is answered by one query shared with the recurring-ticket
 * asset rules, so the contract pinned here is the SQL itself: every predicate
 * is tenant-scoped, the derived patch count matches the one the asset pages
 * show, and an unknown signal never satisfies a condition.
 *
 * No database is contacted — knex is used purely as a SQL compiler, the way
 * packages/assets/src/lib/assetListFilters.test.ts does.
 */
import { describe, expect, it } from 'vitest';
import knexDefault from 'knex';
import type { Knex } from 'knex';

import {
  applyAssetConditions,
  assetConditionBaseQuery,
  assetConditionScopeSchema,
  assetConditionsSchema,
  buildAssetConditionQuery,
  toAssetConditionSignals,
  warrantyDaysRemainingFrom,
  type AssetConditionRow,
  type AssetConditions,
  type AssetConditionScope,
} from '../assetConditions';

const TENANT = '11111111-1111-4111-8111-111111111111';
const NOW = new Date('2026-12-07T12:00:00.000Z');

function compiler(): Knex {
  return knexDefault({ client: 'pg' });
}

function build(conditions?: AssetConditions, scope?: AssetConditionScope): string {
  const conn = compiler();
  const query = assetConditionBaseQuery({ conn, tenant: TENANT });
  applyAssetConditions(query, { conn, tenant: TENANT, now: NOW, conditions, scope });
  return query.toString();
}

const row = (overrides: Partial<AssetConditionRow> = {}): AssetConditionRow => ({
  asset_id: '22222222-2222-4222-8222-222222222222',
  name: 'WS-001',
  asset_tag: 'WS-001',
  client_id: '33333333-3333-4333-8333-333333333333',
  client_name: 'Acme',
  asset_type: 'workstation',
  agent_status: null,
  last_seen_at: null,
  warranty_end_date: null,
  pending_patches: null,
  failed_patches: null,
  last_reboot_at: null,
  antivirus_status: null,
  disk_usage: [],
  ...overrides,
});

describe('assetConditionBaseQuery', () => {
  it('joins both extension tables and the client with the tenant predicate on every join', () => {
    const sql = build();

    expect(sql).toContain('left join "workstation_assets" as "wa"');
    expect(sql).toContain('left join "server_assets" as "sa"');
    expect(sql).toContain('left join "clients"');
    // Without the shard key on a join, Citus fans the query out to every shard.
    expect(sql).toContain('"wa"."tenant" = "assets"."tenant"');
    expect(sql).toContain('"sa"."tenant" = "assets"."tenant"');
    expect(sql).toContain('"clients"."tenant" = "assets"."tenant"');
    expect(sql).toContain(`where "assets"."tenant" = '${TENANT}'`);
  });

  it('adds no condition predicate when no condition is given', () => {
    const sql = build({}, { include_out_of_service: true });

    expect(sql).not.toContain('pending');
    expect(sql).not.toContain('exists');
    expect(sql).not.toContain('"assets"."client_id" =');
    expect(sql).not.toContain('"assets"."asset_type"');
  });
});

describe('out-of-service scope', () => {
  it('excludes inactive and retired devices by default, with the tenant bound inside', () => {
    // A retired device keeps its last reported patch counts, so a monthly run
    // must not raise work for hardware that has left the floor.
    const sql = build();

    expect(sql).toContain('not exists (select 1 from "asset_statuses"');
    // Citus routes to one shard only when the tenant is bound inside too.
    expect(sql).toContain(`"asset_statuses"."tenant" = '${TENANT}'`);
    expect(sql).toContain('"asset_statuses"."slug" = "assets"."status"');
    expect(sql).toContain(`"asset_statuses"."is_builtin" = true and "asset_statuses"."kind" in ('undeployable', 'archived')`);
  });

  it('does not treat a status carried over from before the registry as out of service', () => {
    // The status-registry migration inserted every pre-existing free-text
    // `assets.status` value as a CUSTOM status of kind undeployable so nothing
    // was lost, which means a fleet whose live machines said "Deployed" now
    // owns an undeployable status describing hardware still on the floor.
    // `archived` is excluded whoever defined it — the migration never writes
    // it — while `undeployable` only counts on a builtin status.
    const sql = build();

    expect(sql).toContain(`"asset_statuses"."kind" in ('archived') or (`);
    expect(sql.match(/'undeployable'/g)).toHaveLength(1);
    expect(sql).toContain(`"asset_statuses"."is_builtin" = true and "asset_statuses"."kind" in ('undeployable', 'archived')`);
  });

  it('holds that default when no scope object is given at all', () => {
    // Omitting the scope must not widen the selection to retired hardware.
    const conn = compiler();
    const query = assetConditionBaseQuery({ conn, tenant: TENANT });
    applyAssetConditions(query, { conn, tenant: TENANT, now: NOW });

    expect(query.toString()).toContain('not exists (select 1 from "asset_statuses"');
  });

  it('drops the exclusion when every status is asked for', () => {
    expect(build({}, { include_out_of_service: true })).not.toContain('asset_statuses');
  });

  it('keeps a device whose status the registry does not define', () => {
    // NOT EXISTS, not a join: a null or unregistered status finds no row to
    // exclude on, so the device stays. A scope must never hide assets.
    const sql = build();

    expect(sql).not.toContain('inner join "asset_statuses"');
    expect(sql).not.toContain('"asset_statuses"."kind" is null');
  });
});

describe('derived patch counts', () => {
  it('prefers the OS + software split and falls back to the single total', () => {
    const sql = build({ pending_patches_at_least: 10 });

    // Exactly patchSummary in packages/assets/src/lib/assetSignals.ts: the
    // split when either part is reported, otherwise pending_patches.
    expect(sql).toContain('COALESCE("wa"."pending_os_patches", "sa"."pending_os_patches", 0)');
    expect(sql).toContain('COALESCE("wa"."pending_software_patches", "sa"."pending_software_patches", 0)');
    expect(sql).toContain('ELSE COALESCE("wa"."pending_patches", "sa"."pending_patches")');
    expect(sql).toMatch(/>= 10/);
  });

  it('reads no patch count at all for a device with no RMM agent', () => {
    // A stale count left behind when the agent was removed is not a pending patch.
    expect(build({ pending_patches_at_least: 1 })).toContain('WHEN "assets"."rmm_provider" IS NULL THEN NULL');
    expect(build({ has_failed_patches: true })).toContain('CASE WHEN "assets"."rmm_provider" IS NULL THEN NULL');
  });

  it('asks for a reported zero when has_failed_patches is false', () => {
    expect(build({ has_failed_patches: true })).toMatch(/\) > 0/);
    expect(build({ has_failed_patches: false })).toMatch(/\) = 0/);
  });
});

describe('condition predicates', () => {
  it('matches the agent status literally, so no status at all never matches', () => {
    const sql = build({ agent_status: 'offline' });

    expect(sql).toContain(`"assets"."agent_status" = 'offline'`);
    expect(sql).not.toContain('is null');
  });

  it("matches 'unknown' only against the stored literal", () => {
    const sql = build({ agent_status: 'unknown' });

    expect(sql).toContain(`"assets"."agent_status" = 'unknown'`);
    expect(sql).not.toContain('"assets"."agent_status" is null');
  });

  it('turns day windows into an absolute cutoff from the injected clock', () => {
    expect(build({ not_seen_for_days: 14 })).toContain(`"assets"."last_seen_at" < '2026-11-23T12:00:00.000Z'`);
    expect(build({ last_reboot_older_than_days: 30 }))
      .toContain(`COALESCE("wa"."last_reboot_at", "sa"."last_reboot_at") < '2026-11-07T12:00:00.000Z'`);
    expect(build({ warranty_ends_within_days: 60 }))
      .toContain(`"assets"."warranty_end_date" <= '2027-02-05T12:00:00.000Z'`);
  });

  it('never matches a device with no value for a date condition', () => {
    // `null < cutoff` is unknown in SQL, and nothing here widens it with an
    // "or is null" the way the audit filters deliberately do.
    for (const sql of [
      build({ not_seen_for_days: 14 }),
      build({ last_reboot_older_than_days: 30 }),
      build({ warranty_ends_within_days: 60 }),
    ]) {
      expect(sql).not.toContain('is null');
    }
  });

  it('reads disk utilisation from the row\'s own jsonb, skipping unmeasured disks', () => {
    const sql = build({ disk_utilization_at_least_percent: 85 });

    expect(sql).toContain('EXISTS (');
    expect(sql).toContain('jsonb_array_elements(');
    // A provider that reports capacity only leaves utilization_percent absent
    // or null; it must not be read as 0%.
    expect(sql).toContain(`jsonb_typeof(disk.entry -> 'utilization_percent') = 'number'`);
    expect(sql).toContain(`(disk.entry ->> 'utilization_percent')::numeric >= 85`);
    // A provider that wrote an object or a scalar must not make the query raise.
    expect(sql).toContain(`WHEN jsonb_typeof(COALESCE("wa"."disk_usage", "sa"."disk_usage")) = 'array'`);
    expect(sql).toContain(`ELSE '[]'::jsonb`);
  });

  it('matches antivirus status across whichever extension row exists, ignoring case', () => {
    // The column is a plain varchar with no check constraint and Level.io
    // copies the provider's own word through, so the stored value may differ
    // in case from the one the author typed.
    expect(build({ antivirus_status: 'at_risk' }))
      .toContain(`lower(COALESCE("wa"."antivirus_status", "sa"."antivirus_status")) = lower('at_risk')`);
  });

  it('matches a provider vocabulary outside AlgaPSA\'s own three values', () => {
    // Level.io stores device.security.antivirus_status verbatim — 'good' is a
    // real stored value, and an enum here would make those devices
    // unselectable.
    expect(assetConditionsSchema.parse({ antivirus_status: 'good' })).toEqual({ antivirus_status: 'good' });
    expect(build({ antivirus_status: 'good' })).toContain(`lower('good')`);
  });

  it('ANDs every supplied condition', () => {
    // Scoped to every status so the only predicates left are the conditions:
    // the out-of-service scope has an OR of its own (see its own tests).
    const sql = build({
      pending_patches_at_least: 5,
      has_failed_patches: true,
      agent_status: 'online',
      not_seen_for_days: 2,
      last_reboot_older_than_days: 30,
      warranty_ends_within_days: 90,
      disk_utilization_at_least_percent: 90,
      antivirus_status: 'protected',
    }, { include_out_of_service: true });

    expect(sql).not.toContain(' or ');
    expect(sql.match(/ and /g)?.length).toBeGreaterThanOrEqual(8);
  });
});

describe('scope predicates', () => {
  it('scopes to a client and a single asset type', () => {
    const sql = build({}, { client_id: TENANT, asset_type: 'workstation' });

    expect(sql).toContain(`"assets"."client_id" = '${TENANT}'`);
    expect(sql).toContain(`"assets"."asset_type" = 'workstation'`);
  });

  it('matches several asset types with one IN predicate and drops duplicates', () => {
    const sql = build({}, { asset_types: ['workstation', 'server', 'workstation'] });

    expect(sql).toContain(`"assets"."asset_type" in ('workstation', 'server')`);
    expect(sql.match(/"assets"\."asset_type"/g)).toHaveLength(1);
  });

  it('treats unmanaged as "missing either RMM column", mirroring the asset list', () => {
    const managed = build({}, { rmm_managed: true });
    const unmanaged = build({}, { rmm_managed: false });

    expect(managed).toContain('"assets"."rmm_provider" is not null');
    expect(managed).toContain('"assets"."rmm_device_id" is not null');
    expect(unmanaged).toContain('"assets"."rmm_provider" is null or "assets"."rmm_device_id" is null');
  });
});

describe('buildAssetConditionQuery', () => {
  it('selects every matched signal and orders stably', () => {
    const conn = compiler();
    const sql = buildAssetConditionQuery({
      conn,
      tenant: TENANT,
      now: NOW,
      conditions: { pending_patches_at_least: 1 },
    }).limit(101).toString();

    for (const alias of ['pending_patches', 'failed_patches', 'last_reboot_at', 'antivirus_status', 'disk_usage']) {
      expect(sql).toContain(`as ${alias}`);
    }
    expect(sql).toContain('"clients"."client_name"');
    // Same tiebreak as clients.search: a truncated page is the same page next run.
    expect(sql).toContain('order by "assets"."name" asc, "assets"."asset_id" asc');
    expect(sql).toContain('limit 101');
  });
});

describe('assetConditionsSchema', () => {
  it('accepts an empty condition set as "every asset in scope"', () => {
    expect(assetConditionsSchema.parse({})).toEqual({});
  });

  it('refuses meaningless thresholds', () => {
    expect(() => assetConditionsSchema.parse({ pending_patches_at_least: 0 })).toThrow();
    expect(() => assetConditionsSchema.parse({ not_seen_for_days: 0 })).toThrow();
    expect(() => assetConditionsSchema.parse({ last_reboot_older_than_days: -1 })).toThrow();
    expect(() => assetConditionsSchema.parse({ disk_utilization_at_least_percent: 0 })).toThrow();
    expect(() => assetConditionsSchema.parse({ disk_utilization_at_least_percent: 101 })).toThrow();
    // agent_status stays an enum: every provider is normalised to that closed
    // set, unlike antivirus_status.
    expect(() => assetConditionsSchema.parse({ agent_status: 'sleeping' })).toThrow();
    expect(() => assetConditionsSchema.parse({ antivirus_status: '' })).toThrow();
  });

  it('allows a warranty window of zero days — "already due or expired"', () => {
    expect(assetConditionsSchema.parse({ warranty_ends_within_days: 0 })).toEqual({ warranty_ends_within_days: 0 });
  });

  it('documents every condition, so the designer can label it', () => {
    const shape = assetConditionsSchema.shape as Record<string, { description?: string }>;
    expect(Object.keys(shape)).toHaveLength(8);
    for (const [key, field] of Object.entries(shape)) {
      expect(field.description, key).toBeTruthy();
    }
    for (const [key, field] of Object.entries(assetConditionScopeSchema.shape as Record<string, { description?: string }>)) {
      expect(field.description, key).toBeTruthy();
    }
  });
});

describe('toAssetConditionSignals', () => {
  it('reports nothing for a device that reports nothing', () => {
    expect(toAssetConditionSignals(row(), NOW)).toEqual({
      pending_patches: null,
      failed_patches: null,
      agent_status: null,
      last_seen_at: null,
      last_reboot_at: null,
      warranty_end_date: null,
      warranty_days_remaining: null,
      disk_utilization_percent: null,
      antivirus_status: null,
    });
  });

  it('reports the fullest measured disk and ignores capacity-only disks', () => {
    const signals = toAssetConditionSignals(row({
      disk_usage: [
        { name: 'C:', total_gb: 500, utilization_percent: 71.4 },
        { name: 'D:', total_gb: 1000 },
        { name: 'E:', total_gb: 250, utilization_percent: null },
      ],
    }), NOW);

    expect(signals.disk_utilization_percent).toBe(71.4);
  });

  it('reads disk_usage whether the driver hands back jsonb or its text', () => {
    expect(toAssetConditionSignals(row({ disk_usage: '[{"name":"C:","utilization_percent":92}]' }), NOW)
      .disk_utilization_percent).toBe(92);
    expect(toAssetConditionSignals(row({ disk_usage: '{"not":"an array"}' }), NOW).disk_utilization_percent).toBeNull();
    expect(toAssetConditionSignals(row({ disk_usage: 'not json' }), NOW).disk_utilization_percent).toBeNull();
    expect(toAssetConditionSignals(row({ disk_usage: null }), NOW).disk_utilization_percent).toBeNull();
  });

  it('normalises counts and timestamps the pg driver may hand back as text or Date', () => {
    const signals = toAssetConditionSignals(row({
      pending_patches: '14',
      failed_patches: 0,
      agent_status: 'offline',
      last_seen_at: new Date('2026-11-01T08:30:00.000Z'),
      last_reboot_at: '2026-09-02T00:00:00.000Z',
      antivirus_status: 'at_risk',
    }), NOW);

    expect(signals).toMatchObject({
      pending_patches: 14,
      failed_patches: 0,
      agent_status: 'offline',
      last_seen_at: '2026-11-01T08:30:00.000Z',
      last_reboot_at: '2026-09-02T00:00:00.000Z',
      antivirus_status: 'at_risk',
    });
  });

  it('counts warranty days forward and backward from the injected clock', () => {
    expect(toAssetConditionSignals(row({ warranty_end_date: '2027-01-06T12:00:00.000Z' }), NOW)
      .warranty_days_remaining).toBe(30);
    expect(toAssetConditionSignals(row({ warranty_end_date: '2026-11-07T12:00:00.000Z' }), NOW)
      .warranty_days_remaining).toBe(-30);
    expect(warrantyDaysRemainingFrom(null, NOW)).toBeNull();
    expect(warrantyDaysRemainingFrom('not a date', NOW)).toBeNull();
  });
});
