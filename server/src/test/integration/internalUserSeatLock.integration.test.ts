import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import knex, { type Knex } from 'knex';
import { randomUUID } from 'node:crypto';
import { createTestDbConnection } from '../../../test-utils/dbConfig';
import { getSecret } from '../../lib/utils/getSecret';

// Real-Postgres proof that internal-user seat consumption is serialized by the
// transaction-scoped advisory lock taken in checkInternalUserLicenseLimit.
// Run: see docs in the commit message / the Draft Implementation fact.

import { runAsSystem, createSystemContext, runWithTenant } from '@alga-psa/db';
import { UserService } from '../../../../packages/users/src/services/UserService';
import { changeCoManagedAllocation } from '../../../../packages/licensing/src/lib/co-managed-admission';
import {
  assertInternalUserSeatsWithinLimit,
  checkInternalUserLicenseLimit,
  lockInternalUserSeats,
  lockTenantSeatState,
} from '../../../../packages/users/src/lib/internalUserLicenseGuard';

let db: Knex;
// Stable scratch database: bootstrapping (migrations) takes minutes, so it is
// created once and reused (recreate:false). Drop it with SEAT_LOCK_TEST_DROP=1.
const databaseName = process.env.SEAT_LOCK_TEST_DATABASE || 'internal_user_seat_lock_test';

beforeAll(async () => {
  db = await createTestDbConnection({ databaseName, runSeeds: false, recreate: false });
  // UserService resolves its connection through the app's tenant pool, which
  // reads DB_* at call time: point it at the scratch database.
  process.env.DB_NAME_SERVER = databaseName;
}, 600_000);

afterAll(async () => {
  await db?.destroy();
  if (process.env.SEAT_LOCK_TEST_DROP !== '1' || !process.env.SEAT_LOCK_TEST_DATABASE) return;
  const admin = knex({ client: 'pg', connection: {
    host: process.env.DB_HOST || '127.0.0.1', port: Number(process.env.DB_PORT || 5432),
    user: process.env.DB_USER_ADMIN || 'postgres',
    password: await getSecret('postgres_password', 'DB_PASSWORD_ADMIN', 'postpass123'), database: 'postgres',
  }, pool: { min: 0, max: 1 } });
  try {
    await admin.raw('SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = ? AND pid <> pg_backend_pid()', [databaseName]);
    await admin.raw('DROP DATABASE IF EXISTS ??', [databaseName]);
  }
  finally { await admin.destroy(); }
});

/** The role every created user is given: a user is never created without one. */
const tenantRole = new Map<string, string>();

async function seedTenant(opts: { limit: number | null; plan?: string; product?: string }): Promise<string> {
  const tenant = randomUUID();
  await db('tenants').insert({
    tenant, client_name: 'Seats', email: `${tenant}@example.test`,
    product_code: opts.product ?? 'psa', licensed_user_count: opts.limit, plan: opts.plan ?? 'pro',
  });
  const roleId = randomUUID();
  await db('roles').insert({ tenant, role_id: roleId, role_name: 'Technician', msp: true, client: false });
  tenantRole.set(tenant, roleId);
  return tenant;
}
const seedUser = (tenant: string, email: string, inactive = false) => db('users').insert({
  tenant, user_id: randomUUID(), username: email, email, first_name: 'T', last_name: 'U',
  user_type: 'internal', hashed_password: 'unused', is_inactive: inactive,
});
const activeInternal = async (tenant: string) =>
  Number((await db('users').where({ tenant, user_type: 'internal', is_inactive: false }).count('* as c').first())!.c);

function createUser(tenant: string, email: string) {
  return runWithTenant(tenant, () => runAsSystem('seat-lock-test', async () =>
    new UserService().create(
      {
        username: email, email, password: 'Passw0rd!x', first_name: 'N', last_name: 'U',
        user_type: 'internal', role_ids: [tenantRole.get(tenant)!],
      },
      createSystemContext(tenant),
    )));
}

