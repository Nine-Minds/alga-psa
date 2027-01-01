import { randomUUID } from 'node:crypto';
import type { Knex } from 'knex';
import { afterAll, afterEach, beforeAll, expect, it, vi } from 'vitest';
import { ContactModel } from '@alga-psa/shared/models/contactModel';
import { getTenantContext, runWithTenant } from '@alga-psa/db';
import { sendPortalInvitationEmail } from '@alga-psa/email';
import {
  completePortalSetup, getPortalInvitations, getPortalInvitationStatesForClient,
  sendBulkPortalInvitations, sendPortalInvitation, verifyPortalToken,
} from '@alga-psa/portal-shared/actions/portalInvitationActions';
import { PortalInvitationService } from '../../../../packages/portal-shared/src/services/PortalInvitationService';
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

// Inject staff identity and email delivery while exercising the real invitation
// actions and all of their PostgreSQL reads, writes and transactions.
vi.mock('@alga-psa/auth', async (importOriginal) => ({
  ...await importOriginal<typeof import('@alga-psa/auth')>(),
  withAuth: (fn: (...args: any[]) => unknown) => (...args: unknown[]) =>
    fn({ user_id: '00000000-0000-4000-8000-000000000001', user_type: 'internal' }, { tenant: getTenantContext() }, ...args),
  hasPermission: async () => true,
  checkPortalInvitationLimit: async () => ({ success: true }),
}));

vi.mock('@alga-psa/user-composition/actions', async (importOriginal) => ({
  ...await importOriginal<typeof import('@alga-psa/user-composition/actions')>(),
  getCurrentUser: async () => ({ user_id: 'test-staff' }),
}));

vi.mock('@alga-psa/authorization/clientScopeAuthorization', () => ({
  createClientScopeContext: async () => ({
    narrowing: async () => ({ apply: () => undefined }),
    permits: async () => true,
  }),
}));

vi.mock('@alga-psa/email', async (importOriginal) => ({
  ...await importOriginal<typeof import('@alga-psa/email')>(),
  TenantEmailService: { getInstance: () => ({ isConfigured: async () => true }) },
  sendPortalInvitationEmail: vi.fn(),
}));

