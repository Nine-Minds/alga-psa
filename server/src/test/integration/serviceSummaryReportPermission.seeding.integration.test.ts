/**
 * 20261217130000_add_service_summary_report_permission against a real schema.
 *
 * The whole point of `service_summary_report:read` is that it arrives held by nobody:
 * the portal Reports section must stay invisible until an MSP admin grants it
 * to a portal role AND switches a report on. So this suite proves, for a tenant
 * provisioned before the permission existed and for a freshly seeded one:
 *   - the row exists with msp = false and client = true,
 *   - no client-portal role holds it — client:Admin included,
 *   - MSP Admin did not pick it up through the allMsp wildcard (which only
 *     covers `msp: true` catalog entries),
 *   - running the migration twice writes nothing the second time.
 */
import { createRequire } from 'node:module';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { tenantDb } from '@alga-psa/db';
import { TestContext } from '../../../test-utils/testContext';
import { createTenant } from '../../../test-utils/testDataFactory';

const require = createRequire(import.meta.url);
const migrationsDir = path.resolve(__dirname, '../../../migrations');
const permissionsDir = path.join(migrationsDir, 'utils/permissions');
const { DEFAULT_ROLES } = require(path.join(permissionsDir, 'roleGrants.cjs'));
const { syncPermissionCatalog } = require(path.join(permissionsDir, 'syncPermissionCatalog.cjs'));
const { ACTIVE_PERMISSIONS } = require(path.join(permissionsDir, 'catalog.cjs'));
const migration = require(path.join(migrationsDir, '20261217130000_add_service_summary_report_permission.cjs'));

const helpers = TestContext.createHelpers();
const HOOK_TIMEOUT = 900_000;

