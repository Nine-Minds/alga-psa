import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import knex, { type Knex } from 'knex';
import { randomUUID } from 'node:crypto';
import { createTestDbConnection } from '../../../test-utils/dbConfig';
import { getSecret } from '../../lib/utils/getSecret';

// Seat admission and seat counts read `is_inactive = false`, while sign-in
// only tests truthiness. A null or string active state therefore produced a
// working account no seat count saw, and reactivating an inactive internal user
// took a seat without checking the limit.

const context = vi.hoisted(() => ({ tenant: '', userId: '', db: null as any }));
vi.mock('@alga-psa/auth', () => ({
  withAuth: (fn: any) => (...args: any[]) =>
    fn({ user_id: context.userId, tenant: context.tenant, user_type: 'internal' }, { tenant: context.tenant }, ...args),
  withOptionalAuth: (fn: any) => fn,
  withAuthCheck: (fn: any) => fn,
  hasPermission: vi.fn(async () => true),
  preCheckDeletion: vi.fn(),
  checkPortalInvitationLimit: vi.fn(async () => ({ success: true })),
  localizeActionError: async (error: any) => error,
}));
vi.mock('@alga-psa/user-composition/lib/permissions', () => ({
  hasPermission: vi.fn(async () => true),
  throwPermissionError: (action: string) => { throw new Error(`Permission denied: ${action}`); },
}));
vi.mock('@alga-psa/user-composition/actions/userQueryActions', () => ({ getUserRoles: vi.fn(async () => []) }));
vi.mock('@alga-psa/user-composition/lib/avatarUtils', () => ({ getUserAvatarUrl: vi.fn(async () => null) }));
vi.mock('@alga-psa/db', async (importOriginal) => ({
  ...await importOriginal<typeof import('@alga-psa/db')>(),
  createTenantKnex: async () => ({ knex: context.db, tenant: context.tenant }),
}));
vi.mock('@alga-psa/email', async (importOriginal) => ({
  ...await importOriginal<typeof import('@alga-psa/email')>(),
  TenantEmailService: { getInstance: () => ({ isConfigured: async () => true }) },
  sendTeamInvitationEmail: vi.fn(async () => undefined),
}));
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }));
vi.mock('@alga-psa/storage', () => ({ uploadEntityImage: vi.fn(), deleteEntityImage: vi.fn() }));
vi.mock('@alga-psa/event-bus/publishers', () => ({ publishWorkflowEvent: vi.fn(), publishEvent: vi.fn(async () => undefined), publishNonCatalogWorkflowEvent: vi.fn(async () => undefined), publishStoredWorkflowEvent: vi.fn(async () => undefined), publishBuiltWorkflowPayload: vi.fn(async () => undefined), publishNonCatalogEventByName: vi.fn(async () => undefined), publishUnregisteredEventType: vi.fn(async () => undefined) }));

import { createSystemContext, runAsSystem, runWithTenant } from '@alga-psa/db';
import { sendTeamInvitationEmail } from '@alga-psa/email';
import { updateUser as updateUserAction } from '@alga-psa/users/actions/user-actions/userActions';
import { completeUserInvitationSetup, sendUserInvitation } from '@alga-psa/users/actions/user-actions/userInvitationActions';
import { UserInvitationService } from '../../../../packages/users/src/services/UserInvitationService';
import { UserService } from '../../../../packages/users/src/services/UserService';
import { countCoManagedCommittedSeats } from '../../../../packages/licensing/src/lib/co-managed-admission';

// Production runs actions inside the request's tenant context; User.update reads it.
const updateUser = (userId: string, data: Parameters<typeof updateUserAction>[1]) =>
  runWithTenant(context.tenant, () => updateUserAction(userId, data));

let db: Knex;
const databaseName = `update_user_active_state_test_${randomUUID().replaceAll('-', '')}`;

beforeAll(async () => {
  db = await createTestDbConnection({ databaseName, runSeeds: false });
  context.db = db;
  process.env.DB_NAME_SERVER = databaseName;
}, 180_000);

