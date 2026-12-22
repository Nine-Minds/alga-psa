// What later syncs do to a contact an operator linked across clients ("link anyway").
// Runs the real sync engine, queue service and portal provisioning against the wired
// dev PostgreSQL inside a transaction that is always rolled back; it never resets the DB.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import dotenv from 'dotenv';
import knex, { type Knex } from 'knex';

const state = vi.hoisted(() => ({ trx: null as unknown as Knex.Transaction, tenant: '' }));
const repoRoot = existsSync(resolve(process.cwd(), 'server')) ? process.cwd() : resolve(process.cwd(), '../..');
vi.mock('@/lib/db', () => ({ createTenantKnex: async () => ({ knex: state.trx }), runWithTenant: async (_tenant: string, fn: () => Promise<unknown>) => fn() }));
vi.mock('@ee/lib/db', () => ({ createTenantKnex: async () => ({ knex: state.trx }), runWithTenant: async (_tenant: string, fn: () => Promise<unknown>) => fn() }));

import { executeEntraSync } from '@ee/lib/integrations/entra/sync/syncEngine';
import { resolveEntraQueueLinkAnyway } from '@ee/lib/integrations/entra/reconciliationQueueService';

function adminPassword(): string {
  const configured = process.env.DB_PASSWORD_ADMIN;
  const secretPath = configured?.startsWith('/run/secrets/')
    ? resolve(repoRoot, 'secrets', configured.split('/').at(-1)!)
    : configured;
  for (const candidate of [resolve(repoRoot, 'secrets/postgres_password'), secretPath?.startsWith('/') ? secretPath : undefined].filter(Boolean) as string[]) {
    try { return readFileSync(candidate, 'utf8').trim(); } catch { /* next candidate */ }
  }
  if (configured && !configured.startsWith('/')) return configured;
  throw new Error('PostgreSQL admin password is not configured in server/.env or a local secret file.');
}

