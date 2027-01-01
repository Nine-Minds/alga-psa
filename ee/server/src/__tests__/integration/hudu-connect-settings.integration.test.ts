/**
 * Reconnecting Hudu must not erase the tenant's sync configuration.
 *
 * `connectHudu` used to hand `settings: { password_access }` to
 * upsertHuduIntegration, which REPLACES the jsonb column: rotating the API key
 * wiped contact_sync, kb_sync, the asset layout map, autoSync and the last run
 * report. Verified here against a REAL hudu_integrations row — a mocked
 * repository cannot show which column the statement actually wrote.
 *
 * Setup mirrors hudu-asset-layout-map.integration.test.ts: direct knex handle,
 * single connection, and the shared advisory lock that serializes the Hudu
 * DB-integration files (the migration test DROPs the table this file reads).
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import knexFactory, { type Knex } from 'knex';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

import {
  connectHuduIntegration,
  getHuduIntegration,
  setHuduIntegrationActive,
  setHuduSyncRunState,
  upsertHuduIntegration,
} from '../../lib/integrations/hudu/huduIntegrationRepository';

const require = createRequire(import.meta.url);

const repoRoot = path.resolve(process.cwd(), '..', '..');
const migration = require(
  path.resolve(repoRoot, 'ee', 'server', 'migrations', '20260609120000_create_hudu_integrations.cjs')
);
const syncStateMigration = require(
  path.resolve(repoRoot, 'ee', 'server', 'migrations', '20260629120000_hudu_integrations_sync_state.cjs')
);

const TABLE = 'hudu_integrations';

function readPostgresPassword(): string {
  try {
    return fs.readFileSync(path.join(repoRoot, 'secrets', 'postgres_password'), 'utf8').trim();
  } catch {
    return process.env.DB_PASSWORD_ADMIN || 'postpass123';
  }
}

/** The configuration an admin set up before the reconnect. */
const CONFIGURED_SETTINGS = {
  password_access: true,
  autoSync: { enabled: true, cadence: 'daily' },
  asset_layout_type_map: { '7': 'workstation', '21': '__contacts__' },
  companies_cache: { companies: [{ id: 4, name: 'MC10 Check Co' }], fetched_at: '2026-12-01T00:00:00.000Z' },
  contact_sync: {
    enabled: true,
    direction: 'two_way',
    layout_ids: [21],
    field_map: { email: 'Email Address', phone: 'Cell Phone Number' },
    deactivation: 'mirror',
  },
  kb_sync: {
    enabled: true,
    direction: 'pull',
    include_central: true,
    include_drafts: false,
    push_unmapped: false,
  },
  last_sync: { assets: { created: 3 } },
};

let db: Knex;
let tenantId: string;

