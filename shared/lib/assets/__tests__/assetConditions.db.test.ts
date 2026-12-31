/**
 * The condition query against real Postgres.
 *
 * Its sibling suite compiles the same query with an offline knex and asserts
 * on the SQL string, which cannot tell a correct fragment from one Postgres
 * would reject or quietly read differently: the patch-derivation CASE over two
 * COALESCEd extension tables, the row-local EXISTS over a jsonb disk array
 * whose shape no constraint guarantees, the correlated NOT EXISTS on the
 * status registry, the case-folded antivirus comparison and the keyset row
 * comparison are all raw. Here they execute, over rows seeded for the edges
 * that matter — so a column rename or a jsonb retype fails this suite rather
 * than every scheduled run on the workflow worker.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import type { Knex } from 'knex';

import { createTestDbConnection, createTenant } from '../../../workflow/runtime/actions/__tests__/_dbTestUtils';
import { insertTestAssets } from '../../../test-utils/assetFixtures';
import { buildAssetConditionQuery, type AssetConditionQueryOptions } from '../assetConditions';

const NOW = new Date('2026-12-07T12:00:00.000Z');
const iso = (daysFromNow: number) => new Date(NOW.getTime() + daysFromNow * 86_400_000).toISOString();

let db: Knex;
let tenant: string;
let otherTenant: string;
let clientId: string;
let otherClientId: string;

/** Names of the matched devices, in the query's own order. */
async function names(options: Partial<AssetConditionQueryOptions> = {}): Promise<string[]> {
  const rows = await buildAssetConditionQuery({
    conn: db,
    tenant,
    now: NOW,
    ...options,
  }) as unknown as Array<{ name: string }>;
  return rows.map((row) => row.name);
}

async function seedClient(db: Knex, tenantId: string, name: string): Promise<string> {
  const client_id = randomUUID();
  await db('clients').insert({ tenant: tenantId, client_id, client_name: name, billing_cycle: 'monthly' });
  return client_id;
}

/** One asset plus the extension row its type implies. */
async function seedAsset(input: {
  tenantId?: string;
  clientId?: string;
  name: string;
  type?: 'workstation' | 'server' | 'printer';
  status?: string;
  rmm?: boolean;
  agent_status?: string | null;
  last_seen_at?: string | null;
  warranty_end_date?: string | null;
  extension?: Record<string, unknown>;
}): Promise<void> {
  const tenantId = input.tenantId ?? tenant;
  const asset_id = randomUUID();
  const type = input.type ?? 'workstation';
  const managed = input.rmm ?? true;
  await insertTestAssets(db, {
    tenant: tenantId,
    asset_id,
    client_id: input.clientId ?? clientId,
    asset_type: type,
    asset_tag: `TAG-${input.name}`,
    name: input.name,
    status: input.status ?? 'active',
    rmm_provider: managed ? 'ninjaone' : null,
    rmm_device_id: managed ? `dev-${asset_id}` : null,
    agent_status: input.agent_status ?? null,
    last_seen_at: input.last_seen_at ?? null,
    warranty_end_date: input.warranty_end_date ?? null,
  });
  if (type === 'printer') return;
  await db(`${type}_assets`).insert({ tenant: tenantId, asset_id, ...(input.extension ?? {}) });
}

