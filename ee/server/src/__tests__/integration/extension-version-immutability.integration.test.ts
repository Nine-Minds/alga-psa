import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { v4 as uuidv4 } from 'uuid';
import { createRequire } from 'node:module';
import path from 'node:path';
import knexFactory, { type Knex } from 'knex';
import { createTestDbConnection } from '@main-test-utils/dbConfig';

import {
  createExtensionVersion,
  createExtensionIfMissing,
  DUPLICATE_EXTENSION_VERSION_CODE,
  EXTENSION_ENTRY_UNASSIGNED_CODE,
  EXTENSION_PUBLISHER_REQUIRED_CODE,
  isDuplicateExtensionVersionError,
  setRegistryV2Repository,
  upsertVersionFromManifest,
} from '@ee/lib/extensions/registry-v2';
import { registerRegistryV2KnexRepo } from '@ee/lib/extensions/registry-v2-repo-knex';
import { registryCounts, seedEntry } from './helpers/extensionAuthHarness';

const TENANT = 'a0000000-0000-4000-8000-000000000001';
const OTHER_TENANT = 'b0000000-0000-4000-8000-000000000002';

type ExtensionRow = {
  id: string;
  name: string;
  publisher: string;
  ownerTenantId: string | null;
  createdAt: Date;
};

type VersionRow = {
  id: string;
  extensionId: string;
  version: string;
  contentHash: string;
  runtime: string;
  uiEntry?: string;
  endpoints: Array<{ method: string; path: string; handler: string }>;
  capabilities: string[];
  createdAt: Date;
};

type BundleRow = {
  versionId: string;
  contentHash: string;
  createdAt: Date;
};

function manifest(version: string) {
  return {
    name: 'immutability-test-ext',
    publisher: 'vitest',
    version,
    runtime: 'node@1',
    api: { endpoints: [] },
  };
}

function upsertForTest(version: string, contentHash: string) {
  return upsertVersionFromManifest({
    tenantId: TENANT,
    manifest: manifest(version),
    contentHash,
    parsed: {
      endpoints: [],
      runtime: 'node@1',
      capabilities: [],
    },
    signature: {
      required: false,
      verified: false,
    },
  });
}

function createInMemoryRepo() {
  const extensions: ExtensionRow[] = [];
  const versions: VersionRow[] = [];
  const bundles: BundleRow[] = [];

  const repo = {
    extensions: {
      async findOwned(owner: string, name: string, publisher: string) {
        return extensions.find((row) => row.ownerTenantId === owner && row.name === name && row.publisher === publisher) ?? null;
      },
      listOwnedByName: async () => [],
      listUnownedInstalledBy: async () => [],
      listInstallingTenants: async () => [],
      claimUnowned: async () => null,
      async create(input: { ownerTenantId: string; name: string; publisher: string }) {
        const row: ExtensionRow = { id: uuidv4(), ...input, createdAt: new Date() };
        extensions.push(row);
        return row;
      },
    },
    versions: {
      async create(input: Omit<VersionRow, 'id' | 'createdAt'>) {
        const existing = versions.find((row) => row.extensionId === input.extensionId && row.version === input.version);
        if (existing) {
          const err = Object.assign(new Error('duplicate key value violates unique constraint'), {
            code: '23505',
            detail: `Key (registry_id, version)=(${input.extensionId}, ${input.version}) already exists.`,
            constraint: 'extension_version_registry_id_version_unique',
          });
          throw err;
        }

        const row: VersionRow = {
          id: uuidv4(),
          extensionId: input.extensionId,
          version: input.version,
          contentHash: input.contentHash,
          runtime: input.runtime,
          uiEntry: input.uiEntry,
          endpoints: input.endpoints,
          capabilities: input.capabilities,
          createdAt: new Date(),
        };
        versions.push(row);
        bundles.push({ versionId: row.id, contentHash: `sha256:${input.contentHash}`, createdAt: new Date() });
        return row;
      },
      async findByExtensionAndVersion(extensionId: string, version: string) {
        return versions.find((row) => row.extensionId === extensionId && row.version === version) ?? null;
      },
      async listVersionStringsForExtension(extensionId: string) {
        return versions.filter((row) => row.extensionId === extensionId).map((row) => row.version);
      },
    },
  };

  return { repo, versions, bundles };
}

