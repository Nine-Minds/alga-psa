/**
 * Tickets CSV import as a job of the migration engine, on a real database with real roles and bundles: what a row
 * creates, what it refuses, and what it never leaves behind. Closed and dated rows are in
 * ticketImportHistorical.integration.test.ts, name-only contacts in ticketImportContactNameOnly.integration.test.ts.
 */
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Knex } from 'knex';
import { createTestDbConnection } from '../../../../test-utils/dbConfig';
import { captureJobs, runImport, useDirectDatabaseEndpoint } from '../../../../test-utils/recordsImportHarness';
import { grantUserPermissions, revokeTestRole } from '../../../../test-utils/rbacTestHelpers';
import { createClient, createTenant, createUser } from '../../../../test-utils/testDataFactory';
import { createAuthorizationBundle, createBundleAssignment, publishBundleRevision, upsertBundleRule } from '@alga-psa/authorization/bundles/service';

const ref = vi.hoisted(() => ({ knex: null as Knex | null, events: [] as any[], onEvent: null as null | (() => void), user: null as any }));
vi.mock('@alga-psa/db', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@alga-psa/db')>();
  return { ...actual, createTenantKnex: vi.fn(async (tenant?: string) => ({ knex: ref.knex, tenant })) };
});
vi.mock('@alga-psa/event-bus/publishers', async (importOriginal) => {
  const capture = vi.fn(async (event: any) => { ref.events.push(event); ref.onEvent?.(); });
  return { ...(await importOriginal<any>()), publishEvent: capture, publishWorkflowEvent: capture, publishBuiltWorkflowPayload: capture };
});

// The dialog's reference data, read as the signed-in user it would be read for.
vi.mock('@alga-psa/auth', async (importOriginal) => ({
  ...(await importOriginal<any>()),
  withAuth: (action: any) => (...args: any[]) => action(ref.user, { tenant: ref.user.tenant }, ...args),
}));

import { parseCSV } from '@alga-psa/core';
import * as imports from '@alga-psa/jobs/lib/migrations/recordsImport/service';
import { getTicketImportReferenceData } from '@alga-psa/tickets/actions/ticketImportActions';
import { buildTicketImportFile } from '@alga-psa/tickets/lib/recordsImport/ticketImportFile';
import { processTicketRows, validateTicketImportData } from '@alga-psa/tickets/lib/ticketImportUtils';

// RECORDS_IMPORT_MEASURE_ROWS=20000 makes the whole-file case the measurement in the plan folder.
const FILE_ROWS = Number(process.env.RECORDS_IMPORT_MEASURE_ROWS || 1000);

const NOT_PERMITTED = 'You do not have permission to import this row.';
const NO_CREATE = { statuses: [] as string[], priorities: [] as string[], categories: [] as string[] };
const TICKETS = [{ resource: 'ticket', action: 'create' }, { resource: 'ticket', action: 'read' }, { resource: 'tag', action: 'create' }];
const EVERYTHING = [
  ...TICKETS, { resource: 'client', action: 'create' }, { resource: 'contact', action: 'create' },
  { resource: 'priority', action: 'create' }, { resource: 'ticket_settings', action: 'update' },
];