beforeAll(async () => {
  db = await createTestDbConnection();
  tenant = await createTenant(db, 'Asset conditions');
  otherTenant = await createTenant(db, 'Other tenant');
  clientId = await seedClient(db, tenant, 'Acme');
  otherClientId = await seedClient(db, tenant, 'Globex');
  const otherTenantClient = await seedClient(db, otherTenant, 'Not ours');

  // The status registry as the migration leaves it: the builtins, plus every
  // pre-existing free-text value as a CUSTOM status of kind undeployable.
  await db('asset_statuses').insert([
    { tenant, slug: 'active', label: 'Active', kind: 'deployable', is_builtin: true },
    { tenant, slug: 'inactive', label: 'Inactive', kind: 'undeployable', is_builtin: true },
    { tenant, slug: 'retired', label: 'Retired', kind: 'archived', is_builtin: true },
    { tenant, slug: 'Deployed', label: 'Deployed', kind: 'undeployable', is_builtin: false },
    { tenant, slug: 'disposed', label: 'Disposed', kind: 'archived', is_builtin: false },
  ]);

  await Promise.all([
    // Patch derivation: the split wins when either part is reported.
    seedAsset({ name: 'split', extension: { pending_os_patches: 7, pending_software_patches: 5, pending_patches: 1 } }),
    // Only the single total reported.
    seedAsset({ name: 'total-only', extension: { pending_patches: 11 } }),
    // Both parts explicitly zero: the split is reported as zero, so the total
    // behind it is what the product shows.
    seedAsset({ name: 'zero-split', extension: { pending_os_patches: 0, pending_software_patches: 0, pending_patches: 9 } }),
    // Agent removed, stale counts left behind: never a pending patch.
    seedAsset({ name: 'unmanaged', rmm: false, extension: { pending_patches: 40, failed_patches: 3 } }),
    // Nothing reported at all.
    seedAsset({ name: 'silent', extension: {} }),
    // A server, to prove the COALESCE reaches the other extension table.
    seedAsset({ name: 'server-split', type: 'server', extension: { pending_os_patches: 20, failed_patches: 2 } }),
    // No extension row of either kind.
    seedAsset({ name: 'printer', type: 'printer' }),
    seedAsset({ name: 'failed-some', extension: { failed_patches: 4 } }),
    seedAsset({ name: 'failed-none', extension: { failed_patches: 0 } }),

    // Disks. The column is jsonb with no shape constraint.
    seedAsset({ name: 'disk-full', extension: { disk_usage: JSON.stringify([{ name: 'C:', utilization_percent: 93.4 }]) } }),
    seedAsset({ name: 'disk-roomy', extension: { disk_usage: JSON.stringify([{ name: 'C:', utilization_percent: 12 }]) } }),
    // Capacity only: ignored, never read as 0%.
    seedAsset({ name: 'disk-capacity-only', extension: { disk_usage: JSON.stringify([{ name: 'C:', total_gb: 500 }]) } }),
    // A provider that wrote an object, and one that wrote a string: the
    // predicate must not raise on either.
    seedAsset({ name: 'disk-object', extension: { disk_usage: JSON.stringify({ 'C:': 99 }) } }),
    seedAsset({ name: 'disk-scalar', extension: { disk_usage: JSON.stringify('unavailable') } }),
    // Utilisation present but not a number.
    seedAsset({ name: 'disk-text', extension: { disk_usage: JSON.stringify([{ name: 'C:', utilization_percent: '97' }]) } }),

    // Antivirus: AlgaPSA's own vocabulary and a provider's own word.
    seedAsset({ name: 'av-at-risk', extension: { antivirus_status: 'at_risk' } }),
    seedAsset({ name: 'av-shouting', extension: { antivirus_status: 'AT_RISK' } }),
    seedAsset({ name: 'av-level', extension: { antivirus_status: 'Good' } }),

    // Time windows.
    seedAsset({ name: 'seen-long-ago', last_seen_at: iso(-45) }),
    seedAsset({ name: 'seen-today', last_seen_at: iso(0) }),
    seedAsset({ name: 'rebooted-long-ago', extension: { last_reboot_at: iso(-45) } }),
    seedAsset({ name: 'rebooted-today', extension: { last_reboot_at: iso(0) } }),
    seedAsset({ name: 'warranty-soon', warranty_end_date: iso(20) }),
    seedAsset({ name: 'warranty-lapsed', warranty_end_date: iso(-20) }),
    seedAsset({ name: 'warranty-far', warranty_end_date: iso(400) }),

    // Statuses, on their own client so a threshold chosen for them cannot
    // also sweep up the derivation fixtures above.
    seedAsset({ name: 'status-legacy-custom', clientId: otherClientId, status: 'Deployed', extension: { pending_patches: 30 } }),
    seedAsset({ name: 'status-builtin-inactive', clientId: otherClientId, status: 'inactive', extension: { pending_patches: 30 } }),
    seedAsset({ name: 'status-builtin-retired', clientId: otherClientId, status: 'retired', extension: { pending_patches: 30 } }),
    seedAsset({ name: 'status-custom-archived', clientId: otherClientId, status: 'disposed', extension: { pending_patches: 30 } }),
    seedAsset({ name: 'status-unregistered', clientId: otherClientId, status: 'whatever', extension: { pending_patches: 30 } }),

    // Scope.
    seedAsset({ name: 'other-client', clientId: otherClientId, extension: { pending_patches: 30 } }),
    seedAsset({ name: 'other-tenant', tenantId: otherTenant, clientId: otherTenantClient, extension: { pending_patches: 30 } }),
  ]);
}, 600_000);