afterAll(async () => {
  await db?.destroy();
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

async function seedUser(isInactive: boolean): Promise<void> {
  context.tenant = randomUUID();
  context.userId = randomUUID();
  await db('tenants').insert({ tenant: context.tenant, client_name: 'Active state test', email: `${context.tenant}@example.test`, product_code: 'psa' });
  await db('users').insert({
    tenant: context.tenant, user_id: context.userId, username: context.userId,
    email: `${context.userId}@example.test`, first_name: 'Test', last_name: 'User',
    user_type: 'internal', hashed_password: 'unused', is_inactive: isInactive,
  });
}

const storedActiveState = async () =>
  (await db('users').where({ tenant: context.tenant, user_id: context.userId }).first()).is_inactive;

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv('NEXT_PUBLIC_BASE_URL', 'https://app.example.test');
});
afterEach(() => vi.unstubAllEnvs());

it.each([null, 'false', 0, 'true'])('refuses the active state %j and leaves the stored value alone', async (value) => {
  await seedUser(false);
  const result = await updateUser(context.userId, { is_inactive: value as never, phone: '555-0100' });
  expect(result).toMatchObject({ success: false, code: 'INVALID_ACTIVE_STATE' });
  expect(await storedActiveState()).toBe(false);
});

it('still deactivates and reactivates with a real boolean', async () => {
  await seedUser(false);
  await expect(updateUser(context.userId, { is_inactive: true })).resolves.toMatchObject({ success: true });
  expect(await storedActiveState()).toBe(true);
  await expect(updateUser(context.userId, { is_inactive: false })).resolves.toMatchObject({ success: true });
  expect(await storedActiveState()).toBe(false);
});

it('updates an active internal user email through the action and persists the identity change', async () => {
  await seedUser(false);
  const nextEmail = `renamed-${randomUUID()}@example.test`;
  await expect(updateUser(context.userId, { email: nextEmail })).resolves.toMatchObject({ success: true });
  expect(await db('users').where({ tenant: context.tenant, user_id: context.userId }).first('email'))
    .toEqual({ email: nextEmail });
});

it('stores no user without an active state', async () => {
  await seedUser(false);
  await expect(db('users').where({ tenant: context.tenant, user_id: context.userId }).update({ is_inactive: null }))
    .rejects.toMatchObject({ code: '23502' });
  const columns = await db('information_schema.columns').where({ table_name: 'users', column_name: 'is_inactive' }).first('is_nullable');
  expect(columns.is_nullable).toBe('NO');
});

it.each(['resend', 'direct acceptance'])('canonicalizes a historical padded invitation on %s', async (path) => {
  await seedUser(false);
  const roleId = randomUUID();
  await db('roles').insert({ tenant: context.tenant, role_id: roleId, role_name: 'Technician', msp: true });
  const email = `team-${randomUUID()}@example.test`;
  const params = { email, firstName: 'Team', lastName: 'Member', roleId };
  const send = () => runWithTenant(context.tenant, () => sendUserInvitation(params));
  const issued = await send();
  expect(issued).toMatchObject({ success: true, invitationId: expect.any(String) });
  const invitation = () => db('user_invitations').where({ tenant: context.tenant, invitation_id: issued.invitationId });
  const original = await invitation().first('token');
  const paddedEmail = `\t${email.toUpperCase()}\u00a0`;
  await invitation().update({ email: paddedEmail });
  expect(await invitation().first('email', 'email_normalized')).toEqual({ email: paddedEmail, email_normalized: email });

  if (path === 'resend') {
    await expect(send()).resolves.toMatchObject({ success: true, invitationId: issued.invitationId });
  }

  const pending = await invitation().first('email', 'email_normalized', 'token', 'role_id', 'metadata');
  expect(pending).toMatchObject({
    email: path === 'resend' ? email : paddedEmail,
    email_normalized: email,
    role_id: roleId,
    metadata: { role_grant: { granted_by: context.userId, role_id: roleId } },
  });
  if (path === 'resend') {
    expect(pending.token).not.toBe(original.token);
  }
  const accepted = await completeUserInvitationSetup(pending.token, 'Zq7!quartzFern');
  expect(accepted).toMatchObject({ success: true, username: email });
  expect(await db('users').where({ tenant: context.tenant, user_id: accepted.userId }).first('username', 'email'))
    .toEqual({ username: email, email });
  expect(await invitation().first('email', 'email_normalized', 'used_at', 'invited_user_id')).toEqual({
    email: path === 'resend' ? email : paddedEmail,
    email_normalized: email,
    used_at: expect.any(Date),
    invited_user_id: accepted.userId,
  });
});

