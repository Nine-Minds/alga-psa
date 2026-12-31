import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

/**
 * /api/v1/tickets/{id}/project-links: GET gates read on the ticket and returns
 * only the links whose projects the caller may read, without the authorization
 * fields. POST / PATCH / DELETE run the Projects package's own link actions
 * under the API-key identity, so this suite pins the HTTP contract around them:
 * the task -> phase/project resolution, the link-belongs-to-this-ticket rule,
 * the duplicate conflict, and the one shared response shape.
 */

const TENANT = '11111111-1111-1111-1111-111111111111';
const TICKET = '22222222-2222-2222-2222-222222222222';
const OTHER_TICKET = '55555555-5555-5555-5555-555555555555';
const PROJECT_A = '33333333-3333-3333-3333-333333333333';
const PROJECT_B = '44444444-4444-4444-4444-444444444444';
const PHASE_A = '66666666-6666-6666-6666-666666666666';
const PHASE_B = '77777777-7777-7777-7777-777777777777';
const TASK_A = '88888888-8888-8888-8888-888888888888';
const LINK_A = '99999999-9999-9999-9999-999999999999';

const state = vi.hoisted(() => ({
  ticket: null as Record<string, unknown> | null,
  links: [] as Record<string, unknown>[],
  permissions: new Set<string>(),
  readable: new Set<string>(),
  ticketHidden: new Set<string>(),
  projectHidden: new Set<string>(),
  /** task_id -> row, as the getTaskById read action answers. */
  tasks: new Map<string, Record<string, unknown> | null>(),
  /** phase_id -> row, as the getProjectPhase read action answers. */
  phases: new Map<string, Record<string, unknown> | null>(),
  /** project_id -> row, as ProjectService.getById answers. */
  projects: new Map<string, Record<string, unknown> | null>(),
}));

const authorizeResourceMock = vi.hoisted(() => vi.fn(async ({
  resource,
  record,
}: {
  resource: { type: string };
  record: Record<string, unknown>;
}) => {
  const kind = resource.type;
  const id = record.id as string | undefined;
  return {
    allowed: state.readable.has(`${kind}:${id}`),
    redactedFields: [...(kind === 'ticket' ? state.ticketHidden : state.projectHidden)],
  };
}));
const getTicketProjectLinksMock = vi.hoisted(() => vi.fn(async (ticketId: string) =>
  state.links.filter((link) => (link.ticket_id ?? undefined) === undefined || link.ticket_id === ticketId)));

const getProjectByIdMock = vi.hoisted(() => vi.fn(async (projectId: string) => state.projects.get(projectId) ?? null));
const getTaskByIdMock = vi.hoisted(() => vi.fn(async (taskId: string) => state.tasks.get(taskId) ?? null));
const getProjectPhaseMock = vi.hoisted(() => vi.fn(async (phaseId: string) => state.phases.get(phaseId) ?? null));
const addTicketLinkMock = vi.hoisted(() => vi.fn(async () => ({ link_id: LINK_A })));
const setTicketLinkBillingMock = vi.hoisted(() => vi.fn(async () => undefined));
const deleteTaskTicketLinkMock = vi.hoisted(() => vi.fn(async () => undefined));

vi.mock('@/lib/services/apiKeyServiceForApi', () => ({
  ApiKeyServiceForApi: {
    validateApiKeyAnyTenant: vi.fn(async () => ({ tenant: TENANT, user_id: 'user-1', api_key_id: 'key-1' })),
    validateApiKeyForTenant: vi.fn(async () => ({ tenant: TENANT, user_id: 'user-1', api_key_id: 'key-1' })),
  },
}));

vi.mock('@alga-psa/users/actions', () => ({
  findUserByIdForApi: vi.fn(async () => ({ user_id: 'user-1', user_type: 'internal', tenant: TENANT })),
}));

vi.mock('@/lib/db', () => ({
  runWithTenant: vi.fn(async (_tenant: string, callback: () => Promise<any>) => callback()),
  runWithApiKeyUser: vi.fn(async (_user: unknown, callback: () => Promise<any>) => callback()),
}));

