/**
 * SCIM must never deactivate a tenant's last active MSP Admin. Real database, real entry points: the SCIM
 * HTTP handlers and the manual resolution server action. Every test builds its own committed tenant, so that
 * the concurrency cases run on separate connections. Stand-ins: rate limit, tier gate and the signed-in
 * administrator behind `withAuth`.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import type { Knex } from 'knex';

const state = vi.hoisted(() => ({ user: null as { user_id: string; tenant: string } | null }));

vi.mock('@alga-psa/db/admin', () => ({ getAdminConnection: async () => (await import('./helpers/spHarness')).harness().db }));
vi.mock('@alga-psa/core/rateLimit', () => ({
  TokenBucketRateLimiter: { getInstance: () => ({ tryConsumeAtomic: async () => ({ allowed: true, remaining: 10 }) }) },
}));
vi.mock('server/src/lib/tier-gating/assertTierAccess', () => ({
  assertTierAccess: async () => undefined,
  assertTenantTierAccess: async () => undefined,
  TierAccessError: class TierAccessError extends Error {},
}));
vi.mock('@alga-psa/auth', async (importOriginal) => ({
  ...((await importOriginal()) as Record<string, unknown>),
  hasPermission: async () => true,
  withAuth: (action: any) => async (...args: unknown[]) => {
    const { runWithTenant } = await import('@alga-psa/db');
    return runWithTenant(state.user!.tenant, () => action(state.user, { tenant: state.user!.tenant }, ...args));
  },
}));

import { tenantDb } from '@alga-psa/db';
import {
  LAST_MSP_ADMIN_MESSAGE,
  MSP_ADMIN_SYSTEM_ROLE_KEY,
  USER_ROLE_FLOOR_LOCK_NAMESPACE,
  lockUserRoleFloor,
} from '@alga-psa/db/userRoleFloor';

import { resolveScimIdentity } from '../../lib/scim/adminActions';
import { generateScimToken } from '../../lib/scim/credentials';
import { handleScimDelete, handleScimPatch, handleScimPost, handleScimPut } from '../../lib/scim/handler';
import { SCIM_PATCH_SCHEMA, SCIM_USER_SCHEMA } from '../../lib/scim/protocol';
import { useHarnessDatabase } from './helpers/mcpSubscriptions';
import { boot, harness, teardown } from './helpers/spHarness';

const DATABASE = 'scim_last_admin_test';

interface Person {
  userId: string;
  email: string;
  sessionId: string;
}

interface Linked extends Person {
  linkId: string;
  externalId: string;
}

interface Fixture {
  tenant: string;
  connectionId: string;
  token: string;
  adminRoleId: string;
}

const tenants: string[] = [];
const scoped = (tenant: string) => tenantDb(harness().db, tenant);

async function createTenant(): Promise<Fixture> {
  const tenant = randomUUID();
  const connectionId = randomUUID();
  const adminRoleId = randomUUID();
  const token = generateScimToken();
  tenants.push(tenant);
  await scoped(tenant).table('tenants').insert({
    tenant, client_name: 'SCIM last admin', email: `${tenant}@example.test`,
    plan: 'pro', product_code: 'psa', licensed_user_count: 20,
  });
  // The built-in admin role is recognised by its key; the name is free for case 10.
  await scoped(tenant).table('roles').insert({
    tenant, role_id: adminRoleId, role_name: 'Administrator', description: 'built-in',
    msp: true, client: false, system_role_key: MSP_ADMIN_SYSTEM_ROLE_KEY,
  });
  await scoped(tenant).table('scim_connections').insert({
    tenant, connection_id: connectionId, enabled: true, current_token_generation: 1, current_token_hash: token.hash,
  });
  state.user = { user_id: randomUUID(), tenant };
  return { tenant, connectionId, adminRoleId, token: token.plaintext };
}

async function createPerson(
  fixture: Fixture,
  options: { roleId?: string | null; inactive?: boolean } = {},
): Promise<Person> {
  const { tenant } = fixture;
  const userId = randomUUID();
  const sessionId = randomUUID();
  const email = `scim-floor-${userId}@example.test`;
  await scoped(tenant).table('users').insert({
    tenant, user_id: userId, username: email, email, hashed_password: 'x',
    user_type: 'internal', is_inactive: options.inactive ?? false,
  });
  const roleId = options.roleId === undefined ? fixture.adminRoleId : options.roleId;
  if (roleId) await scoped(tenant).table('user_roles').insert({ tenant, user_id: userId, role_id: roleId });
  await scoped(tenant).table('sessions').insert({
    tenant, session_id: sessionId, user_id: userId, token: '', expires_at: new Date(Date.now() + 3_600_000),
  });
  return { userId, email, sessionId };
}

const nonAdmin = (fixture: Fixture) => createPerson(fixture, { roleId: null });

async function link(fixture: Fixture, person: Person): Promise<Linked> {
  const linkId = randomUUID();
  const externalId = `entra-${randomUUID()}`;
  await scoped(fixture.tenant).table('scim_user_links').insert({
    tenant: fixture.tenant, link_id: linkId, connection_id: fixture.connectionId, user_id: person.userId,
    external_id: externalId, observed_user_name: person.email, observed_primary_email: person.email,
    upstream_active: true, link_state: 'active',
  });
  return { ...person, linkId, externalId };
}

async function unresolvedInactive(fixture: Fixture, person: Person): Promise<string> {
  const unresolvedId = randomUUID();
  await scoped(fixture.tenant).table('scim_unresolved_identities').insert({
    tenant: fixture.tenant, unresolved_id: unresolvedId, connection_id: fixture.connectionId,
    external_id: `entra-${randomUUID()}`, observed_user_name: person.email,
    observed_primary_email: person.email, observed_active: false, failure_reason: 'no_eligible_exact_match',
  });
  return unresolvedId;
}

function scimRequest(fixture: Fixture, method: string, path: string[], body?: unknown) {
  const request = new Request(`https://example.test/api/scim/v2/${fixture.connectionId}/${path.join('/')}`, {
    method,
    headers: { authorization: `Bearer ${fixture.token}`, 'content-type': 'application/scim+json' },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  return [request, { connectionId: fixture.connectionId, scimPath: path }] as const;
}

const userBody = (externalId: string, email: string, active: boolean) => ({
  schemas: [SCIM_USER_SCHEMA], externalId, userName: email, emails: [{ value: email, primary: true }], active,
});

const patch = (fixture: Fixture, target: Linked, path = 'active', value: unknown = false) =>
  handleScimPatch(...scimRequest(fixture, 'PATCH', ['Users', target.linkId], {
    schemas: [SCIM_PATCH_SCHEMA], Operations: [{ op: 'replace', path, value }],
  }));
const put = (fixture: Fixture, target: Linked) => handleScimPut(...scimRequest(
  fixture, 'PUT', ['Users', target.linkId], userBody(target.externalId, target.email, false),
));
const remove = (fixture: Fixture, target: Linked) =>
  handleScimDelete(...scimRequest(fixture, 'DELETE', ['Users', target.linkId]));
const post = (fixture: Fixture, externalId: string, email: string) =>
  handleScimPost(...scimRequest(fixture, 'POST', ['Users'], userBody(externalId, email, false)));

const userRow = (fixture: Fixture, person: Person) =>
  scoped(fixture.tenant).table('users').where({ user_id: person.userId }).first('is_inactive');
const sessionRow = (fixture: Fixture, person: Person) =>
  scoped(fixture.tenant).table('sessions').where({ session_id: person.sessionId }).first('revoked_at', 'revoked_reason');
const linkRows = (fixture: Fixture, person: Person) =>
  scoped(fixture.tenant).table('scim_user_links').where({ user_id: person.userId }).select('*');
const rejectedOperations = (fixture: Fixture) =>
  scoped(fixture.tenant).table('scim_operations').where({ outcome: 'rejected' })
    .select('operation', 'detail_code', 'link_id', 'external_id');

async function expectUntouched(fixture: Fixture, person: Person) {
  expect(await userRow(fixture, person)).toMatchObject({ is_inactive: false });
  expect(await sessionRow(fixture, person)).toMatchObject({ revoked_at: null });
}

async function expectDeactivated(fixture: Fixture, person: Person) {
  expect(await userRow(fixture, person)).toMatchObject({ is_inactive: true });
  expect(await sessionRow(fixture, person)).toMatchObject({ revoked_reason: 'scim' });
  expect(await rejectedOperations(fixture)).toEqual([]);
}

async function expectRefusal(response: Response) {
  expect(response.status).toBe(409);
  const body = await response.json();
  expect(body.detail).toBe(LAST_MSP_ADMIN_MESSAGE);
  expect(body).not.toHaveProperty('scimType');
}

/** A refused request on an existing link: nothing about user or link changes, and the refusal is recorded. */
async function expectRefused(
  fixture: Fixture,
  target: Linked,
  operation: string,
  send: () => Promise<Response>,
) {
  const before = await linkRows(fixture, target);
  await expectRefusal(await send());
  await expectUntouched(fixture, target);
  expect(await linkRows(fixture, target)).toEqual(before);
  expect(await rejectedOperations(fixture)).toEqual([
    { operation, detail_code: 'last_msp_admin', link_id: target.linkId, external_id: target.externalId },
  ]);
}