/** Backends currently blocked on a heavyweight lock (advisory or relation) in this test database. */
async function waitForBlockedBackends(count: number, timeoutMs = 20_000): Promise<number> {
  const start = Date.now();
  let seen = 0;
  while (Date.now() - start < timeoutMs) {
    const r = await db.raw(
      `SELECT count(*)::int AS n FROM pg_stat_activity
        WHERE datname = current_database() AND wait_event_type = 'Lock' AND pid <> pg_backend_pid()`);
    seen = r.rows[0].n;
    if (seen >= count) return seen;
    await new Promise((res) => setTimeout(res, 50));
  }
  throw new Error(`only ${seen}/${count} backends blocked before timeout`);
}

describe('internal user seat lock', () => {
  it('race: 8 concurrent UserService.create at limit=2/used=1 admit exactly one', async () => {
    const tenant = await seedTenant({ limit: 2 });
    await seedUser(tenant, 'existing@example.test');

    // Hold ACCESS EXCLUSIVE on users from a separate connection. Every create
    // blocks in its seat-count read (with the lock: 1 on the table, 7 on the
    // advisory lock; without it: all 8 on the table). Only when 8 backends are
    // provably blocked do we release, so the overlap is real, not incidental.
    const holder = await db.transaction();
    await holder.raw('LOCK TABLE users IN ACCESS EXCLUSIVE MODE');

    const emails = Array.from({ length: 8 }, (_, i) => `racer${i}@example.test`);
    const attempts = emails.map((e) => createUser(tenant, e));
    const settled = Promise.allSettled(attempts);

    const blocked = await waitForBlockedBackends(8);
    expect(blocked).toBeGreaterThanOrEqual(8);
    await holder.commit();

    const results = await settled;
    const ok = results.filter((r) => r.status === 'fulfilled');
    const rejected = results.filter((r): r is PromiseRejectedResult => r.status === 'rejected');
    console.log(`RACE RESULT: ${ok.length} succeeded, ${rejected.length} rejected (blocked=${blocked})`);

    expect(ok).toHaveLength(1);
    expect(rejected).toHaveLength(7);
    for (const r of rejected) expect(r.reason).toMatchObject({ code: 'LICENSE_LIMIT_REACHED' });
    // Assert on rows, not return values.
    expect(await activeInternal(tenant)).toBe(2);
    const racerRows = await db('users').where({ tenant }).whereIn('email', emails).count('* as c').first();
    expect(Number(racerRows!.c)).toBe(1);
  }, 60_000);

  it('race: concurrent UserService.update reactivations at limit=2/used=1 admit exactly one', async () => {
    const tenant = await seedTenant({ limit: 2 });
    await seedUser(tenant, 'existing@example.test');
    const ids: string[] = [];
    for (let i = 0; i < 4; i++) {
      const email = `dormant${i}-${tenant}@example.test`;
      await seedUser(tenant, email, true);
      ids.push((await db('users').where({ tenant, email }).first('user_id')).user_id);
    }
    const results = await Promise.allSettled(ids.map((id) => runWithTenant(tenant, () => runAsSystem('seat-lock-test', async () =>
      new UserService().update(id, { is_inactive: false } as any, createSystemContext(tenant))))));
    const rejected = results.filter((r): r is PromiseRejectedResult => r.status === 'rejected');
    console.log(`UPDATE RACE RESULT: ${results.length - rejected.length} succeeded, ${rejected.length} rejected`);
    expect(results.length - rejected.length).toBe(1);
    for (const r of rejected) expect(r.reason).toMatchObject({ code: 'LICENSE_LIMIT_REACHED' });
    expect(await activeInternal(tenant)).toBe(2);
  }, 60_000);

  it('serializes concurrent partial updates to an inactive client at the seat limit', async () => {
    const tenant = await seedTenant({ limit: 1 });
    await seedUser(tenant, 'owner@example.test');
    // Per tenant: an internal address may be active in one tenant only.
    const email = `inactive-client-${tenant}@example.test`;
    await db('users').insert({
      tenant, user_id: randomUUID(), username: email, email, first_name: 'T', last_name: 'U',
      user_type: 'client', hashed_password: 'unused', is_inactive: true,
    });
    const userId = (await db('users').where({ tenant, email }).first('user_id')).user_id;

    // Reproduce the vulnerable read/patch composition: both independent
    // transactions take their snapshots before either writes, then update
    // disjoint columns. Neither patch alone sees a seat transition. Reads
    // overlap deterministically; writes then proceed in a controlled order.
    const first = await db.transaction();
    const second = await db.transaction();
    try {
      const [firstSnapshot, secondSnapshot] = await Promise.all([
        first('users').where({ tenant, user_id: userId }).first('user_type', 'is_inactive'),
        second('users').where({ tenant, user_id: userId }).first('user_type', 'is_inactive'),
      ]);
      expect(firstSnapshot).toMatchObject({ user_type: 'client', is_inactive: true });
      expect(secondSnapshot).toMatchObject({ user_type: 'client', is_inactive: true });
      await first('users').where({ tenant, user_id: userId }).update({ user_type: 'internal' });
      await first.commit();
      await second('users').where({ tenant, user_id: userId }).update({ is_inactive: false });
      await second.commit();
    } catch (error) {
      if (!first.isCompleted()) await first.rollback();
      if (!second.isCompleted()) await second.rollback();
      throw error;
    }
    expect(await db('users').where({ tenant, user_id: userId }).first('user_type', 'is_inactive'))
      .toMatchObject({ user_type: 'internal', is_inactive: false });
    expect(await activeInternal(tenant)).toBe(2);

    // Restore the same fixture, then exercise the actual service with the same
    // disjoint partial patches. Its advisory-lock/user-row order must let at
    // most the non-seat patch succeed and reject the seat-consuming transition.
    await db('users').where({ tenant, user_id: userId }).update({ user_type: 'client', is_inactive: true });
    const holder = await db.transaction();
    await lockTenantSeatState(holder, tenant);
    const attempts = [
      runWithTenant(tenant, () => runAsSystem('seat-lock-test', async () =>
        new UserService().update(userId, { user_type: 'internal' } as any, createSystemContext(tenant)))),
      runWithTenant(tenant, () => runAsSystem('seat-lock-test', async () =>
        new UserService().update(userId, { is_inactive: false } as any, createSystemContext(tenant)))),
    ];
    const settled = Promise.allSettled(attempts);
    await waitForBlockedBackends(2);
    await holder.commit();
    const results = await settled;
    expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
    expect(results.filter((result) => result.status === 'rejected')).toHaveLength(1);
    expect(await activeInternal(tenant)).toBe(1);
    const finalUser = await db('users').where({ tenant, user_id: userId }).first('user_type', 'is_inactive');
    expect(finalUser.user_type === 'internal' && finalUser.is_inactive === false).toBe(false);
  }, 60_000);

  it.each([
    ['conversion before activation', ['type', 'active']],
    ['activation before conversion', ['active', 'type']],
  ] as const)('composes partial updates at capacity (%s)', async (_label, order) => {
    const tenant = await seedTenant({ limit: 1 });
    await seedUser(tenant, 'owner@example.test');
    // Per tenant: an internal address may be active in one tenant only.
    const email = `inactive-client-${tenant}@example.test`;
    await db('users').insert({
      tenant, user_id: randomUUID(), username: email, email, first_name: 'T', last_name: 'U',
      user_type: 'client', hashed_password: 'unused', is_inactive: true,
    });
    const userId = (await db('users').where({ tenant, email }).first('user_id')).user_id;
    const patches = {
      type: { user_type: 'internal' },
      active: { is_inactive: false },
    } as const;

    // Queue the service calls behind a known holder, and wait until each
    // backend is observably blocked before releasing it. The first queued
    // patch is therefore known for each ordering.
    const holder = await db.transaction();
    await lockTenantSeatState(holder, tenant);
    const invoke = (patch: typeof patches[keyof typeof patches]) =>
      runWithTenant(tenant, () => runAsSystem('seat-lock-test', async () =>
        new UserService().update(userId, patch as any, createSystemContext(tenant))));
    const first = invoke(patches[order[0]]);
    await waitForBlockedBackends(1);
    const second = invoke(patches[order[1]]);
    await waitForBlockedBackends(2);
    await holder.commit();

    const results = await Promise.allSettled([first, second]);
    expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
    expect(results.filter((result) => result.status === 'rejected')).toHaveLength(1);
    expect(await activeInternal(tenant)).toBe(1);
    const finalUser = await db('users').where({ tenant, user_id: userId }).first('user_type', 'is_inactive');
    expect(finalUser.user_type === 'internal' && finalUser.is_inactive === false).toBe(false);
  }, 60_000);

  it.each([
    ['conversion before activation', ['type', 'active']],
    ['activation before conversion', ['active', 'type']],
  ] as const)('allows both partial updates when one seat is available (%s)', async (_label, order) => {
    const tenant = await seedTenant({ limit: 2 });
    await seedUser(tenant, 'owner@example.test');
    // Per tenant: an internal address may be active in one tenant only.
    const email = `inactive-client-${tenant}@example.test`;
    await db('users').insert({
      tenant, user_id: randomUUID(), username: email, email, first_name: 'T', last_name: 'U',
      user_type: 'client', hashed_password: 'unused', is_inactive: true,
    });
    const userId = (await db('users').where({ tenant, email }).first('user_id')).user_id;
    const patches = {
      type: { user_type: 'internal' },
      active: { is_inactive: false },
    } as const;
    const holder = await db.transaction();
    await lockTenantSeatState(holder, tenant);
    const invoke = (patch: typeof patches[keyof typeof patches]) =>
      runWithTenant(tenant, () => runAsSystem('seat-lock-test', async () =>
        new UserService().update(userId, patch as any, createSystemContext(tenant))));
    const first = invoke(patches[order[0]]);
    await waitForBlockedBackends(1);
    const second = invoke(patches[order[1]]);
    await waitForBlockedBackends(2);
    await holder.commit();

    await expect(Promise.all([first, second])).resolves.toHaveLength(2);
    expect(await activeInternal(tenant)).toBe(2);
    expect(await db('users').where({ tenant, user_id: userId }).first('user_type', 'is_inactive'))
      .toMatchObject({ user_type: 'internal', is_inactive: false });
  }, 60_000);

  it.each(['historical first', 'repaired first'] as const)(
    'contends with the historical production lock operation in both orders (%s)', async (order) => {
      const tenant = await seedTenant({ limit: 1 });
      const historicalLock = (trx: Knex.Transaction) => trx.raw(
        'SELECT pg_advisory_xact_lock(hashtext(?), hashtext(?))', ['internal_user_seats', String(tenant)]
      );
      const holder = await db.transaction();
      const contender = await db.transaction();
      const hold = order === 'historical first'
        ? historicalLock(holder)
        : lockTenantSeatState(holder, tenant);
      await hold;
      await contender.raw("SET LOCAL lock_timeout = '750ms'");
      const waiting = order === 'historical first'
        ? lockTenantSeatState(contender, tenant)
        : historicalLock(contender);
      let wasBlockedByHolder = false;
      try {
        await waiting;
      } catch (error: any) {
        if (error.code !== '55P03') throw error;
        wasBlockedByHolder = true;
      } finally {
        if (!contender.isCompleted()) await contender.rollback();
        if (!holder.isCompleted()) await holder.rollback();
      }
      expect(wasBlockedByHolder).toBe(true);
    },
  );

  it('completes seat admission alongside co-managed allocation locking without deadlock', async () => {
    const sponsor = await seedTenant({ limit: null, product: 'psa' });
    const customer = await seedTenant({ limit: 2, product: 'co_managed' });
    const relationshipId = randomUUID();
    const operationId = randomUUID();
    const allocationId = randomUUID();
    const sponsorActor = randomUUID();
    await db('co_managed_entitlements').insert({ tenant: sponsor, source: 'admin_grant',
      source_reference: `seat-lock-${sponsor}`, capacity: 5, verified_at: db.fn.now(),
      valid_until: db.raw("now() + interval '1 year'") });
    await db('co_management_relationships').insert({ tenant: customer, relationship_id: relationshipId,
      sponsor_tenant: sponsor, sponsor_client_id: randomUUID(), state: 'active', accepted_by: randomUUID(),
      accepted_at: db.fn.now() });
    await db('co_managed_allocations').insert({ tenant: sponsor, allocation_id: allocationId, operation_id: operationId,
      request_fingerprint: 'a'.repeat(64), customer_tenant: customer, relationship_id: relationshipId,
      seats: 2, state: 'active' });
    await db('co_managed_provisioning_operations').insert({ tenant: sponsor, operation_id: operationId,
      allocation_id: allocationId, customer_tenant: customer, relationship_id: relationshipId, requested_by: sponsorActor,
      escalation_board_id: randomUUID(), customer_board_id: randomUUID(), customer_client_id: randomUUID(),
      administrator_invitation_id: randomUUID(), request_fingerprint: 'a'.repeat(64), request: {}, state: 'pending_acceptance' });

    await seedUser(customer, 'seat-admin@example.test');
    const clientEmail = 'seat-client@example.test';
    await db('users').insert({ tenant: customer, user_id: randomUUID(), username: clientEmail, email: clientEmail,
      first_name: 'T', last_name: 'U', user_type: 'client', is_inactive: true, hashed_password: 'unused' });
    const clientId = (await db('users').where({ tenant: customer, email: clientEmail }).first('user_id')).user_id;

    // Hold the first shared row lock briefly so both real paths overlap while
    // queued on the co-managed entitlement. After release, each must finish
    // using the common entitlement → sponsor → operation → relationship →
    // customer-tenant row order; UserService's seat lock is advisory and does
    // not add the customer tenant row ahead of that sequence.
    const blocker = await db.transaction();
    await blocker('co_managed_entitlements').where({ tenant: sponsor }).forUpdate().first();
    const admission = runWithTenant(customer, () => runAsSystem('seat-lock-test', async () =>
      new UserService().update(clientId, { user_type: 'internal', is_inactive: false } as any, createSystemContext(customer))));
    const allocation = changeCoManagedAllocation(db, sponsor, { customerTenant: customer,
      relationshipId, expectedSeats: 2, seats: 3 });
    const settled = Promise.all([admission, allocation]);
    try {
      await waitForBlockedBackends(2);
      await blocker.commit();
      await settled;
    } catch (error) {
      if (!blocker.isCompleted()) await blocker.rollback();
      throw error;
    }
    expect(await activeInternal(customer)).toBe(2);
    expect(await db('co_managed_allocations').where({ tenant: sponsor, allocation_id: allocationId }).first('seats'))
      .toMatchObject({ seats: 3 });
  }, 60_000);

  it('UserService.update refuses a client -> internal change at the limit; bulk activation is all-or-nothing', async () => {
    const tenant = await seedTenant({ limit: 1 });
    await seedUser(tenant, 'owner@example.test');
    const clientEmail = 'portal@example.test';
    await db('users').insert({
      tenant, user_id: randomUUID(), username: clientEmail, email: clientEmail, first_name: 'T', last_name: 'U',
      user_type: 'client', hashed_password: 'unused', is_inactive: false,
    });
    const clientId = (await db('users').where({ tenant, email: clientEmail }).first('user_id')).user_id;
    await expect(runWithTenant(tenant, () => runAsSystem('seat-lock-test', async () =>
      new UserService().update(clientId, { user_type: 'internal' } as any, createSystemContext(tenant)))))
      .rejects.toMatchObject({ code: 'LICENSE_LIMIT_REACHED' });
    expect(await activeInternal(tenant)).toBe(1);

    await seedUser(tenant, 'dormant@example.test', true);
    const dormantId = (await db('users').where({ tenant, email: 'dormant@example.test' }).first('user_id')).user_id;
    await expect(runWithTenant(tenant, () => runAsSystem('seat-lock-test', async () =>
      new UserService().bulkDeactivateUsers([dormantId], false, createSystemContext(tenant)))))
      .rejects.toMatchObject({ code: 'LICENSE_LIMIT_REACHED' });
    expect(await activeInternal(tenant)).toBe(1);
  }, 60_000);

  it('honours reservedSeats (pending invitations count against the limit)', async () => {
    const tenant = await seedTenant({ limit: 3 });
    await seedUser(tenant, 'a@example.test');
    const check = (reservedSeats: number) =>
      db.transaction((trx) => checkInternalUserLicenseLimit(trx, tenant, { reservedSeats }));
    expect(await check(1)).toEqual({ ok: true });
    expect(await check(2)).toMatchObject({ ok: false, code: 'LICENSE_LIMIT_REACHED' });
  });

  it('UserService.update persists an active member email change through the API service path', async () => {
    const tenant = await seedTenant({ limit: 3 });
    await seedUser(tenant, 'before@example.test');
    const userId = (await db('users').where({ tenant, email: 'before@example.test' }).first('user_id')).user_id;
    await runWithTenant(tenant, () => runAsSystem('seat-lock-test', async () =>
      new UserService().update(userId, { email: 'after@example.test' } as any, createSystemContext(tenant))));
    expect(await db('users').where({ tenant, user_id: userId }).first('email')).toEqual({ email: 'after@example.test' });
    expect(await activeInternal(tenant)).toBe(1);
  });

  it('solo plan: second user gets SOLO_PLAN_LIMIT', async () => {
    const tenant = await seedTenant({ limit: 5, plan: 'solo' });
    await createUser(tenant, 'first@example.test');
    await expect(createUser(tenant, 'second@example.test')).rejects.toMatchObject({ code: 'SOLO_PLAN_LIMIT' });
    expect(await activeInternal(tenant)).toBe(1);
  });

  it('deferCoManaged is unchanged: co-managed tenants defer, others do not', async () => {
    const co = await seedTenant({ limit: 1, product: 'co_managed' });
    await seedUser(co, 'x@example.test');
    expect(await db.transaction((trx) => checkInternalUserLicenseLimit(trx, co, { deferCoManaged: true })))
      .toEqual({ ok: true, coManaged: true });
    expect(await db.transaction((trx) => checkInternalUserLicenseLimit(trx, co)))
      .toMatchObject({ ok: false, code: 'LICENSE_LIMIT_REACHED' });
  });

  it('throws for a non-transaction caller', async () => {
    const tenant = await seedTenant({ limit: 5 });
    await expect(checkInternalUserLicenseLimit(db, tenant)).rejects.toThrow(/inside a transaction/);
    await expect(assertInternalUserSeatsWithinLimit(db, tenant)).rejects.toThrow(/inside a transaction/);
  });

  it('two tenants do not block each other', async () => {
    const a = await seedTenant({ limit: 5 });
    const b = await seedTenant({ limit: 5 });
    const holder = await db.transaction();
    try {
      await lockInternalUserSeats(holder, a);
      const bResult = await Promise.race([
        db.transaction((trx) => checkInternalUserLicenseLimit(trx, b)),
        new Promise((_, rej) => setTimeout(() => rej(new Error('tenant B blocked by tenant A lock')), 5_000)),
      ]);
      expect(bResult).toEqual({ ok: true });

      // Sanity: the same tenant IS blocked while the lock is held.
      const sameTenant = db.transaction((trx) => checkInternalUserLicenseLimit(trx, a));
      await waitForBlockedBackends(1);
      await holder.commit();
      expect(await sameTenant).toEqual({ ok: true });
    } finally {
      if (!holder.isCompleted()) await holder.rollback();
    }
  });

  it('tripwire fires and rolls back when the post-insert count is over the limit', async () => {
    const tenant = await seedTenant({ limit: 2 });
    await seedUser(tenant, 'a@example.test');
    await seedUser(tenant, 'b@example.test');
    await expect(db.transaction(async (trx) => {
      await trx('users').insert({
        tenant, user_id: randomUUID(), username: 'c@example.test', email: 'c@example.test',
        first_name: 'T', last_name: 'U', user_type: 'internal', hashed_password: 'unused', is_inactive: false,
      }); // simulates a writer that skipped the guard: 3 > 2
      await assertInternalUserSeatsWithinLimit(trx, tenant);
    })).rejects.toMatchObject({ name: 'InternalUserSeatOverflowError', code: 'LICENSE_LIMIT_REACHED' });
    expect(await activeInternal(tenant)).toBe(2);

    // Within the limit, the tripwire is silent.
    await db.transaction(async (trx) => {
      await trx('users').where({ tenant, email: 'b@example.test' }).update({ is_inactive: true });
      await trx('users').insert({
        tenant, user_id: randomUUID(), username: 'd@example.test', email: 'd@example.test',
        first_name: 'T', last_name: 'U', user_type: 'internal', hashed_password: 'unused', is_inactive: false,
      });
      await assertInternalUserSeatsWithinLimit(trx, tenant);
    });
  });
});
