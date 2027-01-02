import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Knex } from 'knex';
import { randomUUID } from 'node:crypto';
import { createTestDbConnection } from '../../../test-utils/dbConfig';

// Real-Postgres proof that accepting a team invitation creates the account from
// the invitation row as it stands under lock, not from the copy verifyToken read
// earlier. Each race holds a lock on a separate connection, waits until
// pg_stat_activity shows the action blocked (so its first read has finished),
// makes the change, then commits. No test hooks in product code.

const actor = vi.hoisted(() => ({ user: null as any }));
const mail = vi.hoisted(() => ({ send: vi.fn() }));

vi.mock('@alga-psa/auth', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  withAuth: (fn: any) => (...args: any[]) => fn(actor.user, { tenant: actor.user.tenant }, ...args),
  checkPortalInvitationLimit: async () => ({ success: true }),
  formatRateLimitError: async () => 'rate limited',
}));
vi.mock('@alga-psa/user-composition/actions', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  getCurrentUser: async () => actor.user,
}));
vi.mock('@alga-psa/user-composition/lib/permissions', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  hasPermission: async () => true,
}));
vi.mock('@alga-psa/email', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  sendTeamInvitationEmail: mail.send,
  TenantEmailService: { getInstance: () => ({ isConfigured: async () => true }) },
}));
vi.mock('../../../../packages/users/src/lib/coManagedInvitationCapability', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  isCoManagedInvitationServed: async () => true,
}));

import { runAsSystem, createSystemContext, runWithTenant } from '@alga-psa/db';
import {
  completeUserInvitationSetup,
  sendUserInvitation,
} from '../../../../packages/users/src/actions/user-actions/userInvitationActions';
import { UserInvitationService } from '../../../../packages/users/src/services/UserInvitationService';
import { UserService } from '../../../../packages/users/src/services/UserService';
import { lockTenantSeatState } from '../../../../packages/users/src/lib/internalUserLicenseGuard';

const PASSWORD = 'Correct-horse-9-battery';
const databaseName = 'user_invitation_acceptance_race_test';
let db: Knex;

beforeAll(async () => {
  db = await createTestDbConnection({ databaseName, runSeeds: false });
  // The actions resolve their own pool from DB_* at call time.
  process.env.DB_NAME_SERVER = databaseName;
  process.env.NEXT_PUBLIC_BASE_URL = 'https://app.example.test';
}, 600_000);

afterAll(async () => {
  await db?.destroy();
});

beforeEach(() => {
  mail.send.mockReset();
  mail.send.mockResolvedValue(true);
});

interface Seeded {
  tenant: string;
  adminRole: string;
  technicianRole: string;
  email: string;
  token: string;
  invitationId: string;
}

async function seedRole(tenant: string, name: string, extra: Record<string, unknown> = {}): Promise<string> {
  const roleId = randomUUID();
  await db('roles').insert({ tenant, role_id: roleId, role_name: name, msp: true, client: false, ...extra });
  return roleId;
}

async function seedTenant(product = 'psa'): Promise<string> {
  const tenant = randomUUID();
  await db('tenants').insert({
    tenant, client_name: 'Race', email: `${tenant}@example.test`,
    product_code: product, licensed_user_count: null, plan: 'pro',
  });
  return tenant;
}

/** A pending Admin invitation in a fresh tenant. */
async function seedInvitation(product = 'psa'): Promise<Seeded> {
  const tenant = await seedTenant(product);
  const adminRole = await seedRole(tenant, 'Admin');
  const technicianRole = await seedRole(tenant, 'Technician');
  const email = `invitee-${randomUUID()}@example.test`;
  const token = randomUUID();
  const issuer = randomUUID();
  const username = `issuer-${issuer}@example.test`;
  await db('users').insert({
    tenant, user_id: issuer, username, email: username, hashed_password: 'fixture-only', user_type: 'internal', is_inactive: false,
  });
  actor.user = { tenant, user_id: issuer, user_type: 'internal', username };
  const [row] = await db('user_invitations').insert({
    tenant, email, email_normalized: email, first_name: 'Old', last_name: 'Name', role_id: adminRole,
    token, expires_at: db.raw("now() + interval '1 day'"), metadata: { role_grant: { granted_by: issuer, role_id: adminRole } },
  }).returning('invitation_id');
  return { tenant, adminRole, technicianRole, email, token, invitationId: row.invitation_id };
}

