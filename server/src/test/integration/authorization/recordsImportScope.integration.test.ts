/**
 * A CSV import is no way around permissions. Real kernel, bundles, roles and database; a user limited to
 * client Alpha imports rows that touch client Charlie, which they cannot see. Every such row is refused, with
 * "update existing" on and off, nothing on the hidden records changes, and the answer never says whether the
 * record exists. The run itself belongs to its requester alone.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Knex } from 'knex';
import { v4 as uuidv4 } from 'uuid';
import { createTestDbConnection } from '../../../../test-utils/dbConfig';
import {
  captureJobs, deliver, latestJob, queueImport, readImport, runImport, storeImportFile, useDirectDatabaseEndpoint,
} from '../../../../test-utils/recordsImportHarness';
import { grantUserPermissions, revokeTestRole } from '../../../../test-utils/rbacTestHelpers';
import { createTenant, createUser } from '../../../../test-utils/testDataFactory';
import { createAuthorizationBundle, createBundleAssignment, publishBundleRevision, upsertBundleRule } from '@alga-psa/authorization/bundles/service';

const ref = vi.hoisted(() => ({ knex: null as Knex | null, onEvent: null as null | ((event: any) => void) }));
vi.mock('@alga-psa/db', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@alga-psa/db')>();
  return { ...actual, createTenantKnex: vi.fn(async (tenant?: string) => ({ knex: ref.knex, tenant })) };
});
vi.mock('@alga-psa/event-bus/publishers', async (importOriginal) => ({
  ...(await importOriginal<any>()),
  publishWorkflowEvent: vi.fn(async (event: any) => { ref.onEvent?.(event); }),
}));

import * as imports from '@alga-psa/jobs/lib/migrations/recordsImport/service';

const NOT_PERMITTED = 'You do not have permission to import this row.';
const IN_USE = 'This email address is already in use';
const TAGS = 'You do not have permission to change these tags. The row was not imported.';

describe('records import stays inside the importing user\'s access', () => {
  let db: Knex;
  let tenant: string;
  let otherTenant: string;
  let adminId: string;
  let restrictedId: string;
  let restrictedRole: string;
  const ids = { alpha: uuidv4(), charlie: uuidv4(), ann: uuidv4(), cy: uuidv4(), orphan: uuidv4() };
  const base = [
    ...['client', 'contact'].flatMap((resource) => ['create', 'read', 'update'].map((action) => ({ resource, action }))),
    { resource: 'tag', action: 'create' },
  ];

  const run = (recordType: 'clients' | 'contacts', rows: Array<Record<string, unknown>>, updateExisting: boolean, userId = restrictedId) =>
    runImport(db, { tenant, userId, recordType, rows, updateExisting });
  const told = (result: Awaited<ReturnType<typeof run>>) => result.rows.map((row) => [row.outcome, row.message]);
  /** Everything an import could change on the hidden client and contacts. */
  const hidden = async () => ({
    clients: await db('clients').where({ tenant, client_id: ids.charlie }),
    contacts: await db('contacts').where({ tenant }).whereIn('contact_name_id', [ids.cy, ids.orphan]).orderBy('contact_name_id'),
    ofCharlie: Number((await db('contacts').where({ tenant, client_id: ids.charlie }).count('* as n').first() as any).n),
    locations: await db('client_locations').where({ tenant, client_id: ids.charlie }).orderBy('location_id'),
    links: await db('contact_locations').where({ tenant }).whereIn('contact_name_id', [ids.cy, ids.orphan]),
    tags: await db('tag_mappings').where({ tenant }).whereIn('tagged_id', [ids.charlie, ids.cy, ids.orphan]).orderBy('mapping_id'),
  });
  const as = (userId: string, forTenant = tenant) => ({ user_id: userId, user_type: 'internal', tenant: forTenant, roles: [] }) as any;
  const withPermissions = async <T>(userId: string, perms: typeof base, work: () => Promise<T>): Promise<T> => {
    const role = await grantUserPermissions(db, tenant, userId, perms);
    try { return await work(); } finally { await revokeTestRole(db, tenant, role); }
  };

  beforeAll(async () => {
    db = await createTestDbConnection();
    useDirectDatabaseEndpoint();
    ref.knex = db;
    tenant = await createTenant(db, 'CSV scope');
    otherTenant = await createTenant(db, 'CSV scope other');
    adminId = await createUser(db, tenant);
    restrictedId = await createUser(db, tenant);
    await grantUserPermissions(db, tenant, adminId, [...base, { resource: 'tag', action: 'delete' }, { resource: 'billing', action: 'update' }]);
    restrictedRole = await grantUserPermissions(db, tenant, restrictedId, base);

    for (const [client_id, client_name] of [[ids.alpha, 'Alpha'], [ids.charlie, 'Charlie']]) {
      await db('clients').insert({ tenant, client_id, client_name, billing_cycle: 'monthly', is_tax_exempt: false, is_inactive: false, notes: 'original' });
      await db('client_locations').insert({
        tenant, location_id: uuidv4(), client_id, location_name: `${client_name} HQ`, address_line1: '1 Main St', city: 'Town',
        country_code: 'US', country_name: 'United States', is_active: true, is_default: true,
      });
    }
    for (const [contact_name_id, full_name, client_id, email] of [
      [ids.ann, 'Ann', ids.alpha, 'ann@x.example'], [ids.cy, 'Cy', ids.charlie, 'cy@x.example'], [ids.orphan, 'Olive', null, 'olive@x.example'],
    ]) {
      await db('contacts').insert({ tenant, contact_name_id, full_name, client_id, email, is_inactive: false, notes: 'original' });
    }

    const bundle = await createAuthorizationBundle(db, { tenant, name: 'alpha only', actorUserId: adminId });
    for (const resourceType of ['client', 'contact', 'tag']) {
      await upsertBundleRule(db, {
        tenant, bundleId: bundle.bundleId, revisionId: bundle.revisionId, resourceType, action: 'read',
        templateKey: 'selected_clients', config: { selectedClientIds: [ids.alpha] }, actorUserId: adminId,
      });
    }
    await publishBundleRevision(db as any, { tenant, bundleId: bundle.bundleId, revisionId: bundle.revisionId, actorUserId: adminId });
    await createBundleAssignment(db, { tenant, bundleId: bundle.bundleId, targetType: 'user', targetId: restrictedId, actorUserId: adminId });
  }, 900_000);
  afterAll(async () => { await db?.destroy(); });
  beforeEach(() => { captureJobs(); ref.onEvent = null; });

  describe.each([['off', false], ['on', true]])('with "update existing" %s', (_label, updateExisting) => {
    it('T028 refuses out-of-scope candidates and existing rows independently', async () => {
      const before = await hidden();
      const mark = uuidv4().slice(0, 8);
      const result = await run('clients', [
        { client_name: `Before ${mark}` },
        { client_name: 'Charlie', notes: 'changed', website: 'https://evil.example', city: 'Elsewhere', tags: 'Owned', is_inactive: 'true' },
        { client_name: 'CHARLIE', notes: 'changed' },
        { client_name: 'Alpha', notes: 'original' },
        { client_name: `After ${mark}` },
      ], updateExisting);
      expect(result.job.state).toBe('completed_with_errors');
      expect(told(result)).toEqual([
        ['failed', NOT_PERMITTED],
        ['failed', NOT_PERMITTED],
        ['failed', NOT_PERMITTED],
        updateExisting ? ['updated', 'Client updated'] : ['skipped', 'Client with name Alpha already exists'],
        ['failed', NOT_PERMITTED],
      ]);
      expect(await hidden()).toEqual(before);
      expect(await db('clients').where({ tenant }).whereIn('client_name', [`Before ${mark}`, `After ${mark}`])).toEqual([]);
      const unrestricted = await run('clients', [{ client_name: `Allowed ${mark}` }], updateExisting, adminId);
      expect(told(unrestricted)).toEqual([['created', 'Client created']]);
    });

    it('refuses contact rows that match a hidden contact or name a hidden client', async () => {
      const before = await hidden();
      const mark = uuidv4().slice(0, 8);
      const result = await run('contacts', [
        { full_name: 'Cy', email: 'cy@x.example', client: 'Alpha', notes: 'changed', tags: 'Owned' },
        { full_name: 'Olive', email: 'olive@x.example', client: 'Alpha', notes: 'changed' },
        { full_name: `New ${mark}`, email: `new-${mark}@x.example`, client: 'charlie', tags: 'Owned' },
        { full_name: `New ${mark}`, email: `new-${mark}@x.example`, client: 'No such client' },
        { full_name: `New ${mark}`, email: `new-${mark}@x.example`, client_id: ids.charlie },
        { full_name: `New ${mark}`, email: `new-${mark}@x.example`, client: 'Alpha', location_names: ['Charlie HQ'] },
        { full_name: 'Ann', email: 'ann@x.example', client: 'Charlie', notes: 'moved' },
        { full_name: `Good ${mark}`, email: `good-${mark}@x.example`, client: 'Alpha', location_names: ['Alpha HQ'] },
      ], updateExisting);
      const missing = (name: string) => ['failed', `Client not found for contact: ${name}`];
      expect(told(result)).toEqual([
        ['failed', IN_USE],
        ['failed', IN_USE],
        // A hidden client and one that does not exist get the same answer.
        missing(`New ${mark}`), missing(`New ${mark}`), missing(`New ${mark}`),
        ['failed', `Cannot import New ${mark}: the location "Charlie HQ" does not exist for that client`],
        missing('Ann'),
        ['created', 'Contact created successfully'],
      ]);
      expect(await hidden()).toEqual(before);
      expect(await db('contacts').where({ tenant, contact_name_id: ids.ann }).first()).toMatchObject({ client_id: ids.alpha, notes: 'original' });
      expect(await db('contacts').where({ tenant, email: `new-${mark}@x.example` }).first()).toBeUndefined();
    });
  });

  it('refuses a contact without a client, which a limited user could not see afterwards', async () => {
    const result = await run('contacts', [{ full_name: 'Nobody', email: 'nobody@x.example' }], false);
    expect(told(result)).toEqual([['failed', NOT_PERMITTED]]);
    expect(await db('contacts').where({ tenant, email: 'nobody@x.example' }).first()).toBeUndefined();
  });

  it('refuses billing settings and payment terms without billing:update, and the rest of such a file still works', async () => {
    const rows = [
      { client_name: 'Alpha', payment_terms: 'net_30' },
      { client_name: 'Alpha', auto_invoice: false },
      { client_name: 'Billed new', payment_terms: 'net_30' },
      { client_name: 'Alpha', payment_terms: '', credit_limit: '', notes: 'fine' },
    ];
    expect(told(await run('clients', rows, true))).toEqual([
      ['failed', NOT_PERMITTED], ['failed', NOT_PERMITTED], ['failed', NOT_PERMITTED], ['updated', 'Client updated'],
    ]);
    expect(await db('clients').where({ tenant, client_name: 'Billed new' }).first()).toBeUndefined();
    expect((await db('clients').where({ tenant, client_id: ids.alpha }).first()).payment_terms || null).toBeNull();
    expect((await run('clients', rows.slice(0, 1), true, adminId)).rows[0].outcome).toBe('updated');
    await db('clients').where({ tenant, client_id: ids.alpha }).update({ notes: 'original' });
  });

  it('refuses the whole row when its tags may not be created, reused or removed', async () => {
    const limited = await createUser(db, tenant);
    await run('contacts', [{ full_name: 'Tess', email: 'tess@x.example', tags: 'ByAdmin' }], false, adminId);
    const tagsOf = async (email: string) => {
      const contact = await db('contacts').where({ tenant, email }).first();
      return contact ? Number((await db('tag_mappings').where({ tenant, tagged_id: contact.contact_name_id }).count('* as n').first() as any).n) : null;
    };
    await withPermissions(limited, base.filter(({ resource }) => resource !== 'tag'), async () => {
      expect(told(await run('contacts', [
        { full_name: 'Fresh', email: 'fresh@x.example', tags: 'Never seen' },
        { full_name: 'Reuse', email: 'reuse@x.example', tags: 'ByAdmin' },
      ], false, limited))).toEqual([['failed', TAGS], ['created', 'Contact created successfully']]);
      expect(told(await run('clients', [{ client_name: 'Tag client', tags: 'Never seen' }], false, limited))).toEqual([['failed', TAGS]]);
      expect(await db('clients').where({ tenant, client_name: 'Tag client' }).first()).toBeUndefined();
      // The cell replaces the set, and removing somebody else's tag takes tag:delete.
      expect(told(await run('contacts', [{ full_name: 'Tess T.', email: 'tess@x.example', tags: 'Other' }], true, limited))).toEqual([['failed', TAGS]]);
    });
    expect(await tagsOf('fresh@x.example')).toBeNull();
    expect(await tagsOf('tess@x.example')).toBe(1);
    expect((await db('contacts').where({ tenant, email: 'tess@x.example' }).first()).full_name).toBe('Tess');

    // A limited user with tag:create still may not pick up a tag that only exists on records they cannot see.
    expect(told(await run('contacts', [{ full_name: 'Tagged', email: 'tagged@x.example', client: 'Alpha', tags: 'ByAdmin' }], false))).toEqual([['failed', TAGS]]);
    await db('tag_mappings').where({ tenant, tagged_type: 'contact' }).delete();
  });

  it('checks access again for each row and each batch, not only when the import starts', async () => {
    const user = await createUser(db, tenant);
    const role = await grantUserPermissions(db, tenant, user, base);
    const rows = Array.from({ length: 60 }, (_, index) => ({ full_name: `Late ${index}`, email: `late-${index}@x.example`, client: 'Alpha' }));

    // Limited to Charlie by somebody else while the first rows are being written.
    let change: Promise<void> | undefined;
    ref.onEvent = () => { change ??= (async () => {
      const bundle = await createAuthorizationBundle(db, { tenant, name: `late-${user}`, actorUserId: adminId });
      for (const resourceType of ['client', 'contact']) {
        await upsertBundleRule(db, { tenant, bundleId: bundle.bundleId, revisionId: bundle.revisionId, resourceType, action: 'read', templateKey: 'selected_clients', config: { selectedClientIds: [ids.charlie] }, actorUserId: adminId });
      }
      await publishBundleRevision(db as any, { tenant, bundleId: bundle.bundleId, revisionId: bundle.revisionId, actorUserId: adminId });
      await createBundleAssignment(db, { tenant, bundleId: bundle.bundleId, targetType: 'user', targetId: user, actorUserId: adminId });
    })(); };
    const narrowed = await run('contacts', rows, false, user);
    await change;
    expect(narrowed.rows[0].outcome).toBe('created');
    expect(narrowed.rows.at(-1)).toMatchObject({ outcome: 'failed', message: 'Client not found for contact: Late 59' });

    ref.onEvent = null;
    await db('contacts').where({ tenant }).where('email', 'like', 'late-%').delete();
    const revoked = await queueImport(db, { tenant, userId: user, recordType: 'contacts', rows });
    await revokeTestRole(db, tenant, role);
    await deliver(latestJob(revoked));
    expect(await readImport(db, tenant, revoked)).toMatchObject({ job: { state: 'failed', failure_code: 'permission_denied' }, counts: { created: 0 } });

    await grantUserPermissions(db, tenant, user, base);
    const left = await queueImport(db, { tenant, userId: user, recordType: 'contacts', rows });
    await db('users').where({ tenant, user_id: user }).update({ is_inactive: true });
    await deliver(latestJob(left));
    expect(await readImport(db, tenant, left)).toMatchObject({ job: { state: 'failed', failure_code: 'requester_unavailable' }, counts: { created: 0 } });
    expect(await db('contacts').where({ tenant }).where('email', 'like', 'late-%')).toEqual([]);
  });

  it('shows and controls an import only for the person who started it, while they hold the permission', async () => {
    const { migrationJobId: id } = await run('contacts', [
      { full_name: 'Mine', email: 'mine@x.example', client: 'Alpha' },
      { full_name: '', email: 'bad@x.example' },
    ], false);
    const page = { page: 1, pageSize: 10, onlyProblems: false };
    const answers = async (user: any, forTenant = tenant) => (await Promise.allSettled([
      imports.getRecordsImportStatus(db, forTenant, user, id),
      imports.getRecordsImportResults(db, forTenant, user, id, page),
      imports.cancelRecordsImport(db, forTenant, user, id),
      imports.dismissRecordsImport(db, forTenant, user, id),
    ])).map((answer) => (answer.status === 'rejected' ? answer.reason.code : 'answered'));
    const create = async (userId: string, recordType: string, existing: 'skip' | 'update') => imports.createRecordsImport(db, tenant, as(userId), {
      recordType, existing, fileName: 'x.csv', fileId: await storeImportFile(tenant, userId, '"full_name"\r\n"x"\r\n'),
    });

    expect(await imports.getLatestRecordsImport(db, tenant, as(restrictedId), 'contacts')).toMatchObject({
      migrationJobId: id, state: 'completed', total: 2, created: 1, failed: 1, dismissed: false,
    });
    expect(await imports.getRecordsImportResults(db, tenant, as(restrictedId), id, page)).toMatchObject({
      total: 2,
      rows: [
        { rowNumber: 1, outcome: 'created', name: 'Mine', detail: 'mine@x.example', values: null },
        { rowNumber: 2, outcome: 'failed', values: { email: 'bad@x.example' } },
      ],
    });
    expect((await imports.getRecordsImportResults(db, tenant, as(restrictedId), id, { ...page, onlyProblems: true })).rows.map((row) => row.rowNumber)).toEqual([2]);

    // The saved contact has since moved to a client the user cannot see: its name is no longer shown.
    await db('contacts').where({ tenant, email: 'mine@x.example' }).update({ client_id: ids.charlie, full_name: 'Secret name' });
    expect(JSON.stringify(await imports.getRecordsImportResults(db, tenant, as(restrictedId), id, page))).not.toMatch(/Secret name|mine@x\.example/);
    await db('contacts').where({ tenant, email: 'mine@x.example' }).delete();

    expect(await answers(as(adminId))).toEqual(Array(4).fill('not_found'));
    const stranger = await createUser(db, otherTenant);
    await grantUserPermissions(db, otherTenant, stranger, base);
    expect(await answers(as(stranger, otherTenant), otherTenant)).toEqual(Array(4).fill('not_found'));
    // The right user id in the wrong tenant is nobody either.
    expect(await answers(as(restrictedId, otherTenant), otherTenant)).toEqual(Array(4).fill('not_found'));
    expect((await readImport(db, tenant, id)).job.records_import_dismissed_at).toBeNull();

    await revokeTestRole(db, tenant, restrictedRole);
    expect(await answers(as(restrictedId))).toEqual(Array(4).fill('permission'));
    await expect(create(restrictedId, 'contacts', 'skip')).rejects.toMatchObject({ code: 'permission' });
    expect(await imports.getLatestRecordsImport(db, tenant, as(restrictedId), 'contacts')).toBeNull();
    restrictedRole = await grantUserPermissions(db, tenant, restrictedId, base.filter(({ action }) => action !== 'update'));
    await expect(create(restrictedId, 'contacts', 'update')).rejects.toMatchObject({ code: 'permission' });
    await expect(create(restrictedId, 'no-such-type', 'skip')).rejects.toMatchObject({ code: 'permission' });
    const started = await create(restrictedId, 'contacts', 'skip');
    expect(started).toEqual({ migrationJobId: expect.any(String) });
    // One import of a kind at a time: left running, it would refuse this user's imports in the other tests.
    expect(await imports.cancelRecordsImport(db, tenant, as(restrictedId), started.migrationJobId)).toMatchObject({ state: 'cancelled' });
    await revokeTestRole(db, tenant, restrictedRole);
    restrictedRole = await grantUserPermissions(db, tenant, restrictedId, base);

    await imports.dismissRecordsImport(db, tenant, as(restrictedId), id);
    expect(await imports.getRecordsImportStatus(db, tenant, as(restrictedId), id)).toMatchObject({ dismissed: true });
  });
});