const DEACTIVATIONS = ['PATCH', 'PUT', 'DELETE', 'manual resolution'] as const;

/** Runs one deactivation path against `person`, asserting that it was accepted. */
async function deactivate(fixture: Fixture, person: Person, via: (typeof DEACTIVATIONS)[number]) {
  if (via === 'manual resolution') {
    await resolveScimIdentity(await unresolvedInactive(fixture, person), person.userId, true);
    return;
  }
  const target = await link(fixture, person);
  const send = { PATCH: patch, PUT: put, DELETE: remove }[via];
  expect((await send(fixture, target)).status).toBe(via === 'DELETE' ? 204 : 200);
}

/** How many backends are queued behind the tenant's role floor lock. */
async function floorWaiters(tenant: string): Promise<number> {
  const { rows } = await harness().db.raw(
    `SELECT count(*)::int AS waiting FROM pg_locks
      WHERE locktype = 'advisory' AND NOT granted
        AND classid = hashtext(?)::oid AND objid = hashtext(?)::oid`,
    [USER_ROLE_FLOOR_LOCK_NAMESPACE, tenant],
  );
  return rows[0].waiting;
}

/**
 * Holds the floor lock on a separate connection, starts `requests`, and releases once all of them are queued
 * behind it, so the overlap does not depend on timing. A request that never takes the lock simply finishes,
 * which ends the wait too.
 */