const invitationPassword = 'Zq7!quartzFern';

async function seedResendInvitations() {
  await seedUser(false);
  const resender = await seedOtherActiveInternalUser();
  await setSeatLimit(3);
  const originalRole = randomUUID();
  const replacementRole = randomUUID();
  await db('roles').insert([
    { tenant: context.tenant, role_id: originalRole, role_name: 'Original', msp: true },
    { tenant: context.tenant, role_id: replacementRole, role_name: 'Replacement', msp: true },
  ]);
  const email = `resend-${randomUUID()}@example.test`;
  const originalParams = { email, firstName: 'Original', lastName: 'Member', roleId: originalRole };
  const replacementParams = { email, firstName: 'Replacement', lastName: 'Name', roleId: replacementRole };
  const send = (params: typeof originalParams) => runWithTenant(context.tenant, () => sendUserInvitation(params));
  const issued = await send(originalParams);
  expect(issued).toMatchObject({ success: true, invitationId: expect.any(String) });

  const rows = () => db('user_invitations').where({ tenant: context.tenant, email_normalized: email });
  await rows().update({
    email: `  ${email.toUpperCase()}  `,
    // Preserve PostgreSQL's sub-millisecond precision through the rollback.
    expires_at: db.raw("date_trunc('second', now()) + interval '2 hours 0.123456 seconds'"),
  });
  const snapshot = () => rows()
    .select('*', db.raw('expires_at::text as expires_at'), db.raw('used_at::text as used_at'))
    .orderBy('invitation_id');
  const [original] = await snapshot();
  for (const firstName of ['Legacy One', 'Legacy Two']) {
    await db('user_invitations').insert({
      ...original, invitation_id: randomUUID(), token: randomUUID(), first_name: firstName,
    });
  }
  context.userId = resender;
  return { snapshot, original, originalParams, replacementParams, resender, send };
}

async function expectInvitationRole(token: string, email: string, roleId: string) {
  const accepted = await completeUserInvitationSetup(token, invitationPassword);
  expect(accepted).toMatchObject({ success: true, username: email });
  expect(await db('user_roles').where({ tenant: context.tenant, user_id: accepted.userId }).pluck('role_id'))
    .toEqual([roleId]);
}

it('restores the original invitation and all pending duplicates after failed resend delivery', async () => {
  const { snapshot, original, originalParams, replacementParams, resender, send } = await seedResendInvitations();
  const before = await snapshot();
  let failedToken = '';
  let reserved: Awaited<ReturnType<typeof snapshot>> = [];
  vi.mocked(sendTeamInvitationEmail).mockImplementationOnce(async ({ inviteLink }) => {
    failedToken = new URL(inviteLink).searchParams.get('token') ?? '';
    reserved = await snapshot();
    throw new Error('test transport unavailable');
  });
  await expect(send(replacementParams)).resolves.toMatchObject({ success: false, errorCode: 'INVITATION_FAILED' });
  expect(failedToken).toBeTruthy();
  const replacement = reserved.find(row => row.token === failedToken);
  expect(replacement).toMatchObject({
    role_id: replacementParams.roleId, first_name: replacementParams.firstName,
    last_name: replacementParams.lastName, email: replacementParams.email, used_at: null,
    metadata: { role_grant: { granted_by: resender, role_id: replacementParams.roleId } },
  });
  expect(replacement?.expires_at).not.toBe(original.expires_at);
  expect(reserved.filter(row => row.used_at !== null)).toHaveLength(2);
  expect(await snapshot()).toEqual(before);
  await expect(completeUserInvitationSetup(failedToken, invitationPassword))
    .resolves.toMatchObject({ success: false, errorCode: 'INVALID_OR_EXPIRED_TOKEN' });
  await expectInvitationRole(original.token, originalParams.email, originalParams.roleId);
});