describe('Entra "link anyway": the synced client never acts on a contact at another client', () => {
  let db: Knex;
  let entraTenantId: string;
  let syncedClientId: string;
  let otherClientId: string;
  let ownerContactId: string;

  const fieldSyncConfig = { displayName: true, phone: true, jobTitle: true, markInactiveWhenDisabled: true };
  const portalEntitlement = { provisioningMode: 'built_in' as const, groupId: 'portal-group', membershipMode: 'transitive' as const, defaultRoleName: 'User' };

  function entraUser(objectId: string, email: string, extra: Record<string, unknown> = {}): any {
    return {
      entraTenantId, entraObjectId: objectId, userPrincipalName: email, email,
      displayName: 'Ben Dixon (from Entra)', givenName: 'Ben', surname: 'Dixon', accountEnabled: true,
      userType: 'Member', jobTitle: 'Directory title', mobilePhone: '+1 555 0100', businessPhones: ['+1 555 0199'],
      clientPortalEntitlement: { groupId: 'portal-group', membershipMode: 'transitive', isMember: true },
      raw: {}, ...extra,
    };
  }

  async function ownerContact() {
    return state.trx('contacts').where({ tenant: state.tenant, contact_name_id: ownerContactId })
      .first(['full_name', 'role', 'client_id', 'is_inactive', 'entra_object_id', 'entra_sync_status_reason']);
  }
  async function ownerPhones() {
    return state.trx('contact_phone_numbers').where({ tenant: state.tenant, contact_name_id: ownerContactId }).pluck('phone_number');
  }
  async function portalUsersFor(contactId: string) {
    return state.trx('users').where({ tenant: state.tenant, user_type: 'client', contact_id: contactId }).select(['user_id', 'is_inactive']);
  }

  beforeAll(async () => {
    dotenv.config({ path: resolve(repoRoot, 'server/.env') });
    dotenv.config({ path: resolve(repoRoot, 'server/.env.local') });
    db = knex({ client: 'pg', connection: {
      host: process.env.DB_HOST || '127.0.0.1', port: Number(process.env.DB_PORT || 5472),
      database: process.env.TEST_DB_NAME || process.env.DB_NAME || 'server',
      user: process.env.DB_USER_ADMIN || 'postgres', password: adminPassword(),
    }, pool: { min: 0, max: 2 } });
    await db.raw('select 1');
  });

  beforeEach(async () => {
    state.trx = await db.transaction();
    state.tenant = randomUUID();
    entraTenantId = randomUUID();
    syncedClientId = randomUUID();
    otherClientId = randomUUID();
    ownerContactId = randomUUID();
    await state.trx('tenants').insert({ tenant: state.tenant, client_name: `Link anyway ${state.tenant}`, email: `${state.tenant}@example.test` });
    await state.trx('clients').insert([
      { tenant: state.tenant, client_id: syncedClientId, client_name: 'Synced client (Muscular Dystrophy Canada)' },
      { tenant: state.tenant, client_id: otherClientId, client_name: 'Other client (Harbourfront Physio)' },
    ]);
    // A client role, so portal provisioning would really create a user if it ran.
    await state.trx('roles').insert({ tenant: state.tenant, role_id: randomUUID(), role_name: 'User', client: true, msp: false });
    await state.trx('contacts').insert({
      tenant: state.tenant, contact_name_id: ownerContactId, client_id: otherClientId,
      full_name: 'Benjamin Dixon', email: 'benjamin.dixon@muscle.test', role: 'Physio lead', is_inactive: false,
    });
    await state.trx('contact_phone_numbers').insert({
      tenant: state.tenant, contact_phone_number_id: randomUUID(), contact_name_id: ownerContactId,
      phone_number: '+1 416 555 0000', canonical_type: 'work', is_default: true, display_order: 0,
    });
  });

  afterAll(async () => { await db?.destroy(); });
  afterEach(async () => { if (state.trx && !state.trx.isCompleted()) await state.trx.rollback(); });

  async function linkAnyway(user: any): Promise<void> {
    const first = await executeEntraSync({ tenantId: state.tenant, clientId: syncedClientId, managedTenantId: null, users: [user], fieldSyncConfig });
    expect(first.counters).toMatchObject({ conflict: 1, created: 0, linked: 0 });
    const queued = await state.trx('entra_contact_reconciliation_queue').where({ tenant: state.tenant, status: 'open' }).first(['queue_item_id']);
    await resolveEntraQueueLinkAnyway({ tenantId: state.tenant, queueItemId: String(queued.queue_item_id), resolvedBy: undefined });
  }

  it('a later sync with field sync and portal provisioning on leaves the contact and its portal access untouched', async () => {
    const user = entraUser('ben-object', 'benjamin.dixon@muscle.test');
    await linkAnyway(user);
    const before = await ownerContact();

    const second = await executeEntraSync({
      tenantId: state.tenant, clientId: syncedClientId, managedTenantId: null,
      users: [user], fieldSyncConfig, portalEntitlement,
    });

    expect(second.counters).toMatchObject({ linked: 1, updated: 0, created: 0, conflict: 0, skipped: 0 });
    expect(await ownerContact()).toEqual(before);
    expect(before).toMatchObject({ full_name: 'Benjamin Dixon', role: 'Physio lead', client_id: otherClientId, entra_object_id: null });
    expect(await ownerPhones()).toEqual(['+1 416 555 0000']);
    expect(await portalUsersFor(ownerContactId)).toEqual([]);
    const link = await state.trx('entra_contact_links').where({ tenant: state.tenant, entra_object_id: 'ben-object' }).first(['contact_name_id', 'client_id', 'is_active', 'metadata']);
    expect(link).toMatchObject({ contact_name_id: ownerContactId, client_id: syncedClientId, is_active: true });
    expect(link.metadata.operatorDecision).toMatchObject({ decision: 'link_anyway', ownerClientId: otherClientId, syncedClientId });

    const preview = await executeEntraSync({
      tenantId: state.tenant, clientId: syncedClientId, managedTenantId: null,
      users: [user], fieldSyncConfig, portalEntitlement, dryRun: true,
    });
    expect(preview.preview?.map((identity) => identity.bucket)).toEqual(['no_change']);
  });

  it('a disabled Microsoft account does not deactivate the contact at the other client, but still deactivates the synced client\'s own', async () => {
    const ben = entraUser('ben-object', 'benjamin.dixon@muscle.test');
    const local = entraUser('local-object', 'local.person@muscle.test', { displayName: 'Local Person' });
    await linkAnyway(ben);
    const created = await executeEntraSync({ tenantId: state.tenant, clientId: syncedClientId, managedTenantId: null, users: [local], fieldSyncConfig });
    expect(created.counters).toMatchObject({ created: 1 });

    const disabledIdentities = [
      { entraTenantId, entraObjectId: 'ben-object' },
      { entraTenantId, entraObjectId: 'local-object' },
    ];
    const preview = await executeEntraSync({ tenantId: state.tenant, clientId: syncedClientId, managedTenantId: null, users: [], fieldSyncConfig, disabledIdentities, dryRun: true });
    expect(preview.counters.inactivated).toBe(1);
    expect(preview.preview?.map((identity) => identity.entraObjectId)).toEqual(['local-object']);

    const run = await executeEntraSync({ tenantId: state.tenant, clientId: syncedClientId, managedTenantId: null, users: [], fieldSyncConfig, disabledIdentities });
    expect(run.counters.inactivated).toBe(1);

    expect(await ownerContact()).toMatchObject({ is_inactive: false, client_id: otherClientId, entra_sync_status_reason: null });
    expect(await state.trx('entra_contact_links').where({ tenant: state.tenant, entra_object_id: 'ben-object' }).first('is_active')).toMatchObject({ is_active: true });
    const localContact = await state.trx('contacts').where({ tenant: state.tenant, client_id: syncedClientId, email: 'local.person@muscle.test' }).first(['is_inactive', 'entra_sync_status_reason']);
    expect(localContact).toMatchObject({ is_inactive: true, entra_sync_status_reason: 'disabled_upstream' });
  });
});