describe('hudu connect — keeps the tenant sync settings (DB integration)', () => {
  const HOOK_TIMEOUT = 60_000;

  beforeAll(async () => {
    db = knexFactory({
      client: 'pg',
      connection: {
        host: process.env.DB_HOST || 'localhost',
        port: parseInt(process.env.DB_PORT || '5432', 10),
        user: process.env.DB_USER_ADMIN || 'postgres',
        password: readPostgresPassword(),
        database: process.env.HUDU_TEST_DB_NAME || 'server',
      },
      pool: { min: 1, max: 1 },
    });

    await db.raw('select 1');
    await db.raw("select pg_advisory_lock(hashtext('hudu-db-integration-tests'))");

    const tenantRow = await db('tenants').first<{ tenant: string }>('tenant');
    if (!tenantRow) {
      throw new Error('No tenants exist in the local DB; cannot exercise hudu_integrations FKs.');
    }
    tenantId = tenantRow.tenant;

    if (!(await db.schema.hasTable(TABLE))) {
      await migration.up(db);
    }
    // The sibling migration test recreates the table from the first migration
    // alone, so the sync-state columns this file asserts on may be missing.
    if (!(await db.schema.hasColumn(TABLE, 'last_full_sync_at'))) {
      await syncStateMigration.up(db);
    }
  }, HOOK_TIMEOUT);

  afterAll(async () => {
    if (db && tenantId) {
      await db(TABLE).where({ tenant: tenantId }).del().catch(() => undefined);
    }
    await db?.raw('select pg_advisory_unlock_all()').catch(() => undefined);
    await db?.destroy().catch(() => undefined);
  }, HOOK_TIMEOUT);

  beforeEach(async () => {
    await db(TABLE).where({ tenant: tenantId }).del();
    await upsertHuduIntegration(db, tenantId, {
      base_url: 'http://hudu.localtest.me',
      is_active: true,
      connected_at: '2026-12-01T00:00:00.000Z',
      last_synced_at: '2026-12-02T00:00:00.000Z',
      settings: CONFIGURED_SETTINGS,
    });
  });

  it('rotating the API key on the same base URL keeps every sync setting', async () => {
    const row = await connectHuduIntegration(db, tenantId, {
      baseUrl: 'http://hudu.localtest.me',
      connectedAt: '2026-12-11T00:00:00.000Z',
      passwordAccess: false,
      resetInstanceScopedSettings: false,
    });

    expect(row.settings).toEqual({ ...CONFIGURED_SETTINGS, password_access: false });
    expect(row.is_active).toBe(true);

    // Read back through the repository, not the returning() projection.
    const stored = await getHuduIntegration(db, tenantId);
    expect(stored?.settings).toEqual({ ...CONFIGURED_SETTINGS, password_access: false });
  });

  it('retires syncing status on a key rotation while keeping the last completed report', async () => {
    const connection = (await getHuduIntegration(db, tenantId))!;
    expect(await setHuduSyncRunState(db, tenantId, { status: 'syncing' }, connection)).toBe(true);

    await connectHuduIntegration(db, tenantId, {
      baseUrl: connection.base_url!,
      connectedAt: '2026-12-11T00:00:00.000Z',
      passwordAccess: true,
      resetInstanceScopedSettings: false,
    });

    expect(await setHuduSyncRunState(db, tenantId, {
      status: 'completed',
      summary: { items_updated: 100 },
    }, connection)).toBe(false);
    expect(await getHuduIntegration(db, tenantId)).toMatchObject({
      sync_status: 'idle',
      sync_error: null,
      last_synced_at: connection.last_synced_at,
      settings: CONFIGURED_SETTINGS,
    });
  });

  it('disconnect then connect on the same base URL keeps every sync setting', async () => {
    await setHuduIntegrationActive(db, tenantId, false);

    await connectHuduIntegration(db, tenantId, {
      baseUrl: 'http://hudu.localtest.me',
      connectedAt: '2026-12-11T00:00:00.000Z',
      passwordAccess: true,
      resetInstanceScopedSettings: false,
    });

    const stored = await getHuduIntegration(db, tenantId);
    expect(stored?.is_active).toBe(true);
    expect(stored?.settings).toEqual(CONFIGURED_SETTINGS);
  });

  it('a DIFFERENT instance drops the ids and caches but keeps directions and policies', async () => {
    const row = await connectHuduIntegration(db, tenantId, {
      baseUrl: 'https://other.huducloud.test',
      connectedAt: '2026-12-11T00:00:00.000Z',
      passwordAccess: true,
      resetInstanceScopedSettings: true,
    });

    expect(row.base_url).toBe('https://other.huducloud.test');
    expect(row.settings).toEqual({
      password_access: true,
      autoSync: { enabled: true, cadence: 'daily' },
      contact_sync: {
        enabled: true,
        direction: 'two_way',
        field_map: { email: 'Email Address', phone: 'Cell Phone Number' },
        deactivation: 'mirror',
      },
      kb_sync: CONFIGURED_SETTINGS.kb_sync,
    });
    // The old instance's run report and its timestamps go with it.
    expect(row.last_synced_at).toBeNull();
    expect(row.last_full_sync_at).toBeNull();
  });

  it('connecting with no row at all bootstraps one', async () => {
    await db(TABLE).where({ tenant: tenantId }).del();

    const row = await connectHuduIntegration(db, tenantId, {
      baseUrl: 'http://hudu.localtest.me',
      connectedAt: '2026-12-11T00:00:00.000Z',
      passwordAccess: true,
      resetInstanceScopedSettings: false,
    });

    expect(row.settings).toEqual({ password_access: true });
    expect(row.is_active).toBe(true);
  });
});
