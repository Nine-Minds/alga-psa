/** The ticket list export on a real database: what the filters and a selection put into the file, and for whom. */
import { randomUUID } from 'node:crypto';
import { writeSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { Knex } from 'knex';
import { createTestDbConnection, wireLocalTestDbEnv } from '../../../../test-utils/dbConfig';
import { captureExports, openExport, runExport, temporaryStorage } from '../../../../test-utils/recordsExportHarness';
import { grantUserPermissions } from '../../../../test-utils/rbacTestHelpers';
import { createTenant, createUser } from '../../../../test-utils/testDataFactory';

const ref = vi.hoisted(() => ({ knex: null as Knex | null, tenant: '', provider: null as any }));
vi.mock('@alga-psa/db', async (importOriginal) => ({
  ...await importOriginal<typeof import('@alga-psa/db')>(),
  getConnection: async () => ref.knex,
  createTenantKnex: async (tenant?: string) => ({ knex: ref.knex, tenant: tenant ?? ref.tenant }),
}));
vi.mock('@alga-psa/storage/StorageProviderFactory', async (importOriginal) => ({
  ...await importOriginal<typeof import('@alga-psa/storage/StorageProviderFactory')>(),
  StorageProviderFactory: { createProvider: async () => ref.provider },
}));

import {
  createAuthorizationBundle, createBundleAssignment, publishBundleRevision, upsertBundleRule,
} from '@alga-psa/authorization/bundles/service';
import { ticketListExport } from '@alga-psa/tickets/lib/recordsExport/ticketListExport';
import { registerTicketListViewProvider } from '@alga-psa/tickets/lib/ticketListViews';

const EVERYTHING = { boardFilterState: 'all', bundleView: 'individual', statusId: '__status_filter__:all' };
/** Set to a row count to add a measured run: rows against the database, seconds, and memory growth. */
const MEASURE_ROWS = Number(process.env.RECORDS_EXPORT_MEASURE_ROWS ?? 0);

describe('ticket list export', () => {
  let db: Knex;
  let tenant: string;
  let userId: string;
  let storage: ReturnType<typeof temporaryStorage>;
  const id = { client: randomUUID(), other: randomUUID(), third: randomUUID(), contact: randomUUID(), board: randomUUID(), open: randomUUID(), closed: randomUUID(), priority: randomUUID(), category: randomUUID(), subcategory: randomUUID() };
  const ticket = async (values: Record<string, unknown>) => {
    const ticket_id = randomUUID();
    await db('tickets').insert({
      tenant, ticket_id, ticket_number: ticket_id.slice(0, 8), title: 'Ticket', client_id: id.client, board_id: id.board,
      status_id: id.open, priority_id: id.priority, entered_by: userId, entered_at: new Date('2026-01-01T00:00:00Z'), ...values,
    });
    return ticket_id;
  };
  const bulk = (count: number, prefix: string) => db.raw(`
    INSERT INTO tickets (tenant, ticket_id, ticket_number, title, client_id, board_id, status_id, priority_id, entered_by, entered_at)
    SELECT ?::uuid, gen_random_uuid(), ? || n, 'Bulk ticket ' || n, ?::uuid, ?::uuid, ?::uuid, ?::uuid, ?::uuid, timestamptz '2020-01-01' + n * interval '1 minute'
    FROM generate_series(1, ?::int) n`, [tenant, prefix, id.other, id.board, id.open, id.priority, userId, count]);
  const read = (params: Record<string, unknown>, user = userId) => openExport(db, ticketListExport, { user_id: user, tenant }, params);

  beforeAll(async () => {
    wireLocalTestDbEnv();
    db = await createTestDbConnection();
    ref.knex = db;
    tenant = await createTenant(db, `Ticket export ${randomUUID().slice(0, 8)}`);
    ref.tenant = tenant;
    storage = temporaryStorage();
    ref.provider = storage.provider;
    captureExports();
    userId = await createUser(db, tenant, { first_name: 'Ada', last_name: 'Admin' });
    await grantUserPermissions(db, tenant, userId, [{ resource: 'ticket', action: 'read' }]);
    await db('clients').insert([
      { tenant, client_id: id.client, client_name: 'Acme', billing_cycle: 'monthly', is_tax_exempt: false },
      { tenant, client_id: id.other, client_name: 'Globex', billing_cycle: 'monthly', is_tax_exempt: false },
      { tenant, client_id: id.third, client_name: 'Initech', billing_cycle: 'monthly', is_tax_exempt: false },
    ]);
    await db('contacts').insert({ tenant, contact_name_id: id.contact, full_name: 'Carl Contact', client_id: id.client, email: 'carl@example.com', is_inactive: false });
    await db('boards').insert({ tenant, board_id: id.board, board_name: 'Support', is_default: true, is_inactive: false });
    await db('priorities').insert({ tenant, priority_id: id.priority, priority_name: 'High', item_type: 'ticket', color: '#EF4444', order_number: 10, created_by: userId });
    const status = { tenant, board_id: id.board, status_type: 'ticket', created_by: userId };
    await db('statuses').insert([
      { ...status, status_id: id.open, name: 'New', is_closed: false, is_default: true, order_number: 10 },
      { ...status, status_id: id.closed, name: 'Done', is_closed: true, is_default: false, order_number: 20 },
    ]);
    await db('categories').insert({ tenant, category_id: id.category, category_name: 'Hardware', board_id: id.board, created_by: userId });
    await db('categories').insert({ tenant, category_id: id.subcategory, category_name: 'Printer', board_id: id.board, parent_category: id.category, created_by: userId });
  }, 900_000);
  afterAll(async () => {
    await db?.destroy();
    storage?.remove();
  });

  it('writes every column of the list, resolved to names, in the order of the list', async () => {
    const full = await ticket({
      ticket_number: 'FULL-1', title: 'Toner, "black"', contact_name_id: id.contact, status_id: id.closed, is_closed: true,
      category_id: id.category, subcategory_id: id.subcategory, assigned_to: userId, updated_by: userId, closed_by: userId,
      closed_at: new Date('2026-02-01T10:00:00Z'), due_date: new Date('2026-01-31T10:00:00Z'), response_state: 'awaiting_client', ticket_origin: 'client_portal',
    });
    const bare = await ticket({ ticket_number: 'BARE-1', entered_at: new Date('2026-01-02T00:00:00Z') });
    for (const text of ['b-tag', 'a-tag']) {
      const tag_id = randomUUID();
      await db('tag_definitions').insert({ tenant, tag_id, tag_text: text, tagged_type: 'ticket' });
      await db('tag_mappings').insert({ tenant, mapping_id: randomUUID(), tag_id, tagged_id: full, tagged_type: 'ticket' });
    }
    const { record, headers, rows } = await runExport(db, storage.basePath, {
      tenant, userId, source: 'tickets', params: { mode: 'selected', ticketIds: [full, bare], sortBy: 'entered_at', sortDirection: 'desc' },
    });
    expect(record).toMatchObject({ state: 'completed', rowCounts: { tickets: 2 } });
    expect(record.artifacts[0].fileName).toMatch(/^tickets-export-\d{4}-\d\d-\d\d\.csv$/);
    expect(headers).toEqual(['Ticket Number', 'Title', 'Status', 'Is Closed', 'Priority', 'Board', 'Category', 'Subcategory', 'Client', 'Contact',
      'Contact Group', 'Assigned To', 'Assigned Team', 'Entered By', 'Updated By', 'Closed By', 'Entered At', 'Updated At', 'Last Activity',
      'Closed At', 'Due Date', 'Response State', 'Ticket Origin', 'Tags']);
    expect(rows.map((row) => row['Ticket Number'])).toEqual(['BARE-1', 'FULL-1']);
    expect(rows[1]).toMatchObject({
      Title: 'Toner, "black"', Status: 'Done', 'Is Closed': 'Yes', Priority: 'High', Board: 'Support', Category: 'Hardware', Subcategory: 'Printer',
      Client: 'Acme', Contact: 'Carl Contact', 'Assigned To': 'Ada Admin', 'Entered By': 'Ada Admin', 'Updated By': 'Ada Admin', 'Closed By': 'Ada Admin',
      'Entered At': '2026-01-01T00:00:00.000Z', 'Closed At': '2026-02-01T10:00:00.000Z', 'Due Date': '2026-01-31T10:00:00.000Z',
      'Response State': 'Awaiting Client', 'Ticket Origin': 'Client Portal', Tags: 'a-tag, b-tag',
    });
    expect(rows[0]).toMatchObject({ 'Is Closed': 'No', Contact: '', Subcategory: '', 'Closed At': '', Tags: '' });
  });

  it('applies the filters of the list and writes only the chosen fields', async () => {
    await ticket({ ticket_number: 'INITECH-1', client_id: id.third });
    await ticket({ ticket_number: 'INITECH-2', client_id: id.third, status_id: id.closed });
    const { headers, rows } = await read({ mode: 'matching', filters: { ...EVERYTHING, statusId: 'open', clientId: id.third }, fields: ['client', 'ticket_number', 'nonsense'] });
    expect(headers).toEqual(['Ticket Number', 'Client']);
    expect(rows).toEqual([{ 'Ticket Number': 'INITECH-1', Client: 'Initech' }]);
  });

  it('refuses a request that would export nothing or is not one', async () => {
    for (const params of [
      { mode: 'selected', ticketIds: [] }, { mode: 'selected', ticketIds: ['x'] }, { mode: 'matching' }, {},
      { mode: 'matching', filters: EVERYTHING, fields: [] }, { mode: 'matching', filters: { boardFilterState: 'some' } },
    ]) await expect(read(params)).rejects.toMatchObject({ recordsExportRefusal: 'INVALID' });
  });

  it('keeps to the named view the reader is looking at', async () => {
    const mine = await ticket({ ticket_number: 'VIEW-1', assigned_to: userId });
    const theirs = await ticket({ ticket_number: 'VIEW-2' });
    registerTicketListViewProvider('test', () => [{ key: 'unassigned', labelKey: '', defaultLabel: '', clauses: [{ path: 'assigned_to', operator: 'is_empty' }] }]);
    try {
      const numbers = (await read({ mode: 'matching', filters: { ...EVERYTHING, listView: 'unassigned' } })).rows.map((row) => row['Ticket Number']);
      expect(numbers).toContain('VIEW-2');
      expect(numbers).not.toContain('VIEW-1');
      // The worker does not have to know the view.
      const params = await ticketListExport.prepare!(db, tenant, { user_id: userId, tenant, user_type: 'internal', roles: [] } as any,
        ticketListExport.parseParams({ mode: 'matching', filters: { ...EVERYTHING, listView: 'unassigned' } }));
      expect(params.filters).not.toHaveProperty('listView');
    } finally {
      registerTicketListViewProvider('test', () => null);
      await db('tickets').where({ tenant }).whereIn('ticket_id', [mine, theirs]).delete();
    }
  });

  it('leaves restricted fields blank and foreign tickets out', async () => {
    const reader = await createUser(db, tenant, { first_name: 'Rita', last_name: 'Restricted' });
    const bundle = await createAuthorizationBundle(db, { tenant, name: `redact-${randomUUID()}`, actorUserId: userId });
    await upsertBundleRule(db, {
      tenant, bundleId: bundle.bundleId, revisionId: bundle.revisionId, resourceType: 'ticket', action: 'read', templateKey: 'selected_clients',
      config: { selectedClientIds: [id.client], redactedFields: ['title', 'contact_name_id', 'assigned_to'] }, actorUserId: userId,
    });
    await publishBundleRevision(db as any, { tenant, bundleId: bundle.bundleId, revisionId: bundle.revisionId, actorUserId: userId });
    await createBundleAssignment(db, { tenant, bundleId: bundle.bundleId, targetType: 'user', targetId: reader, actorUserId: userId });
    const secret = await ticket({ ticket_number: 'SECRET-1', title: 'Do not show', contact_name_id: id.contact, assigned_to: userId });
    const foreign = await ticket({ ticket_number: 'FOREIGN-1', client_id: id.other });
    const { rows } = await read({ mode: 'selected', ticketIds: [secret, foreign] }, reader);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ 'Ticket Number': 'SECRET-1', Title: 'Restricted ticket', Contact: '', 'Assigned To': '', Client: 'Acme', Tags: '' });
  });

  it('has no last row: ten thousand and fifty tickets, and a ticked one far down the list', async () => {
    await bulk(10_050, 'BULK-');
    const count = async () => Number((await db('tickets').where({ tenant, client_id: id.other }).count('* as n').first())!.n);
    const { rows } = await read({ mode: 'matching', filters: { ...EVERYTHING, clientId: id.other }, fields: ['ticket_number'] });
    expect(rows).toHaveLength(await count());
    expect(new Set(rows.map((row) => row['Ticket Number'])).size).toBe(rows.length);
    // The oldest ticket is the last of the list, which is newest first.
    const { ticket_id } = await db('tickets').where({ tenant, ticket_number: 'BULK-1' }).first('ticket_id');
    expect((await read({ mode: 'selected', ticketIds: [ticket_id], fields: ['ticket_number'] })).rows).toEqual([{ 'Ticket Number': 'BULK-1' }]);
  }, 300_000);

  it.runIf(MEASURE_ROWS > 0)('writes a large list in bounded memory', async () => {
    await bulk(MEASURE_ROWS, 'LARGE-');
    await db.raw('ANALYZE tickets');
    globalThis.gc?.();
    const start = process.memoryUsage();
    const peak = { heapUsed: 0, rss: 0 };
    const sampler = setInterval(() => {
      const now = process.memoryUsage();
      peak.heapUsed = Math.max(peak.heapUsed, now.heapUsed);
      peak.rss = Math.max(peak.rss, now.rss);
    }, 100);
    const began = Date.now();
    const { record } = await runExport(db, storage.basePath, { tenant, userId, source: 'tickets', params: { mode: 'matching', filters: EVERYTHING } });
    clearInterval(sampler);
    const mb = (bytes: number) => Math.round(bytes / 1024 / 1024);
    const inDatabase = Number((await db('tickets').where({ tenant }).count('* as n').first())!.n);
    // Past vitest, which keeps the output of a passing test to itself.
    writeSync(1, `RECORDS_EXPORT_MEASURE ${JSON.stringify({
      rows: record.rowCounts.tickets, inDatabase, seconds: (Date.now() - began) / 1000, fileMb: mb(record.artifacts[0]?.size ?? 0),
      heapGrowthMb: mb(peak.heapUsed - start.heapUsed), rssGrowthMb: mb(peak.rss - start.rss),
    })}\n`);
    expect(record).toMatchObject({ state: 'completed', rowCounts: { tickets: inDatabase } });
  }, 1_800_000);
});
