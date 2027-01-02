import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createRequire } from 'node:module';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import type { Knex } from 'knex';
import { createTestDbConnection, wireLocalTestDbEnv } from '../../test-utils/dbConfig';

// Behavioral DB test for project and task owners on external links, on a database that already holds
// ticket links. The suite leaves the table in its migrated shape.

const require = createRequire(import.meta.url);
type Migration = { up: (knex: Knex) => Promise<void>; down: (knex: Knex) => Promise<void> };
const load = (file: string): Migration => require(path.resolve(__dirname, '..', file));

const LINKS = 'external_entity_links';
const OWNER_CONSTRAINTS = [
  'external_entity_links_entity_type_check',
  'external_entity_links_owner_check',
  'external_entity_links_project_fkey',
  'external_entity_links_task_fkey',
];

let db: Knex;
let owners: Migration;
let validation: Migration;
let tenant: string;
let clientId: string;
let statusId: string;

async function up(): Promise<void> {
  await owners.up(db);
  await validation.up(db);
}

async function makeTicket(): Promise<string> {
  const ticketId = randomUUID();
  await db('tickets').insert({
    tenant, ticket_id: ticketId, ticket_number: `OWN-${ticketId.slice(0, 8)}`, title: 'Link owners',
    client_id: clientId, entered_at: db.fn.now(), updated_at: db.fn.now(),
  });
  return ticketId;
}

async function makeProjectWithTask(): Promise<{ projectId: string; phaseId: string; taskId: string }> {
  const projectId = randomUUID();
  const phaseId = randomUUID();
  const taskId = randomUUID();
  await db('projects').insert({
    tenant, project_id: projectId, client_id: clientId, project_name: 'Link owners', status: statusId,
    wbs_code: projectId.slice(0, 8), project_number: `P-${projectId.slice(0, 8)}`,
  });
  await db('project_phases').insert({
    tenant, phase_id: phaseId, project_id: projectId, phase_name: 'Phase', order_number: 1, wbs_code: '1.1', status: 'In Progress',
  });
  const mappingId = randomUUID();
  await db('project_status_mappings').insert({
    tenant, project_status_mapping_id: mappingId, project_id: projectId, status_id: statusId, is_standard: false,
    display_order: 1, is_visible: true,
  });
  await db('project_tasks').insert({
    tenant, task_id: taskId, phase_id: phaseId, task_name: 'Task', wbs_code: '1.1.1', project_status_mapping_id: mappingId,
  });
  return { projectId, phaseId, taskId };
}

async function insertLink(columns: Record<string, unknown>): Promise<string> {
  const linkId = randomUUID();
  await db(LINKS).insert({
    tenant, link_id: linkId, system: 'jira', external_id: `OPS-${linkId.slice(0, 6)}`, relationship: 'reference', ...columns,
  });
  return linkId;
}

async function shape() {
  const constraints = await db.raw(
    `SELECT conname AS name, oid::int AS oid, convalidated AS valid, pg_get_constraintdef(oid) AS definition
     FROM pg_constraint WHERE conrelid = ?::regclass ORDER BY conname`, [LINKS]);
  const indexes = await db.raw(
    `SELECT c.relname AS name, i.indexrelid::int AS oid, i.indisvalid AS valid
     FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid WHERE i.indrelid = ?::regclass ORDER BY 1`, [LINKS]);
  return { constraints: constraints.rows, indexes: indexes.rows };
}

const checkViolation = { code: '23514' };

beforeAll(async () => {
  wireLocalTestDbEnv();
  db = await createTestDbConnection();
  owners = load('20261230100000_external_links_project_task_owners.cjs');
  validation = load('20261230100100_validate_external_links_project_task_owners.cjs');
  tenant = randomUUID();
  await db('tenants').insert({
    tenant, client_name: 'Link owners', email: `owners-${tenant.slice(0, 8)}@example.com`,
    created_at: db.fn.now(), updated_at: db.fn.now(),
  });
  clientId = randomUUID();
  await db('clients').insert({ tenant, client_id: clientId, client_name: 'Link owners' });
  statusId = randomUUID();
  const userId = randomUUID();
  await db('users').insert({
    tenant, user_id: userId, username: `owners-${userId.slice(0, 8)}`, email: `owners-${userId.slice(0, 8)}@example.com`,
    hashed_password: 'x', user_type: 'internal', first_name: 'Link', last_name: 'Owner',
  });
  await db('statuses').insert({
    tenant, status_id: statusId, name: 'Open', status_type: 'project', order_number: 1, created_by: userId, is_closed: false,
  });
}, 300_000);

beforeEach(async () => {
  await db(LINKS).where({ tenant }).del();
  await up();
});

afterAll(async () => {
  if (!db) return;
  await db(LINKS).where({ tenant }).del();
  await up();
  for (const table of ['project_tasks', 'project_status_mappings', 'project_phases', 'projects', 'tickets', 'statuses', 'users', 'clients', 'tenants']) {
    await db(table).where({ tenant }).del();
  }
  await db.destroy();
});

