import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import knex, { type Knex } from 'knex';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import path from 'node:path';
import { createTestDbConnection } from '../../test-utils/dbConfig';
import { getSecret } from '../../src/lib/utils/getSecret';
import {
  addPreExistingNormalizedSchema, verifyInvitationMigrationLifecycle, verifyInvitationWriters,
} from './userInvitationEmailCompatibility.fixture';

const context = vi.hoisted(() => ({ tenant: '', actorId: 'migration-test-user', deliver: vi.fn() }));
const actor = () => ({
  tenant: context.tenant, user_id: context.actorId, user_type: 'internal',
  first_name: 'Migration', last_name: 'Test', username: 'migration-test',
});
vi.mock('@alga-psa/db', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@alga-psa/db')>();
  return {
    ...actual,
    createTenantKnex: async () => ({ knex: db, tenant: actual.getTenantContext() }),
    requireTenantId: async () => actual.getTenantContext() ?? context.tenant,
  };
});
vi.mock('../../../packages/db/src/lib/admin', () => ({ getAdminConnection: async () => db }));
vi.mock('@alga-psa/user-composition/actions', () => ({ getCurrentUser: async () => actor() }));
vi.mock('@alga-psa/auth', async () => {
  const { runWithTenant } = await import('@alga-psa/db');
  return {
    withAuth: (handler: (user: ReturnType<typeof actor>, auth: { tenant: string }, ...args: unknown[]) => unknown) =>
      (...args: unknown[]) => runWithTenant(context.tenant, () => handler(actor(), { tenant: context.tenant }, ...args)),
    checkPortalInvitationLimit: async () => ({ success: true }),
    formatRateLimitError: async () => 'rate limited',
    verifyAuthenticator: vi.fn(),
  };
});
vi.mock('@alga-psa/email', () => ({
  TenantEmailService: { getInstance: () => ({ isConfigured: async () => true }) },
  getSystemEmailService: vi.fn(),
  sendTeamInvitationEmail: context.deliver,
}));
vi.mock('../../../packages/users/src/lib/coManagedInvitationCapability', () => ({
  isCoManagedInvitationServed: async () => true,
}));

import { countCoManagedCommittedSeats } from '@alga-psa/licensing';
import { authenticateUser } from '../../../packages/auth/src/actions/auth';
import { completeUserInvitationSetup, sendUserInvitation, verifyUserInvitationToken } from '../../../packages/users/src/actions/user-actions/userInvitationActions';
import { countPendingInvitationSeats } from '../../../packages/users/src/lib/internalUserLicenseGuard';
import { UserInvitationService } from '../../../packages/users/src/services/UserInvitationService';

const require = createRequire(import.meta.url);
const originalMigration = require(path.resolve(__dirname, '..', '20260722130000_create_user_invitations_table.cjs'));
const migration = require(path.resolve(__dirname, '..', '20261103130000_add_normalized_email_to_user_invitations.cjs'));
const compatibility = require(path.resolve(__dirname, '..', '20261103130100_preserve_legacy_user_invitation_writes.cjs'));
const databaseName = `user_invitation_email_key_${randomUUID().replaceAll('-', '')}`;
let db: Knex;

async function seedTenant(): Promise<string> {
  const tenant = randomUUID();
  await db('tenants').insert({
    tenant, client_name: 'Invitation migration', email: `${tenant}@example.test`, product_code: 'psa', licensed_user_count: 10,
  });
  context.tenant = tenant;
  return tenant;
}

async function seedLegacyInvitation(tenant: string, email: string, emailNormalized?: string): Promise<string> {
  const [row] = await db('user_invitations').insert({
    tenant, email, first_name: 'Legacy', last_name: 'Invite', token: randomUUID(),
    ...(emailNormalized === undefined ? {} : { email_normalized: emailNormalized }),
    expires_at: db.raw("now() + interval '1 day'"), metadata: {},
  }).returning('invitation_id');
  return row.invitation_id;
}

async function resetInvitationRows(): Promise<void> {
  await db('user_invitations').del();
}

