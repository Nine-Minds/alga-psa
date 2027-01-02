/**
 * Card e52db87a, review feedback: the locked co-managed home identity (lockCoManagedHomeIdentity) now carries the
 * user's stored client portfolio and built-in resolver facts. This pins, on real Postgres, what that means for four
 * consumers outside sponsor administration, for three users:
 *
 *  - P: narrowed by a published bundle whose rules are `client_portfolio`, with one client in the stored portfolio
 *  - S: a live co-managed seat technician (sponsor tenant only; a customer workspace cannot hold a seat)
 *  - R: control, RBAC only
 *
 * Consumers: the shared ticket queue (ticketQueue.ts), workflow ticket authority and selector
 * (workflowTicketAuthority.ts), native schedule read (nativeScheduleRead.ts) and native interaction read and
 * update (nativeInteractionRead.ts, nativeInteractionCommand.ts). Nothing about authorization is mocked: RBAC rows,
 * bundle rows, portfolio rows, seat rows and the kernel are real. Each run uses its own scratch database.
 *
 * Run (from server/):  TEST_DB_PORT=5432 TEST_DB_NAME=card_e52db87a_test npx vitest run src/test/integration/coManagedLockedSubjectConsumers.db.test.ts
 * Set LOCKED_SUBJECT_MATRIX_OUT=<file> to write the observed allow/deny matrix as JSON.
 *
 * The expectations are the HEAD behaviour. Against the pre-card identity (sharedWorkIdentity.ts at 096db67621), P is
 * denied everywhere (its subject carried no portfolio) and S is allowed everywhere (no seat facts), so the P and S
 * rows fail; R is identical before and after.
 */
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import type { Knex } from 'knex';
import { afterAll, beforeAll, expect, it } from 'vitest';
import {
  createCoManagedSeatArrangement, getCoManagedTicketQueue, setCoManagedSeatBoardScope, type CoManagedSessionActor,
} from '@alga-psa/co-managed';
import { registerCoManagedSeatAuthority, CO_MANAGED_SEAT_RESOLVER_ID } from '@alga-psa/co-managed/seatAuthority';
import { retainBuiltinResolverSubject } from '@alga-psa/authorization/subject';
import { findCoManagedWorkflowTicketCandidates, retainCoManagedWorkflowTicketAuthority } from '../../../../packages/co-managed/src/workflowTicketAuthority';
import { readCoManagedNativeSchedules } from '../../../../packages/co-managed/src/nativeScheduleRead';
import { readCoManagedNativeInteractions } from '../../../../packages/co-managed/src/nativeInteractionRead';
import { updateCoManagedNativeInteraction } from '../../../../packages/co-managed/src/nativeInteractionCommand';
import { createTestDbConnection } from '../../../test-utils/dbConfig';
import { describeWithDb } from '../../../test-utils/requireDb';
import { createClient, createTenant, createUser } from '../../../test-utils/testDataFactory';

const describeDb = await describeWithDb();
const DAY = 86_400_000;
type Persona = 'P' | 'S' | 'R';
type Verdict = 'allowed' | 'denied';