const invitationsFor = (s: Seeded) => db('user_invitations').where({ tenant: s.tenant, email: s.email }).orderBy('created_at');
const invitationRow = (s: Seeded) => db('user_invitations').where({ tenant: s.tenant, invitation_id: s.invitationId }).first();
const usersFor = (s: Seeded) => db('users').where({ tenant: s.tenant, email: s.email });
const rolesOf = (s: Seeded, userId: string) => db('user_roles').where({ tenant: s.tenant, user_id: userId }).pluck('role_id');

/** Simulate a concurrent row edit that deliberately keeps the token, to test stale reads independently of rotation. */
async function editLockedInvitation(trx: Knex.Transaction, s: Seeded, change: { roleId: string; firstName?: string; lastName?: string }) {
  await trx('user_invitations').where({ tenant: s.tenant, invitation_id: s.invitationId }).update({
    role_id: change.roleId,
    first_name: change.firstName ?? 'Old',
    last_name: change.lastName ?? 'Name',
    metadata: { role_grant: { granted_by: actor.user.user_id, role_id: change.roleId } },
  });
}

async function waitForBlockedBackends(count: number, timeoutMs = 20_000): Promise<void> {
  const start = Date.now();
  let seen = 0;
  while (Date.now() - start < timeoutMs) {
    const r = await db.raw(
      `SELECT count(*)::int AS n FROM pg_stat_activity
        WHERE datname = current_database() AND wait_event_type = 'Lock' AND pid <> pg_backend_pid()`);
    seen = r.rows[0].n;
    if (seen >= count) return;
    await new Promise((res) => setTimeout(res, 50));
  }
  throw new Error(`only ${seen}/${count} backends blocked before timeout`);
}

/** Runs `body` with a holder transaction, which is rolled back if the body does not commit it. */
async function withHolder(body: (holder: Knex.Transaction) => Promise<void>): Promise<void> {
  const holder = await db.transaction();
  try {
    await body(holder);
  } finally {
    if (!holder.isCompleted()) await holder.rollback();
  }
}

/** Starts acceptance behind the seat lock, applies `change` while it waits, then releases it. */
async function acceptAcrossChange(s: Seeded, change: (holder: Knex.Transaction) => Promise<unknown>) {
  let result!: Awaited<ReturnType<typeof completeUserInvitationSetup>>;
  await withHolder(async (holder) => {
    await lockTenantSeatState(holder, s.tenant);
    const accepting = completeUserInvitationSetup(s.token, PASSWORD);
    await waitForBlockedBackends(1);
    await change(holder);
    await holder.commit();
    result = await accepting;
  });
  return result;
}

async function expectRefusedWithoutUser(s: Seeded, result: { success: boolean }, errorCode: string) {
  expect(await usersFor(s)).toHaveLength(0);
  expect(await db('user_roles').where({ tenant: s.tenant })).toHaveLength(0);
  expect(result).toMatchObject({ success: false, errorCode });
}

const send = (s: Seeded, roleId: string) => runWithTenant(s.tenant, () =>
  sendUserInvitation({ email: s.email, firstName: 'Old', lastName: 'Name', roleId }));