async function resetInvitationSchemaToOriginal(): Promise<void> {
  await db.raw('DROP TRIGGER IF EXISTS fill_user_invitation_email_normalized ON user_invitations');
  await db.raw('DROP INDEX IF EXISTS idx_user_invitations_email_normalized');
  await db.raw('ALTER TABLE user_invitations DROP COLUMN IF EXISTS email_normalized');
  await db.raw('ALTER TABLE user_invitations DROP COLUMN IF EXISTS invited_user_id');
}

async function expectRequiredColumn(): Promise<void> {
  const result = await db.raw(`
    SELECT is_nullable FROM information_schema.columns
    WHERE table_schema = current_schema() AND table_name = 'user_invitations'
      AND column_name = 'email_normalized'
  `);
  expect(result.rows[0]?.is_nullable).toBe('NO');
}

const password = `Aa9!${randomUUID()}`;

async function seedAuthority(tenant: string, inviteOnly = false) {
  const userId = randomUUID();
  const [inviterRole, adminRole, replacementRole] = ['Project Manager', 'Admin', 'Reader'].map((name) => ({
    tenant, role_id: randomUUID(), role_name: name, msp: true, client: false,
  }));
  await db('roles').insert([inviterRole, adminRole, replacementRole]);
  const permissions = [
    ['user', 'invite'], ['user', 'create'], ['user', 'update'], ['ticket', 'read'], ['role', 'delete'],
  ].map(([resource, action]) => ({ tenant, permission_id: randomUUID(), resource, action, msp: true, client: false }));
  const [invite, create, update, read, elevated] = permissions;
  await db('permissions').insert(permissions);
  await db('role_permissions').insert([
    ...permissions.map(({ permission_id }) => ({ tenant, role_id: adminRole.role_id, permission_id })),
    ...(inviteOnly ? [invite, read] : [invite, create, update, read])
      .map(({ permission_id }) => ({ tenant, role_id: inviterRole.role_id, permission_id })),
    { tenant, role_id: replacementRole.role_id, permission_id: read.permission_id },
  ]);
  await db('users').insert({
    tenant, user_id: userId, username: userId, email: `${userId}@example.test`,
    user_type: 'internal', is_inactive: false, hashed_password: 'unused-fixture-hash',
  });
  await db('user_roles').insert({ tenant, user_id: userId, role_id: inviterRole.role_id });
  context.actorId = userId;
  return { userId, inviterRole, adminRole, replacementRole, update, elevated };
}

async function seedGrant(tenant: string, email: string, roleId: string, createdBy?: string) {
  const token = randomUUID();
  const [{ invitation_id }] = await db('user_invitations').insert({
    tenant, email, first_name: 'Legacy', last_name: 'Invite', role_id: roleId, token,
    expires_at: db.raw("now() + interval '1 day'"), metadata: { created_by: createdBy },
  }).returning('invitation_id');
  return { token, invitation_id };
}

async function seedActiveAllocation(customerTenant: string, administrator: string, seats: number) {
  const sponsorTenant = await seedTenant();
  const relationshipId = randomUUID();
  const sponsorClientId = randomUUID();
  const scope = {
    tenant: sponsorTenant,
    customer_tenant: customerTenant,
    relationship_id: relationshipId,
    operation_id: randomUUID(),
    allocation_id: randomUUID(),
    request_fingerprint: '0'.repeat(64),
  };
  await db.transaction(async (trx) => {
    await trx('tenants').where({ tenant: customerTenant })
      .update({ product_code: 'co_managed', licensed_user_count: seats });
    await trx('co_management_relationships').insert({
      tenant: customerTenant, relationship_id: relationshipId, sponsor_tenant: sponsorTenant,
      sponsor_client_id: sponsorClientId, state: 'active', accepted_by: administrator, accepted_at: trx.fn.now(),
    });
    await trx('co_managed_entitlements').insert({
      tenant: sponsorTenant, source: 'admin_grant', source_reference: 'invitation fixture',
      capacity: seats, verified_at: trx.fn.now(), valid_until: trx.raw("now() + interval '1 day'"),
    });
    await trx('co_managed_allocations').insert({ ...scope, seats, state: 'active' });
    await trx('co_managed_provisioning_operations').insert({
      ...scope, state: 'pending_acceptance', request: {}, requested_by: randomUUID(),
      escalation_board_id: randomUUID(), customer_board_id: randomUUID(), customer_client_id: randomUUID(),
      administrator_invitation_id: randomUUID(),
    });
  });
  context.tenant = customerTenant;
}

