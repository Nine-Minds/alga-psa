import { insertTestAssets } from '../../../../shared/test-utils/assetFixtures';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import knex, { type Knex } from 'knex';
import { randomUUID } from 'node:crypto';
import { syncAssetSoftwareList } from '@alga-psa/shared/rmm/softwareInventory';
import { createRequire } from 'node:module';
import { createWorkspaceTestDbConnection } from '../../../db/test-utils/workspaceConnection';

/**
 * The software write path against a real database: full replacement, the
 * single-entry upsert, and mark-uninstalled. What is pinned here is what only
 * the database can show — that history survives (`first_seen_at` kept,
 * `uninstalled_at` set and cleared, rows never deleted), that explicit nulls
 * clear while omitted fields keep, and that two concurrent replacements of one
 * asset serialize on the asset row instead of colliding on the
 * (tenant, asset_id, software_id) primary key.
 */

const holder: {
  knex: Knex;
  tenant: string;
  userId: string;
  permissions: Set<string>;
  readableClientIds: Set<string>;
  updateAllowed: boolean;
  redactedFields: string[];
} = {
  knex: undefined as never,
  tenant: '',
  userId: '',
  permissions: new Set(['read', 'update']),
  readableClientIds: new Set(),
  updateAllowed: true,
  redactedFields: [],
};

vi.mock('@alga-psa/auth', () => ({
  withAuth: (fn: (...args: any[]) => unknown) => (...args: unknown[]) =>
    fn({ user_id: holder.userId, tenant: holder.tenant, user_type: 'internal' }, { tenant: holder.tenant }, ...args),
  hasPermission: async (_user: unknown, _resource: string, action: string) => holder.permissions.has(action),
}));

vi.mock('@alga-psa/db', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@alga-psa/db')>();
  return {
    ...actual,
    createTenantKnex: async () => ({ knex: holder.knex, tenant: holder.tenant }),
  };
});

// Keep the real record resolution and the real action-vs-read distinction;
// supply only the policy decisions a kernel would make for these fixtures.
vi.mock('../lib/assetReadAuthorization', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../lib/assetReadAuthorization')>();
  const readable = (record?: { clientId?: string | null }) =>
    Boolean(record?.clientId && holder.readableClientIds.has(record.clientId));
  return {
    ...actual,
    createAssetReadContext: async () => ({
      subject: {},
      authorizationKernel: {
        authorizeResource: async ({ record }: { record?: { clientId?: string | null } }) => ({
          allowed: readable(record),
          redactedFields: holder.redactedFields,
        }),
        authorizeMutation: async ({ record }: { record?: { clientId?: string | null } }) => ({
          allowed: readable(record) && holder.updateAllowed,
          redactedFields: holder.redactedFields,
        }),
      },
      requestCache: {},
    }),
  };
});

// The route runs in-process with an allowed read decision. The action still
// resolves the asset and authorizes the write against the database fixture.
vi.mock('server/src/lib/api/controllers/assetReadGuard', () => ({
  readAssetGateForRequest: async () => ({ projection: {}, denied: null }),
}));
vi.mock('server/src/lib/api/controllers/authorizationKernel', () => ({
  isAuthorizedProjectionFieldReadable: () => true,
  reprojectUnderDecision: (_decision: unknown, record: unknown) => record,
}));
vi.mock('server/src/lib/api/middleware/runWithApiKeyOrSession', () => ({
  runWithApiKeyOrSession: (_request: Request, run: () => unknown) => run(),
}));

import {
  getAssetSoftware,
  getClientSoftwareSummary,
  getRecentSoftwareChanges,
  markAssetSoftwareUninstalled,
  replaceAssetSoftware,
  upsertAssetSoftwareEntry,
} from './softwareActions';

async function putSoftware(assetId: string, software: Parameters<typeof replaceAssetSoftware>[1]) {
  // Load the Next route at runtime so the assets package typecheck stays
  // independent of the server application's compiler configuration.
  const { PUT } = await vi.importActual<{
    PUT(request: Request, context: { params: Promise<{ id: string }> }): Promise<Response>;
  }>('../../../../server/src/app/api/v1/assets/[id]/software/route');
  const response = await PUT(new Request(`http://localhost/api/v1/assets/${assetId}/software`, {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ software }),
  }), { params: Promise.resolve({ id: assetId }) });
  return { status: response.status, body: await response.json() };
}

let db: Knex;

beforeAll(async () => {
  db = createWorkspaceTestDbConnection();
});

afterAll(async () => {
  await db?.destroy();
});

/**
 * The calendar day an `asset_software` row records. The driver parses a DATE
 * column into a Date at *local* midnight, so reading its local calendar fields
 * — never its ISO string — gives back the day that was written.
 */
function installedDay(row: { install_date?: unknown } | undefined): string | null {
  const value = row?.install_date;
  if (value === null || value === undefined) return null;
  const date = value instanceof Date ? value : new Date(String(value));
  if (Number.isNaN(date.getTime())) return String(value);
  return [
    date.getFullYear(),
    String(date.getMonth() + 1).padStart(2, '0'),
    String(date.getDate()).padStart(2, '0'),
  ].join('-');
}

async function seedTenant(conn: Knex, tenant: string, clientId: string): Promise<void> {
  await conn('tenants').insert({
    tenant,
    client_name: `Software write ${tenant}`,
    email: `software-write-${tenant}@example.invalid`,
    product_code: 'psa',
  });
  await conn('clients').insert({
    tenant,
    client_id: clientId,
    client_name: 'Write client',
    billing_cycle: 'monthly',
    billing_email: `write-${tenant}@example.invalid`,
  });
}

async function seedAsset(conn: Knex, tenant: string, clientId: string, assetId: string = randomUUID()): Promise<string> {
  await insertTestAssets(conn, {
    tenant,
    asset_id: assetId,
    asset_type: 'workstation',
    client_id: clientId,
    asset_tag: `SW-${assetId.slice(0, 8)}`,
    name: 'Write workstation',
    serial_number: `SER-${assetId.slice(0, 8)}`,
    status: 'active',
    location: '',
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
  });
  return assetId;
}

