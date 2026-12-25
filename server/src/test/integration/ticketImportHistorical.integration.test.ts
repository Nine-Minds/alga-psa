/** Closed and dated tickets, and explicit teams, through the records import on a real database. */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Knex } from 'knex';
import { v4 as uuidv4 } from 'uuid';
import { tenantDb } from '@alga-psa/db';

import { createTestDbConnection } from '../../../test-utils/dbConfig';
import { captureJobs, runImport, useDirectDatabaseEndpoint } from '../../../test-utils/recordsImportHarness';
import { grantUserPermissions } from '../../../test-utils/rbacTestHelpers';
import { createClient, createTenant, createUser } from '../../../test-utils/testDataFactory';

const runtime = vi.hoisted(() => ({ db: null as any, published: [] as Array<{ eventType: string; payload: any }> }));

vi.mock('@alga-psa/db', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@alga-psa/db')>();
  return { ...actual, createTenantKnex: async (tenant?: string) => ({ knex: runtime.db, tenant }) };
});

vi.mock('@alga-psa/event-bus/publishers', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@alga-psa/event-bus/publishers')>();
  const capture = async (event: { eventType: string; payload: any }) => {
    runtime.published.push(event);
  };
  return {
    ...actual,
    publishEvent: vi.fn(capture),
    publishBuiltWorkflowPayload: vi.fn(capture),
    publishStoredWorkflowEvent: vi.fn(capture),
    publishWorkflowEvent: vi.fn(capture),
  };
});