vi.mock('@/lib/db/db', () => ({
  getConnection: vi.fn(async () => ({})),
}));

vi.mock('@alga-psa/db', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@alga-psa/db')>()),
  tenantDb: vi.fn(() => ({
    table: () => ({ where: () => ({ first: async () => state.ticket }) }),
  })),
}));

vi.mock('@/lib/auth/rbac', () => ({
  hasPermission: vi.fn(async (_user: unknown, resource: string, action: string) => state.permissions.has(`${resource}:${action}`)),
}));

vi.mock('@/lib/api/rateLimit/enforce', () => ({
  enforceApiRateLimit: vi.fn(async () => null),
  shouldBypassRateLimit: vi.fn(() => false),
}));

vi.mock('@/lib/productAccess', () => ({
  getTenantProduct: vi.fn(async () => 'psa'),
}));

vi.mock('@/lib/productSurfaceRegistry', () => ({
  resolveProductApiBehavior: vi.fn(() => 'allowed'),
}));

vi.mock('server/src/lib/authorization/kernel', () => ({
  getAuthorizationKernel: vi.fn(async () => ({
    authorizeResource: authorizeResourceMock,
    authorizeMutation: authorizeResourceMock,
  })),
}));

vi.mock('@alga-psa/authorization/subject', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@alga-psa/authorization/subject')>()),
  resolveAuthorizationSubject: vi.fn(async (_knex, { tenant, user, apiKeyId }) => ({
    tenant,
    userId: user.user_id,
    userType: user.user_type ?? 'internal',
    roleIds: [],
    teamIds: [],
    managedUserIds: [],
    portfolioClientIds: [],
    ...(apiKeyId ? { apiKeyId } : {}),
  })),
}));

vi.mock('../../../lib/api/services/ProjectService', () => ({
  ProjectService: class {
    getTicketProjectLinks = getTicketProjectLinksMock;
    getById = getProjectByIdMock;
  },
}));

// The link rules live in these actions; the controller is only expected to call
// them and to translate their answers to HTTP.
vi.mock('@alga-psa/projects/actions/projectTaskActions', () => ({
  addTicketLinkAction: addTicketLinkMock,
  deleteTaskTicketLinkAction: deleteTaskTicketLinkMock,
  getTaskById: getTaskByIdMock,
  setTicketLinkBillingAction: setTicketLinkBillingMock,
}));
vi.mock('@alga-psa/projects/actions/projectActions', () => ({
  getProjectPhase: getProjectPhaseMock,
}));

import { GET, POST } from '../../../app/api/v1/tickets/[id]/project-links/route';
import { DELETE, PATCH } from '../../../app/api/v1/tickets/[id]/project-links/[linkId]/route';

function linkRow(projectId: string, taskName: string) {
  return {
    link_id: `link-${taskName}`,
    project_id: projectId,
    project_name: `Project ${taskName}`,
    project_number: 'PRJ-0001',
    phase_id: 'phase-1',
    phase_name: 'Backlog',
    task_id: `task-${taskName}`,
    task_name: taskName,
    project_status_mapping_id: 'mapping-1',
    status_name: 'Backlog',
    is_closed: false,
    task_updated_at: '2026-10-18T12:00:00.000Z',
    bill_under_project: false,
    bills_as_project_time: false,
    created_at: '2026-10-01T12:00:00.000Z',
    project_assigned_to: 'user-9',
    project_client_id: 'client-1',
    project_status: 'status-1',
    project_is_closed: false,
  };
}

const request = (ticketId = TICKET) =>
  new NextRequest(`http://localhost/api/v1/tickets/${ticketId}/project-links`, { headers: { 'x-api-key': 'test-api-key' } });

/** A link row as ProjectService.getTicketProjectLinks returns it, bound to a ticket. */
function writtenLinkRow(overrides: Record<string, unknown> = {}) {
  return {
    ...linkRow(PROJECT_A, 'CSV export'),
    link_id: LINK_A,
    ticket_id: TICKET,
    phase_id: PHASE_A,
    task_id: TASK_A,
    bill_under_project: true,
    bills_as_project_time: true,
    ...overrides,
  };
}

