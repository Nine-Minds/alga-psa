/**
 * CM L3b1: real-Postgres checks for the co-managed ticket queue SQL and the
 * handoff state machine (no fake DB, no mocked admission wrappers).
 *
 * Fixture: one sponsor MSP workspace (psa) with a technician, and three
 * customer workspaces (co_managed). Customers A and B are assigned to the
 * technician and DELIBERATELY reuse ticket numbers 1001/1002; customer C has a
 * live relationship but no staff assignment for the technician.
 *
 * The lifecycle/write-admission providers are not registered (the repo default
 * for DB tests), so every workspace is writable; the access matrix, the
 * ticket/work/reference locks and the queue SQL are all real. The tests run in
 * order and share state.
 *
 * Each run uses its own scratch database, so it cannot disturb other suites.
 */
import { randomUUID } from 'node:crypto';
import type { Knex } from 'knex';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  CoManagedTicketHandoffError,
  escalateCoManagedTicket,
  exportCoManagedTicketQueue,
  getCoManagedSharedTicketDetails,
  getCoManagedTicketAssignment,
  getCoManagedTicketQueue,
  handBackCoManagedTicket,
  revokeCoManagedTicketGrant,
  type CoManagedSessionActor,
  type CoManagedSharedResource,
  type CoManagedTicketQueueRequest,
} from '@alga-psa/co-managed';
import { createTestDbConnection } from '../../../test-utils/dbConfig';
import { describeWithDb } from '../../../test-utils/requireDb';
import { createClient, createTenant, createUser } from '../../../test-utils/testDataFactory';

const describeDb = await describeWithDb();

// Citus rejects UPDATE statements that include a distribution column, even
// when the assigned value is unchanged. Restore only mutable row values.
const withoutTenant = <T extends { tenant: unknown }>(row: T) => {
  const { tenant: _tenant, ...mutableValues } = row;
  return mutableValues;
};

interface Customer {
  tenant: string;
  relationshipId: string;
  sponsorClientId: string;
  admin: CoManagedSessionActor;
  boardScoped: string;
  boardUnscoped: string;
  tickets: Record<string, string>;
}

