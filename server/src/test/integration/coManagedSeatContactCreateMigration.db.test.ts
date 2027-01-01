/**
 * T008 (S7, F011): the `grant_seat_technician_contact_create` migration on real Postgres.
 *
 * A tenant whose Seat Technician role exists without `contact:create` holds it after `up`; a tenant with no such
 * role gets no new role and no new grant rows; a second `up` changes no rows.
 */
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { Knex } from 'knex';
import { createTestDbConnection } from '../../../test-utils/dbConfig';

const require = createRequire(import.meta.url);
const migration = require(path.resolve(__dirname, '../../../migrations/20261231120000_grant_seat_technician_contact_create.cjs'));

const HOOK_TIMEOUT = 240_000;
let db: Knex;
let tenant: string;

const seatRoles = () => db('roles').where({ tenant, role_name: 'Seat Technician', msp: true, client: false });
const grantRows = async () => (await db('role_permissions').orderBy(['tenant', 'role_id', 'permission_id']).select('tenant', 'role_id', 'permission_id'))
  .map((row: any) => `${row.tenant}|${row.role_id}|${row.permission_id}`);
const otherRoleGrantRows = async () => (await db('role_permissions as rp')
  .join('roles as r', function () { this.on('r.tenant', 'rp.tenant').andOn('r.role_id', 'rp.role_id'); })
  .whereNot('r.role_name', 'Seat Technician')
  .orderBy(['rp.tenant', 'rp.role_id', 'rp.permission_id'])
  .select('rp.tenant', 'rp.role_id', 'rp.permission_id'))
  .map((row: any) => `${row.tenant}|${row.role_id}|${row.permission_id}`);
const rolesCount = async () => Number((await db('roles').count('* as n').first())!.n);
const holdsContactCreate = async (roleId: string) => Boolean(await db('role_permissions as rp')
  .join('permissions as p', function () { this.on('p.tenant', 'rp.tenant').andOn('p.permission_id', 'rp.permission_id'); })
  .where({ 'rp.tenant': tenant, 'rp.role_id': roleId, 'p.resource': 'contact', 'p.action': 'create', 'p.msp': true }).first());

beforeAll(async () => {
  vi.spyOn(console, 'log').mockImplementation(() => undefined);
  db = await createTestDbConnection({ databaseName: 's7_seat_contact_create_migration_test' });
  const admin = await db('roles').where({ role_name: 'Admin', msp: true }).first('tenant');
  expect(admin).toBeTruthy();
  tenant = admin.tenant;
}, HOOK_TIMEOUT);

afterAll(async () => {
  vi.restoreAllMocks();
  await db?.destroy().catch(() => undefined);
});

describe('grant_seat_technician_contact_create', () => {
  it('creates no role and no grant in a tenant that has no Seat Technician role', async () => {
    // Vitest shuffles test order: the other case may already have given the role grants, so clear them first.
    const roleIds = (await seatRoles().select('role_id')).map((row: { role_id: string }) => row.role_id);
    await db('role_permissions').where({ tenant }).whereIn('role_id', roleIds).delete();
    await seatRoles().delete();
    const [rolesBefore, grantsBefore] = [await rolesCount(), await grantRows()];
    await migration.up(db);
    expect(await seatRoles().first()).toBeUndefined();
    expect(await rolesCount()).toBe(rolesBefore);
    expect(await grantRows()).toEqual(grantsBefore);
  }, HOOK_TIMEOUT);

  it('grants contact:create to an existing Seat Technician role that lacks it, and a second up changes nothing', async () => {
    const roleId = randomUUID();
    await db('roles').insert({ tenant, role_id: roleId, role_name: 'Seat Technician', msp: true, client: false, managed_by: 'co-managed-seat',
      description: 'Client technician working this workspace on a co-managed seat' });
    expect(await holdsContactCreate(roleId)).toBe(false);
    const othersBefore = await otherRoleGrantRows();
    expect(othersBefore.length).toBeGreaterThan(0);

    await migration.up(db);
    expect(await otherRoleGrantRows()).toEqual(othersBefore);
    expect(await holdsContactCreate(roleId)).toBe(true);
    // Additive: the role's other seat grants arrive too; every non-Seat-Technician role_permissions row is unchanged (asserted above and after the second up).
    expect((await seatRoles()).length).toBe(1);

    const [rolesAfter, grantsAfter] = [await rolesCount(), await grantRows()];
    await migration.up(db);
    expect(await otherRoleGrantRows()).toEqual(othersBefore);
    expect(await rolesCount()).toBe(rolesAfter);
    expect(await grantRows()).toEqual(grantsAfter);
  }, HOOK_TIMEOUT);

  it('is irreversible', async () => {
    await expect(migration.down()).rejects.toThrow(/irreversible/);
    expect(migration.config).toEqual({ transaction: false });
  });
});