const writeRequest = (
  method: 'POST' | 'PATCH' | 'DELETE',
  path: string,
  body?: unknown,
) => new NextRequest(`http://localhost/api/v1/tickets${path}`, {
  method,
  headers: { 'x-api-key': 'test-api-key', ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
  body: body === undefined ? undefined : JSON.stringify(body),
});

const postLink = (body: unknown, ticketId = TICKET) =>
  POST(writeRequest('POST', `/${ticketId}/project-links`, body));
const patchLink = (body: unknown, linkId = LINK_A, ticketId = TICKET) =>
  PATCH(writeRequest('PATCH', `/${ticketId}/project-links/${linkId}`, body));
const deleteLink = (linkId = LINK_A, ticketId = TICKET) =>
  DELETE(writeRequest('DELETE', `/${ticketId}/project-links/${linkId}`));

describe('GET /api/v1/tickets/{id}/project-links', () => {
  beforeEach(() => {
    state.ticket = { ticket_id: TICKET, entered_by: null, assigned_to: null, client_id: 'client-1', board_id: 'board-1', status_id: 'status-1' };
    state.links = [linkRow(PROJECT_A, 'export'), linkRow(PROJECT_B, 'branding'), linkRow(PROJECT_A, 'import')];
    state.permissions = new Set(['project:read', 'ticket:read']);
    state.readable = new Set([`ticket:${TICKET}`, `project:${PROJECT_A}`]);
    state.ticketHidden = new Set();
    state.projectHidden = new Set();
    authorizeResourceMock.mockClear();
    getTicketProjectLinksMock.mockClear();
  });

  it('returns the links on projects the caller can read, without authorization fields', async () => {
    const res = await GET(request());
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.data.map((l: { task_name: string }) => l.task_name)).toEqual(['export', 'import']);
    expect(body.data[0]).toMatchObject({ project_id: PROJECT_A, task_id: 'task-export', status_name: 'Backlog', is_closed: false });
    for (const field of ['project_assigned_to', 'project_client_id', 'project_status', 'project_is_closed']) {
      expect(body.data[0]).not.toHaveProperty(field);
    }
    expect(getTicketProjectLinksMock).toHaveBeenCalledWith(TICKET, expect.objectContaining({ tenant: TENANT }));
    // The ticket gate and both project decisions are independent. The denied
    // project contributes no link while visible task and status values survive.
    expect(authorizeResourceMock.mock.calls.map(([arg]) => arg.resource.type)).toEqual([
      'ticket', 'project', 'project',
    ]);
  });

  it('serves project-owned values from the project projection, nulling a redacted project name', async () => {
    state.projectHidden = new Set(['project_name']);
    const body = await (await GET(request())).json();
    expect(body.data.map((l: { project_name: unknown }) => l.project_name)).toEqual([null, null]);
    expect(body.data[0]).toMatchObject({ project_number: 'PRJ-0001', task_name: 'export' });
  });

  it('refuses without ticket or project read permission', async () => {
    state.permissions = new Set(['project:read']);
    expect((await GET(request())).status).toBe(403);
    state.permissions = new Set(['ticket:read']);
    expect((await GET(request())).status).toBe(403);
    expect(getTicketProjectLinksMock).not.toHaveBeenCalled();
  });

  it('refuses a ticket the caller cannot read, and 404s a missing one', async () => {
    state.readable.delete(`ticket:${TICKET}`);
    expect((await GET(request())).status).toBe(404);
    state.ticket = null;
    expect((await GET(request())).status).toBe(404);
    expect(getTicketProjectLinksMock).not.toHaveBeenCalled();
  });

  it('rejects a malformed ticket id', async () => {
    expect((await GET(request('not-a-uuid'))).status).toBe(400);
  });

  it('independent source projection visible control', async () => {
    state.links = [linkRow(PROJECT_A, 'private task')];
    const res = await GET(request());
    expect(res.status).toBe(200);
    expect((await res.json()).data[0]).toMatchObject({
      task_name: 'private task', phase_name: 'Backlog', status_name: 'Backlog',
      is_closed: false, task_updated_at: '2026-10-18T12:00:00.000Z',
    });
  });
  it.each([
    ['project_tasks.task_name', 'task_name'],
    ['values.tasks.task_name', 'task_name'],
    ['project_phases.phase_name', 'phase_name'],
    ['values.phases.phase_name', 'phase_name'],
    ['project_status_mappings.custom_name', 'status_name'],
    ['values.status_mappings.custom_name', 'status_name'],
  ])('independent source projection hides %s in link field %s', async (alias, field) => {
    state.links = [linkRow(PROJECT_A, 'private task')];
    state.projectHidden = new Set([alias]);
    const res = await GET(request());
    expect(res.status).toBe(200);
    const rows = (await res.json()).data;
    expect(rows).toHaveLength(1);
    expect(rows[0][field] ?? null).toBeNull();
  });
  it.each(['project_tasks', 'project_tasks.task_id', 'values.tasks.task_id'])(
    'independent source projection suppresses linked tasks under %s', async alias => {
      state.links = [linkRow(PROJECT_A, 'private task')];
      state.projectHidden = new Set([alias]);
      const res = await GET(request());
      expect(res.status).toBe(200);
      const rows = (await res.json()).data;
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        project_id: PROJECT_A,
        phase_id: 'phase-1',
        phase_name: 'Backlog',
        task_id: null,
        task_name: null,
        project_status_mapping_id: null,
        status_name: null,
        is_closed: null,
        task_updated_at: null,
        bill_under_project: false,
        created_at: '2026-10-01T12:00:00.000Z',
      });
    });
  it.each(['project_phases', 'project_phases.phase_id', 'values.phases.phase_id'])(
    'independent source projection suppresses linked phases under %s', async alias => {
      state.links = [linkRow(PROJECT_A, 'visible task')];
      state.projectHidden = new Set([alias]);
      const res = await GET(request());
      expect(res.status).toBe(200);
      const rows = (await res.json()).data;
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ phase_id: null, phase_name: null });
      expect(rows[0].task_name).toBe('visible task');
    });
  it.each([
    'project_status_mappings',
    'project_status_mappings.project_status_mapping_id',
    'values.status_mappings.project_status_mapping_id',
  ])('independent source projection suppresses linked status mappings under %s', async alias => {
    state.links = [linkRow(PROJECT_A, 'visible task')];
    state.projectHidden = new Set([alias]);
    const res = await GET(request());
    expect(res.status).toBe(200);
    const rows = (await res.json()).data;
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      task_id: 'task-visible task',
      task_name: 'visible task',
      project_status_mapping_id: null,
      status_name: null,
      is_closed: null,
    });
  });
  it.each(['project_tasks.updated_at', 'values.tasks.updated_at'])(
    'independent source projection hides copied task timestamps under %s', async alias => {
      state.links = [linkRow(PROJECT_A, 'visible task')];
      state.projectHidden = new Set([alias]);
      const res = await GET(request());
      expect(res.status).toBe(200);
      expect((await res.json()).data[0]).toMatchObject({
        task_name: 'visible task', task_updated_at: null,
      });
    });
  it.each(['project_status_mappings', 'project_status_mappings.status_id'])(
    'independent source projection suppresses linked status values under %s', async alias => {
      state.links = [linkRow(PROJECT_A, 'visible task')];
      state.projectHidden = new Set([alias]);
      const res = await GET(request());
      expect(res.status).toBe(200);
      expect((await res.json()).data[0]).toMatchObject({
        task_name: 'visible task', status_name: null, is_closed: null,
      });
    });
  it('independent project suppression removes its links while preserving admitted ticket access', async () => {
    state.links = [linkRow(PROJECT_A, 'visible task')];
    state.projectHidden = new Set(['projects.project_id']);
    const res = await GET(request());
    expect(res.status).toBe(200);
    expect((await res.json()).data).toEqual([]);
    expect(getTicketProjectLinksMock).toHaveBeenCalledOnce();
  });
  it.each([
    ['project_ticket_links.task_id', 'task'],
    ['values.task_id', 'task'],
    ['task_id', 'task'],
    ['project_ticket_links.phase_id', 'phase'],
    ['values.phase_id', 'phase'],
    ['phase_id', 'phase'],
    ['project_ticket_links.project_id', 'project'],
    ['values.project_id', 'project'],
    ['project_id', 'project'],
  ])('joined source foreign key alias %s suppresses its entity representation', async (alias, entity) => {
    state.links = [linkRow(PROJECT_A, 'private task')];
    state.projectHidden = new Set([alias]);
    const res = await GET(request());
    expect(res.status).toBe(200);
    const rows = (await res.json()).data;
    if (entity === 'project' && alias !== 'project_ticket_links.project_id') {
      // These aliases suppress the project identifier itself, so the project
      // gate drops its links before the flattened row is built.
      expect(rows).toEqual([]);
      return;
    }
    expect(rows).toHaveLength(1);
    const row = rows[0];
    if (entity === 'task') {
      expect(row).toMatchObject({
        task_id: null,
        task_name: null,
        project_status_mapping_id: null,
        status_name: null,
        is_closed: null,
        task_updated_at: null,
        phase_id: 'phase-1',
        phase_name: 'Backlog',
        project_id: PROJECT_A,
        project_name: 'Project private task',
        bill_under_project: false,
      });
    } else if (entity === 'phase') {
      expect(row).toMatchObject({
        phase_id: null,
        phase_name: null,
        task_id: 'task-private task',
        task_name: 'private task',
        project_id: PROJECT_A,
        project_name: 'Project private task',
        bill_under_project: false,
      });
    } else {
      expect(row).toMatchObject({
        project_id: null,
        project_name: null,
        project_number: null,
        phase_id: 'phase-1',
        phase_name: 'Backlog',
        task_id: 'task-private task',
        task_name: 'private task',
        bill_under_project: false,
      });
    }
  });
  it.each(['project_ticket_links', 'project_ticket_links.link_id', 'values.link_id'])(
    'retains ticket-only link suppression under %s', async alias => {
      state.links = [linkRow(PROJECT_A, 'private task')];
      state.ticketHidden = new Set([alias]);
      state.projectHidden = new Set();
      const res = await GET(request());
      expect(res.status).toBe(200);
      expect((await res.json()).data).toEqual([]);
      expect(authorizeResourceMock.mock.calls.map(([arg]) => arg.resource.type)).toEqual([
        'ticket', 'project',
      ]);
    }
  );
  it('retains a ticket-only link metadata redaction alongside the project decision', async () => {
    state.links = [linkRow(PROJECT_A, 'private task')];
    state.ticketHidden = new Set(['project_ticket_links.bill_under_project']);
    state.projectHidden = new Set();
    const res = await GET(request());
    expect(res.status).toBe(200);
    const rows = (await res.json()).data;
    expect(rows).toHaveLength(1);
    expect(rows[0]).not.toHaveProperty('bill_under_project');
    expect(rows[0]).toMatchObject({
      link_id: 'link-private task',
      project_name: 'Project private task',
      task_name: 'private task',
    });
  });
  it('composes disjoint ticket and project restrictions and leaves the visible control unchanged', async () => {
    state.links = [linkRow(PROJECT_A, 'private task')];
    state.ticketHidden = new Set(['project_ticket_links.bill_under_project']);
    state.projectHidden = new Set(['project_tasks.task_name']);
    const restricted = await GET(request());
    expect(restricted.status).toBe(200);
    const [row] = (await restricted.json()).data;
    expect(row).not.toHaveProperty('bill_under_project');
    expect(row.task_name ?? null).toBeNull();
    expect(row).toMatchObject({
      link_id: 'link-private task',
      task_id: 'task-private task',
      phase_name: 'Backlog',
      project_name: 'Project private task',
    });

    state.ticketHidden = new Set();
    state.projectHidden = new Set();
    const visible = await GET(request());
    expect(visible.status).toBe(200);
    expect((await visible.json()).data[0]).toMatchObject({
      bill_under_project: false,
      task_name: 'private task',
      phase_name: 'Backlog',
      project_name: 'Project private task',
    });
  });
});

