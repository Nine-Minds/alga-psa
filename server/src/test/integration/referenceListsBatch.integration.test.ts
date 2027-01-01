/**
 * alga-2026-0003109: the batched `loadReferenceLists` action returns, per key, exactly what the
 * matching individual action returns for the same user, and a project:read denial degrades only
 * the projects key.
 *
 * Real DB. Only the session (withAuth / withOptionalAuth), the DB handle and the coarse RBAC grant
 * are stood in for. The no-`project:read` case flips the RBAC stub for that one permission.
 *
 * Two users are compared against the individual actions: a normal internal user, and a co-managed
 * seat technician (real seat arrangement, board scope and project grants, so the kernel's real seat
 * decisions apply: an ungranted project is denied). A seat's own closed fields are commercial
 * columns only, so to exercise the child redactions `getProjectsWithPhases` applies, the project
 * read authorizer is wrapped to ADD further redacted fields for named projects on top of the real
 * decision (`ref.extraRedactions`). Both paths run through that same wrapper.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { Knex } from 'knex';
import { v4 as uuidv4 } from 'uuid';
import { createTestDbConnection } from '../../../test-utils/dbConfig';
import { createTenant, createUser } from '../../../test-utils/testDataFactory';

const ref = vi.hoisted(() => ({
  knex: null as Knex | null,
  tenant: '',
  user: null as any,
  deniedProjectRead: false,
  // Extra redactedFields layered onto the real project read decision, by project id.
  extraRedactions: new Map<string, string[]>(),
}));

vi.mock('@alga-psa/db', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@alga-psa/db')>()),
  createTenantKnex: vi.fn(async () => ({ knex: ref.knex, tenant: ref.tenant })),
  getConnection: vi.fn(async () => ref.knex),
}));
vi.mock('@alga-psa/db/tenant', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@alga-psa/db/tenant')>()),
  createTenantKnex: vi.fn(async () => ({ knex: ref.knex, tenant: ref.tenant })),
}));
const rbac = vi.hoisted(() => ({
  hasPermission: async (_user: unknown, resource: string, action: string) =>
    !(resource === 'project' && action === 'read' && (globalThis as any).__denyProjectRead === true),
}));
vi.mock('@alga-psa/auth', async (importOriginal) => ({
  ...(await importOriginal<any>()),
  withAuth: (action: any) => (...args: any[]) => action(ref.user, { tenant: ref.tenant }, ...args),
  withOptionalAuth: (action: any) => (...args: any[]) => action(ref.user, { tenant: ref.tenant }, ...args),
  hasPermission: rbac.hasPermission,
  getApiKeyUserOverride: () => null,
  getSession: async () => null,
}));
vi.mock('@alga-psa/auth/rbac', () => ({ hasPermission: rbac.hasPermission }));
vi.mock('../../../../packages/projects/src/lib/projectReadAuthorization', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../../packages/projects/src/lib/projectReadAuthorization')>();
  return {
    ...actual,
    createProjectReadAuthorizer: async (...args: Parameters<typeof actual.createProjectReadAuthorizer>) => {
      const decide = await actual.createProjectReadAuthorizer(...args);
      return async (project: { project_id?: string | null }) => {
        const decision = await decide(project as any);
        const extra = ref.extraRedactions.get(project.project_id ?? '');
        return extra ? { ...decision, redactedFields: [...decision.redactedFields, ...extra] } : decision;
      };
    },
  };
});
// The masked project loaders decide through `authorizeProjectsByIds`; layer the same extra redactions onto it.
vi.mock('@alga-psa/authorization/projectReadAuthorization', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@alga-psa/authorization/projectReadAuthorization')>();
  return {
    ...actual,
    authorizeProjectsByIds: async (...args: Parameters<typeof actual.authorizeProjectsByIds>) => {
      const decisions = await actual.authorizeProjectsByIds(...args);
      return decisions.map((decision) => {
        const extra = ref.extraRedactions.get(decision.project.project_id ?? '');
        return extra ? { ...decision, redactedFields: [...decision.redactedFields, ...extra] } : decision;
      });
    },
  };
});
vi.mock('@alga-psa/event-bus/publishers', async (importOriginal) => ({
  ...(await importOriginal<any>()),
  publishEvent: vi.fn(async () => undefined),
  publishWorkflowEvent: vi.fn(async () => undefined),
}));

import { getAllBoards } from '../../../../packages/reference-data/src/actions/boardActions';
import { getStatuses } from '../../../../packages/reference-data/src/actions/status-actions/statusActions';
import { getAllPriorities } from '../../../../packages/reference-data/src/actions/priorityActions';
import { findAllTagsByType } from '../../../../packages/tags/src/actions/tagActions';
import { getProjectsWithPhases } from '../../../../packages/projects/src/actions/projectActions';
import { loadReferenceLists } from '../../../../packages/msp-composition/src/referenceData/referenceDataActions';
import { isReferenceListError } from '@alga-psa/ui/lib/referenceData';
import { createCoManagedSeatArrangement, setCoManagedSeatBoardScope } from '@alga-psa/co-managed';
import { CO_MANAGED_SEAT_RESOLVER_ID, coManagedSeatResolver } from '@alga-psa/co-managed/seatAuthority';
import { registerBuiltinRuleResolver, unregisterBuiltinRuleResolver } from '@alga-psa/authorization/kernel';
import { retainBuiltinResolverSubject } from '@alga-psa/authorization/subject';

const ALL_KEYS = [
  'boards', 'ticketStatuses', 'ticketTags', 'projectTaskTags', 'projectsWithPhases', 'priorities:ticket', 'priorities:project_task',
] as const;
const DAY = 86_400_000;

describe('loadReferenceLists parity with the individual actions', () => {
  let db: Knex;
  let tenant: string;
  const mark = uuidv4().slice(0, 8);
  let adminUser: any;
  let seatUser: any;
  let seatProjects: Record<'plain' | 'whole' | 'childFields' | 'phaseName' | 'statusName' | 'ungranted', string>;
  let seatTagIds: { seatTagId: string; otherTagId: string };

  beforeAll(async () => {
    db = await createTestDbConnection();
    ref.knex = db;
    registerBuiltinRuleResolver(coManagedSeatResolver);
    tenant = await createTenant(db, `Reference lists ${mark}`, { productCode: 'psa' });
    ref.tenant = tenant;
    const admin = await createUser(db, tenant, { first_name: 'Ada', last_name: 'Admin' });
    adminUser = { user_id: admin, tenant, user_type: 'internal', roles: [] };
    ref.user = adminUser;

    const boardId = uuidv4();
    const clientId = uuidv4();
    const projectId = uuidv4();
    const ticketId = uuidv4();
    const tagId = uuidv4();
    await db('boards').insert({ tenant, board_id: boardId, board_name: `Board ${mark}`, is_default: false, display_order: 1 });
    await db('statuses').insert({
      tenant, status_id: uuidv4(), name: `Open ${mark}`, status_type: 'ticket', board_id: boardId, is_closed: false, order_number: 1,
    });
    await db('priorities').insert({
      tenant, priority_id: uuidv4(), priority_name: `High ${mark}`, color: '#f00', order_number: 1, created_by: admin, item_type: 'ticket',
    });
    await db('clients').insert({ tenant, client_id: clientId, client_name: `Client ${mark}`, billing_cycle: 'monthly', is_tax_exempt: false });
    const projectStatusId = uuidv4();
    await db('statuses').insert({
      tenant, status_id: projectStatusId, name: `Active ${mark}`, status_type: 'project', is_closed: false, order_number: 1,
    });
    await db('projects').insert({
      tenant, project_id: projectId, project_name: `Project ${mark}`, client_id: clientId, status: projectStatusId,
      wbs_code: `W-${mark}`, project_number: `P-${mark}`, is_inactive: false,
    });
    await db('project_phases').insert({
      tenant, phase_id: uuidv4(), project_id: projectId, phase_name: `Phase ${mark}`, status: 'active', order_number: 1, wbs_code: `W-${mark}.1`,
    });
    await db('tickets').insert({ tenant, ticket_id: ticketId, ticket_number: `T-${mark}`, title: 'Ticket', client_id: clientId });
    await db('tag_definitions').insert({ tenant, tag_id: tagId, tag_text: `tag-${mark}`, tagged_type: 'ticket' });
    await db('tag_mappings').insert({ tenant, mapping_id: uuidv4(), tag_id: tagId, tagged_id: ticketId, tagged_type: 'ticket', created_by: admin });

    // ---- Co-managed seat scenario: one seat technician with a client, two boards and three project grants ----
    await db('co_managed_entitlements').insert({
      tenant, source: 'hosted', source_reference: `sub_${uuidv4()}`, capacity: 5,
      verified_at: new Date(Date.now() - 400 * DAY), valid_until: new Date(Date.now() + 365 * DAY),
    });
    const seatClientId = uuidv4();
    const otherClientId = uuidv4();
    await db('clients').insert([
      { tenant, client_id: seatClientId, client_name: `Seat client ${mark}`, billing_cycle: 'monthly', is_tax_exempt: false },
      { tenant, client_id: otherClientId, client_name: `Other client ${mark}`, billing_cycle: 'monthly', is_tax_exempt: false },
    ]);
    const seatBoardId = uuidv4();
    const unscopedBoardId = uuidv4();
    await db('boards').insert([
      { tenant, board_id: seatBoardId, board_name: `Seat board ${mark}`, is_default: false, display_order: 2 },
      { tenant, board_id: unscopedBoardId, board_name: `Unscoped board ${mark}`, is_default: false, display_order: 3 },
    ]);
    await db('statuses').insert([
      { tenant, status_id: uuidv4(), name: `Seat open ${mark}`, status_type: 'ticket', board_id: seatBoardId, is_closed: false, order_number: 1 },
      { tenant, status_id: uuidv4(), name: `Unscoped open ${mark}`, status_type: 'ticket', board_id: unscopedBoardId, is_closed: false, order_number: 1 },
    ]);
    const arrangement = await createCoManagedSeatArrangement(db, { sponsorTenant: tenant, clientId: seatClientId, operationId: uuidv4(), seats: 1 });
    await setCoManagedSeatBoardScope(db, {
      sponsorTenant: tenant, arrangementId: arrangement.arrangement_id, boards: [{ boardId: seatBoardId, canCreate: false }],
    });
    const seatUserId = await createUser(db, tenant, { first_name: 'Sam', last_name: 'Seat', user_type: 'internal' });
    await db.transaction(async (trx) => {
      await retainBuiltinResolverSubject(trx, { tenant, userId: seatUserId }, CO_MANAGED_SEAT_RESOLVER_ID);
      await trx('co_managed_seat_assignments').insert({
        tenant, assignment_id: uuidv4(), arrangement_id: arrangement.arrangement_id, user_id: seatUserId, state: 'active',
      });
    });
    seatUser = { user_id: seatUserId, tenant, user_type: 'internal', roles: [] };

    // Tickets (and so ticket tags): one on the seat's client and board, one the seat may not read.
    const seatTicketId = uuidv4();
    const otherTicketId = uuidv4();
    const seatTagId = uuidv4();
    const otherTagId = uuidv4();
    await db('tickets').insert([
      { tenant, ticket_id: seatTicketId, ticket_number: `TS-${mark}`, title: 'Seat ticket', client_id: seatClientId, board_id: seatBoardId },
      { tenant, ticket_id: otherTicketId, ticket_number: `TO-${mark}`, title: 'Other ticket', client_id: otherClientId, board_id: unscopedBoardId },
    ]);
    await db('tag_definitions').insert([
      { tenant, tag_id: seatTagId, tag_text: `seat-tag-${mark}`, tagged_type: 'ticket' },
      { tenant, tag_id: otherTagId, tag_text: `other-tag-${mark}`, tagged_type: 'ticket' },
    ]);
    await db('tag_mappings').insert([
      { tenant, mapping_id: uuidv4(), tag_id: seatTagId, tagged_id: seatTicketId, tagged_type: 'ticket', created_by: admin },
      { tenant, mapping_id: uuidv4(), tag_id: otherTagId, tagged_id: otherTicketId, tagged_type: 'ticket', created_by: admin },
    ]);

    // Projects of the seat's client. Four are granted (each with two phases and status mappings, one status closed);
    // the fifth is not granted, so the real seat decision denies it.
    const closedStatusId = uuidv4();
    await db('statuses').insert({
      tenant, status_id: closedStatusId, name: `Done ${mark}`, status_type: 'project', is_closed: true, order_number: 2,
    });
    const makeProject = async (key: string, granted: boolean) => {
      const projectId = uuidv4();
      await db('projects').insert({
        tenant, project_id: projectId, project_name: `Seat ${key} ${mark}`, client_id: seatClientId, status: projectStatusId,
        wbs_code: `S-${key}-${mark}`, project_number: `PS-${key}-${mark}`, is_inactive: false,
      });
      for (const n of [1, 2]) {
        const phaseId = uuidv4();
        await db('project_phases').insert({
          tenant, phase_id: phaseId, project_id: projectId, phase_name: `Phase ${key}${n} ${mark}`, status: 'active',
          order_number: n, wbs_code: `S-${key}-${mark}.${n}`,
        });
      }
      await db('project_status_mappings').insert([
        { tenant, project_status_mapping_id: uuidv4(), project_id: projectId, status_id: projectStatusId, is_standard: false, display_order: 1, is_visible: true },
        { tenant, project_status_mapping_id: uuidv4(), project_id: projectId, status_id: closedStatusId, is_standard: false, display_order: 2, is_visible: true },
      ]);
      if (granted) {
        await db('co_managed_seat_project_grants').insert({ tenant, arrangement_id: arrangement.arrangement_id, project_id: projectId });
      }
      return projectId;
    };
    seatProjects = {
      plain: await makeProject('plain', true),
      whole: await makeProject('whole', true),
      childFields: await makeProject('child', true),
      phaseName: await makeProject('phasename', true),
      statusName: await makeProject('statusname', true),
      ungranted: await makeProject('ungranted', false),
    };
    seatTagIds = { seatTagId, otherTagId };
  }, 300_000);

  afterAll(async () => {
    unregisterBuiltinRuleResolver(CO_MANAGED_SEAT_RESOLVER_ID);
    ref.extraRedactions.clear();
    (globalThis as any).__denyProjectRead = false;
    await db?.destroy();
  });

  it('returns for every key what the matching action returns', async () => {
    (globalThis as any).__denyProjectRead = false;
    ref.user = adminUser;
    ref.extraRedactions.clear();
    const batch = await loadReferenceLists([...ALL_KEYS]);
    expect(batch.boards).toEqual(await getAllBoards(true));
    expect(batch.ticketStatuses).toEqual(await getStatuses('ticket' as any));
    expect(batch.ticketTags).toEqual(await findAllTagsByType('ticket' as any));
    expect(batch.projectTaskTags).toEqual(await findAllTagsByType('project_task' as any));
    expect(batch.projectsWithPhases).toEqual(await getProjectsWithPhases());
    expect(batch['priorities:ticket']).toEqual(await getAllPriorities('ticket'));
    expect(batch['priorities:project_task']).toEqual(await getAllPriorities('project_task'));
    expect((batch.boards as any[]).length).toBeGreaterThan(0);
    expect((batch.projectsWithPhases as any[]).length).toBeGreaterThan(0);
    expect((batch.ticketTags as any[]).length).toBeGreaterThan(0);
  });

  const expectBatchEqualsActions = async () => {
    const batch = await loadReferenceLists([...ALL_KEYS]);
    for (const key of ALL_KEYS) expect(isReferenceListError(batch[key]), `${key} must not be an error marker`).toBe(false);
    expect(batch.boards).toEqual(await getAllBoards(true));
    expect(batch.ticketStatuses).toEqual(await getStatuses('ticket' as any));
    expect(batch.ticketTags).toEqual(await findAllTagsByType('ticket' as any));
    expect(batch.projectTaskTags).toEqual(await findAllTagsByType('project_task' as any));
    expect(batch.projectsWithPhases).toEqual(await getProjectsWithPhases());
    expect(batch['priorities:ticket']).toEqual(await getAllPriorities('ticket'));
    expect(batch['priorities:project_task']).toEqual(await getAllPriorities('project_task'));
    return batch;
  };

  it('co-managed seat technician: identical to the actions, ungranted and whole-redacted projects absent, redacted child fields blank', async () => {
    (globalThis as any).__denyProjectRead = false;
    ref.user = seatUser;
    const p = seatProjects;
    ref.extraRedactions = new Map([
      [p.whole, ['projects.*']],
      [p.childFields, ['project_phases.wbs_code', 'statuses.is_closed']],
      [p.phaseName, ['project_phases.phase_name']],
      [p.statusName, ['project_status_mappings.custom_name']],
    ]);
    try {
      const batch = await expectBatchEqualsActions();
      const projects = batch.projectsWithPhases as Array<{ project_id: string; project_name: string; phases: Array<{ phase_name: string; wbs_code: string; statuses: Array<{ is_closed: boolean }> }> }>;
      const byId = new Map(projects.map((project) => [project.project_id, project]));

      // Real seat decision: only granted projects; main's whole-project redaction removes one more.
      expect(byId.has(p.ungranted)).toBe(false);
      expect(byId.has(p.whole)).toBe(false);
      expect([...byId.keys()].sort()).toEqual([p.plain, p.childFields, p.phaseName, p.statusName].sort());

      const plain = byId.get(p.plain)!;
      expect(plain.phases).toHaveLength(2);
      expect(plain.phases.every((phase) => phase.wbs_code !== '' && phase.statuses.length === 2)).toBe(true);
      expect(plain.phases.flatMap((phase) => phase.statuses).some((status) => status.is_closed)).toBe(true);

      const child = byId.get(p.childFields)!;
      expect(child.phases).toHaveLength(2);
      expect(child.phases.every((phase) => phase.wbs_code === '' && phase.phase_name !== '')).toBe(true);
      expect(child.phases.flatMap((phase) => phase.statuses)).toHaveLength(4);
      expect(child.phases.flatMap((phase) => phase.statuses).every((status) => status.is_closed === false)).toBe(true);

      expect(byId.get(p.phaseName)!.phases).toEqual([]);
      const statusName = byId.get(p.statusName)!;
      expect(statusName.phases).toHaveLength(2);
      expect(statusName.phases.every((phase) => phase.statuses.length === 0)).toBe(true);

      // The seat's other lists narrow the same way in both paths (own client's ticket tags only; boards/statuses equal).
      const tagIds = (batch.ticketTags as Array<{ tag_id: string }>).map((tag) => tag.tag_id);
      expect(tagIds).toContain(seatTagIds.seatTagId);
      expect(tagIds).not.toContain(seatTagIds.otherTagId);
    } finally {
      ref.extraRedactions = new Map();
      ref.user = adminUser;
    }
  });

  it('a normal internal user sees every project, unredacted, in both paths', async () => {
    (globalThis as any).__denyProjectRead = false;
    ref.user = adminUser;
    ref.extraRedactions = new Map();
    const batch = await expectBatchEqualsActions();
    const ids = (batch.projectsWithPhases as Array<{ project_id: string }>).map((project) => project.project_id);
    expect(ids).toEqual(expect.arrayContaining(Object.values(seatProjects)));
    expect((batch.ticketTags as Array<{ tag_id: string }>).map((tag) => tag.tag_id))
      .toEqual(expect.arrayContaining([seatTagIds.seatTagId, seatTagIds.otherTagId]));
  });

  it('a user without project:read gets an error marker for projectsWithPhases only', async () => {
    (globalThis as any).__denyProjectRead = true;
    try {
      const batch = await loadReferenceLists(['boards', 'ticketTags', 'projectsWithPhases']);
      expect(isReferenceListError(batch.projectsWithPhases)).toBe(true);
      expect(isReferenceListError(batch.boards)).toBe(false);
      expect(isReferenceListError(batch.ticketTags)).toBe(false);
      // The individual action denies the same user the same way.
      expect(await getProjectsWithPhases()).toHaveProperty('permissionError');
      expect(batch.ticketTags).toEqual(await findAllTagsByType('ticket' as any));
    } finally {
      (globalThis as any).__denyProjectRead = false;
    }
  });
});
