// Email ownership in the Entra sync, against the wired dev PostgreSQL.
// The scenarios run in a transaction that is rolled back; the one that needs two real connections
// (overlapping runs) commits throwaway rows under its own tenant and deletes them afterwards.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import dotenv from 'dotenv';
import knex, { type Knex } from 'knex';

const state = vi.hoisted(() => ({ trx: null as unknown as Knex.Transaction, tenant: '', userId: '' }));
const repoRoot = existsSync(resolve(process.cwd(), 'server')) ? process.cwd() : resolve(process.cwd(), '../..');
let fixtureEntraTenantId = '';
vi.mock('@/lib/db', () => ({ createTenantKnex: async () => ({ knex: state.trx }), runWithTenant: async (_tenant: string, fn: () => Promise<unknown>) => fn() }));
vi.mock('@ee/lib/db', () => ({ createTenantKnex: async () => ({ knex: state.trx }), runWithTenant: async (_tenant: string, fn: () => Promise<unknown>) => fn() }));

import { ContactModel } from '@alga-psa/shared/models/contactModel';
import { executeEntraSync } from '@ee/lib/integrations/entra/sync/syncEngine';
import {
  dismissEntraQueueItemWithDb,
  listOpenEntraReconciliationQueueWithDb,
  queueEntraEmailConflictWithDb,
} from '@ee/lib/integrations/entra/reconciliationQueueService';
import contactKindMigration from '../../../../../server/migrations/20260924120000_add_contact_kind.cjs';

function adminPassword(): string {
  const composeSecret = process.env.POSTGRES_PASSWORD_FILE?.startsWith('/run/secrets/')
    ? resolve(repoRoot, 'secrets', process.env.POSTGRES_PASSWORD_FILE.split('/').at(-1)!)
    : undefined;
  const configured = process.env.DB_PASSWORD_ADMIN;
  const secretPath = configured?.startsWith('/run/secrets/')
    ? resolve(repoRoot, 'secrets', configured.split('/').at(-1)!)
    : configured;
  const configuredFile = secretPath?.startsWith('/') ? secretPath : undefined;
  const candidates = [composeSecret, resolve(repoRoot, 'secrets/postgres_password'), configuredFile].filter(Boolean) as string[];
  for (const candidate of candidates) {
    try { return readFileSync(candidate, 'utf8').trim(); } catch { /* try the next candidate */ }
  }
  if (configured && !configured.startsWith('/')) return configured;
  throw new Error('PostgreSQL admin password is not configured in server/.env or a local secret file.');
}

function buildUser(id: string, extra: Record<string, unknown> = {}): any {
  return {
    entraTenantId: fixtureEntraTenantId, entraObjectId: id, userPrincipalName: `${id}@example.test`, email: `${id}@example.test`,
    displayName: id, givenName: id, surname: 'Test', accountEnabled: true, userType: 'Member', assignedLicenseCount: 1,
    jobTitle: null, mobilePhone: null, businessPhones: [], raw: {}, ...extra,
  };
}

const REASON = 'email_owned_by_other_client';