function countCommittedSeats(tenant: string) {
  return db.transaction((trx) => countCoManagedCommittedSeats(trx, tenant));
}

async function expectDenied(tenant: string, email: string, token: string) {
  const assignments = await db('user_roles').where({ tenant }).select('user_id', 'role_id');
  expect((await verifyUserInvitationToken(token)).success).toBe(true);
  const result = await completeUserInvitationSetup(token, password);
  expect.soft(result).toMatchObject({ success: false, errorCode: 'PERMISSION_DENIED_INVITE' });
  expect.soft(await db('users').where({ tenant, email }).first('user_id')).toBeUndefined();
  expect.soft(await db('user_roles').where({ tenant }).select('user_id', 'role_id')).toEqual(assignments);
  expect.soft(Boolean(await authenticateUser(email, password, 'internal', { tenantId: tenant }))).toBe(false);
  expect.soft((await db('user_invitations').where({ tenant, token }).first('used_at')).used_at).toBeNull();
}

function resend(email: string, roleId: string) {
  return sendUserInvitation({ email, roleId, firstName: 'Replacement', lastName: 'Invite' });
}

function deliveredToken() {
  const delivery = context.deliver.mock.lastCall?.[0];
  if (!delivery) throw new Error('Expected one delivery attempt');
  const token = new URL(delivery.inviteLink).searchParams.get('token');
  if (!token) throw new Error('Expected a token on the invitation link');
  return token;
}

function activeInvitations(tenant: string, email: string) {
  return db('user_invitations').where({ tenant, email_normalized: email, used_at: null })
    .where('expires_at', '>', db.fn.now());
}

