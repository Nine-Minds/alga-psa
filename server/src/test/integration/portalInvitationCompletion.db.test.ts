import { randomUUID } from 'node:crypto';
import type { Knex } from 'knex';
import { afterAll, afterEach, beforeAll, expect, it, vi } from 'vitest';
import { ContactModel } from '@alga-psa/shared/models/contactModel';
import { completePortalSetup } from '@alga-psa/portal-shared/actions/portalInvitationActions';
import { PortalInvitationService } from '@alga-psa/portal-shared/services/PortalInvitationService';
import { createTestDbConnection } from '../../../test-utils/dbConfig';
import { describeWithDb } from '../../../test-utils/requireDb';
import { createClient, createContact, createTenant, createUser } from '../../../test-utils/testDataFactory';

let db: Knex;

vi.mock('@alga-psa/db', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@alga-psa/db')>();
  return {
    ...actual,
    createTenantKnex: async () => ({ knex: db, tenant: actual.getTenantContext() }),
  };
});

const originalEmail = 'original@example.test';
const newEmail = 'replacement@example.test';
const password = 'new-test-password';
const invalidInvitation = { success: false, errorCode: 'INVALID_OR_EXPIRED_TOKEN' };

async function invite(tenant: string, contactId: string, email = originalEmail) {
  const token = randomUUID();
  await db('portal_invitations').insert({
    tenant, contact_id: contactId, token, email,
    expires_at: db.raw("now() + interval '1 day'"),
  });
  return token;
}

async function fixture({ existingUser = false, portalRole = true } = {}) {
  const tenant = await createTenant(db);
  const clientId = await createClient(db, tenant);
  const contactId = await createContact(db, tenant, clientId, { email: originalEmail });
  if (portalRole) {
    await db('roles').insert({ tenant, role_id: randomUUID(), role_name: 'User', client: true, msp: false });
  }
  if (existingUser) {
    await createUser(db, tenant, {
      contact_id: contactId, user_type: 'client', email: originalEmail, hashed_password: 'previous-hash',
    });
  }
  return {
    tenant,
    clientId,
    contactId,
    users: () => db('users').where({ tenant, contact_id: contactId }),
    update: (input: Parameters<typeof ContactModel.updateContact>[1]) =>
      db.transaction((trx) => ContactModel.updateContact(contactId, input, tenant, trx)),
  };
}

function invitation(token: string) {
  return db('portal_invitations').where({ token }).first();
}

// Keep preliminary verification real and gate only the handoff from it to completion.
function pauseAfterVerification(count: number) {
  const verify = PortalInvitationService.verifyToken.bind(PortalInvitationService);
  let arrived = 0;
  let signal!: () => void;
  let release!: () => void;
  const ready = new Promise<void>((resolve) => { signal = resolve; });
  const resume = new Promise<void>((resolve) => { release = resolve; });
  vi.spyOn(PortalInvitationService, 'verifyToken').mockImplementation(async (token) => {
    const result = await verify(token);
    arrived += 1;
    if (arrived === count) signal();
    await resume;
    return result;
  });
  return { ready, release };
}

const describeDb = await describeWithDb();

