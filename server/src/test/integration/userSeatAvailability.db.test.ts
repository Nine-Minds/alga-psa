import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Knex } from 'knex';
import { randomUUID } from 'node:crypto';
import { createTestDbConnection } from '../../../test-utils/dbConfig';
import {
  checkInternalUserLicenseLimit,
  countPendingInvitationSeats,
  readInternalUserSeatAvailability,
} from '../../../../packages/users/src/lib/internalUserLicenseGuard';

// What the Users screen is told about free seats is read through the same checks
// that refuse a creation and an invitation send, so the two cannot disagree:
// a pending invitation holds a seat, an expired or revoked one does not.

let db: Knex;

beforeAll(async () => {
  db = await createTestDbConnection({ runSeeds: false });
}, 600_000);

afterAll(async () => {
  await db?.destroy();
});

async function seedTenant(limit: number | null): Promise<string> {
  const tenant = randomUUID();
  await db('tenants').insert({
    tenant, client_name: 'Seats', email: `${tenant}@example.test`,
    product_code: 'psa', licensed_user_count: limit, plan: 'pro',
  });
  return tenant;
}

const seedUser = (tenant: string) => db('users').insert({
  tenant, user_id: randomUUID(), username: `${randomUUID()}@example.test`, email: `${randomUUID()}@example.test`,
  first_name: 'T', last_name: 'U', user_type: 'internal', hashed_password: 'unused', is_inactive: false,
});

type InvitationState = 'pending' | 'expired' | 'revoked';
async function seedInvitation(tenant: string, state: InvitationState, email = `${randomUUID()}@example.test`) {
  const role = await db('roles').where({ tenant }).first('role_id') ?? (await db('roles').insert({
    tenant, role_id: randomUUID(), role_name: 'Technician', msp: true, client: false,
  }).returning('role_id'))[0];
  const day = 24 * 60 * 60 * 1000;
  await db('user_invitations').insert({
    tenant, email, email_normalized: email, first_name: 'I', last_name: 'N', role_id: role.role_id,
    token: randomUUID(),
    expires_at: new Date(Date.now() + (state === 'expired' ? -day : day)),
    used_at: state === 'revoked' ? new Date() : null,
    metadata: state === 'revoked' ? { revoked: true } : {},
  });
}

const read = (tenant: string) => db.transaction((trx) => readInternalUserSeatAvailability(trx, tenant));

/** The refusal sendUserInvitation gets for a new invitee, read as it reads it. */
const inviteRefusal = (tenant: string) => db.transaction(async (trx) => {
  const reservedSeats = await countPendingInvitationSeats(trx, tenant, { excludeEmail: `${randomUUID()}@example.test` });
  const result = await checkInternalUserLicenseLimit(trx, tenant, { reservedSeats, deferCoManaged: true });
  return result.ok === false ? result.code : null;
});

describe('readInternalUserSeatAvailability', () => {
  it('counts pending invitations, not expired or revoked ones, as the invitation refusal does', async () => {
    const tenant = await seedTenant(3);
    await seedUser(tenant);
    await seedUser(tenant);
    await seedInvitation(tenant, 'pending');
    await seedInvitation(tenant, 'expired');
    await seedInvitation(tenant, 'revoked');

    const seats = await read(tenant);
    expect(seats).toEqual({ createRefusal: null, inviteRefusal: 'LICENSE_LIMIT_REACHED', pendingInvitations: 1 });
    expect(await inviteRefusal(tenant)).toBe(seats.inviteRefusal);
  });

  it('opens invitations again once the seat is free', async () => {
    const tenant = await seedTenant(3);
    await seedUser(tenant);
    await seedUser(tenant);
    await seedInvitation(tenant, 'expired');
    await seedInvitation(tenant, 'revoked');

    const seats = await read(tenant);
    expect(seats).toEqual({ createRefusal: null, inviteRefusal: null, pendingInvitations: 0 });
    expect(await inviteRefusal(tenant)).toBeNull();
  });

  it('refuses creation too once users fill the limit', async () => {
    const tenant = await seedTenant(2);
    await seedUser(tenant);
    await seedUser(tenant);
    expect(await read(tenant)).toEqual({
      createRefusal: 'LICENSE_LIMIT_REACHED', inviteRefusal: 'LICENSE_LIMIT_REACHED', pendingInvitations: 0,
    });
  });

  it('never refuses a tenant without a seat limit', async () => {
    const tenant = await seedTenant(null);
    await seedUser(tenant);
    await seedInvitation(tenant, 'pending');
    expect(await read(tenant)).toEqual({ createRefusal: null, inviteRefusal: null, pendingInvitations: 1 });
  });
});
