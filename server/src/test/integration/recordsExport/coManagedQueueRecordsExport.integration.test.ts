/** The co-managed ticket queue export on a real database: two workspaces in one file, under the session that started it. */
import { randomUUID } from 'node:crypto';
import { writeSync } from 'node:fs';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Knex } from 'knex';
import { createTestDbConnection, wireLocalTestDbEnv } from '../../../../test-utils/dbConfig';
import { captureExports, deliverExport, readExport, runExport, startExport, temporaryStorage } from '../../../../test-utils/recordsExportHarness';
import { grantUserPermissions } from '../../../../test-utils/rbacTestHelpers';
import { createClient, createTenant, createUser } from '../../../../test-utils/testDataFactory';

const ref = vi.hoisted(() => ({ knex: null as Knex | null, tenant: '', provider: null as any, served: true }));
vi.mock('@alga-psa/db', async (importOriginal) => ({
  ...await importOriginal<typeof import('@alga-psa/db')>(),
  getConnection: async () => ref.knex,
  createTenantKnex: async (tenant?: string) => ({ knex: ref.knex, tenant: tenant ?? ref.tenant }),
}));
vi.mock('@alga-psa/storage/StorageProviderFactory', async (importOriginal) => ({
  ...await importOriginal<typeof import('@alga-psa/storage/StorageProviderFactory')>(),
  StorageProviderFactory: { createProvider: async () => ref.provider },
}));
vi.mock('@alga-psa/core/capability', async (importOriginal) => ({
  ...await importOriginal<typeof import('@alga-psa/core/capability')>(),
  serves: async () => ({ served: ref.served }),
}));

import { exportCoManagedTicketQueue } from '@alga-psa/co-managed';
import { coManagedTicketQueueExport } from '@alga-psa/co-managed/ticketQueueExport';
import { registerRecordsExportType } from '@alga-psa/jobs/lib/migrations/recordsExport/registry';

registerRecordsExportType(coManagedTicketQueueExport);
const MEASURE_ROWS = Number(process.env.RECORDS_EXPORT_MEASURE_ROWS ?? 0);