describeDb('portal invitation completion', () => {
  beforeAll(async () => {
    db = await createTestDbConnection({ recreate: false });
  });
  afterEach(() => vi.restoreAllMocks());
  afterAll(async () => { await db?.destroy(); });

  it.each([false, true])('rejects an invitation issued to a removed address (existing user: %s)', async (existingUser) => {
    const contact = await fixture({ existingUser });
    const token = await invite(contact.tenant, contact.contactId);
    const before = await contact.users();

    await contact.update({ email: newEmail });

    await expect(completePortalSetup(token, password)).resolves.toMatchObject(invalidInvitation);
    expect(await contact.users()).toEqual(before);
    expect(await invitation(token)).toMatchObject({ metadata: { revoked: true, revoked_reason: 'email_changed' } });
  });

  it.each([false, true])('rechecks the address after preliminary verification (existing user: %s)', async (existingUser) => {
    const contact = await fixture({ existingUser });
    const token = await invite(contact.tenant, contact.contactId);
    const before = await contact.users();
    const gate = pauseAfterVerification(1);
    const completion = completePortalSetup(token, password);
    try {
      await gate.ready;
      // Isolate the completion check from revocation using a direct contact write.
      await db('contacts').where({ tenant: contact.tenant, contact_name_id: contact.contactId }).update({ email: newEmail });
    } finally {
      gate.release();
    }

    await expect(completion).resolves.toMatchObject(invalidInvitation);
    expect(await contact.users()).toEqual(before);
    expect(await invitation(token)).toMatchObject({ used_at: null });
  });

  it('waits for an in-flight contact edit before authorizing completion', async () => {
    const contact = await fixture({ existingUser: true });
    const token = await invite(contact.tenant, contact.contactId);
    const before = await contact.users();
    const gate = pauseAfterVerification(1);
    const completion = completePortalSetup(token, password);
    await gate.ready;

    try {
      await db.transaction(async (trx) => {
        const { rows: [{ pid }] } = await trx.raw('select pg_backend_pid() as pid');
        await trx('contacts').where({ tenant: contact.tenant, contact_name_id: contact.contactId }).update({ email: newEmail });
        gate.release();

        // Keep the edit uncommitted until Postgres reports that the other
        // connection has reached the contact lock.
        const deadline = Date.now() + 5_000;
        while (Date.now() < deadline) {
          const { rows } = await db.raw(
            'select pid from pg_stat_activity where ? = any(pg_blocking_pids(pid))',
            [pid]
          );
          if (rows.length > 0) return;
          await new Promise((resolve) => setTimeout(resolve, 20));
        }
        throw new Error('Completion did not wait for the contact edit');
      });
    } finally {
      gate.release();
      await completion;
    }

    await expect(completion).resolves.toMatchObject(invalidInvitation);
    expect(await contact.users()).toEqual(before);
  });

  it('allows only one of two completions that both passed preliminary verification', async () => {
    const contact = await fixture({ existingUser: true });
    const token = await invite(contact.tenant, contact.contactId);
    const gate = pauseAfterVerification(2);
    const attempts = [
      completePortalSetup(token, password),
      completePortalSetup(token, 'other-test-password'),
    ];
    try {
      await gate.ready;
    } finally {
      gate.release();
    }

    const results = await Promise.all(attempts);
    expect(results.filter((result) => result.success)).toHaveLength(1);
    expect(results.filter((result) => !result.success)).toEqual([expect.objectContaining(invalidInvitation)]);
    expect(await invitation(token)).toMatchObject({ used_at: expect.any(Date) });
  });

  it('rolls back the account and leaves the invitation available if role assignment fails', async () => {
    const contact = await fixture({ portalRole: false });
    const token = await invite(contact.tenant, contact.contactId);

    await expect(completePortalSetup(token, password)).resolves.toMatchObject({
      success: false, errorCode: 'CREATE_USER_FAILED',
    });
    expect(await contact.users()).toEqual([]);
    expect(await invitation(token)).toMatchObject({ used_at: null });

    await db('roles').insert({ tenant: contact.tenant, role_id: randomUUID(), role_name: 'User', client: true, msp: false });
    await expect(completePortalSetup(token, password)).resolves.toMatchObject({ success: true });
  });

  it.each([false, true])('rolls back account changes and consumption if completion fails at consumption (existing user: %s)', async (existingUser) => {
    const contact = await fixture({ existingUser });
    const token = await invite(contact.tenant, contact.contactId);
    const before = await contact.users();
    const consume = PortalInvitationService.markTokenAsUsed.bind(PortalInvitationService);
    const failConsumption = vi.spyOn(PortalInvitationService, 'markTokenAsUsed').mockImplementationOnce(async (...args) => {
      expect(await consume(...args)).toBe(true);
      return false;
    });

    await expect(completePortalSetup(token, password)).resolves.toMatchObject(invalidInvitation);
    expect(await contact.users()).toEqual(before);
    expect(await invitation(token)).toMatchObject({ used_at: null });

    failConsumption.mockRestore();
    await expect(completePortalSetup(token, password)).resolves.toMatchObject({ success: true });
  });

  it('rolls back revocation with a failed contact edit', async () => {
    const contact = await fixture();
    const token = await invite(contact.tenant, contact.contactId);
    await expect(db.transaction(async (trx) => {
      await ContactModel.updateContact(contact.contactId, { email: newEmail }, contact.tenant, trx);
      expect(await trx('portal_invitations').where({ tenant: contact.tenant, token }).first()).toMatchObject({
        used_at: expect.any(Date),
      });
      throw new Error('Abort contact update');
    })).rejects.toThrow('Abort contact update');

    expect(await invitation(token)).toMatchObject({ used_at: null });
    await expect(completePortalSetup(token, password)).resolves.toMatchObject({ success: true });
  });

  it('revokes only pending invitations for removed addresses in the updated contact', async () => {
    const contact = await fixture();
    const otherTenant = await createTenant(db);
    const otherClient = await createClient(db, otherTenant);
    await db('contacts').insert({
      tenant: otherTenant, client_id: otherClient, contact_name_id: contact.contactId,
      full_name: 'Same ID in another tenant', email: originalEmail,
    });
    const otherContact = await createContact(db, contact.tenant, contact.clientId);
    const keptEmail = 'kept@example.test';
    const alias = 'removed-alias@example.test';
    const additional = (email_address: string) => ({ email_address, canonical_type: 'other' as const });
    await contact.update({ additional_email_addresses: [additional(keptEmail), additional(alias)] });

    const removedTokens = await Promise.all([
      invite(contact.tenant, contact.contactId, ' ORIGINAL@EXAMPLE.TEST '),
      invite(contact.tenant, contact.contactId, alias),
    ]);
    const expired = await invite(contact.tenant, contact.contactId);
    await db('portal_invitations').where({ token: expired }).update({ expires_at: db.raw("now() - interval '1 day'") });
    const preservedTokens = await Promise.all([
      invite(contact.tenant, contact.contactId, keptEmail),
      invite(contact.tenant, otherContact),
      invite(otherTenant, contact.contactId),
    ]);

    await contact.update({ email: newEmail, additional_email_addresses: [additional(keptEmail)] });

    for (const token of removedTokens) {
      expect(await invitation(token)).toMatchObject({
        used_at: expect.any(Date),
        metadata: { revoked: true, revoked_reason: 'email_changed' },
      });
    }
    for (const token of [...preservedTokens, expired]) {
      expect(await invitation(token)).toMatchObject({ used_at: null });
    }
    await expect(completePortalSetup(preservedTokens[0], password)).resolves.toMatchObject({ success: true });
  });

  it.each([false, true])('accepts an unchanged normalized address (existing user: %s)', async (existingUser) => {
    const contact = await fixture({ existingUser });
    const token = await invite(contact.tenant, contact.contactId, ' ORIGINAL@EXAMPLE.TEST ');
    const previousHash = (await contact.users().first())?.hashed_password;
    await contact.update({ email: 'Original@Example.Test' });
    expect(await invitation(token)).toMatchObject({ used_at: null });

    await expect(completePortalSetup(token, password)).resolves.toMatchObject({ success: true });
    const user = await contact.users().first();
    expect(user?.hashed_password).toEqual(expect.any(String));
    expect(user?.hashed_password).not.toBe(previousHash);
    expect(await invitation(token)).toMatchObject({ used_at: expect.any(Date) });
  });
});
