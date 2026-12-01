import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Knex } from 'knex';
import { v4 as uuidv4 } from 'uuid';
import { tenantDb } from '@alga-psa/db';
import {
  createAuthorizationBundle,
  createBundleAssignment,
  publishBundleRevision,
  upsertBundleRule,
} from '@alga-psa/authorization/bundles/service';

import { createTestDbConnection } from '../../../test-utils/dbConfig';
import { createClient, createTenant, createUser } from '../../../test-utils/testDataFactory';

const runtime = vi.hoisted(() => ({
  db: null as any,
  user: null as any,
  published: [] as Array<{ eventType: string; payload: any }>,
}));

vi.mock('@alga-psa/auth', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@alga-psa/auth')>();
  return {
    ...actual,
    withAuth: (action: any) => async (...args: any[]) => {
      const { runWithTenant } = await import('@alga-psa/db');
      return runWithTenant(runtime.user.tenant, () =>
        action(runtime.user, { tenant: runtime.user.tenant }, ...args),
      );
    },
    localizeActionError: async (result: unknown) => result,
  };
});

vi.mock('@alga-psa/auth/rbac', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@alga-psa/auth/rbac')>()),
  hasPermission: vi.fn(async () => true),
}));

// The contact create command reads RBAC from here; its client-scope step (bundles, kernel) runs for real.
vi.mock('@alga-psa/authorization/rbac', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@alga-psa/authorization/rbac')>()),
  hasPermission: vi.fn(async () => true),
}));

vi.mock('@alga-psa/db', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@alga-psa/db')>();
  return {
    ...actual,
    createTenantKnex: async () => ({ knex: runtime.db, tenant: runtime.user?.tenant }),
  };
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

import { importTickets } from '../../../../packages/tickets/src/actions/ticketImportActions';

describe('CSV ticket import creates name-only contacts through the real contact create command', () => {
  let db: Knex;
  let tenantId: string;
  let adminId: string;
  let restrictedId: string;
  let clientA: string;
  let clientB: string;
  let boardId: string;
  let priorityId: string;
  const table = (name: string) => tenantDb(db, tenantId).table(name);

  beforeAll(async () => {
    db = await createTestDbConnection();
    runtime.db = db;
    tenantId = await createTenant(db, `CSV Name-only Contact ${uuidv4().slice(0, 8)}`);
    clientA = await createClient(db, tenantId, 'Import Client A');
    clientB = await createClient(db, tenantId, 'Import Client B');
    adminId = await createUser(db, tenantId, { first_name: 'CSV', last_name: 'Admin', user_type: 'internal' });
    restrictedId = await createUser(db, tenantId, { first_name: 'Rita', last_name: 'Restricted', user_type: 'internal' });
    boardId = uuidv4();
    await table('boards').insert({ tenant: tenantId, board_id: boardId, board_name: 'Import Board', is_default: true });
    await table('statuses').insert({
      tenant: tenantId, status_id: uuidv4(), board_id: boardId, name: 'Open', status_type: 'ticket',
      item_type: 'ticket', order_number: 1, is_default: true, is_closed: false,
    });
    priorityId = uuidv4();
    await table('priorities').insert({
      tenant: tenantId, priority_id: priorityId, priority_name: 'Normal', item_type: 'ticket',
      order_number: 1, color: '#808080', created_by: adminId,
    });

    // Contact read/create scope limited to client A for Rita; a published assignment so the create check cannot be skipped.
    const bundle = await createAuthorizationBundle(db, { tenant: tenantId, name: 'client-a-only', actorUserId: adminId });
    await upsertBundleRule(db, {
      tenant: tenantId, bundleId: bundle.bundleId, revisionId: bundle.revisionId,
      resourceType: 'contact', action: 'read', templateKey: 'selected_clients', config: { selectedClientIds: [clientA] }, actorUserId: adminId,
    });
    await publishBundleRevision(db as any, { tenant: tenantId, bundleId: bundle.bundleId, revisionId: bundle.revisionId, actorUserId: adminId });
    await createBundleAssignment(db, { tenant: tenantId, bundleId: bundle.bundleId, targetType: 'user', targetId: restrictedId, actorUserId: adminId });
  }, 180_000);

  afterAll(async () => {
    await db?.destroy().catch(() => undefined);
  }, 180_000);

  beforeEach(() => {
    runtime.published.length = 0;
  });

  const row = (title: string, clientId: string, contactName: string, rowNumber: number) => ({
    title,
    description: null,
    status_id: null,
    priority_id: priorityId,
    board_id: boardId,
    category_id: null,
    subcategory_id: null,
    client_id: clientId,
    contact_id: `__create__:${contactName}`,
    assigned_to: null,
    assigned_team_id: null,
    due_date: null,
    entered_at: null,
    closed_at: null,
    is_closed: false,
    tags: [],
    rowNumber,
  });

  const run = (rows: any[]) =>
    importTickets(rows as any, [], [], [], [], [], boardId) as Promise<any>;

  it('unrestricted user: the row imports and a name-only contact exists for the row client', async () => {
    runtime.user = { user_id: adminId, user_type: 'internal', tenant: tenantId };
    const result = await run([row('Unrestricted ticket', clientA, 'Nameonly Person', 1)]);

    expect(result).toMatchObject({ success: true, ticketsCreated: 1, errors: [] });
    const contact = await table('contacts').where({ full_name: 'Nameonly Person' }).first();
    expect(contact).toMatchObject({ client_id: clientA, is_inactive: false });
    expect(contact.email ?? null).toBeNull();
    const ticket = await table('tickets').where({ title: 'Unrestricted ticket' }).first();
    expect(ticket.contact_name_id).toBe(contact.contact_name_id);
    expect(runtime.published.filter((e) => e.eventType === 'CONTACT_CREATED')).toHaveLength(1);
  });

  it('scope-restricted user: client A row creates contact and ticket; client B row is refused with nothing written', async () => {
    runtime.user = { user_id: restrictedId, user_type: 'internal', tenant: tenantId };
    const result = await run([
      row('Scoped in-scope ticket', clientA, 'Scoped In', 1),
      row('Scoped out-of-scope ticket', clientB, 'Scoped Out', 2),
    ]);

    expect(result.ticketsCreated).toBe(1);
    expect(result.ticketsSkipped).toBe(1);
    expect(result.errors).toHaveLength(1);
    expect(result.errors[0]).toContain('Row 2');
    expect(result.errors[0]).not.toContain('Unable to save this import row');

    const inScope = await table('contacts').where({ full_name: 'Scoped In' }).first();
    expect(inScope).toMatchObject({ client_id: clientA });
    expect(inScope.email ?? null).toBeNull();
    expect(await table('tickets').where({ title: 'Scoped in-scope ticket' })).toHaveLength(1);

    expect(await table('contacts').where({ full_name: 'Scoped Out' })).toHaveLength(0);
    expect(await table('tickets').where({ title: 'Scoped out-of-scope ticket' })).toHaveLength(0);
  });
});