describe('20261103130000_add_normalized_email_to_user_invitations', () => {
  beforeAll(async () => {
    db = await createTestDbConnection({ databaseName, runSeeds: false });
    await originalMigration.down(db);
    await originalMigration.up(db);
    expect(await db.schema.hasColumn('user_invitations', 'email_normalized')).toBe(false);
  }, 600_000);

  beforeEach(async () => {
    // Vitest randomizes test order. Restore the canonical pre-migration shape
    // so a preceding drifted-schema case cannot affect legacy row seeding.
    await resetInvitationSchemaToOriginal();
    await resetInvitationRows();
    context.actorId = 'migration-test-user';
    context.deliver.mockReset().mockResolvedValue(undefined);
    vi.stubEnv('NEXT_PUBLIC_BASE_URL', 'https://app.example.test');
  });

  afterEach(() => vi.unstubAllEnvs());

  afterAll(async () => {
    await db?.destroy();
    const admin = knex({ client: 'pg', connection: {
      host: process.env.DB_HOST || '127.0.0.1', port: Number(process.env.DB_PORT || 5432),
      user: process.env.DB_USER_ADMIN || 'postgres',
      password: await getSecret('postgres_password', 'DB_PASSWORD_ADMIN', 'postpass123'), database: 'postgres',
    }, pool: { min: 0, max: 1 } });
    try { await admin.raw('DROP DATABASE IF EXISTS ??', [databaseName]); }
    finally { await admin.destroy(); }
  });

  it('backfills the original schema, enforces the key, and permits service insertion', async () => {
    const tenant = await seedTenant();
    const invitationId = await seedLegacyInvitation(tenant, '  Legacy.User@Example.test  ');

    await migration.up(db);

    expect((await db('user_invitations').where({ tenant, invitation_id: invitationId }).first()).email_normalized)
      .toBe('legacy.user@example.test');
    await expectRequiredColumn();

    const result = await db.transaction((trx) => UserInvitationService.createInvitationWithTransaction(
      {
        email: '  Service.User@Example.test  ', firstName: 'Service', lastName: 'User',
        roleId: '00000000-0000-4000-8000-000000000001',
      },
      trx,
    ));
    expect(result.success).toBe(true);
    expect(await db('user_invitations').where({ invitation_id: result.invitationId }).first())
      .toMatchObject({
        email: 'service.user@example.test',
        email_normalized: 'service.user@example.test',
        role_id: '00000000-0000-4000-8000-000000000001',
      });
  });

  it.each([false, true])('keeps both historical writers working through migration and rollback (pre-existing key: %s)', async (preExisting) => {
    const tenant = await seedTenant();
    const otherTenant = await seedTenant();
    await verifyInvitationMigrationLifecycle({ db, migration, compatibility, tenant, otherTenant, preExisting });
  });

  it('repairs the required normalized schema when the original migration is already recorded', async () => {
    const tenant = await seedTenant();
    const otherTenant = await seedTenant();
    await addPreExistingNormalizedSchema(db);
    await expect(seedLegacyInvitation(tenant, 'Before.Repair@Example.test')).rejects.toMatchObject({ code: '23502' });
    await compatibility.up(db);
    await verifyInvitationWriters(db, tenant, otherTenant, 'Forward repair', true);
    await expectRequiredColumn();
  });

  it('finishes a partially applied backfill and is safe to rerun', async () => {
    await resetInvitationSchemaToOriginal();
    await resetInvitationRows();
    const tenant = await seedTenant();
    const completedId = await seedLegacyInvitation(tenant, 'Partial.Done@Example.test');
    const pendingId = await seedLegacyInvitation(tenant, 'Partial.Pending@Example.test');
    await db.schema.alterTable('user_invitations', (table) => table.text('email_normalized').nullable());
    await db('user_invitations').where({ tenant, invitation_id: completedId })
      .update({ email_normalized: 'partial.done@example.test' });

    await migration.up(db);
    await migration.up(db);

    expect((await db('user_invitations').where({ tenant, invitation_id: completedId }).first()).email_normalized)
      .toBe('partial.done@example.test');
    expect((await db('user_invitations').where({ tenant, invitation_id: pendingId }).first()).email_normalized)
      .toBe('partial.pending@example.test');
    await expectRequiredColumn();
  });

  it('denies completion of an unexpired pre-upgrade Admin invitation from an invite-only Project Manager', async () => {
    const tenant = await seedTenant();
    const { userId, adminRole } = await seedAuthority(tenant, true);
    const email = 'unauthorized@example.test';
    const { token } = await seedGrant(tenant, email, adminRole.role_id, userId);
    await migration.up(db);

    await expectDenied(tenant, email, token);
  });

  it('denies an unattributable historical resend and accepts an authorized replacement sent with an uppercase role UUID', async () => {
    const tenant = await seedTenant();
    const { userId: inviteOnlyId, adminRole, replacementRole } = await seedAuthority(tenant, true);
    const administratorId = randomUUID();
    await db('users').insert({
      tenant, user_id: administratorId, username: administratorId,
      email: `${administratorId}@example.test`, user_type: 'internal', is_inactive: false,
      hashed_password: 'unused-fixture-hash',
    });
    await db('user_roles').insert({ tenant, user_id: administratorId, role_id: adminRole.role_id });
    const email = 'historical-resend@example.test';
    const legacy = await seedGrant(tenant, email, replacementRole.role_id, administratorId);

    expect(context.actorId).toBe(inviteOnlyId);
    // Persist the fields updated by the pre-upgrade resend in af4addb85364.
    // Its token and metadata survived the role change.
    await db('user_invitations').where({ tenant, invitation_id: legacy.invitation_id }).update({
      first_name: 'Resent', last_name: 'Invite', role_id: adminRole.role_id,
      expires_at: db.raw("now() + interval '24 hours'"),
    });
    expect(await db('user_invitations').where({ tenant, invitation_id: legacy.invitation_id }).first())
      .toMatchObject({ role_id: adminRole.role_id, metadata: { created_by: administratorId } });
    await migration.up(db);

    await expectDenied(tenant, email, legacy.token);

    context.actorId = administratorId;
    const replacement = await resend(email, replacementRole.role_id.toUpperCase());
    expect(replacement).toMatchObject({ success: true });
    expect((await verifyUserInvitationToken(legacy.token)).success).toBe(false);
    const accepted = await completeUserInvitationSetup(deliveredToken(), password);
    expect.soft(accepted).toMatchObject({ success: true });
    expect(await db('user_invitations').where({ tenant, invitation_id: replacement.invitationId }).first())
      .toMatchObject({
        role_id: replacementRole.role_id,
        metadata: { role_grant: { granted_by: administratorId, role_id: replacementRole.role_id } },
      });
    expect(await db('user_roles').where({ tenant, user_id: accepted.userId }).pluck('role_id'))
      .toEqual([replacementRole.role_id]);
  });

  it('denies a role outside the inviter’s current permission subset even with user create and update', async () => {
    const tenant = await seedTenant();
    const { replacementRole, elevated } = await seedAuthority(tenant);
    const email = 'expanded-role@example.test';
    await migration.up(db);
    expect(await resend(email, replacementRole.role_id)).toMatchObject({ success: true });
    const token = deliveredToken();
    await db('role_permissions').insert({ tenant, role_id: replacementRole.role_id, permission_id: elevated.permission_id });

    await expectDenied(tenant, email, token);
  });

  it.each(['missing', 'other tenant', 'inactive', 'revoked', 'changed role'])('denies a newly issued invitation after %s grant data or authority', async (kind) => {
    const otherAuthority = kind === 'other tenant' ? await seedAuthority(await seedTenant()) : undefined;
    const tenant = await seedTenant();
    const { userId, inviterRole, replacementRole, update } = await seedAuthority(tenant);
    const email = 'unverifiable@example.test';
    await migration.up(db);
    expect(await resend(email, replacementRole.role_id)).toMatchObject({ success: true });
    const token = deliveredToken();
    const row = db('user_invitations').where({ tenant, token });
    if (kind === 'missing') await row.update({ metadata: {} });
    if (otherAuthority) await row.update({ metadata: { role_grant: {
      granted_by: otherAuthority.userId, role_id: replacementRole.role_id,
    } } });
    if (kind === 'inactive') await db('users').where({ tenant, user_id: userId }).update({ is_inactive: true });
    if (kind === 'revoked') {
      await db('role_permissions').where({ tenant, role_id: inviterRole.role_id, permission_id: update.permission_id }).del();
    }
    if (kind === 'changed role') await row.update({ role_id: inviterRole.role_id });
    await expectDenied(tenant, email, token);
  });

  it('ignores caller-supplied provisioning and grant metadata and accepts an authorized new invitation', async () => {
    const tenant = await seedTenant();
    const { userId, replacementRole, adminRole, inviterRole, update } = await seedAuthority(tenant);
    const email = 'authorized@example.test';
    await migration.up(db);
    const params = {
      email: '  Authorized@Example.test  ', firstName: 'Authorized', lastName: 'Invite', roleId: replacementRole.role_id,
      metadata: { co_managed_initial_admin: true, role_grant: { granted_by: randomUUID(), role_id: adminRole.role_id } },
    };
    expect(await sendUserInvitation(params)).toMatchObject({ success: true });
    const token = deliveredToken();
    const invitation = await db('user_invitations').where({ tenant, token }).first('metadata');
    expect(invitation.metadata.co_managed_initial_admin).toBeUndefined();
    expect(invitation.metadata.role_grant).toEqual({ granted_by: userId, role_id: replacementRole.role_id });

    // A marker alone cannot stand in for the pending sponsor operation, even
    // if it is present in a stored ordinary invitation.
    await db('user_invitations').where({ tenant, token }).update({
      metadata: { ...invitation.metadata, co_managed_initial_admin: true },
    });
    const updateGrant = { tenant, role_id: inviterRole.role_id, permission_id: update.permission_id };
    await db('role_permissions').where(updateGrant).del();
    await expectDenied(tenant, email, token);
    await db('role_permissions').insert(updateGrant);

    const result = await completeUserInvitationSetup(token, password);
    expect(result).toMatchObject({ success: true, username: email });
    const user = await authenticateUser(email, password, 'internal', { tenantId: tenant });
    expect(user?.user_id).toBe(result.userId);
    expect(await db('user_roles').where({ tenant, user_id: result.userId }).pluck('role_id'))
      .toEqual([replacementRole.role_id]);
    expect((await verifyUserInvitationToken(token)).success).toBe(false);
  });

  it('rotates a migrated mixed-case invitation and grants only the authorized replacement role', async () => {
    const otherTenant = await seedTenant();
    const other = await seedAuthority(otherTenant);
    const legacyAddress = '  Mixed.User@Example.test  ';
    const email = legacyAddress.trim().toLowerCase();
    const sibling = await seedGrant(otherTenant, legacyAddress, other.replacementRole.role_id, other.userId);
    const tenant = await seedTenant();
    const { userId, adminRole, replacementRole } = await seedAuthority(tenant);
    const { userId: legacyInviter } = await seedAuthority(await seedTenant(), true);
    const legacy = await seedGrant(tenant, legacyAddress, adminRole.role_id, legacyInviter);
    context.tenant = tenant;
    context.actorId = userId;
    await migration.up(db);

    expect(await db('user_invitations').where({ tenant, invitation_id: legacy.invitation_id }).first())
      .toMatchObject({ email: legacyAddress, email_normalized: email });
    const result = await resend('  mIXED.user@EXAMPLE.TEST  ', replacementRole.role_id);
    expect(result.success).toBe(true);
    expect(await activeInvitations(tenant, email).select('invitation_id', 'role_id')).toEqual([
      { invitation_id: result.invitationId, role_id: replacementRole.role_id },
    ]);
    expect(deliveredToken() === legacy.token).toBe(false);
    expect(await completeUserInvitationSetup(legacy.token, password))
      .toMatchObject({ success: false, errorCode: 'INVALID_OR_EXPIRED_TOKEN' });
    expect(await db('users').where({ tenant, email }).first('user_id')).toBeUndefined();

    const accepted = await completeUserInvitationSetup(deliveredToken(), password);
    expect(accepted.success).toBe(true);
    const loggedIn = await authenticateUser(email, password, 'internal', { tenantId: tenant });
    expect(loggedIn?.user_id).toBe(accepted.userId);
    expect(await db('user_roles').where({ tenant, user_id: accepted.userId }).pluck('role_id'))
      .toEqual([replacementRole.role_id]);
    expect(await countPendingInvitationSeats(db, tenant)).toBe(0);
    expect((await verifyUserInvitationToken(sibling.token)).success).toBe(true);
    expect(await activeInvitations(otherTenant, email).pluck('role_id')).toEqual([other.replacementRole.role_id]);
  });

  it('resends a migrated whitespace invitation at full co-managed allocation and accepts it in the reserved seat', async () => {
    const email = 'customer.tech@example.test';
    const legacyAddress = '\t\u00a0Customer.Tech@Example.test\u00a0\t';
    const otherTenant = await seedTenant();
    const other = await seedAuthority(otherTenant);
    await db('users').where({ tenant: otherTenant, user_id: other.userId }).update({ email });
    const sibling = await seedGrant(otherTenant, legacyAddress, other.replacementRole.role_id, other.userId);

    const tenant = await seedTenant();
    const { userId, adminRole, replacementRole } = await seedAuthority(tenant);
    await seedActiveAllocation(tenant, userId, 2);
    const legacy = await seedGrant(tenant, legacyAddress, adminRole.role_id, userId);
    await migration.up(db);

    expect(await db('user_invitations').where({ tenant, invitation_id: legacy.invitation_id }).first())
      .toMatchObject({ email: legacyAddress, email_normalized: email });
    expect(await countCommittedSeats(tenant)).toBe(2);
    expect(await resend('distinct@example.test', replacementRole.role_id))
      .toMatchObject({ success: false, errorCode: 'CO_MANAGED_SEAT_LIMIT' });

    const result = await resend(email, replacementRole.role_id);
    expect(result).toMatchObject({ success: true });
    expect(context.deliver).toHaveBeenCalledTimes(1);
    const token = deliveredToken();
    expect(token).not.toBe(legacy.token);
    expect(await activeInvitations(tenant, email).select('invitation_id', 'role_id')).toEqual([
      { invitation_id: result.invitationId, role_id: replacementRole.role_id },
    ]);
    expect((await db('user_invitations').where({ tenant, invitation_id: legacy.invitation_id }).first()).metadata.revoked)
      .toBe(true);
    expect((await verifyUserInvitationToken(legacy.token)).success).toBe(false);
    expect(await countCommittedSeats(tenant)).toBe(2);

    const accepted = await completeUserInvitationSetup(token, password);
    expect(accepted).toMatchObject({ success: true });
    expect(await db('user_roles').where({ tenant, user_id: accepted.userId }).pluck('role_id'))
      .toEqual([replacementRole.role_id]);
    expect((await authenticateUser(email, password, 'internal', { tenantId: tenant }))?.user_id)
      .toBe(accepted.userId);
    expect(await countPendingInvitationSeats(db, tenant)).toBe(0);
    expect(await countCommittedSeats(tenant)).toBe(2);
    expect(await resend('distinct@example.test', replacementRole.role_id))
      .toMatchObject({ success: false, errorCode: 'CO_MANAGED_SEAT_LIMIT' });
    expect(context.deliver).toHaveBeenCalledTimes(1);
    expect(await activeInvitations(otherTenant, email).pluck('invitation_id')).toEqual([sibling.invitation_id]);
  });

  it('counts distinct normalized co-managed reservations and skips invitations for active technicians', async () => {
    const tenant = await seedTenant();
    const { userId, replacementRole } = await seedAuthority(tenant);
    await seedActiveAllocation(tenant, userId, 2);
    await seedGrant(tenant, `\t\u00a0${userId.toUpperCase()}@Example.test\u00a0\t`, replacementRole.role_id, userId);
    await seedGrant(tenant, '\t\u00a0Pending@Example.test\u00a0\t', replacementRole.role_id, userId);
    await seedGrant(tenant, ' pending@example.test ', replacementRole.role_id, userId);
    await migration.up(db);

    expect(await countCommittedSeats(tenant)).toBe(2);
  });

  it('releases the last reserved seat after a failed resend and invalidates both tokens', async () => {
    const tenant = await seedTenant();
    await db('tenants').where({ tenant }).update({ licensed_user_count: 2 });
    const { userId, adminRole, replacementRole } = await seedAuthority(tenant);
    const email = 'retry@example.test';
    const legacy = await seedGrant(tenant, 'Retry@Example.test', adminRole.role_id, userId);
    const duplicate = await seedGrant(tenant, '  RETRY@example.test ', adminRole.role_id, userId);
    await migration.up(db);
    expect(await countPendingInvitationSeats(db, tenant)).toBe(2);
    context.deliver.mockRejectedValueOnce(new Error('Fixture delivery failure'));

    expect(await resend(email, replacementRole.role_id)).toMatchObject({ success: false, errorCode: 'INVITATION_FAILED' });
    expect(context.deliver).toHaveBeenCalledTimes(1);
    for (const older of [legacy, duplicate]) {
      expect((await verifyUserInvitationToken(older.token)).success).toBe(false);
      const row = await db('user_invitations').where({ tenant, invitation_id: older.invitation_id }).first();
      expect(row.metadata.revoked).toBe(true);
      expect(row.used_at).not.toBeNull();
    }
    const replacement = deliveredToken();
    expect((await verifyUserInvitationToken(replacement)).success).toBe(false);
    expect(await db('user_invitations').where({ tenant, token: replacement }).first('invitation_id')).toBeUndefined();
    expect(await activeInvitations(tenant, email).pluck('role_id')).toEqual([]);
    expect(await countPendingInvitationSeats(db, tenant)).toBe(0);
    expect(await db('users').where({ tenant, email }).first('user_id')).toBeUndefined();
  });
});
