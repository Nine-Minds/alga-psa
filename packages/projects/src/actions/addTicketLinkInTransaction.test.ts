/**
 * The REST ticket-create path links its project task inside the transaction that
 * inserts the ticket, so the link rules were lifted out of `addTicketLinkAction`
 * into `addTicketLinkInTransaction` (alga-2026-0002896). The action must stay a
 * pure wrapper: same permission check, same ticket and project decisions, same
 * model write — it only supplies the transaction.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

const hasPermissionMock = vi.hoisted(() => vi.fn(async () => true));
const authorizeMutationMock = vi.hoisted(() => vi.fn(async () => ({ allowed: true })));
const createTenantKnexMock = vi.hoisted(() => vi.fn());
const addTaskTicketLinkMock = vi.hoisted(() => vi.fn(async () => ({ link_id: 'link-1' })));
const transactionsOpened = vi.hoisted(() => ({ count: 0 }));

/** Chainable thenable stub — enough to let queries run without a database. */
function stubQuery(firstRow: unknown = undefined): any {
  return new Proxy({}, {
    get(_t, prop) {
      if (prop === 'then') return (resolve: any, reject: any) => Promise.resolve([]).then(resolve, reject);
      if (prop === 'catch') return (fn: any) => Promise.resolve([]).catch(fn);
      if (prop === 'first') return async () => firstRow;
      return () => stubQuery(firstRow);
    },
  });
}

/** The task -> phase -> project hop is the only row these paths read directly. */
function stubTable(table: string): any {
  if (table.startsWith('project_tasks')) return stubQuery({ project_id: 'project-1', phase_id: 'phase-1' });
  if (table.startsWith('project_phases')) return stubQuery({ project_id: 'project-1' });
  return stubQuery(undefined);
}

const trxStub: any = Object.assign(() => stubQuery(), {
  raw: (sql: string) => sql,
  fn: { now: () => 'now()' },
});

vi.mock('@alga-psa/auth', () => ({
  withAuth: (fn: any) => (...args: any[]) =>
    fn(
      { user_id: 'user-1', user_type: 'internal', tenant: 'tenant-1', roles: [] },
      { tenant: 'tenant-1' },
      ...args,
    ),
  localizeActionError: (error: unknown) => error,
}));

vi.mock('@alga-psa/auth/rbac', () => ({ hasPermission: hasPermissionMock }));

vi.mock('@alga-psa/db', async () => {
  const { createAfterCommitDouble } = await import('../../../db/test-utils/afterCommitDouble');
  const afterCommit = createAfterCommitDouble(() => trxStub);
  return {
    createTenantKnex: createTenantKnexMock,
    tenantDb: () => ({
      table: (table: string) => stubTable(table),
      tenantJoin: (query: any) => query,
    }),
    withTransaction: (knex: any, callback: any) => {
      transactionsOpened.count += 1;
      return afterCommit.withTransaction(knex, callback);
    },
    registerAfterCommit: afterCommit.registerAfterCommit,
  };
});

vi.mock('../models/projectTask', () => ({
  default: { addTaskTicketLink: addTaskTicketLinkMock },
}));

vi.mock('@alga-psa/projects/models/project', () => ({
  default: {
    getById: vi.fn(async () => ({ project_id: 'project-1', client_id: 'client-1', assigned_to: null })),
    getPhaseById: vi.fn(async (_trx: unknown, _tenant: string, phaseId: string) => ({
      phase_id: phaseId,
      project_id: 'project-1',
    })),
  },
}));

vi.mock('../models/taskType', () => ({ default: {} }));
vi.mock('../models/taskDependency', () => ({ default: {} }));
vi.mock('@alga-psa/event-bus/publishers', () => ({
  publishEvent: vi.fn(),
  publishWorkflowEvent: vi.fn(),
  publishNonCatalogWorkflowEvent: vi.fn(async () => undefined),
  publishStoredWorkflowEvent: vi.fn(async () => undefined),
  publishBuiltWorkflowPayload: vi.fn(async () => undefined),
  publishNonCatalogEventByName: vi.fn(async () => undefined),
  publishUnregisteredEventType: vi.fn(async () => undefined),
}));
vi.mock('@alga-psa/workflow-streams', async (importOriginal) => ({
  ...((await importOriginal()) as any),
  buildProjectTaskAssignedPayload: vi.fn(() => ({})),
  buildProjectTaskCompletedPayload: vi.fn(() => ({})),
  buildProjectTaskCreatedPayload: vi.fn(() => ({})),
  buildProjectTaskDependencyBlockedPayload: vi.fn(() => ({})),
  buildProjectTaskDependencyUnblockedPayload: vi.fn(() => ({})),
  buildProjectTaskStatusChangedPayload: vi.fn(() => ({})),
}));
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }));
vi.mock('@alga-psa/tags/actions/tagActions', () => ({
  bulkApplyTagsToEntities: vi.fn(),
  findTagsByEntityIds: vi.fn(async () => []),
}));
vi.mock('@alga-psa/tags/actions/tagActionErrors', () => ({ isTagActionError: () => false }));
vi.mock('@alga-psa/validation', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  validateArray: (_schema: unknown, data: unknown) => data,
  validateData: (_schema: unknown, data: unknown) => data,
}));
vi.mock('@alga-psa/authorization/kernel', () => ({
  BuiltinAuthorizationKernelProvider: class {},
  BundleAuthorizationKernelProvider: class {
    constructor(_options: unknown) {}
  },
  RequestLocalAuthorizationCache: class {},
  createAuthorizationKernel: () => ({
    authorizeResource: async () => ({ allowed: true }),
    authorizeMutation: authorizeMutationMock,
  }),
}));
vi.mock('@alga-psa/authorization/bundles/service', () => ({
  resolveBundleNarrowingRulesForEvaluation: async () => [],
}));