describe('project-link writes on /api/v1/tickets/{id}/project-links', () => {
  beforeEach(() => {
    state.ticket = { ticket_id: TICKET, entered_by: null, assigned_to: null, client_id: 'client-1', board_id: 'board-1', status_id: 'status-1' };
    state.links = [];
    state.permissions = new Set(['project:read', 'project:update', 'ticket:read']);
    state.readable = new Set([`ticket:${TICKET}`, `ticket:${OTHER_TICKET}`, `project:${PROJECT_A}`, `project:${PROJECT_B}`]);
    state.ticketHidden = new Set();
    state.projectHidden = new Set();
    state.tasks = new Map([[TASK_A, { task_id: TASK_A, phase_id: PHASE_A, task_name: 'CSV export' }]]);
    state.phases = new Map([
      [PHASE_A, { phase_id: PHASE_A, project_id: PROJECT_A, phase_name: 'Backlog' }],
      [PHASE_B, { phase_id: PHASE_B, project_id: PROJECT_B, phase_name: 'Branding' }],
    ]);
    state.projects = new Map([
      [PROJECT_A, { project_id: PROJECT_A, project_name: 'Project CSV export', client_id: 'client-1' }],
      [PROJECT_B, { project_id: PROJECT_B, project_name: 'Project Branding', client_id: 'client-1' }],
    ]);
    // Every per-test override below replaces an implementation, so each one is
    // re-established here: mockClear alone would leak it into the next test.
    authorizeResourceMock.mockClear();
    getTicketProjectLinksMock.mockClear();
    getProjectByIdMock.mockReset().mockImplementation(async (projectId: string) => state.projects.get(projectId) ?? null);
    getTaskByIdMock.mockReset().mockImplementation(async (taskId: string) => state.tasks.get(taskId) ?? null);
    getProjectPhaseMock.mockReset().mockImplementation(async (phaseId: string) => state.phases.get(phaseId) ?? null);
    addTicketLinkMock.mockReset().mockImplementation(async () => {
      state.links = [...state.links, writtenLinkRow()];
      return { link_id: LINK_A };
    });
    setTicketLinkBillingMock.mockReset().mockImplementation(async () => undefined);
    deleteTaskTicketLinkMock.mockReset().mockImplementation(async () => undefined);
  });

  it('resolves the task to its phase and project, then links through the shared action', async () => {
    const res = await postLink({ task_id: TASK_A });
    expect(res.status).toBe(201);
    expect(getTaskByIdMock).toHaveBeenCalledWith(TASK_A);
    expect(getProjectPhaseMock).toHaveBeenCalledWith(PHASE_A);
    // (projectId, taskId, ticketId, phaseId, billUnderProject) - bill_under_project defaults to true.
    expect(addTicketLinkMock).toHaveBeenCalledWith(PROJECT_A, TASK_A, TICKET, PHASE_A, true);

    const body = await res.json();
    expect(body.data).toMatchObject({
      link_id: LINK_A, project_id: PROJECT_A, phase_id: PHASE_A, task_id: TASK_A,
      task_name: 'CSV export', status_name: 'Backlog', is_closed: false, bill_under_project: true,
    });
    // Same contract as the GET item: no authorization-only fields leak.
    for (const field of ['project_assigned_to', 'project_client_id', 'project_status', 'project_is_closed', 'ticket_id']) {
      expect(body.data).not.toHaveProperty(field);
    }
    const [listed] = (await (await GET(request())).json()).data;
    expect(Object.keys(body.data).sort()).toEqual(Object.keys(listed).sort());
  });

  it('honors an explicit bill_under_project false', async () => {
    addTicketLinkMock.mockImplementation(async () => {
      state.links = [writtenLinkRow({ bill_under_project: false })];
      return { link_id: LINK_A };
    });
    const res = await postLink({ task_id: TASK_A, bill_under_project: false });
    expect(res.status).toBe(201);
    expect(addTicketLinkMock).toHaveBeenCalledWith(PROJECT_A, TASK_A, TICKET, PHASE_A, false);
    expect((await res.json()).data.bill_under_project).toBe(false);
  });

  it('reports the effective attribution, not just the flag that was asked for', async () => {
    // A link into another client's project, or a second billable link, is one the
    // resolver drops; the service answers that in bills_as_project_time and the
    // route has to carry it, or an agent would report billing that never happens.
    addTicketLinkMock.mockImplementation(async () => {
      state.links = [writtenLinkRow({ bill_under_project: true, bills_as_project_time: false })];
      return { link_id: LINK_A };
    });
    const res = await postLink({ task_id: TASK_A });
    expect(res.status).toBe(201);
    expect((await res.json()).data).toMatchObject({ bill_under_project: true, bills_as_project_time: false });
  });

  it('refuses a link with no task, which no surface could show', async () => {
    // A task-less row is dropped by both readers but still counted by billing,
    // so the API never writes one: phase_id alone is not a link.
    expect((await postLink({ phase_id: PHASE_A })).status).toBe(400);
    expect((await postLink({})).status).toBe(400);
    expect((await postLink({ bill_under_project: false })).status).toBe(400);
    expect(addTicketLinkMock).not.toHaveBeenCalled();
  });

  it('refuses a phase_id that is not the phase of task_id', async () => {
    const res = await postLink({ task_id: TASK_A, phase_id: PHASE_B });
    expect(res.status).toBe(400);
    expect((await res.json()).error.message).toBeTruthy();
    expect(addTicketLinkMock).not.toHaveBeenCalled();
  });

  it('answers 409 when the ticket is already linked to that task', async () => {
    addTicketLinkMock.mockRejectedValue(new Error('This ticket is already linked to this task'));
    const res = await postLink({ task_id: TASK_A });
    expect(res.status).toBe(409);
    expect((await res.json()).error).toMatchObject({ code: 'CONFLICT' });
  });

  it('passes an action error result through with its own status', async () => {
    addTicketLinkMock.mockResolvedValue({ permissionError: 'Permission denied: Cannot update project' });
    expect((await postLink({ task_id: TASK_A })).status).toBe(403);
    addTicketLinkMock.mockResolvedValue({ actionError: 'Project not found for task' });
    expect((await postLink({ task_id: TASK_A })).status).toBe(404);
  });

  it('refuses every write without project:update, and without ticket:read', async () => {
    state.permissions = new Set(['project:read', 'ticket:read']);
    expect((await postLink({ task_id: TASK_A })).status).toBe(403);
    expect((await patchLink({ bill_under_project: false })).status).toBe(403);
    expect((await deleteLink()).status).toBe(403);

    state.permissions = new Set(['project:read', 'project:update']);
    expect((await postLink({ task_id: TASK_A })).status).toBe(403);
    expect((await patchLink({ bill_under_project: false })).status).toBe(403);
    expect((await deleteLink()).status).toBe(403);

    expect(addTicketLinkMock).not.toHaveBeenCalled();
    expect(setTicketLinkBillingMock).not.toHaveBeenCalled();
    expect(deleteTaskTicketLinkMock).not.toHaveBeenCalled();
  });

  it('404s a ticket the caller cannot read, and a ticket that does not exist', async () => {
    state.readable.delete(`ticket:${TICKET}`);
    expect((await postLink({ task_id: TASK_A })).status).toBe(404);
    expect((await deleteLink()).status).toBe(404);
    state.ticket = null;
    expect((await postLink({ task_id: TASK_A })).status).toBe(404);
    expect(addTicketLinkMock).not.toHaveBeenCalled();
    expect(deleteTaskTicketLinkMock).not.toHaveBeenCalled();
  });

  it('404s a task the caller cannot read or that does not exist', async () => {
    state.tasks = new Map();
    expect((await postLink({ task_id: TASK_A })).status).toBe(404);
    // getTaskById reports both an unknown and an unreadable task the same way.
    getTaskByIdMock.mockResolvedValue({ actionError: 'Task not found' });
    expect((await postLink({ task_id: TASK_A })).status).toBe(404);
    expect(addTicketLinkMock).not.toHaveBeenCalled();
  });

  it("404s a task whose phase is gone, and one whose project it may not read", async () => {
    state.phases = new Map();
    expect((await postLink({ task_id: TASK_A })).status).toBe(404);
    getProjectPhaseMock.mockRejectedValue(new Error('Permission denied: Cannot read project'));
    expect((await postLink({ task_id: TASK_A })).status).toBe(404);
    expect(addTicketLinkMock).not.toHaveBeenCalled();
  });

  it('404s before writing when the project is narrowed out of the caller\'s reads', async () => {
    // The created link is answered through the read path, so a project the read
    // decision hides must be refused up front: writing the row and then
    // answering 404 would leave a link the caller was told did not exist.
    state.readable.delete(`project:${PROJECT_A}`);
    expect((await postLink({ task_id: TASK_A })).status).toBe(404);
    expect(addTicketLinkMock).not.toHaveBeenCalled();

    state.projects = new Map();
    expect((await postLink({ task_id: TASK_A })).status).toBe(404);
    expect(addTicketLinkMock).not.toHaveBeenCalled();
  });

  it('flips bill_under_project and answers with the updated link', async () => {
    state.links = [writtenLinkRow({ bill_under_project: true })];
    setTicketLinkBillingMock.mockImplementation(async () => {
      state.links = [writtenLinkRow({ bill_under_project: false })];
    });
    const res = await patchLink({ bill_under_project: false });
    expect(res.status).toBe(200);
    expect(setTicketLinkBillingMock).toHaveBeenCalledWith(LINK_A, false);
    expect((await res.json()).data).toMatchObject({ link_id: LINK_A, bill_under_project: false });
  });

  it('requires bill_under_project on a patch', async () => {
    state.links = [writtenLinkRow()];
    expect((await patchLink({})).status).toBe(400);
    expect((await patchLink({ bill_under_project: 'yes' })).status).toBe(400);
    expect(setTicketLinkBillingMock).not.toHaveBeenCalled();
  });

  it('deletes a link of this ticket and leaves both records alone', async () => {
    state.links = [writtenLinkRow()];
    const res = await deleteLink();
    expect(res.status).toBe(200);
    expect(deleteTaskTicketLinkMock).toHaveBeenCalledWith(LINK_A);
    expect((await res.json()).data).toMatchObject({ link_id: LINK_A, deleted: true });
  });

  it('404s an unknown link id, and one that belongs to a different ticket', async () => {
    state.links = [writtenLinkRow({ ticket_id: OTHER_TICKET })];
    // The actions key only on linkId, so the path pairing has to be checked here.
    expect((await patchLink({ bill_under_project: false })).status).toBe(404);
    expect((await deleteLink()).status).toBe(404);

    state.links = [];
    expect((await patchLink({ bill_under_project: false })).status).toBe(404);
    expect((await deleteLink()).status).toBe(404);

    expect(setTicketLinkBillingMock).not.toHaveBeenCalled();
    expect(deleteTaskTicketLinkMock).not.toHaveBeenCalled();
  });

  it('404s a link whose project the caller cannot read', async () => {
    state.links = [writtenLinkRow()];
    state.readable.delete(`project:${PROJECT_A}`);
    expect((await patchLink({ bill_under_project: false })).status).toBe(404);
    expect((await deleteLink()).status).toBe(404);
  });

  it('rejects a malformed ticket or link id', async () => {
    expect((await postLink({ task_id: TASK_A }, 'not-a-uuid')).status).toBe(400);
    expect((await deleteLink('not-a-uuid')).status).toBe(400);
    expect((await patchLink({ bill_under_project: false }, 'not-a-uuid')).status).toBe(400);
  });
});