it.each(['refreshed', 'completed'])('preserves a %s invitation when earlier delivery failure arrives', async (outcome) => {
  const { snapshot, original, replacementParams, resender, send } = await seedResendInvitations();
  const newerParams = { ...replacementParams, firstName: 'Newer', roleId: randomUUID() };
  let startDelivery!: (token: string) => void;
  const deliveryStarted = new Promise<string>(resolve => { startDelivery = resolve; });
  let settleDelivery!: () => void;
  const deliveryPending = new Promise<void>(resolve => { settleDelivery = resolve; });
  vi.mocked(sendTeamInvitationEmail).mockImplementationOnce(async ({ inviteLink }) => {
    startDelivery(new URL(inviteLink).searchParams.get('token') ?? '');
    await deliveryPending;
    throw new Error('test transport unavailable');
  });
  const failure = send(replacementParams);
  try {
    const inFlightToken = await Promise.race([
      deliveryStarted,
      failure.then(() => { throw new Error('Resend ended before delivery started'); }),
    ]);
    expect(inFlightToken).toBeTruthy();
    const reserved = await snapshot();
    const inFlight = reserved.find(row => row.token === inFlightToken);
    expect(inFlight).toBeDefined();
    const duplicates = reserved.filter(row => row.invitation_id !== inFlight.invitation_id);
    expect(duplicates).toHaveLength(2);
    expect(duplicates.every(row => row.used_at !== null)).toBe(true);

    if (outcome === 'refreshed') {
      await db('roles').insert({ tenant: context.tenant, role_id: newerParams.roleId, role_name: 'Newer', msp: true });
      await db('tenant_settings').insert({
        tenant: context.tenant, settings: { userInvitations: { invitationValidityDays: 2 } },
      });
      await expect(send(newerParams)).resolves.toMatchObject({ success: true, invitationId: inFlight.invitation_id });
    } else {
      await expectInvitationRole(inFlightToken, replacementParams.email, replacementParams.roleId);
    }
    const committed = await snapshot();
    const current = committed.find(row => row.invitation_id === inFlight.invitation_id);
    expect(committed.filter(row => row.invitation_id !== inFlight.invitation_id)).toEqual(duplicates);
    settleDelivery();
    await expect(failure).resolves.toMatchObject({ success: false, errorCode: 'INVITATION_FAILED' });
    expect(await snapshot()).toEqual(committed);
    if (outcome === 'refreshed') {
      expect(current).toMatchObject({
        role_id: newerParams.roleId, used_at: null,
        metadata: { role_grant: { granted_by: resender, role_id: newerParams.roleId } },
      });
      expect(current.token).not.toBe(inFlightToken);
      expect(current.expires_at).not.toBe(inFlight.expires_at);
      await expect(completeUserInvitationSetup(original.token, invitationPassword))
        .resolves.toMatchObject({ success: false, errorCode: 'INVALID_OR_EXPIRED_TOKEN' });
      await expect(completeUserInvitationSetup(inFlightToken, invitationPassword))
        .resolves.toMatchObject({ success: false, errorCode: 'INVALID_OR_EXPIRED_TOKEN' });
      await expectInvitationRole(current.token, newerParams.email, newerParams.roleId);
    } else {
      expect(current.used_at).not.toBeNull();
    }
  } finally {
    settleDelivery();
    await failure;
  }
});

async function seedOtherActiveInternalUser(): Promise<string> {
  const otherId = randomUUID();
  await db('users').insert({
    tenant: context.tenant, user_id: otherId, username: otherId, email: `${otherId}@example.test`,
    first_name: 'Other', last_name: 'User', user_type: 'internal', hashed_password: 'unused', is_inactive: false,
  });
  return otherId;
}

const setSeatLimit = (limit: number | null) =>
  db('tenants').where({ tenant: context.tenant }).update({ licensed_user_count: limit });

