/**
 * Fresh onboarding seeds and existing-tenant additive migration for PSA Dispatcher
 * `ticket_attachment:create` against a real PostgreSQL schema.
 *
 * Covers cases 17–24 of DESIGN.md:
 *  17: Fresh PSA tenant from onboarding seeds: Dispatcher has ticket_attachment:create.
 *  18: Existing PSA tenant without the permission row: row inserted, Admin and Dispatcher granted.
 *  19: Edited roles (unrelated default grants removed from Dispatcher and Technician, extra grant
 *      added): all edits survive while Dispatcher gains ticket_attachment:create.
 *  20: Permission row present with Dispatcher grant removed: remains removed after migration.
 *  21: Dispatcher without ticket:update, renamed, or duplicated: no Dispatcher grant.
 *  22: Custom role, AlgaDesk tenant, and co-managed tenant: unchanged.
 *  23: Second run writes nothing (idempotent).
 *  24: One failing tenant does not abort remaining tenants.
 */
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import path from 'node:path';
import type { Knex } from 'knex';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { tenantDb } from '@alga-psa/db';
import { createTestDbConnection } from '../../../test-utils/dbConfig';
import { describeWithDb } from '../../../test-utils/requireDb';
import { createTenant } from '../../../test-utils/testDataFactory';

const require = createRequire(import.meta.url);
const repoRoot = path.resolve(__dirname, '../../../..');
const permissionsDir = path.join(repoRoot, 'server/migrations/utils/permissions');
const { DEFAULT_ROLES } = require(path.join(permissionsDir, 'roleGrants.cjs'));
const { syncPermissionCatalog } = require(path.join(permissionsDir, 'syncPermissionCatalog.cjs'));
const onboardingPermissionsSeed = require(path.join(repoRoot, 'ee/server/seeds/onboarding/psa/02_permissions.cjs'));
const onboardingGrantsSeed = require(path.join(repoRoot, 'ee/server/seeds/onboarding/psa/03_role_permissions.cjs'));
const migration = require(path.join(
  repoRoot,
  'server/migrations/20270102011131_grant_psa_dispatcher_ticket_attachment_create.cjs',
));

const describeDb = await describeWithDb();
const HOOK_TIMEOUT = 600_000;

