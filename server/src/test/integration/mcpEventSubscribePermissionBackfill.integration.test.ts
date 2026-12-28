/**
 * 20261228120000_backfill_mcp_event_subscribe_permission against a real PostgreSQL schema.
 *
 * Tenants created before mcp_event:subscribe existed never received it: the
 * migration that should have added it ran without the Enterprise catalog. The
 * backfill must give every product's MSP Admin (and only that role) the
 * permission, and must not duplicate or replace one that is already there.
 */
import { createRequire } from 'node:module';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { tenantDb } from '@alga-psa/db';
import { TestContext } from '../../../test-utils/testContext';
import { createTenant } from '../../../test-utils/testDataFactory';

const require = createRequire(import.meta.url);
const repoRoot = path.resolve(__dirname, '../../../..');
const permissionsDir = path.join(repoRoot, 'server/migrations/utils/permissions');
const { DEFAULT_ROLES } = require(path.join(permissionsDir, 'roleGrants.cjs'));
const { syncPermissionCatalog } = require(path.join(permissionsDir, 'syncPermissionCatalog.cjs'));
const migration = require(path.join(
  repoRoot,
  'ee/server/migrations/20261228120000_backfill_mcp_event_subscribe_permission.cjs',
));

const PERMISSION = {
  resource: 'mcp_event',
  action: 'subscribe',
  msp: true,
  client: false,
  description: 'Subscribe MCP clients to ticket events',
};
const helpers = TestContext.createHelpers();
const HOOK_TIMEOUT = 900_000;

describe('backfill_mcp_event_subscribe_permission migration integration', () => {
  let ctx: TestContext;

  beforeAll(async () => { ctx = await helpers.beforeAll({ cleanupTables: [] }); }, HOOK_TIMEOUT);
  afterAll(async () => { await helpers.afterAll(); }, HOOK_TIMEOUT);
  beforeEach(async () => { ctx = await helpers.beforeEach(); }, HOOK_TIMEOUT);
  afterEach(async () => { await helpers.afterEach(); }, HOOK_TIMEOUT);

  const table = (tenantId: string, name: string) => tenantDb(ctx.db, tenantId).table(name);

  /** A tenant provisioned from the catalog, rewound to before mcp_event existed. */
  async function tenantWithoutPermission(product: 'psa' | 'algadesk' | 'co_managed'): Promise<string> {
    const tenantId = await createTenant(ctx.db, `mcp_event ${product} tenant`, { productCode: product });
    await table(tenantId, 'roles').insert(DEFAULT_ROLES[product]
      .filter((role: any) => !role.legacy)
      .map((role: any) => ({
        tenant: tenantId, role_name: role.roleName, description: role.roleName, msp: role.msp, client: role.client,
      })));
    await syncPermissionCatalog(ctx.db, tenantId, product);
    const ids = (await permissionRows(tenantId)).map((row) => row.permission_id);
    await table(tenantId, 'role_permissions').whereIn('permission_id', ids).delete();
    await table(tenantId, 'permissions').whereIn('permission_id', ids).delete();
    expect(await permissionRows(tenantId)).toEqual([]);
    return tenantId;
  }

  async function permissionRows(tenantId: string): Promise<any[]> {
    return table(tenantId, 'permissions')
      .where('resource', 'mcp_event')
      .select('permission_id', 'resource', 'action', 'msp', 'client', 'description');
  }

  /** One entry per grant row, so a duplicate grant shows up twice. */
  async function holders(tenantId: string): Promise<string[]> {
    const rows = await table(tenantId, 'role_permissions as rp')
      .join('roles as r', function join() { this.on('r.role_id', 'rp.role_id').andOn('r.tenant', 'rp.tenant'); })
      .join('permissions as p', function join() { this.on('p.permission_id', 'rp.permission_id').andOn('p.tenant', 'rp.tenant'); })
      .where('p.resource', 'mcp_event')
      .select('r.role_name', 'r.msp');
    return (rows as any[]).map((row) => `${row.msp ? 'msp' : 'client'}:${row.role_name}`).sort();
  }

  async function roleId(tenantId: string, roleName: string): Promise<string> {
    return (await table(tenantId, 'roles').where({ role_name: roleName, msp: true }).first('role_id')).role_id;
  }

  async function snapshot(tenantId: string) {
    const permissions = await table(tenantId, 'permissions').orderBy('permission_id').select('*');
    const grants = await table(tenantId, 'role_permissions').orderBy(['role_id', 'permission_id']).select('*');
    return { permissions, grants };
  }

  it.each(['psa', 'algadesk', 'co_managed'] as const)(
    'gives an existing %s tenant the permission on MSP Admin alone, and a rerun writes nothing',
    async (product) => {
      const tenantId = await tenantWithoutPermission(product);

      await migration.up(ctx.db);

      expect(await permissionRows(tenantId)).toEqual([expect.objectContaining(PERMISSION)]);
      expect(await holders(tenantId)).toEqual(['msp:Admin']);

      const before = await snapshot(tenantId);
      await migration.up(ctx.db);
      expect(await snapshot(tenantId)).toEqual(before);
    },
    HOOK_TIMEOUT,
  );

  it('leaves a tenant that was granted the permission by hand unchanged', async () => {
    const tenantId = await tenantWithoutPermission('psa');
    const [{ permission_id: permissionId }] = await table(tenantId, 'permissions')
      .insert({ tenant: tenantId, ...PERMISSION })
      .returning('permission_id');
    await table(tenantId, 'role_permissions')
      .insert({ tenant: tenantId, role_id: await roleId(tenantId, 'Admin'), permission_id: permissionId });
    const before = await snapshot(tenantId);

    await migration.up(ctx.db);

    expect(await snapshot(tenantId)).toEqual(before);
    expect(await permissionRows(tenantId)).toEqual([{ permission_id: permissionId, ...PERMISSION }]);
    expect(await holders(tenantId)).toEqual(['msp:Admin']);
  }, HOOK_TIMEOUT);

  it('keeps grants an administrator gave to a custom role and to another default role', async () => {
    const tenantId = await tenantWithoutPermission('psa');
    const [{ permission_id: permissionId }] = await table(tenantId, 'permissions')
      .insert({ tenant: tenantId, ...PERMISSION })
      .returning('permission_id');
    const [{ role_id: customRoleId }] = await table(tenantId, 'roles')
      .insert({ tenant: tenantId, role_name: 'Integrations', description: 'Custom role', msp: true, client: false })
      .returning('role_id');
    await table(tenantId, 'role_permissions').insert(
      [customRoleId, await roleId(tenantId, 'Technician')]
        .map((id) => ({ tenant: tenantId, role_id: id, permission_id: permissionId })),
    );

    await migration.up(ctx.db);

    expect(await holders(tenantId)).toEqual(['msp:Admin', 'msp:Integrations', 'msp:Technician']);
    // Only the Admin grant is new: the custom role gained nothing else.
    expect(await table(tenantId, 'role_permissions').where('role_id', customRoleId).select('permission_id'))
      .toEqual([{ permission_id: permissionId }]);
  }, HOOK_TIMEOUT);

  it('is irreversible and non-transactional like its sibling migrations', async () => {
    await expect(migration.down()).rejects.toThrow(/irreversible/);
    expect(migration.config).toEqual({ transaction: false });
  });
});