describe('tickets CSV import', () => {
  let db: Knex;
  let tenant: string;
  let adminId: string;
  let plainId: string;
  let restrictedId: string;
  const ids = {
    board: randomUUID(), otherBoard: randomUUID(), itilBoard: randomUUID(), open: randomUUID(), otherOpen: randomUUID(), itilOpen: randomUUID(),
    normal: randomUUID(), itilMedium: randomUUID(), network: randomUUID(), alpha: '', charlie: '', ann: randomUUID(), cy: randomUUID(),
  };

  const table = (name: string) => db(name).where({ tenant });
  const run = (rows: Array<Record<string, unknown>>, { userId = adminId, boardId = ids.board, create = {} }: {
    userId?: string; boardId?: string; create?: Partial<typeof NO_CREATE>;
  } = {}) => runImport(db, { tenant, userId, recordType: 'tickets', rows, options: { boardId, create: { ...NO_CREATE, ...create } } });
  const told = (result: Awaited<ReturnType<typeof run>>) => result.rows.map((row) => (row.outcome === 'created' ? 'created' : row.messageKey));
  const ticket = (title: string) => table('tickets').where({ title }).first();
  const count = async (name: string) => Number((await table(name).count('* as n').first() as any).n);
  const counts = async () => Object.fromEntries(await Promise.all(
    ['tickets', 'clients', 'contacts', 'statuses', 'priorities', 'categories'].map(async (name) => [name, await count(name)]),
  ));
  const key = (name: string) => `features/tickets:errors.import.${name}`;

  beforeAll(async () => {
    db = await createTestDbConnection();
    useDirectDatabaseEndpoint();
    ref.knex = db;
    tenant = await createTenant(db, 'CSV tickets');
    [adminId, plainId, restrictedId] = [await createUser(db, tenant), await createUser(db, tenant), await createUser(db, tenant)];
    await grantUserPermissions(db, tenant, adminId, EVERYTHING);
    await grantUserPermissions(db, tenant, plainId, TICKETS);
    await grantUserPermissions(db, tenant, restrictedId, EVERYTHING);
    ids.alpha = await createClient(db, tenant, 'Alpha');
    ids.charlie = await createClient(db, tenant, 'Charlie');
    await db('contacts').insert([
      { tenant, contact_name_id: ids.ann, full_name: 'Ann', client_id: ids.alpha, email: 'ann@x.example', is_inactive: false },
      { tenant, contact_name_id: ids.cy, full_name: 'Cy', client_id: ids.charlie, email: 'cy@x.example', is_inactive: false },
    ]);
    await db('boards').insert([
      { tenant, board_id: ids.board, board_name: 'Support', is_default: true },
      { tenant, board_id: ids.otherBoard, board_name: 'Projects', is_default: false },
      { tenant, board_id: ids.itilBoard, board_name: 'ITIL Desk', is_default: false, priority_type: 'itil', category_type: 'itil' },
    ]);
    await db('statuses').insert(([[ids.open, ids.board], [ids.otherOpen, ids.otherBoard], [ids.itilOpen, ids.itilBoard]] as const).map(([status_id, board_id]) => ({
      tenant, status_id, board_id, name: 'Open', status_type: 'ticket', item_type: 'ticket', order_number: 1, is_default: true, is_closed: false,
    })));
    await db('priorities').insert([
      { tenant, priority_id: ids.normal, priority_name: 'Normal', item_type: 'ticket', order_number: 1, color: '#808080', created_by: adminId },
      {
        tenant, priority_id: ids.itilMedium, priority_name: 'P3 - Medium', item_type: 'ticket', order_number: 50, color: '#808080', created_by: adminId,
        is_from_itil_standard: true, itil_priority_level: 3,
      },
    ]);
    await db('categories').insert({ tenant, category_id: ids.network, category_name: 'Network', board_id: ids.otherBoard, created_by: adminId });

    const bundle = await createAuthorizationBundle(db, { tenant, name: 'alpha only', actorUserId: adminId });
    for (const resourceType of ['client', 'contact', 'ticket']) {
      await upsertBundleRule(db, {
        tenant, bundleId: bundle.bundleId, revisionId: bundle.revisionId, resourceType, action: 'read',
        templateKey: 'selected_clients', config: { selectedClientIds: [ids.alpha] }, actorUserId: adminId,
      });
    }
    await publishBundleRevision(db as any, { tenant, bundleId: bundle.bundleId, revisionId: bundle.revisionId, actorUserId: adminId });
    await createBundleAssignment(db, { tenant, bundleId: bundle.bundleId, targetType: 'user', targetId: restrictedId, actorUserId: adminId });
  }, 900_000);
  afterAll(async () => { await db?.destroy(); });
  beforeEach(() => { captureJobs(); ref.events.length = 0; ref.onEvent = null; });

  it('creates a ticket with the board\'s defaults, its tags and no announcement', async () => {
    const result = await run([{
      title: ' Printer offline ', description: 'It smokes', client: 'Alpha', client_id: ids.alpha, contact_id: ids.ann, due_date: '2030-01-31T10:00:00.000Z',
      tags: ['Urgent', 'urgent', 'Printer'],
    }]);
    const saved = await ticket('Printer offline');
    expect(result.job.state).toBe('completed');
    expect(result.rows[0]).toMatchObject({
      outcome: 'created', recordId: saved.ticket_id, warnings: [], messageKey: 'features/tickets:importDialog.rowCreated', messageParams: { number: saved.ticket_number },
    });
    expect(saved).toMatchObject({
      client_id: ids.alpha, contact_name_id: ids.ann, board_id: ids.board, status_id: ids.open, priority_id: ids.normal, category_id: null,
      source: 'csv_import', entered_by: adminId, is_closed: false, attributes: expect.objectContaining({ description: 'It smokes' }),
    });
    expect(new Date(saved.due_date).toISOString()).toBe('2030-01-31T10:00:00.000Z');
    expect((await db('tag_mappings as m').join('tag_definitions as d', function () { this.on('d.tenant', 'm.tenant').andOn('d.tag_id', 'm.tag_id'); })
      .where({ 'm.tenant': tenant, 'm.tagged_id': saved.ticket_id }).pluck('d.tag_text')).sort()).toEqual(['Printer', 'Urgent']);
    expect(ref.events.map((event) => event.eventType).filter((type) => type.startsWith('TICKET'))).toEqual([]);
  });

  it('refuses each bad row for its own reason and imports the rows around them', async () => {
    const leadless = randomUUID();
    await db('teams').insert({ tenant, team_id: leadless, team_name: 'Leadless', manager_id: null });
    const before = await counts();
    const good = { client_id: ids.alpha };
    const result = await run([
      { ...good, title: 'Bad rows: first' },
      { ...good, title: ' ' },
      { title: 'No client' },
      { title: 'Unknown client', client_id: randomUUID() },
      { ...good, title: 'Status of another board', status_id: ids.otherOpen },
      { ...good, title: 'ITIL priority', priority_id: ids.itilMedium },
      { ...good, title: 'Category of another board', category_id: ids.network },
      { ...good, title: 'Leadless team', assigned_team_id: leadless },
      { ...good, title: 'Unknown team', assigned_team_id: randomUUID() },
      { ...good, title: 'Unknown agent', assigned_to: randomUUID() },
      { ...good, title: 'Closed', is_closed: true },
      { ...good, title: 'From the future', entered_at: '2999-01-01T00:00:00.000Z' },
      { ...good, title: 'Not an id', priority_id: 'high' },
      { ...good, title: 'Bad rows: last' },
    ]);
    expect(told(result)).toEqual([
      'created',
      key('titleMissing'),
      key('clientMissing'),
      'common:recordsImport.rowNotPermitted',
      key('statusNotOnBoard'),
      'features/tickets:errors.ticket.priorityItilBoardCustom',
      'features/tickets:errors.boardFields.categoryWrongBoard',
      key('teamLeadMissing'),
      'features/tickets:errors.action.teamNotFound',
      'features/tickets:errors.action.assigneeInvalid',
      key('noClosedStatus'),
      key('dateInFuture'),
      key('invalidValue'),
      'created',
    ]);
    expect(result.rows[5].messageParams).toEqual({ priority: 'P3 - Medium', board: 'Support' });
    expect(await counts()).toEqual({ ...before, tickets: before.tickets + 2 });
  });

  it('creates new clients, contacts, statuses, priorities and categories once, and finds them again in a second file', async () => {
    const before = await counts();
    const lastOrder = async (name: string, scope: object) => Number((await table(name).where(scope).max('order_number as max').first() as any).max);
    const [statusOrder, priorityOrder] = [await lastOrder('statuses', { board_id: ids.board }), await lastOrder('priorities', { item_type: 'ticket' })];
    const row = {
      new_client: 'Wonderland', new_client_type: 'individual', new_contact: 'Alice', new_status: 'Waiting', new_priority: 'Curious', new_category: 'Tea',
    };
    const create = { statuses: ['Waiting'], priorities: ['Curious'], categories: ['Tea'] };
    expect(told(await run([
      { ...row, title: 'New names 1' },
      { ...row, title: 'New names 2', new_client: 'WONDERLAND', new_contact: 'alice', new_status: 'waiting', new_priority: 'curious', new_category: ' tea ' },
    ], { create }))).toEqual(['created', 'created']);
    expect(told(await run([{ ...row, title: 'New names 3' }], { create }))).toEqual(['created']);

    expect(await counts()).toEqual({
      tickets: before.tickets + 3, clients: before.clients + 1, contacts: before.contacts + 1,
      statuses: before.statuses + 1, priorities: before.priorities + 1, categories: before.categories + 1,
    });
    const [client, status, priority, category] = [
      await table('clients').where({ client_name: 'Wonderland' }).first(), await table('statuses').where({ name: 'Waiting' }).first(),
      await table('priorities').where({ priority_name: 'Curious' }).first(), await table('categories').where({ category_name: 'Tea' }).first(),
    ];
    expect(client).toMatchObject({ client_type: 'individual', is_inactive: false });
    expect(await table('client_billing_profiles').where({ client_id: client.client_id, is_default: true })).toHaveLength(1);
    expect(status).toMatchObject({ board_id: ids.board, status_type: 'ticket', is_closed: false, is_default: false, order_number: statusOrder + 1, created_by: adminId });
    expect(priority).toMatchObject({ item_type: 'ticket', is_from_itil_standard: false, order_number: priorityOrder + 1, created_by: adminId });
    expect(category).toMatchObject({ board_id: ids.board, parent_category: null, created_by: adminId });
    for (const title of ['New names 1', 'New names 2', 'New names 3']) {
      expect(await ticket(title)).toMatchObject({
        client_id: client.client_id, status_id: status.status_id, priority_id: priority.priority_id, category_id: category.category_id,
      });
    }
    expect(ref.events.filter((event) => event.eventType === 'CONTACT_CREATED')).toHaveLength(1);
  });

  it('refuses rows that need something created which the user may not create, and creates nothing', async () => {
    const before = await counts();
    const good = { client_id: ids.alpha };
    const result = await run([
      { ...good, title: 'x', new_status: 'Forbidden' },
      { ...good, title: 'x', new_priority: 'Forbidden' },
      { ...good, title: 'x', new_category: 'Forbidden' },
      { title: 'x', new_client: 'Forbidden' },
      { ...good, title: 'x', new_contact: 'Forbidden' },
      // Nothing new is needed: names that exist by now are simply used.
      { ...good, title: 'Plain user', new_status: 'OPEN', new_priority: 'normal', new_contact: 'ann' },
    ], { userId: plainId, create: { statuses: ['Forbidden', 'Open'], priorities: ['Forbidden', 'Normal'], categories: ['Forbidden'] } });
    expect(told(result)).toEqual([
      key('createNotPermitted'), key('createNotPermitted'), key('createNotPermitted'),
      'common:recordsImport.rowNotPermitted', 'common:recordsImport.rowNotPermitted', 'created',
    ]);
    expect(await ticket('Plain user')).toMatchObject({ status_id: ids.open, priority_id: ids.normal, contact_name_id: ids.ann });
    expect(await counts()).toEqual({ ...before, tickets: before.tickets + 1 });
  });

  it('creates no priority or category on an ITIL board, and none that was not confirmed', async () => {
    const before = await counts();
    const good = { client_id: ids.alpha, title: 'x' };
    expect(told(await run([
      { ...good, new_priority: 'Own' }, { ...good, new_category: 'Own' }, { ...good, title: 'On ITIL' },
    ], { boardId: ids.itilBoard, create: { priorities: ['Own'], categories: ['Own'] } }))).toEqual([
      key('priorityOnItilBoard'), key('categoryOnItilBoard'), 'created',
    ]);
    expect(await ticket('On ITIL')).toMatchObject({ priority_id: ids.itilMedium, board_id: ids.itilBoard });
    expect(told(await run([{ ...good, new_status: 'Smuggled' }]))).toEqual([key('nameNotConfirmed')]);
    expect(await counts()).toEqual({ ...before, tickets: before.tickets + 1 });
  });

  it('refuses a file that asks for more than 200 new names of a kind', async () => {
    const names = (length: number) => Array.from({ length }, (_, index) => `Status ${index}`);
    await expect(run([{ title: 'x', client_id: ids.alpha }], { create: { statuses: names(201) } })).rejects.toThrow(/At most 200/);
    // Repeats in other capitals are the same name.
    expect(told(await run([{ title: 'Capped', client_id: ids.alpha }], { create: { statuses: [...names(200), 'STATUS 1'] } }))).toEqual(['created']);
  });

  it('leaves nothing behind from a row that fails after it created something', async () => {
    const before = await counts();
    const result = await run([
      // The agent is only checked when the ticket itself is written, after everything the row names was created.
      { title: 'x', new_client: 'Ghost', new_contact: 'Ghost', new_status: 'Ghost', assigned_to: randomUUID() },
      { title: 'After the ghost', client_id: ids.alpha, new_status: 'Ghost' },
    ], { create: { statuses: ['Ghost'] } });
    expect(told(result)).toEqual(['features/tickets:errors.action.assigneeInvalid', 'created']);
    expect(ref.events).toEqual([]);
    expect(await counts()).toEqual({ ...before, tickets: before.tickets + 1, statuses: before.statuses + 1 });
    const status = await table('statuses').where({ name: 'Ghost' }).first();
    expect((await ticket('After the ghost')).status_id).toBe(status.status_id);
  });

  it('imports a ticket without the contact of another client, and says so', async () => {
    const result = await run([{ title: 'Wrong contact', client_id: ids.alpha, contact_id: ids.cy }]);
    expect(result.rows[0]).toMatchObject({ outcome: 'created', warnings: [{ key: key('contactCleared') }] });
    expect((await ticket('Wrong contact')).contact_name_id).toBeNull();
  });

  it('imports a ticket without a contact who has no client, and says so', async () => {
    const contactId = randomUUID();
    await db('contacts').insert({ tenant, contact_name_id: contactId, full_name: 'Loose', client_id: null, email: 'loose@x.example', is_inactive: false });
    const result = await run([{ title: 'Clientless contact', client_id: ids.alpha, contact_id: contactId }]);
    expect(result.rows[0]).toMatchObject({ outcome: 'created', warnings: [{ key: key('contactCleared') }] });
    expect((await ticket('Clientless contact')).contact_name_id).toBeNull();
  });

  it('files a merged client\'s rows under the client it was merged into, and refuses an inactive client', async () => {
    const oldAlpha = await createClient(db, tenant, 'Old Alpha');
    const oldCharlie = await createClient(db, tenant, 'Old Charlie');
    const dormant = await createClient(db, tenant, 'Dormant');
    await table('clients').whereIn('client_id', [oldAlpha, oldCharlie, dormant]).update({ is_inactive: true });
    await table('clients').where({ client_id: oldAlpha }).update({ merged_into_client_id: ids.alpha, merged_at: new Date() });
    await table('clients').where({ client_id: oldCharlie }).update({ merged_into_client_id: ids.charlie, merged_at: new Date() });
    // The preview lists active clients only, so these names reach the import as new ones.
    const before = await counts();
    const result = await run([
      { title: 'Merged by name', new_client: 'Old Alpha' },
      { title: 'Merged by id', client_id: oldAlpha },
      { title: 'x', new_client: 'Dormant' },
      { title: 'x', client_id: dormant },
    ]);
    expect(told(result)).toEqual(['created', 'created', key('clientInactive'), key('clientInactive')]);
    expect(result.rows[0].warnings).toEqual([expect.objectContaining({ key: key('clientMerged'), params: { name: 'Old Alpha', target: 'Alpha' } })]);
    expect((await ticket('Merged by name')).client_id).toBe(ids.alpha);
    expect((await ticket('Merged by id')).client_id).toBe(ids.alpha);
    expect(await counts()).toEqual({ ...before, tickets: before.tickets + 2 });

    // A merged client the user cannot see: the same answer as a missing one.
    const hidden = await run([{ title: 'x', new_client: 'Old Charlie' }, { title: 'x', client_id: oldCharlie }], { userId: restrictedId });
    expect(hidden.rows.map((row) => [row.outcome, row.message])).toEqual(Array(2).fill(['failed', NOT_PERMITTED]));
  });

  it('creates a new contact rather than reusing an inactive one of the same name', async () => {
    const dormantContact = randomUUID();
    await db('contacts').insert({ tenant, contact_name_id: dormantContact, full_name: 'Bo', client_id: ids.alpha, email: 'bo@x.example', is_inactive: true });
    const result = await run([{ title: 'For Bo', client_id: ids.alpha, new_contact: 'Bo' }]);
    expect(result.rows[0].outcome).toBe('created');
    const contactId = (await ticket('For Bo')).contact_name_id;
    expect(contactId).not.toBe(dormantContact);
    expect(await table('contacts').where({ contact_name_id: contactId }).first()).toMatchObject({ full_name: 'Bo', is_inactive: false });
  });

  it('gives a limited user one answer for a hidden and a missing client or contact', async () => {
    const before = await counts();
    const rows = [
      { title: 'x', client_id: ids.charlie },
      { title: 'x', client_id: randomUUID() },
      { title: 'x', new_client: 'charlie' },
      { title: 'x', new_client: 'No such client' }, // may be created, but they could not see it afterwards
      { title: 'x', client_id: ids.alpha, contact_id: ids.cy },
      { title: 'x', client_id: ids.alpha, contact_id: randomUUID() },
      { title: 'Limited', client_id: ids.alpha, contact_id: ids.ann },
    ];
    const result = await run(rows, { userId: restrictedId });
    expect(result.rows.slice(0, 6).map((row) => [row.outcome, row.message])).toEqual(Array(6).fill(['failed', NOT_PERMITTED]));
    expect(result.rows[6].outcome).toBe('created');
    expect(await counts()).toEqual({ ...before, tickets: before.tickets + 1 });
  });

  it('names imported tickets in the results only while the user may see them', async () => {
    const { migrationJobId } = await run([{ title: 'Mine', client: 'Alpha', client_id: ids.alpha }], { userId: restrictedId });
    const page = { page: 1, pageSize: 10, onlyProblems: false };
    const user = { user_id: restrictedId, tenant, user_type: 'internal', roles: [] } as any;
    expect((await imports.getRecordsImportResults(db, tenant, user, migrationJobId, page)).rows).toMatchObject([{ name: 'Mine', detail: 'Alpha' }]);
    await table('tickets').where({ title: 'Mine' }).update({ client_id: ids.charlie, title: 'Secret' });
    const later = await imports.getRecordsImportResults(db, tenant, user, migrationJobId, page);
    expect(later.rows).toMatchObject([{ name: null, detail: null, recordId: null }]);
  });

  it('ends with the counts of the file, from the user\'s CSV to the database', async () => {
    await db('teams').insert({ tenant, team_id: randomUUID(), team_name: 'No lead', manager_id: null });
    // Of every 1,000 rows one belongs to a client the user skips and one names a team without a lead.
    const lines = Array.from({ length: FILE_ROWS }, (_, index) => {
      const client = index % 1000 === 998 ? 'Nobody' : 'Alpha';
      return `Bulk ${index},${client},${index % 3 ? 'Bulk status' : 'Open'},Normal,${index % 1000 === 999 ? 'No lead' : ''},Bulk person ${index % 50}`;
    });
    const special = Math.floor(FILE_ROWS / 1000);
    const [headers, ...cells] = parseCSV(`title,client,status,priority,assigned_team,contact\n${lines.join('\n')}\n`) as string[][];
    const source = cells.map((row) => Object.fromEntries(headers.map((header, index) => [header, row[index]])));
    ref.user = { user_id: adminId, tenant, user_type: 'internal', roles: [] };
    const reference = await getTicketImportReferenceData();
    const found = validateTicketImportData(source, reference, ids.board);
    expect(found).toMatchObject({ unmatchedClients: special ? ['Nobody'] : [], unmatchedStatuses: ['Bulk status'] });
    const { tickets } = processTicketRows(
      source, reference, ids.board,
      [{ originalClientName: 'Nobody', action: 'skip' }], [],
      [{ originalStatusName: 'Bulk status', boardId: ids.board, action: 'create' }], [], [],
      found.unmatchedContacts.map((contact) => ({
        resolutionKey: contact.resolutionKey, originalContactName: contact.contactName, originalClientName: contact.clientName, action: 'create',
      })), [], [], false,
    );
    const { rows, create } = buildTicketImportFile(tickets, source, []);

    const started = Date.now();
    const result = await run(rows, { create });
    const seconds = Math.round((Date.now() - started) / 1000);
    const created = FILE_ROWS - 2 * special;
    if (process.env.RECORDS_IMPORT_MEASURE_ROWS) process.stderr.write(`RECORDS_IMPORT_MEASUREMENT ${JSON.stringify({ rows: FILE_ROWS, seconds, ...result.counts })}\n`);
    expect(result.counts).toEqual({ planned: FILE_ROWS - special, created, updated: 0, skipped: 0, failed: special });
    const bulk = () => table('tickets').where('title', 'like', 'Bulk %');
    expect(await bulk().countDistinct({ titles: 'title', numbers: 'ticket_number' }).first()).toEqual({ titles: String(created), numbers: String(created) });
    expect(await table('contacts').where('full_name', 'like', 'Bulk person %')).toHaveLength(50);
    expect(await table('statuses').where({ name: 'Bulk status' })).toHaveLength(1);
  }, FILE_ROWS > 1000 ? 3_600_000 : 120_000);

  it('creates the tickets again when the same file is imported twice', async () => {
    const rows = [{ title: 'Twice', client_id: ids.alpha }, { title: 'Twice', client_id: ids.alpha }];
    expect(told(await run(rows))).toEqual(['created', 'created']);
    expect(told(await run(rows))).toEqual(['created', 'created']);
    expect(await table('tickets').where({ title: 'Twice' })).toHaveLength(4);
  });

  it('refuses the row whose tags the user may not create', async () => {
    const userId = await createUser(db, tenant);
    await grantUserPermissions(db, tenant, userId, TICKETS.filter(({ resource }) => resource !== 'tag'));
    expect(told(await run([{ title: 'Tagged', client_id: ids.alpha, tags: ['Never seen'] }], { userId }))).toEqual(['common:recordsImport.tagsNotPermitted']);
    expect(await ticket('Tagged')).toBeUndefined();
  });

  it('stops when the user loses the right to create tickets, and keeps what was saved', async () => {
    const userId = await createUser(db, tenant);
    const role = await grantUserPermissions(db, tenant, userId, TICKETS);
    let revoked: Promise<void> | undefined;
    ref.onEvent = () => { revoked ??= revokeTestRole(db, tenant, role); }; // the first row's tag
    const result = await run(Array.from({ length: 40 }, (_, index) => ({
      title: `Revoked ${index}`, client_id: ids.alpha, ...(index === 0 ? { tags: ['First'] } : {}),
    })), { userId });
    await revoked;
    expect(result.job).toMatchObject({ state: 'failed', failure_code: 'permission_denied' });
    expect(result.counts).toMatchObject({ planned: 40, created: 25, failed: 0 });
    expect(await table('tickets').where('title', 'like', 'Revoked %')).toHaveLength(25);
  });
});