afterAll(async () => {
  if (db) await db.destroy();
}, 60_000);

describe('asset condition query against Postgres', () => {
  it('isolates the tenant and honours the client scope', async () => {
    const matched = await names({ conditions: { pending_patches_at_least: 30 } });

    expect(matched).not.toContain('other-tenant');
    expect(matched).toContain('other-client');
    expect(await names({ conditions: { pending_patches_at_least: 30 }, scope: { client_id: clientId } }))
      .not.toContain('other-client');
  });

  it('derives the pending count the way the asset pages do', async () => {
    // 7 + 5 beats the single total of 1; the single total stands alone; a
    // reported zero split falls back to the total behind it.
    const atLeastTwelve = await names({ conditions: { pending_patches_at_least: 12 }, scope: { client_id: clientId } });
    expect(atLeastTwelve).toContain('split');
    expect(atLeastTwelve).not.toContain('total-only');
    expect(atLeastTwelve).not.toContain('zero-split');

    const atLeastNine = await names({ conditions: { pending_patches_at_least: 9 }, scope: { client_id: clientId } });
    expect(atLeastNine).toEqual(expect.arrayContaining(['split', 'total-only', 'zero-split']));

    // Twenty on the server extension table, so the COALESCE reaches both.
    expect(await names({ conditions: { pending_patches_at_least: 20 }, scope: { client_id: clientId } }))
      .toEqual(['server-split']);
  });

  it('reports no pending patches for a device with no agent, whatever is stored', async () => {
    const matched = await names({ conditions: { pending_patches_at_least: 1 } });

    // 40 pending and 3 failed are still on the row; the agent is gone.
    expect(matched).not.toContain('unmanaged');
    expect(await names({ conditions: { has_failed_patches: true } })).not.toContain('unmanaged');
    expect(await names({ conditions: { has_failed_patches: false } })).not.toContain('unmanaged');
  });

  it('never matches a device that reports nothing, in either direction', async () => {
    for (const conditions of [
      { pending_patches_at_least: 1 },
      { has_failed_patches: true },
      { has_failed_patches: false },
      { not_seen_for_days: 1 },
      { last_reboot_older_than_days: 1 },
      { warranty_ends_within_days: 3650 },
      { disk_utilization_at_least_percent: 1 },
      { antivirus_status: 'at_risk' },
    ]) {
      expect(await names({ conditions, scope: { client_id: clientId } }), JSON.stringify(conditions))
        .not.toContain('silent');
    }
  });

  it('separates a reported zero from nothing reported', async () => {
    expect(await names({ conditions: { has_failed_patches: false }, scope: { client_id: clientId } }))
      .toEqual(['failed-none']);
    expect(await names({ conditions: { has_failed_patches: true }, scope: { client_id: clientId } }))
      .toEqual(expect.arrayContaining(['failed-some', 'server-split']));
  });

  it('reads the disk array without raising on a shape no constraint forbids', async () => {
    const matched = await names({ conditions: { disk_utilization_at_least_percent: 90 }, scope: { client_id: clientId } });

    expect(matched).toEqual(['disk-full']);
    // An object, a bare string and a non-numeric reading all find nothing —
    // jsonb_array_elements would error on the first two unguarded.
    for (const name of ['disk-object', 'disk-scalar', 'disk-text', 'disk-capacity-only', 'disk-roomy']) {
      expect(matched).not.toContain(name);
    }
    expect(await names({ conditions: { disk_utilization_at_least_percent: 1 }, scope: { client_id: clientId } }))
      .toEqual(['disk-full', 'disk-roomy']);
  });

  it('compares antivirus status without case, across either extension table', async () => {
    expect(await names({ conditions: { antivirus_status: 'at_risk' }, scope: { client_id: clientId } }))
      .toEqual(['av-at-risk', 'av-shouting']);
    expect(await names({ conditions: { antivirus_status: 'good' }, scope: { client_id: clientId } }))
      .toEqual(['av-level']);
  });

  it('applies each day window from the injected clock', async () => {
    expect(await names({ conditions: { not_seen_for_days: 30 }, scope: { client_id: clientId } }))
      .toEqual(['seen-long-ago']);
    expect(await names({ conditions: { last_reboot_older_than_days: 30 }, scope: { client_id: clientId } }))
      .toEqual(['rebooted-long-ago']);
    // "Within N days" includes a warranty that has already lapsed.
    expect(await names({ conditions: { warranty_ends_within_days: 30 }, scope: { client_id: clientId } }))
      .toEqual(['warranty-lapsed', 'warranty-soon']);
    expect(await names({ conditions: { warranty_ends_within_days: 0 }, scope: { client_id: clientId } }))
      .toEqual(['warranty-lapsed']);
  });

  it('keeps a device on a status carried over from before the registry', async () => {
    // Every free-text value the migration found became a custom undeployable
    // status, so excluding that kind outright would hide live hardware.
    const matched = await names({ conditions: { pending_patches_at_least: 30 }, scope: { client_id: otherClientId } });

    expect(matched).toEqual(expect.arrayContaining(['status-legacy-custom', 'status-unregistered']));
    // What the tenant did say has left service stays out.
    expect(matched).not.toContain('status-builtin-inactive');
    expect(matched).not.toContain('status-builtin-retired');
    expect(matched).not.toContain('status-custom-archived');
  });

  it('includes every status when asked to', async () => {
    const matched = await names({
      conditions: { pending_patches_at_least: 30 },
      scope: { client_id: otherClientId, include_out_of_service: true },
    });

    expect(matched).toEqual(expect.arrayContaining([
      'status-builtin-inactive', 'status-builtin-retired', 'status-custom-archived', 'status-legacy-custom',
    ]));
  });

  it('scopes to RMM-managed devices by both columns', async () => {
    expect(await names({ scope: { client_id: clientId, rmm_managed: false } })).toEqual(['unmanaged']);
    expect(await names({ scope: { client_id: clientId, rmm_managed: true } })).not.toContain('unmanaged');
  });

  it('pages by cursor without repeating or skipping a row', async () => {
    const all = await names({ scope: { client_id: clientId } });
    const paged: string[] = [];
    let after: { name: string | null; asset_id: string } | null = null;
    for (let page = 0; page < 20; page += 1) {
      const rows = await buildAssetConditionQuery({ conn: db, tenant, now: NOW, after, scope: { client_id: clientId } })
        .limit(3) as unknown as Array<{ name: string; asset_id: string }>;
      if (rows.length === 0) break;
      paged.push(...rows.map((row) => row.name));
      after = { name: rows[rows.length - 1].name, asset_id: rows[rows.length - 1].asset_id };
    }

    expect(paged).toEqual(all);
    expect(new Set(paged).size).toBe(paged.length);
  });

  it('returns the matched signal values alongside the identity', async () => {
    const rows = await buildAssetConditionQuery({
      conn: db,
      tenant,
      now: NOW,
      conditions: { pending_patches_at_least: 12 },
      scope: { client_id: clientId, asset_type: 'workstation' },
    }) as unknown as Array<Record<string, unknown>>;

    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ name: 'split', client_name: 'Acme', asset_type: 'workstation' });
    // The derived count comes back as the query computed it, not as a column.
    expect(Number(rows[0].pending_patches)).toBe(12);
    expect(rows[0].disk_usage).toEqual([]);
  });
});