describe('CSV historical ticket import with the real TicketModel', () => {
  let db: Knex;
  let tenantId: string;
  let clientId: string;
  let userId: string;
  let boardId: string;
  let closedStatusId: string;
  let priorityId: string;
  const table = (name: string) => tenantDb(db, tenantId).table(name);
  const run = (rows: Array<Record<string, unknown>>) => runImport(db, {
    tenant: tenantId, userId, recordType: 'tickets', options: { boardId },
    rows: rows.map((row) => ({ client_id: clientId, priority_id: priorityId, ...row })),
  });

  beforeAll(async () => {
    db = await createTestDbConnection();
    useDirectDatabaseEndpoint();
    runtime.db = db;
    tenantId = await createTenant(db, `CSV Historical ${uuidv4().slice(0, 8)}`);
    clientId = await createClient(db, tenantId, 'CSV Historical Client');
    userId = await createUser(db, tenantId, { first_name: 'CSV', last_name: 'Importer', user_type: 'internal' });
    await grantUserPermissions(db, tenantId, userId, [{ resource: 'ticket', action: 'create' }]);
    boardId = uuidv4();
    await table('boards').insert({ tenant: tenantId, board_id: boardId, board_name: 'Import Board', is_default: true });
    await table('statuses').insert({
      tenant: tenantId, status_id: uuidv4(), board_id: boardId, name: 'Open', status_type: 'ticket',
      item_type: 'ticket', order_number: 1, is_default: true, is_closed: false,
    });
    closedStatusId = uuidv4();
    await table('statuses').insert({
      tenant: tenantId, status_id: closedStatusId, board_id: boardId, name: 'Closed', status_type: 'ticket',
      item_type: 'ticket', order_number: 100, is_default: false, is_closed: true,
    });
    priorityId = uuidv4();
    await table('priorities').insert({
      tenant: tenantId, priority_id: priorityId, priority_name: 'Normal', item_type: 'ticket',
      order_number: 1, color: '#808080', created_by: userId,
    });
  }, 180_000);

  afterAll(async () => {
    await db?.destroy().catch(() => undefined);
  }, 180_000);

  beforeEach(() => {
    captureJobs();
    runtime.published.length = 0;
  });

  const closedHistoricalRow = (title: string) => ({
    title, entered_at: '2025-03-14T09:30:00.000Z', closed_at: '2025-03-20T16:00:00.000Z', is_closed: true,
  });
  const dates = async (title: string) => {
    const { entered_at, closed_at } = await table('tickets').where({ title }).first('entered_at', 'closed_at');
    return [entered_at, closed_at].map((date) => (date ? new Date(date).toISOString() : null));
  };

  it.each([false, true])('applies explicit teams during CSV import (explicit user: %s)', async explicitUser => {
    const teamId = uuidv4();
    const lead = await createUser(db, tenantId, { user_type: 'internal' });
    const member = await createUser(db, tenantId, { user_type: 'internal' });
    const inactive = await createUser(db, tenantId, { user_type: 'internal', is_inactive: true });
    await table('teams').insert({ tenant: tenantId, team_id: teamId, team_name: 'CSV team', manager_id: lead });
    await table('team_members').insert([lead, member, inactive].map(user_id => ({ tenant: tenantId, team_id: teamId, user_id })));
    const title = `CSV team ${uuidv4()}`;
    const result = await run([{ ...closedHistoricalRow(title), assigned_team_id: teamId, assigned_to: explicitUser ? userId : undefined }]);
    expect(result.counts).toMatchObject({ created: 1, failed: 0 });
    const ticket = await table('tickets').where({ title }).first();
    expect(ticket).toMatchObject({ assigned_team_id: teamId, assigned_to: explicitUser ? userId : lead });
    const members = await table('ticket_resources').where({ ticket_id: ticket.ticket_id }).pluck('additional_user_id');
    expect(members.sort()).toEqual((explicitUser ? [lead, member] : [member]).sort());
    // Historical CSV import remains silent, including assignment notifications.
    expect(runtime.published).toHaveLength(0);
  });

  it("chooses the board's closed status and persists the historical row silently", async () => {
    const title = 'CSV imported closed history';
    expect((await run([closedHistoricalRow(title)])).counts).toMatchObject({ created: 1, failed: 0 });
    expect(await table('tickets').where({ title }).first()).toMatchObject({
      source: 'csv_import', status_id: closedStatusId, is_closed: true, closed_by: userId,
    });
    expect(await dates(title)).toEqual(['2025-03-14T09:30:00.000Z', '2025-03-20T16:00:00.000Z']);
    expect(runtime.published).toEqual([]);
  });

  it('fills the dates a row lacks: opened when it was closed, and closed now', async () => {
    const before = Date.now();
    const result = await run([
      { title: 'Only closed', closed_at: '2024-05-01T10:00:00.000Z', is_closed: true },
      { title: 'Neither date', is_closed: true },
      { title: 'Named closed status', status_id: closedStatusId, entered_at: '2024-04-01T10:00:00.000Z' },
      { title: 'Only opened', entered_at: '2024-04-01T10:00:00.000Z' },
      { title: 'Closed before opened', entered_at: '2024-05-02T10:00:00.000Z', closed_at: '2024-05-01T10:00:00.000Z', is_closed: true },
    ]);
    expect(result.rows.map((row) => row.outcome)).toEqual(['created', 'created', 'created', 'created', 'failed']);
    expect(result.rows[4].messageKey).toBe('features/tickets:errors.import.closedBeforeEntered');
    expect(await dates('Only closed')).toEqual(['2024-05-01T10:00:00.000Z', '2024-05-01T10:00:00.000Z']);
    const [entered, closed] = await dates('Neither date');
    expect(entered).toBe(closed);
    expect(Date.parse(entered!)).toBeGreaterThanOrEqual(before);
    expect((await dates('Named closed status'))[0]).toBe('2024-04-01T10:00:00.000Z');
    expect(await table('tickets').where({ title: 'Named closed status' }).first()).toMatchObject({ is_closed: true });
    expect(await dates('Only opened')).toEqual(['2024-04-01T10:00:00.000Z', null]);
  });

  it('records the bypass of the close rules on a board that has some, for closed rows only', async () => {
    const bypasses = async (title: string) => {
      const { ticket_id } = await table('tickets').where({ title }).first('ticket_id');
      return table('ticket_audit_logs').where({ ticket_id, event_type: 'TICKET_CLOSE_RULES_BYPASSED' });
    };
    await run([closedHistoricalRow('Ungated')]);
    expect(await bypasses('Ungated')).toEqual([]);

    await table('board_close_rules').insert({ tenant: tenantId, board_id: boardId, is_enabled: true, require_time_entry: true });
    await run([closedHistoricalRow('Gated'), { title: 'Gated but open' }]);
    expect(await bypasses('Gated')).toMatchObject([{ actor_user_id: userId, details: { bypass_source: 'import' } }]);
    expect(await bypasses('Gated but open')).toEqual([]);
    await table('board_close_rules').where({ board_id: boardId }).delete();
  });
});
