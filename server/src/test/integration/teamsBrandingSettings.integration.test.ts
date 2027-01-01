/**
 * Teams app branding against real PostgreSQL and real local file storage:
 * who may save, what is stored, what the downloaded package holds, and that
 * neither the tenant branding nor another tenant is touched.
 */

import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import sharp from 'sharp';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Knex } from 'knex';
import { v4 as uuidv4 } from 'uuid';
import { runWithTenant, tenantDb } from '@alga-psa/db';
import { createTestDbConnection, wireLocalTestDbEnv } from '../../../test-utils/dbConfig';
import { inspectTeamsAppPackage, isHigherVersion } from '../../../../packages/emulators/msgraph/src/teamsAppPackage';

type TestUser = { user_id: string; tenant: string; user_type: 'internal' | 'client' };

let testDb: Knex;
let mergedMigrationsDir: string | null = null;
let storageDir: string;
const session = vi.hoisted(() => ({ user: null as any }));
const originalEnv = { ...process.env };

vi.mock('redis', () => ({
  createClient: () => {
    throw new Error('redis unavailable in Teams branding integration tests');
  },
}));

vi.mock('@alga-psa/db', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@alga-psa/db')>();
  return {
    ...actual,
    createTenantKnex: async (tenant?: string) => ({ knex: testDb, tenant: tenant ?? actual.getTenantContext() }),
    getConnection: async () => testDb,
    getAdminConnection: async () => testDb,
  };
});

vi.mock('@alga-psa/db/admin', () => ({ getAdminConnection: async () => testDb }));

vi.mock('@alga-psa/event-bus/publishers', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@alga-psa/event-bus/publishers')>()),
  publishWorkflowEvent: vi.fn(),
}));

vi.mock('@alga-psa/auth/withAuth', () => ({
  withAuth: (action: (...args: any[]) => Promise<unknown>) => (...args: any[]) =>
    runWithTenant(session.user.tenant, () => action(session.user, { tenant: session.user.tenant }, ...args)),
}));

vi.mock('@alga-psa/ee-microsoft-teams/lib/actions/integrations/providerReadiness', () => ({
  getMicrosoftProfileReadiness: async () => ({ ready: true }),
}));

import { GET as downloadPackage } from '@alga-psa/ee-microsoft-teams/app/api/teams/package/download/route';
import {
  getTeamsBrandingSettingsImpl,
  previewTeamsBrandingIconImpl,
  saveTeamsBrandingSettingsImpl,
} from '@alga-psa/ee-microsoft-teams/lib/actions/integrations/teamsBrandingActions';
import { getTeamsBrandNameForTenant } from '@alga-psa/ee-microsoft-teams/lib/teams/resolveTeamsBrandName';
import { uploadEntityImage } from '@alga-psa/storage';

const repoRoot = path.resolve(__dirname, '../../../..');
const serverDir = path.join(repoRoot, 'server');

async function prepareMergedMigrationsDir(): Promise<string> {
  if (process.env.TEST_MIGRATIONS_DIR) return process.env.TEST_MIGRATIONS_DIR;
  mergedMigrationsDir = path.join(serverDir, `.ee-test-migrations-${process.pid}-${Date.now()}`);
  await fs.mkdir(mergedMigrationsDir, { recursive: true });
  await fs.cp(path.join(serverDir, 'migrations'), mergedMigrationsDir, { recursive: true, force: true });
  await fs.cp(path.join(repoRoot, 'ee/server/migrations'), mergedMigrationsDir, { recursive: true, force: true });
  return mergedMigrationsDir;
}