describe('add_service_summary_report_permission migration integration', () => {
  let ctx: TestContext;

  beforeAll(async () => { ctx = await helpers.beforeAll({ cleanupTables: [] }); }, HOOK_TIMEOUT);
  afterAll(async () => { await helpers.afterAll(); }, HOOK_TIMEOUT);
  beforeEach(async () => { ctx = await helpers.beforeEach(); }, HOOK_TIMEOUT);
  afterEach(async () => { await helpers.afterEach(); }, HOOK_TIMEOUT);

  const table = (tenantId: string, name: string) => tenantDb(ctx.db, tenantId).table(name);

  async function seededTenant(name: string): Promise<string> {
    const tenantId = await createTenant(ctx.db, name, { productCode: 'psa' });
    await table(tenantId, 'roles').insert(DEFAULT_ROLES.psa
      .filter((role: any) => !role.legacy)
      .map((role: any) => ({
        tenant: tenantId, role_name: role.roleName, description: role.roleName, msp: role.msp, client: role.client,
      })));
    await syncPermissionCatalog(ctx.db, tenantId, 'psa');
    return tenantId;
  }

  /** Rewind a tenant to the state before the permission was declared. */
  async function withoutClientReport(tenantId: string): Promise<void> {
    const ids = (await table(tenantId, 'permissions').where('resource', 'service_summary_report').select('permission_id'))
      .map((row: any) => row.permission_id);
    if (ids.length === 0) return;
    await table(tenantId, 'role_permissions').whereIn('permission_id', ids).delete();
    await table(tenantId, 'permissions').whereIn('permission_id', ids).delete();
  }

  async function clientReportRows(tenantId: string): Promise<any[]> {
    return table(tenantId, 'permissions')
      .where('resource', 'service_summary_report')
      .select('permission_id', 'resource', 'action', 'msp', 'client');
  }

  async function holders(tenantId: string): Promise<string[]> {
    const rows = (await table(tenantId, 'role_permissions as rp')
      .join('roles as r', function join() { this.on('r.role_id', 'rp.role_id').andOn('r.tenant', 'rp.tenant'); })
      .join('permissions as p', function join() { this.on('p.permission_id', 'rp.permission_id').andOn('p.tenant', 'rp.tenant'); })
      .where('p.resource', 'service_summary_report')
      .select('r.role_name', 'r.msp', 'r.client')) as any[];
    return rows.map((row) => `${row.msp ? 'msp' : 'client'}:${row.role_name}`).sort();
  }

  async function total(tenantId: string, name: string): Promise<number> {
    return Number(((await table(tenantId, name).count({ total: '*' }).first()) as any).total);
  }

  it('declares the permission as client-only, with no default grants', () => {
    const entries = ACTIVE_PERMISSIONS.filter((entry: any) => entry.resource === 'service_summary_report');
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      resource: 'service_summary_report',
      action: 'read',
      msp: false,
      client: true,
      products: ['psa'],
    });
    // Empty default grants are the mechanism: the grant compiler only wildcards
    // allMsp roles over msp:true entries, so nothing acquires this one.
    expect(entries[0].defaultGrants).toEqual({});
  });

  it('adds the row to an existing tenant and grants it to nobody', async () => {
    const tenantId = await seededTenant('client report legacy tenant');
    await withoutClientReport(tenantId);
    expect(await clientReportRows(tenantId)).toEqual([]);

    await migration.up(ctx.db);

    const rows = await clientReportRows(tenantId);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ resource: 'service_summary_report', action: 'read', msp: false, client: true });
    expect(await holders(tenantId)).toEqual([]);
  }, HOOK_TIMEOUT);

  it('preserves revoked default grants and tenant descriptions', async () => {
    const tenantId = await seededTenant('client report customized tenant');
    await withoutClientReport(tenantId);
    const finance = await table(tenantId, 'roles').where({ role_name: 'Finance', client: true }).first();
    const billing = await table(tenantId, 'permissions').where({ resource: 'billing', action: 'read', client: true }).first();
    const grant = { role_id: finance.role_id, permission_id: billing.permission_id };
    expect(await table(tenantId, 'role_permissions').where(grant).delete()).toBe(1);
    const permission = { permission_id: billing.permission_id };
    await table(tenantId, 'permissions').where(permission).update({ description: 'Tenant billing policy' });
    const grants = await total(tenantId, 'role_permissions');

    await migration.up(ctx.db);

    expect(await clientReportRows(tenantId)).toHaveLength(1);
    expect(await total(tenantId, 'role_permissions')).toBe(grants);
    expect(await table(tenantId, 'role_permissions').where(grant)).toEqual([]);
    expect(await table(tenantId, 'permissions').where(permission).first()).toMatchObject({ description: 'Tenant billing policy' });
  }, HOOK_TIMEOUT);

  it('leaves a freshly seeded tenant with the row and no holders either', async () => {
    // Onboarding seeds run against the current catalog, so the row is already
    // there; what matters is that client:Admin still does not hold it.
    const tenantId = await createTenant(ctx.db, 'client report fresh tenant', { productCode: 'psa' });
    const onboardingDir = path.resolve(__dirname, '../../../../ee/server/seeds/onboarding/psa');
    for (const seed of ['01_roles.cjs', '02_permissions.cjs', '03_role_permissions.cjs']) {
      await require(path.join(onboardingDir, seed)).seed(ctx.db, tenantId);
    }

    const rows = await clientReportRows(tenantId);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ msp: false, client: true });
    expect(await holders(tenantId)).toEqual([]);

    const portalRoles = (await table(tenantId, 'roles').where('client', true).select('role_name')) as any[];
    expect(portalRoles.map((row) => row.role_name)).toContain('Admin');
  }, HOOK_TIMEOUT);

  it('writes nothing on a second run', async () => {
    const tenantId = await seededTenant('client report rerun tenant');
    await migration.up(ctx.db);

    const before = {
      permissions: await total(tenantId, 'permissions'),
      grants: await total(tenantId, 'role_permissions'),
    };
    await migration.up(ctx.db);

    expect({
      permissions: await total(tenantId, 'permissions'),
      grants: await total(tenantId, 'role_permissions'),
    }).toEqual(before);
  }, HOOK_TIMEOUT);

  it('is irreversible and non-transactional like its sibling migrations', async () => {
    await expect(migration.down()).rejects.toThrow(/irreversible/);
    expect(migration.config).toEqual({ transaction: false });
  });
});
