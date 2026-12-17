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
import { captureCsvImportJobs, queueCsvImport, readCsvImport, runCsvImport } from '../../../../test-utils/csvImportHarness';
import { grantUserPermissions, revokeTestRole } from '../../../../test-utils/rbacTestHelpers';
import { createTenant, createUser } from '../../../../test-utils/testDataFactory';
import { createAuthorizationBundle, createBundleAssignment, publishBundleRevision, upsertBundleRule } from '@alga-psa/authorization/bundles/service';

const ref = vi.hoisted(() => ({ knex: null as Knex | null, tenant: '', user: null as any, onEvent: null as null | ((event: any) => void) }));
vi.mock('@alga-psa/db', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@alga-psa/db')>();
  return { ...actual, createTenantKnex: vi.fn(async (tenant?: string) => ({ knex: ref.knex, tenant: tenant ?? ref.tenant })) };
});
vi.mock('@alga-psa/auth', async (importOriginal) => ({
  ...(await importOriginal<any>()),
  withAuth: (action: any) => (...args: any[]) => action(ref.user, { tenant: ref.tenant }, ...args),
}));
vi.mock('@alga-psa/event-bus/publishers', async (importOriginal) => ({
  ...(await importOriginal<any>()),
  publishWorkflowEvent: vi.fn(async (event: any) => { ref.onEvent?.(event); }),
}));

import { csvImportHandler } from '@alga-psa/jobs/handlers/csvImportHandler';
import * as actions from '../../../../../packages/clients/src/actions/csvImportActions';
import { checkExistingClients } from '../../../../../packages/clients/src/actions/clientActions';

const NOT_PERMITTED = 'You do not have permission to import this row.';
const IN_USE = 'This email address is already in use';
const TAGS = 'You do not have permission to change these tags. The row was not imported.';