describe('Entra sync: an email owned by another contact (PostgreSQL)', () => {
  let db: Knex;
  let managedTenantId: string;
  let entraTenantId: string;
  let clientId: string;
  let otherClientId: string;
  let mappingId: string;

  const run = (users: any[], extra: Record<string, unknown> = {}) =>
    executeEntraSync({ tenantId: state.tenant, clientId, managedTenantId, mappingId, expectedMappingRevision: 1, users, ...extra } as any);
  const contactsByEmail = (email: string) => state.trx('contacts').where({ tenant: state.tenant }).whereRaw('lower(email) = ?', [email]);
  const queueRows = (objectId: string, status?: string) => {
    const q = state.trx('entra_contact_reconciliation_queue').where({ tenant: state.tenant, entra_object_id: objectId });
    return status ? q.where({ status }) : q;
  };
  const linkRows = (objectId: string) => state.trx('entra_contact_links').where({ tenant: state.tenant, entra_object_id: objectId });

  beforeAll(async () => {
    dotenv.config({ path: resolve(repoRoot, 'server/.env') });
    dotenv.config({ path: resolve(repoRoot, 'server/.env.local') });
    db = knex({ client: 'pg', connection: {
      host: process.env.DB_HOST || '127.0.0.1', port: Number(process.env.DB_PORT || 5472),
      database: process.env.ENTRA_DIAGNOSTICS_TEST_DB || process.env.TEST_DB_NAME || process.env.DB_NAME || 'server',
      user: process.env.DB_USER_ADMIN || 'postgres', password: adminPassword(),
    }, pool: { min: 0, max: 4 } });
    await db.raw('select 1');
  });

  beforeEach(async () => {
    state.trx = await db.transaction();
    await contactKindMigration.up(state.trx);
    state.tenant = randomUUID();
    state.userId = randomUUID();
    managedTenantId = randomUUID();
    entraTenantId = randomUUID();
    fixtureEntraTenantId = entraTenantId;
    clientId = randomUUID();
    otherClientId = randomUUID();
    mappingId = randomUUID();
    await state.trx('tenants').insert({ tenant: state.tenant, client_name: `Ownership ${state.tenant}`, email: `${state.tenant}@example.test` });
    await state.trx('clients').insert([
      { tenant: state.tenant, client_id: clientId, client_name: 'Synced client' },
      { tenant: state.tenant, client_id: otherClientId, client_name: 'Other client' },
    ]);
    await state.trx('entra_managed_tenants').insert({ tenant: state.tenant, managed_tenant_id: managedTenantId, entra_tenant_id: entraTenantId, display_name: 'Directory' });
    await state.trx('entra_client_tenant_mappings').insert({ tenant: state.tenant, mapping_id: mappingId, managed_tenant_id: managedTenantId, client_id: clientId, mapping_state: 'mapped', is_active: true, revision: 1 });
  });

  afterAll(async () => { await db?.destroy(); });
  afterEach(async () => { if (state.trx && !state.trx.isCompleted()) await state.trx.rollback(); });

  describe('the owner sits somewhere the sync must not link', () => {
    it('another client: nothing is created, the user is queued and counted as a conflict', async () => {
      const user = buildUser('at-other');
      const owner = await ContactModel.createContact({ full_name: 'Holder', email: user.email, client_id: otherClientId }, state.tenant, state.trx);

      const result = await run([user]);

      expect(result.counters).toMatchObject({ conflict: 1, created: 0, linked: 0, failed: 0, dismissed: 0 });
      // No second contact, no link, and the owner is untouched.
      expect(await contactsByEmail(user.email)).toHaveLength(1);
      expect(await linkRows('at-other')).toHaveLength(0);
      const items = await queueRows('at-other', 'open');
      expect(items).toHaveLength(1);
      expect(items[0]).toMatchObject({ client_id: clientId });
      expect(items[0].payload).toMatchObject({ reason: REASON, mappingId, mappingRevision: 1 });
      expect(items[0].candidate_contacts[0]).toMatchObject({ contactNameId: owner.contact_name_id, clientId: otherClientId, fullName: 'Holder' });
    });

    it('no client: the same outcome', async () => {
      const user = buildUser('no-client');
      await ContactModel.createContact({ full_name: 'Orphan', email: user.email }, state.tenant, state.trx);

      const result = await run([user]);

      expect(result.counters).toMatchObject({ conflict: 1, created: 0, linked: 0, failed: 0 });
      expect(await contactsByEmail(user.email)).toHaveLength(1);
      expect(await linkRows('no-client')).toHaveLength(0);
      expect(await queueRows('no-client', 'open')).toHaveLength(1);
    });

    it('an inactive contact at another client is not reactivated and nothing is linked to it', async () => {
      const user = buildUser('inactive-elsewhere');
      const owner = await ContactModel.createContact({ full_name: 'Gone', email: user.email, client_id: otherClientId, is_inactive: true }, state.tenant, state.trx);
      await state.trx('contacts').where({ tenant: state.tenant, contact_name_id: owner.contact_name_id }).update({ entra_sync_status_reason: 'excluded_by_filter' });

      const result = await run([user]);

      expect(result.counters).toMatchObject({ conflict: 1, linked: 0, updated: 0, created: 0 });
      const after = await state.trx('contacts').where({ tenant: state.tenant, contact_name_id: owner.contact_name_id }).first();
      expect(after.is_inactive).toBe(true);
      expect(await linkRows('inactive-elsewhere')).toHaveLength(0);
      const [item] = await queueRows('inactive-elsewhere', 'open');
      expect(item.candidate_contacts[0]).toMatchObject({ isInactive: true });
    });

    it('the email is an additional address on a contact at another client', async () => {
      const user = buildUser('additional-elsewhere');
      const owner = await ContactModel.createContact({
        full_name: 'Two Addresses', email: 'primary@example.test', client_id: otherClientId,
        additional_email_addresses: [{ email_address: user.email, canonical_type: 'work', display_order: 0 }],
      }, state.tenant, state.trx);

      const result = await run([user]);

      expect(result.counters).toMatchObject({ conflict: 1, created: 0, linked: 0, failed: 0 });
      expect(await contactsByEmail(user.email)).toHaveLength(0);
      const [item] = await queueRows('additional-elsewhere', 'open');
      expect(item.candidate_contacts[0]).toMatchObject({ contactNameId: owner.contact_name_id, kind: 'additional' });
    });

    it('the rest of the run still syncs, and no portal user appears for the conflicting user', async () => {
      const conflicting = buildUser('conflicting', { clientPortalEntitlement: { isMember: true } });
      const first = buildUser('after-1');
      const second = buildUser('after-2');
      await ContactModel.createContact({ full_name: 'Holder', email: conflicting.email, client_id: otherClientId }, state.tenant, state.trx);

      const result = await run([conflicting, first, second], {
        portalEntitlement: { provisioningMode: 'built_in', groupId: 'portal-group', membershipMode: 'direct' },
      });

      expect(result.counters).toMatchObject({ conflict: 1, created: 2, failed: 0, skipped: 0 });
      expect(await contactsByEmail(first.email)).toHaveLength(1);
      expect(await contactsByEmail(second.email)).toHaveLength(1);
      // Portal provisioning never saw the conflicting user.
      expect(await state.trx('users').where({ tenant: state.tenant }).whereRaw('lower(email) = ?', [conflicting.email])).toHaveLength(0);
      expect(await linkRows('conflicting')).toHaveLength(0);
    });
  });

  describe('a rerun and the review queue', () => {
    it('a rerun leaves exactly one open item', async () => {
      const user = buildUser('rerun');
      await ContactModel.createContact({ full_name: 'Holder', email: user.email, client_id: otherClientId }, state.tenant, state.trx);

      const first = await run([user]);
      const second = await run([user]);

      expect(first.counters.conflict).toBe(1);
      expect(second.counters).toMatchObject({ conflict: 1, created: 0, failed: 0 });
      expect(await queueRows('rerun', 'open')).toHaveLength(1);
      expect(await queueRows('rerun')).toHaveLength(1);
    });

    it('once the holder is moved to the synced client, the next run links it and settles the open item', async () => {
      const user = buildUser('moved');
      const owner = await ContactModel.createContact({ full_name: 'Holder', email: user.email, client_id: otherClientId }, state.tenant, state.trx);
      await run([user]);
      expect(await queueRows('moved', 'open')).toHaveLength(1);

      // The operator's fix: the contact really belongs to the synced client.
      await state.trx('contacts').where({ tenant: state.tenant, contact_name_id: owner.contact_name_id }).update({ client_id: clientId });
      const second = await run([user]);

      expect(second.counters).toMatchObject({ linked: 1, conflict: 0, created: 0, failed: 0 });
      expect(await contactsByEmail(user.email)).toHaveLength(1);
      expect(await linkRows('moved')).toHaveLength(1);
      expect(await queueRows('moved', 'open')).toHaveLength(0);
      const [settled] = await queueRows('moved');
      expect(settled).toMatchObject({ status: 'resolved', resolution_action: 'email_conflict_settled', resolved_contact_id: owner.contact_name_id });
      expect(settled.payload).toMatchObject({ reason: REASON });
    });

    it('a dismissed item is not reopened and the identity is counted as dismissed', async () => {
      const user = buildUser('dismissed');
      await ContactModel.createContact({ full_name: 'Holder', email: user.email, client_id: otherClientId }, state.tenant, state.trx);
      await run([user]);
      const [item] = await queueRows('dismissed', 'open');

      await dismissEntraQueueItemWithDb(state.trx, { tenantId: state.tenant, queueItemId: item.queue_item_id, userId: null });
      const again = await run([user]);

      expect(again.counters).toMatchObject({ dismissed: 1, conflict: 0, created: 0, failed: 0 });
      expect(await queueRows('dismissed', 'open')).toHaveLength(0);
      const rows = await queueRows('dismissed');
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ status: 'dismissed' });
      // The dismissal keeps the reason it was made under, so it can be recognized next time.
      expect(rows[0].payload).toMatchObject({ reason: 'dismissed_by_operator', dismissedReason: REASON });
    });

    it('a dry run after the dismissal predicts the same: dismissed, not a conflict, and writes nothing', async () => {
      const lena = buildUser('lena');
      const open = buildUser('still-open');
      for (const u of [lena, open]) {
        await ContactModel.createContact({ full_name: `Holder ${u.entraObjectId}`, email: u.email, client_id: otherClientId }, state.tenant, state.trx);
      }
      await run([lena, open]);
      const [item] = await queueRows('lena', 'open');
      await dismissEntraQueueItemWithDb(state.trx, { tenantId: state.tenant, queueItemId: item.queue_item_id, userId: null });
      const before = await state.trx('entra_contact_reconciliation_queue').where({ tenant: state.tenant }).orderBy('queue_item_id');

      const preview = await run([lena, open], { dryRun: true });

      expect(preview.counters).toMatchObject({ dismissed: 1, conflict: 1, created: 0, linked: 0, failed: 0 });
      expect(preview.preview?.find((p) => p.entraObjectId === 'lena')?.bucket).toBe('dismissed');
      expect(preview.preview?.filter((p) => p.bucket === 'conflict').map((p) => p.entraObjectId)).toEqual(['still-open']);
      // The real run that follows agrees with the preview, and the preview itself changed nothing.
      expect(await state.trx('entra_contact_reconciliation_queue').where({ tenant: state.tenant }).orderBy('queue_item_id')).toEqual(before);
      expect((await run([lena, open])).counters).toMatchObject({ dismissed: 1, conflict: 1 });
    });

    it('lists the owner only to a viewer who may read it', async () => {
      const user = buildUser('redaction');
      await ContactModel.createContact({ full_name: 'Secret Holder', email: user.email, client_id: otherClientId }, state.tenant, state.trx);
      await run([user]);

      // No viewer, and a viewer who is not an MSP user, are both answered with nothing identifying.
      for (const viewer of [undefined, { user_id: randomUUID(), tenant: state.tenant, user_type: 'client', roles: [] } as any]) {
        const [item] = await listOpenEntraReconciliationQueueWithDb(state.trx as any, state.tenant, 50, viewer);
        expect(item.reason).toBe(REASON);
        expect(item.owner).toEqual({ visible: false });
        expect(item.candidateContacts).toEqual([]);
        const serialized = JSON.stringify(item);
        expect(serialized).not.toContain('Secret Holder');
        expect(serialized).not.toContain('Other client');
      }
    });
  });

  describe('a same-client owner', () => {
    it('an inactive contact that staff deactivated stays inactive and is linked', async () => {
      const user = buildUser('staff-off');
      const owner = await ContactModel.createContact({ full_name: 'Staff Off', email: user.email, client_id: clientId, is_inactive: true }, state.tenant, state.trx);

      const result = await run([user]);

      expect(result.counters).toMatchObject({ conflict: 0, linked: 1, failed: 0 });
      const after = await state.trx('contacts').where({ tenant: state.tenant, contact_name_id: owner.contact_name_id }).first();
      expect(after.is_inactive).toBe(true);
    });

    it('an inactive contact that this sync deactivated comes back (canReactivateEntraContactOnSync)', async () => {
      const user = buildUser('sync-off');
      const owner = await ContactModel.createContact({ full_name: 'Sync Off', email: user.email, client_id: clientId, is_inactive: true }, state.tenant, state.trx);
      await state.trx('contacts').where({ tenant: state.tenant, contact_name_id: owner.contact_name_id }).update({ entra_sync_status_reason: 'excluded_by_filter' });

      const result = await run([user]);

      expect(result.counters).toMatchObject({ conflict: 0, linked: 1, updated: 1 });
      const after = await state.trx('contacts').where({ tenant: state.tenant, contact_name_id: owner.contact_name_id }).first();
      expect(after.is_inactive).toBe(false);
    });

    it('an additional address on a contact at the synced client links that contact', async () => {
      const user = buildUser('additional-here');
      const owner = await ContactModel.createContact({
        full_name: 'Two Addresses', email: 'primary-here@example.test', client_id: clientId,
        additional_email_addresses: [{ email_address: user.email, canonical_type: 'work', display_order: 0 }],
      }, state.tenant, state.trx);

      const result = await run([user]);

      expect(result.counters).toMatchObject({ conflict: 0, linked: 1, created: 0, failed: 0 });
      const [link] = await linkRows('additional-here');
      expect(link.contact_name_id).toBe(owner.contact_name_id);
      expect(await queueRows('additional-here')).toHaveLength(0);
    });
  });

  describe('two clients share one Microsoft tenant', () => {
    it("the email belongs to the sibling client's contact: a conflict item, not a link", async () => {
      const siblingMappingId = randomUUID();
      await state.trx('entra_client_tenant_mappings').insert({ tenant: state.tenant, mapping_id: siblingMappingId, managed_tenant_id: managedTenantId, client_id: otherClientId, mapping_state: 'mapped', is_active: true, revision: 1 });
      const user = buildUser('sibling');
      const sibling = await ContactModel.createContact({ full_name: 'Sibling Contact', email: user.email, client_id: otherClientId }, state.tenant, state.trx);

      const result = await run([user], {
        expectedSiblingMappings: [
          { mappingId, clientId, revision: 1 },
          { mappingId: siblingMappingId, clientId: otherClientId, revision: 1 },
        ],
      });

      expect(result.counters).toMatchObject({ conflict: 1, linked: 0, created: 0, failed: 0 });
      expect(await linkRows('sibling')).toHaveLength(0);
      const after = await state.trx('contacts').where({ tenant: state.tenant, contact_name_id: sibling.contact_name_id }).first();
      expect(after.client_id).toBe(otherClientId);
      expect(await queueRows('sibling', 'open')).toHaveLength(1);
    });
  });

  describe('two overlapping runs (real connections)', () => {
    const committed = { tenant: '', client: '', managed: '', mapping: '', entraTenant: '' };

    beforeEach(async () => {
      // Needs rows other connections can see, so it leaves the rolled-back transaction.
      await state.trx.rollback();
      committed.tenant = randomUUID(); committed.client = randomUUID(); committed.managed = randomUUID();
      committed.mapping = randomUUID(); committed.entraTenant = randomUUID();
      await db('tenants').insert({ tenant: committed.tenant, client_name: `Overlap ${committed.tenant}`, email: `${committed.tenant}@example.test` });
      await db('clients').insert({ tenant: committed.tenant, client_id: committed.client, client_name: 'Overlap client' });
      await db('entra_managed_tenants').insert({ tenant: committed.tenant, managed_tenant_id: committed.managed, entra_tenant_id: committed.entraTenant, display_name: 'Overlap directory' });
    });

    afterEach(async () => {
      for (const table of ['entra_contact_reconciliation_queue', 'entra_managed_tenants', 'clients']) {
        await db(table).where({ tenant: committed.tenant }).delete();
      }
      await db('tenants').where({ tenant: committed.tenant }).delete();
    });

    it('yield exactly one open item', async () => {
      const user = buildUser('overlap', { entraTenantId: committed.entraTenant });
      const owner = {
        kind: 'primary' as const, email: user.email, contactNameId: randomUUID(), clientId: randomUUID(),
        fullName: 'Holder', clientName: 'Elsewhere', isInactive: false,
      };
      const queue = () => queueEntraEmailConflictWithDb(db, {
        tenantId: committed.tenant, managedTenantId: committed.managed, clientId: committed.client, user, owner,
      });

      const results = await Promise.all([queue(), queue(), queue(), queue()]);

      const open = await db('entra_contact_reconciliation_queue').where({ tenant: committed.tenant, entra_object_id: 'overlap', status: 'open' });
      expect(open).toHaveLength(1);
      expect(new Set(results.map((r) => r.queueItemId)).size).toBe(1);
      expect(results.every((r) => r.dismissed === false)).toBe(true);
    });
  });
});