it('preserves a migrated installation through duplicate Add, side-by-side Add and targeted Edit', async () => {
  const name = 'Compiler';
  const publisher = 'Example Org';
  const tenant = randomUUID();
  const clientId = randomUUID();
  const assetId = randomUUID();
  const softwareId = randomUUID();
  const database = `software_add_test_${randomUUID().replaceAll('-', '')}`;
  const connection = {
    host: process.env.DB_HOST,
    port: Number(process.env.DB_PORT || 5432),
    user: process.env.DB_USER_ADMIN,
    password: process.env.DB_PASSWORD_ADMIN,
  };
  const admin = knex({ client: 'pg', connection: { ...connection, database: 'postgres' } });
  const scratch = knex({ client: 'pg', connection: { ...connection, database } });
  const require = createRequire(import.meta.url);
  const original = '20251130120002_create_software_inventory_tables.cjs';
  const distribution = '20261112130000_distribute_software_inventory.cjs';
  const expansion = '20270101000000_preserve_software_installations.cjs';
  const migrate = (names: string[]) => scratch.migrate.latest({
    migrationSource: {
      getMigrations: async () => names,
      getMigrationName: migration => String(migration),
      getMigration: async migration => require(`../../../../server/migrations/${migration}`),
    },
  });
  // Load the server-side cutover at test runtime, as with the PUT route below.
  const { cutoverSoftwareInstallations } = await vi.importActual<{
    cutoverSoftwareInstallations: (connection: Knex) => Promise<void>;
  }>('../../../../server/migrations/utils/softwareInstallationCutover.cjs');

  let created = false;
  try {
    await admin.raw('CREATE DATABASE ??', [database]);
    created = true;
    // Use the same minimal parent schema and migration order as the cutover rehearsal.
    await scratch.raw(`
      CREATE TABLE tenants (tenant uuid PRIMARY KEY);
      CREATE TABLE clients (tenant uuid, client_id uuid, client_name text, PRIMARY KEY (tenant, client_id));
      CREATE TABLE assets (tenant uuid, asset_id uuid, client_id uuid, name text, asset_type text,
        PRIMARY KEY (tenant, asset_id));
      CREATE TABLE asset_associations (tenant uuid, asset_id uuid, entity_type text, entity_id uuid,
        created_at timestamptz);
      CREATE FUNCTION on_update_timestamp() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN NEW.updated_at = now(); RETURN NEW; END
      $$;
    `);
    if (process.env.TEST_DB_BACKEND === 'citus') {
      await scratch.raw('CREATE EXTENSION IF NOT EXISTS citus');
      await scratch.raw("SELECT citus_set_coordinator_host('localhost', 5432)");
      await scratch.raw("SELECT citus_set_node_property('localhost', 5432, 'shouldhaveshards', true)");
      await scratch.raw("SELECT create_distributed_table('tenants', 'tenant', shard_count := 4)");
      await scratch.raw("SELECT create_distributed_table('clients', 'tenant', colocate_with => 'tenants')");
      await scratch.raw("SELECT create_distributed_table('assets', 'tenant', colocate_with => 'clients')");
    }
    await migrate([original, distribution]);
    await scratch('tenants').insert({ tenant });
    await scratch('clients').insert({ tenant, client_id: clientId, client_name: 'Write client' });
    await scratch('assets').insert({
      tenant, asset_id: assetId, client_id: clientId, name: 'Write workstation', asset_type: 'workstation',
    });
    await scratch('software_catalog').insert({
      tenant, software_id: softwareId, name, normalized_name: 'compiler', publisher,
    });
    const legacy = {
      tenant, asset_id: assetId, software_id: softwareId, version: '1', install_path: null,
      is_current: true, install_date: '2026-10-01', size_bytes: 42,
      first_seen_at: new Date('2026-10-01T08:00:00Z'), last_seen_at: new Date('2026-10-02T08:00:00Z'),
    };
    await scratch('asset_software').insert(legacy);
    await migrate([original, distribution, expansion]);
    const installs = () => scratch('asset_software').where({ tenant, asset_id: assetId }).orderBy('version');
    const [expanded] = await installs();
    await cutoverSoftwareInstallations(scratch);
    expect(await installs()).toEqual([expanded]);
    expect(expanded).toMatchObject({
      ...legacy, install_date: expect.any(Date), size_bytes: '42',
      install_id: expect.any(String), install_key: 'legacy', inventory_source: null, architecture: null,
    });
    expect(installedDay(expanded)).toBe(legacy.install_date);

    Object.assign(holder, {
      knex: scratch, tenant, userId: randomUUID(), permissions: new Set(['read', 'update']),
      readableClientIds: new Set([clientId]), updateAllowed: true, redactedFields: [],
    });
    const add = (version: string) => upsertAssetSoftwareEntry(assetId, { intent: 'add', name, publisher, version });
    const duplicate = { software_id: softwareId, installed: false };
    const summary = () => getClientSoftwareSummary({ clientId });
    expect(await add('1')).toEqual(duplicate);
    expect(await installs()).toEqual([expanded]);
    expect(await summary()).toMatchObject({
      total: 1, rows: [{ asset_count: 1, install_count: 1, versions: ['1'] }],
    });

    expect(await add('2')).toEqual({ software_id: softwareId, installed: true });
    const rows = await installs();
    expect(rows).toHaveLength(2);
    expect(rows[0]).toEqual(expanded);
    expect(rows[1]).toMatchObject({ software_id: softwareId, version: '2', is_current: true });
    expect(new Set(rows.map(row => row.install_id)).size).toBe(2);
    expect(await getAssetSoftware({ asset_id: assetId })).toMatchObject({
      total: 2,
      software: expect.arrayContaining(rows.map(row => expect.objectContaining({
        install_id: row.install_id, version: row.version,
      }))),
    });
    const twoVersionSummary = {
      total: 1, rows: [{ asset_count: 1, install_count: 2, versions: ['1', '2'], assets: [{ asset_id: assetId }] }],
    };
    expect(await summary()).toMatchObject(twoVersionSummary);

    for (const version of ['1', '2']) {
      expect(await add(version)).toEqual(duplicate);
      expect(await installs()).toEqual(rows);
    }
    expect(await summary()).toMatchObject(twoVersionSummary);

    const edit = (version?: string) => upsertAssetSoftwareEntry(assetId, {
      software_id: softwareId, install_id: rows[1].install_id, version,
    });
    expect(await edit('1')).toMatchObject({
      actionError: 'Another installation already has these identity fields',
    });
    expect(await installs()).toEqual(rows);
    expect(await summary()).toMatchObject(twoVersionSummary);

    expect(await edit('3')).toEqual(duplicate);
    const [one, three] = await installs();
    expect(one).toEqual(expanded);
    expect(three).toMatchObject({ install_id: rows[1].install_id, version: '3', is_current: true });
    expect(await edit()).toEqual(duplicate);
    expect(await summary()).toMatchObject({
      total: 1, rows: [{ asset_count: 1, install_count: 2, versions: ['1', '3'] }],
    });

    for (const identity of [{ install_path: '/opt/compiler' }, { architecture: 'arm64' }]) {
      const addSibling = () => upsertAssetSoftwareEntry(assetId, { intent: 'add', name, publisher, version: '1', ...identity });
      expect(await addSibling()).toEqual({ software_id: softwareId, installed: true });
      expect(await addSibling()).toEqual(duplicate);
    }
    const withSiblings = await installs();
    expect(withSiblings).toHaveLength(4);
    expect(withSiblings.find(row => row.install_id === expanded.install_id)).toEqual(expanded);
  } finally {
    try {
      await scratch.destroy();
      if (created) await admin.raw('DROP DATABASE ??', [database]);
    } finally {
      await admin.destroy();
    }
  }
}, 30_000);