describeDb('co-managed ticket queue and handoffs on real Postgres', { shuffle: false }, () => {
  // The tests share state and depend on order; the repo's vitest config shuffles by default.
  let db: Knex;
  let msp: string;
  let mspBoard: string;
  let tech: CoManagedSessionActor;
  const A = {} as Customer, B = {} as Customer, C = {} as Customer;

  const expiresAt = () => new Date(Date.now() + 3600_000);

  async function grantRole(tenant: string, userId: string, permissions: Array<[string, string]>) {
    const roleId = randomUUID();
    await db('roles').insert({ tenant, role_id: roleId, role_name: `role-${roleId.slice(0, 8)}`, msp: true, client: false });
    for (const [resource, action] of permissions) {
      const permissionId = randomUUID();
      await db('permissions').insert({ tenant, permission_id: permissionId, resource, action, msp: true, client: false });
      await db('role_permissions').insert({ tenant, role_id: roleId, permission_id: permissionId });
    }
    await db('user_roles').insert({ tenant, user_id: userId, role_id: roleId });
  }

  async function actorFor(tenant: string, permissions: Array<[string, string]>): Promise<CoManagedSessionActor> {
    const userId = await createUser(db, tenant, { user_type: 'internal' });
    await grantRole(tenant, userId, permissions);
    const sessionId = randomUUID();
    await db('sessions').insert({ tenant, session_id: sessionId, user_id: userId, expires_at: expiresAt(), created_at: new Date() });
    return { kind: 'session', tenant, userId, sessionId };
  }

  async function seedCustomer(target: Customer, label: string, tickets: Array<[string, string, 'scoped' | 'unscoped', boolean]>, assigned: boolean) {
    target.tenant = await createTenant(db, `Customer ${label}`, { productCode: 'co_managed' });
    const customerClient = await createClient(db, target.tenant, `Customer ${label} client`);
    target.sponsorClientId = await createClient(db, msp, `Sponsor client for ${label}`);
    target.relationshipId = randomUUID();
    target.admin = await actorFor(target.tenant, [['ticket', 'read'], ['ticket', 'update'], ['co_management', 'manage']]);
    target.boardScoped = randomUUID();
    target.boardUnscoped = randomUUID();
    await db('boards').insert([
      { tenant: target.tenant, board_id: target.boardScoped, board_name: `${label} scoped` },
      { tenant: target.tenant, board_id: target.boardUnscoped, board_name: `${label} unscoped` },
    ]);
    const openStatus = randomUUID(), closedStatus = randomUUID(), priority = randomUUID();
    await db('statuses').insert([
      { tenant: target.tenant, status_id: openStatus, name: 'Open', status_type: 'ticket', order_number: 1, is_closed: false },
      { tenant: target.tenant, status_id: closedStatus, name: 'Closed', status_type: 'ticket', order_number: 2, is_closed: true },
    ]);
    await db('priorities').insert({ tenant: target.tenant, priority_id: priority, priority_name: 'Normal', order_number: 1 });
    await db('co_management_relationships').insert({
      tenant: target.tenant, relationship_id: target.relationshipId, sponsor_tenant: msp, sponsor_client_id: target.sponsorClientId,
      state: 'active', visibility_mode: 'board_scope', escalation_board_id: mspBoard, accepted_by: target.admin.userId, accepted_at: new Date(),
    });
    await db('co_management_board_scopes').insert({ tenant: target.tenant, relationship_id: target.relationshipId, board_id: target.boardScoped, can_collaborate: true });
    if (assigned) {
      await db('co_management_staff_assignments').insert({ tenant: msp, customer_tenant: target.tenant, relationship_id: target.relationshipId,
        principal_type: 'user', principal_id: tech.userId, relationship_role: 'technician' });
    }
    target.tickets = {};
    let seconds = 0;
    for (const [key, number, board, closed] of tickets) {
      const ticketId = randomUUID();
      target.tickets[key] = ticketId;
      const stamp = new Date(Date.UTC(2026, 0, 1, 0, 0, seconds++));
      await db('tickets').insert({ tenant: target.tenant, ticket_id: ticketId, ticket_number: number, title: `${label} ${key} ticket ${number}`,
        client_id: customerClient, board_id: board === 'scoped' ? target.boardScoped : target.boardUnscoped,
        status_id: closed ? closedStatus : openStatus, priority_id: priority, is_closed: closed, entered_by: target.admin.userId,
        entered_at: stamp, updated_at: stamp });
    }
  }

  const resource = (c: Customer, key: string): CoManagedSharedResource => ({ tenant: c.tenant, relationshipId: c.relationshipId, kind: 'ticket', id: c.tickets[key] });
  const note = 'shared IT note';
  const rq = (view: 'working' | 'oversight', extra: Partial<CoManagedTicketQueueRequest> = {}) => getCoManagedTicketQueue(db, tech, { view, ...extra });
  const tag = (page: { items: Array<{ tenant: string; ticketId: string; fields: { ticket_number?: string | null } }> }) =>
    page.items.map(item => `${item.tenant === A.tenant ? 'A' : item.tenant === B.tenant ? 'B' : 'C'}:${item.fields.ticket_number}`).sort();
  const work = (c: Customer, key: string) => db('co_management_ticket_work').where({ tenant: c.tenant, relationship_id: c.relationshipId, ticket_id: c.tickets[key] }).first();
  const rowCounts = async () => Object.fromEntries(await Promise.all(['co_management_ticket_work', 'co_management_ticket_handoffs', 'co_managed_ticket_references']
    .map(async t => [t, Number((await db(t).count('* as n').first())!.n)])));
  const escalate = (c: Customer, key: string, expectedRevision: number, operationId = randomUUID()) =>
    escalateCoManagedTicket(db, c.admin, resource(c, key), { operationId, expectedRevision, note });
  const handBack = (actor: CoManagedSessionActor, c: Customer, key: string, expectedRevision: number, operationId = randomUUID()) =>
    handBackCoManagedTicket(db, actor, resource(c, key), { operationId, expectedRevision, note });
  const codeOf = async (promise: Promise<unknown>) => promise.then(() => 'ok', (error: any) => (error instanceof CoManagedTicketHandoffError ? error.code : `${error?.name}:${error?.message}`));

  beforeAll(async () => {
    db = await createTestDbConnection({ databaseName: 'l3b1_queue_test' });
    msp = await createTenant(db, 'Sponsor MSP', { productCode: 'psa' });
    mspBoard = randomUUID();
    await db('boards').insert({ tenant: msp, board_id: mspBoard, board_name: 'Escalations', is_inactive: false });
    tech = await actorFor(msp, [['ticket', 'read'], ['ticket', 'update']]);
    await seedCustomer(A, 'A', [['a1', '1001', 'scoped', false], ['a2', '1002', 'unscoped', false], ['a3', '1003', 'unscoped', false], ['a4', '1004', 'scoped', true]], true);
    await seedCustomer(B, 'B', [['b1', '1001', 'scoped', false], ['b2', '1002', 'unscoped', false]], true);
    await seedCustomer(C, 'C', [['c1', '1001', 'scoped', false]], false);
  }, 300_000);

  afterAll(async () => {
    await db?.destroy();
  });

  it('shows nothing in Working and only board-scoped customer tickets in Oversight before any escalation', async () => {
    const working = await rq('working', { state: 'all' });
    expect(working.items).toEqual([]);
    expect(working.assignedRelationshipCount).toBe(2);
    const oversight = await rq('oversight', { state: 'all' });
    expect(tag(oversight)).toEqual(['A:1001', 'A:1004', 'B:1001']);
    // c1 (no staff assignment) and the unscoped, unescalated tickets are not part of the relation at all.
    expect(oversight.items.every(item => item.fields.responsibility === 'customer')).toBe(true);
    expect(oversight.openCount).toBe(2);
    expect(oversight.closedCount).toBe(1);
  });

  it('Working shows only MSP-responsible tickets; Oversight adds the customer-handled board-scoped ones; duplicates stay distinct', async () => {
    const a2 = await escalate(A, 'a2', 0);
    const b2 = await escalate(B, 'b2', 0);
    expect(a2).toMatchObject({ appliedRevision: 1, transition: 'escalated' });
    expect(b2).toMatchObject({ appliedRevision: 1, transition: 'escalated' });

    const working = await rq('working');
    expect(tag(working)).toEqual(['A:1002', 'B:1002']);
    expect(working.items.every(item => item.fields.responsibility === 'msp')).toBe(true);
    // Same ticket number in two workspaces: two rows keyed by workspace tenant + relationship id.
    const keys = working.items.map(item => `${item.tenant}/${item.relationshipId}`);
    expect(new Set(keys).size).toBe(2);
    expect(new Set(working.items.map(item => item.ticketId)).size).toBe(2);
    expect(working.items.map(item => item.relationshipId).sort()).toEqual([A.relationshipId, B.relationshipId].sort());
    expect(working.workspaces.map(w => w.tenant).sort()).toEqual([A.tenant, B.tenant].sort());

    const oversight = await rq('oversight');
    expect(tag(oversight)).toEqual(['A:1001', 'A:1002', 'B:1001', 'B:1002']);
    const handled = oversight.items.filter(item => item.fields.responsibility === 'customer').map(item => item.ticketId).sort();
    expect(handled).toEqual([A.tickets.a1, B.tickets.b1].sort());
    // Workspace narrowing keeps each duplicate number inside its own workspace.
    expect(tag(await rq('oversight', { workspaceTenant: A.tenant }))).toEqual(['A:1001', 'A:1002']);
    expect(tag(await rq('oversight', { workspaceTenant: B.tenant.toUpperCase() }))).toEqual(['B:1001', 'B:1002']);
    // Searching by the duplicated number finds both, never merging them.
    expect(tag(await rq('oversight', { search: '1002' }))).toEqual(['A:1002', 'B:1002']);
    // Sponsor-client narrowing is by relationship.
    expect(tag(await rq('oversight', { clientId: B.sponsorClientId }))).toEqual(['B:1001', 'B:1002']);
  });

  it('searches origins only in authorized workspaces and honors relationship redactions', async () => {
    const sourceNumber = 'OLD-AMP-10421';
    const links = [A, B, C].map(customer => ({
      tenant: customer.tenant, link_id: randomUUID(), entity_type: 'ticket',
      entity_id: Object.values(customer.tickets)[0], ticket_id: Object.values(customer.tickets)[0],
      system: 'psa_import', external_id: sourceNumber, relationship: 'origin',
    }));
    try {
      for (const link of links) await db('external_entity_links').insert(link);
      const result = await rq('oversight', { search: sourceNumber, state: 'all' });
      expect(result.items.map(item => item.tenant).sort()).toEqual([A.tenant, B.tenant].sort());
      expect(result.totalCount).toBe(2);
      expect(result.items.every(item => !('source_number_matches' in item))).toBe(true);
      for (const hidden of ['ticket_number', 'external_entity_links', 'external_links.external_id']) {
        await db('co_management_relationships').where({ tenant: A.tenant, relationship_id: A.relationshipId }).update({ redacted_fields: [hidden] });
        const masked = await rq('oversight', { search: sourceNumber, state: 'all' });
        expect(masked.items.map(item => item.tenant)).toEqual([B.tenant]);
        expect(masked.totalCount).toBe(1);
      }
    } finally {
      await db('co_management_relationships').where({ tenant: A.tenant, relationship_id: A.relationshipId }).update({ redacted_fields: [] });
      for (const link of links) await db('external_entity_links').where({ tenant: link.tenant, link_id: link.link_id }).delete();
    }
  });

  it('paginates with a stable total across pages and equals the export', async () => {
    const all = await exportCoManagedTicketQueue(db, tech, { view: 'oversight', state: 'all', sort: 'number', direction: 'asc' });
    expect(all).toHaveLength(5);
    const pages = [];
    for (const page of [1, 2, 3]) pages.push(await rq('oversight', { state: 'all', sort: 'number', direction: 'asc', page, pageSize: 2 }));
    expect(pages.map(p => p.items.length)).toEqual([2, 2, 1]);
    expect(pages.every(p => p.totalCount === 5 && p.pageSize === 2)).toBe(true);
    expect(pages.map(p => p.page)).toEqual([1, 2, 3]);
    const paged = pages.flatMap(p => p.items.map(item => `${item.tenant}/${item.ticketId}`));
    expect(new Set(paged).size).toBe(5);
    expect(paged).toEqual(all.map(item => `${item.tenant}/${item.ticketId}`));
    // Beyond the last page: no rows, same total.
    const beyond = await rq('oversight', { state: 'all', page: 9, pageSize: 2 });
    expect(beyond.items).toEqual([]);
    expect(beyond.totalCount).toBe(5);
    // Numbers sort ascending, ties broken deterministically by tenant.
    expect(all.map(item => item.fields.ticket_number)).toEqual(['1001', '1001', '1002', '1002', '1004']);
  });

  it('signal counts equal the rows of the matching reader filter for both signals', async () => {
    // a2 becomes assigned to the technician and awaits an internal reply; b2 stays escalated and unassigned.
    await db('co_managed_ticket_references').where({ tenant: msp, customer_tenant: A.tenant, ticket_id: A.tickets.a2 }).update({ assigned_to: tech.userId });
    await db('tickets').where({ tenant: A.tenant, ticket_id: A.tickets.a2 }).update({ response_state: 'awaiting_internal' });

    for (const view of ['working', 'oversight'] as const) {
      const page = await rq(view);
      const escalated = await rq(view, { signal: 'escalated_unassigned', state: 'open' });
      const awaiting = await rq(view, { signal: 'awaiting_reply', state: 'open' });
      expect(page.signals).toEqual({ escalatedUnassigned: 1, awaitingReply: 1 });
      expect(escalated.items.length).toBe(page.signals.escalatedUnassigned);
      expect(escalated.totalCount).toBe(page.signals.escalatedUnassigned);
      expect(awaiting.items.length).toBe(page.signals.awaitingReply);
      expect(tag(escalated)).toEqual(['B:1002']);
      expect(tag(awaiting)).toEqual(['A:1002']);
    }
    // Counts ignore workspace/search narrowing and agree with the client-narrowed reader.
    const narrowed = await rq('working', { clientId: A.sponsorClientId });
    expect(narrowed.signals).toEqual({ escalatedUnassigned: 0, awaitingReply: 1 });
    expect((await rq('working', { clientId: A.sponsorClientId, signal: 'escalated_unassigned' })).items).toHaveLength(0);
    // Closing the ticket drops it from the open signal.
    const closed = await db('statuses').where({ tenant: A.tenant, is_closed: true }).first('status_id');
    await db('tickets').where({ tenant: A.tenant, ticket_id: A.tickets.a2 }).update({ status_id: closed.status_id, is_closed: true });
    expect((await rq('working')).signals).toEqual({ escalatedUnassigned: 1, awaitingReply: 0 });
    const reopened = await db('statuses').where({ tenant: A.tenant, is_closed: false }).first('status_id');
    await db('tickets').where({ tenant: A.tenant, ticket_id: A.tickets.a2 }).update({ status_id: reopened.status_id, is_closed: false });
    await db('co_managed_ticket_references').where({ tenant: msp, customer_tenant: A.tenant, ticket_id: A.tickets.a2 }).update({ assigned_to: null });
    await db('tickets').where({ tenant: A.tenant, ticket_id: A.tickets.a2 }).update({ response_state: null });
  });

  it('an unknown, unassigned or unavailable workspaceTenant never widens to all', async () => {
    const baseline = await rq('oversight', { state: 'all' });
    expect(baseline.totalCount).toBeGreaterThan(0);

    const unknown = await rq('oversight', { state: 'all', workspaceTenant: randomUUID() });
    expect(unknown.items).toEqual([]);
    expect(unknown.totalCount).toBe(0);
    // A real workspace with a live relationship, but no staff assignment for this technician.
    const unassigned = await rq('oversight', { state: 'all', workspaceTenant: C.tenant });
    expect(unassigned.items).toEqual([]);
    expect(unassigned.totalCount).toBe(0);
    // The sponsor's own workspace is not a shared-work workspace either.
    expect((await rq('working', { state: 'all', workspaceTenant: msp })).items).toEqual([]);

    // A suspended customer workspace is unavailable: it vanishes, its rows are not served under any filter.
    await db('tenants').where({ tenant: B.tenant }).update({ suspended_at: new Date() });
    try {
      const suspended = await rq('oversight', { state: 'all', workspaceTenant: B.tenant });
      expect(suspended.items).toEqual([]);
      expect(suspended.totalCount).toBe(0);
      const widened = await rq('oversight', { state: 'all' });
      expect(tag(widened).every(row => row.startsWith('A:'))).toBe(true);
      expect(widened.workspaces.map(w => w.tenant)).toEqual([A.tenant]);
    } finally {
      await db('tenants').where({ tenant: B.tenant }).update({ suspended_at: null });
    }
    // Malformed ids are refused outright.
    await expect(rq('oversight', { workspaceTenant: 'not-a-uuid' })).rejects.toMatchObject({ code: 'CO_MANAGED_SHARED_WORK_FORBIDDEN' });
  });

  it('replaying an operation on the real database returns the identical receipt and adds no rows', async () => {
    const operationId = randomUUID();
    const first = await escalate(A, 'a3', 0, operationId);
    const before = await rowCounts();
    const replay = await escalate(A, 'a3', 0, operationId);
    expect(replay).toEqual(first);
    expect(await rowCounts()).toEqual(before);
    // Replay after later transitions still yields the original receipt.
    const back = await handBack(tech, A, 'a3', 1);
    expect(back.appliedRevision).toBe(2);
    const afterBack = await rowCounts();
    expect(await escalate(A, 'a3', 0, operationId)).toEqual(first);
    expect(await rowCounts()).toEqual(afterBack);
    // The same operation id with a different payload is a conflict, never a silent replay.
    expect(await codeOf(escalateCoManagedTicket(db, A.admin, resource(A, 'a3'), { operationId, expectedRevision: 0, note: 'different note' }))).toBe('HANDOFF_CHANGED');
    expect(await rowCounts()).toEqual(afterBack);
    // Hand back replay too.
    const backOperation = randomUUID();
    await escalate(A, 'a3', 2);
    const second = await handBack(tech, A, 'a3', 3, backOperation);
    const beforeReplay = await rowCounts();
    expect(await handBack(tech, A, 'a3', 3, backOperation)).toEqual(second);
    expect(await rowCounts()).toEqual(beforeReplay);
    expect((await work(A, 'a3')).revision).toBe(4);
  });

  it('a ticket leaves Working after MSP hand back, after customer take back, and after revocation', async () => {
    expect(tag(await rq('working'))).toEqual(['A:1002', 'B:1002']);

    // MSP hand back (a2: unscoped board, so the explicit grant is its only visibility).
    await handBack(tech, A, 'a2', 1);
    expect(tag(await rq('working'))).toEqual(['B:1002']);
    expect((await work(A, 'a2')).responsibility).toBe('customer');
    // Hand back never removes visibility: still an Oversight row, now customer-handled.
    const oversight = await rq('oversight');
    expect(oversight.items.find(item => item.ticketId === A.tickets.a2)?.fields.responsibility).toBe('customer');

    // Re-escalate, then the customer takes it back.
    await escalate(A, 'a2', 2);
    expect(tag(await rq('working'))).toEqual(['A:1002', 'B:1002']);
    await handBack(A.admin, A, 'a2', 3);
    expect(tag(await rq('working'))).toEqual(['B:1002']);

    // Re-escalate, then the customer administrator revokes the explicit grant.
    await escalate(A, 'a2', 4);
    expect(tag(await rq('working'))).toEqual(['A:1002', 'B:1002']);
    const revoked = await revokeCoManagedTicketGrant(db, A.admin, resource(A, 'a2'), { operationId: randomUUID(), expectedRevision: 5, note });
    expect(revoked).toMatchObject({ transition: 'access_revoked', appliedRevision: 6 });
    expect(tag(await rq('working'))).toEqual(['B:1002']);
    expect((await work(A, 'a2')).grant_revoked_at).not.toBeNull();
    // An unscoped ticket with a revoked grant is gone from Oversight as well; a board-scoped one would stay.
    expect(tag(await rq('oversight', { workspaceTenant: A.tenant, state: 'all' }))).toEqual(['A:1001', 'A:1003', 'A:1004']);
    // The MSP technician can no longer act on it.
    expect(await codeOf(handBack(tech, A, 'a2', 6))).toMatch(/CoManagedSharedWorkError/);
    // A revocation of a board-scoped ticket leaves it in Oversight (the board grant is independent) but out of Working.
    await escalate(A, 'a1', 0);
    expect(tag(await rq('working', { workspaceTenant: A.tenant }))).toEqual(['A:1001']);
    await revokeCoManagedTicketGrant(db, A.admin, resource(A, 'a1'), { operationId: randomUUID(), expectedRevision: 1, note });
    expect(tag(await rq('working', { workspaceTenant: A.tenant }))).toEqual([]);
    expect(tag(await rq('oversight', { workspaceTenant: A.tenant }))).toContain('A:1001');
  });

  it('serialises concurrent transitions on one ticket: exactly one wins, the other gets HANDOFF_CHANGED', async () => {
    // (1) Two concurrent escalations from revision 0 (customer path, separate pooled connections).
    const escalations = await Promise.all([codeOf(escalate(B, 'b1', 0)), codeOf(escalate(B, 'b1', 0))]);
    expect(escalations.filter(code => code === 'ok')).toHaveLength(1);
    expect(escalations.filter(code => code === 'HANDOFF_CHANGED')).toHaveLength(1);
    expect(await work(B, 'b1')).toMatchObject({ revision: 1, responsibility: 'msp' });
    expect(Number((await db('co_management_ticket_handoffs').where({ tenant: B.tenant, ticket_id: B.tickets.b1 }).count('* as n').first())!.n)).toBe(1);
    expect(Number((await db('co_managed_ticket_references').where({ tenant: msp, customer_tenant: B.tenant, ticket_id: B.tickets.b1 }).count('* as n').first())!.n)).toBe(1);

    // (2) MSP hand back races a customer take back at the same revision (two different admission wrappers, one ticket lock).
    for (let round = 0; round < 3; round++) {
      const revision = (await work(B, 'b2')).revision;
      if ((await work(B, 'b2')).responsibility !== 'msp') await escalate(B, 'b2', revision);
      const current = (await work(B, 'b2')).revision;
      const results = await Promise.all([codeOf(handBack(tech, B, 'b2', current)), codeOf(handBack(B.admin, B, 'b2', current))]);
      expect(results.filter(code => code === 'ok'), JSON.stringify(results)).toHaveLength(1);
      expect(results.filter(code => code === 'HANDOFF_CHANGED'), JSON.stringify(results)).toHaveLength(1);
      expect(await work(B, 'b2')).toMatchObject({ revision: current + 1, responsibility: 'customer' });
      const events = await db('co_management_ticket_handoffs').where({ tenant: B.tenant, ticket_id: B.tickets.b2 }).orderBy('revision');
      expect(events.map(event => event.revision)).toEqual(events.map((_, index) => index + 1));
    }
  }, 120_000);

  it('applies bundle assignment redactions without vacuous signal checks', async () => {
    const unassignedId = A.tickets.a4, assignedId = A.tickets.a3, customerAssignedId = B.tickets.b1;
    const a4Ticket = await db('tickets').where({ tenant: A.tenant, ticket_id: unassignedId }).first();
    const a3Ticket = await db('tickets').where({ tenant: A.tenant, ticket_id: assignedId }).first();
    const a4Work = await work(A, 'a4'), a3Work = await work(A, 'a3');
    const a3ReferenceBefore = await db('co_managed_ticket_references').where({ tenant: msp, customer_tenant: A.tenant, relationship_id: A.relationshipId, ticket_id: assignedId }).first();
    const bTicket = await db('tickets').where({ tenant: B.tenant, ticket_id: customerAssignedId }).first();
    const bWork = await work(B, 'b1');
    const bReference = await db('co_managed_ticket_references').where({ tenant: msp, customer_tenant: B.tenant, relationship_id: B.relationshipId, ticket_id: customerAssignedId }).first();
    const priorTechName = await db('users').where({ tenant: msp, user_id: tech.userId }).first('first_name', 'last_name');
    const priorCustomerAssigneeName = await db('users').where({ tenant: B.tenant, user_id: B.admin.userId }).first('first_name', 'last_name');
    const previousPolicies = await Promise.all([A, B].map(c => db('co_management_relationships').where({ tenant: c.tenant, relationship_id: c.relationshipId }).first('redacted_fields')));
    const openStatus = await db('statuses').where({ tenant: A.tenant, is_closed: false }).first('status_id');
    const bundleId = randomUUID(), revisionId = randomUUID();
    const a3EscalationId = randomUUID();
    const reference = (ticketId: string, tenant = A.tenant, relationshipId = A.relationshipId) =>
      db('co_managed_ticket_references').where({ tenant: msp, customer_tenant: tenant, relationship_id: relationshipId, ticket_id: ticketId }).first();
    const ticketState = (ticketId: string, tenant = A.tenant) => db('tickets').where({ tenant, ticket_id: ticketId }).first('assigned_to', 'response_state');
    const expectVisibleSignals = async () => {
      const page = await rq('working', { state: 'all' });
      expect(page.signals).toEqual({ escalatedUnassigned: 1, awaitingReply: 2 });
      expect((await rq('working', { signal: 'escalated_unassigned' })).items.map(row => row.ticketId)).toContain(unassignedId);
      expect((await rq('working', { signal: 'awaiting_reply' })).items.map(row => row.ticketId).sort()).toEqual([assignedId, customerAssignedId].sort());
      return page;
    };
    try {
      await db('tickets').where({ tenant: A.tenant, ticket_id: unassignedId }).update({ status_id: openStatus.status_id, is_closed: false });
      if (a4Work) throw new Error('Expected an untouched A:a4 work row for this isolated signal regression');
      if (!a3Work || a3Work.responsibility !== 'customer' || a3Work.grant_revoked_at || !a3ReferenceBefore) {
        throw new Error('Expected A:a3 to retain its customer-handled explicit grant from the earlier handoff fixture');
      }
      await escalate(A, 'a4', 0);
      await escalate(A, 'a3', a3Work.revision, a3EscalationId);
      await db('users').where({ tenant: msp, user_id: tech.userId }).update({ first_name: 'Queue', last_name: 'Tester' });
      await db('co_managed_ticket_references').where({ tenant: msp, customer_tenant: A.tenant, relationship_id: A.relationshipId, ticket_id: assignedId })
        .update({ assigned_to: tech.userId, assigned_team_id: null });
      await db('tickets').where({ tenant: A.tenant, ticket_id: assignedId }).update({ response_state: 'awaiting_internal' });
      if (!bWork || !bReference) throw new Error('Expected B:b1 work and reference from the preceding queue fixtures');
      await db('users').where({ tenant: B.tenant, user_id: B.admin.userId }).update({ first_name: 'Customer', last_name: 'Assignee' });
      await db('tickets').where({ tenant: B.tenant, ticket_id: customerAssignedId }).update({ assigned_to: B.admin.userId, response_state: 'awaiting_internal' });
      await db('co_management_ticket_work').where({ tenant: B.tenant, relationship_id: B.relationshipId, ticket_id: customerAssignedId })
        .update({ responsibility: 'customer', grant_revoked_at: null });
      await db('co_managed_ticket_references').where({ tenant: msp, customer_tenant: B.tenant, relationship_id: B.relationshipId, ticket_id: customerAssignedId })
        .update({ assigned_to: tech.userId, assigned_team_id: null });

      const plainWorking = await expectVisibleSignals();
      expect(tag(plainWorking)).toContain('A:1004');
      expect(tag(plainWorking)).toContain('A:1003');
      expect(tag(plainWorking)).toContain('B:1001');
      const plainUnassigned: any = await getCoManagedTicketAssignment(db, tech, resource(A, 'a4'));
      expect(plainUnassigned).toMatchObject({ hasAssignment: false, mspAssignment: null });
      const plainAssignment: any = await getCoManagedTicketAssignment(db, tech, resource(A, 'a3'));
      expect(plainAssignment).toMatchObject({ hasAssignment: true, mspAssignment: { name: 'Queue Tester' } });
      const plainDetails = await getCoManagedSharedTicketDetails(db, tech, resource(B, 'b1'));
      expect(plainDetails.fields.customer_assignee).toEqual({ name: 'Customer Assignee' });
      const plainOversight = await rq('oversight', { state: 'all' });
      expect(plainOversight.items.find(row => row.tenant === B.tenant)?.workspaceName).toBe('Customer B');
      expect(plainOversight.workspaces.find(workspace => workspace.tenant === B.tenant)?.name).toBe('Customer B');

      // Capture durable assignment/response state before either policy is tightened.
      const storedBeforeRedaction = {
        a4Work: await work(A, 'a4'), a4Reference: await reference(unassignedId), a4Ticket: await ticketState(unassignedId),
        a3Work: await work(A, 'a3'), a3Reference: await reference(assignedId), a3Ticket: await ticketState(assignedId),
        bWork: await work(B, 'b1'), bReference: await reference(customerAssignedId, B.tenant, B.relationshipId), bTicket: await ticketState(customerAssignedId, B.tenant),
      };

      const beforeBundleRedaction = await expectVisibleSignals();
      expect(tag(beforeBundleRedaction)).toEqual(expect.arrayContaining(['A:1004', 'A:1003', 'B:1001']));

      // A published user bundle contributes redactions to both authorized relationship projections.
      await db('authorization_bundles').insert({ tenant: msp, bundle_id: bundleId, bundle_key: `queue-redact-${bundleId.slice(0, 8)}`, name: 'Queue redaction regression', is_system: false, status: 'active' });
      await db('authorization_bundle_revisions').insert({ tenant: msp, revision_id: revisionId, bundle_id: bundleId, revision_number: 1, lifecycle_state: 'published' });
      await db('authorization_bundles').where({ tenant: msp, bundle_id: bundleId }).update({ published_revision_id: revisionId });
      await db('authorization_bundle_rules').insert({ tenant: msp, bundle_id: bundleId, revision_id: revisionId, resource_type: 'ticket', action: 'read',
        template_key: 'selected_boards', constraint_key: 'hide_sensitive_fields', effect: 'narrow',
        config: JSON.stringify({ redactedFields: ['tickets.assignee_name', 'values.organization_name'], selectedBoardIds: [mspBoard] }), position: 0 });
      await db('authorization_bundle_assignments').insert({ tenant: msp, bundle_id: bundleId, target_type: 'user', target_id: tech.userId, status: 'active' });

      const bundledWorking = await rq('working', { state: 'all' });
      expect(tag(bundledWorking)).toContain('A:1004');
      expect(tag(bundledWorking)).toContain('A:1003');
      expect(tag(bundledWorking)).not.toContain('B:1001');
      expect(bundledWorking.totalCount).toBe(2);
      expect(bundledWorking.items.find(row => row.ticketId === unassignedId)?.fields.has_msp_assignment).toBeUndefined();
      expect(bundledWorking.items.find(row => row.ticketId === assignedId)?.fields.has_msp_assignment).toBeUndefined();
      expect(bundledWorking.signals).toEqual({ escalatedUnassigned: 0, awaitingReply: 0 });
      expect(bundledWorking.items.every(row => row.workspaceName === '(redacted workspace)')).toBe(true);
      expect(bundledWorking.workspaces.every(workspace => workspace.name === '(redacted workspace)')).toBe(true);
      expect((await rq('working', { signal: 'escalated_unassigned' })).items).toEqual([]);
      expect((await rq('working', { signal: 'awaiting_reply' })).items).toEqual([]);
      const bundledEmptySignal = await rq('working', { signal: 'awaiting_reply' });
      expect(bundledEmptySignal.items).toEqual([]);
      expect(bundledEmptySignal.workspaces.every(workspace => workspace.name === '(redacted workspace)')).toBe(true);
      expect(JSON.stringify(bundledWorking)).not.toContain('Queue Tester');
      expect(JSON.stringify(bundledWorking)).not.toContain('Customer Assignee');
      const bundledAssignment = await getCoManagedTicketAssignment(db, tech, resource(A, 'a3'));
      expect(bundledAssignment).not.toHaveProperty('mspAssignment');
      expect(JSON.stringify(bundledAssignment)).not.toContain('Queue Tester');
      const bundledDetails = await getCoManagedSharedTicketDetails(db, tech, resource(B, 'b1'));
      expect(bundledDetails.fields.customer_assignee).toBeUndefined();
      expect(JSON.stringify(bundledDetails)).not.toContain('Customer Assignee');
      const bundledOversight = await rq('oversight', { state: 'all' });
      expect(bundledOversight.totalCount).toBe(plainOversight.totalCount);
      const bundledExport = await exportCoManagedTicketQueue(db, tech, { view: 'oversight', state: 'all' });
      expect(bundledExport.find(row => row.ticketId === assignedId)?.fields.has_msp_assignment).toBeUndefined();
      expect(bundledOversight.items.every(row => row.workspaceName === '(redacted workspace)')).toBe(true);
      expect(bundledOversight.workspaces.every(workspace => workspace.name === '(redacted workspace)')).toBe(true);
      expect(bundledExport.every(row => row.workspaceName === '(redacted workspace)')).toBe(true);
      expect(JSON.stringify(bundledOversight)).not.toContain('Queue Tester');
      expect(JSON.stringify(bundledExport)).not.toContain('Queue Tester');
      expect(JSON.stringify(bundledExport)).not.toContain('Customer Assignee');
      expect(await work(A, 'a4')).toEqual(storedBeforeRedaction.a4Work);
      expect(await reference(unassignedId)).toEqual(storedBeforeRedaction.a4Reference);
      expect(await ticketState(unassignedId)).toEqual(storedBeforeRedaction.a4Ticket);
      expect(await work(A, 'a3')).toEqual(storedBeforeRedaction.a3Work);
      expect(await reference(assignedId)).toEqual(storedBeforeRedaction.a3Reference);
      expect(await ticketState(assignedId)).toEqual(storedBeforeRedaction.a3Ticket);
      expect(await work(B, 'b1')).toEqual(storedBeforeRedaction.bWork);
      expect(await reference(customerAssignedId, B.tenant, B.relationshipId)).toEqual(storedBeforeRedaction.bReference);
      expect(await ticketState(customerAssignedId, B.tenant)).toEqual(storedBeforeRedaction.bTicket);

      await db('authorization_bundle_assignments').where({ tenant: msp, bundle_id: bundleId }).delete();
      await db('authorization_bundle_rules').where({ tenant: msp, bundle_id: bundleId }).delete();
      await db('authorization_bundles').where({ tenant: msp, bundle_id: bundleId }).update({ published_revision_id: null });
      await db('authorization_bundle_revisions').where({ tenant: msp, bundle_id: bundleId }).delete();
      await db('authorization_bundles').where({ tenant: msp, bundle_id: bundleId }).delete();

      const beforeRelationshipRedaction = await expectVisibleSignals();
      expect(tag(beforeRelationshipRedaction)).toEqual(expect.arrayContaining(['A:1004', 'A:1003', 'B:1001']));
      expect(await work(A, 'a4')).toEqual(storedBeforeRedaction.a4Work);
      expect(await reference(unassignedId)).toEqual(storedBeforeRedaction.a4Reference);
      expect(await ticketState(unassignedId)).toEqual(storedBeforeRedaction.a4Ticket);
      expect(await work(A, 'a3')).toEqual(storedBeforeRedaction.a3Work);
      expect(await reference(assignedId)).toEqual(storedBeforeRedaction.a3Reference);
      expect(await ticketState(assignedId)).toEqual(storedBeforeRedaction.a3Ticket);
      expect(await work(B, 'b1')).toEqual(storedBeforeRedaction.bWork);
      expect(await reference(customerAssignedId, B.tenant, B.relationshipId)).toEqual(storedBeforeRedaction.bReference);
      expect(await ticketState(customerAssignedId, B.tenant)).toEqual(storedBeforeRedaction.bTicket);
      await db('co_management_relationships').where({ tenant: A.tenant, relationship_id: A.relationshipId }).update({ redacted_fields: ['tickets.assignee_name'] });
      await db('co_management_relationships').where({ tenant: B.tenant, relationship_id: B.relationshipId }).update({ redacted_fields: ['values.organization_name'] });

      const tightenedAssignment = await getCoManagedTicketAssignment(db, tech, resource(A, 'a3'));
      expect(tightenedAssignment).not.toHaveProperty('mspAssignment');
      expect(JSON.stringify(tightenedAssignment)).not.toContain('Queue Tester');
      const tightenedDetails = await getCoManagedSharedTicketDetails(db, tech, resource(B, 'b1'));
      expect(tightenedDetails.fields.customer_assignee).toEqual({ name: 'Customer Assignee' });
      const tightenedWorking = await rq('working', { state: 'all' });
      expect(tag(tightenedWorking)).toContain('A:1004');
      expect(tag(tightenedWorking)).toContain('A:1003');
      expect(tag(tightenedWorking)).not.toContain('B:1001');
      expect(tightenedWorking.totalCount).toBe(2);
      expect(tightenedWorking.signals).toEqual({ escalatedUnassigned: 0, awaitingReply: 0 });
      expect((await rq('working', { signal: 'escalated_unassigned' })).items).toEqual([]);
      expect((await rq('working', { signal: 'awaiting_reply' })).items).toEqual([]);
      const tightenedOversight = await rq('oversight', { state: 'all' });
      expect(tightenedOversight.items.find(row => row.tenant === B.tenant)?.workspaceName).toBe('(redacted workspace)');
      expect(tightenedOversight.items.find(row => row.tenant === A.tenant)?.workspaceName).toBe('Customer A');
      expect(tightenedOversight.workspaces.find(workspace => workspace.tenant === B.tenant)?.name).toBe('(redacted workspace)');
      expect(tightenedOversight.workspaces.find(workspace => workspace.tenant === A.tenant)?.name).toBe('Customer A');
      expect(tightenedOversight.totalCount).toBe(plainOversight.totalCount);
      expect(tightenedOversight.openCount).toBe(plainOversight.openCount);
      expect(tightenedWorking.assignedRelationshipCount).toBe(plainWorking.assignedRelationshipCount);
      const exported = await exportCoManagedTicketQueue(db, tech, { view: 'oversight', state: 'all' });
      expect(exported.find(row => row.tenant === B.tenant)?.workspaceName).toBe('(redacted workspace)');
      expect(exported.find(row => row.tenant === A.tenant)?.workspaceName).toBe('Customer A');
      expect(exported.map(row => row.ticketId)).toEqual(expect.arrayContaining([unassignedId, assignedId, customerAssignedId]));
      expect(exported.find(row => row.ticketId === assignedId)?.fields.has_msp_assignment).toBeUndefined();
      expect(exported.find(row => row.ticketId === customerAssignedId)?.fields.has_msp_assignment).toBeUndefined();
      expect(await work(A, 'a4')).toEqual(storedBeforeRedaction.a4Work);
      expect(await reference(unassignedId)).toEqual(storedBeforeRedaction.a4Reference);
      expect(await ticketState(unassignedId)).toEqual(storedBeforeRedaction.a4Ticket);
      expect(await work(A, 'a3')).toEqual(storedBeforeRedaction.a3Work);
      expect(await reference(assignedId)).toEqual(storedBeforeRedaction.a3Reference);
      expect(await ticketState(assignedId)).toEqual(storedBeforeRedaction.a3Ticket);
      expect(await work(B, 'b1')).toEqual(storedBeforeRedaction.bWork);
      expect(await reference(customerAssignedId, B.tenant, B.relationshipId)).toEqual(storedBeforeRedaction.bReference);
      expect(await ticketState(customerAssignedId, B.tenant)).toEqual(storedBeforeRedaction.bTicket);
      await expect(getCoManagedSharedTicketDetails(db, A.admin, resource(B, 'b1'))).rejects.toThrow();
      await expect(getCoManagedTicketAssignment(db, A.admin, resource(B, 'b1'))).rejects.toThrow();
      await expect(getCoManagedSharedTicketDetails(db, tech, { ...resource(B, 'b1'), id: unassignedId })).rejects.toThrow();
    } finally {
      await db('authorization_bundle_assignments').where({ tenant: msp, bundle_id: bundleId }).delete();
      await db('authorization_bundle_rules').where({ tenant: msp, bundle_id: bundleId }).delete();
      await db('authorization_bundles').where({ tenant: msp, bundle_id: bundleId }).update({ published_revision_id: null });
      await db('authorization_bundle_revisions').where({ tenant: msp, bundle_id: bundleId }).delete();
      await db('authorization_bundles').where({ tenant: msp, bundle_id: bundleId }).delete();
      await Promise.all([A, B].map((c, index) => db('co_management_relationships').where({ tenant: c.tenant, relationship_id: c.relationshipId })
        .update({ redacted_fields: previousPolicies[index].redacted_fields ?? [] })));
      await db('co_managed_ticket_references').where({ tenant: msp, customer_tenant: A.tenant, relationship_id: A.relationshipId, ticket_id: unassignedId }).delete();
      await db('co_management_ticket_handoffs').where({ tenant: A.tenant, relationship_id: A.relationshipId, ticket_id: unassignedId }).delete();
      await db('co_management_ticket_work').where({ tenant: A.tenant, relationship_id: A.relationshipId, ticket_id: unassignedId }).delete();
      await db('co_management_ticket_handoffs').where({ tenant: A.tenant, relationship_id: A.relationshipId, operation_id: a3EscalationId }).delete();
      await db('co_management_ticket_work').where({ tenant: A.tenant, relationship_id: A.relationshipId, ticket_id: assignedId }).update(withoutTenant(a3Work));
      await db('co_managed_ticket_references').where({ tenant: msp, customer_tenant: A.tenant, relationship_id: A.relationshipId, ticket_id: assignedId }).update(withoutTenant(a3ReferenceBefore));
      await db('tickets').where({ tenant: A.tenant, ticket_id: unassignedId }).update({ status_id: a4Ticket.status_id, is_closed: a4Ticket.is_closed });
      await db('tickets').where({ tenant: A.tenant, ticket_id: assignedId }).update({ response_state: a3Ticket.response_state });
      await db('users').where({ tenant: msp, user_id: tech.userId }).update(priorTechName);
      if (bWork) await db('co_management_ticket_work').where({ tenant: B.tenant, relationship_id: B.relationshipId, ticket_id: customerAssignedId }).update(withoutTenant(bWork));
      if (bReference) await db('co_managed_ticket_references').where({ tenant: msp, customer_tenant: B.tenant, relationship_id: B.relationshipId, ticket_id: customerAssignedId }).update(withoutTenant(bReference));
      await db('tickets').where({ tenant: B.tenant, ticket_id: customerAssignedId }).update({ assigned_to: bTicket.assigned_to, response_state: bTicket.response_state });
      await db('users').where({ tenant: B.tenant, user_id: B.admin.userId }).update(priorCustomerAssigneeName);
    }
  }, 120_000);
  // Last on purpose: these cases mutate relationship.redacted_fields and always restore it.
  describe('relationship redacted_fields apply to the queue, its search, sort, counts, chooser and export', { shuffle: false }, () => {
    const redactFor = (c: Customer, fields: string[]) =>
      db('co_management_relationships').where({ tenant: c.tenant, relationship_id: c.relationshipId }).update({ redacted_fields: fields });
    const restore = async () => { await redactFor(A, []); await redactFor(B, []); };
    const all = (extra: Partial<CoManagedTicketQueueRequest> = {}) => rq('oversight', { state: 'all', ...extra });
    const rowsOf = (page: { items: Array<{ tenant: string }> }, c: Customer) => page.items.filter(item => item.tenant === c.tenant);
    const aTitles = () => db('tickets').where({ tenant: A.tenant }).pluck('title');

    it('A redacting title hides it on A rows only; B rows keep it in the same response', async () => {
      const baseline = await all();
      try {
        await redactFor(A, ['title']);
        const page = await all();
        expect(rowsOf(page, A).length).toBeGreaterThan(0);
        expect(rowsOf(page, B).length).toBeGreaterThan(0);
        for (const item of rowsOf(page, A)) {
          expect('title' in item.fields).toBe(false);
          expect(item.fields.ticket_number).toBeTruthy();
        }
        for (const item of rowsOf(page, B)) expect(typeof item.fields.title).toBe('string');
        // Masking a non-filter field never moves the unfiltered total.
        expect(page.totalCount).toBe(baseline.totalCount);
        expect(page.openCount).toBe(baseline.openCount);
        expect(page.closedCount).toBe(baseline.closedCount);
        expect(page.items.length).toBe(baseline.items.length);
        expect(JSON.stringify(page)).not.toContain('redaction_mask');
        // A's list does not leak onto B, including when narrowed to B's workspace.
        expect(rowsOf(await all({ workspaceTenant: B.tenant }), B).every(item => typeof item.fields.title === 'string')).toBe(true);
      } finally { await restore(); }
    });

    it('searching for A\'s real title finds none of A but still matches B', async () => {
      try {
        await redactFor(A, ['title']);
        const [aTitle] = (await aTitles()).filter(title => title.startsWith('A a1'));
        const [bTitle] = await db('tickets').where({ tenant: B.tenant, ticket_id: B.tickets.b1 }).pluck('title');
        expect(aTitle).toBeTruthy();
        const miss = await all({ search: aTitle });
        expect(rowsOf(miss, A)).toEqual([]);
        expect(miss.totalCount).toBe(0);
        expect(rowsOf(await all({ search: bTitle }), B).map(item => item.ticketId)).toEqual([B.tickets.b1]);
        // Unredacted control: the same search does find A, so the miss above is the redaction, not the data.
        await redactFor(A, []);
        expect(rowsOf(await all({ search: aTitle }), A).map(item => item.ticketId)).toEqual([A.tickets.a1]);
      } finally { await restore(); }
    });

    it('a redacted status never takes part in the state filter or the open/closed counts; a redacted number is not searchable', async () => {
      const baseline = await all();
      const closedA = rowsOf(await all({ state: 'closed' }), A).map(item => item.ticketId);
      expect(closedA).toEqual([A.tickets.a4]); // control: unredacted, A's closed ticket is found by state
      try {
        await redactFor(A, ['status']);
        // 'status' hides both status_name and is_closed for A's branch, so A matches neither bucket.
        const closed = await all({ state: 'closed' }), open = await all({ state: 'open' });
        expect(rowsOf(closed, A)).toEqual([]);
        expect(rowsOf(open, A)).toEqual([]);
        expect(closed.totalCount).toBe(rowsOf(closed, B).length);
        expect(open.totalCount).toBe(rowsOf(open, B).length);
        const everything = await all();
        expect(everything.openCount + everything.closedCount).toBe(rowsOf(everything, B).length);
        expect(everything.totalCount).toBe(baseline.totalCount); // 'all' still lists A's rows, just without status
        for (const item of rowsOf(everything, A)) { expect('status_name' in item.fields).toBe(false); expect('is_closed' in item.fields).toBe(false); }
        await redactFor(A, ['ticket_number', 'title']); // the seeded title embeds the number, so both must be masked
        // '1004' only exists on A's closed ticket: masked, it is neither found nor counted.
        const miss = await all({ search: '1004' });
        expect(miss.items).toEqual([]);
        expect(miss.totalCount).toBe(0);
        await redactFor(A, []);
        expect(rowsOf(await all({ search: '1004' }), A).map(item => item.ticketId)).toEqual([A.tickets.a4]);
      } finally { await restore(); }
    });

    it('sorting by title never reveals A\'s titles through ordering', async () => {
      try {
        await redactFor(A, ['title']);
        for (const direction of ['asc', 'desc'] as const) {
          const page = await all({ sort: 'title', direction });
          const a = rowsOf(page, A).map(item => item.ticketId);
          expect(a.length).toBeGreaterThan(1);
          // Masked values sort as NULL (last) and tie-break on ticket id, not on the hidden title.
          expect(page.items.slice(-a.length).map(item => item.ticketId)).toEqual(a);
          expect(a).toEqual([...a].sort());
        }
      } finally { await restore(); }
    });

    it('["*"] masks every field and the workspace name for A only; totalCount is unchanged', async () => {
      const baseline = await all();
      const nameA = (await db('tenants').where({ tenant: A.tenant }).first('client_name')).client_name;
      try {
        await redactFor(A, ['*']);
        const page = await all();
        expect(page.totalCount).toBe(baseline.totalCount);
        expect(rowsOf(page, A).length).toBe(rowsOf(baseline, A).length);
        for (const item of rowsOf(page, A)) {
          expect(item.fields).toEqual({});
          expect(item.workspaceName).toBe('(redacted workspace)');
        }
        for (const item of rowsOf(page, B)) {
          expect(Object.keys(item.fields).sort()).toEqual(expect.arrayContaining(['title', 'ticket_number', 'status_name', 'is_closed', 'responsibility']));
          expect(item.workspaceName).not.toBe('(redacted workspace)');
        }
        // A's rows are legitimately outside the open/closed buckets once is_closed is masked; B's are not.
        expect(page.openCount + page.closedCount).toBe(rowsOf(page, B).length);
        expect(JSON.stringify(page)).not.toContain(nameA);
        // Working view: responsibility and assignment are both hidden, so A contributes nothing there.
        expect(rowsOf(await rq('working', { state: 'all' }), A)).toEqual([]);
      } finally { await restore(); }
    });

    it('the workspace chooser shows the redacted label with A\'s tenant and A\'s real name appears nowhere', async () => {
      const nameA = (await db('tenants').where({ tenant: A.tenant }).first('client_name')).client_name;
      const nameB = (await db('tenants').where({ tenant: B.tenant }).first('client_name')).client_name;
      expect((await all()).workspaces).toContainEqual({ tenant: A.tenant, name: nameA });
      try {
        await redactFor(A, ['*']);
        const page = await all();
        expect(page.workspaces).toContainEqual({ tenant: A.tenant, name: '(redacted workspace)' });
        expect(page.workspaces).toContainEqual({ tenant: B.tenant, name: nameB });
        expect(page.workspaces.map(w => w.name)).not.toContain(nameA);
        expect(JSON.stringify(page)).not.toContain(nameA);
      } finally { await restore(); }
    });

    it('the export returns the same masked rows and A\'s titles appear nowhere in it', async () => {
      try {
        await redactFor(A, ['title']);
        const exported = await exportCoManagedTicketQueue(db, tech, { view: 'oversight', state: 'all', sort: 'number', direction: 'asc' });
        const paged = await all({ sort: 'number', direction: 'asc', pageSize: 100 });
        expect(exported).toEqual(paged.items);
        expect(rowsOf({ items: exported }, A).length).toBeGreaterThan(0);
        const serialized = JSON.stringify(exported);
        for (const title of await aTitles()) expect(serialized).not.toContain(title);
        expect(rowsOf({ items: exported }, B).every(item => typeof item.fields.title === 'string')).toBe(true);
      } finally { await restore(); }
    });

    it('the export action\'s CSV bytes omit A\'s redacted title and workspace name, and keep B\'s', async () => {
      // The CSV is built by the server action (unparseCSV over the queue read), so assert at that level. Only the
      // auth/capability/connection seams are replaced; the queue read, redaction SQL and CSV builder are real.
      vi.doMock('@alga-psa/auth', () => ({ withAuth: (fn: any) => (...args: any[]) => fn({ user_id: tech.userId, user_type: 'internal' }, { tenant: msp }, ...args) }));
      vi.doMock('@alga-psa/core/capability/server', () => ({ requireCapabilityForAction: async () => undefined }));
      vi.doMock('@alga-psa/db', async importOriginal => ({ ...(await importOriginal<any>()), createTenantKnex: async () => ({ knex: db }) }));
      vi.doMock('../../lib/co-managed/browserActor', () => ({ coManagedBrowserActor: async () => tech }));
      const nameA = (await db('tenants').where({ tenant: A.tenant }).first('client_name')).client_name;
      const nameB = (await db('tenants').where({ tenant: B.tenant }).first('client_name')).client_name;
      try {
        const { exportCoManagedTicketQueueAction } = await import('../../lib/actions/coManagedTicketQueueActions');
        const exportCsv = () => (exportCoManagedTicketQueueAction as any)({ view: 'oversight', state: 'all', sort: 'number', direction: 'asc' }) as Promise<{ csv: string; rowCount: number }>;
        // Oversight only lists A's board-scoped tickets, so derive the titles that can appear in the CSV from the unredacted queue.
        const shown = await all({ pageSize: 100 });
        const aShown = rowsOf(shown, A).map(item => item.fields.title as string), bShown = rowsOf(shown, B).map(item => item.fields.title as string);
        expect(aShown.length).toBeGreaterThan(0); expect(bShown.length).toBeGreaterThan(0);
        const control = await exportCsv();
        for (const title of aShown) expect(control.csv).toContain(title);
        expect(control.csv).toContain(nameA);
        // 'client_name' is the workspace-name alias the other co-managed readers use; it hides only the workspace name.
        await redactFor(A, ['client_name']);
        const byName = await exportCsv();
        expect(byName.csv).not.toContain(nameA);
        expect(byName.csv).toContain(nameB);
        expect(byName.csv).toContain('(redacted workspace)');
        for (const title of aShown) expect(byName.csv).toContain(title);
        await redactFor(A, ['title']);
        const titleOnly = await exportCsv();
        for (const title of await aTitles()) expect(titleOnly.csv).not.toContain(title);
        for (const title of bShown) expect(titleOnly.csv).toContain(title);
        expect(titleOnly.csv).toContain(nameA); // only the title is redacted, so the workspace name stays
        expect(titleOnly.csv).not.toContain('redaction_mask');
        // Absent keys are blank cells, never the string "undefined"/"null".
        expect(titleOnly.csv).not.toMatch(/undefined|null/);
        expect(titleOnly.csv.replace('\uFEFF', '').split(/\r?\n/)[0].split(',')).toContain('title');
        await redactFor(A, ['*']);
        const star = await exportCsv();
        expect(star.csv).not.toContain(nameA);
        for (const title of await aTitles()) expect(star.csv).not.toContain(title);
        expect(star.csv).toContain('(redacted workspace)');
        expect(star.rowCount).toBe(control.rowCount);
      } finally {
        vi.doUnmock('@alga-psa/auth'); vi.doUnmock('@alga-psa/core/capability/server'); vi.doUnmock('@alga-psa/db'); vi.doUnmock('../../lib/co-managed/browserActor');
        await restore();
      }
    }, 180_000);

    it('redacting hand-back fields removes write capability from projected rows while visible authorized rows retain it', async () => {
      try {
        const baseline = await all();
        expect(rowsOf(baseline, A).some(item => item.canHandBack)).toBe(true);
        await redactFor(A, ['*']);
        const projected = await all();
        expect(rowsOf(projected, A).length).toBeGreaterThan(0);
        expect(rowsOf(projected, A).every(item => item.canHandBack === false)).toBe(true);
        expect(rowsOf(projected, B).some(item => item.canHandBack)).toBe(true);
        expect(projected.totalCount).toBe(baseline.totalCount);
        const exported = await exportCoManagedTicketQueue(db, tech, { view: 'oversight', state: 'all' });
        expect(rowsOf({ items: exported }, A).every(item => item.canHandBack === false)).toBe(true);
        expect(rowsOf({ items: exported }, B).some(item => item.canHandBack)).toBe(true);
      } finally { await restore(); }
    });
  });
});