describeDb('locked co-managed subject: portfolio and seat effects on everyday consumers (real Postgres)', { shuffle: false }, () => {
  let db: Knex;
  let msp: string, mspBoard: string, sponsorIn: string, sponsorOut: string;
  const sponsorActors = {} as Record<Persona, CoManagedSessionActor>;
  const runs = {} as Record<Persona, string>;
  const mspTickets = {} as Record<'in' | 'out', string>;
  const customers = {} as Record<'in' | 'out', { tenant: string; relationshipId: string; ticketId: string }>;
  let workspace: string;
  const workspaceActors = {} as Record<'P' | 'R', CoManagedSessionActor>;
  const workspaceClients = {} as Record<'in' | 'out', string>;
  const schedules = {} as Record<'in' | 'out', string>;
  const interactions = {} as Record<'in' | 'out', string>;
  const matrix: Record<string, unknown> = {};

  async function role(tenant: string, userId: string, permissions: Array<[string, string]>) {
    const roleId = randomUUID();
    await db('roles').insert({ tenant, role_id: roleId, role_name: `role-${roleId.slice(0, 8)}`, msp: true, client: false });
    for (const [resource, action] of permissions) {
      const permissionId = randomUUID();
      await db('permissions').insert({ tenant, permission_id: permissionId, resource, action, msp: true, client: false });
      await db('role_permissions').insert({ tenant, role_id: roleId, permission_id: permissionId });
    }
    await db('user_roles').insert({ tenant, user_id: userId, role_id: roleId });
  }
  async function actor(tenant: string, permissions: Array<[string, string]>): Promise<CoManagedSessionActor> {
    const userId = await createUser(db, tenant, { user_type: 'internal' });
    await role(tenant, userId, permissions);
    const sessionId = randomUUID();
    await db('sessions').insert({ tenant, session_id: sessionId, user_id: userId, expires_at: new Date(Date.now() + DAY), created_at: new Date() });
    return { kind: 'session', tenant, userId, sessionId };
  }
  /** A published, open-baseline bundle assigned to the user, every rule `client_portfolio` (as the review fixture). */
  async function portfolioBundle(tenant: string, userId: string, clientId: string, rules: Array<[string, string]>) {
    const bundleId = randomUUID(), revisionId = randomUUID();
    await db('user_client_portfolios').insert({ tenant, user_id: userId, client_id: clientId });
    await db('authorization_bundles').insert({ tenant, bundle_id: bundleId, bundle_key: `portfolio-${bundleId.slice(0, 8)}`, name: 'Portfolio only', status: 'active', created_by: userId });
    await db('authorization_bundle_revisions').insert({ tenant, revision_id: revisionId, bundle_id: bundleId, revision_number: 1, lifecycle_state: 'published',
      published_at: new Date(), published_by: userId, created_by: userId, baseline: 'open' });
    await db('authorization_bundle_rules').insert(rules.map(([resource, action], position) => ({ tenant, bundle_id: bundleId, revision_id: revisionId,
      resource_type: resource, action, template_key: 'client_portfolio', effect: 'narrow', config: {}, position })));
    await db('authorization_bundles').where({ tenant, bundle_id: bundleId }).update({ published_revision_id: revisionId });
    await db('authorization_bundle_assignments').insert({ tenant, bundle_id: bundleId, target_type: 'user', target_id: userId, status: 'active', created_by: userId });
  }
  async function board(tenant: string, name: string) {
    const boardId = randomUUID(), statusId = randomUUID(), priorityId = randomUUID();
    await db('boards').insert({ tenant, board_id: boardId, board_name: name, is_inactive: false });
    await db('statuses').insert({ tenant, status_id: statusId, board_id: boardId, name: `Open ${name}`, status_type: 'ticket', order_number: 1, is_closed: false });
    await db('priorities').insert({ tenant, priority_id: priorityId, priority_name: `Normal ${name}`, order_number: 1 });
    return { boardId, statusId, priorityId };
  }
  async function ticket(tenant: string, clientId: string, b: { boardId: string; statusId: string; priorityId: string }, enteredBy: string, number: string) {
    const ticketId = randomUUID();
    await db('tickets').insert({ tenant, ticket_id: ticketId, ticket_number: number, title: `Ticket ${number}`, client_id: clientId, board_id: b.boardId,
      status_id: b.statusId, priority_id: b.priorityId, is_closed: false, entered_by: enteredBy, entered_at: new Date(), updated_at: new Date() });
    return ticketId;
  }
  async function workflowRun(tenant: string, authorId: string) {
    const workflowId = randomUUID(), runId = randomUUID();
    await db('workflow_definitions').insert({ tenant, workflow_id: workflowId, name: `wf-${workflowId.slice(0, 8)}`, payload_schema_ref: 'payload.test',
      draft_definition: {}, created_by: authorId });
    await db('workflow_definition_versions').insert({ tenant, workflow_id: workflowId, version: 1, definition_json: {}, published_by: authorId, published_at: new Date() });
    await db('workflow_runs').insert({ tenant, run_id: runId, workflow_id: workflowId, workflow_version: 1, status: 'RUNNING' });
    return runId;
  }
  const verdict = async (work: () => Promise<unknown>): Promise<Verdict> => {
    try { await work(); return 'allowed'; } catch (error: any) {
      if (/CoManagedSharedWorkError|NativeInteractionCommandError/.test(error?.name ?? error?.constructor?.name ?? '')) return 'denied';
      throw error;
    }
  };

  beforeAll(async () => {
    registerCoManagedSeatAuthority();
    db = await createTestDbConnection({ databaseName: 'card_e52db87a_locked_subject_test' });

    // ---- Sponsor MSP (psa): the shared queue, workflow authority and the seat technician live here.
    msp = await createTenant(db, 'Sponsor MSP', { productCode: 'psa' });
    await db('co_managed_entitlements').insert({ tenant: msp, source: 'hosted', source_reference: `sub_${randomUUID()}`, capacity: 20,
      verified_at: new Date(Date.now() - 400 * DAY), valid_until: new Date(Date.now() + 365 * DAY) });
    const mspQueue = await board(msp, 'Escalations');
    mspBoard = mspQueue.boardId;
    sponsorIn = await createClient(db, msp, 'Sponsor client IN portfolio');
    sponsorOut = await createClient(db, msp, 'Sponsor client OUT of portfolio');
    const sponsorPermissions: Array<[string, string]> = [['ticket', 'read'], ['ticket', 'update'], ['client', 'read']];
    for (const persona of ['P', 'S', 'R'] as Persona[]) sponsorActors[persona] = await actor(msp, sponsorPermissions);
    await portfolioBundle(msp, sponsorActors.P.userId, sponsorIn, [['ticket', 'read'], ['ticket', 'update']]);
    // S holds a live seat for the IN client, scoped to the escalation board (created as the product does).
    const arrangement = await createCoManagedSeatArrangement(db, { sponsorTenant: msp, clientId: sponsorIn, operationId: randomUUID(), seats: 1 });
    await setCoManagedSeatBoardScope(db, { sponsorTenant: msp, arrangementId: arrangement.arrangement_id, boards: [{ boardId: mspBoard, canCreate: true }] });
    await db.transaction(async trx => {
      await retainBuiltinResolverSubject(trx, { tenant: msp, userId: sponsorActors.S.userId }, CO_MANAGED_SEAT_RESOLVER_ID);
      await trx('co_managed_seat_assignments').insert({ tenant: msp, assignment_id: randomUUID(), arrangement_id: arrangement.arrangement_id,
        user_id: sponsorActors.S.userId, state: 'active' });
    });
    mspTickets.in = await ticket(msp, sponsorIn, mspQueue, sponsorActors.R.userId, 'M-IN');
    mspTickets.out = await ticket(msp, sponsorOut, mspQueue, sponsorActors.R.userId, 'M-OUT');
    for (const persona of ['P', 'S', 'R'] as Persona[]) runs[persona] = await workflowRun(msp, sponsorActors[persona].userId);

    // Two customer workspaces whose relationships project the IN and OUT sponsor clients; every persona is staff on both.
    for (const side of ['in', 'out'] as const) {
      const tenant = await createTenant(db, `Customer ${side}`, { productCode: 'co_managed' });
      const customerClient = await createClient(db, tenant, `Customer ${side} client`);
      const admin = await actor(tenant, [['ticket', 'read']]);
      const scoped = await board(tenant, `Customer ${side} scoped`);
      const relationshipId = randomUUID();
      await db('co_management_relationships').insert({ tenant, relationship_id: relationshipId, sponsor_tenant: msp,
        sponsor_client_id: side === 'in' ? sponsorIn : sponsorOut, state: 'active', visibility_mode: 'board_scope',
        escalation_board_id: mspBoard, accepted_by: admin.userId, accepted_at: new Date() });
      await db('co_management_board_scopes').insert({ tenant, relationship_id: relationshipId, board_id: scoped.boardId, can_collaborate: true });
      for (const persona of ['P', 'S', 'R'] as Persona[]) {
        await db('co_management_staff_assignments').insert({ tenant: msp, customer_tenant: tenant, relationship_id: relationshipId,
          principal_type: 'user', principal_id: sponsorActors[persona].userId, relationship_role: 'technician' });
      }
      customers[side] = { tenant, relationshipId, ticketId: await ticket(tenant, customerClient, scoped, admin.userId, `C-${side}`) };
    }

    // ---- A co-managed customer workspace: native schedule and interaction paths serve only this kind of tenant.
    workspace = await createTenant(db, 'Customer workspace (native)', { productCode: 'co_managed' });
    workspaceClients.in = await createClient(db, workspace, 'Workspace client IN portfolio');
    workspaceClients.out = await createClient(db, workspace, 'Workspace client OUT of portfolio');
    const workspacePermissions: Array<[string, string]> = [['ticket', 'read'], ['client', 'read'], ['contact', 'read'], ['user', 'read'],
      ['user_schedule', 'read'], ['user_schedule', 'update'], ['interaction', 'read'], ['interaction', 'update']];
    workspaceActors.P = await actor(workspace, workspacePermissions);
    workspaceActors.R = await actor(workspace, workspacePermissions);
    await portfolioBundle(workspace, workspaceActors.P.userId, workspaceClients.in,
      [['ticket', 'read'], ['user_schedule', 'read'], ['interaction', 'read'], ['interaction', 'update']]);
    const workspaceBoard = await board(workspace, 'Workspace service desk');
    const typeId = randomUUID();
    await db('interaction_types').insert({ tenant: workspace, type_id: typeId, type_name: 'Call' });
    for (const side of ['in', 'out'] as const) {
      const ticketId = await ticket(workspace, workspaceClients[side], workspaceBoard, workspaceActors.R.userId, `W-${side}`);
      const entryId = randomUUID();
      await db('schedule_entries').insert({ tenant: workspace, entry_id: entryId, title: `Visit ${side}`, work_item_id: ticketId, work_item_type: 'ticket',
        status: 'scheduled', scheduled_start: new Date(Date.now() + DAY), scheduled_end: new Date(Date.now() + DAY + 3600_000) });
      for (const persona of ['P', 'R'] as const) await db('schedule_entry_assignees').insert({ tenant: workspace, entry_id: entryId, user_id: workspaceActors[persona].userId });
      schedules[side] = entryId;
      const interactionId = randomUUID();
      await db('interactions').insert({ tenant: workspace, interaction_id: interactionId, type_id: typeId, user_id: workspaceActors.R.userId,
        client_id: workspaceClients[side], title: `Call ${side}`, interaction_date: new Date() });
      interactions[side] = interactionId;
    }
  }, 300_000);

  afterAll(async () => {
    if (process.env.LOCKED_SUBJECT_MATRIX_OUT) fs.writeFileSync(process.env.LOCKED_SUBJECT_MATRIX_OUT, `${JSON.stringify(matrix, null, 2)}\n`);
    await db?.destroy();
  });

  it('shared ticket queue (ticketQueue.ts:158): which relationship tickets each sponsor user sees', async () => {
    const result: Record<string, Record<'in' | 'out', boolean>> = {};
    for (const persona of ['P', 'S', 'R'] as Persona[]) {
      const page = await getCoManagedTicketQueue(db, sponsorActors[persona], { view: 'oversight', state: 'all' } as any);
      const seen = new Set(page.items.map(item => item.relationshipId));
      result[persona] = { in: seen.has(customers.in.relationshipId), out: seen.has(customers.out.relationshipId) };
    }
    matrix.ticketQueue = result;
    expect(matrix.ticketQueue).toEqual({'P': {'in': true, 'out': false}, 'S': {'in': false, 'out': false}, 'R': {'in': true, 'out': true}});
  });

  it('workflow ticket authority (workflowTicketAuthority.ts:40) and selector (:121) in the sponsor tenant', async () => {
    const result: Record<string, Record<string, Verdict | boolean>> = {};
    for (const persona of ['P', 'S', 'R'] as Persona[]) {
      const row: Record<string, Verdict | boolean> = {};
      for (const side of ['in', 'out'] as const) {
        const base = { tenant: msp, ticketId: mspTickets[side], workflowRunId: runs[persona], actorUserId: sponsorActors[persona].userId, readFields: [] };
        row[`read_${side}`] = await verdict(() => db.transaction(trx => retainCoManagedWorkflowTicketAuthority(trx, { ...base, operation: 'read', fields: [] })));
        row[`update_${side}`] = await verdict(() => db.transaction(trx => retainCoManagedWorkflowTicketAuthority(trx, { ...base, operation: 'update', fields: ['title'] })));
        row[`select_${side}`] = (await db.transaction(trx => findCoManagedWorkflowTicketCandidates(trx, { tenant: msp, workflowRunId: runs[persona],
          actorUserId: sponsorActors[persona].userId, selector: { ticketId: mspTickets[side] }, predicateFields: [] })).catch(error => {
          if (/CoManagedSharedWorkError/.test(error?.name ?? '')) return []; throw error; })).includes(mspTickets[side]);
      }
      result[persona] = row;
    }
    matrix.workflowTicketAuthority = result;
    // Seat technician S is narrowed by built-in seat resolver rules in SQL selectors as well as record checks.
    expect(matrix.workflowTicketAuthority).toEqual({'P': {'read_in': 'allowed', 'update_in': 'allowed', 'select_in': true, 'read_out': 'denied', 'update_out': 'denied', 'select_out': false}, 'S': {'read_in': 'allowed', 'update_in': 'allowed', 'select_in': true, 'read_out': 'denied', 'update_out': 'denied', 'select_out': false}, 'R': {'read_in': 'allowed', 'update_in': 'allowed', 'select_in': true, 'read_out': 'allowed', 'update_out': 'allowed', 'select_out': true}});
  });

  it('native schedule read (nativeScheduleRead.ts:145) in a customer workspace', async () => {
    const result: Record<string, Record<'in' | 'out', boolean>> = {};
    for (const persona of ['P', 'R'] as const) {
      const read = await readCoManagedNativeSchedules(db, workspace, async () => workspaceActors[persona]);
      expect(read.handled).toBe(true);
      const ids = new Set((read as any).entries.map((entry: any) => entry.entry_id));
      result[persona] = { in: ids.has(schedules.in), out: ids.has(schedules.out) };
    }
    matrix.nativeScheduleRead = result;
    expect(matrix.nativeScheduleRead).toEqual({'P': {'in': true, 'out': false}, 'R': {'in': true, 'out': true}});
  });

  it('native interaction read (nativeInteractionRead.ts:27) and update (nativeInteractionCommand.ts:152) in a customer workspace', async () => {
    const result: Record<string, Record<string, Verdict | boolean>> = {};
    for (const persona of ['P', 'R'] as const) {
      const read = await readCoManagedNativeInteractions(db, workspace, async () => workspaceActors[persona]);
      expect(read.handled).toBe(true);
      const ids = new Set((read as any).interactions.map((row: any) => row.interaction_id));
      const row: Record<string, Verdict | boolean> = { read_in: ids.has(interactions.in), read_out: ids.has(interactions.out) };
      for (const side of ['in', 'out'] as const) {
        row[`update_${side}`] = await verdict(() => updateCoManagedNativeInteraction(db, workspace, interactions[side], { title: `Call ${side} (${persona})` },
          async () => workspaceActors[persona], async () => undefined));
      }
      result[persona] = row;
    }
    matrix.nativeInteraction = result;
    expect(matrix.nativeInteraction).toEqual({'P': {'read_in': true, 'read_out': false, 'update_in': 'allowed', 'update_out': 'denied'}, 'R': {'read_in': true, 'read_out': true, 'update_in': 'allowed', 'update_out': 'allowed'}});
  });

  it('a seat technician cannot exist in a customer workspace: the product refuses the arrangement', async () => {
    // Give the workspace capacity, so the refusal is the product rule (seats are taken only by a psa sponsor), not capacity.
    await db('co_managed_entitlements').insert({ tenant: workspace, source: 'hosted', source_reference: `sub_${randomUUID()}`, capacity: 20,
      verified_at: new Date(Date.now() - 400 * DAY), valid_until: new Date(Date.now() + 365 * DAY) });
    const refusal = await createCoManagedSeatArrangement(db, { sponsorTenant: workspace, clientId: workspaceClients.in, operationId: randomUUID(), seats: 1 })
      .then(() => 'created', (error: any) => error?.code ?? String(error));
    matrix.seatInCustomerWorkspace = refusal;
    expect(matrix.seatInCustomerWorkspace).toEqual('SPONSOR_NOT_ELIGIBLE');
  });
});