describe('asset software writes against the database', () => {
  let trx: Knex.Transaction;
  let tenant: string;
  let clientId: string;
  let assetId: string;

  const installs = () => trx('asset_software').where({ tenant, asset_id: assetId }).orderBy('software_id');
  const rowFor = async (name: string) => {
    const catalog = await trx('software_catalog').where({ tenant, name }).first('software_id');
    return trx('asset_software').where({ tenant, asset_id: assetId, software_id: catalog!.software_id }).first();
  };

  beforeEach(async () => {
    trx = await db.transaction();
    holder.knex = trx;
    tenant = randomUUID();
    clientId = randomUUID();
    holder.tenant = tenant;
    holder.userId = randomUUID();
    holder.permissions = new Set(['read', 'update']);
    holder.readableClientIds = new Set([clientId]);
    holder.updateAllowed = true;
    holder.redactedFields = [];

    await seedTenant(trx, tenant, clientId);
    assetId = await seedAsset(trx, tenant, clientId);
  });

  afterEach(async () => {
    await trx?.rollback().catch(() => undefined);
  });

  it.each([false, true])('preserves an AMP-restored install on duplicate Add (fallback key: %s)', async fallback => {
    const name = 'Portable Compiler';
    const publisher = 'Example Org';
    const softwareId = randomUUID();
    await trx('software_catalog').insert({
      tenant, software_id: softwareId, name, normalized_name: 'portable compiler', publisher,
    });
    // Exercise the AMP applier's key allocation. Only the references already
    // resolved by the import ledger are supplied by the fixture.
    const { WORKSPACE_APPLIERS } = await vi.importActual<{
      WORKSPACE_APPLIERS: {
        software_installations: {
          apply(
            trx: Knex.Transaction,
            context: {
              tenant: string;
              targetPolicies: { transfer: true };
              columns: (trx: Knex, table: string) => Promise<Record<string, Knex.ColumnInfo>>;
              resolveReference: (trx: Knex, entity: string, reference: string) => Promise<string>;
            },
            payload: Record<string, unknown>,
          ): Promise<{ targetEntityId: string }>;
        };
      };
    }>('@alga-psa/jobs/lib/migrations/apply/workspaceAppliers');
    const restore = (current: number) => WORKSPACE_APPLIERS.software_installations.apply(trx, {
      tenant,
      targetPolicies: { transfer: true },
      columns: async (db, table) => db(table).columnInfo(),
      resolveReference: async (_db, _entity, reference) => reference,
    }, {
      asset_package_record_id: assetId, software_package_record_id: softwareId,
      version: '1', path: null, architecture: null, current,
      first_seen_at: '2026-10-01T08:00:00Z', last_seen_at: '2026-10-02T08:00:00Z',
      installed_at: '2026-10-01', last_installed_at: '2026-10-01T08:00:00Z', size: 42,
      removed_at: current ? null : '2026-10-03T08:00:00Z',
    });
    if (fallback) await restore(0);
    const { targetEntityId } = await restore(1);
    const byId = () => installs().orderBy('install_id');
    const before = await byId();
    const restored = before.find(row => row.install_id === targetEntityId);
    expect(restored).toMatchObject({
      install_key: fallback ? `legacy:${targetEntityId}` : expect.stringMatching(/^v1:[0-9a-f]{64}$/),
      inventory_source: null, version: '1', install_path: null, architecture: null, is_current: true,
    });

    const add = (version: string) => upsertAssetSoftwareEntry(assetId, {
      intent: 'add', name, publisher, version, install_path: null, architecture: null,
    });
    expect(await add(' 1 ')).toEqual({ software_id: softwareId, installed: false });
    expect(await byId()).toEqual(before);
    expect(await getClientSoftwareSummary({ clientId })).toMatchObject({
      total: 1, rows: [{ asset_count: 1, install_count: 1, versions: ['1'] }],
    });

    expect(await add('2')).toEqual({ software_id: softwareId, installed: true });
    const after = await byId();
    const added = after.find(row => row.version === '2');
    expect(added).toMatchObject({ install_id: expect.any(String), software_id: softwareId, is_current: true });
    expect(after.filter(row => row.install_id !== added.install_id)).toEqual(before);
    expect(await getClientSoftwareSummary({ clientId })).toMatchObject({
      total: 1, rows: [{ asset_count: 1, install_count: 2, versions: ['1', '2'] }],
    });

    expect(await upsertAssetSoftwareEntry(assetId, {
      software_id: softwareId, install_id: added.install_id, version: '1',
    })).toMatchObject({ actionError: 'Another installation already has these identity fields' });
    expect(await byId()).toEqual(after);
  });

  it('checks an edited installation using its retained path and architecture', async () => {
    const name = 'Compiler';
    const fields = { install_path: '/opt/compiler', architecture: 'arm64' };
    const softwareId = randomUUID();
    await trx('software_catalog').insert({ tenant, software_id: softwareId, name, normalized_name: 'compiler' });
    await trx('asset_software').insert({
      tenant, asset_id: assetId, software_id: softwareId, install_key: 'legacy', version: '1', ...fields,
    });
    expect(await upsertAssetSoftwareEntry(assetId, {
      intent: 'add', name, version: '2', ...fields,
    })).toEqual({ software_id: softwareId, installed: true });
    const byVersion = () => installs().orderBy('version');
    const before = await byVersion();
    const target = { software_id: softwareId, install_id: before[1].install_id };

    expect(await upsertAssetSoftwareEntry(assetId, { ...target, version: '1' })).toMatchObject({
      actionError: 'Another installation already has these identity fields',
    });
    expect(await byVersion()).toEqual(before);

    expect(await upsertAssetSoftwareEntry(assetId, { ...target, version: '1', install_path: null }))
      .toEqual({ software_id: softwareId, installed: false });
    expect(await installs().where({ install_id: target.install_id }).first()).toMatchObject({
      version: '1', install_path: null, architecture: 'arm64',
    });

    const legacyId = before[0].install_id;
    expect(await markAssetSoftwareUninstalled(assetId, softwareId, legacyId)).toEqual({ uninstalled: true });
    const history = () => installs().where({ install_id: legacyId }).first();
    const inactive = await history();
    expect(await upsertAssetSoftwareEntry(assetId, { ...target, ...fields }))
      .toEqual({ software_id: softwareId, installed: false });
    expect(await history()).toEqual(inactive);
    expect(await installs().where({ install_id: target.install_id }).first()).toMatchObject({
      version: '1', is_current: true, ...fields,
    });
  });

  it('keeps installation duplicate checks scoped to the asset, tenant and catalog title', async () => {
    const name = 'Compiler';
    const softwareId = randomUUID();
    await trx('software_catalog').insert({ tenant, software_id: softwareId, name, normalized_name: 'compiler' });
    await trx('asset_software').insert({
      tenant, asset_id: assetId, software_id: softwareId, install_key: 'legacy', version: '1',
    });
    const [original] = await installs();
    const add = (id: string) => upsertAssetSoftwareEntry(id, { intent: 'add', name, version: '1' });
    expect(await add(await seedAsset(trx, tenant, clientId))).toEqual({ software_id: softwareId, installed: true });

    const otherTenant = randomUUID();
    const otherClient = randomUUID();
    await seedTenant(trx, otherTenant, otherClient);
    await seedAsset(trx, otherTenant, otherClient, assetId);
    await trx('software_catalog').insert({ tenant: otherTenant, software_id: softwareId, name, normalized_name: 'compiler' });
    holder.tenant = otherTenant;
    holder.readableClientIds.add(otherClient);
    expect(await add(assetId)).toEqual({ software_id: softwareId, installed: true });
    expect(await installs()).toEqual([original]);
    expect(await getClientSoftwareSummary({ clientId: otherClient })).toMatchObject({
      total: 1, rows: [{ asset_count: 1, install_count: 1, versions: ['1'] }],
    });

    holder.tenant = tenant;
    const otherTitle = await upsertAssetSoftwareEntry(assetId, {
      intent: 'add', name, publisher: 'Other publisher', version: '1',
    });
    expect(otherTitle).toMatchObject({ installed: true });
    expect(await installs()).toHaveLength(2);
    expect(await installs().where({ software_id: softwareId }).first()).toEqual(original);
  });

  it('installs a list, then marks the titles missing from the next list uninstalled', async () => {
    const firstSync = new Date('2026-11-01T08:00:00.000Z');
    const first = await replaceAssetSoftware(assetId, [
      { name: 'Google Chrome', publisher: 'Google LLC', version: '125.0' },
      { name: 'Slack', publisher: 'Slack Technologies', version: '4.1', install_date: '2026-10-15', size_bytes: 4938 },
    ], firstSync);
    expect(first).toEqual({ installed: 2, uninstalled: 0, total_current: 2 });

    const slack = await rowFor('Slack');
    expect(slack).toMatchObject({ version: '4.1', is_current: true, uninstalled_at: null });
    // BIGINT comes back from the driver as a string, so compare the number it holds.
    expect(Number(slack!.size_bytes)).toBe(4938);
    expect(installedDay(slack)).toBe('2026-10-15');

    const secondSync = new Date('2026-11-02T08:00:00.000Z');
    const second = await replaceAssetSoftware(assetId, [
      { name: 'Google Chrome', publisher: 'Google LLC', version: '126.0' },
    ], secondSync);
    expect(second).toEqual({ installed: 1, uninstalled: 2, total_current: 1 });

    // The uninstalled row is kept, not deleted: the history and the version stay.
    expect(await installs()).toHaveLength(3);
    const uninstalledSlack = await rowFor('Slack');
    expect(uninstalledSlack).toMatchObject({ is_current: false, version: '4.1' });
    expect(uninstalledSlack!.uninstalled_at).toEqual(secondSync);
    expect((await installs()).filter(row => row.is_current)).toMatchObject([{ version: '126.0', is_current: true }]);
  });

  it('reinstalls a title without losing its original first_seen_at', async () => {
    const firstSync = new Date('2026-11-01T08:00:00.000Z');
    await replaceAssetSoftware(assetId, [{ name: 'Slack', publisher: 'Slack Technologies', version: '4.1' }], firstSync);
    await replaceAssetSoftware(assetId, [], new Date('2026-11-02T08:00:00.000Z'));

    const reinstall = await replaceAssetSoftware(
      assetId,
      [{ name: 'Slack', publisher: 'Slack Technologies', version: '4.1' }],
      new Date('2026-11-03T08:00:00.000Z'),
    );

    expect(reinstall).toEqual({ installed: 1, uninstalled: 0, total_current: 1 });
    const slack = await rowFor('Slack');
    expect(slack).toMatchObject({ is_current: true, uninstalled_at: null, version: '4.1' });
    expect(slack!.first_seen_at).toEqual(firstSync);
    expect(await installs()).toHaveLength(1);
  });

  it('clears a field for an explicit null and keeps it for an omitted key', async () => {
    await replaceAssetSoftware(assetId, [
      { name: 'Google Chrome', publisher: 'Google LLC', version: '125.0', install_date: '2026-10-15' },
      { name: 'Slack', publisher: 'Slack Technologies', version: '4.1', install_date: '2026-09-01' },
    ]);

    await replaceAssetSoftware(assetId, [
      { name: 'Google Chrome', publisher: 'Google LLC', version: null, install_date: null },
      { name: 'Slack', publisher: 'Slack Technologies' },
    ]);

    expect(await rowFor('Google Chrome')).toMatchObject({ version: null, install_date: null });
    const slack = await rowFor('Slack');
    expect(slack).toMatchObject({ version: '4.1' });
    expect(installedDay(slack)).toBe('2026-09-01');
  });

  it('reuses one catalog row for the same title on a second asset', async () => {
    await replaceAssetSoftware(assetId, [{ name: 'Google Chrome', publisher: 'Google LLC' }]);
    const otherAsset = await seedAsset(trx, tenant, clientId);
    await replaceAssetSoftware(otherAsset, [{ name: 'Google Chrome', publisher: 'Google LLC' }]);

    const catalogRows = await trx('software_catalog').where({ tenant, name: 'Google Chrome' });
    expect(catalogRows).toHaveLength(1);
    const shared = await trx('asset_software').where({ tenant, software_id: catalogRows[0].software_id });
    expect(shared.map((row) => row.asset_id).sort()).toEqual([assetId, otherAsset].sort());
  });

  it('adds and edits one title through the upsert without touching the rest of the list', async () => {
    await replaceAssetSoftware(assetId, [{ name: 'Google Chrome', publisher: 'Google LLC', version: '125.0' }]);

    const added: any = await upsertAssetSoftwareEntry(assetId, {
      name: 'Slack', publisher: 'Slack Technologies', version: '4.1', install_date: '2026-10-15',
    });
    expect(added).toMatchObject({ installed: true, software_id: expect.any(String) });
    expect(await installs()).toHaveLength(2);

    const edited: any = await upsertAssetSoftwareEntry(assetId, {
      name: 'Slack', publisher: 'Slack Technologies', version: null,
    });
    expect(edited).toMatchObject({ software_id: added.software_id, installed: false });
    const slack = await rowFor('Slack');
    expect(slack).toMatchObject({ version: null, is_current: true });
    // An omitted install_date keeps the stored day.
    expect(installedDay(slack)).toBe('2026-10-15');
    expect(await rowFor('Google Chrome')).toMatchObject({ version: '125.0', is_current: true });
  });

  /**
   * An existing install is edited by catalog id, so a row stored under another
   * writer's `normalized_name` is still the row on screen. The NinjaOne sync
   * lower-cases the title and keeps its punctuation, while the shared sync
   * strips it, so an edit that re-derived the identity from the title would
   * miss these rows and install a duplicate beside the one being edited.
   */
  it.each([
    ['a NinjaOne-written punctuated title', 'Microsoft Visual C++ 2015-2022 Redistributable (x64)', 'microsoft visual c++ 2015-2022 redistributable (x64)', 'Microsoft Corporation'],
    ['a title no normalizer can key', 'ソフトウェア', '', null],
  ])('edits %s by its catalog id', async (_label, name, normalizedName, publisher) => {
    const softwareId = randomUUID();
    const firstSeen = new Date('2026-10-01T08:00:00.000Z');
    await trx('software_catalog').insert({
      tenant,
      software_id: softwareId,
      name,
      normalized_name: normalizedName,
      publisher,
      category: 'application',
      software_type: 'application',
    });
    await trx('asset_software').insert({
      tenant,
      asset_id: assetId,
      software_id: softwareId,
      version: '14.0.1',
      install_key: 'legacy',
      first_seen_at: firstSeen,
      last_seen_at: firstSeen,
      is_current: true,
    });

    const edited: any = await upsertAssetSoftwareEntry(assetId, {
      software_id: softwareId,
      version: '14.40.3',
      install_date: '2026-11-20',
    });

    expect(edited).toEqual({ software_id: softwareId, installed: false });
    // No second catalog row and no second install: the row itself changed.
    expect(await trx('software_catalog').where({ tenant })).toHaveLength(1);
    const rows = await installs();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ software_id: softwareId, version: '14.40.3', is_current: true });
    expect(installedDay(rows[0])).toBe('2026-11-20');
    expect(rows[0].first_seen_at).toEqual(firstSeen);
  });

  it('refuses an edit naming a catalog row that is gone, or a malformed id', async () => {
    const missing: any = await upsertAssetSoftwareEntry(assetId, { software_id: randomUUID(), version: '1.0' });
    const malformed: any = await upsertAssetSoftwareEntry(assetId, { software_id: 'not-a-uuid', version: '1.0' });

    expect(missing.actionError).toContain('no longer exists');
    expect(malformed.actionError).toContain('software_id');
    expect(await installs()).toEqual([]);
  });

  it('marks one title uninstalled, keeps its history, and reinstalls it on the next upsert', async () => {
    await replaceAssetSoftware(assetId, [
      { name: 'Google Chrome', publisher: 'Google LLC', version: '125.0' },
      { name: 'Slack', publisher: 'Slack Technologies', version: '4.1' },
    ], new Date('2026-11-01T08:00:00.000Z'));
    const slackId = (await trx('software_catalog').where({ tenant, name: 'Slack' }).first('software_id'))!.software_id;

    expect(await markAssetSoftwareUninstalled(assetId, slackId)).toEqual({ uninstalled: true });
    const uninstalled = await rowFor('Slack');
    expect(uninstalled).toMatchObject({ is_current: false, version: '4.1' });
    expect(uninstalled!.uninstalled_at).not.toBeNull();
    // Idempotent: a second removal changes nothing.
    expect(await markAssetSoftwareUninstalled(assetId, slackId)).toEqual({ uninstalled: false });
    expect(await installs()).toHaveLength(2);

    const reinstalled: any = await upsertAssetSoftwareEntry(assetId, { name: 'Slack', publisher: 'Slack Technologies', version: '4.4' });
    expect(reinstalled).toMatchObject({ software_id: slackId, installed: true });
    const slack = await rowFor('Slack');
    expect(slack).toMatchObject({ is_current: true, uninstalled_at: null, version: '4.4' });
    expect(slack!.first_seen_at).toEqual(new Date('2026-11-01T08:00:00.000Z'));
  });

  it('targets a sibling by installation ID and aggregates current installs by distinct device', async () => {
    const items = [
      { name: 'Compiler', version: '1.0', install_path: '/opt/example/one' },
      { name: 'Compiler', version: '2.0', install_path: '/opt/example/two' },
    ];
    expect(await replaceAssetSoftware(assetId, items)).toEqual({ installed: 2, uninstalled: 0, total_current: 2 });
    const [one, two] = (await installs()).sort((left, right) => left.version.localeCompare(right.version));
    const { software_id, install_id } = one;
    let summary: any = await getClientSoftwareSummary({ clientId });
    expect(summary.rows).toMatchObject([{
      asset_count: 1, install_count: 2, versions: ['1.0', '2.0'], assets: [{ asset_id: assetId }],
    }]);
    expect(await upsertAssetSoftwareEntry(assetId, { software_id, version: '1.1' }))
      .toMatchObject({ actionError: expect.stringContaining('install_id') });
    expect(await markAssetSoftwareUninstalled(assetId, software_id))
      .toMatchObject({ actionError: expect.stringContaining('install_id') });

    expect(await upsertAssetSoftwareEntry(assetId, { software_id, install_id, version: '1.1' }))
      .toMatchObject({ installed: false });
    expect(await markAssetSoftwareUninstalled(assetId, software_id, install_id)).toEqual({ uninstalled: true });
    expect(await getRecentSoftwareChanges(assetId)).toMatchObject({ uninstalled: [{ install_id, version: '1.1' }] });
    expect(await getAssetSoftware({ asset_id: assetId })).toMatchObject({ software: [{ install_id: two.install_id }], total: 1 });
    const otherAsset = await seedAsset(trx, tenant, clientId);
    await replaceAssetSoftware(otherAsset, [items[0], { ...items[0], version: '3.0' }]);
    summary = await getClientSoftwareSummary({ clientId, page: 'all' });
    expect(summary.rows).toMatchObject([{
      asset_count: 2, install_count: 3, versions: ['1.0', '2.0', '3.0'],
    }]);
    expect(new Set(summary.rows[0].assets.map((asset: any) => asset.asset_id))).toEqual(new Set([assetId, otherAsset]));

    // Full replacement still removes omitted siblings when one retained ID is explicit.
    expect(await replaceAssetSoftware(otherAsset, [{ name: 'Compiler', version: '3.0', install_path: '/opt/example/one' }]))
      .toEqual({ installed: 0, uninstalled: 1, total_current: 1 });
    expect(await replaceAssetSoftware(assetId, [{ name: 'Compiler', install_id: two.install_id, install_path: null }]))
      .toEqual({ installed: 0, uninstalled: 0, total_current: 1 });
    expect(await getAssetSoftware({ asset_id: assetId })).toMatchObject({
      software: [{ install_id: two.install_id, version: '2.0', install_path: null }],
    });
  });

  it('retains sibling IDs and omitted metadata when a PUT reorders partial entries', async () => {
    const name = 'Compiler';
    await replaceAssetSoftware(assetId, [
      { name, version: '1', install_path: '/opt/one', size_bytes: 123 },
      { name, version: '2', install_path: '/opt/two', size_bytes: 456 },
    ]);
    const byVersion = async () => new Map((await installs()).map(row => [row.version, row]));
    const before = await byVersion();
    expect(await replaceAssetSoftware(assetId, [{ name, version: '2' }, { name, version: '1' }]))
      .toEqual({ installed: 0, uninstalled: 0, total_current: 2 });
    let after = await byVersion();
    expect(after.size).toBe(2);
    for (const [version, prior] of before) {
      expect(after.get(version)).toMatchObject({
        install_id: prior.install_id, first_seen_at: prior.first_seen_at,
        install_path: prior.install_path, size_bytes: prior.size_bytes, is_current: true,
      });
    }

    expect(await replaceAssetSoftware(assetId, [
      { name, version: '1', install_path: null, size_bytes: null },
      { name, version: '2', size_bytes: null },
    ])).toEqual({ installed: 0, uninstalled: 0, total_current: 2 });
    after = await byVersion();
    expect(after.get('1')).toMatchObject({ install_id: before.get('1').install_id, install_path: null, size_bytes: null });
    expect(after.get('2')).toMatchObject({ install_id: before.get('2').install_id, install_path: '/opt/two', size_bytes: null });
  });

  it('resolves a broad PUT entry after its sibling is matched, and requires IDs when both remain ambiguous', async () => {
    const name = 'Compiler';
    await replaceAssetSoftware(assetId, [
      { name, version: '1', install_path: '/opt/one' },
      { name, version: '1', install_path: '/opt/two' },
    ]);
    const preimage = await installs();
    expect(await replaceAssetSoftware(assetId, [{ name, version: '1' }]))
      .toMatchObject({ actionError: expect.stringContaining('Installation ID') });
    expect(await installs()).toEqual(preimage);

    expect(await replaceAssetSoftware(assetId, [
      { name, version: '1', size_bytes: 321 },
      { name, version: '1', install_path: '/opt/two' },
    ])).toEqual({ installed: 0, uninstalled: 0, total_current: 2 });
    const rows = await installs();
    expect(rows.find(row => row.install_path === '/opt/one')).toMatchObject({ size_bytes: '321' });
    expect(rows.find(row => row.install_path === '/opt/two')).toMatchObject({ size_bytes: null });
    expect(new Set(rows.map(row => row.install_id))).toEqual(new Set(preimage.map(row => row.install_id)));
  });

  it('rejects conflicting direct targets and an implicit duplicate of a direct target', async () => {
    const entry = { name: 'Compiler', version: '1', install_path: '/opt/a' };
    await replaceAssetSoftware(assetId, [entry]);
    const before = await installs();
    const targeted = { ...entry, install_id: before[0].install_id };
    expect(await replaceAssetSoftware(assetId, [targeted, { ...targeted, version: '2' }]))
      .toMatchObject({ actionError: expect.stringContaining('Conflicting identity') });
    expect(await replaceAssetSoftware(assetId, [targeted, entry]))
      .toMatchObject({ actionError: expect.stringContaining('Multiple entries') });
    expect(await installs()).toEqual(before);
  });

  it('keeps a uniquely resolvable clear beside an entry with omitted identity fields', async () => {
    const name = 'Compiler';
    await replaceAssetSoftware(assetId, [
      { name, version: '1', install_path: '/opt/a' },
      { name, version: '2', install_path: '/opt/a' },
    ]);
    const prior = await installs().orderBy('version');
    expect(await replaceAssetSoftware(assetId, [
      { name, install_path: '/opt/a' },
      { name, version: '1', install_path: null },
    ])).toEqual({ installed: 0, uninstalled: 0, total_current: 2 });
    const rows = await installs().orderBy('version');
    expect(rows).toMatchObject([
      { install_id: prior[0].install_id, version: '1', install_path: null },
      { install_id: prior[1].install_id, version: '2', install_path: '/opt/a' },
    ]);
  });

  it.each([false, true])('creates the first null-path sibling through PUT with reversed order %s', async reversed => {
    const withPath = { name: 'Compiler', version: '1', install_path: '/opt/a' };
    const withoutPath = { ...withPath, install_path: null };
    await replaceAssetSoftware(assetId, [{ ...withPath, size_bytes: 42, install_date: '2026-10-01' }]);
    const [original] = await installs();
    expect(await installs()).toHaveLength(1);

    const ordered = reversed ? [withoutPath, withPath] : [withPath, withoutPath];
    expect(await putSoftware(assetId, ordered)).toMatchObject({
      status: 200, body: { data: { installed: 1, uninstalled: 0, total_current: 2 } },
    });
    const stableRows = async () => (await installs().orderBy('install_id')).map(row =>
      Object.fromEntries(Object.entries(row).filter(([column]) =>
        column !== 'last_seen_at' && column !== 'installation_write_toggle')));
    const after = await stableRows();
    expect(after).toHaveLength(2);
    expect(await trx('software_catalog').where({ tenant })).toHaveLength(1);
    expect(after.find(row => row.install_path === '/opt/a')).toMatchObject({
      install_id: original.install_id, first_seen_at: original.first_seen_at,
      last_installed_at: original.last_installed_at, install_date: original.install_date,
      size_bytes: '42', version: '1', is_current: true,
    });
    expect(after.find(row => row.install_path === null)).toMatchObject({
      install_id: expect.any(String), software_id: original.software_id, version: '1', is_current: true,
    });
    expect(new Set(after.map(row => row.install_id)).size).toBe(2);

    const activity = await getRecentSoftwareChanges(assetId);
    for (const replay of [ordered, [...ordered].reverse()]) {
      expect(await putSoftware(assetId, replay)).toMatchObject({
        status: 200, body: { data: { installed: 0, uninstalled: 0, total_current: 2 } },
      });
      expect(await stableRows()).toEqual(after);
      expect(await getRecentSoftwareChanges(assetId)).toEqual(activity);
    }
  });

  it.each([false, true])('rejects a cross-source duplicate via PUT with reversed order %s', async reversed => {
    const title = { name: 'Compiler', publisher: 'Example Org' };
    await syncAssetSoftwareList(trx, tenant, assetId, [{ ...title, version: '1' }],
      new Date('2026-11-01T08:00:00Z'), { source: 'ninjaone' });
    expect(await upsertAssetSoftwareEntry(assetId, { ...title, intent: 'add', version: '2' }))
      .toMatchObject({ installed: true });
    const snapshot = async () => ({
      installs: await installs().orderBy('version'),
      history: await trx('asset_history').where({ tenant, asset_id: assetId }).orderBy('history_id'),
      catalog: await trx('software_catalog').where({ tenant }).orderBy('software_id'),
      asset: await trx('assets').where({ tenant, asset_id: assetId }).first(),
    });
    const before = await snapshot();
    const [provider, manual] = before.installs;
    expect(before.installs).toMatchObject([
      { version: '1', install_path: null, architecture: null, inventory_source: 'ninjaone', is_current: true },
      { version: '2', install_path: null, architecture: null, inventory_source: 'manual', is_current: true },
    ]);
    const keep = { ...title, install_id: provider.install_id, version: '1' };
    const edit = { ...title, install_id: manual.install_id, version: '1' };

    expect(await putSoftware(assetId, reversed ? [edit, keep] : [keep, edit])).toEqual({
      status: 400, body: { error: 'Another installation already has these identity fields' },
    });
    expect(await snapshot()).toEqual(before);

    // The provider takes the manual row's old version while the manual row
    // moves away from it. Only the final set of identities should be checked.
    expect(await putSoftware(assetId, [{ ...keep, version: '2' }, { ...edit, version: '3' }]))
      .toMatchObject({ status: 200, body: { data: { installed: 0, uninstalled: 0, total_current: 2 } } });
    expect(await putSoftware(assetId, [keep, { ...edit, version: '3' }]))
      .toMatchObject({ status: 200, body: { data: { installed: 0, uninstalled: 0, total_current: 2 } } });
    expect(await installs().orderBy('version')).toMatchObject([
      { install_id: provider.install_id, inventory_source: 'ninjaone', version: '1', is_current: true },
      { install_id: manual.install_id, inventory_source: 'manual', version: '3', is_current: true },
    ]);
  });

  it('adds three independent installations and edits and removes only the selected sibling', async () => {
    const entry = { intent: 'add' as const, name: 'Compiler', publisher: 'Example Org' };
    const byVersion = () => installs().orderBy('version');
    const summary = () => getClientSoftwareSummary({ clientId });
    const first = await upsertAssetSoftwareEntry(assetId, { ...entry, version: '1', install_date: '2026-10-01' });
    expect(first).toMatchObject({ installed: true });
    const [one] = await byVersion();
    const { software_id } = one;
    expect(await upsertAssetSoftwareEntry(assetId, { ...entry, version: '2', install_date: '2026-10-02' }))
      .toEqual({ software_id, installed: true });
    const [keptOne, two] = await byVersion();
    expect(keptOne).toEqual(one);
    expect(await upsertAssetSoftwareEntry(assetId, { ...entry, version: '3' }))
      .toEqual({ software_id, installed: true });
    const rows = await byVersion();
    expect(rows).toHaveLength(3);
    expect(rows.slice(0, 2)).toEqual([one, two]);
    expect(new Set(rows.map(row => row.install_id)).size).toBe(3);
    expect(rows.every(row => row.software_id === software_id && row.is_current)).toBe(true);
    expect(await trx('software_catalog').where({ tenant })).toHaveLength(1);
    expect(await summary()).toMatchObject({ rows: [{ asset_count: 1, install_count: 3, versions: ['1', '2', '3'] }] });

    const { install_id } = two;
    expect(await upsertAssetSoftwareEntry(assetId, { software_id, install_id, version: '2.1' }))
      .toEqual({ software_id, installed: false });
    expect(await markAssetSoftwareUninstalled(assetId, software_id, install_id)).toEqual({ uninstalled: true });
    const [afterOne, afterTwo, afterThree] = await byVersion();
    expect([afterOne, afterThree]).toEqual([one, rows[2]]);
    expect(afterTwo).toMatchObject({
      install_id, version: '2.1', is_current: false, uninstalled_at: expect.any(Date),
      first_seen_at: two.first_seen_at, install_date: two.install_date,
    });
    expect(await summary()).toMatchObject({
      rows: [{ asset_count: 1, install_count: 2, versions: ['1', '3'], assets: [{ asset_id: assetId }] }],
    });

    expect(await upsertAssetSoftwareEntry(assetId, { ...entry, version: '3', install_date: '2026-10-03' }))
      .toEqual({ software_id, installed: false });
    expect(await byVersion()).toEqual([afterOne, afterTwo, afterThree]);
    expect(await upsertAssetSoftwareEntry(assetId, { ...entry, version: '2.1' }))
      .toEqual({ software_id, installed: true });
    const reactivated = await byVersion();
    expect(reactivated).toHaveLength(3);
    expect(reactivated[1]).toMatchObject({
      install_id, first_seen_at: two.first_seen_at, install_date: two.install_date, is_current: true,
    });
  });

  it.each([false, true])('reactivates the null-path sibling with reversed PUT order %s', async reversed => {
    const name = 'Example';
    const withPath = { name, version: '1', install_path: '/opt/a' };
    const withoutPath = { name, version: '1', install_path: null };
    const firstSeen = new Date('2026-11-01T08:00:00Z');
    const removedAt = new Date('2026-11-02T08:00:00Z');
    const restoredAt = new Date('2026-11-03T08:00:00Z');
    expect(await replaceAssetSoftware(assetId, [withPath, withoutPath], firstSeen))
      .toEqual({ installed: 2, uninstalled: 0, total_current: 2 });
    const before = new Map((await installs()).map(row => [row.install_path, row.install_id]));

    expect(await replaceAssetSoftware(assetId, [withPath], removedAt))
      .toEqual({ installed: 0, uninstalled: 1, total_current: 1 });
    expect((await installs()).find(row => row.install_path === null)).toMatchObject({
      install_id: before.get(null), is_current: false, uninstalled_at: removedAt,
    });

    const restored = reversed ? [withoutPath, withPath] : [withPath, withoutPath];
    expect(await replaceAssetSoftware(assetId, restored, restoredAt))
      .toEqual({ installed: 1, uninstalled: 0, total_current: 2 });
    const rows = await installs();
    expect(rows).toHaveLength(2);
    for (const row of rows) {
      expect(row).toMatchObject({
        install_id: before.get(row.install_path), first_seen_at: firstSeen,
        is_current: true, uninstalled_at: null,
        last_installed_at: row.install_path === null ? restoredAt : firstSeen,
      });
    }
  });

  it('rejects an Add intent combined with a target', async () => {
    const target = { software_id: randomUUID(), install_id: randomUUID() };
    const entry = { ...target, intent: 'add' as const, name: 'Compiler' };
    // @ts-expect-error Exercise validation for a malformed request at runtime.
    expect(await upsertAssetSoftwareEntry(assetId, entry))
      .toMatchObject({ actionError: expect.stringContaining('Add requires a title') });
    expect(await installs()).toHaveLength(0);
  });

  it('keeps manual validation for titles unsupported by the manual normalizer', async () => {
    expect(await replaceAssetSoftware(assetId, [{ name: 'ソフトウェア' }]))
      .toMatchObject({ actionError: expect.any(String) });
    expect(await installs()).toEqual([]);
  });

  it('shows the written list through the read action', async () => {
    await replaceAssetSoftware(assetId, [
      { name: 'Google Chrome', publisher: 'Google LLC', version: '125.0' },
      { name: 'Slack', publisher: 'Slack Technologies', version: '4.1' },
    ]);
    await replaceAssetSoftware(assetId, [{ name: 'Google Chrome', publisher: 'Google LLC', version: '125.0' }]);

    const current: any = await getAssetSoftware({ asset_id: assetId });
    expect(current.total).toBe(1);
    expect(current.software.map((row: any) => row.name)).toEqual(['Google Chrome']);

    const withHistory: any = await getAssetSoftware({ asset_id: assetId, include_uninstalled: true });
    expect(withHistory.total).toBe(2);
  });

  it('refuses every writer on an unreadable asset with the same error as a missing one', async () => {
    holder.readableClientIds = new Set();
    const unreadable = await Promise.all([
      replaceAssetSoftware(assetId, [{ name: 'Slack' }]),
      upsertAssetSoftwareEntry(assetId, { name: 'Slack' }),
      upsertAssetSoftwareEntry(assetId, { intent: 'add', name: 'Slack' }),
      markAssetSoftwareUninstalled(assetId, randomUUID()),
    ]);
    const missing = await replaceAssetSoftware(randomUUID(), [{ name: 'Slack' }]);

    expect(unreadable.every((result: any) => /Asset not found/.test(result.actionError ?? ''))).toBe(true);
    expect(unreadable[0]).toEqual(missing);
    expect(await installs()).toEqual([]);
  });

  it('refuses every writer on a readable asset the caller may not update', async () => {
    holder.updateAllowed = false;
    const denied = await Promise.all([
      replaceAssetSoftware(assetId, [{ name: 'Slack' }]),
      upsertAssetSoftwareEntry(assetId, { name: 'Slack' }),
      upsertAssetSoftwareEntry(assetId, { intent: 'add', name: 'Slack' }),
      markAssetSoftwareUninstalled(assetId, randomUUID()),
    ]);
    expect(denied.every((result: any) => /Cannot update assets/.test(result.permissionError ?? ''))).toBe(true);
    expect(await installs()).toEqual([]);
  });

  it('refuses every writer without the coarse asset:update permission', async () => {
    holder.permissions = new Set(['read']);
    const denied = await Promise.all([
      replaceAssetSoftware(assetId, [{ name: 'Slack' }]),
      upsertAssetSoftwareEntry(assetId, { name: 'Slack' }),
      upsertAssetSoftwareEntry(assetId, { intent: 'add', name: 'Slack' }),
      markAssetSoftwareUninstalled(assetId, randomUUID()),
    ]);
    expect(denied.every((result: any) => /Cannot update assets/.test(result.permissionError ?? ''))).toBe(true);
    expect(await installs()).toEqual([]);
  });

  it('returns counts only, so a redacted reader has no software field to leak', async () => {
    holder.redactedFields = ['software_catalog.name', 'asset_software.version'];
    const result: any = await replaceAssetSoftware(assetId, [{ name: 'Slack', publisher: 'Slack Technologies', version: '4.1' }]);
    // Field-level redaction of the response is the REST layer's job; the action
    // echoes no row data at all, so there is nothing here to project.
    expect(Object.keys(result).sort()).toEqual(['installed', 'total_current', 'uninstalled']);
  });

  it('writes a payload at the documented cap of 5000 titles', async () => {
    const items = Array.from({ length: 5000 }, (_, index) => ({
      name: `Capped App ${index}`,
      publisher: 'Cap Vendor',
      version: '1.0',
    }));

    const startedAt = Date.now();
    const result: any = await replaceAssetSoftware(assetId, items);
    const elapsedMs = Date.now() - startedAt;

    expect(result).toEqual({ installed: 5000, uninstalled: 0, total_current: 5000 });
    expect(await installs()).toHaveLength(5000);
    // Recorded so the cap in the REST route stays grounded in a real measurement.
    console.log(`replaceAssetSoftware: 5000 titles in ${elapsedMs}ms`);
  }, 120_000);
});