describe('accepting a team invitation while it changes', () => {
  it('1: a locked role downgrade gives the user Technician only', async () => {
    const s = await seedInvitation();
    const result = await acceptAcrossChange(s, (holder) => editLockedInvitation(holder, s, { roleId: s.technicianRole }));

    expect(result).toMatchObject({ success: true, username: s.email });
    expect(await rolesOf(s, result.userId!)).toEqual([s.technicianRole]);
    expect(await invitationRow(s)).toMatchObject({ role_id: s.technicianRole, invited_user_id: result.userId });
    expect((await invitationRow(s)).used_at).not.toBeNull();
  }, 60_000);

  it('refuses the old token when an authorized resend rotates it during the wait', async () => {
    const s = await seedInvitation();
    let replacementToken: string | undefined;
    const result = await acceptAcrossChange(s, async (holder) => {
      const resent = await runWithTenant(s.tenant, () => UserInvitationService.createInvitationWithTransaction({
        email: s.email, firstName: 'New', lastName: 'Name', roleId: s.technicianRole,
        pendingInvitationId: s.invitationId,
      }, holder, 7, actor.user));
      expect(resent).toMatchObject({ success: true, invitationId: s.invitationId, token: expect.any(String) });
      replacementToken = resent.token;
      expect(replacementToken).not.toBe(s.token);
    });
    await expectRefusedWithoutUser(s, result, 'INVALID_OR_EXPIRED_TOKEN');
    const accepted = await completeUserInvitationSetup(replacementToken!, PASSWORD);
    expect(accepted).toMatchObject({ success: true });
    expect(await rolesOf(s, accepted.userId!)).toEqual([s.technicianRole]);
  }, 60_000);

  it('2: an invitation expired during the wait is refused', async () => {
    const s = await seedInvitation();
    const result = await acceptAcrossChange(s, () => db('user_invitations')
      .where({ tenant: s.tenant, invitation_id: s.invitationId })
      .update({ expires_at: db.raw("now() - interval '1 minute'") }));

    await expectRefusedWithoutUser(s, result, 'INVALID_OR_EXPIRED_TOKEN');
    expect((await invitationRow(s)).used_at).toBeNull();
  }, 60_000);

  it('3: an expiry time that passes during the wait is refused', async () => {
    const s = await seedInvitation();
    await db('user_invitations').where({ tenant: s.tenant, invitation_id: s.invitationId })
      .update({ expires_at: db.raw("clock_timestamp() + interval '4 seconds'") });
    const result = await acceptAcrossChange(s, () => db.raw(
      `SELECT pg_sleep(greatest(0, extract(epoch from (expires_at - clock_timestamp()))) + 0.5)
         FROM user_invitations WHERE tenant = ? AND invitation_id = ?`, [s.tenant, s.invitationId]));

    await expectRefusedWithoutUser(s, result, 'INVALID_OR_EXPIRED_TOKEN');
    expect((await invitationRow(s))?.used_at ?? null).toBeNull();
  }, 60_000);

  it('4: names changed while acceptance waits are the names on the account', async () => {
    const s = await seedInvitation();
    const result = await acceptAcrossChange(s, (holder) =>
      editLockedInvitation(holder, s, { roleId: s.adminRole, firstName: 'New', lastName: 'Person' }));

    expect(result).toMatchObject({ success: true });
    expect(await usersFor(s)).toEqual([expect.objectContaining({ first_name: 'New', last_name: 'Person' })]);
  }, 60_000);

  it('5: when acceptance wins, the waiting send is told the account exists', async () => {
    const s = await seedInvitation();
    let accepted!: Awaited<ReturnType<typeof completeUserInvitationSetup>>;
    let sent!: Awaited<ReturnType<typeof send>>;
    await withHolder(async (holder) => {
      // Blocks the role insert, so acceptance pauses holding the seat lock.
      await holder.raw('LOCK TABLE user_roles IN SHARE MODE');
      const accepting = completeUserInvitationSetup(s.token, PASSWORD);
      await waitForBlockedBackends(1);
      const sending = send(s, s.technicianRole);
      await waitForBlockedBackends(2);
      await holder.commit();
      [accepted, sent] = await Promise.all([accepting, sending]);
    });

    expect(accepted).toMatchObject({ success: true });
    expect(await rolesOf(s, accepted.userId!)).toEqual([s.adminRole]);
    expect(await invitationsFor(s)).toHaveLength(1);
    expect(sent).toMatchObject({ success: false, errorCode: 'EMAIL_ALREADY_EXISTS' });
    expect(mail.send).not.toHaveBeenCalled();
  }, 60_000);

  /** A resend that waits on a revoke of the row it is about to refresh. */
  async function resendAcrossRevoke(s: Seeded) {
    let sent!: Awaited<ReturnType<typeof send>>;
    let revoked: any;
    await withHolder(async (holder) => {
      await holder('user_invitations').where({ tenant: s.tenant, invitation_id: s.invitationId })
        .update({ used_at: holder.fn.now(), metadata: JSON.stringify({ revoked: true }) });
      revoked = await holder('user_invitations').where({ tenant: s.tenant, invitation_id: s.invitationId }).first();
      const sending = send(s, s.technicianRole);
      await waitForBlockedBackends(1);
      await holder.commit();
      sent = await sending;
    });
    return { sent, revoked };
  }

  it('6: a resend that waits on a revoke leaves the revoked row unchanged', async () => {
    const s = await seedInvitation();
    const { sent, revoked } = await resendAcrossRevoke(s);

    expect(await invitationRow(s)).toEqual(revoked);
    expect(sent).toMatchObject({ success: true });
    expect(sent.invitationId).not.toBe(s.invitationId);
    const fresh = await db('user_invitations').where({ tenant: s.tenant, invitation_id: sent.invitationId }).first();
    expect(fresh).toMatchObject({ used_at: null, role_id: s.technicianRole });
    expect(fresh.token).not.toBe(s.token);
  }, 60_000);

  it('6b: if that resend\'s email then fails, the invitation it created is released', async () => {
    const s = await seedInvitation();
    mail.send.mockRejectedValue(new Error('smtp down'));
    const { sent, revoked } = await resendAcrossRevoke(s);

    expect(sent).toMatchObject({ success: false });
    expect(await invitationsFor(s)).toEqual([revoked]);
  }, 60_000);

  it.each(['revoked', 'deleted'] as const)('7: an invitation %s during the wait is refused', async (kind) => {
    const s = await seedInvitation();
    const result = await acceptAcrossChange(s, () => {
      const row = db('user_invitations').where({ tenant: s.tenant, invitation_id: s.invitationId });
      return kind === 'deleted' ? row.delete() : row.update({ used_at: db.fn.now() });
    });

    await expectRefusedWithoutUser(s, result, 'INVALID_OR_EXPIRED_TOKEN');
    expect(await invitationsFor(s)).toHaveLength(kind === 'deleted' ? 0 : 1);
  }, 60_000);

  it.each([
    ['deleted', (tenant: string, roleId: string) => db('roles').where({ tenant, role_id: roleId }).delete()],
    ['capability-owned', (tenant: string, roleId: string) => db('roles').where({ tenant, role_id: roleId }).update({ managed_by: 'co-managed-seat' })],
    ['not an MSP role', (tenant: string, roleId: string) => db('roles').where({ tenant, role_id: roleId }).update({ msp: false, client: true })],
  ])('8: a changed role that is %s is refused and the invitation stays unused', async (_kind, spoil) => {
    const s = await seedInvitation();
    const result = await acceptAcrossChange(s, async (holder) => {
      await editLockedInvitation(holder, s, { roleId: s.technicianRole });
      await spoil(s.tenant, s.technicianRole);
    });

    await expectRefusedWithoutUser(s, result, 'INVALID_ROLE');
    expect((await invitationRow(s)).used_at).toBeNull();
  }, 60_000);

  it('9: the same token submitted twice at once creates one user', async () => {
    const s = await seedInvitation();
    let results!: Array<Awaited<ReturnType<typeof completeUserInvitationSetup>>>;
    await withHolder(async (holder) => {
      await lockTenantSeatState(holder, s.tenant);
      const both = [completeUserInvitationSetup(s.token, PASSWORD), completeUserInvitationSetup(s.token, PASSWORD)];
      await waitForBlockedBackends(2);
      await holder.commit();
      results = await Promise.all(both);
    });

    expect(await usersFor(s)).toHaveLength(1);
    expect(await db('user_roles').where({ tenant: s.tenant })).toHaveLength(1);
    expect(results.filter((r) => r.success)).toHaveLength(1);
    expect((await invitationRow(s)).used_at).not.toBeNull();
  }, 60_000);

  it.each(['acceptance first', 'creation first'] as const)(
    '10: acceptance and UserService.create overlap without deadlock (%s)', async (order) => {
      const s = await seedInvitation();
      const other = `direct-${randomUUID()}@example.test`;
      const errors = vi.spyOn(console, 'error');
      const create = () => runWithTenant(s.tenant, () => runAsSystem('invitation-race-test', async () =>
        new UserService().create(
          { username: other, email: other, password: PASSWORD, first_name: 'D', last_name: 'U', user_type: 'internal', role_ids: [s.technicianRole] },
          createSystemContext(s.tenant),
        )));
      const accept = () => completeUserInvitationSetup(s.token, PASSWORD);
      let results!: PromiseSettledResult<any>[];
      await withHolder(async (holder) => {
        await lockTenantSeatState(holder, s.tenant);
        const first = order === 'acceptance first' ? accept() : create();
        await waitForBlockedBackends(1);
        const second = order === 'acceptance first' ? create() : accept();
        const settled = Promise.allSettled([first, second]);
        await waitForBlockedBackends(2);
        await holder.commit();
        results = await settled;
      });

      expect(results.map((r) => r.status)).toEqual(['fulfilled', 'fulfilled']);
      expect(results.map((r: any) => r.value.success ?? true)).toEqual([true, true]);
      expect(errors.mock.calls.flat().some((arg: any) => arg?.code === '40P01')).toBe(false);
      errors.mockRestore();
      expect(await db('users').where({ tenant: s.tenant, user_type: 'internal' }).whereNot({ user_id: actor.user.user_id })).toHaveLength(2);
      expect((await invitationRow(s)).used_at).not.toBeNull();
    }, 60_000);

  it('11: co-managed customer: a downgrade during the wait gives the current role', async () => {
    const sponsor = await seedTenant('psa');
    const s = await seedInvitation('co_managed');
    const relationshipId = randomUUID();
    const operationId = randomUUID();
    const allocationId = randomUUID();
    await db('co_managed_entitlements').insert({ tenant: sponsor, source: 'admin_grant',
      source_reference: `race-${sponsor}`, capacity: 5, verified_at: db.fn.now(),
      valid_until: db.raw("now() + interval '1 year'") });
    await db('co_management_relationships').insert({ tenant: s.tenant, relationship_id: relationshipId,
      sponsor_tenant: sponsor, sponsor_client_id: randomUUID(), state: 'active', accepted_by: randomUUID(),
      accepted_at: db.fn.now() });
    await db('co_managed_allocations').insert({ tenant: sponsor, allocation_id: allocationId, operation_id: operationId,
      request_fingerprint: 'a'.repeat(64), customer_tenant: s.tenant, relationship_id: relationshipId,
      seats: 3, state: 'active' });
    await db('co_managed_provisioning_operations').insert({ tenant: sponsor, operation_id: operationId,
      allocation_id: allocationId, customer_tenant: s.tenant, relationship_id: relationshipId, requested_by: randomUUID(),
      escalation_board_id: randomUUID(), customer_board_id: randomUUID(), customer_client_id: randomUUID(),
      administrator_invitation_id: randomUUID(), request_fingerprint: 'a'.repeat(64), request: {}, state: 'pending_acceptance' });

    const result = await acceptAcrossChange(s, (holder) => editLockedInvitation(holder, s, { roleId: s.technicianRole }));

    expect(result).toMatchObject({ success: true });
    expect(await rolesOf(s, result.userId!)).toEqual([s.technicianRole]);
    expect((await invitationRow(s)).used_at).not.toBeNull();
  }, 60_000);
});
