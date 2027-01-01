/**
 * Integration tests for Slice S1 migration:
 *   `ee/server/migrations/20261220120000_entra_shared_tenant_client_mappings.cjs`
 *
 * Covers plan pl-f9418610 features F001–F004 and tests T001 & T002 on an
 * isolated throwaway PostgreSQL database (never touching the shared dev DB).
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import knexFactory, { type Knex } from 'knex';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { config as loadDotEnv } from 'dotenv';

import {
  encodeEntraMappingPartitionCriteria,
  mapEntraClientTenantMappingRow,
} from '@ee/lib/integrations/entra';
import { confirmEntraMappingsWithDb } from '@ee/lib/integrations/entra/mapping/confirmMappingsService';
import { listConfirmedEntraMappingsWithDb } from '@ee/lib/integrations/entra/mapping/confirmedMappingsService';
import { EntraMappingValidationError } from '@ee/lib/integrations/entra/mapping/validation';

const require = createRequire(import.meta.url);
const repoRoot = path.resolve(process.cwd(), '..', '..');

loadDotEnv({ path: path.join(repoRoot, 'server', '.env.local'), override: false });

const S1_MIGRATION_NAME = '20261220120000_entra_shared_tenant_client_mappings.cjs';
const LEGACY_INDEX = 'ux_entra_client_tenant_mappings_active';
const ACTIVE_CLIENT_INDEX = 'ux_entra_client_tenant_mappings_active_client';
const ACTIVE_UNASSIGNED_INDEX = 'ux_entra_client_tenant_mappings_active_unassigned';

function readPostgresPassword(): string {
  if (process.env.DB_PASSWORD_ADMIN) return process.env.DB_PASSWORD_ADMIN;
  try {
    return fs.readFileSync(path.join(repoRoot, 'secrets', 'postgres_password'), 'utf8').trim();
  } catch {
    return 'postpass123';
  }
}

const POSTGRES_PORT = Number(process.env.DB_PORT_ADMIN || process.env.DB_PORT || '5432');

function connectTo(database: string): Knex {
  return knexFactory({
    client: 'pg',
    connection: {
      host: process.env.DB_HOST || '127.0.0.1',
      port: POSTGRES_PORT,
      user: process.env.DB_USER_ADMIN || 'postgres',
      password: readPostgresPassword(),
      database,
    },
    pool: { min: 1, max: 5 },
  });
}

class OverlayMigrationSource {
  private readonly directories: string[];
  private readonly excludeNames: Set<string>;

  constructor(directories: string[], excludeNames: string[] = []) {
    this.directories = directories;
    this.excludeNames = new Set(excludeNames);
  }

  async getMigrations(loadExtensions?: string[]): Promise<string[]> {
    const exts = loadExtensions && loadExtensions.length > 0 ? loadExtensions : ['.cjs', '.js'];
    const extSet = new Set(exts.map((e) => (e.startsWith('.') ? e : `.${e}`)));
    const byName = new Map<string, string>();
    for (const directory of this.directories) {
      const files = await fsp.readdir(directory).catch(() => [] as string[]);
      for (const file of files) {
        if (this.excludeNames.has(file)) continue;
        if (extSet.has(path.extname(file))) {
          byName.set(file, path.join(directory, file));
        }
      }
    }
    return [...byName.values()].sort((a, b) =>
      path.basename(a).localeCompare(path.basename(b))
    );
  }

  getMigrationName(migration: string): string {
    return path.basename(migration);
  }

  getMigration(migration: string): unknown {
    return require(migration);
  }
}

const s1Migration = require(
  path.resolve(repoRoot, 'ee', 'server', 'migrations', S1_MIGRATION_NAME)
) as {
  up: (knex: Knex) => Promise<void>;
  down: (knex: Knex) => Promise<void>;
};

async function getPgErrorCode(promise: Promise<unknown>): Promise<string | undefined> {
  try {
    await promise;
    return undefined;
  } catch (error) {
    return (error as { code?: string })?.code;
  }
}

describe('Entra shared tenant client mappings migration (S1 — T001 & T002, isolated DB)', () => {
  const HOOK_TIMEOUT = 180_000;

  let admin: Knex;
  let db: Knex;
  let dbName: string;

  async function indexExists(name: string): Promise<boolean> {
    const res = await db.raw(
      `SELECT count(*)::int AS c FROM pg_indexes WHERE tablename = 'entra_client_tenant_mappings' AND indexname = ?`,
      [name]
    );
    return Number(res.rows?.[0]?.c ?? 0) > 0;
  }

  async function seedTenantWithClients(label: string, clientCount: number) {
    const tenantId = randomUUID();
    await db('tenants').insert({
      tenant: tenantId,
      client_name: `S1 Tenant ${label}`,
      email: `s1-${label}-${tenantId}@example.test`,
    });

    const [user] = await db('users')
      .insert({
        tenant: tenantId,
        username: `s1-user-${label}-${randomUUID().slice(0, 8)}`,
        email: `s1-user-${label}-${tenantId}@example.test`,
        hashed_password: 'hashed_password_here',
        is_inactive: false,
        user_type: 'internal',
      })
      .returning('user_id');

    const clientIds: string[] = [];
    for (let i = 0; i < clientCount; i += 1) {
      const [client] = await db('clients')
        .insert({
          tenant: tenantId,
          client_name: `${label} Client ${i + 1}`,
        })
        .returning('client_id');
      clientIds.push(client.client_id);
    }

    return { tenantId, userId: String(user.user_id), clientIds };
  }

  beforeAll(async () => {
    admin = connectTo('postgres');
    dbName = `entra_s1_migration_test_${randomUUID().slice(0, 8)}`;
    await admin.raw(`CREATE DATABASE "${dbName}"`);
    db = connectTo(dbName);
    await db.raw('select 1');

    // Bootstrap CE + EE migrations strictly UP TO pre-S1 so T001 can test
    // upgrading a populated single-client database before running S1 up().
    const ceMigrationsDir = path.resolve(repoRoot, 'server', 'migrations');
    const eeMigrationsDir = path.resolve(repoRoot, 'ee', 'server', 'migrations');
    await db.migrate.latest({
      migrationSource: new OverlayMigrationSource(
        [ceMigrationsDir, eeMigrationsDir],
        [S1_MIGRATION_NAME]
      ) as never,
    });
  }, HOOK_TIMEOUT);

  afterAll(async () => {
    await db?.destroy().catch(() => undefined);
    await admin
      ?.raw(`DROP DATABASE IF EXISTS "${dbName}" WITH (FORCE);`)
      .catch(() => undefined);
    await admin?.destroy().catch(() => undefined);
  }, HOOK_TIMEOUT);

  it('T001 (F001/F002/F004): upgrades a populated single-client database without losing data, round-trips new columns, and keeps existing single-client services unchanged', async () => {
    // Ensure pre-S1 state regardless of Vitest test shuffle order
    await db('entra_client_tenant_mappings').del();
    if (await db.schema.hasColumn('entra_client_tenant_mappings', 'partition_criteria')) {
      await s1Migration.down(db);
    }

    // Verify pre-S1 state
    expect(await indexExists(LEGACY_INDEX)).toBe(true);
    expect(await indexExists(ACTIVE_CLIENT_INDEX)).toBe(false);
    expect(await indexExists(ACTIVE_UNASSIGNED_INDEX)).toBe(false);
    expect(await db.schema.hasColumn('entra_client_tenant_mappings', 'partition_criteria')).toBe(
      false
    );

    const { tenantId, userId, clientIds } = await seedTenantWithClients('t001', 2);
    const [clientA, clientB] = clientIds;

    const mappedManagedTenantId = randomUUID();
    const pendingManagedTenantId = randomUUID();
    const mappedEntraTenantId = `entra-${randomUUID()}`;
    const pendingEntraTenantId = `entra-${randomUUID()}`;

    await db('entra_managed_tenants').insert([
      {
        tenant: tenantId,
        managed_tenant_id: mappedManagedTenantId,
        entra_tenant_id: mappedEntraTenantId,
        display_name: 'Contoso Legacy Directory',
        primary_domain: 'contoso.example.test',
        source_user_count: 14,
      },
      {
        tenant: tenantId,
        managed_tenant_id: pendingManagedTenantId,
        entra_tenant_id: pendingEntraTenantId,
        display_name: 'Fabrikam Pending Directory',
        primary_domain: 'fabrikam.example.test',
        source_user_count: 6,
      },
    ]);

    const activeMappingId = randomUUID();
    const inactiveMappingId = randomUUID();
    const pendingMappingId = randomUUID();
    const portalGroupId = randomUUID();
    const portalWorkflowConfig = { approvalRequired: true, queue: 'entra-onboarding' };

    await db('entra_client_tenant_mappings').insert([
      {
        tenant: tenantId,
        mapping_id: activeMappingId,
        managed_tenant_id: mappedManagedTenantId,
        client_id: clientA,
        mapping_state: 'mapped',
        confidence_score: 97.5,
        client_portal_entra_provisioning_mode: 'workflow_managed',
        client_portal_entitlement_group_id: portalGroupId,
        client_portal_entitlement_membership_mode: 'transitive',
        client_portal_default_role_name: 'Client Admin',
        client_portal_workflow_target: 'wf-portal-provision',
        client_portal_workflow_config: JSON.stringify(portalWorkflowConfig),
        is_active: true,
        decided_by: userId,
        decided_at: new Date('2026-12-19T10:00:00.000Z'),
      },
      {
        tenant: tenantId,
        mapping_id: inactiveMappingId,
        managed_tenant_id: mappedManagedTenantId,
        client_id: clientB,
        mapping_state: 'unmapped',
        confidence_score: 60.0,
        client_portal_entra_provisioning_mode: 'disabled',
        is_active: false,
        decided_by: userId,
        decided_at: new Date('2026-12-18T10:00:00.000Z'),
      },
      {
        tenant: tenantId,
        mapping_id: pendingMappingId,
        managed_tenant_id: pendingManagedTenantId,
        client_id: null,
        mapping_state: 'needs_review',
        confidence_score: 42.0,
        client_portal_entra_provisioning_mode: 'inherit',
        is_active: true,
      },
    ]);

    await db('entra_managed_tenant_user_filters').insert({
      tenant: tenantId,
      managed_tenant_id: mappedManagedTenantId,
      filter_config: JSON.stringify({
        version: 1,
        memberUsersOnly: true,
        deactivateExcludedContacts: true,
      }),
      updated_by: userId,
    });

    const [contact] = await db('contacts')
      .insert({
        tenant: tenantId,
        client_id: clientA,
        full_name: 'Alice Legacy',
        email: `alice-${randomUUID().slice(0, 6)}@contoso.example.test`,
      })
      .returning('contact_name_id');

    const linkId = randomUUID();
    await db('entra_contact_links').insert({
      tenant: tenantId,
      link_id: linkId,
      contact_name_id: contact.contact_name_id,
      client_id: clientA,
      entra_tenant_id: mappedEntraTenantId,
      entra_object_id: randomUUID(),
      link_status: 'active',
      is_active: true,
      metadata: JSON.stringify({ source: 'pre-s1' }),
    });

    // Run S1 migration forward
    await s1Migration.up(db);

    // Assert new index and column state
    expect(await indexExists(LEGACY_INDEX)).toBe(false);
    expect(await indexExists(ACTIVE_CLIENT_INDEX)).toBe(true);
    expect(await indexExists(ACTIVE_UNASSIGNED_INDEX)).toBe(true);
    expect(await db.schema.hasColumn('entra_client_tenant_mappings', 'partition_criteria')).toBe(
      true
    );
    expect(
      await db.schema.hasColumn('entra_client_tenant_mappings', 'deactivate_excluded_contacts')
    ).toBe(true);
    expect(await db.schema.hasColumn('entra_client_tenant_mappings', 'revision')).toBe(true);

    // Every pre-existing mapping row is preserved verbatim with expected defaults
    const upgradedRows = await db('entra_client_tenant_mappings')
      .where({ tenant: tenantId })
      .orderBy('mapping_id');
    expect(upgradedRows).toHaveLength(3);

    const byId = new Map(
      upgradedRows.map((row) => [String(row.mapping_id), mapEntraClientTenantMappingRow(row)])
    );

    const activeMapped = byId.get(activeMappingId);
    expect(activeMapped).toBeDefined();
    expect(activeMapped).toMatchObject({
      tenant: tenantId,
      mapping_id: activeMappingId,
      managed_tenant_id: mappedManagedTenantId,
      client_id: clientA,
      mapping_state: 'mapped',
      confidence_score: 97.5,
      partition_criteria: null,
      deactivate_excluded_contacts: null,
      revision: 1,
      client_portal_entra_provisioning_mode: 'workflow_managed',
      client_portal_entitlement_group_id: portalGroupId,
      client_portal_entitlement_membership_mode: 'transitive',
      client_portal_default_role_name: 'Client Admin',
      client_portal_workflow_target: 'wf-portal-provision',
      client_portal_workflow_config: portalWorkflowConfig,
      is_active: true,
      decided_by: userId,
    });

    const pendingRow = byId.get(pendingMappingId);
    expect(pendingRow).toMatchObject({
      mapping_id: pendingMappingId,
      managed_tenant_id: pendingManagedTenantId,
      client_id: null,
      mapping_state: 'needs_review',
      partition_criteria: null,
      deactivate_excluded_contacts: null,
      revision: 1,
      is_active: true,
    });

    const inactiveRow = byId.get(inactiveMappingId);
    expect(inactiveRow).toMatchObject({
      mapping_id: inactiveMappingId,
      client_id: clientB,
      mapping_state: 'unmapped',
      is_active: false,
      partition_criteria: null,
      deactivate_excluded_contacts: null,
      revision: 1,
    });

    // Managed tenant filters and contact links are untouched
    const filterRow = await db('entra_managed_tenant_user_filters')
      .where({ tenant: tenantId, managed_tenant_id: mappedManagedTenantId })
      .first();
    expect(filterRow?.filter_config).toEqual({
      version: 1,
      memberUsersOnly: true,
      deactivateExcludedContacts: true,
    });

    const linkRow = await db('entra_contact_links')
      .where({ tenant: tenantId, link_id: linkId })
      .first();
    expect(linkRow).toMatchObject({
      link_id: linkId,
      contact_name_id: contact.contact_name_id,
      client_id: clientA,
      is_active: true,
    });

    // Round-trip partition_criteria + tri-state deactivate_excluded_contacts (false vs null vs true)
    const criteriaPayload = encodeEntraMappingPartitionCriteria({
      version: 1,
      groupIds: ['  grp-1  ', 'grp-1', 'grp-2'],
      emailDomains: ['Contoso.Example.Test'],
      upnSuffixes: ['contoso.onmicrosoft.com'],
      departments: ['  Operations '],
      companyNames: ['Contoso North'],
    });

    await db('entra_client_tenant_mappings')
      .where({ tenant: tenantId, mapping_id: activeMappingId })
      .update({
        partition_criteria: criteriaPayload,
        deactivate_excluded_contacts: false,
        revision: 2,
      });

    const roundTrippedFalse = mapEntraClientTenantMappingRow(
      await db('entra_client_tenant_mappings')
        .where({ tenant: tenantId, mapping_id: activeMappingId })
        .first()
    );
    expect(roundTrippedFalse.partition_criteria).toEqual({
      version: 1,
      groupIds: ['grp-1', 'grp-2'],
      emailDomains: ['contoso.example.test'],
      upnSuffixes: ['contoso.onmicrosoft.com'],
      departments: ['operations'],
      companyNames: ['contoso north'],
    });
    expect(roundTrippedFalse.deactivate_excluded_contacts).toBe(false);
    expect(roundTrippedFalse.revision).toBe(2);

    // DB CHECK constraint enforces revision >= 1
    const zeroRevisionCode = await getPgErrorCode(
      db('entra_client_tenant_mappings')
        .where({ tenant: tenantId, mapping_id: activeMappingId })
        .update({ revision: 0 })
    );
    expect(zeroRevisionCode).toBe('23514');

    // Reset active mapping back to legacy unpartitioned nulls for single-client service check
    await db('entra_client_tenant_mappings')
      .where({ tenant: tenantId, mapping_id: activeMappingId })
      .update({
        partition_criteria: null,
        deactivate_excluded_contacts: null,
        revision: 1,
      });

    // Rollback closed-gate guardrail: when shared writes are explicitly disabled, multi-client writes reject atomically while single-client services stay unchanged
    await expect(
      confirmEntraMappingsWithDb(db, {
        tenant: tenantId,
        userId,
        allowSharedDirectoryWrites: false,
        mappings: [
          {
            managedTenantId: mappedManagedTenantId,
            clientId: clientA,
            mappingState: 'mapped',
            partitionCriteria: { version: 1, emailDomains: ['a.example.test'] },
          },
          {
            managedTenantId: mappedManagedTenantId,
            clientId: clientB,
            mappingState: 'mapped',
            partitionCriteria: { version: 1, emailDomains: ['b.example.test'] },
          },
        ],
      })
    ).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof EntraMappingValidationError && err.code === 'SHARED_DIRECTORY_WRITES_DISABLED'
    );

    const confirmedListBefore = await listConfirmedEntraMappingsWithDb(db, tenantId);
    expect(confirmedListBefore).toHaveLength(1);
    expect(confirmedListBefore[0]).toMatchObject({
      managedTenantId: mappedManagedTenantId,
      clientId: clientA,
    });

    // Single-client confirmEntraMappingsWithDb updates existing mapping in place without breaking
    const confirmResult = await confirmEntraMappingsWithDb(db, {
      tenant: tenantId,
      userId,
      mappings: [
        {
          managedTenantId: mappedManagedTenantId,
          clientId: clientA,
          mappingState: 'mapped',
          confidenceScore: 99,
        },
      ],
    });
    expect(confirmResult).toMatchObject({ confirmedMappings: 1 });

    const confirmedListAfter = await listConfirmedEntraMappingsWithDb(db, tenantId);
    expect(confirmedListAfter).toHaveLength(1);
    expect(confirmedListAfter[0]?.clientId).toBe(clientA);
  });

  it('T002 (F001/F003): enforces multi-client and unassigned uniqueness, cross-tenant isolation, safe downgrade refusal, eligible downgrade, and idempotent re-upgrade', async () => {
    // Ensure S1 schema is applied and clean regardless of Vitest test shuffle order
    await s1Migration.up(db);
    await db('entra_client_tenant_mappings').del();

    const { tenantId: tenant1, clientIds: t1Clients } = await seedTenantWithClients('t002-a', 4);
    const { tenantId: tenant2, clientIds: t2Clients } = await seedTenantWithClients('t002-b', 2);

    const sharedEntraTenantId = `entra-shared-${randomUUID()}`;
    const t1ManagedTenantId = randomUUID();
    const t2ManagedTenantId = randomUUID();

    await db('entra_managed_tenants').insert([
      {
        tenant: tenant1,
        managed_tenant_id: t1ManagedTenantId,
        entra_tenant_id: sharedEntraTenantId,
        display_name: 'Shared M365 Corp (Tenant 1)',
        primary_domain: 'shared-corp.example.test',
        source_user_count: 40,
      },
      {
        tenant: tenant2,
        managed_tenant_id: t2ManagedTenantId,
        entra_tenant_id: sharedEntraTenantId,
        display_name: 'Shared M365 Corp (Tenant 2)',
        primary_domain: 'shared-corp.example.test',
        source_user_count: 40,
      },
    ]);

    // 1. Insert 4 distinct active clients + inactive history for the same (tenant1, t1ManagedTenantId)
    const activeClientMappingIds: string[] = [];
    for (let i = 0; i < 4; i += 1) {
      const mappingId = randomUUID();
      activeClientMappingIds.push(mappingId);
      await db('entra_client_tenant_mappings').insert({
        tenant: tenant1,
        mapping_id: mappingId,
        managed_tenant_id: t1ManagedTenantId,
        client_id: t1Clients[i],
        mapping_state: 'mapped',
        partition_criteria: encodeEntraMappingPartitionCriteria({
          version: 1,
          emailDomains: [`company-${i + 1}.example.test`],
        }),
        deactivate_excluded_contacts: i % 2 === 0 ? false : true,
        revision: i + 1,
        is_active: true,
      });
    }

    // Multiple inactive historical rows for the same client/directory succeed
    await db('entra_client_tenant_mappings').insert([
      {
        tenant: tenant1,
        mapping_id: randomUUID(),
        managed_tenant_id: t1ManagedTenantId,
        client_id: t1Clients[0],
        mapping_state: 'unmapped',
        is_active: false,
      },
      {
        tenant: tenant1,
        mapping_id: randomUUID(),
        managed_tenant_id: t1ManagedTenantId,
        client_id: t1Clients[0],
        mapping_state: 'unmapped',
        is_active: false,
      },
    ]);

    // 2. Duplicate active (tenant, managed_tenant_id, client_id) is rejected (23505)
    const dupClientCode = await getPgErrorCode(
      db('entra_client_tenant_mappings').insert({
        tenant: tenant1,
        mapping_id: randomUUID(),
        managed_tenant_id: t1ManagedTenantId,
        client_id: t1Clients[0],
        mapping_state: 'mapped',
        is_active: true,
      })
    );
    expect(dupClientCode).toBe('23505');

    // 3. One active unassigned suggestion (client_id IS NULL) succeeds; second is rejected (23505)
    const activeUnassignedId = randomUUID();
    await db('entra_client_tenant_mappings').insert({
      tenant: tenant1,
      mapping_id: activeUnassignedId,
      managed_tenant_id: t1ManagedTenantId,
      client_id: null,
      mapping_state: 'needs_review',
      is_active: true,
    });

    const dupUnassignedCode = await getPgErrorCode(
      db('entra_client_tenant_mappings').insert({
        tenant: tenant1,
        mapping_id: randomUUID(),
        managed_tenant_id: t1ManagedTenantId,
        client_id: null,
        mapping_state: 'needs_review',
        is_active: true,
      })
    );
    expect(dupUnassignedCode).toBe('23505');

    // Multiple inactive unassigned rows succeed
    await db('entra_client_tenant_mappings').insert([
      {
        tenant: tenant1,
        mapping_id: randomUUID(),
        managed_tenant_id: t1ManagedTenantId,
        client_id: null,
        mapping_state: 'skipped',
        is_active: false,
      },
      {
        tenant: tenant1,
        mapping_id: randomUUID(),
        managed_tenant_id: t1ManagedTenantId,
        client_id: null,
        mapping_state: 'skipped',
        is_active: false,
      },
    ]);

    // 4. Cross-tenant isolation: tenant2 independently stores its own active client + active unassigned
    const t2ActiveClientId = randomUUID();
    const t2ActiveUnassignedId = randomUUID();
    await db('entra_client_tenant_mappings').insert([
      {
        tenant: tenant2,
        mapping_id: t2ActiveClientId,
        managed_tenant_id: t2ManagedTenantId,
        client_id: t2Clients[0],
        mapping_state: 'mapped',
        is_active: true,
      },
      {
        tenant: tenant2,
        mapping_id: t2ActiveUnassignedId,
        managed_tenant_id: t2ManagedTenantId,
        client_id: null,
        mapping_state: 'needs_review',
        is_active: true,
      },
    ]);

    // 5a. Down REFUSES when multiple active clients (and tenant2's client+unassigned) exist
    await expect(s1Migration.down(db)).rejects.toThrow(
      /Refusing to roll back 20261220120000_entra_shared_tenant_client_mappings.*2 managed directory group\(s\)/
    );
    // Schema and rows are completely untouched after refusal
    expect(await indexExists(ACTIVE_CLIENT_INDEX)).toBe(true);
    expect(await indexExists(ACTIVE_UNASSIGNED_INDEX)).toBe(true);
    expect(await indexExists(LEGACY_INDEX)).toBe(false);
    expect(await db.schema.hasColumn('entra_client_tenant_mappings', 'partition_criteria')).toBe(
      true
    );
    const activeCountAfterFirstRefusal = await db('entra_client_tenant_mappings')
      .where({ tenant: tenant1, managed_tenant_id: t1ManagedTenantId, is_active: true })
      .count('* as count')
      .first();
    expect(Number(activeCountAfterFirstRefusal?.count)).toBe(5);

    // 5b. Deactivate 3 of tenant1's 4 active clients and tenant2's unassigned row so ONLY
    //     tenant1's 1 active client + 1 active unassigned suggestion remain -> down STILL REFUSES
    await db('entra_client_tenant_mappings')
      .where({ tenant: tenant1 })
      .whereIn('mapping_id', activeClientMappingIds.slice(1))
      .update({ is_active: false });
    await db('entra_client_tenant_mappings')
      .where({ tenant: tenant2, mapping_id: t2ActiveUnassignedId })
      .update({ is_active: false });

    await expect(s1Migration.down(db)).rejects.toThrow(
      /Refusing to roll back 20261220120000_entra_shared_tenant_client_mappings.*1 managed directory group\(s\) \(2 active mapping row\(s\)\)/
    );
    expect(await indexExists(ACTIVE_CLIENT_INDEX)).toBe(true);
    expect(await indexExists(ACTIVE_UNASSIGNED_INDEX)).toBe(true);
    expect(await indexExists(LEGACY_INDEX)).toBe(false);
    expect(await db.schema.hasColumn('entra_client_tenant_mappings', 'revision')).toBe(true);

    // 6. Deactivate tenant1's active unassigned suggestion -> now every (tenant, managed_tenant_id)
    //    has at most 1 active mapping -> down SUCCEEDS
    await db('entra_client_tenant_mappings')
      .where({ tenant: tenant1, mapping_id: activeUnassignedId })
      .update({ is_active: false });

    await s1Migration.down(db);

    expect(await indexExists(LEGACY_INDEX)).toBe(true);
    expect(await indexExists(ACTIVE_CLIENT_INDEX)).toBe(false);
    expect(await indexExists(ACTIVE_UNASSIGNED_INDEX)).toBe(false);
    expect(await db.schema.hasColumn('entra_client_tenant_mappings', 'partition_criteria')).toBe(
      false
    );
    expect(
      await db.schema.hasColumn('entra_client_tenant_mappings', 'deactivate_excluded_contacts')
    ).toBe(false);
    expect(await db.schema.hasColumn('entra_client_tenant_mappings', 'revision')).toBe(false);

    // Legacy uniqueness is actively enforced again
    const legacyDupCode = await getPgErrorCode(
      db('entra_client_tenant_mappings').insert({
        tenant: tenant1,
        mapping_id: randomUUID(),
        managed_tenant_id: t1ManagedTenantId,
        client_id: t1Clients[1],
        mapping_state: 'mapped',
        is_active: true,
      })
    );
    expect(legacyDupCode).toBe('23505');

    // Surviving rows and inactive history are preserved
    const survivingT1Rows = await db('entra_client_tenant_mappings')
      .where({ tenant: tenant1, managed_tenant_id: t1ManagedTenantId })
      .select('mapping_id', 'is_active');
    expect(survivingT1Rows).toHaveLength(9);
    expect(survivingT1Rows.filter((r) => r.is_active)).toHaveLength(1);

    // 7. Re-running up() and running up() a second time (idempotent double up) both succeed
    await s1Migration.up(db);
    await s1Migration.up(db);

    expect(await indexExists(LEGACY_INDEX)).toBe(false);
    expect(await indexExists(ACTIVE_CLIENT_INDEX)).toBe(true);
    expect(await indexExists(ACTIVE_UNASSIGNED_INDEX)).toBe(true);
    expect(await db.schema.hasColumn('entra_client_tenant_mappings', 'partition_criteria')).toBe(
      true
    );
    expect(
      await db.schema.hasColumn('entra_client_tenant_mappings', 'deactivate_excluded_contacts')
    ).toBe(true);
    expect(await db.schema.hasColumn('entra_client_tenant_mappings', 'revision')).toBe(true);
  });
});