describe('Extension version immutability', () => {
  it('T024: finalize/upsert succeeds for a brand-new version value', async () => {
    const { repo } = createInMemoryRepo();
    setRegistryV2Repository(repo as any);

    const result = await upsertForTest('1.0.0', 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa');

    expect(result.extension.id).toBeTruthy();
    expect(result.version.id).toBeTruthy();
    expect(result.version.version).toBe('1.0.0');
  });

  it('T003: rejects duplicate version when incoming content hash is identical', async () => {
    const { repo } = createInMemoryRepo();
    setRegistryV2Repository(repo as any);

    await upsertForTest('1.0.0', 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa');

    await expect(
      upsertForTest('1.0.0', 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa')
    ).rejects.toMatchObject({
      status: 409,
      code: DUPLICATE_EXTENSION_VERSION_CODE,
    });
  });

  it('T004: rejects duplicate version when incoming content hash differs', async () => {
    const { repo } = createInMemoryRepo();
    setRegistryV2Repository(repo as any);

    await upsertForTest('1.0.0', 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa');

    await expect(
      upsertForTest('1.0.0', 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb')
    ).rejects.toMatchObject({
      status: 409,
      code: DUPLICATE_EXTENSION_VERSION_CODE,
    });
  });

  it('T005: duplicate version attempts do not create additional extension_bundle rows', async () => {
    const { repo, bundles } = createInMemoryRepo();
    setRegistryV2Repository(repo as any);

    const created = await upsertForTest('1.0.0', 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa');
    const before = bundles.filter((row) => row.versionId === created.version.id).length;
    expect(before).toBe(1);

    await expect(
      upsertForTest('1.0.0', 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb')
    ).rejects.toMatchObject({ code: DUPLICATE_EXTENSION_VERSION_CODE });

    const after = bundles.filter((row) => row.versionId === created.version.id).length;
    expect(after).toBe(1);
  });

  it('T006: concurrent finalize-style requests map losing request to duplicate-version conflict', async () => {
    const extension = { id: uuidv4(), name: 'race-test-ext', publisher: 'vitest', createdAt: new Date() };
    let created = false;

    setRegistryV2Repository({
      extensions: {
        findOwned: async () => extension,
      },
      versions: {
        listVersionStringsForExtension: async () => [],
        findByExtensionAndVersion: async () => null,
        create: async (input: any) => {
          await new Promise((resolve) => setTimeout(resolve, 5));
          if (created) {
            const err = Object.assign(new Error('duplicate key value violates unique constraint'), {
              code: '23505',
              detail: `Key (registry_id, version)=(${input.extensionId}, ${input.version}) already exists.`,
              constraint: 'extension_version_registry_id_version_unique',
            });
            throw err;
          }
          created = true;
          return {
            id: uuidv4(),
            extensionId: input.extensionId,
            version: input.version,
            contentHash: input.contentHash,
            runtime: input.runtime,
            endpoints: input.endpoints,
            capabilities: input.capabilities,
            createdAt: new Date(),
          };
        },
      },
    } as any);

    const publishA = upsertForTest('2.0.0', 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa');
    const publishB = upsertForTest('2.0.0', 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb');

    const results = await Promise.allSettled([publishA, publishB]);
    const fulfilled = results.filter((r): r is PromiseFulfilledResult<any> => r.status === 'fulfilled');
    const rejected = results.filter((r): r is PromiseRejectedResult => r.status === 'rejected');

    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect(isDuplicateExtensionVersionError(rejected[0].reason)).toBe(true);
    expect(rejected[0].reason.status).toBe(409);
    expect(rejected[0].reason.code).toBe(DUPLICATE_EXTENSION_VERSION_CODE);
  });

  it('T007: unique-violation for (registry_id, version) is normalized to duplicate-version code/message', async () => {
    const uniqueErr = Object.assign(new Error('duplicate key value violates unique constraint'), {
      code: '23505',
      detail: 'Key (registry_id, version)=(abc, 1.0.0) already exists.',
      constraint: 'extension_version_registry_id_version_unique',
    });

    setRegistryV2Repository({
      extensions: {},
      versions: {
        findByExtensionAndVersion: async () => null,
        listVersionStringsForExtension: async () => [],
        create: async () => {
          throw uniqueErr;
        },
      },
    } as any);

    await expect(
      createExtensionVersion({
        extensionId: uuidv4(),
        version: '1.0.0',
        contentHash: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
        runtime: 'node@1',
        endpoints: [],
        capabilities: [],
      })
    ).rejects.toMatchObject({
      status: 409,
      code: DUPLICATE_EXTENSION_VERSION_CODE,
      message: 'Version "1.0.0" already exists for this extension. Publish a new version and try again.',
    });
  });

  it('T023: strict immutability leaves historical multi-bundle legacy data untouched', async () => {
    const { repo, bundles } = createInMemoryRepo();
    setRegistryV2Repository(repo as any);

    const created = await upsertForTest('1.0.0', 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa');
    bundles.push({
      versionId: created.version.id,
      contentHash: 'sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
      createdAt: new Date(),
    });

    const before = bundles
      .filter((row) => row.versionId === created.version.id)
      .map((row) => row.contentHash)
      .sort();
    expect(before).toHaveLength(2);

    await expect(
      upsertForTest('1.0.0', 'cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc')
    ).rejects.toMatchObject({ code: DUPLICATE_EXTENSION_VERSION_CODE });

    const after = bundles
      .filter((row) => row.versionId === created.version.id)
      .map((row) => row.contentHash)
      .sort();

    expect(after).toEqual(before);
  });

  it('T001/T002: duplicate finalize-style errors expose stable code + friendly message with version value', async () => {
    const { repo } = createInMemoryRepo();
    setRegistryV2Repository(repo as any);

    await upsertForTest('7.7.7', 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa');

    await expect(
      upsertForTest('7.7.7', 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb')
    ).rejects.toMatchObject({
      status: 409,
      code: DUPLICATE_EXTENSION_VERSION_CODE,
      message: 'Version "7.7.7" already exists for this extension. Publish a new version and try again.',
    });
  });
});

describe('publishing to the tenant\'s own entries', () => {
  let db: Knex;
  let name: string;

  const HASH = 'c'.repeat(64);
  const publishUnnamed = (tenantId: string, version: string, publisher?: string) => upsertVersionFromManifest({
    tenantId,
    manifest: { name, publisher, version, runtime: 'wasm-js@1' },
    contentHash: HASH,
    parsed: { endpoints: [], runtime: 'wasm-js@1', capabilities: [] },
    signature: { required: false, verified: false },
  });
  const publish = (tenantId: string, version: string, publisher = 'Acme') => publishUnnamed(tenantId, version, publisher);
  const entries = () => db('extension_registry').where({ name }).orderBy('id');
  const versionsOf = async (id: string) =>
    (await db('extension_version').where({ registry_id: id }).orderBy('version')).map((row) => row.version);

  async function expectRefused(code: string, run: () => Promise<unknown>) {
    const before = [await entries(), await registryCounts(db)];
    await expect(run()).rejects.toMatchObject({ status: 409, code });
    expect([await entries(), await registryCounts(db)]).toEqual(before);
  }

  beforeAll(async () => { db = await createTestDbConnection(); });
  beforeEach(() => {
    registerRegistryV2KnexRepo(db);
    name = `ext-${uuidv4()}`;
  });
  afterAll(async () => { await db?.destroy(); });

  it('adds a new version to the publisher\'s existing entry and refuses the same version twice', async () => {
    const first = await publish(TENANT, '1.0.0');
    const second = await publish(TENANT, '1.1.0');
    expect(second.extension.id).toBe(first.extension.id);
    await expect(publish(TENANT, '1.1.0')).rejects.toMatchObject({ status: 409, code: DUPLICATE_EXTENSION_VERSION_CODE });
    expect(await versionsOf(first.extension.id)).toEqual(['1.0.0', '1.1.0']);
    expect(await entries()).toMatchObject([{ owner_tenant_id: TENANT, publisher: 'Acme' }]);
  });

  it.each(['1.0.0', '2.0.0'])('gives another tenant its own entry for the same publisher and name (version %s)', async (version) => {
    const mine = await publish(TENANT, '1.0.0');
    const theirs = await publish(OTHER_TENANT, version);
    expect(theirs.extension.id).not.toBe(mine.extension.id);
    expect(await versionsOf(mine.extension.id)).toEqual(['1.0.0']);
    expect(await versionsOf(theirs.extension.id)).toEqual([version]);
  });

  it('resolves a wildcard version against the caller\'s own versions', async () => {
    await publish(TENANT, '1.2.7');
    expect((await publish(OTHER_TENANT, '1.2.*')).version.version).toBe('1.2.0');
    expect((await publish(TENANT, '1.2.*')).version.version).toBe('1.2.8');
  });

  it('creates one entry when two first publishes race', async () => {
    const results = await Promise.all([publish(TENANT, '1.0.0'), publish(TENANT, '1.1.0'), publish(TENANT, '1.2.0')]);
    expect(new Set(results.map((result) => result.extension.id)).size).toBe(1);
    expect(await entries()).toHaveLength(1);
  });

  describe('without a publisher in the manifest', () => {
    it.each([undefined, '', '  '])('never uses another tenant\'s entry (publisher %j)', async (blank) => {
      const theirs = await publish(OTHER_TENANT, '1.0.0');
      const mine = await publishUnnamed(TENANT, '2.0.0', blank);
      expect(mine.extension).toMatchObject({ publisher: 'local-dev', ownerTenantId: TENANT });
      expect(await versionsOf(theirs.extension.id)).toEqual(['1.0.0']);
      expect((await publishUnnamed(TENANT, '2.1.0', blank)).extension.id).toBe(mine.extension.id);
    });

    it('uses the caller\'s only entry of that name, whatever its publisher', async () => {
      const own = await publish(TENANT, '1.0.0');
      await publish(OTHER_TENANT, '1.0.0');
      expect((await publishUnnamed(TENANT, '1.1.0')).extension.id).toBe(own.extension.id);
      expect(await db('extension_registry').where({ name, owner_tenant_id: TENANT })).toHaveLength(1);
    });

    it('uses the entry whose owner the migration filled in', async () => {
      // The migration changes the table, so it runs as the schema owner.
      const { host, port, database } = db.client.config.connection;
      const admin = knexFactory({
        client: 'pg',
        connection: { host, port, database, user: process.env.DB_USER_ADMIN || 'postgres', password: process.env.DB_PASSWORD_ADMIN },
      });
      try {
        const { registryId } = await seedEntry(db, { owner: null, name, installers: [TENANT] });
        await createRequire(import.meta.url)(
          path.resolve(process.cwd(), 'migrations/20261226230000_scope_extension_registry_entries.cjs')).up(admin);
        expect(await entries()).toMatchObject([{ id: registryId, owner_tenant_id: TENANT, publisher: 'Acme' }]);

        expect((await publishUnnamed(TENANT, '1.1.0')).extension.id).toBe(registryId);
        expect(await entries()).toHaveLength(1);
      } finally {
        await admin.destroy();
      }
    });

    it('asks for a publisher when the caller has several entries of that name', async () => {
      await publish(TENANT, '1.0.0', 'Acme');
      await publish(TENANT, '1.0.0', 'Globex');
      await expectRefused(EXTENSION_PUBLISHER_REQUIRED_CODE, () => publishUnnamed(TENANT, '1.1.0'));
    });

    it('uses the local-dev entry when it is one of several', async () => {
      await publish(TENANT, '1.0.0', 'Acme');
      const fallback = await publish(TENANT, '1.0.0', 'local-dev');
      expect((await publishUnnamed(TENANT, '1.1.0')).extension.id).toBe(fallback.extension.id);
    });
  });

  // Entries from before ownership, and those the previous release creates while both releases run.
  describe.each([
    ['naming the publisher', (tenant: string, version: string) => publish(tenant, version)],
    ['without a publisher', (tenant: string, version: string) => publishUnnamed(tenant, version)],
  ])('entry without an owner, %s', (_label, upload) => {
    it('is assigned to the only tenant that has it installed', async () => {
      const { registryId } = await seedEntry(db, { owner: null, name, installers: [{ tenant: TENANT, enabled: false }] });
      const published = await upload(TENANT, '1.1.0');
      expect(published.extension.id).toBe(registryId);
      expect(await entries()).toMatchObject([{ id: registryId, owner_tenant_id: TENANT }]);
      expect(await versionsOf(registryId)).toEqual(['1.0.0', '1.1.0']);
    });

    it.each([true, false])('is refused while another tenant has it installed (enabled there: %s)', async (enabled) => {
      await seedEntry(db, { owner: null, name, installers: [TENANT, { tenant: OTHER_TENANT, enabled }] });
      await expectRefused(EXTENSION_ENTRY_UNASSIGNED_CODE, () => upload(TENANT, '1.1.0'));
    });

    it('is left alone when the caller does not have it installed', async () => {
      const { registryId } = await seedEntry(db, { owner: null, name, installers: [OTHER_TENANT] });
      const published = await upload(TENANT, '1.0.0');
      expect(published.extension.id).not.toBe(registryId);
      expect(await versionsOf(registryId)).toEqual(['1.0.0']);
    });
  });

  it('refuses a manifest without a publisher that fits several installed entries without an owner', async () => {
    await seedEntry(db, { owner: null, name, publisher: 'Acme', installers: [TENANT] });
    await seedEntry(db, { owner: null, name, publisher: 'Globex', installers: [TENANT] });
    await expectRefused(EXTENSION_ENTRY_UNASSIGNED_CODE, () => publishUnnamed(TENANT, '1.1.0'));
  });
});
