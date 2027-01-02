/**
 * PostgreSQL integration tests for Slice S5 ("Contact link writes stay inside the owning client"):
 *   Covers plan pl-f9418610 features F022, F023, F024, F030 and test T010 on an
 *   isolated throwaway PostgreSQL database with full CE + EE migrations (including S1).
 *   Never touches or resets the shared dev database.
 */

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import knexFactory, { type Knex } from 'knex';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { config as loadDotEnv } from 'dotenv';

const state = vi.hoisted(() => ({ conn: null as unknown as Knex }));

vi.mock('@/lib/db', () => ({
  createTenantKnex: async () => ({ knex: state.conn }),
  runWithTenant: async (_tenant: string, fn: () => Promise<unknown>) => fn(),
}));

vi.mock('@ee/lib/db', () => ({
  createTenantKnex: async () => ({ knex: state.conn }),
  runWithTenant: async (_tenant: string, fn: () => Promise<unknown>) => fn(),
}));

import { ContactModel } from '@alga-psa/shared/models/contactModel';
import { upsertEntraContactLinkActive } from '@ee/lib/integrations/entra/sync/contactLinkRepository';
import {
  countEntraIdentityLinkedContacts,
  excludeSharedMailboxEntraIdentities,
  markDeletedEntraUsersInactive,
  markDisabledEntraUsersInactive,
  markExcludedEntraUsersInactive,
  selectDeactivatableExcludedEntraIdentities,
  selectLinkedEntraIdentities,
} from '@ee/lib/integrations/entra/sync/disableHandler';
import { reconcileEntraUserToContact } from '@ee/lib/integrations/entra/sync/contactReconciler';
import { executeEntraSync } from '@ee/lib/integrations/entra/sync/syncEngine';
import {
  dismissEntraQueueItem,
  queueAmbiguousEntraMatch,
  resolveEntraQueueToExistingContact,
  resolveEntraQueueToNewContact,
} from '@ee/lib/integrations/entra/reconciliationQueueService';
import type { EntraSyncUser } from '@ee/lib/integrations/entra/sync/types';

const require = createRequire(import.meta.url);
const repoRoot = fs.existsSync(path.resolve(process.cwd(), 'server'))
  ? process.cwd()
  : path.resolve(process.cwd(), '..', '..');

loadDotEnv({ path: path.join(repoRoot, 'server', '.env.local'), override: false });

function readPostgresPassword(): string {
  const composeSecret = process.env.POSTGRES_PASSWORD_FILE?.startsWith('/run/secrets/')
    ? path.resolve(repoRoot, 'secrets', process.env.POSTGRES_PASSWORD_FILE.split('/').at(-1)!)
    : undefined;
  const configured = process.env.DB_PASSWORD_ADMIN;
  const secretPath = configured?.startsWith('/run/secrets/')
    ? path.resolve(repoRoot, 'secrets', configured.split('/').at(-1)!)
    : configured;
  const configuredFile = secretPath?.startsWith('/') ? secretPath : undefined;
  const candidates = [
    composeSecret,
    path.join(repoRoot, 'secrets', 'postgres_password'),
    configuredFile,
  ].filter(Boolean) as string[];
  for (const candidate of candidates) {
    try {
      return fs.readFileSync(candidate, 'utf8').trim();
    } catch {
      /* try next fallback */
    }
  }
  if (configured && !configured.startsWith('/')) {
    return configured;
  }
  return 'postpass123';
}

const POSTGRES_PORT = Number(process.env.DB_PORT_ADMIN || process.env.DB_PORT || '5432');