import { addTicketLinkAction, addTicketLinkInTransaction } from './projectTaskActions';

const USER = { user_id: 'user-1', user_type: 'internal', tenant: 'tenant-1', roles: [] } as any;
const ARGS = ['project-1', 'task-1', 'ticket-1', 'phase-1'] as const;
const MODEL_CALL = [
  expect.anything(), 'tenant-1', 'project-1', 'task-1', 'ticket-1', 'phase-1',
] as const;

describe('addTicketLinkInTransaction', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    transactionsOpened.count = 0;
    hasPermissionMock.mockResolvedValue(true);
    authorizeMutationMock.mockReset().mockResolvedValue({ allowed: true });
    createTenantKnexMock.mockResolvedValue({ knex: {} });
    addTaskTicketLinkMock.mockResolvedValue({ link_id: 'link-1' });
  });

  it('writes the link in the caller\'s transaction, opening none of its own', async () => {
    const link = await addTicketLinkInTransaction(trxStub, 'tenant-1', USER, {
      projectId: 'project-1', taskId: 'task-1', ticketId: 'ticket-1', phaseId: 'phase-1',
    });

    expect(link).toEqual({ link_id: 'link-1' });
    expect(transactionsOpened.count).toBe(0);
    expect(addTaskTicketLinkMock).toHaveBeenCalledWith(...MODEL_CALL, true);
    expect(hasPermissionMock).toHaveBeenCalledWith(USER, 'project', 'update', trxStub);
    // The link's project and the task's own project are each decided.
    expect(authorizeMutationMock).toHaveBeenCalledTimes(2);
  });

  it('keeps addTicketLinkAction a pure wrapper: one transaction, identical write', async () => {
    const fromAction = await addTicketLinkAction(...ARGS);
    const actionCall = addTaskTicketLinkMock.mock.calls.at(-1);
    const actionDecisions = authorizeMutationMock.mock.calls.length;
    expect(transactionsOpened.count).toBe(1);

    addTaskTicketLinkMock.mockClear();
    authorizeMutationMock.mockClear();
    const fromCore = await addTicketLinkInTransaction(trxStub, 'tenant-1', USER, {
      projectId: 'project-1', taskId: 'task-1', ticketId: 'ticket-1', phaseId: 'phase-1',
    });

    expect(fromAction).toEqual(fromCore);
    expect(addTaskTicketLinkMock.mock.calls.at(-1)?.slice(1)).toEqual(actionCall?.slice(1));
    expect(authorizeMutationMock.mock.calls.length).toBe(actionDecisions);
    // Still exactly the one transaction the action opened.
    expect(transactionsOpened.count).toBe(1);
  });

  it('defaults bill_under_project to true and passes an explicit false through', async () => {
    await addTicketLinkAction(...ARGS);
    expect(addTaskTicketLinkMock).toHaveBeenCalledWith(...MODEL_CALL, true);

    addTaskTicketLinkMock.mockClear();
    await addTicketLinkAction(...ARGS, false);
    expect(addTaskTicketLinkMock).toHaveBeenCalledWith(...MODEL_CALL, false);

    addTaskTicketLinkMock.mockClear();
    await addTicketLinkInTransaction(trxStub, 'tenant-1', USER, {
      projectId: 'project-1', taskId: 'task-1', ticketId: 'ticket-1', phaseId: 'phase-1', billUnderProject: false,
    });
    expect(addTaskTicketLinkMock).toHaveBeenCalledWith(...MODEL_CALL, false);
  });

  it('refuses the write, through either entry point, when the project denies updates', async () => {
    authorizeMutationMock.mockResolvedValue({ allowed: false });

    await expect(addTicketLinkAction(...ARGS))
      .resolves.toEqual({ permissionError: 'Permission denied: Cannot update project' });
    await expect(addTicketLinkInTransaction(trxStub, 'tenant-1', USER, {
      projectId: 'project-1', taskId: 'task-1', ticketId: 'ticket-1', phaseId: 'phase-1',
    })).rejects.toThrow('Permission denied: Cannot update project');

    expect(addTaskTicketLinkMock).not.toHaveBeenCalled();
  });

  it('refuses the write, through either entry point, without project:update', async () => {
    hasPermissionMock.mockResolvedValue(false);

    await expect(addTicketLinkAction(...ARGS))
      .resolves.toEqual({ permissionError: 'Permission denied: Cannot update project' });
    await expect(addTicketLinkInTransaction(trxStub, 'tenant-1', USER, {
      projectId: 'project-1', taskId: 'task-1', ticketId: 'ticket-1', phaseId: 'phase-1',
    })).rejects.toThrow('Permission denied: Cannot update project');

    expect(addTaskTicketLinkMock).not.toHaveBeenCalled();
  });

  it('links a phase on its own without asking for the task\'s project', async () => {
    await addTicketLinkInTransaction(trxStub, 'tenant-1', USER, {
      projectId: 'project-1', taskId: null, ticketId: 'ticket-1', phaseId: 'phase-1',
    });

    expect(addTaskTicketLinkMock).toHaveBeenCalledWith(
      expect.anything(), 'tenant-1', 'project-1', null, 'ticket-1', 'phase-1', true,
    );
    expect(authorizeMutationMock).toHaveBeenCalledTimes(1);
  });
});