async function whileHoldingFloor<T>(
  tenant: string,
  requests: Array<() => Promise<T>>,
  beforeRelease?: (holder: Knex.Transaction) => Promise<void>,
): Promise<{ results: PromiseSettledResult<T>[]; queued: number }> {
  let pending: Promise<PromiseSettledResult<T>[]> | undefined;
  let queued = 0;
  await harness().db.transaction(async (holder) => {
    await lockUserRoleFloor(holder, tenant);
    let settled = false;
    pending = Promise.allSettled(requests.map((send) => send()));
    void pending.then(() => { settled = true; });
    const deadline = Date.now() + 15_000;
    while (!settled && queued < requests.length && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 25));
      queued = await floorWaiters(tenant);
    }
    await beforeRelease?.(holder);
  });
  return { results: await pending!, queued };
}

const activeAdminCount = async (fixture: Fixture, admins: Person[]) =>
  (await scoped(fixture.tenant).table('users')
    .whereIn('user_id', admins.map((admin) => admin.userId))
    .where({ is_inactive: false })
    .select('user_id')).length;

describe('SCIM last MSP Admin floor', () => {
  beforeAll(async () => {
    useHarnessDatabase(DATABASE);
    await boot(DATABASE);
  }, 600_000);

  afterAll(async () => {
    await teardown();
  });

  afterEach(async () => {
    for (const tenant of tenants.splice(0)) {
      for (const table of [
        'scim_operations', 'scim_unresolved_identities', 'scim_user_links', 'scim_connections',
        'audit_logs', 'sessions', 'user_roles', 'users', 'roles', 'tenants',
      ]) {
        await scoped(tenant).table(table).where({ tenant }).delete();
      }
    }
  });

  it.each([
    ['1. PATCH', 'patch', patch],
    ['2. PUT', 'replace', put],
    ['3. DELETE', 'delete', remove],
  ] as const)('%s refuses to deactivate the sole admin', async (_label, operation, send) => {
    const fixture = await createTenant();
    const admin = await link(fixture, await createPerson(fixture));
    await expectRefused(fixture, admin, operation, () => send(fixture, admin));
    expect(await linkRows(fixture, admin)).toMatchObject([{ link_state: 'active' }]);
  });

  it('4. POST refuses to deactivate a linked sole admin', async () => {
    const fixture = await createTenant();
    const admin = await link(fixture, await createPerson(fixture));
    await expectRefused(fixture, admin, 'provision', () => post(fixture, admin.externalId, admin.email));
  });

  it('5. POST refuses a new email match on the sole admin and leaves no link', async () => {
    const fixture = await createTenant();
    const admin = await createPerson(fixture);
    const externalId = `entra-${randomUUID()}`;
    await expectRefusal(await post(fixture, externalId, admin.email));
    await expectUntouched(fixture, admin);
    expect(await linkRows(fixture, admin)).toEqual([]);
    expect(await rejectedOperations(fixture)).toEqual([
      { operation: 'provision', detail_code: 'last_msp_admin', link_id: null, external_id: externalId },
    ]);
  });

  it('6. manual resolution refuses to deactivate the sole admin', async () => {
    const fixture = await createTenant();
    const admin = await createPerson(fixture);
    const unresolvedId = await unresolvedInactive(fixture, admin);
    await expect(resolveScimIdentity(unresolvedId, admin.userId, true))
      .rejects.toMatchObject({ name: 'ScimAdminError', message: LAST_MSP_ADMIN_MESSAGE });
    await expectUntouched(fixture, admin);
    expect(await linkRows(fixture, admin)).toEqual([]);
    expect(await scoped(fixture.tenant).table('scim_unresolved_identities')
      .where({ unresolved_id: unresolvedId }).first('resolution_state', 'resolved_user_id'))
      .toEqual({ resolution_state: 'open', resolved_user_id: null });
  });

  it.each(DEACTIVATIONS)('7. %s deactivates an admin when a second active admin exists', async (via) => {
    const fixture = await createTenant();
    const admin = await createPerson(fixture);
    const other = await createPerson(fixture);
    await deactivate(fixture, admin, via);
    await expectDeactivated(fixture, admin);
    await expectUntouched(fixture, other);
  });

  it.each(DEACTIVATIONS)('8. %s deactivates a non-admin user', async (via) => {
    const fixture = await createTenant();
    await createPerson(fixture);
    const person = await nonAdmin(fixture);
    await deactivate(fixture, person, via);
    await expectDeactivated(fixture, person);
  });

  it('9. an inactive second admin does not count', async () => {
    const fixture = await createTenant();
    const admin = await link(fixture, await createPerson(fixture));
    await createPerson(fixture, { inactive: true });
    await expectRefused(fixture, admin, 'patch', () => patch(fixture, admin));
  });

  it('10. a custom role named Admin does not count', async () => {
    const fixture = await createTenant();
    const admin = await link(fixture, await createPerson(fixture));
    const customRoleId = randomUUID();
    await scoped(fixture.tenant).table('roles').insert({
      tenant: fixture.tenant, role_id: customRoleId, role_name: 'Admin', description: 'custom', msp: true, client: false,
    });
    await createPerson(fixture, { roleId: customRoleId });
    await expectRefused(fixture, admin, 'patch', () => patch(fixture, admin));
  });

  it('11. another field of the sole admin can still be patched', async () => {
    const fixture = await createTenant();
    const admin = await link(fixture, await createPerson(fixture));
    expect((await patch(fixture, admin, 'displayName', 'Ada Lovelace')).status).toBe(200);
    await expectUntouched(fixture, admin);
  });

  it('12. an already inactive sole admin is accepted, and manual inactivity stays authoritative', async () => {
    const fixture = await createTenant();
    const admin = await link(fixture, await createPerson(fixture, { inactive: true }));
    expect((await patch(fixture, admin)).status).toBe(200);
    await expectDeactivated(fixture, admin);
    expect(await linkRows(fixture, admin)).toMatchObject([{ upstream_active: false, scim_inactive_at: null }]);
    expect(await scoped(fixture.tenant).table('scim_operations').where({ link_id: admin.linkId })
      .select('outcome', 'detail_code'))
      .toEqual([{ outcome: 'source_guarded', detail_code: 'manual_inactivity_preserved' }]);
  });

  it('13. of two concurrent PATCH deactivations of the only two admins, one is refused', async () => {
    const fixture = await createTenant();
    const admins = [
      await link(fixture, await createPerson(fixture)),
      await link(fixture, await createPerson(fixture)),
    ];
    const { results, queued } = await whileHoldingFloor(
      fixture.tenant,
      admins.map((admin) => () => patch(fixture, admin)),
    );
    expect(results.map((result) => (result as PromiseFulfilledResult<Response>).value.status).sort())
      .toEqual([200, 409]);
    expect(await activeAdminCount(fixture, admins)).toBe(1);
    expect(queued).toBe(2);
  });

  it('14. of a concurrent SCIM DELETE and manual resolution on the only two admins, one succeeds', async () => {
    const fixture = await createTenant();
    const deleted = await link(fixture, await createPerson(fixture));
    const resolved = await createPerson(fixture);
    const unresolvedId = await unresolvedInactive(fixture, resolved);
    const { results, queued } = await whileHoldingFloor<unknown>(fixture.tenant, [
      async () => {
        const response = await remove(fixture, deleted);
        if (response.status !== 204) throw new Error((await response.json()).detail);
      },
      () => resolveScimIdentity(unresolvedId, resolved.userId, true),
    ]);
    const failures = results.filter((result): result is PromiseRejectedResult => result.status === 'rejected');
    expect(failures.map((failure) => failure.reason.message)).toEqual([LAST_MSP_ADMIN_MESSAGE]);
    expect(await activeAdminCount(fixture, [deleted, resolved])).toBe(1);
    expect(queued).toBe(2);
  });

  it('15. SCIM waits for the floor before locking rows, so a user edit cannot deadlock with it', async () => {
    const fixture = await createTenant();
    const admin = await link(fixture, await createPerson(fixture));
    await createPerson(fixture);
    // The order UserService.update uses: floor lock, then the user row.
    const { results, queued } = await whileHoldingFloor(
      fixture.tenant,
      [() => patch(fixture, admin)],
      async (holder) => {
        await tenantDb(holder, fixture.tenant).table('users')
          .where({ user_id: admin.userId }).forUpdate().first('user_id');
      },
    );
    expect(queued).toBe(1);
    expect((results[0] as PromiseFulfilledResult<Response>).value.status).toBe(200);
    await expectDeactivated(fixture, admin);
  });

  it('16. a retry succeeds once a second admin exists', async () => {
    const fixture = await createTenant();
    const admin = await link(fixture, await createPerson(fixture));
    await expectRefusal(await patch(fixture, admin));
    const second = await nonAdmin(fixture);
    await scoped(fixture.tenant).table('user_roles')
      .insert({ tenant: fixture.tenant, user_id: second.userId, role_id: fixture.adminRoleId });
    expect((await patch(fixture, admin)).status).toBe(200);
    expect(await userRow(fixture, admin)).toMatchObject({ is_inactive: true });
    expect(await sessionRow(fixture, admin)).toMatchObject({ revoked_reason: 'scim' });
  });
});