describeDb('PSA Dispatcher ticket_attachment:create onboarding and migration', () => {
  let db: Knex;
  const createdTenants: string[] = [];

  const t = (tenantId: string, tableName: string) => tenantDb(db, tenantId).table(tableName);

  async function seedDefaultRoles(tenantId: string, product: 'psa' | 'algadesk' | 'co_managed') {
    await t(tenantId, 'roles').insert(
      DEFAULT_ROLES[product]
        .filter((role: any) => !role.legacy)
        .map((role: any) => ({
          tenant: tenantId,
          role_name: role.roleName,
          description: `${role.roleName} (${role.msp ? 'msp' : 'client'})`,
          msp: role.msp,
          client: role.client,
        })),
    );
  }

  /**
   * Create a tenant synced to the catalog, then optionally strip `ticket_attachment:create`
   * to simulate an existing tenant that existed before this change shipped.
   */
  async function createLegacyTenant(
    label: string,
    product: 'psa' | 'algadesk' | 'co_managed',
    options: { stripTicketAttachmentCreate?: boolean } = {},
  ): Promise<string> {
    const tenantId = await createTenant(db, `${label} ${randomUUID().slice(0, 8)}`, { productCode: product });
    createdTenants.push(tenantId);
    await seedDefaultRoles(tenantId, product);
    await syncPermissionCatalog(db, tenantId, product, { onDrift: 'throw' });

    if (options.stripTicketAttachmentCreate) {
      const perm = await t(tenantId, 'permissions')
        .where({ resource: 'ticket_attachment', action: 'create', msp: true, client: false })
        .first('permission_id');
      if (perm) {
        await t(tenantId, 'role_permissions').where({ permission_id: perm.permission_id }).delete();
        await t(tenantId, 'permissions').where({ permission_id: perm.permission_id }).delete();
      }
    }
    return tenantId;
  }

  async function roleId(tenantId: string, roleName: string, msp = true): Promise<string> {
    const row = await t(tenantId, 'roles')
      .where({ role_name: roleName, msp, client: !msp })
      .whereNull('managed_by')
      .first('role_id');
    return row.role_id as string;
  }

  async function roleGrantKeys(tenantId: string, rId: string): Promise<string[]> {
    const q = t(tenantId, 'role_permissions as rp');
    tenantDb(db, tenantId).tenantJoin(q, 'permissions as p', 'p.permission_id', 'rp.permission_id');
    const rows = await q
      .where({ 'rp.role_id': rId })
      .select('p.resource', 'p.action', 'p.msp', 'p.client');
    return rows.map((r: any) => `${r.resource}:${r.action}:${r.msp ? 'msp' : '-'}:${r.client ? 'client' : '-'}`).sort();
  }

  async function hasTicketAttachmentCreate(tenantId: string, rId: string): Promise<boolean> {
    const keys = await roleGrantKeys(tenantId, rId);
    return keys.includes('ticket_attachment:create:msp:-');
  }

  beforeAll(async () => {
    db = await createTestDbConnection();
  }, HOOK_TIMEOUT);

  afterEach(() => {
    vi.restoreAllMocks();
  });

  afterAll(async () => {
    for (const tenantId of createdTenants) {
      await t(tenantId, 'role_permissions').delete().catch(() => undefined);
      await t(tenantId, 'permissions').delete().catch(() => undefined);
      await t(tenantId, 'roles').delete().catch(() => undefined);
      await tenantDb(db, tenantId).unscoped('tenants', 'cleanup migration test tenant').where({ tenant: tenantId }).delete().catch(() => undefined);
    }
    await db?.destroy().catch(() => undefined);
  });

  it('17: fresh PSA tenant from onboarding seeds gives Dispatcher ticket_attachment:create', async () => {
    const tenantId = await createTenant(db, `Fresh Onboarding ${randomUUID().slice(0, 8)}`, { productCode: 'psa' });
    createdTenants.push(tenantId);
    await seedDefaultRoles(tenantId, 'psa');

    await onboardingPermissionsSeed.seed(db, tenantId);
    await onboardingGrantsSeed.seed(db, tenantId);

    const admin = await roleId(tenantId, 'Admin');
    const dispatcher = await roleId(tenantId, 'Dispatcher');
    const technician = await roleId(tenantId, 'Technician');

    expect(await hasTicketAttachmentCreate(tenantId, admin)).toBe(true);
    expect(await hasTicketAttachmentCreate(tenantId, dispatcher)).toBe(true);
    expect(await hasTicketAttachmentCreate(tenantId, technician)).toBe(false);

    const dispatcherKeys = await roleGrantKeys(tenantId, dispatcher);
    expect(dispatcherKeys).not.toContain('document:create:msp:-');
    expect(dispatcherKeys).not.toContain('document:update:msp:-');
    expect(dispatcherKeys).not.toContain('document:delete:msp:-');
  });

  it('18: existing PSA tenant without the permission row gets the row inserted and Admin + Dispatcher granted', async () => {
    const tenantId = await createLegacyTenant('Existing PSA', 'psa', { stripTicketAttachmentCreate: true });
    expect(
      await t(tenantId, 'permissions')
        .where({ resource: 'ticket_attachment', action: 'create', msp: true, client: false })
        .first(),
    ).toBeUndefined();

    await migration.up(db);

    const perm = await t(tenantId, 'permissions')
      .where({ resource: 'ticket_attachment', action: 'create', msp: true, client: false })
      .first();
    expect(perm).toBeDefined();
    expect(perm.description).toBe('Upload ticket attachments');

    expect(await hasTicketAttachmentCreate(tenantId, await roleId(tenantId, 'Admin'))).toBe(true);
    expect(await hasTicketAttachmentCreate(tenantId, await roleId(tenantId, 'Dispatcher'))).toBe(true);
    expect(await hasTicketAttachmentCreate(tenantId, await roleId(tenantId, 'Technician'))).toBe(false);
    expect(await hasTicketAttachmentCreate(tenantId, await roleId(tenantId, 'Finance'))).toBe(false);
    expect(await hasTicketAttachmentCreate(tenantId, await roleId(tenantId, 'Project Manager'))).toBe(false);
  });

  it('19: edited roles preserve removed and added grants while Dispatcher gains ticket_attachment:create', async () => {
    const tenantId = await createLegacyTenant('Edited Roles PSA', 'psa', { stripTicketAttachmentCreate: true });
    const dispatcherId = await roleId(tenantId, 'Dispatcher');
    const techId = await roleId(tenantId, 'Technician');

    const reportsRead = await t(tenantId, 'permissions')
      .where({ resource: 'reports', action: 'read', msp: true, client: false })
      .first('permission_id');
    const assetCreate = await t(tenantId, 'permissions')
      .where({ resource: 'asset', action: 'create', msp: true, client: false })
      .first('permission_id');
    const billingRead = await t(tenantId, 'permissions')
      .where({ resource: 'billing', action: 'read', msp: true, client: false })
      .first('permission_id');

    // Remove one unrelated default grant from Dispatcher and one from Technician; add an extra grant to Dispatcher.
    await t(tenantId, 'role_permissions').where({ role_id: dispatcherId, permission_id: reportsRead.permission_id }).delete();
    await t(tenantId, 'role_permissions').where({ role_id: techId, permission_id: assetCreate.permission_id }).delete();
    await t(tenantId, 'role_permissions').insert({ tenant: tenantId, role_id: dispatcherId, permission_id: billingRead.permission_id });

    await migration.up(db);

    const dispatcherKeys = await roleGrantKeys(tenantId, dispatcherId);
    const techKeys = await roleGrantKeys(tenantId, techId);

    expect(dispatcherKeys).toContain('ticket_attachment:create:msp:-');
    expect(dispatcherKeys).not.toContain('reports:read:msp:-');
    expect(dispatcherKeys).toContain('billing:read:msp:-');
    expect(techKeys).not.toContain('asset:create:msp:-');
  });

  it('20: permission row present with Dispatcher grant removed stays removed after migration', async () => {
    const tenantId = await createLegacyTenant('Already Provisioned PSA', 'psa', { stripTicketAttachmentCreate: false });
    const dispatcherId = await roleId(tenantId, 'Dispatcher');
    const perm = await t(tenantId, 'permissions')
      .where({ resource: 'ticket_attachment', action: 'create', msp: true, client: false })
      .first('permission_id');
    await t(tenantId, 'role_permissions').where({ role_id: dispatcherId, permission_id: perm.permission_id }).delete();

    await migration.up(db);

    expect(await hasTicketAttachmentCreate(tenantId, dispatcherId)).toBe(false);
  });

  it('21: Dispatcher without ticket:update, renamed, or duplicated receives no Dispatcher grant', async () => {
    // Subcase A: Dispatcher without ticket:update
    const noTicketUpdateTenant = await createLegacyTenant('No Ticket Update', 'psa', { stripTicketAttachmentCreate: true });
    const noUpdateDispId = await roleId(noTicketUpdateTenant, 'Dispatcher');
    const ticketUpdatePerm = await t(noTicketUpdateTenant, 'permissions')
      .where({ resource: 'ticket', action: 'update', msp: true, client: false })
      .first('permission_id');
    await t(noTicketUpdateTenant, 'role_permissions')
      .where({ role_id: noUpdateDispId, permission_id: ticketUpdatePerm.permission_id })
      .delete();

    // Subcase B: Dispatcher renamed
    const renamedTenant = await createLegacyTenant('Renamed Dispatcher', 'psa', { stripTicketAttachmentCreate: true });
    const renamedDispId = await roleId(renamedTenant, 'Dispatcher');
    await t(renamedTenant, 'roles').where({ role_id: renamedDispId }).update({ role_name: 'Dispatch Lead' });

    // Subcase C: Duplicated Dispatcher
    const dupTenant = await createLegacyTenant('Duplicated Dispatcher', 'psa', { stripTicketAttachmentCreate: true });
    const origDispId = await roleId(dupTenant, 'Dispatcher');
    const secondDispId = randomUUID();
    await t(dupTenant, 'roles').insert({
      tenant: dupTenant,
      role_id: secondDispId,
      role_name: 'Dispatcher',
      description: 'Duplicate',
      msp: true,
      client: false,
    });

    await migration.up(db);

    expect(await hasTicketAttachmentCreate(noTicketUpdateTenant, noUpdateDispId)).toBe(false);
    expect(await hasTicketAttachmentCreate(noTicketUpdateTenant, await roleId(noTicketUpdateTenant, 'Admin'))).toBe(true);

    expect(await hasTicketAttachmentCreate(renamedTenant, renamedDispId)).toBe(false);
    expect(await hasTicketAttachmentCreate(renamedTenant, await roleId(renamedTenant, 'Admin'))).toBe(true);

    expect(await hasTicketAttachmentCreate(dupTenant, origDispId)).toBe(false);
    expect(await hasTicketAttachmentCreate(dupTenant, secondDispId)).toBe(false);
    expect(await hasTicketAttachmentCreate(dupTenant, await roleId(dupTenant, 'Admin'))).toBe(true);
  });

  it('22: custom role, AlgaDesk tenant, and co-managed tenant are unchanged', async () => {
    const psaTenant = await createLegacyTenant('Custom Role PSA', 'psa', { stripTicketAttachmentCreate: true });
    const customRoleId = randomUUID();
    await t(psaTenant, 'roles').insert({
      tenant: psaTenant,
      role_id: customRoleId,
      role_name: 'Dispatcher Copy',
      description: 'Custom copy of Dispatcher',
      msp: true,
      client: false,
    });
    const ticketUpdatePerm = await t(psaTenant, 'permissions')
      .where({ resource: 'ticket', action: 'update', msp: true, client: false })
      .first('permission_id');
    await t(psaTenant, 'role_permissions').insert({
      tenant: psaTenant,
      role_id: customRoleId,
      permission_id: ticketUpdatePerm.permission_id,
    });

    const algadeskTenant = await createLegacyTenant('AlgaDesk Unchanged', 'algadesk');
    const coManagedTenant = await createLegacyTenant('CoManaged Unchanged', 'co_managed');

    const algadeskPermsBefore = await t(algadeskTenant, 'permissions').select('permission_id', 'resource', 'action');
    const coManagedGrantsBefore = await t(coManagedTenant, 'role_permissions').select('role_id', 'permission_id');

    await migration.up(db);

    expect(await hasTicketAttachmentCreate(psaTenant, customRoleId)).toBe(false);

    const algadeskPermsAfter = await t(algadeskTenant, 'permissions').select('permission_id', 'resource', 'action');
    expect(algadeskPermsAfter).toEqual(algadeskPermsBefore);
    expect(algadeskPermsAfter.some((p: any) => p.resource === 'ticket_attachment')).toBe(false);

    const coManagedGrantsAfter = await t(coManagedTenant, 'role_permissions').select('role_id', 'permission_id');
    expect(coManagedGrantsAfter).toEqual(coManagedGrantsBefore);
  });

  it('23: second run writes nothing (idempotent)', async () => {
    const tenantId = await createLegacyTenant('Idempotent PSA', 'psa', { stripTicketAttachmentCreate: true });
    await migration.up(db);

    const permsBefore = await t(tenantId, 'permissions').orderBy('permission_id').select('*');
    const grantsBefore = await t(tenantId, 'role_permissions').orderBy(['role_id', 'permission_id']).select('*');

    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    await migration.up(db);

    const permsAfter = await t(tenantId, 'permissions').orderBy('permission_id').select('*');
    const grantsAfter = await t(tenantId, 'role_permissions').orderBy(['role_id', 'permission_id']).select('*');
    expect(permsAfter).toEqual(permsBefore);
    expect(grantsAfter).toEqual(grantsBefore);
    expect(logSpy.mock.calls.map((c) => String(c[0])).join('\n')).toMatch(/granted=0, alreadyProvisioned=[1-9]/);
  });

  it('24: one failing tenant does not abort remaining PSA tenants, and down() throws', async () => {
    const failingTenant = await createLegacyTenant('Failing PSA', 'psa', { stripTicketAttachmentCreate: true });
    const healthyTenant = await createLegacyTenant('Healthy After Failure PSA', 'psa', { stripTicketAttachmentCreate: true });

    // Wrap db.transaction so only the failing tenant's transaction throws, proving per-tenant isolation.
    const realTransaction = db.transaction.bind(db);
    let injected = false;
    const wrappedKnex = new Proxy(db, {
      get(target, prop, receiver) {
        if (prop === 'transaction') {
          return async (cb: (trx: Knex.Transaction) => Promise<unknown>) =>
            realTransaction(async (trx) =>
              cb(
                new Proxy(trx, {
                  apply(fnTarget, thisArg, args) {
                    const builder = Reflect.apply(fnTarget, thisArg, args);
                    if (args[0] === 'permissions' && !injected) {
                      const origWhere = builder.where.bind(builder);
                      builder.where = (...wArgs: any[]) => {
                        const matchesTenant =
                          (typeof wArgs[0] === 'string' && wArgs[0].endsWith('tenant') && wArgs[1] === failingTenant)
                          || (wArgs[0] && typeof wArgs[0] === 'object' && wArgs[0].tenant === failingTenant);
                        if (matchesTenant) {
                          injected = true;
                          throw new Error('simulated tenant failure');
                        }
                        return origWhere(...wArgs);
                      };
                    }
                    return builder;
                  },
                }) as unknown as Knex.Transaction,
              ),
            );
        }
        return Reflect.get(target, prop, receiver);
      },
    });

    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});

    await expect(migration.up(wrappedKnex)).resolves.toBeUndefined();

    expect(injected).toBe(true);
    expect(errSpy.mock.calls.map((c) => String(c[0])).join('\n')).toContain(failingTenant);
    expect(logSpy.mock.calls.map((c) => String(c[0])).join('\n')).toMatch(/failed=1/);

    // Failing tenant was rolled back / untouched; healthy tenant succeeded.
    expect(
      await t(failingTenant, 'permissions')
        .where({ resource: 'ticket_attachment', action: 'create', msp: true, client: false })
        .first(),
    ).toBeUndefined();
    expect(await hasTicketAttachmentCreate(healthyTenant, await roleId(healthyTenant, 'Dispatcher'))).toBe(true);
    expect(await hasTicketAttachmentCreate(healthyTenant, await roleId(healthyTenant, 'Admin'))).toBe(true);

    await expect(migration.down(db)).rejects.toThrow(/irreversible/i);
  });
});