vi.mock('@alga-psa/tenancy/server', async (importOriginal) => ({
  ...await importOriginal<typeof import('@alga-psa/tenancy/server')>(),
  getTenantPortalBaseUrl: async () => 'https://portal.example.test',
  resolveTenantAppBase: async () => ({ source: 'tenant' }),
}));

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
  afterEach(() => {
    vi.restoreAllMocks();
    vi.clearAllMocks();
  });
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

  it.each([false, true])('refuses the former main email retained as additional (existing account: %s)', async (existingUser) => {
    const contact = await fixture({ existingUser });
    const token = await invite(contact.tenant, contact.contactId, originalEmail);
    const before = await contact.users();
    expect(before).toHaveLength(existingUser ? 1 : 0);
    await expect(verifyPortalToken(token)).resolves.toMatchObject({ success: true, contact: { email: originalEmail } });

    const edited = await contact.update({
      email: newEmail,
      additional_email_addresses: [{ email_address: originalEmail, canonical_type: 'other' }],
    });
    expect(edited.email).toBe(newEmail);
    expect(edited.additional_email_addresses).toEqual(expect.arrayContaining([
      expect.objectContaining({ email_address: originalEmail }),
    ]));
    await expect(verifyPortalToken(token)).resolves.toMatchObject(invalidInvitation);
    await expect(completePortalSetup(token, password)).resolves.toMatchObject(invalidInvitation);
    expect(await contact.users()).toEqual(before);
    expect(await invitation(token)).toMatchObject({
      email: originalEmail,
      used_at: expect.any(Date),
      metadata: { revoked: true, revoked_reason: 'email_changed' },
    });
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

  it.each([false, true])('waits for an in-flight contact edit that keeps the former main email (existing account: %s)', async (existingUser) => {
    const contact = await fixture({ existingUser });
    const token = await invite(contact.tenant, contact.contactId);
    const before = await contact.users();
    expect(before).toHaveLength(existingUser ? 1 : 0);
    const gate = pauseAfterVerification(1);
    const completion = completePortalSetup(token, password);
    await gate.ready;

    try {
      await db.transaction(async (trx) => {
        const { rows: [{ pid }] } = await trx.raw('select pg_backend_pid() as pid');
        await trx('contacts').where({ tenant: contact.tenant, contact_name_id: contact.contactId }).update({ email: newEmail });
        await trx('contact_additional_email_addresses').insert({
          tenant: contact.tenant,
          contact_name_id: contact.contactId,
          email_address: originalEmail,
          canonical_type: 'other',
        });
        gate.release();

        // Keep the edit uncommitted until Postgres reports that the other
        // connection has reached the contact lock.
        const deadline = Date.now() + 5_000;
        while (Date.now() < deadline) {
          const { rows } = await db.raw(
            'select pid from pg_stat_activity where ? = any(pg_blocking_pids(pid)) and query ilike ?',
            [pid, '%contacts%for update%']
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
    expect(await invitation(token)).toMatchObject({ used_at: null });
  });

  it('resends an expired invitation to the current main email and completes only with the new link', async () => {
    const contact = await fixture();
    const { tenant, contactId, clientId } = contact;
    await db('tenant_companies').insert({ tenant, client_id: clientId, is_default: true });

    await runWithTenant(tenant, async () => {
      const original = await sendPortalInvitation(contactId);
      expect(original).toMatchObject({ success: true });
      const originalRow = await db('portal_invitations').where({ tenant, invitation_id: original.invitationId }).first();
      expect(originalRow.email).toBe(originalEmail);
      expect(sendPortalInvitationEmail).toHaveBeenLastCalledWith(expect.objectContaining({ email: originalEmail }));

      await contact.update({
        email: newEmail,
        additional_email_addresses: [{ email_address: originalEmail, canonical_type: 'other' }],
      });
      await expect(getPortalInvitationStatesForClient(clientId)).resolves.toMatchObject([
        { contactId, state: 'expired' },
      ]);
      await expect(getPortalInvitations(contactId)).resolves.toMatchObject([
        { email: originalEmail, status: 'expired', unusable_reason: 'email_changed' },
      ]);

      const resend = await sendBulkPortalInvitations({ clientId, invitationStates: ['expired'] });
      expect(resend).toMatchObject({ success: true, sent: 1 });
      expect(sendPortalInvitationEmail).toHaveBeenCalledTimes(2);
      expect(sendPortalInvitationEmail).toHaveBeenLastCalledWith(expect.objectContaining({ email: newEmail }));
      const outbound = vi.mocked(sendPortalInvitationEmail).mock.lastCall![0];
      const newToken = new URL(outbound.portalLink).searchParams.get('token')!;
      expect(newToken).not.toBe(originalRow.token);
      expect(await invitation(newToken)).toMatchObject({ email: newEmail, used_at: null });

      await expect(completePortalSetup(originalRow.token, password)).resolves.toMatchObject(invalidInvitation);
      expect(await contact.users()).toEqual([]);
      await expect(completePortalSetup(newToken, password)).resolves.toMatchObject({ success: true });
      expect(await contact.users()).toMatchObject([{ email: newEmail }]);
      await expect(completePortalSetup(originalRow.token, password)).resolves.toMatchObject(invalidInvitation);
    });
  });

  it('agrees on legacy invitation eligibility across setup, the contact list and Portal tab', async () => {
    const { tenant, contactId, clientId, update } = await fixture();
    await update({
      email: newEmail,
      additional_email_addresses: [{ email_address: originalEmail, canonical_type: 'other' }],
    });
    const token = await invite(tenant, contactId, '\tOriginal@Example.Test ');
    await runWithTenant(tenant, async () => {
      await expect(verifyPortalToken(token)).resolves.toMatchObject(invalidInvitation);
      await expect(getPortalInvitationStatesForClient(clientId)).resolves.toMatchObject([
        { contactId, state: 'expired' },
      ]);
      await expect(getPortalInvitations(contactId)).resolves.toMatchObject([{ status: 'expired' }]);

      const currentToken = await invite(tenant, contactId, '\tReplacement@Example.Test ');
      await expect(verifyPortalToken(currentToken)).resolves.toMatchObject({ success: true });
      await expect(getPortalInvitationStatesForClient(clientId)).resolves.toMatchObject([
        { contactId, state: 'pending' },
      ]);
      await expect(getPortalInvitations(contactId)).resolves.toMatchObject([{ status: 'pending' }, { status: 'revoked' }]);
    });
  });

  it('keeps a main-email invitation usable after adding and removing an unrelated address', async () => {
    const contact = await fixture();
    const token = await invite(contact.tenant, contact.contactId);

    await contact.update({
      additional_email_addresses: [{ email_address: 'other@example.test', canonical_type: 'other' }],
    });
    await expect(PortalInvitationService.verifyToken(token)).resolves.toMatchObject({ valid: true });

    await contact.update({ additional_email_addresses: [] });
    expect(await invitation(token)).toMatchObject({ used_at: null });
    await expect(completePortalSetup(token, password)).resolves.toMatchObject({ success: true });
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

  it('revokes only pending invitations that differ from the updated contact’s main email', async () => {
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
      invite(contact.tenant, contact.contactId, keptEmail),
    ]);
    const expired = await invite(contact.tenant, contact.contactId);
    await db('portal_invitations').where({ token: expired }).update({ expires_at: db.raw("now() - interval '1 day'") });
    const preservedTokens = await Promise.all([
      invite(contact.tenant, contact.contactId, newEmail),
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
    await contact.update({ email: ' \tOriginal@Example.Test  ' });
    expect(await invitation(token)).toMatchObject({ used_at: null });

    await expect(completePortalSetup(token, password)).resolves.toMatchObject({ success: true });
    const user = await contact.users().first();
    expect(user?.hashed_password).toEqual(expect.any(String));
    expect(user?.hashed_password).not.toBe(previousHash);
    expect(await invitation(token)).toMatchObject({ used_at: expect.any(Date) });
  });
});