async function seedCoManagedSeatWorld() {
  const sponsor = randomUUID();
  context.tenant = randomUUID();
  await db('tenants').insert([
    { tenant: sponsor, client_name: 'Sponsor', email: `${sponsor}@example.test`, product_code: 'psa', plan: 'pro' },
    { tenant: context.tenant, client_name: 'Customer', email: `${context.tenant}@example.test`, product_code: 'co_managed', licensed_user_count: 2 },
  ]);
  await db('co_managed_entitlements').insert({ tenant: sponsor, source: 'admin_grant', source_reference: randomUUID(), capacity: 2,
    verified_at: db.fn.now(), valid_until: db.raw("now() + interval '1 year'") });
  const relationshipId = randomUUID();
  const operationId = randomUUID();
  const allocationId = randomUUID();
  const sponsorAdminId = randomUUID();
  await db('co_management_relationships').insert({ tenant: context.tenant, relationship_id: relationshipId,
    sponsor_tenant: sponsor, sponsor_client_id: randomUUID(), state: 'active', accepted_by: randomUUID(), accepted_at: db.fn.now() });
  await db('co_managed_provisioning_operations').insert({ tenant: sponsor, operation_id: operationId, allocation_id: allocationId,
    customer_tenant: context.tenant, relationship_id: relationshipId, requested_by: sponsorAdminId,
    escalation_board_id: randomUUID(), customer_board_id: randomUUID(), customer_client_id: randomUUID(),
    administrator_invitation_id: randomUUID(), request_fingerprint: 'a'.repeat(64), request: {}, state: 'pending_acceptance' });
  await db('co_managed_allocations').insert({ tenant: sponsor, allocation_id: allocationId, operation_id: operationId,
    request_fingerprint: 'a'.repeat(64), customer_tenant: context.tenant, relationship_id: relationshipId, seats: 2, state: 'active' });

  const [inviter] = await db('users').insert({
    tenant: context.tenant, username: 'inviter', email: `inviter-${randomUUID()}@example.test`,
    first_name: 'Seat', last_name: 'Inviter', user_type: 'internal', hashed_password: 'unused', is_inactive: false,
  }).returning('*');
  const roleId = randomUUID();
  await db('roles').insert({ tenant: context.tenant, role_id: roleId, role_name: `Seat member ${roleId}`, msp: true });
  const email = `member-${randomUUID()}@example.test`;
  const issued = await runWithTenant(context.tenant, () => db.transaction(trx =>
    UserInvitationService.createInvitationWithTransaction(
      { email, firstName: 'Seat', lastName: 'Member', roleId }, trx, 1, inviter,
    )));
  expect(issued).toMatchObject({ success: true, token: expect.any(String) });
  const original = await db('user_invitations')
    .where({ tenant: context.tenant, invitation_id: issued.invitationId })
    .first('metadata', 'expires_at');
  const duplicateInvitationId = randomUUID();
  await db('user_invitations').insert({
    ...original, tenant: context.tenant, invitation_id: duplicateInvitationId, email, email_normalized: email,
    invited_user_id: null, first_name: 'Seat', last_name: 'Member', role_id: roleId, token: randomUUID(),
  });
  return { email, invitationToken: issued.token!, duplicateInvitationId, roleId };
}

async function acceptCoManagedInvitation(email: string, invitationToken: string, roleId: string) {
  // The inviter occupies one seat and the two pending invitations reserve one distinct seat.
  expect(await db.transaction(trx => countCoManagedCommittedSeats(trx, context.tenant))).toBe(2);
  return runWithTenant(context.tenant, () => runAsSystem('co-managed-seat-test', async () => db.transaction(trx =>
    new UserService().createFromInvitation({ username: email, email, password: 'Passw0rd!x', first_name: 'Seat',
      last_name: 'Member', user_type: 'internal', is_inactive: false, role_ids: [roleId] },
    createSystemContext(context.tenant), trx, invitationToken))));
}

async function expectAcceptedReservationState(userId: string, duplicateInvitationId: string) {
  const invitation = await db('user_invitations').where({ tenant: context.tenant, invitation_id: duplicateInvitationId })
    .first('invited_user_id', 'used_at', 'email_normalized');
  expect(invitation).toMatchObject({ invited_user_id: userId, used_at: null });
  expect(await db.transaction(trx => countCoManagedCommittedSeats(trx, context.tenant))).toBe(2);
  return invitation.email_normalized as string;
}

it('refuses to reactivate an internal user when the seat limit is reached', async () => {
  await seedUser(true);
  await seedOtherActiveInternalUser();
  await setSeatLimit(1);
  const result = await updateUser(context.userId, { is_inactive: false });
  expect(result).toMatchObject({ success: false, code: 'LICENSE_LIMIT_REACHED' });
  expect(await storedActiveState()).toBe(true);
});

it('reactivates an internal user while a seat is free', async () => {
  await seedUser(true);
  await seedOtherActiveInternalUser();
  await setSeatLimit(2);
  await expect(updateUser(context.userId, { is_inactive: false })).resolves.toMatchObject({ success: true });
  expect(await storedActiveState()).toBe(false);
});