function connectTo(database: string, maxPool = 6): Knex {
  return knexFactory({
    client: 'pg',
    connection: {
      host: process.env.DB_HOST || '127.0.0.1',
      port: POSTGRES_PORT,
      user: process.env.DB_USER_ADMIN || 'postgres',
      password: readPostgresPassword(),
      database,
    },
    pool: { min: 1, max: maxPool },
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

interface SharedDirectoryFixture {
  tenantId: string;
  otherTenantId: string;
  entraTenantId: string;
  managedTenantId: string;
  otherManagedTenantId: string;
  clientA: string;
  clientB: string;
  otherClient: string;
  mappingA: string;
  mappingB: string;
  otherMapping: string;
  actor: { user_id: string; user_type: 'internal'; tenant: string; email: string };
}

function buildUser(
  entraTenantId: string,
  entraObjectId: string,
  email: string,
  overrides: Partial<EntraSyncUser> = {}
): EntraSyncUser {
  return {
    entraTenantId,
    entraObjectId,
    userPrincipalName: email,
    email,
    displayName: overrides.displayName ?? `User ${entraObjectId}`,
    givenName: 'Test',
    surname: 'User',
    accountEnabled: true,
    userType: 'Member',
    assignedLicenseCount: 1,
    jobTitle: overrides.jobTitle ?? 'Upstream Title',
    mobilePhone: null,
    businessPhones: [],
    raw: {},
    ...overrides,
  };
}

describe('Entra contact link client isolation & guards (S5 — T010, F022–F024, F030)', () => {
  const HOOK_TIMEOUT = 180_000;

  let admin: Knex;
  let db: Knex;
  let dbName: string;

  async function seedContact(
    tenantId: string,
    input: Parameters<typeof ContactModel.createContact>[0]
  ) {
    return db.transaction((trx) => ContactModel.createContact(input, tenantId, trx));
  }

  async function seedSharedDirectoryFixture(): Promise<SharedDirectoryFixture> {
    const tenantId = randomUUID();
    const otherTenantId = randomUUID();
    const entraTenantId = `entra-dir-${randomUUID().slice(0, 8)}`;
    const managedTenantId = randomUUID();
    const otherManagedTenantId = randomUUID();
    const clientA = randomUUID();
    const clientB = randomUUID();
    const otherClient = randomUUID();
    const mappingA = randomUUID();
    const mappingB = randomUUID();
    const otherMapping = randomUUID();

    await db('tenants').insert([
      { tenant: tenantId, client_name: `S5 MSP ${tenantId.slice(0, 6)}`, email: `${tenantId}@s5.test` },
      { tenant: otherTenantId, client_name: `S5 Other MSP ${otherTenantId.slice(0, 6)}`, email: `${otherTenantId}@s5.test` },
    ]);

    await db('clients').insert([
      { tenant: tenantId, client_id: clientA, client_name: 'Client Alpha' },
      { tenant: tenantId, client_id: clientB, client_name: 'Client Beta' },
      { tenant: otherTenantId, client_id: otherClient, client_name: 'Other Tenant Client' },
    ]);

    await db('entra_managed_tenants').insert([
      {
        tenant: tenantId,
        managed_tenant_id: managedTenantId,
        entra_tenant_id: entraTenantId,
        display_name: 'Shared Corp Directory',
      },
      {
        tenant: otherTenantId,
        managed_tenant_id: otherManagedTenantId,
        entra_tenant_id: entraTenantId,
        display_name: 'Shared Corp Directory (Other PSA Tenant)',
      },
    ]);

    await db('entra_client_tenant_mappings').insert([
      {
        tenant: tenantId,
        mapping_id: mappingA,
        managed_tenant_id: managedTenantId,
        client_id: clientA,
        mapping_state: 'mapped',
        is_active: true,
        revision: 1,
      },
      {
        tenant: tenantId,
        mapping_id: mappingB,
        managed_tenant_id: managedTenantId,
        client_id: clientB,
        mapping_state: 'mapped',
        is_active: true,
        revision: 1,
      },
      {
        tenant: otherTenantId,
        mapping_id: otherMapping,
        managed_tenant_id: otherManagedTenantId,
        client_id: otherClient,
        mapping_state: 'mapped',
        is_active: true,
        revision: 1,
      },
    ]);

    // Seed an authorized internal actor for resolveEntraQueueToNewContact (createContactAs).
    const actorUserId = randomUUID();
    const roleId = randomUUID();
    const permissionId = randomUUID();
    const actorEmail = `admin-${actorUserId.slice(0, 8)}@s5.test`;

    await db('users').insert({
      tenant: tenantId,
      user_id: actorUserId,
      username: `admin_${actorUserId.slice(0, 8)}`,
      hashed_password: 'not-a-login-password',
      first_name: 'Admin',
      last_name: 'Tester',
      email: actorEmail,
      user_type: 'internal',
      is_inactive: false,
    });
    await db('roles').insert({
      tenant: tenantId,
      role_id: roleId,
      role_name: 'S5 Admin',
      msp: true,
      client: false,
    });
    await db('permissions').insert({
      tenant: tenantId,
      permission_id: permissionId,
      resource: 'contact',
      action: 'create',
      msp: true,
      client: false,
    });
    await db('role_permissions').insert({
      tenant: tenantId,
      role_id: roleId,
      permission_id: permissionId,
    });
    await db('user_roles').insert({
      tenant: tenantId,
      user_id: actorUserId,
      role_id: roleId,
    });

    return {
      tenantId,
      otherTenantId,
      entraTenantId,
      managedTenantId,
      otherManagedTenantId,
      clientA,
      clientB,
      otherClient,
      mappingA,
      mappingB,
      otherMapping,
      actor: {
        user_id: actorUserId,
        user_type: 'internal',
        tenant: tenantId,
        email: actorEmail,
      },
    };
  }

  beforeAll(async () => {
    dbName = `alga_entra_s5_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
    admin = connectTo('postgres', 2);
    await admin.raw(`CREATE DATABASE "${dbName}"`);

    db = connectTo(dbName, 8);
    state.conn = db;

    const migrationSource = new OverlayMigrationSource([
      path.join(repoRoot, 'server', 'migrations'),
      path.join(repoRoot, 'ee', 'server', 'migrations'),
    ]);
    await db.migrate.latest({ migrationSource: migrationSource as any });
  }, HOOK_TIMEOUT);

  afterAll(async () => {
    if (db) {
      await db.destroy().catch(() => undefined);
    }
    if (admin && dbName) {
      await admin
        .raw(
          `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = ? AND pid <> pg_backend_pid()`,
          [dbName]
        )
        .catch(() => undefined);
      await admin.raw(`DROP DATABASE IF EXISTS "${dbName}"`).catch(() => undefined);
      await admin.destroy().catch(() => undefined);
    }
  }, HOOK_TIMEOUT);

  it('F022 / T010: matches and creates locally in destination client without leaking across siblings, and queues only local ambiguous candidates', async () => {
    const fx = await seedSharedDirectoryFixture();

    // Seed a contact in clientB with the same email we will reconcile into clientA.
    const siblingContact = await seedContact(fx.tenantId, {
      full_name: 'Beta Alice',
      email: 'alice@sharedcorp.test',
      client_id: fx.clientB,
    });

    const userAlice = buildUser(fx.entraTenantId, 'entra-obj-alice', 'alice@sharedcorp.test', {
      displayName: 'Alpha Alice',
    });

    // Local-only matching must NOT match clientB's contact. The address belongs to a contact at the
    // sibling client, so the reconciler refuses to create or link and queues an email-ownership
    // conflict for review (it used to surface the tenant-wide contacts(tenant, email) guard as a throw).
    const conflictResult = await reconcileEntraUserToContact({
      tenantId: fx.tenantId,
      clientId: fx.clientA,
      managedTenantId: fx.managedTenantId,
      mappingId: fx.mappingA,
      expectedMappingRevision: 1,
      user: userAlice,
    });
    expect(conflictResult).toMatchObject({ action: 'conflict', dismissed: false });
    const conflictItems = await db('entra_contact_reconciliation_queue').where({
      tenant: fx.tenantId,
      entra_object_id: 'entra-obj-alice',
      status: 'open',
    });
    expect(conflictItems).toHaveLength(1);

    // Verify clientB's contact was never linked or modified and no link was created.
    const betaContactAfter = await db('contacts')
      .where({ tenant: fx.tenantId, contact_name_id: siblingContact.contact_name_id })
      .first();
    expect(betaContactAfter.entra_object_id).toBeNull();
    expect(betaContactAfter.client_id).toBe(fx.clientB);

    const aliceLink = await db('entra_contact_links')
      .where({
        tenant: fx.tenantId,
        entra_tenant_id: fx.entraTenantId,
        entra_object_id: 'entra-obj-alice',
      })
      .first();
    expect(aliceLink).toBeUndefined();

    // Reconciling a unique email into clientA creates a new contact strictly in clientA.
    const freshResultA = await reconcileEntraUserToContact({
      tenantId: fx.tenantId,
      clientId: fx.clientA,
      managedTenantId: fx.managedTenantId,
      mappingId: fx.mappingA,
      expectedMappingRevision: 1,
      user: buildUser(fx.entraTenantId, 'entra-obj-fresh-a', 'fresh-alpha@sharedcorp.test', {
        displayName: 'Fresh Alpha',
      }),
    });
    expect(freshResultA.action).toBe('created');
    if (freshResultA.action !== 'created') throw new Error('Expected created result');
    expect(
      await db('entra_contact_links')
        .where({
          tenant: fx.tenantId,
          entra_tenant_id: fx.entraTenantId,
          entra_object_id: 'entra-obj-fresh-a',
        })
        .first()
    ).toMatchObject({
      client_id: fx.clientA,
      contact_name_id: freshResultA.contactNameId,
      is_active: true,
    });

    // Seed two contacts matching lower(email) in clientA plus a third in clientB
    // (using distinct email casing to satisfy PostgreSQL contacts_tenant_email_unique).
    const dupA1Id = randomUUID();
    const dupA2Id = randomUUID();
    const dupBId = randomUUID();
    await db('contacts').insert([
      { tenant: fx.tenantId, contact_name_id: dupA1Id, full_name: 'Dup A One', email: 'Dup@sharedcorp.test', client_id: fx.clientA },
      { tenant: fx.tenantId, contact_name_id: dupA2Id, full_name: 'Dup A Two', email: 'dup@sharedcorp.test', client_id: fx.clientA },
      { tenant: fx.tenantId, contact_name_id: dupBId, full_name: 'Dup B Sibling', email: 'DUP@sharedcorp.test', client_id: fx.clientB },
    ]);

    const ambiguousResult = await reconcileEntraUserToContact({
      tenantId: fx.tenantId,
      clientId: fx.clientA,
      managedTenantId: fx.managedTenantId,
      mappingId: fx.mappingA,
      expectedMappingRevision: 1,
      user: buildUser(fx.entraTenantId, 'entra-obj-dup', 'dup@sharedcorp.test'),
    });

    expect(ambiguousResult.action).toBe('ambiguous');
    if (ambiguousResult.action !== 'ambiguous') throw new Error('Expected ambiguous result');

    const queueRow = await db('entra_contact_reconciliation_queue')
      .where({ tenant: fx.tenantId, queue_item_id: ambiguousResult.queueItemId })
      .first();
    expect(queueRow).toMatchObject({
      client_id: fx.clientA,
      managed_tenant_id: fx.managedTenantId,
      status: 'open',
    });
    const candidateIds = (queueRow.candidate_contacts as Array<{ contactNameId: string }>)
      .map((c) => c.contactNameId)
      .sort();
    expect(candidateIds).toEqual([dupA1Id, dupA2Id].sort());
    expect(candidateIds).not.toContain(dupBId);
  });

  it('F023 / T010: updates linked contact by stable Entra identity across email rename, preserves manual fields, and keeps dry-run parity', async () => {
    const fx = await seedSharedDirectoryFixture();

    const originalContact = await seedContact(fx.tenantId, {
      full_name: 'Manual Display Name',
      email: 'before.rename@sharedcorp.test',
      client_id: fx.clientA,
      role: 'Manual Custom Role',
    });

    const initialUser = buildUser(fx.entraTenantId, 'entra-obj-rename', 'before.rename@sharedcorp.test', {
      displayName: 'Entra Upstream Name',
      jobTitle: 'Entra Upstream Title',
    });

    const firstLink = await reconcileEntraUserToContact({
      tenantId: fx.tenantId,
      clientId: fx.clientA,
      managedTenantId: fx.managedTenantId,
      user: initialUser,
      fieldSyncConfig: { email: false, displayName: false, role: false },
    });
    expect(firstLink).toMatchObject({ action: 'linked', contactNameId: originalContact.contact_name_id });

    // Seed an unrelated local contact in clientA that already holds the NEW email,
    // to prove stable-identity resolution prevents hijacking or false ambiguity.
    const decoyContact = await seedContact(fx.tenantId, {
      full_name: 'Unrelated Decoy',
      email: 'after.rename@sharedcorp.test',
      client_id: fx.clientA,
    });

    const renamedUser = buildUser(fx.entraTenantId, 'entra-obj-rename', 'after.rename@sharedcorp.test', {
      displayName: 'Entra Renamed Name',
      jobTitle: 'Entra New Title',
    });

    // 1. With email sync OFF: dry-run reports no_change, real run preserves old email & manual fields.
    const previewOff = await executeEntraSync({
      tenantId: fx.tenantId,
      clientId: fx.clientA,
      managedTenantId: fx.managedTenantId,
      dryRun: true,
      fieldSyncConfig: { email: false, displayName: false, role: false },
      users: [renamedUser],
    });
    expect(previewOff.counters).toMatchObject({ created: 0, linked: 1, updated: 0, ambiguous: 0 });
    expect(previewOff.preview).toEqual([
      expect.objectContaining({ bucket: 'no_change', entraObjectId: 'entra-obj-rename' }),
    ]);

    const realOff = await executeEntraSync({
      tenantId: fx.tenantId,
      clientId: fx.clientA,
      managedTenantId: fx.managedTenantId,
      dryRun: false,
      fieldSyncConfig: { email: false, displayName: false, role: false },
      users: [renamedUser],
    });
    expect(realOff.counters).toMatchObject({ created: 0, linked: 1, updated: 0, ambiguous: 0 });

    const contactAfterOff = await db('contacts')
      .where({ tenant: fx.tenantId, contact_name_id: originalContact.contact_name_id })
      .first();
    expect(contactAfterOff).toMatchObject({
      email: 'before.rename@sharedcorp.test',
      full_name: 'Manual Display Name',
      role: 'Manual Custom Role',
    });

    // 2. With email sync ON (displayName & role OFF): rename to an unused email,
    // verify dry-run reports link + updated=1, and real run updates email in place
    // without creating a second contact or overwriting manual fields.
    const renamedSyncedUser = buildUser(
      fx.entraTenantId,
      'entra-obj-rename',
      'after.rename.synced@sharedcorp.test',
      {
        displayName: 'Entra Renamed Name',
        jobTitle: 'Entra New Title',
      }
    );

    const previewOn = await executeEntraSync({
      tenantId: fx.tenantId,
      clientId: fx.clientA,
      managedTenantId: fx.managedTenantId,
      dryRun: true,
      fieldSyncConfig: { email: true, displayName: false, role: false },
      users: [renamedSyncedUser],
    });
    expect(previewOn.counters).toMatchObject({ created: 0, linked: 1, updated: 1, ambiguous: 0 });
    expect(previewOn.preview).toEqual([
      expect.objectContaining({ bucket: 'link', entraObjectId: 'entra-obj-rename' }),
    ]);

    const realOn = await executeEntraSync({
      tenantId: fx.tenantId,
      clientId: fx.clientA,
      managedTenantId: fx.managedTenantId,
      dryRun: false,
      fieldSyncConfig: { email: true, displayName: false, role: false },
      users: [renamedSyncedUser],
    });
    expect(realOn.counters).toMatchObject({ created: 0, linked: 1, updated: 1, ambiguous: 0 });

    const contactAfterOn = await db('contacts')
      .where({ tenant: fx.tenantId, contact_name_id: originalContact.contact_name_id })
      .first();
    expect(contactAfterOn).toMatchObject({
      email: 'after.rename.synced@sharedcorp.test',
      full_name: 'Manual Display Name',
      role: 'Manual Custom Role',
    });

    // Verify no third contact was created and the decoy contact remains unlinked.
    const allContactsInA = await db('contacts')
      .where({ tenant: fx.tenantId, client_id: fx.clientA })
      .select('contact_name_id', 'entra_object_id');
    expect(allContactsInA).toHaveLength(2);
    const decoyAfter = allContactsInA.find((row: any) => row.contact_name_id === decoyContact.contact_name_id);
    expect(decoyAfter.entra_object_id).toBeNull();
  });

  it('F024: guards link writes against foreign owners, stale revisions, inactive mappings, and concurrent cross-client races while preserving PSA tenant isolation', async () => {
    const fx = await seedSharedDirectoryFixture();

    const contactA = await seedContact(fx.tenantId, {
      full_name: 'Owner A',
      email: 'owner-a@sharedcorp.test',
      client_id: fx.clientA,
    });
    const contactB = await seedContact(fx.tenantId, {
      full_name: 'Owner B',
      email: 'owner-b@sharedcorp.test',
      client_id: fx.clientB,
    });
    const otherTenantContact = await seedContact(fx.otherTenantId, {
      full_name: 'Other Tenant Owner',
      email: 'owner-other@sharedcorp.test',
      client_id: fx.otherClient,
    });

    const sharedIdentity = buildUser(fx.entraTenantId, 'entra-obj-guarded', 'owner-a@sharedcorp.test');

    // 1. Contact-client mismatch refused.
    await expect(
      db.transaction((trx) =>
        upsertEntraContactLinkActive(trx, {
          tenantId: fx.tenantId,
          clientId: fx.clientA,
          contactNameId: contactB.contact_name_id,
          user: sharedIdentity,
        })
      )
    ).rejects.toMatchObject({ code: 'CONTACT_CLIENT_MISMATCH' });

    const clientNoMapping = randomUUID();
    await db('clients').insert({
      tenant: fx.tenantId,
      client_id: clientNoMapping,
      client_name: 'Client Without Mapping',
    });
    const contactNoMapping = await seedContact(fx.tenantId, {
      full_name: 'No Mapping Owner',
      email: 'owner-no-mapping@sharedcorp.test',
      client_id: clientNoMapping,
    });
    await expect(
      db.transaction((trx) =>
        upsertEntraContactLinkActive(trx, {
          tenantId: fx.tenantId,
          clientId: clientNoMapping,
          contactNameId: contactNoMapping.contact_name_id,
          user: sharedIdentity,
        })
      )
    ).rejects.toMatchObject({ code: 'INACTIVE_MAPPING' });

    // 2. Valid guarded write for clientA succeeds at revision 1.
    await db.transaction((trx) =>
      upsertEntraContactLinkActive(trx, {
        tenantId: fx.tenantId,
        clientId: fx.clientA,
        contactNameId: contactA.contact_name_id,
        user: sharedIdentity,
        managedTenantId: fx.managedTenantId,
        mappingId: fx.mappingA,
        expectedMappingRevision: 1,
        expectedPriorClientId: null,
      })
    );

    // 3. Cross-client overwrite from clientB is refused with FOREIGN_OWNER without mutating clientA's row.
    await expect(
      db.transaction((trx) =>
        upsertEntraContactLinkActive(trx, {
          tenantId: fx.tenantId,
          clientId: fx.clientB,
          contactNameId: contactB.contact_name_id,
          user: sharedIdentity,
          managedTenantId: fx.managedTenantId,
          mappingId: fx.mappingB,
          expectedMappingRevision: 1,
        })
      )
    ).rejects.toMatchObject({ code: 'FOREIGN_OWNER' });

    const linkAfterForeignAttempt = await db('entra_contact_links')
      .where({
        tenant: fx.tenantId,
        entra_tenant_id: fx.entraTenantId,
        entra_object_id: 'entra-obj-guarded',
      })
      .first();
    expect(linkAfterForeignAttempt).toMatchObject({
      client_id: fx.clientA,
      contact_name_id: contactA.contact_name_id,
      is_active: true,
    });

    // 4. Stale mapping revision refused after revision increments.
    await db('entra_client_tenant_mappings')
      .where({ tenant: fx.tenantId, mapping_id: fx.mappingA })
      .update({ revision: 2 });

    await expect(
      db.transaction((trx) =>
        upsertEntraContactLinkActive(trx, {
          tenantId: fx.tenantId,
          clientId: fx.clientA,
          contactNameId: contactA.contact_name_id,
          user: sharedIdentity,
          managedTenantId: fx.managedTenantId,
          mappingId: fx.mappingA,
          expectedMappingRevision: 1,
        })
      )
    ).rejects.toMatchObject({ code: 'STALE_MAPPING_REVISION' });

    // 5. Inactive mapping refused.
    await db('entra_client_tenant_mappings')
      .where({ tenant: fx.tenantId, mapping_id: fx.mappingA })
      .update({ is_active: false });

    await expect(
      db.transaction((trx) =>
        upsertEntraContactLinkActive(trx, {
          tenantId: fx.tenantId,
          clientId: fx.clientA,
          contactNameId: contactA.contact_name_id,
          user: sharedIdentity,
          managedTenantId: fx.managedTenantId,
          mappingId: fx.mappingA,
          expectedMappingRevision: 2,
        })
      )
    ).rejects.toMatchObject({ code: 'INACTIVE_MAPPING' });

    // Restore mappingA active for later assertions.
    await db('entra_client_tenant_mappings')
      .where({ tenant: fx.tenantId, mapping_id: fx.mappingA })
      .update({ is_active: true });

    // 6. Second PSA tenant with identical (entra_tenant_id, entra_object_id) is completely isolated.
    await db.transaction((trx) =>
      upsertEntraContactLinkActive(trx, {
        tenantId: fx.otherTenantId,
        clientId: fx.otherClient,
        contactNameId: otherTenantContact.contact_name_id,
        user: sharedIdentity,
        managedTenantId: fx.otherManagedTenantId,
        mappingId: fx.otherMapping,
        expectedMappingRevision: 1,
      })
    );

    // 7. Real concurrent race across two separate PostgreSQL transactions on a fresh identity.
    const raceUser = buildUser(fx.entraTenantId, 'entra-obj-race', 'race@sharedcorp.test');
    const raceContactA = await seedContact(fx.tenantId, {
      full_name: 'Race A',
      email: 'race-a@sharedcorp.test',
      client_id: fx.clientA,
    });
    const raceContactB = await seedContact(fx.tenantId, {
      full_name: 'Race B',
      email: 'race-b@sharedcorp.test',
      client_id: fx.clientB,
    });

    let readyCount = 0;
    let releaseBarrier!: () => void;
    const barrier = new Promise<void>((resolve) => {
      releaseBarrier = resolve;
    });
    const waitAtBarrier = async () => {
      readyCount += 1;
      if (readyCount === 2) {
        releaseBarrier();
      }
      await barrier;
    };

    const [outcomeA, outcomeB] = await Promise.allSettled([
      db.transaction(async (trx) => {
        await trx.raw('SELECT 1');
        await waitAtBarrier();
        await upsertEntraContactLinkActive(trx, {
          tenantId: fx.tenantId,
          clientId: fx.clientA,
          contactNameId: raceContactA.contact_name_id,
          user: raceUser,
        });
      }),
      db.transaction(async (trx) => {
        await trx.raw('SELECT 1');
        await waitAtBarrier();
        await upsertEntraContactLinkActive(trx, {
          tenantId: fx.tenantId,
          clientId: fx.clientB,
          contactNameId: raceContactB.contact_name_id,
          user: raceUser,
        });
      }),
    ]);

    const fulfilled = [outcomeA, outcomeB].filter((o) => o.status === 'fulfilled');
    const rejected = [outcomeA, outcomeB].filter(
      (o): o is PromiseRejectedResult => o.status === 'rejected'
    );
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect(rejected[0].reason).toMatchObject({
      name: 'EntraContactLinkGuardError',
      code: 'FOREIGN_OWNER',
    });

    const raceLinks = await db('entra_contact_links').where({
      tenant: fx.tenantId,
      entra_tenant_id: fx.entraTenantId,
      entra_object_id: 'entra-obj-race',
    });
    expect(raceLinks).toHaveLength(1);
    const winnerClient = outcomeA.status === 'fulfilled' ? fx.clientA : fx.clientB;
    const winnerContact =
      outcomeA.status === 'fulfilled' ? raceContactA.contact_name_id : raceContactB.contact_name_id;
    expect(raceLinks[0]).toMatchObject({
      client_id: winnerClient,
      contact_name_id: winnerContact,
      is_active: true,
    });
  });

  it('F024: disable and exclusion queries and writes are strictly client- and tenant-scoped', async () => {
    const fx = await seedSharedDirectoryFixture();

    const personA = await seedContact(fx.tenantId, {
      full_name: 'Alpha Person',
      email: 'person@sharedcorp.test',
      client_id: fx.clientA,
    });
    const sharedMailboxA = await seedContact(fx.tenantId, {
      full_name: 'Alpha Shared',
      email: 'shared@sharedcorp.test',
      client_id: fx.clientA,
    });
    await db('contacts')
      .where({ tenant: fx.tenantId, contact_name_id: sharedMailboxA.contact_name_id })
      .update({ contact_kind: 'shared_mailbox' });

    const otherTenantPerson = await seedContact(fx.otherTenantId, {
      full_name: 'Other Tenant Person',
      email: 'person@sharedcorp.test',
      client_id: fx.otherClient,
    });

    const personRef = { entraTenantId: fx.entraTenantId, entraObjectId: 'entra-disable-person' };
    const sharedRef = { entraTenantId: fx.entraTenantId, entraObjectId: 'entra-disable-shared' };

    await db('entra_contact_links').insert([
      {
        tenant: fx.tenantId,
        contact_name_id: personA.contact_name_id,
        client_id: fx.clientA,
        entra_tenant_id: personRef.entraTenantId,
        entra_object_id: personRef.entraObjectId,
        link_status: 'active',
        is_active: true,
      },
      {
        tenant: fx.tenantId,
        contact_name_id: sharedMailboxA.contact_name_id,
        client_id: fx.clientA,
        entra_tenant_id: sharedRef.entraTenantId,
        entra_object_id: sharedRef.entraObjectId,
        link_status: 'active',
        is_active: true,
      },
      {
        tenant: fx.otherTenantId,
        contact_name_id: otherTenantPerson.contact_name_id,
        client_id: fx.otherClient,
        entra_tenant_id: personRef.entraTenantId,
        entra_object_id: personRef.entraObjectId,
        link_status: 'active',
        is_active: true,
      },
    ]);

    // Every read/write scoped to clientB must see zero linked contacts and leave clientA untouched.
    expect(await selectLinkedEntraIdentities(fx.tenantId, fx.clientB, [personRef, sharedRef])).toEqual([]);
    expect(await countEntraIdentityLinkedContacts(fx.tenantId, fx.clientB, [personRef, sharedRef])).toBe(0);
    expect(
      await selectDeactivatableExcludedEntraIdentities(fx.tenantId, fx.clientB, [personRef])
    ).toEqual([]);
    // clientB does not own sharedRef, so excludeSharedMailboxEntraIdentities for clientB leaves it unfiltered.
    expect(
      await excludeSharedMailboxEntraIdentities(fx.tenantId, fx.clientB, [sharedRef])
    ).toEqual([sharedRef]);
    // clientA DOES own sharedRef as a shared mailbox, so it filters it out.
    expect(
      await excludeSharedMailboxEntraIdentities(fx.tenantId, fx.clientA, [sharedRef, personRef])
    ).toEqual([personRef]);

    expect(await markDisabledEntraUsersInactive(fx.tenantId, fx.clientB, [personRef])).toBe(0);
    expect(await markExcludedEntraUsersInactive(fx.tenantId, fx.clientB, [personRef])).toBe(0);
    expect(await markDeletedEntraUsersInactive(fx.tenantId, fx.clientB, [personRef])).toBe(0);

    expect(
      await db('contacts').where({ tenant: fx.tenantId, contact_name_id: personA.contact_name_id }).first()
    ).toMatchObject({ is_inactive: false, entra_sync_status_reason: null });
    expect(
      await db('entra_contact_links')
        .where({ tenant: fx.tenantId, contact_name_id: personA.contact_name_id })
        .first()
    ).toMatchObject({ is_active: true, link_status: 'active' });

    // Now deactivate for clientA and confirm only clientA's row changes while otherTenant stays active.
    expect(await selectLinkedEntraIdentities(fx.tenantId, fx.clientA, [personRef])).toEqual([
      { identity: personRef, linkedContactCount: 1, contactNameIds: [personA.contact_name_id] },
    ]);
    expect(await countEntraIdentityLinkedContacts(fx.tenantId, fx.clientA, [personRef])).toBe(1);
    expect(await markDisabledEntraUsersInactive(fx.tenantId, fx.clientA, [personRef])).toBe(1);

    expect(
      await db('contacts').where({ tenant: fx.tenantId, contact_name_id: personA.contact_name_id }).first()
    ).toMatchObject({ is_inactive: true, entra_sync_status_reason: 'disabled_upstream' });
    expect(
      await db('contacts')
        .where({ tenant: fx.otherTenantId, contact_name_id: otherTenantPerson.contact_name_id })
        .first()
    ).toMatchObject({ is_inactive: false, entra_sync_status_reason: null });
    expect(
      await db('entra_contact_links')
        .where({ tenant: fx.otherTenantId, contact_name_id: otherTenantPerson.contact_name_id })
        .first()
    ).toMatchObject({ is_active: true, link_status: 'active' });
  });

  it('F030 / T010: enforces active mapping, revision, and owner re-checks across resolve-existing, resolve-new, and dismiss', async () => {
    const fx = await seedSharedDirectoryFixture();

    const contactA1Id = randomUUID();
    const contactA2Id = randomUUID();
    const contactBId = randomUUID();
    await db('contacts').insert([
      { tenant: fx.tenantId, contact_name_id: contactA1Id, full_name: 'Queue A1', email: 'Queue-User@sharedcorp.test', client_id: fx.clientA },
      { tenant: fx.tenantId, contact_name_id: contactA2Id, full_name: 'Queue A2', email: 'queue-user@sharedcorp.test', client_id: fx.clientA },
      { tenant: fx.tenantId, contact_name_id: contactBId, full_name: 'Queue B Foreign', email: 'QUEUE-USER@sharedcorp.test', client_id: fx.clientB },
    ]);
    const contactA1 = { contact_name_id: contactA1Id };
    const contactA2 = { contact_name_id: contactA2Id };
    const contactB = { contact_name_id: contactBId };

    const queueUser = buildUser(fx.entraTenantId, 'entra-obj-queue-1', 'queue-user@sharedcorp.test');
    const { queueItemId } = await queueAmbiguousEntraMatch({
      tenantId: fx.tenantId,
      managedTenantId: fx.managedTenantId,
      clientId: fx.clientA,
      mappingId: fx.mappingA,
      mappingRevision: 1,
      user: queueUser,
      candidates: [
        { contactNameId: contactA1.contact_name_id, clientId: fx.clientA, email: 'queue-user@sharedcorp.test', fullName: 'Queue A1', isInactive: false },
        { contactNameId: contactA2.contact_name_id, clientId: fx.clientA, email: 'queue-user@sharedcorp.test', fullName: 'Queue A2', isInactive: false },
      ],
    });

    // 1. Reject foreign client target contact.
    await expect(
      resolveEntraQueueToExistingContact({
        tenantId: fx.tenantId,
        queueItemId,
        contactNameId: contactB.contact_name_id,
        resolvedBy: fx.actor.user_id,
      })
    ).rejects.toMatchObject({ code: 'CONTACT_CLIENT_MISMATCH' });

    // 2. Reject when identity is owned by sibling clientB (all three actions).
    await db('entra_contact_links').insert({
      tenant: fx.tenantId,
      contact_name_id: contactB.contact_name_id,
      client_id: fx.clientB,
      entra_tenant_id: fx.entraTenantId,
      entra_object_id: queueUser.entraObjectId,
      link_status: 'active',
      is_active: true,
    });

    await expect(
      resolveEntraQueueToExistingContact({
        tenantId: fx.tenantId,
        queueItemId,
        contactNameId: contactA1.contact_name_id,
        resolvedBy: fx.actor.user_id,
      })
    ).rejects.toMatchObject({ code: 'FOREIGN_OWNER' });

    await expect(
      resolveEntraQueueToNewContact({
        tenantId: fx.tenantId,
        queueItemId,
        actor: fx.actor as any,
        resolvedBy: fx.actor.user_id,
      })
    ).rejects.toMatchObject({ code: 'FOREIGN_OWNER' });

    await expect(
      dismissEntraQueueItem({
        tenantId: fx.tenantId,
        queueItemId,
        userId: fx.actor.user_id,
      })
    ).rejects.toMatchObject({ code: 'FOREIGN_OWNER' });

    // Remove the foreign link to continue testing mapping/revision/target checks.
    await db('entra_contact_links')
      .where({
        tenant: fx.tenantId,
        entra_tenant_id: fx.entraTenantId,
        entra_object_id: queueUser.entraObjectId,
      })
      .delete();

    // 3. Reject when target contact is already actively linked to a different Entra identity.
    await db('entra_contact_links').insert({
      tenant: fx.tenantId,
      contact_name_id: contactA1.contact_name_id,
      client_id: fx.clientA,
      entra_tenant_id: fx.entraTenantId,
      entra_object_id: 'entra-obj-other-person',
      link_status: 'active',
      is_active: true,
    });

    await expect(
      resolveEntraQueueToExistingContact({
        tenantId: fx.tenantId,
        queueItemId,
        contactNameId: contactA1.contact_name_id,
        resolvedBy: fx.actor.user_id,
      })
    ).rejects.toMatchObject({ code: 'CONTACT_ALREADY_LINKED' });

    // 4. Reject when mapping is deactivated or revision changed (all three actions).
    await db('entra_client_tenant_mappings')
      .where({ tenant: fx.tenantId, mapping_id: fx.mappingA })
      .update({ revision: 2 });

    await expect(
      resolveEntraQueueToExistingContact({
        tenantId: fx.tenantId,
        queueItemId,
        contactNameId: contactA2.contact_name_id,
      })
    ).rejects.toMatchObject({ code: 'STALE_MAPPING_REVISION' });

    await expect(
      resolveEntraQueueToNewContact({
        tenantId: fx.tenantId,
        queueItemId,
        actor: fx.actor as any,
      })
    ).rejects.toMatchObject({ code: 'STALE_MAPPING_REVISION' });

    await expect(
      dismissEntraQueueItem({
        tenantId: fx.tenantId,
        queueItemId,
        userId: fx.actor.user_id,
      })
    ).rejects.toMatchObject({ code: 'STALE_MAPPING_REVISION' });

    await db('entra_client_tenant_mappings')
      .where({ tenant: fx.tenantId, mapping_id: fx.mappingA })
      .update({ is_active: false });

    await expect(
      resolveEntraQueueToExistingContact({
        tenantId: fx.tenantId,
        queueItemId,
        contactNameId: contactA2.contact_name_id,
      })
    ).rejects.toMatchObject({ code: 'OBSOLETE_MAPPING' });

    await expect(
      dismissEntraQueueItem({
        tenantId: fx.tenantId,
        queueItemId,
        userId: fx.actor.user_id,
      })
    ).rejects.toMatchObject({ code: 'OBSOLETE_MAPPING' });

    // Confirm queue item is STILL open after all rejected attempts and no stray contacts were created.
    expect(
      await db('entra_contact_reconciliation_queue')
        .where({ tenant: fx.tenantId, queue_item_id: queueItemId })
        .first()
    ).toMatchObject({ status: 'open', resolved_contact_id: null });

    const contactCountBeforeResolve = await db('contacts')
      .where({ tenant: fx.tenantId, client_id: fx.clientA })
      .count('* as count')
      .first();
    expect(Number(contactCountBeforeResolve?.count)).toBe(2);

    // 5. Restore mappingA (active, revision 1) and verify valid resolve-to-existing succeeds.
    await db('entra_client_tenant_mappings')
      .where({ tenant: fx.tenantId, mapping_id: fx.mappingA })
      .update({ is_active: true, revision: 1 });

    const resolvedExisting = await resolveEntraQueueToExistingContact({
      tenantId: fx.tenantId,
      queueItemId,
      contactNameId: contactA2.contact_name_id,
      resolvedBy: fx.actor.user_id,
    });
    expect(resolvedExisting).toEqual({
      queueItemId,
      contactNameId: contactA2.contact_name_id,
    });

    // 6. Queue a fresh item for resolve-to-new and verify valid resolution + duplicate-identity rejection.
    const newUser = buildUser(fx.entraTenantId, 'entra-obj-queue-new', 'brandnew@sharedcorp.test', {
      displayName: 'Brand New Contact',
    });
    const { queueItemId: newQueueId } = await queueAmbiguousEntraMatch({
      tenantId: fx.tenantId,
      managedTenantId: fx.managedTenantId,
      clientId: fx.clientA,
      mappingId: fx.mappingA,
      mappingRevision: 1,
      user: newUser,
      candidates: [],
    });

    const resolvedNew = await resolveEntraQueueToNewContact({
      tenantId: fx.tenantId,
      queueItemId: newQueueId,
      actor: fx.actor as any,
      resolvedBy: fx.actor.user_id,
    });
    expect(resolvedNew.queueItemId).toBe(newQueueId);
    expect(
      await db('entra_contact_links')
        .where({
          tenant: fx.tenantId,
          entra_tenant_id: fx.entraTenantId,
          entra_object_id: newUser.entraObjectId,
        })
        .first()
    ).toMatchObject({
      client_id: fx.clientA,
      contact_name_id: resolvedNew.contactNameId,
      is_active: true,
    });

    // 7. Queue a third item and verify valid dismissal succeeds while clientId mismatch is refused.
    const dismissUser = buildUser(fx.entraTenantId, 'entra-obj-queue-dismiss', 'dismissme@sharedcorp.test');
    const { queueItemId: dismissQueueId } = await queueAmbiguousEntraMatch({
      tenantId: fx.tenantId,
      managedTenantId: fx.managedTenantId,
      clientId: fx.clientA,
      mappingId: fx.mappingA,
      mappingRevision: 1,
      user: dismissUser,
      candidates: [],
    });

    await expect(
      dismissEntraQueueItem({
        tenantId: fx.tenantId,
        queueItemId: dismissQueueId,
        clientId: fx.clientB,
        userId: fx.actor.user_id,
      })
    ).rejects.toMatchObject({ code: 'CLIENT_MISMATCH' });

    const dismissed = await dismissEntraQueueItem({
      tenantId: fx.tenantId,
      queueItemId: dismissQueueId,
      clientId: fx.clientA,
      userId: fx.actor.user_id,
      reason: 'intentional duplicate',
    });
    expect(dismissed).toEqual({ queueItemId: dismissQueueId, status: 'dismissed' });
  });
});
