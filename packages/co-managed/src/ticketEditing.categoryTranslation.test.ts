import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { itilSqliteKnex } from '../../../server/test-utils/itilSqliteKnex';

vi.mock('./sharedWork', () => ({ withCoManagedSharedWork: async (trx: any, actor: any, resource: any, _action: any, fn: any) =>
  fn({ trx, actor, resource, redactedFields: [], sessionId: actor.sessionId }) }));
vi.mock('./sharedWorkIdentity', async importOriginal => ({ ...await importOriginal<any>(), assertCoManagedSessionUnexpired: vi.fn() }));
vi.mock('@alga-psa/licensing/lifecycle', () => ({ assertCoManagedOperationalWrite: vi.fn(), isCoManagedLifecycleError: () => false }));
vi.mock('./actorReferences', () => ({ ensureCoManagedActorReference: async () => 'actor-reference' }));
import { editCoManagedTicket } from './ticketEditing';

const tenant = randomUUID(), board = randomUUID(), sourceBoard = randomUUID(), ticket = randomUUID();
const category = randomUUID(), sourceCategory = randomUUID(), customCategory = randomUUID();
const actor = { kind: 'session' as const, tenant: randomUUID(), userId: randomUUID(), sessionId: randomUUID() };
const resource = { tenant, relationshipId: randomUUID(), kind: 'ticket' as const, id: ticket };
let fixture: ReturnType<typeof itilSqliteKnex>;
beforeEach(async () => {
  fixture = itilSqliteKnex();
  const query = (fixture.db.client as any)._query;
  // Row locks and wall clock are PostgreSQL concerns; this fixture tests admitted patch values.
  (fixture.db.client as any)._query = (conn: any, q: any) => query(conn, { ...q, sql: q.sql.replace(/ for share/g, '').replace(/clock_timestamp\(\)/g, 'CURRENT_TIMESTAMP') });
  fixture.sqlite.exec(`
    CREATE TABLE tickets (tenant text, ticket_id text, title text, url text, status_id text, priority_id text, due_date text,
      response_state text, category_id text, attributes text, board_id text, master_ticket_id text);
    CREATE TABLE ticket_bundle_settings (tenant text, master_ticket_id text, mode text);
    CREATE TABLE categories (tenant text, category_id text, category_name text, board_id text, parent_category text, standard_category_id text, is_from_itil_standard integer);
    CREATE TABLE boards (tenant text, board_id text, board_name text, category_type text, priority_type text, default_priority_id text);
    CREATE TABLE itil_category_remap (tenant text, old_category_id text, standard_category_id text);
    CREATE TABLE co_management_command_receipts (tenant text, operation_id text, relationship_id text, resource_type text, resource_id text,
      actor_tenant text, actor_user_id text, command_type text, request_hash text, applied_at text);
  `);
  await fixture.db('boards').insert({ tenant, board_id: board, board_name: 'Second', category_type: 'itil', priority_type: 'itil' });
  await fixture.db('tickets').insert({ tenant, ticket_id: ticket, board_id: board });
  for (const [id, boardId, standard] of [[category, board, 'hardware'], [sourceCategory, sourceBoard, 'hardware'], [customCategory, sourceBoard, null]])
    await fixture.db('categories').insert({ tenant, category_id: id, board_id: boardId, category_name: 'Hardware', standard_category_id: standard });
});
afterEach(async () => fixture.close());

it('translates a supplied standard category before checking ownership and preserves receipt idempotency', async () => {
  const request = { operationId: randomUUID(), expected: { category_id: null }, patch: { category_id: sourceCategory } };
  const apply = vi.fn();
  await editCoManagedTicket(fixture.db, actor, resource, request, apply);
  expect(apply).toHaveBeenCalledWith(expect.anything(), { category_id: category, subcategory_id: null });
  expect(request.patch.category_id).toBe(sourceCategory);
  await editCoManagedTicket(fixture.db, actor, resource, request, apply);
  expect(apply).toHaveBeenCalledTimes(1);
});
it('still refuses another board’s custom category', async () => {
  const apply = vi.fn();
  await expect(editCoManagedTicket(fixture.db, actor, resource, {
    operationId: randomUUID(), expected: { category_id: null }, patch: { category_id: customCategory },
  }, apply)).rejects.toMatchObject({ code: 'INVALID_TICKET_EDIT' });
  expect(apply).not.toHaveBeenCalled();
});

it('an equivalent parent selection preserves the existing child', async () => {
  await fixture.db('tickets').where({ tenant, ticket_id: ticket }).update({ category_id: category });
  const apply = vi.fn();
  await editCoManagedTicket(fixture.db, actor, resource, {
    operationId: randomUUID(), expected: { category_id: category }, patch: { category_id: sourceCategory },
  }, apply);
  expect(apply).toHaveBeenCalledWith(expect.anything(), { category_id: category });
});