const t = (tenant: string, table: string) => tenantDb(testDb, tenant).table(table);
const drawing = (body: string) =>
  Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="256" height="256">${body}</svg>`);
const png = (body: string) => sharp(drawing(body)).png().toBuffer();
const TRIANGLE = '<path d="M128 10 L246 246 L10 246 Z" fill="#cc2233"/>';
const RING = '<circle cx="128" cy="128" r="90" fill="none" stroke="#2233cc" stroke-width="40"/>';
const BLOCK = '<rect width="256" height="256" fill="#123456"/>';

async function seedUser(tenant: string, options: { canManage?: boolean; client?: boolean } = {}): Promise<TestUser> {
  const userId = uuidv4();
  const now = new Date();
  await t(tenant, 'users').insert({
    tenant,
    user_id: userId,
    username: `teams-branding-${userId.slice(0, 8)}`,
    hashed_password: 'unused',
    user_type: options.client ? 'client' : 'internal',
    first_name: 'Teams',
    last_name: 'Admin',
    email: `teams-branding-${userId.slice(0, 8)}@example.test`,
    created_at: now,
    updated_at: now,
  });
  if (options.canManage) {
    const roleId = uuidv4();
    await t(tenant, 'roles').insert({
      tenant, role_id: roleId, role_name: `Settings ${roleId.slice(0, 8)}`, description: '', msp: true, client: false, created_at: now, updated_at: now,
    });
    const key = { resource: 'system_settings', action: 'update' };
    let permission = await t(tenant, 'permissions').where(key).first('permission_id');
    if (!permission) {
      permission = { permission_id: uuidv4() };
      await t(tenant, 'permissions').insert({ tenant, ...permission, ...key, msp: true, client: false, created_at: now });
    }
    await t(tenant, 'role_permissions').insert({ tenant, role_id: roleId, permission_id: permission.permission_id, created_at: now });
    await t(tenant, 'user_roles').insert({ tenant, user_id: userId, role_id: roleId, created_at: now });
  }
  return { user_id: userId, tenant, user_type: options.client ? 'client' : 'internal' };
}

async function seedTenant(clientName: string): Promise<{ tenant: string; admin: TestUser; clientId: string }> {
  const tenant = uuidv4();
  const now = new Date();
  await tenantDb(testDb, tenant)
    .unscoped('tenants', 'Teams branding integration test creates an isolated tenant')
    .insert({ tenant, client_name: clientName, email: `${tenant}@example.test`, created_at: now, updated_at: now });
  await t(tenant, 'tenant_settings').insert({
    tenant,
    settings: JSON.stringify({ branding: { clientName, primaryColor: '#8a4dea' } }),
    created_at: now,
    updated_at: now,
  });

  const profileId = uuidv4();
  const clientId = uuidv4();
  await t(tenant, 'microsoft_profiles').insert({
    tenant,
    profile_id: profileId,
    display_name: 'Primary',
    display_name_normalized: 'primary',
    client_id: clientId,
    tenant_id: uuidv4(),
    client_secret_ref: 'ref',
    is_default: true,
    is_archived: false,
    created_at: now,
    updated_at: now,
  });
  await t(tenant, 'teams_integrations').insert({
    tenant,
    selected_profile_id: profileId,
    install_status: 'active',
    created_at: now,
    updated_at: now,
  });
  return { tenant, admin: await seedUser(tenant, { canManage: true }), clientId };
}

const as = <T>(user: TestUser, run: () => Promise<T>): Promise<T> => {
  session.user = user;
  return runWithTenant(user.tenant, run);
};
const load = (user: TestUser) => as(user, () => getTeamsBrandingSettingsImpl(user, { tenant: user.tenant }));
const save = (user: TestUser, fields: Record<string, string | File>) => {
  const formData = new FormData();
  for (const [name, value] of Object.entries(fields)) formData.set(name, value);
  return as(user, () => saveTeamsBrandingSettingsImpl(user, { tenant: user.tenant }, formData));
};
const file = (bytes: Buffer, name = 'icon.png', type = 'image/png') => new File([new Uint8Array(bytes)], name, { type });
const setTenantLogo = async (user: TestUser, bytes: Buffer) => {
  const result = await as(user, () =>
    uploadEntityImage('tenant', user.tenant, file(bytes, 'logo.png'), user.user_id, user.tenant, 'tenant_logo', true)
  );
  expect(result.success).toBe(true);
};
const row = (tenant: string) => t(tenant, 'teams_integrations').first();
const settingsRow = async (tenant: string) => (await t(tenant, 'tenant_settings').first('settings')).settings;
const download = async (user: TestUser) => {
  const response = await as(user, () => downloadPackage());
  expect(response.status).toBe(200);
  return inspectTeamsAppPackage(Buffer.from(await response.arrayBuffer()));
};
const liveIconFiles = async (tenant: string) =>
  (await t(tenant, 'external_files').where({ is_deleted: false }).select('file_id', 'metadata')).filter(
    (stored: any) => stored.metadata?.context === 'teams_app_icon'
  );

describe('Teams app branding settings', () => {
  let tenant: string;
  let admin: TestUser;
  let clientId: string;

  beforeAll(async () => {
    process.env.EDITION = 'enterprise';
    process.env.NEXT_PUBLIC_EDITION = 'enterprise';
    process.env.NEXT_PUBLIC_BASE_URL = 'https://psa.example.test';
    storageDir = await fs.mkdtemp(path.join(os.tmpdir(), 'teams-branding-'));
    process.env.STORAGE_DEFAULT_PROVIDER = 'local';
    process.env.STORAGE_LOCAL_BASE_PATH = storageDir;

    wireLocalTestDbEnv();
    testDb = await createTestDbConnection({
      databaseName: 'test_database_teams_branding',
      migrationsDir: await prepareMergedMigrationsDir(),
      runSeeds: false,
    });
  }, 600_000);

  afterAll(async () => {
    await testDb?.destroy();
    if (mergedMigrationsDir) await fs.rm(mergedMigrationsDir, { recursive: true, force: true });
    if (storageDir) await fs.rm(storageDir, { recursive: true, force: true });
    process.env = originalEnv;
  });

  beforeEach(async () => {
    ({ tenant, admin, clientId } = await seedTenant('Contoso'));
    await setTenantLogo(admin, await png(TRIANGLE));
  });

  it('leaves a tenant that never used branding on the AlgaPSA package', async () => {
    const result = await load(admin);
    expect(result.settings).toMatchObject({ configured: true, enabled: false, revision: 0, saved: null });

    const app = await download(admin);
    expect(app).toMatchObject({ id: clientId, nameShort: 'AlgaPSA', accentColor: '#0F766E', version: '1.2.0', botId: clientId });
    await expect(getTeamsBrandNameForTenant(tenant)).resolves.toBe('AlgaPSA');
  });

  it('prefills from the tenant branding, saves a Teams-only copy and puts it in the package', async () => {
    const before = await settingsRow(tenant);
    const { settings } = await load(admin);
    expect(settings!.tenantBranding).toMatchObject({
      appName: 'Contoso', accentColor: '#8A4DEA', iconOrigin: 'tenant_logo', outlineFallback: false,
      iconPreview: expect.stringMatching(/^data:image\/png;base64,/),
      outlinePreview: expect.stringMatching(/^data:image\/png;base64,/),
    });
    const unbranded = await download(admin);

    const result = await save(admin, {
      enabled: 'true', appName: 'Contoso IT Desk', accentColor: '#123abc', iconSource: 'tenant_logo',
    });
    expect(result).toMatchObject({
      success: true,
      settings: { enabled: true, revision: 1, saved: { appName: 'Contoso IT Desk', accentColor: '#123ABC', iconOrigin: 'tenant_logo' } },
    });

    const app = await download(admin);
    expect(app).toMatchObject({
      id: clientId, botId: clientId, nameShort: 'Contoso IT Desk', nameFull: 'Contoso IT Desk for Microsoft Teams',
      accentColor: '#123ABC', version: '1.2.1', outline: { whiteOnTransparent: true },
    });
    expect(app.color.sha256).not.toBe(unbranded.color.sha256);
    expect((await row(tenant)).package_metadata).toMatchObject({ brandingRevision: 1, packageVersion: '1.2.1' });
    await expect(getTeamsBrandNameForTenant(tenant)).resolves.toBe('Contoso IT Desk');

    // The tenant branding stays as it was, and a later change of it does not reach Teams.
    expect(await settingsRow(tenant)).toEqual(before);
    await t(tenant, 'tenant_settings').update({ settings: JSON.stringify({ branding: { clientName: 'Renamed', primaryColor: '#000000' } }) });
    await setTenantLogo(admin, await png(RING));
    expect((await download(admin))).toEqual(app);
    expect((await load(admin)).settings!.tenantBranding).toMatchObject({ appName: 'Renamed', accentColor: '#000000' });
  });

  it('returns to AlgaPSA when turned off and restores the saved values when turned on again', async () => {
    await save(admin, { enabled: 'true', appName: 'Contoso IT Desk', accentColor: '#123ABC', iconSource: 'tenant_logo' });
    const branded = await download(admin);

    const off = await save(admin, { enabled: 'false' });
    expect(off.settings).toMatchObject({ enabled: false, revision: 2, saved: { appName: 'Contoso IT Desk' } });
    const plain = await download(admin);
    expect(plain).toMatchObject({ nameShort: 'AlgaPSA', accentColor: '#0F766E', version: '1.2.2' });
    await expect(getTeamsBrandNameForTenant(tenant)).resolves.toBe('AlgaPSA');

    await save(admin, { enabled: 'true', appName: 'Contoso IT Desk', accentColor: '#123ABC', iconSource: 'keep' });
    const again = await download(admin);
    expect(again).toEqual({ ...branded, version: '1.2.3' });
    expect(isHigherVersion(again.version, plain.version)).toBe(true);
  });

  it('keeps one stored icon and does not count the same image as a change', async () => {
    const upload = { enabled: 'true', appName: 'Contoso', accentColor: '#123ABC', iconSource: 'upload' };
    await save(admin, { ...upload, icon: file(await png(RING)) });
    const [first] = await liveIconFiles(tenant);

    const same = await save(admin, { ...upload, icon: file(await png(RING)) });
    expect(same.settings!.revision).toBe(1);
    expect(await liveIconFiles(tenant)).toEqual([first]);

    const other = await save(admin, { ...upload, icon: file(await png(TRIANGLE)) });
    expect(other.settings!.revision).toBe(2);
    const live = await liveIconFiles(tenant);
    expect(live).toHaveLength(1);
    expect(live[0].file_id).not.toBe(first.file_id);

    await save(admin, { enabled: 'true', appName: 'Contoso', accentColor: '#123ABC', iconSource: 'default' });
    expect(await liveIconFiles(tenant)).toEqual([]);
    // It is a file of its own, not a document somebody could find or delete.
    expect(await t(tenant, 'documents').whereIn('file_id', [first.file_id, live[0].file_id])).toEqual([]);
  });

  it('says when the small icon is the neutral one, before and after saving', async () => {
    const formData = new FormData();
    formData.set('icon', file(await png(BLOCK)));
    const preview = await as(admin, () => previewTeamsBrandingIconImpl(admin, { tenant }, formData));
    expect(preview).toMatchObject({ success: true, outlineFallback: true });
    expect(await liveIconFiles(tenant)).toEqual([]);

    const result = await save(admin, {
      enabled: 'true', appName: 'Contoso', accentColor: '#123ABC', iconSource: 'upload', icon: file(await png(BLOCK)),
    });
    expect(result.settings!.saved!.outlineFallback).toBe(true);
    expect((await download(admin)).outline.whiteOnTransparent).toBe(true);
  });

  it('packages a photo with an EXIF orientation exactly as the preview showed it', async () => {
    const photo = file(
      await sharp(drawing('<rect width="256" height="256" fill="#0000ff"/><rect width="128" height="256" fill="#ff0000"/>'))
        .withMetadata({ orientation: 6 })
        .jpeg()
        .toBuffer(),
      'photo.jpg',
      'image/jpeg'
    );
    const formData = new FormData();
    formData.set('icon', photo);
    const preview = await as(admin, () => previewTeamsBrandingIconImpl(admin, { tenant }, formData));
    await save(admin, { enabled: 'true', appName: 'Contoso', accentColor: '#123ABC', iconSource: 'upload', icon: photo });

    const { saved } = (await load(admin)).settings!;
    for (const dataUrl of [preview.iconPreview!, saved!.iconPreview!]) {
      const pixels = await sharp(Buffer.from(dataUrl.split(',')[1], 'base64')).removeAlpha().raw().toBuffer();
      const at = (x: number, y: number) => [...pixels.subarray((y * 192 + x) * 3, (y * 192 + x) * 3 + 3)];
      const [top, bottom] = [at(96, 20), at(96, 170)];
      expect(top[0] > 200 && top[2] < 50).toBe(true);
      expect(bottom[2] > 200 && bottom[0] < 50).toBe(true);
    }
  });

  it('refuses wrong input and stores nothing', async () => {
    const valid = { enabled: 'true', appName: 'Contoso', accentColor: '#123ABC', iconSource: 'default' };
    expect(await save(admin, { ...valid, appName: 'x'.repeat(31) })).toEqual({ success: false, fieldErrors: { appName: 'too_long' } });
    expect(await save(admin, { ...valid, appName: ' ' })).toEqual({ success: false, fieldErrors: { appName: 'required' } });
    expect(await save(admin, { ...valid, accentColor: 'red' })).toEqual({ success: false, fieldErrors: { accentColor: 'invalid_color' } });
    for (const icon of [
      file(Buffer.from('plain text')),
      file(drawing('<script>alert(1)</script>'), 'x.svg', 'image/svg+xml'),
      file(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3])),
    ]) {
      expect(await save(admin, { ...valid, iconSource: 'upload', icon })).toEqual({ success: false, fieldErrors: { icon: 'unsupported' } });
    }
    expect(await save(admin, { ...valid, iconSource: 'upload', icon: file(Buffer.alloc(5 * 1024 * 1024 + 1)) })).toEqual({
      success: false, fieldErrors: { icon: 'too_large' },
    });

    expect(await row(tenant)).toMatchObject({ branding_enabled: false, branding: null, branding_revision: 0 });
    expect(await liveIconFiles(tenant)).toEqual([]);
  });

  it('falls back to the AlgaPSA icon when the stored file is gone, and says so', async () => {
    const unbranded = await download(admin);
    await save(admin, { enabled: 'true', appName: 'Contoso', accentColor: '#123ABC', iconSource: 'tenant_logo' });
    const [{ file_id: fileId }] = await liveIconFiles(tenant);
    const { storage_path: storagePath } = await t(tenant, 'external_files').where({ file_id: fileId }).first('storage_path');
    await fs.rm(path.join(storageDir, storagePath));

    expect(await download(admin)).toMatchObject({ nameShort: 'Contoso', color: unbranded.color });
    expect((await load(admin)).settings).toMatchObject({ iconUnavailable: true, saved: { iconPreview: null } });

    // Choosing the same image again stores it again and asks for a new upload.
    const repaired = await save(admin, { enabled: 'true', appName: 'Contoso', accentColor: '#123ABC', iconSource: 'tenant_logo' });
    expect(repaired.settings).toMatchObject({ iconUnavailable: false, revision: 2 });
  });

  it('is closed to users without the permission and to client portal users', async () => {
    const technician = await seedUser(tenant);
    const contact = await seedUser(tenant, { client: true });
    const fields = { enabled: 'true', appName: 'Hijacked', accentColor: '#000000', iconSource: 'default' };

    for (const user of [technician, contact]) {
      const forbidden = { success: false, error: 'Forbidden' };
      expect(await load(user)).toEqual(forbidden);
      expect(await save(user, fields)).toEqual(forbidden);
      expect(await as(user, () => previewTeamsBrandingIconImpl(user, { tenant }, new FormData()))).toEqual(forbidden);
      expect((await as(user, () => downloadPackage())).status).toBe(403);
    }
    expect(await row(tenant)).toMatchObject({ branding_enabled: false, branding_revision: 0 });
  });

  it('keeps two tenants apart', async () => {
    const other = await seedTenant('Fabrikam');
    await save(admin, { enabled: 'true', appName: 'Contoso IT Desk', accentColor: '#123ABC', iconSource: 'tenant_logo' });

    expect((await load(other.admin)).settings).toMatchObject({
      enabled: false, revision: 0, saved: null, tenantBranding: { appName: 'Fabrikam', iconOrigin: 'default', iconPreview: null, outlinePreview: null },
    });
    expect(await download(other.admin)).toMatchObject({ id: other.clientId, nameShort: 'AlgaPSA', version: '1.2.0' });
    await expect(getTeamsBrandNameForTenant(other.tenant)).resolves.toBe('AlgaPSA');
  });

  it('needs a Teams setup first', async () => {
    await t(tenant, 'teams_integrations').del();
    expect((await load(admin)).settings).toMatchObject({ configured: false, enabled: false });
    expect(await save(admin, { enabled: 'true', appName: 'Contoso', accentColor: '#123ABC', iconSource: 'default' })).toEqual({
      success: false, error: 'Teams is not configured for this tenant',
    });
  });

  it('counts every one of several saves made at the same time', async () => {
    const results = await Promise.all(
      ['A', 'B', 'C'].map((appName) => save(admin, { enabled: 'true', appName, accentColor: '#123ABC', iconSource: 'default' }))
    );
    expect(results.every((result) => result.success)).toBe(true);
    expect((await row(tenant)).branding_revision).toBe(3);
  });
});
