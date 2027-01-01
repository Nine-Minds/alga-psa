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
import { captureJobs, runImport, useDirectDatabaseEndpoint } from '../../../test-utils/recordsImportHarness';
import { grantUserPermissions } from '../../../test-utils/rbacTestHelpers';
import { createClient, createTenant, createUser } from '../../../test-utils/testDataFactory';

const runtime = vi.hoisted(() => ({ db: null as any, published: [] as Array<{ eventType: string; payload: any }> }));

vi.mock('@alga-psa/db', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@alga-psa/db')>();
  return {
    ...actual,
    createTenantKnex: async (tenant?: string) => ({ knex: runtime.db, tenant }),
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
    useDirectDatabaseEndpoint();
    runtime.db = db;
    tenantId = await createTenant(db, `CSV Name-only Contact ${uuidv4().slice(0, 8)}`);
    clientA = await createClient(db, tenantId, 'Import Client A');
    clientB = await createClient(db, tenantId, 'Import Client B');
    adminId = await createUser(db, tenantId, { first_name: 'CSV', last_name: 'Admin', user_type: 'internal' });
    restrictedId = await createUser(db, tenantId, { first_name: 'Rita', last_name: 'Restricted', user_type: 'internal' });
    for (const userId of [adminId, restrictedId]) {
      await grantUserPermissions(db, tenantId, userId, [{ resource: 'ticket', action: 'create' }, { resource: 'contact', action: 'create' }]);
    }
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
    captureJobs();
    runtime.published.length = 0;
  });

  const run = (userId: string, rows: Array<Record<string, unknown>>) =>
    runImport(db, { tenant: tenantId, userId, recordType: 'tickets', rows, options: { boardId } });

  it('unrestricted user: the row imports and a name-only contact exists for the row client', async () => {
    const result = await run(adminId, [{ title: 'Unrestricted ticket', client_id: clientA, new_contact: 'Nameonly Person' }]);

    expect(result.counts).toMatchObject({ created: 1, failed: 0 });
    const contact = await table('contacts').where({ full_name: 'Nameonly Person' }).first();
    expect(contact).toMatchObject({ client_id: clientA, is_inactive: false });
    expect(contact.email ?? null).toBeNull();
    const ticket = await table('tickets').where({ title: 'Unrestricted ticket' }).first();
    expect(ticket.contact_name_id).toBe(contact.contact_name_id);
    expect(runtime.published.filter((e) => e.eventType === 'CONTACT_CREATED')).toHaveLength(1);
  });

  it('the same name under another client is another contact', async () => {
    const rows = [clientA, clientB].map((client_id) => ({ title: 'Namesake', client_id, new_contact: 'Same Name' }));
    expect((await run(adminId, rows)).counts).toMatchObject({ created: 2, failed: 0 });
    expect((await table('contacts').where({ full_name: 'Same Name' }).pluck('client_id')).sort()).toEqual([clientA, clientB].sort());
  });

  it('scope-restricted user: client A row creates contact and ticket; client B row is refused with nothing written', async () => {
    const result = await run(restrictedId, [
      { title: 'Scoped in-scope ticket', client_id: clientA, new_contact: 'Scoped In' },
      { title: 'Scoped out-of-scope ticket', client_id: clientB, new_contact: 'Scoped Out' },
    ]);

    // Only the right to see contacts is limited here, so it is the contact that refuses the second row.
    expect(result.rows.map((row) => [row.outcome, row.messageKey])).toEqual([
      ['created', 'features/tickets:importDialog.rowCreated'],
      ['failed', 'common:recordsImport.rowNotPermitted'],
    ]);

    const inScope = await table('contacts').where({ full_name: 'Scoped In' }).first();
    expect(inScope).toMatchObject({ client_id: clientA });
    expect(inScope.email ?? null).toBeNull();
    expect(await table('tickets').where({ title: 'Scoped in-scope ticket' })).toHaveLength(1);

    expect(await table('contacts').where({ full_name: 'Scoped Out' })).toHaveLength(0);
    expect(await table('tickets').where({ title: 'Scoped out-of-scope ticket' })).toHaveLength(0);
  });
});