it('reactivates an accepted member through the action while its retained duplicate reservation fills allocation', async () => {
  const { email, invitationToken, duplicateInvitationId, roleId } = await seedCoManagedSeatWorld();
  const accepted = await acceptCoManagedInvitation(email, invitationToken, roleId);
  context.userId = accepted.user.user_id;
  const reservedIdentity = await expectAcceptedReservationState(context.userId, duplicateInvitationId);

  const changedEmail = `renamed-${randomUUID()}@example.test`;
  await expect(updateUser(context.userId, { email: changedEmail })).resolves.toMatchObject({ success: true });
  expect(await db('users').where({ tenant: context.tenant, user_id: context.userId }).first('email'))
    .toEqual({ email: changedEmail });

  await expect(updateUser(context.userId, { is_inactive: true })).resolves.toMatchObject({ success: true });
  expect(await db('users').where({ tenant: context.tenant, user_id: context.userId }).first('is_inactive')).toEqual({ is_inactive: true });
  expect(await db.transaction(trx => countCoManagedCommittedSeats(trx, context.tenant))).toBe(2);

  await expect(updateUser(context.userId, { is_inactive: false })).resolves.toMatchObject({ success: true });
  expect(await db('users').where({ tenant: context.tenant, user_id: context.userId }).first('is_inactive')).toEqual({ is_inactive: false });
  await expectAcceptedReservationState(context.userId, duplicateInvitationId);
  // The duplicate's immutable snapshot still reserves capacity even after the
  // linked member changes their live email. An unrelated create cannot claim it.
  await expect(runWithTenant(context.tenant, () => runAsSystem('co-managed-seat-test', async () =>
    new UserService().create({ username: reservedIdentity, email: reservedIdentity, password: 'Passw0rd!x',
      first_name: 'Outside', last_name: 'Member', user_type: 'internal' }, createSystemContext(context.tenant))))).rejects.toMatchObject({
    code: 'CO_MANAGED_SEAT_LIMIT',
  });
});

it('reactivates an accepted member through UserService at full allocation and rejects unrelated admission', async () => {
  const { email, invitationToken, duplicateInvitationId, roleId } = await seedCoManagedSeatWorld();
  const accepted = await acceptCoManagedInvitation(email, invitationToken, roleId);
  const userId = accepted.user.user_id;
  const reservedIdentity = await expectAcceptedReservationState(userId, duplicateInvitationId);

  const changedEmail = `renamed-${randomUUID()}@example.test`;
  await runWithTenant(context.tenant, () => runAsSystem('co-managed-seat-test', async () =>
    new UserService().update(userId, { email: changedEmail } as any, createSystemContext(context.tenant))));
  expect(await db('users').where({ tenant: context.tenant, user_id: userId }).first('email'))
    .toEqual({ email: changedEmail });

  await runWithTenant(context.tenant, () => runAsSystem('co-managed-seat-test', async () =>
    new UserService().update(userId, { is_inactive: true } as any, createSystemContext(context.tenant))));
  expect(await db.transaction(trx => countCoManagedCommittedSeats(trx, context.tenant))).toBe(2);

  await expect(runWithTenant(context.tenant, () => runAsSystem('co-managed-seat-test', async () =>
    new UserService().update(userId, { is_inactive: false } as any, createSystemContext(context.tenant))))).resolves.toMatchObject({ user_id: userId });
  expect(await db('users').where({ tenant: context.tenant, user_id: userId }).first('is_inactive')).toEqual({ is_inactive: false });
  await expectAcceptedReservationState(userId, duplicateInvitationId);

  // Admission remains tied to the tenant-scoped immutable member ID; the old
  // invitation address cannot grant this unrelated user the member's seat.
  await expect(runWithTenant(context.tenant, () => runAsSystem('co-managed-seat-test', async () =>
    new UserService().create({ username: reservedIdentity, email: reservedIdentity, password: 'Passw0rd!x',
      first_name: 'Outside', last_name: 'Member', user_type: 'internal' }, createSystemContext(context.tenant))))).rejects.toMatchObject({
    code: 'CO_MANAGED_SEAT_LIMIT',
  });
});

it('does not refuse an unrelated edit by an already-active user at the seat limit', async () => {
  await seedUser(false);
  await setSeatLimit(1);
  await expect(updateUser(context.userId, { phone: '555-0101' })).resolves.toMatchObject({ success: true });
  await expect(updateUser(context.userId, { is_inactive: false, phone: '555-0102' })).resolves.toMatchObject({ success: true });
  expect(await storedActiveState()).toBe(false);
});