describe('co-managed ticket queue export', () => {
  let db: Knex;
  let msp: string;
  let userId: string;
  let storage: ReturnType<typeof temporaryStorage>;
  let sessionId: string;
  const acme = {} as { tenant: string; relationshipId: string; clientId: string; board: string; open: string; priority: string; homeClient: string; admin: string };
  const globex = {} as typeof acme;

  const addCustomer = async (target: typeof acme, name: string) => {
    target.tenant = await createTenant(db, name, { productCode: 'co_managed' });
    Object.assign(target, { relationshipId: randomUUID(), board: randomUUID(), open: randomUUID(), priority: randomUUID() });
    target.homeClient = await createClient(db, target.tenant, `${name} home`);
    target.clientId = await createClient(db, msp, `${name} at the MSP`);
    target.admin = await createUser(db, target.tenant);
    const { tenant } = target;
    await db('boards').insert({ tenant, board_id: target.board, board_name: 'Shared' });
    await db('statuses').insert({ tenant, status_id: target.open, name: 'Open', status_type: 'ticket', order_number: 1, is_closed: false });
    await db('priorities').insert({ tenant, priority_id: target.priority, priority_name: 'Normal', order_number: 1 });
    const mspBoard = await db('boards').where({ tenant: msp }).first('board_id');
    await db('co_management_relationships').insert({
      tenant, relationship_id: target.relationshipId, sponsor_tenant: msp, sponsor_client_id: target.clientId, state: 'active',
      visibility_mode: 'board_scope', escalation_board_id: mspBoard.board_id, accepted_by: target.admin, accepted_at: new Date(),
    });
    await db('co_management_board_scopes').insert({ tenant, relationship_id: target.relationshipId, board_id: target.board, can_collaborate: true });
    await db('co_management_staff_assignments').insert({
      tenant: msp, customer_tenant: tenant, relationship_id: target.relationshipId, principal_type: 'user', principal_id: userId, relationship_role: 'technician',
    });
  };
  const addTickets = ({ tenant, board, open, priority, homeClient, admin }: typeof acme, count: number, prefix = '') => db.raw(`
    INSERT INTO tickets (tenant, ticket_id, ticket_number, title, client_id, board_id, status_id, priority_id, entered_by, entered_at, updated_at, is_closed)
    SELECT ?::uuid, gen_random_uuid(), ? || (1000 + n), 'Shared ticket ' || n, ?::uuid, ?::uuid, ?::uuid, ?::uuid, ?::uuid,
      timestamptz '2026-01-01' + n * interval '1 minute', timestamptz '2026-01-01' + n * interval '1 minute', false
    FROM generate_series(1, ?::int) n`, [tenant, prefix, homeClient, board, open, priority, admin, count]);

  const request = { view: 'oversight', state: 'all', sort: 'number', direction: 'asc' };
  const input = (params: Record<string, unknown> = {}) => ({ tenant: msp, userId, source: 'co_managed_tickets', sessionId, params: { ...request, ...params } });

  beforeAll(async () => {
    wireLocalTestDbEnv();
    db = await createTestDbConnection();
    ref.knex = db;
    msp = await createTenant(db, `MSP ${randomUUID().slice(0, 8)}`, { productCode: 'psa' });
    ref.tenant = msp;
    storage = temporaryStorage();
    ref.provider = storage.provider;
    captureExports();
    await db('boards').insert({ tenant: msp, board_id: randomUUID(), board_name: 'Escalations', is_inactive: false });
    userId = await createUser(db, msp);
    await grantUserPermissions(db, msp, userId, [{ resource: 'ticket', action: 'read' }]);
    await addCustomer(acme, 'Acme');
    await addCustomer(globex, 'Globex');
    await addTickets(acme, 2);
    await addTickets(globex, 1);
  }, 900_000);
  beforeEach(async () => {
    ref.served = true;
    sessionId = randomUUID();
    await db('sessions').insert({ tenant: msp, session_id: sessionId, user_id: userId, expires_at: new Date(Date.now() + 3_600_000), created_at: new Date() });
  });
  afterAll(async () => {
    await db?.destroy();
    storage?.remove();
  });

  it('writes the tickets of every workspace with their origin, and only the fixed columns', async () => {
    const { record, text, rows } = await runExport(db, storage.basePath, input());
    expect(record).toMatchObject({ state: 'completed', rowCounts: { co_managed_tickets: 3 } });
    expect(record.artifacts[0].fileName).toBe('co-managed-oversight-tickets.csv');
    expect(text!.split('\n')[0]).toBe('\uFEFFworkspace_tenant,relationship_id,ticket_id,workspace_name,ticket_number,title,status_name,priority_name,is_closed,responsibility,entered_at,updated_at');
    expect(text).not.toMatch(/canHandBack|can_hand_back|redaction_mask|undefined|null/);
    expect(rows.map((row) => [row.relationship_id, row.ticket_number]).sort()).toEqual(
      [[acme.relationshipId, '1001'], [acme.relationshipId, '1002'], [globex.relationshipId, '1001']].sort());
  });

  it('keeps to the filters, and leaves a field of one workspace blank that it hides', async () => {
    const relationship = { tenant: acme.tenant, relationship_id: acme.relationshipId };
    await db('co_management_relationships').where(relationship).update({ redacted_fields: ['title', 'client_name'] });
    try {
      const { text, rows } = await runExport(db, storage.basePath, input());
      const [acmeName] = await db('tenants').where({ tenant: acme.tenant }).pluck('client_name');
      expect(text).not.toContain(acmeName);
      const titles = (relationshipId: string) => rows.filter((row) => row.relationship_id === relationshipId).map((row) => row.title);
      expect(titles(acme.relationshipId)).toEqual(['', '']);
      expect(titles(globex.relationshipId)).toEqual(['Shared ticket 1']);
    } finally {
      await db('co_management_relationships').where(relationship).update({ redacted_fields: [] });
    }
    const { rows } = await runExport(db, storage.basePath, input({ workspaceTenant: globex.tenant }));
    expect(rows).toHaveLength(1);
  });

  it.each([
    ['signs out', { revoked_at: new Date() }],
    ['lets the session expire', { expires_at: new Date(Date.now() - 1000) }],
  ])('stops without a file when the technician %s', async (_case, change) => {
    const exportJobId = await startExport(db, input());
    await db('sessions').where({ tenant: msp, session_id: sessionId }).update(change);
    await deliverExport(exportJobId).catch(() => undefined);
    const { record, artifact } = await readExport(db, msp, storage.basePath, exportJobId);
    expect(record).toMatchObject({ state: 'failed', errorCode: 'SESSION_ENDED' });
    expect(artifact).toBeUndefined();
  });

  it('is refused without the feature, when it starts and when it runs', async () => {
    const exportJobId = await startExport(db, input());
    ref.served = false;
    await expect(startExport(db, input())).rejects.toMatchObject({ code: 'permission' });
    await deliverExport(exportJobId).catch(() => undefined);
    expect((await readExport(db, msp, storage.basePath, exportJobId)).record).toMatchObject({ state: 'failed', errorCode: 'PERMISSION_DENIED' });
  });

  it('refuses a request the queue does not know', async () => {
    for (const params of [{ view: 'mine' }, { state: 'some' }, { workspaceTenant: 'x' }]) {
      await expect(startExport(db, input(params))).rejects.toMatchObject({ code: 'invalid' });
    }
  });

  it('ends without a file when the queue is longer than it can hold', async () => {
    const { maxRows } = coManagedTicketQueueExport;
    registerRecordsExportType({ ...coManagedTicketQueueExport, maxRows: 2 });
    try {
      const { record, text } = await runExport(db, storage.basePath, input());
      expect(record).toMatchObject({ state: 'failed', errorCode: 'LIMIT' });
      expect(text).toBeNull();
    } finally {
      registerRecordsExportType(coManagedTicketQueueExport);
    }
    expect(maxRows).toBe(100_000);
    const actor = { kind: 'session' as const, tenant: msp, userId, sessionId };
    expect(await exportCoManagedTicketQueue(db, actor, { view: 'oversight', state: 'all' }, 2)).toHaveLength(2);
  });

  it.runIf(MEASURE_ROWS > 0)('writes a large queue, and holds its locks only while it reads', async () => {
    try {
      await addTickets(acme, MEASURE_ROWS, 'L-');
      await db.raw('ANALYZE tickets');
      globalThis.gc?.();
      const base = process.memoryUsage();
      const peak = { heapUsed: 0, rss: 0 };
      const sampler = setInterval(() => {
        const now = process.memoryUsage();
        peak.heapUsed = Math.max(peak.heapUsed, now.heapUsed);
        peak.rss = Math.max(peak.rss, now.rss);
      }, 20);
      const exportJobId = await startExport(db, input());
      let done = false;
      let lockMs = 0;
      const began = Date.now();
      const run = deliverExport(exportJobId).finally(() => { done = true; });
      // How long a request of the same technician, which touches the session row, would have to wait.
      while (!done) {
        const asked = Date.now();
        await db('sessions').where({ tenant: msp, session_id: sessionId }).update({ last_activity_at: new Date() });
        lockMs = Math.max(lockMs, Date.now() - asked);
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      await run;
      clearInterval(sampler);
      const mb = (bytes: number) => Math.round(bytes / 1024 / 1024);
      const { record } = await readExport(db, msp, storage.basePath, exportJobId);
      writeSync(1, `RECORDS_EXPORT_MEASURE ${JSON.stringify({
        rows: record.rowCounts.co_managed_tickets, state: record.state, seconds: (Date.now() - began) / 1000, longestWaitMs: lockMs,
        fileMb: mb(record.artifacts[0]?.size ?? 0), heapGrowthMb: mb(peak.heapUsed - base.heapUsed), rssGrowthMb: mb(peak.rss - base.rss),
      })}\n`);
      expect(record).toMatchObject({ state: 'completed', rowCounts: { co_managed_tickets: MEASURE_ROWS + 3 } });
    } finally {
      // The cases run in random order, and the others count the tickets of these workspaces.
      await db('tickets').where({ tenant: acme.tenant }).where('ticket_number', 'like', 'L-%').delete();
    }
  }, 1_800_000);
});