describe('concurrent asset software replacements', () => {
  let tenant: string;
  let clientId: string;
  let assetId: string;

  beforeEach(async () => {
    // Real concurrency needs two committed connections, so this suite writes
    // outside a wrapping transaction and cleans up after itself.
    holder.knex = db;
    tenant = randomUUID();
    clientId = randomUUID();
    holder.tenant = tenant;
    holder.userId = randomUUID();
    holder.permissions = new Set(['read', 'update']);
    holder.readableClientIds = new Set([clientId]);
    holder.updateAllowed = true;
    holder.redactedFields = [];

    await seedTenant(db, tenant, clientId);
    assetId = await seedAsset(db, tenant, clientId);
  });

  // Deleted in dependency order and deliberately not swallowed: a leftover row
  // would outlive the run in the shared workspace database.
  afterEach(async () => {
    await db('asset_software').where({ tenant }).del();
    await db('software_catalog').where({ tenant }).del();
    await db('asset_history').where({ tenant }).del();
    await db('asset_tag_claims').where({ tenant }).del();
    await db('assets').where({ tenant }).del();
    await db('clients').where({ tenant }).del();
    await db('tenants').where({ tenant }).del();
  });

  it('serializes two replacements of the same asset on the asset row', async () => {
    const list = [
      { name: 'Google Chrome', publisher: 'Google LLC', version: '125.0' },
      { name: 'Slack', publisher: 'Slack Technologies', version: '4.1' },
    ];

    const [first, second] = await Promise.all([
      replaceAssetSoftware(assetId, list),
      replaceAssetSoftware(assetId, list),
    ]);

    // Whichever lands first installs; the other finds the rows already there.
    expect((first as any).total_current).toBe(2);
    expect((second as any).total_current).toBe(2);
    expect([(first as any).installed, (second as any).installed].sort()).toEqual([0, 2]);

    const rows = await db('asset_software').where({ tenant, asset_id: assetId });
    expect(rows).toHaveLength(2);
    expect(rows.every((row) => row.is_current)).toBe(true);
    expect(await db('software_catalog').where({ tenant })).toHaveLength(2);
  });
  it('rejects an older snapshot that waited for the newer asset write to commit', async () => {
    const olderAt = new Date('2026-11-01T08:00:00Z');
    const newerAt = new Date('2026-11-02T08:00:00Z');
    const newerWrite = await db.transaction();
    await newerWrite('assets').where({ tenant, asset_id: assetId }).forUpdate().first();
    const older = replaceAssetSoftware(assetId, [{ name: 'Older snapshot' }], olderAt);
    await new Promise<void>(resolve => setImmediate(resolve));
    try {
      holder.knex = newerWrite;
      expect(await replaceAssetSoftware(assetId, [{ name: 'Newer snapshot' }], newerAt))
        .toEqual({ installed: 1, uninstalled: 0, total_current: 1 });
      await newerWrite.commit();
    } finally {
      holder.knex = db;
      if (!newerWrite.isCompleted()) await newerWrite.rollback();
    }
    expect(await older).toEqual({ installed: 0, uninstalled: 0, total_current: 1 });
    const catalogRows = await db('software_catalog').where({ tenant });
    expect(catalogRows.map(row => row.name)).toEqual(['Newer snapshot']);
  });

  it.each([null, 'Example Publisher'])('resolves concurrent catalog misses for publisher %s', async publisher => {
    const otherAsset = await seedAsset(db, tenant, clientId);
    await Promise.all([assetId, otherAsset].map(id => replaceAssetSoftware(id, [{ name: 'Catalog Race', publisher }])));
    expect(await db('software_catalog').where({ tenant })).toHaveLength(1);
    expect(await db('asset_software').where({ tenant, is_current: true })).toHaveLength(2);
  });

});
