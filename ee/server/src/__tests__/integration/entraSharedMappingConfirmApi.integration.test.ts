/**
 * Integration tests for Slice S13 (T003):
 *   Whole-sibling-set validation, atomic serialized confirm, non-collapsing reads,
 *   optimistic revision concurrency, tenant isolation, and explicit `false`
 *   round-trip against an isolated throwaway PostgreSQL database.
 *
 * Covers plan pl-f9418610 features F004, F005, F006, F007, F044 and test T003.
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
  confirmEntraMappingsWithDb,
  type ValidateEntraDirectoryGroupsInput,
} from '@ee/lib/integrations/entra/mapping/confirmMappingsService';
import { listConfirmedEntraMappingsWithDb } from '@ee/lib/integrations/entra/mapping/confirmedMappingsService';
import {
  EntraMappingRevisionConflictError,
  EntraMappingValidationError,
} from '@ee/lib/integrations/entra/mapping/validation';
import { normalizeSnapshotId } from '@ee/lib/integrations/entra/snapshot/helpers';

const require = createRequire(import.meta.url);
const repoRoot = path.resolve(process.cwd(), '..', '..');

loadDotEnv({ path: path.join(repoRoot, 'server', '.env.local'), override: false });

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
    pool: { min: 1, max: 10 },
  });
}

class OverlayMigrationSource {
  private readonly directories: string[];

  constructor(directories: string[]) {
    this.directories = directories;
  }

  async getMigrations(loadExtensions?: string[]): Promise<string[]> {
    const exts = loadExtensions && loadExtensions.length > 0 ? loadExtensions : ['.cjs', '.js'];
    const extSet = new Set(exts.map((e) => (e.startsWith('.') ? e : `.${e}`)));
    const byName = new Map<string, string>();
    for (const directory of this.directories) {
      const files = await fsp.readdir(directory).catch(() => [] as string[]);
      for (const file of files) {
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

describe('Entra shared mapping confirm API & non-collapsing reads (S13 — T003, isolated DB)', () => {
  const HOOK_TIMEOUT = 180_000;

  let admin: Knex;
  let db: Knex;
  let dbName: string;

  async function seedTenant(label: string, clientNames: string[]) {
    const tenantId = randomUUID();
    await db('tenants').insert({
      tenant: tenantId,
      client_name: `S13 Tenant ${label}`,
      email: `s13-${label}-${tenantId}@example.test`,
    });

    const [user] = await db('users')
      .insert({
        tenant: tenantId,
        username: `s13-user-${label}-${randomUUID().slice(0, 8)}`,
        email: `s13-user-${label}-${tenantId}@example.test`,
        hashed_password: 'hashed_password_here',
        is_inactive: false,
        user_type: 'internal',
      })
      .returning('user_id');

    const clientIds: string[] = [];
    for (const name of clientNames) {
      const [client] = await db('clients')
        .insert({
          tenant: tenantId,
          client_name: name,
        })
        .returning('client_id');
      clientIds.push(String(client.client_id));
    }

    return { tenantId, userId: String(user.user_id), clientIds };
  }

  async function seedManagedTenant(
    tenantId: string,
    opts: { displayName: string; primaryDomain: string; entraTenantId?: string }
  ) {
    const managedTenantId = randomUUID();
    const entraTenantId = opts.entraTenantId ?? `entra-${randomUUID()}`;
    await db('entra_managed_tenants').insert({
      tenant: tenantId,
      managed_tenant_id: managedTenantId,
      entra_tenant_id: entraTenantId,
      display_name: opts.displayName,
      primary_domain: opts.primaryDomain,
      source_user_count: 25,
    });
    return { managedTenantId, entraTenantId };
  }

  async function snapshotTableState(tenantId: string, managedTenantId: string) {
    const mappings = await db('entra_client_tenant_mappings')
      .where({ tenant: tenantId, managed_tenant_id: managedTenantId })
      .orderBy('mapping_id')
      .select(
        'mapping_id',
        'client_id',
        'mapping_state',
        'partition_criteria',
        'deactivate_excluded_contacts',
        'revision',
        'is_active',
        'client_portal_entra_provisioning_mode',
        'client_portal_entitlement_group_id',
        'client_portal_default_role_name'
      );
    const clients = await db('clients')
      .where({ tenant: tenantId })
      .orderBy('client_id')
      .select('client_id', 'entra_tenant_id', 'entra_primary_domain');
    return { mappings, clients };
  }

  beforeAll(async () => {
    admin = connectTo('postgres');
    dbName = `entra_s13_confirm_test_${randomUUID().slice(0, 8)}`;
    await admin.raw(`CREATE DATABASE "${dbName}"`);
    db = connectTo(dbName);
    await db.raw('select 1');

    const ceMigrationsDir = path.resolve(repoRoot, 'server', 'migrations');
    const eeMigrationsDir = path.resolve(repoRoot, 'ee', 'server', 'migrations');
    await db.migrate.latest({
      migrationSource: new OverlayMigrationSource([ceMigrationsDir, eeMigrationsDir]) as never,
    });
  }, HOOK_TIMEOUT);

  afterAll(async () => {
    await db?.destroy().catch(() => undefined);
    await admin
      ?.raw(`DROP DATABASE IF EXISTS "${dbName}" WITH (FORCE);`)
      .catch(() => undefined);
    await admin?.destroy().catch(() => undefined);
  }, HOOK_TIMEOUT);

  it('1. Closed-gate override rejects multi-client sibling set atomically while single-client and default open-gate multi-client confirm succeed', async () => {
    const { tenantId, userId, clientIds } = await seedTenant('closed-gate', ['Alpha Co', 'Beta Co']);
    const [clientA, clientB] = clientIds;
    const { managedTenantId, entraTenantId } = await seedManagedTenant(tenantId, {
      displayName: 'Closed Gate Directory',
      primaryDomain: 'closed-gate.example.test',
    });

    const before = await snapshotTableState(tenantId, managedTenantId);

    // Explicit closed-gate override (rollback posture) rejects multi-client sibling set atomically
    await expect(
      confirmEntraMappingsWithDb(db, {
        tenant: tenantId,
        userId,
        allowSharedDirectoryWrites: false,
        mappings: [
          {
            managedTenantId,
            clientId: clientA,
            mappingState: 'mapped',
            partitionCriteria: { version: 1, emailDomains: ['alpha.example.test'] },
          },
          {
            managedTenantId,
            clientId: clientB,
            mappingState: 'mapped',
            partitionCriteria: { version: 1, emailDomains: ['beta.example.test'] },
          },
        ],
      })
    ).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof EntraMappingValidationError && err.code === 'SHARED_DIRECTORY_WRITES_DISABLED'
    );

    expect(await snapshotTableState(tenantId, managedTenantId)).toEqual(before);

    // Single-client confirm still succeeds with closed gate
    const singleResult = await confirmEntraMappingsWithDb(db, {
      tenant: tenantId,
      userId,
      allowSharedDirectoryWrites: false,
      mappings: [
        {
          managedTenantId,
          clientId: clientA,
          mappingState: 'mapped',
          deactivateExcludedContacts: false,
        },
      ],
    });
    expect(singleResult.confirmedMappings).toBe(1);
    expect(singleResult.mappings).toHaveLength(1);
    expect(singleResult.mappings?.[0]).toMatchObject({
      managedTenantId,
      clientId: clientA,
      mappingState: 'mapped',
      revision: 1,
    });

    const listed = await listConfirmedEntraMappingsWithDb(db, tenantId, { managedTenantId });
    expect(listed).toHaveLength(1);
    expect(listed[0]).toMatchObject({
      mappingId: singleResult.mappings?.[0].mappingId,
      managedTenantId,
      entraTenantId,
      clientId: clientA,
      clientName: 'Alpha Co',
      revision: 1,
      partitionCriteria: null,
      deactivateExcludedContacts: false,
    });

    // Default (omitted allowSharedDirectoryWrites) uses live capability gate and allows multi-client confirm
    const defaultMultiResult = await confirmEntraMappingsWithDb(db, {
      tenant: tenantId,
      userId,
      mappings: [
        {
          mappingId: singleResult.mappings?.[0].mappingId,
          managedTenantId,
          clientId: clientA,
          mappingState: 'mapped',
          expectedRevision: 1,
          partitionCriteria: { version: 1, emailDomains: ['alpha.example.test'] },
          deactivateExcludedContacts: false,
        },
        {
          managedTenantId,
          clientId: clientB,
          mappingState: 'mapped',
          partitionCriteria: { version: 1, emailDomains: ['beta.example.test'] },
        },
      ],
    });
    expect(defaultMultiResult.confirmedMappings).toBe(2);
    expect(defaultMultiResult.mappings).toHaveLength(2);
  });

  it('2 & 3. Persists 4 sibling clients, preserves explicit false vs null vs true, reads non-collapsing rows + per-client runs, and carries forward omitted settings', async () => {
    const { tenantId, userId, clientIds } = await seedTenant('four-siblings', [
      '01 North Ops',
      '02 South Retail',
      '03 East Legal',
      '04 West Labs',
    ]);
    const [client1, client2, client3, client4] = clientIds;
    const { managedTenantId, entraTenantId } = await seedManagedTenant(tenantId, {
      displayName: 'Shared Holding M365',
      primaryDomain: 'holding.example.test',
    });

    const securityGroupId = randomUUID();
    const m365GroupId = randomUUID();
    const entitlementGroup1 = randomUUID();
    const entitlementGroup2 = randomUUID();

    const directoryGroups = new Set(
      [securityGroupId, m365GroupId, entitlementGroup1, entitlementGroup2].map((g) =>
        normalizeSnapshotId(g)
      )
    );
    const securityGroups = new Set(
      [securityGroupId, entitlementGroup1, entitlementGroup2].map((g) => normalizeSnapshotId(g))
    );

    const validateDirectoryGroups = async (input: ValidateEntraDirectoryGroupsInput) => {
      for (const gid of input.partitionGroupIds) {
        if (!directoryGroups.has(normalizeSnapshotId(gid))) {
          throw new EntraMappingValidationError(
            'Selected partition group must belong to the managed Entra tenant.'
          );
        }
      }
      for (const gid of input.entitlementGroupIds) {
        if (!securityGroups.has(normalizeSnapshotId(gid))) {
          throw new EntraMappingValidationError(
            'Selected entitlement group must belong to the managed Entra tenant.'
          );
        }
      }
    };

    const initialSave = await confirmEntraMappingsWithDb(db, {
      tenant: tenantId,
      userId,
      allowSharedDirectoryWrites: true,
      validateDirectoryGroups,
      mappings: [
        {
          managedTenantId,
          clientId: client1,
          mappingState: 'mapped',
          partitionCriteria: {
            version: 1,
            groupIds: [securityGroupId.toUpperCase()],
            departments: ['  Operations '],
          },
          deactivateExcludedContacts: false,
          clientPortalEntraProvisioningMode: 'built_in',
          clientPortalEntitlementGroupId: entitlementGroup1,
          clientPortalDefaultRoleName: 'Client User',
        },
        {
          managedTenantId,
          clientId: client2,
          mappingState: 'mapped',
          partitionCriteria: {
            version: 1,
            groupIds: [m365GroupId],
            companyNames: ['South Retail LLC'],
          },
          deactivateExcludedContacts: true,
          clientPortalEntraProvisioningMode: 'workflow_managed',
          clientPortalEntitlementGroupId: entitlementGroup2,
          clientPortalWorkflowTarget: 'wf-south-portal',
          clientPortalWorkflowConfig: { queue: 'south' },
        },
        {
          managedTenantId,
          clientId: client3,
          mappingState: 'mapped',
          partitionCriteria: {
            version: 1,
            emailDomains: ['East-Legal.Example.Test'],
          },
          deactivateExcludedContacts: null,
          clientPortalEntraProvisioningMode: 'disabled',
        },
        {
          managedTenantId,
          clientId: client4,
          mappingState: 'mapped',
          partitionCriteria: {
            version: 1,
            upnSuffixes: ['WestLabs.Example.Test'],
          },
          clientPortalEntraProvisioningMode: 'inherit',
        },
      ],
    });

    expect(initialSave.confirmedMappings).toBe(4);
    expect(initialSave.mappings).toHaveLength(4);
    expect(initialSave.mappings?.every((m) => m.revision === 1)).toBe(true);

    // Seed distinct sync run rows for client1 vs client2 to verify non-collapsing lastRuns attribution
    const runId = randomUUID();
    await db('entra_sync_runs').insert({
      tenant: tenantId,
      run_id: runId,
      run_type: 'manual',
      status: 'completed',
      is_dry_run: false,
    });
    await db('entra_sync_run_tenants').insert([
      {
        tenant: tenantId,
        run_tenant_id: randomUUID(),
        run_id: runId,
        managed_tenant_id: managedTenantId,
        client_id: client1,
        status: 'completed',
        completed_at: new Date('2026-12-20T10:00:00.000Z'),
      },
      {
        tenant: tenantId,
        run_tenant_id: randomUUID(),
        run_id: runId,
        managed_tenant_id: managedTenantId,
        client_id: client2,
        status: 'failed',
        completed_at: new Date('2026-12-20T11:00:00.000Z'),
      },
    ]);

    const allListed = await listConfirmedEntraMappingsWithDb(db, tenantId);
    expect(allListed).toHaveLength(4);
    expect(allListed.map((m) => m.clientName)).toEqual([
      '01 North Ops',
      '02 South Retail',
      '03 East Legal',
      '04 West Labs',
    ]);

    const [row1, row2, row3, row4] = allListed;
    expect(row1).toMatchObject({
      managedTenantId,
      entraTenantId,
      clientId: client1,
      revision: 1,
      deactivateExcludedContacts: false,
      partitionCriteria: {
        version: 1,
        groupIds: [securityGroupId.toUpperCase()],
        emailDomains: [],
        upnSuffixes: [],
        departments: ['operations'],
        companyNames: [],
      },
      clientPortalEntraProvisioningMode: 'built_in',
      clientPortalEntitlementGroupId: entitlementGroup1,
      clientPortalDefaultRoleName: 'Client User',
      lastRunStatus: 'completed',
    });
    expect(row2).toMatchObject({
      clientId: client2,
      revision: 1,
      deactivateExcludedContacts: true,
      partitionCriteria: {
        version: 1,
        groupIds: [m365GroupId],
        emailDomains: [],
        upnSuffixes: [],
        departments: [],
        companyNames: ['south retail llc'],
      },
      clientPortalEntraProvisioningMode: 'workflow_managed',
      clientPortalEntitlementGroupId: entitlementGroup2,
      clientPortalWorkflowTarget: 'wf-south-portal',
      clientPortalWorkflowConfig: { queue: 'south' },
      lastRunStatus: 'failed',
    });
    expect(row3.deactivateExcludedContacts).toBeNull();
    expect(row3.partitionCriteria?.emailDomains).toEqual(['east-legal.example.test']);
    expect(row3.lastRunStatus).toBeNull();
    expect(row4.deactivateExcludedContacts).toBeNull();
    expect(row4.partitionCriteria?.upnSuffixes).toEqual(['westlabs.example.test']);

    // Filtered read by mappingId returns only that sibling
    const byMappingId = await listConfirmedEntraMappingsWithDb(db, tenantId, {
      mappingId: row2.mappingId,
    });
    expect(byMappingId).toHaveLength(1);
    expect(byMappingId[0].clientId).toBe(client2);

    // Explicit false carry-forward when omitted, then explicit null clear, then back to false
    await confirmEntraMappingsWithDb(db, {
      tenant: tenantId,
      userId,
      allowSharedDirectoryWrites: true,
      validateDirectoryGroups,
      mappings: [
        {
          mappingId: row1.mappingId,
          managedTenantId,
          clientId: client1,
          mappingState: 'mapped',
          expectedRevision: 1,
          // Omit deactivateExcludedContacts & partitionCriteria -> must carry forward false + criteria
        },
        {
          mappingId: row2.mappingId,
          managedTenantId,
          clientId: client2,
          mappingState: 'mapped',
          expectedRevision: 1,
        },
        {
          mappingId: row3.mappingId,
          managedTenantId,
          clientId: client3,
          mappingState: 'mapped',
          expectedRevision: 1,
        },
        {
          mappingId: row4.mappingId,
          managedTenantId,
          clientId: client4,
          mappingState: 'mapped',
          expectedRevision: 1,
        },
      ],
    });

    const afterCarryForward = await listConfirmedEntraMappingsWithDb(db, tenantId, {
      mappingId: row1.mappingId,
    });
    expect(afterCarryForward[0].deactivateExcludedContacts).toBe(false);
    expect(afterCarryForward[0].revision).toBe(2);

    // Clear with explicit null
    await confirmEntraMappingsWithDb(db, {
      tenant: tenantId,
      userId,
      allowSharedDirectoryWrites: true,
      validateDirectoryGroups,
      mappings: [
        {
          mappingId: row1.mappingId,
          managedTenantId,
          clientId: client1,
          mappingState: 'mapped',
          deactivateExcludedContacts: null,
          expectedRevision: 2,
        },
        { mappingId: row2.mappingId, managedTenantId, clientId: client2, mappingState: 'mapped', expectedRevision: 2 },
        { mappingId: row3.mappingId, managedTenantId, clientId: client3, mappingState: 'mapped', expectedRevision: 2 },
        { mappingId: row4.mappingId, managedTenantId, clientId: client4, mappingState: 'mapped', expectedRevision: 2 },
      ],
    });
    expect(
      (await listConfirmedEntraMappingsWithDb(db, tenantId, { mappingId: row1.mappingId }))[0]
        .deactivateExcludedContacts
    ).toBeNull();

    // Set back to explicit false
    await confirmEntraMappingsWithDb(db, {
      tenant: tenantId,
      userId,
      allowSharedDirectoryWrites: true,
      validateDirectoryGroups,
      mappings: [
        {
          mappingId: row1.mappingId,
          managedTenantId,
          clientId: client1,
          mappingState: 'mapped',
          deactivateExcludedContacts: false,
          expectedRevision: 3,
        },
        { mappingId: row2.mappingId, managedTenantId, clientId: client2, mappingState: 'mapped', expectedRevision: 3 },
        { mappingId: row3.mappingId, managedTenantId, clientId: client3, mappingState: 'mapped', expectedRevision: 3 },
        { mappingId: row4.mappingId, managedTenantId, clientId: client4, mappingState: 'mapped', expectedRevision: 3 },
      ],
    });
    const afterRestoreFalse = await listConfirmedEntraMappingsWithDb(db, tenantId, {
      mappingId: row1.mappingId,
    });
    expect(afterRestoreFalse[0].deactivateExcludedContacts).toBe(false);
    expect(afterRestoreFalse[0].revision).toBe(4);
  });

  it('4. Atomically rejects every invalid sibling configuration and cross-tenant boundary violation with zero DB mutations', async () => {
    const tenantA = await seedTenant('invalid-a', ['TenantA One', 'TenantA Two', 'TenantA Three']);
    const tenantB = await seedTenant('invalid-b', ['TenantB Foreign']);

    const dirA = await seedManagedTenant(tenantA.tenantId, {
      displayName: 'Dir A',
      primaryDomain: 'dira.example.test',
    });
    const dirB = await seedManagedTenant(tenantB.tenantId, {
      displayName: 'Dir B',
      primaryDomain: 'dirb.example.test',
    });

    // Seed a legacy unpartitioned single-client row in Dir A
    const legacySingle = await confirmEntraMappingsWithDb(db, {
      tenant: tenantA.tenantId,
      userId: tenantA.userId,
      mappings: [
        {
          managedTenantId: dirA.managedTenantId,
          clientId: tenantA.clientIds[0],
          mappingState: 'mapped',
        },
      ],
    });
    const legacyMappingId = legacySingle.mappings![0].mappingId;

    // Seed an active mapping in Tenant B to test foreign mappingId rejection
    const tenantBMapped = await confirmEntraMappingsWithDb(db, {
      tenant: tenantB.tenantId,
      userId: tenantB.userId,
      mappings: [
        {
          managedTenantId: dirB.managedTenantId,
          clientId: tenantB.clientIds[0],
          mappingState: 'mapped',
        },
      ],
    });
    const foreignMappingId = tenantBMapped.mappings![0].mappingId;

    const validGroupId = randomUUID();
    const foreignGroupId = randomUUID();

    const validateDirectoryGroups = async (input: ValidateEntraDirectoryGroupsInput) => {
      for (const gid of input.partitionGroupIds) {
        if (normalizeSnapshotId(gid) !== normalizeSnapshotId(validGroupId)) {
          throw new EntraMappingValidationError(
            'Selected partition group must belong to the managed Entra tenant.'
          );
        }
      }
      for (const gid of input.entitlementGroupIds) {
        if (normalizeSnapshotId(gid) !== normalizeSnapshotId(validGroupId)) {
          throw new EntraMappingValidationError(
            'Selected entitlement group must belong to the managed Entra tenant.'
          );
        }
      }
    };

    const assertRejectedWithoutChanges = async (
      run: () => Promise<unknown>,
      expectedPattern?: RegExp
    ) => {
      const before = await snapshotTableState(tenantA.tenantId, dirA.managedTenantId);
      if (expectedPattern) {
        await expect(run()).rejects.toThrow(expectedPattern);
      } else {
        await expect(run()).rejects.toThrow();
      }
      const after = await snapshotTableState(tenantA.tenantId, dirA.managedTenantId);
      expect(after).toEqual(before);
    };

    // 4a. Untouched legacy single row has null partitionCriteria when adding a 2nd sibling -> REJECTED
    await assertRejectedWithoutChanges(
      () =>
        confirmEntraMappingsWithDb(db, {
          tenant: tenantA.tenantId,
          userId: tenantA.userId,
          allowSharedDirectoryWrites: true,
          validateDirectoryGroups,
          mappings: [
            {
              mappingId: legacyMappingId,
              managedTenantId: dirA.managedTenantId,
              clientId: tenantA.clientIds[0],
              mappingState: 'mapped',
              expectedRevision: 1,
              // untouched: carries forward partition_criteria = null
            },
            {
              managedTenantId: dirA.managedTenantId,
              clientId: tenantA.clientIds[1],
              mappingState: 'mapped',
              partitionCriteria: { version: 1, emailDomains: ['two.dira.example.test'] },
            },
          ],
        }),
      /positive partition selector/i
    );

    // 4b. Narrowing-only criteria (departments + companyNames without group/domain/UPN) -> REJECTED
    await assertRejectedWithoutChanges(
      () =>
        confirmEntraMappingsWithDb(db, {
          tenant: tenantA.tenantId,
          userId: tenantA.userId,
          allowSharedDirectoryWrites: true,
          validateDirectoryGroups,
          mappings: [
            {
              mappingId: legacyMappingId,
              managedTenantId: dirA.managedTenantId,
              clientId: tenantA.clientIds[0],
              mappingState: 'mapped',
              expectedRevision: 1,
              partitionCriteria: {
                version: 1,
                departments: ['Engineering'],
                companyNames: ['One Corp'],
              },
            },
            {
              managedTenantId: dirA.managedTenantId,
              clientId: tenantA.clientIds[1],
              mappingState: 'mapped',
              partitionCriteria: { version: 1, emailDomains: ['two.dira.example.test'] },
            },
          ],
        }),
      /positive partition selector/i
    );

    // 4c. Invalid criteria: unsupported version, unknown key, domain with '@' or wildcard
    await assertRejectedWithoutChanges(() =>
      confirmEntraMappingsWithDb(db, {
        tenant: tenantA.tenantId,
        userId: tenantA.userId,
        allowSharedDirectoryWrites: true,
        mappings: [
          {
            mappingId: legacyMappingId,
            managedTenantId: dirA.managedTenantId,
            clientId: tenantA.clientIds[0],
            mappingState: 'mapped',
            expectedRevision: 1,
            partitionCriteria: { version: 2 as 1, emailDomains: ['one.dira.example.test'] },
          },
        ],
      })
    );

    await assertRejectedWithoutChanges(() =>
      confirmEntraMappingsWithDb(db, {
        tenant: tenantA.tenantId,
        userId: tenantA.userId,
        allowSharedDirectoryWrites: true,
        mappings: [
          {
            mappingId: legacyMappingId,
            managedTenantId: dirA.managedTenantId,
            clientId: tenantA.clientIds[0],
            mappingState: 'mapped',
            expectedRevision: 1,
            partitionCriteria: {
              version: 1,
              emailDomains: ['one.dira.example.test'],
              extraUnknownKey: true,
            } as never,
          },
        ],
      })
    );

    await assertRejectedWithoutChanges(() =>
      confirmEntraMappingsWithDb(db, {
        tenant: tenantA.tenantId,
        userId: tenantA.userId,
        allowSharedDirectoryWrites: true,
        mappings: [
          {
            mappingId: legacyMappingId,
            managedTenantId: dirA.managedTenantId,
            clientId: tenantA.clientIds[0],
            mappingState: 'mapped',
            expectedRevision: 1,
            partitionCriteria: { version: 1, emailDomains: ['@bad.example.test'] },
          },
        ],
      })
    );

    await assertRejectedWithoutChanges(() =>
      confirmEntraMappingsWithDb(db, {
        tenant: tenantA.tenantId,
        userId: tenantA.userId,
        allowSharedDirectoryWrites: true,
        mappings: [
          {
            mappingId: legacyMappingId,
            managedTenantId: dirA.managedTenantId,
            clientId: tenantA.clientIds[0],
            mappingState: 'mapped',
            expectedRevision: 1,
            partitionCriteria: { version: 1, upnSuffixes: ['*.wildcard.example.test'] },
          },
        ],
      })
    );

    // 4d. Duplicate clientId in same directory -> REJECTED
    await assertRejectedWithoutChanges(
      () =>
        confirmEntraMappingsWithDb(db, {
          tenant: tenantA.tenantId,
          userId: tenantA.userId,
          allowSharedDirectoryWrites: true,
          mappings: [
            {
              mappingId: legacyMappingId,
              managedTenantId: dirA.managedTenantId,
              clientId: tenantA.clientIds[0],
              mappingState: 'mapped',
              expectedRevision: 1,
              partitionCriteria: { version: 1, emailDomains: ['a.example.test'] },
            },
            {
              managedTenantId: dirA.managedTenantId,
              clientId: tenantA.clientIds[0],
              mappingState: 'mapped',
              partitionCriteria: { version: 1, emailDomains: ['b.example.test'] },
            },
          ],
        }),
      /duplicate client/i
    );

    // 4e. Foreign clientId from Tenant B submitted by Tenant A -> REJECTED
    await assertRejectedWithoutChanges(
      () =>
        confirmEntraMappingsWithDb(db, {
          tenant: tenantA.tenantId,
          userId: tenantA.userId,
          allowSharedDirectoryWrites: true,
          mappings: [
            {
              mappingId: legacyMappingId,
              managedTenantId: dirA.managedTenantId,
              clientId: tenantA.clientIds[0],
              mappingState: 'mapped',
              expectedRevision: 1,
              partitionCriteria: { version: 1, emailDomains: ['one.dira.example.test'] },
            },
            {
              managedTenantId: dirA.managedTenantId,
              clientId: tenantB.clientIds[0],
              mappingState: 'mapped',
              partitionCriteria: { version: 1, emailDomains: ['foreign.example.test'] },
            },
          ],
        }),
      /does not belong to this workspace/i
    );

    // 4f. Foreign managedTenantId from Tenant B submitted by Tenant A -> REJECTED
    await assertRejectedWithoutChanges(
      () =>
        confirmEntraMappingsWithDb(db, {
          tenant: tenantA.tenantId,
          userId: tenantA.userId,
          allowSharedDirectoryWrites: true,
          mappings: [
            {
              managedTenantId: dirB.managedTenantId,
              clientId: tenantA.clientIds[0],
              mappingState: 'mapped',
              partitionCriteria: { version: 1, emailDomains: ['one.dira.example.test'] },
            },
          ],
        }),
      /Managed tenant was not found/i
    );

    // 4g. Foreign mappingId from Tenant B submitted by Tenant A -> REJECTED
    await assertRejectedWithoutChanges(
      () =>
        confirmEntraMappingsWithDb(db, {
          tenant: tenantA.tenantId,
          userId: tenantA.userId,
          allowSharedDirectoryWrites: true,
          mappings: [
            {
              mappingId: foreignMappingId,
              managedTenantId: dirA.managedTenantId,
              clientId: tenantA.clientIds[0],
              mappingState: 'mapped',
              expectedRevision: 1,
              partitionCriteria: { version: 1, emailDomains: ['one.dira.example.test'] },
            },
          ],
        }),
      /was not found/i
    );

    // 4h. Foreign group ID in partitionCriteria.groupIds and clientPortalEntitlementGroupId -> REJECTED
    await assertRejectedWithoutChanges(
      () =>
        confirmEntraMappingsWithDb(db, {
          tenant: tenantA.tenantId,
          userId: tenantA.userId,
          allowSharedDirectoryWrites: true,
          validateDirectoryGroups,
          mappings: [
            {
              mappingId: legacyMappingId,
              managedTenantId: dirA.managedTenantId,
              clientId: tenantA.clientIds[0],
              mappingState: 'mapped',
              expectedRevision: 1,
              partitionCriteria: { version: 1, groupIds: [foreignGroupId] },
            },
            {
              managedTenantId: dirA.managedTenantId,
              clientId: tenantA.clientIds[1],
              mappingState: 'mapped',
              partitionCriteria: { version: 1, groupIds: [validGroupId] },
            },
          ],
        }),
      /Selected partition group must belong/i
    );

    await assertRejectedWithoutChanges(
      () =>
        confirmEntraMappingsWithDb(db, {
          tenant: tenantA.tenantId,
          userId: tenantA.userId,
          allowSharedDirectoryWrites: true,
          validateDirectoryGroups,
          mappings: [
            {
              mappingId: legacyMappingId,
              managedTenantId: dirA.managedTenantId,
              clientId: tenantA.clientIds[0],
              mappingState: 'mapped',
              expectedRevision: 1,
              partitionCriteria: { version: 1, groupIds: [validGroupId] },
              clientPortalEntitlementGroupId: foreignGroupId,
            },
          ],
        }),
      /Selected entitlement group must belong/i
    );

    // Now legitimately promote Dir A to 2 siblings, then verify omitting an active sibling is rejected
    const promoted = await confirmEntraMappingsWithDb(db, {
      tenant: tenantA.tenantId,
      userId: tenantA.userId,
      allowSharedDirectoryWrites: true,
      validateDirectoryGroups,
      mappings: [
        {
          mappingId: legacyMappingId,
          managedTenantId: dirA.managedTenantId,
          clientId: tenantA.clientIds[0],
          mappingState: 'mapped',
          expectedRevision: 1,
          partitionCriteria: { version: 1, groupIds: [validGroupId] },
        },
        {
          managedTenantId: dirA.managedTenantId,
          clientId: tenantA.clientIds[1],
          mappingState: 'mapped',
          partitionCriteria: { version: 1, emailDomains: ['two.dira.example.test'] },
        },
      ],
    });
    expect(promoted.confirmedMappings).toBe(2);

    // 4i. Omitting active sibling 2 from update -> REJECTED with zero mutations
    await assertRejectedWithoutChanges(
      () =>
        confirmEntraMappingsWithDb(db, {
          tenant: tenantA.tenantId,
          userId: tenantA.userId,
          allowSharedDirectoryWrites: true,
          mappings: [
            {
              mappingId: legacyMappingId,
              managedTenantId: dirA.managedTenantId,
              clientId: tenantA.clientIds[0],
              mappingState: 'mapped',
              expectedRevision: 2,
              partitionCriteria: { version: 1, emailDomains: ['one.dira.example.test'] },
            },
          ],
        }),
      /include every active client mapping/i
    );
  });

  it('5. Concurrent edit race serializes on the directory lock and rejects the stale writer with STALE_REVISION', async () => {
    const { tenantId, userId, clientIds } = await seedTenant('race', ['Race Alpha', 'Race Beta']);
    const [clientA, clientB] = clientIds;
    const { managedTenantId } = await seedManagedTenant(tenantId, {
      displayName: 'Race Directory',
      primaryDomain: 'race.example.test',
    });

    const seed = await confirmEntraMappingsWithDb(db, {
      tenant: tenantId,
      userId,
      allowSharedDirectoryWrites: true,
      mappings: [
        {
          managedTenantId,
          clientId: clientA,
          mappingState: 'mapped',
          partitionCriteria: { version: 1, emailDomains: ['alpha.race.example.test'] },
          deactivateExcludedContacts: false,
        },
        {
          managedTenantId,
          clientId: clientB,
          mappingState: 'mapped',
          partitionCriteria: { version: 1, emailDomains: ['beta.race.example.test'] },
          deactivateExcludedContacts: true,
        },
      ],
    });

    const mappingA = seed.mappings!.find((m) => m.clientId === clientA)!;
    const mappingB = seed.mappings!.find((m) => m.clientId === clientB)!;
    expect(mappingA.revision).toBe(1);
    expect(mappingB.revision).toBe(1);

    const edit1 = confirmEntraMappingsWithDb(db, {
      tenant: tenantId,
      userId,
      allowSharedDirectoryWrites: true,
      mappings: [
        {
          mappingId: mappingA.mappingId,
          managedTenantId,
          clientId: clientA,
          mappingState: 'mapped',
          expectedRevision: 1,
          partitionCriteria: { version: 1, emailDomains: ['alpha-edit1.race.example.test'] },
          deactivateExcludedContacts: true,
        },
        {
          mappingId: mappingB.mappingId,
          managedTenantId,
          clientId: clientB,
          mappingState: 'mapped',
          expectedRevision: 1,
          partitionCriteria: { version: 1, emailDomains: ['beta-edit1.race.example.test'] },
          deactivateExcludedContacts: false,
        },
      ],
    });

    const edit2 = confirmEntraMappingsWithDb(db, {
      tenant: tenantId,
      userId,
      allowSharedDirectoryWrites: true,
      mappings: [
        {
          mappingId: mappingA.mappingId,
          managedTenantId,
          clientId: clientA,
          mappingState: 'mapped',
          expectedRevision: 1,
          partitionCriteria: { version: 1, emailDomains: ['alpha-edit2.race.example.test'] },
          deactivateExcludedContacts: false,
        },
        {
          mappingId: mappingB.mappingId,
          managedTenantId,
          clientId: clientB,
          mappingState: 'mapped',
          expectedRevision: 1,
          partitionCriteria: { version: 1, emailDomains: ['beta-edit2.race.example.test'] },
          deactivateExcludedContacts: true,
        },
      ],
    });

    const results = await Promise.allSettled([edit1, edit2]);
    const fulfilled = results.filter((r) => r.status === 'fulfilled');
    const rejected = results.filter((r) => r.status === 'rejected');

    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);

    const rejection = rejected[0] as PromiseRejectedResult;
    expect(rejection.reason).toBeInstanceOf(EntraMappingRevisionConflictError);
    expect((rejection.reason as EntraMappingRevisionConflictError).code).toBe('STALE_REVISION');

    // Final DB state must match either edit1 completely or edit2 completely — never mixed
    const finalMappings = await listConfirmedEntraMappingsWithDb(db, tenantId, { managedTenantId });
    expect(finalMappings).toHaveLength(2);
    expect(finalMappings.every((m) => m.revision === 2)).toBe(true);

    const finalA = finalMappings.find((m) => m.clientId === clientA)!;
    const finalB = finalMappings.find((m) => m.clientId === clientB)!;

    const wonEdit1 =
      finalA.partitionCriteria?.emailDomains[0] === 'alpha-edit1.race.example.test';
    if (wonEdit1) {
      expect(finalB.partitionCriteria?.emailDomains).toEqual(['beta-edit1.race.example.test']);
      expect(finalA.deactivateExcludedContacts).toBe(true);
      expect(finalB.deactivateExcludedContacts).toBe(false);
    } else {
      expect(finalA.partitionCriteria?.emailDomains).toEqual(['alpha-edit2.race.example.test']);
      expect(finalB.partitionCriteria?.emailDomains).toEqual(['beta-edit2.race.example.test']);
      expect(finalA.deactivateExcludedContacts).toBe(false);
      expect(finalB.deactivateExcludedContacts).toBe(true);
    }
  });
});