describe('CSV import stays inside the importing user\'s access', () => {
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

  const run = (entityType: 'clients' | 'contacts', rows: Array<Record<string, unknown>>, updateExisting: boolean, userId = restrictedId) =>
    runCsvImport(db, { tenant, userId, entityType, rows, updateExisting });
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
  const as = (userId: string, forTenant = tenant) => {
    ref.tenant = forTenant;
    ref.user = { user_id: userId, user_type: 'internal', tenant: forTenant, roles: [] };
  };
  const withPermissions = async <T>(userId: string, perms: typeof base, work: () => Promise<T>): Promise<T> => {
    const role = await grantUserPermissions(db, tenant, userId, perms);
    try { return await work(); } finally { await revokeTestRole(db, tenant, role); }
  };

  beforeAll(async () => {
    db = await createTestDbConnection();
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
  beforeEach(() => { captureCsvImportJobs(); ref.onEvent = null; });

  describe.each([['off', false], ['on', true]])('with "update existing" %s', (_label, updateExisting) => {
    it('refuses rows for a hidden client and imports the rows around them', async () => {
      const before = await hidden();
      const mark = uuidv4().slice(0, 8);
      const result = await run('clients', [
        { client_name: `Before ${mark}` },
        { client_name: 'Charlie', notes: 'changed', website: 'https://evil.example', city: 'Elsewhere', tags: 'Owned', is_inactive: 'true' },
        { client_name: 'Alpha', notes: 'original' },
        { client_name: `After ${mark}` },
      ], updateExisting);
      expect(result.run.state).toBe('completed');
      expect(told(result)).toEqual([
        ['created', 'Client created'],
        ['failed', NOT_PERMITTED],
        updateExisting ? ['updated', 'Client updated'] : ['skipped', 'Client with name Alpha already exists'],
        ['created', 'Client created'],
      ]);
      expect(await hidden()).toEqual(before);
    });

    it('refuses contact rows that match a hidden contact or name a hidden client', async () => {
      const before = await hidden();
      const mark = uuidv4().slice(0, 8);
      const result = await run('contacts', [
        { full_name: 'Cy', email: 'cy@x.example', client: 'Alpha', notes: 'changed', tags: 'Owned' },
        { full_name: 'Olive', email: 'olive@x.example', client: 'Alpha', notes: 'changed' },
        { full_name: `New ${mark}`, email: `new-${mark}@x.example`, client: 'Charlie', tags: 'Owned' },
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
    const importRunId = await queueCsvImport(db, { tenant, userId: user, entityType: 'contacts', rows });
    await revokeTestRole(db, tenant, role);
    await csvImportHandler('job', { tenantId: tenant, importRunId });
    expect((await readCsvImport(db, tenant, importRunId)).run).toMatchObject({ state: 'failed', failure_code: 'permission_denied', processed_rows: 0 });

    await grantUserPermissions(db, tenant, user, base);
    const second = await queueCsvImport(db, { tenant, userId: user, entityType: 'contacts', rows });
    await db('users').where({ tenant, user_id: user }).update({ is_inactive: true });
    await csvImportHandler('job', { tenantId: tenant, importRunId: second });
    expect((await readCsvImport(db, tenant, second)).run).toMatchObject({ state: 'failed', failure_code: 'requester_unavailable', processed_rows: 0 });
    expect(await db('contacts').where({ tenant }).where('email', 'like', 'late-%')).toEqual([]);
  });

  it('shows and controls a run only for its requester, while they hold the permission', async () => {
    const { importRunId } = await run('contacts', [
      { full_name: 'Mine', email: 'mine@x.example', client: 'Alpha' },
      { full_name: '', email: 'bad@x.example' },
    ], false);
    const page = { page: 1, pageSize: 10, onlyProblems: false };
    const everything = async () => [
      await actions.getCsvImportStatus(importRunId),
      await actions.getCsvImportResults(importRunId, page),
      await actions.cancelCsvImport(importRunId),
      await actions.uploadCsvImportRows(importRunId, 0, [{ full_name: 'x' }]),
      await actions.startCsvImport(importRunId),
    ];
    const gone = expect.objectContaining({ actionError: 'This import no longer exists.' });

    as(restrictedId);
    expect(await actions.getLatestCsvImport('contacts')).toMatchObject({ importRunId, state: 'completed', created: 1, failed: 1 });
    expect(await actions.getCsvImportResults(importRunId, page)).toMatchObject({
      total: 2,
      rows: [{ outcome: 'created', name: 'Mine', email: 'mine@x.example', originalData: null }, { outcome: 'failed', originalData: { email: 'bad@x.example' } }],
    });
    // Asking for another run through the paging argument changes nothing.
    const others = await run('contacts', [{ full_name: 'Admins', email: 'admins@x.example' }], false, adminId);
    expect(await actions.getCsvImportResults(importRunId, { ...page, importRunId: others.importRunId } as any)).toMatchObject({ total: 2 });

    // The saved contact has since moved to a client the user cannot see: its name is no longer shown.
    await db('contacts').where({ tenant, email: 'mine@x.example' }).update({ client_id: ids.charlie, full_name: 'Secret name' });
    const after = JSON.stringify(await actions.getCsvImportResults(importRunId, page));
    expect(after).not.toMatch(/Secret name|mine@x\.example/);
    await db('contacts').where({ tenant, email: 'mine@x.example' }).delete();

    as(adminId);
    expect(await everything()).toEqual([gone, gone, gone, gone, gone]);
    await actions.acknowledgeCsvImport(importRunId);
    expect((await readCsvImport(db, tenant, importRunId)).run.acknowledged_at).toBeNull();
    const stranger = await createUser(db, otherTenant);
    as(stranger, otherTenant);
    await grantUserPermissions(db, otherTenant, stranger, base);
    expect(await everything()).toEqual([gone, gone, gone, gone, gone]);

    await revokeTestRole(db, tenant, restrictedRole);
    as(restrictedId);
    const denied = expect.objectContaining({ permissionError: expect.any(String) });
    expect(await everything()).toEqual([denied, denied, denied, denied, denied]);
    expect(await actions.createCsvImport({ entityType: 'contacts', totalRows: 1, updateExisting: false })).toEqual(denied);
    expect(await actions.getLatestCsvImport('contacts')).toBeNull();
    restrictedRole = await grantUserPermissions(db, tenant, restrictedId, base.filter(({ action }) => action !== 'update'));
    expect(await actions.createCsvImport({ entityType: 'contacts', totalRows: 1, updateExisting: true })).toEqual(denied);
    expect(await actions.createCsvImport({ entityType: 'contacts', totalRows: 1, updateExisting: false })).toEqual({ importRunId: expect.any(String) });
    expect(await actions.createCsvImport({ entityType: 'tickets' as any, totalRows: 1, updateExisting: false })).toEqual(denied);
    await revokeTestRole(db, tenant, restrictedRole);
    restrictedRole = await grantUserPermissions(db, tenant, restrictedId, base);
  });

  it('the preview names only clients the user may see', async () => {
    as(restrictedId);
    expect(await checkExistingClients(['Alpha', 'Charlie', 'alpha', 'Nope'])).toEqual(['Alpha']);
    as(adminId);
    expect(((await checkExistingClients(['Alpha', 'Charlie'])) as string[]).sort()).toEqual(['Alpha', 'Charlie']);
  });
});