describe('external link owners for projects and tasks (DB-backed)', () => {
  it('up keeps every existing link and validates both checks and both foreign keys', async () => {
    await owners.down(db);
    expect(await db.schema.hasColumn(LINKS, 'project_id')).toBe(false);
    const ticket = await makeTicket();
    const comment = randomUUID();
    await insertLink({ ticket_id: ticket, entity_type: 'ticket', entity_id: ticket });
    await insertLink({ ticket_id: ticket, entity_type: 'comment', entity_id: comment });
    const before = await db(LINKS).where({ tenant }).orderBy('link_id');

    await up();

    const after = await db(LINKS).where({ tenant }).orderBy('link_id');
    expect(after).toEqual(before.map((row) => ({ ...row, project_id: null, task_id: null })));
    const { constraints, indexes } = await shape();
    for (const name of OWNER_CONSTRAINTS) {
      expect(constraints.find((row: any) => row.name === name), name).toMatchObject({ valid: true });
    }
    expect(constraints.filter((row: any) => row.name.endsWith('_v2'))).toEqual([]);
    for (const name of ['external_entity_links_project_idx', 'external_entity_links_task_idx']) {
      expect(indexes.find((row: any) => row.name === name), name).toMatchObject({ valid: true });
    }
  });

  it('accepts a link of every type with its own owner', async () => {
    const ticket_id = await makeTicket();
    const { projectId: project_id, taskId: task_id } = await makeProjectWithTask();
    await insertLink({ ticket_id, entity_type: 'ticket', entity_id: ticket_id });
    await insertLink({ ticket_id, entity_type: 'comment', entity_id: randomUUID() });
    await insertLink({ project_id, entity_type: 'project', entity_id: project_id });
    await insertLink({ project_id, task_id, entity_type: 'project_task', entity_id: task_id });
    await insertLink({ project_id, task_id, entity_type: 'project_task_comment', entity_id: randomUUID() });
    expect(await db(LINKS).where({ tenant })).toHaveLength(5);
  });

  it('refuses a link whose owner columns do not fit its type', async () => {
    const ticket_id = await makeTicket();
    const { projectId: project_id, taskId: task_id } = await makeProjectWithTask();
    const wrong: Array<Record<string, unknown>> = [
      { entity_type: 'ticket', entity_id: ticket_id },
      { entity_type: 'ticket', entity_id: ticket_id, ticket_id, project_id },
      { entity_type: 'comment', entity_id: ticket_id, ticket_id, task_id },
      { entity_type: 'project', entity_id: project_id },
      { entity_type: 'project', entity_id: project_id, project_id, task_id },
      { entity_type: 'project', entity_id: project_id, project_id, ticket_id },
      { entity_type: 'project_task', entity_id: task_id, task_id },
      { entity_type: 'project_task', entity_id: task_id, project_id },
      { entity_type: 'project_task_comment', entity_id: task_id, project_id, task_id, ticket_id },
      { entity_type: 'invoice', entity_id: ticket_id, ticket_id },
    ];
    for (const columns of wrong) {
      await expect(insertLink(columns), JSON.stringify(columns)).rejects.toMatchObject(checkViolation);
    }
  });

  it('deletes task links with the task and every project-side link with the project', async () => {
    const { projectId: project_id, phaseId, taskId: task_id } = await makeProjectWithTask();
    const projectLink = await insertLink({ project_id, entity_type: 'project', entity_id: project_id });
    await insertLink({ project_id, task_id, entity_type: 'project_task', entity_id: task_id });
    await insertLink({ project_id, task_id, entity_type: 'project_task_comment', entity_id: randomUUID() });

    await db('project_tasks').where({ tenant, task_id }).del();
    expect(await db(LINKS).where({ tenant }).pluck('link_id')).toEqual([projectLink]);

    await db('project_status_mappings').where({ tenant, project_id }).del();
    await db('project_phases').where({ tenant, phase_id: phaseId }).del();
    await db('projects').where({ tenant, project_id }).del();
    expect(await db(LINKS).where({ tenant })).toEqual([]);
  });

  it('rerunning touches nothing', async () => {
    const before = await shape();
    await up();
    expect(await shape()).toEqual(before);
  });

  it('completes a run interrupted before validation', async () => {
    await owners.down(db);
    await owners.up(db);
    await owners.up(db);
    await up();
    const { constraints } = await shape();
    expect(constraints.filter((row: any) => !row.valid)).toEqual([]);
  });

  it('down refuses while project or task links exist, deleting nothing', async () => {
    const { projectId: project_id } = await makeProjectWithTask();
    await insertLink({ project_id, entity_type: 'project', entity_id: project_id });
    const before = await shape();
    await expect(owners.down(db)).rejects.toThrow(/No links were deleted/);
    expect(await shape()).toEqual(before);
    expect(await db(LINKS).where({ tenant })).toHaveLength(1);
  });

  it('down restores the ticket-only shape', async () => {
    await owners.down(db);
    const ticket_id = await makeTicket();
    await insertLink({ ticket_id, entity_type: 'ticket', entity_id: ticket_id });
    await expect(insertLink({ ticket_id: null, entity_type: 'ticket', entity_id: ticket_id })).rejects.toMatchObject({ code: '23502' });
    await expect(insertLink({ ticket_id, entity_type: 'project', entity_id: ticket_id })).rejects.toMatchObject(checkViolation);
  });
});
