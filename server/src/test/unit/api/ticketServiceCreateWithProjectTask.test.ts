import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@alga-psa/tickets/lib/ticketRecordAuthorization', async importOriginal => ({
  ...await importOriginal<typeof import('@alga-psa/tickets/lib/ticketRecordAuthorization')>(),
  authorizeTicketRecordCandidate: vi.fn(async () => undefined),
}));

// Client-scope narrowing and the create gate are covered by the S18 integration test; this suite has no subject to resolve.
vi.mock('@alga-psa/tickets/lib/ticketCreateAuthorization', () => ({ assertTicketCreateAllowed: async () => undefined }));

/**
 * alga-2026-0002896: POST /api/v1/tickets takes `project_task` and links the
 * ticket to that project task in the SAME transaction as the insert, through the
 * Projects package core the UI link path uses. A task that does not exist, or a
 * link the authorization refuses, must leave no ticket behind at all.
 */
const h = vi.hoisted(() => {
  const tenant = '22222222-2222-4222-8222-222222222222';
  const ticketId = '11111111-1111-4111-8111-111111111111';
  const clientId = '33333333-3333-4333-8333-333333333333';
  const reloadedTicket: Record<string, unknown> = {
    ticket_id: ticketId,
    ticket_number: 'TIC-2896',
    title: 'Export the invoice archive',
    client_id: clientId,
    board_id: '44444444-4444-4444-8444-444444444444',
    status_id: '55555555-5555-4555-8555-555555555555',
    priority_id: '66666666-6666-4666-8666-666666666666',
    entered_at: '2026-12-07T12:00:00.000Z',
  };

  // task_id -> {phase_id, project_id}: the tasks that exist in this tenant.
  const knownTasks = new Map<string, { phase_id: string; project_id: string }>();
  const fakeTrx = { name: 'the-one-transaction' };
  let lastTrx: unknown = null;

  function builderFor(table: string) {
    const state: { where: Record<string, unknown> } = { where: {} };
    const builder: Record<string, unknown> = {
      where: vi.fn((criteria: Record<string, unknown>) => {
        if (criteria && typeof criteria === 'object') state.where = criteria;
        return builder;
      }),
      whereIn: vi.fn(() => builder),
      pluck: vi.fn(async () => []),
      insert: vi.fn(async () => undefined),
      first: vi.fn(async () => {
        if (table === 'tickets') return reloadedTicket;
        if (table === 'project_tasks') return knownTasks.get(state.where['pt.task_id'] as string);
        return undefined;
      }),
    };
    return builder;
  }

  const tenantDbFor = (trx: unknown) => {
    lastTrx = trx;
    return {
      table: (table: string) => builderFor(table.split(' as ')[0]),
      tenantJoin: (query: unknown) => query,
    };
  };

  return { tenant, ticketId, clientId, reloadedTicket, knownTasks, fakeTrx, tenantDbFor, trxUsed: () => lastTrx };
});

vi.mock('@alga-psa/db', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@alga-psa/db')>();
  return {
    ...actual,
    withTransaction: (async (_knex: unknown, cb: (trx: unknown) => unknown) => cb(h.fakeTrx)) as any,
    tenantDb: ((conn: unknown) => h.tenantDbFor(conn)) as any,
  };
});

// `toProjectTaskActionError` is kept real (not stubbed): it is the pure
// classifier the REST link endpoint itself relies on, and the refusal test
// below needs the genuine mapping, not a hand-maintained copy of it.
const addTicketLinkInTransaction = vi.hoisted(() => vi.fn(async () => ({ link_id: 'link-1' })));
vi.mock('@alga-psa/projects/actions/projectTaskActions', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@alga-psa/projects/actions/projectTaskActions')>();
  return { ...actual, addTicketLinkInTransaction };
});

// The inline link takes the project:update decision on the API context, so an
// act-as principal is checked too. Mocked here because this suite's transaction
// is a stand-in object with no role tables behind it.
const hasApiContextPermission = vi.hoisted(() => vi.fn(async () => true));
vi.mock('../../../lib/api/middleware/apiContextPermission', () => ({ hasApiContextPermission }));

vi.mock('@alga-psa/tickets/actions/externalLinks/externalLinkPersistence', () => ({
  persistExternalLinksForCreate: vi.fn(async () => []),
  publishExternalLinkEvent: vi.fn(async () => undefined),
}));

vi.mock('@alga-psa/shared/lib/ticketActivity', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@alga-psa/shared/lib/ticketActivity')>();
  return { ...actual, writeTicketActivity: vi.fn(async () => undefined) };
});

import { TicketService } from '../../../lib/api/services/TicketService';
import { TicketModel } from '@shared/models/ticketModel';
import { ConflictError, ForbiddenError, NotFoundError, ValidationError } from '../../../lib/api/middleware/apiMiddleware';

const TASK = 'aaaaaaa1-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const PHASE = 'bbbbbbb2-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const PROJECT = 'ccccccc3-cccc-4ccc-8ccc-cccccccccccc';
const USER = { user_id: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd', user_type: 'internal', roles: [] };
const context = { tenant: h.tenant, userId: USER.user_id, user: USER } as any;

function baseRequest(projectTask?: Record<string, unknown>) {
  return {
    title: 'Export the invoice archive',
    client_id: h.clientId,
    board_id: h.reloadedTicket.board_id,
    status_id: h.reloadedTicket.status_id,
    priority_id: h.reloadedTicket.priority_id,
    ...(projectTask ? { project_task: projectTask } : {}),
  } as any;
}

function newService() {
  const service = new TicketService();
  vi.spyOn(service as any, 'getKnex').mockResolvedValue({ knex: {} });
  vi.spyOn(service as any, 'safePublishEvent').mockResolvedValue(undefined);
  return service;
}

describe('TicketService.create links the named project task', () => {
  let createSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    vi.restoreAllMocks();
    addTicketLinkInTransaction.mockReset().mockResolvedValue({ link_id: 'link-1' } as any);
    hasApiContextPermission.mockReset().mockResolvedValue(true as any);
    h.knownTasks.clear();
    h.knownTasks.set(TASK, { phase_id: PHASE, project_id: PROJECT });
    vi.spyOn(TicketModel, 'validateStatusBelongsToBoard').mockResolvedValue({ valid: true } as any);
    createSpy = vi
      .spyOn(TicketModel, 'createTicketWithRetry')
      .mockResolvedValue({ ticket_id: h.ticketId } as any);
  });

  it('resolves the task to its phase and project and links on the ticket transaction', async () => {
    await newService().create(baseRequest({ task_id: TASK, bill_under_project: true }), context);

    expect(addTicketLinkInTransaction).toHaveBeenCalledTimes(1);
    const [trx, tenant, user, params] = addTicketLinkInTransaction.mock.calls[0] as unknown as any[];
    // The link must ride the same handle the insert did — that is the whole
    // point: a refused link rolls the ticket back.
    expect(trx).toBe(h.fakeTrx);
    expect(tenant).toBe(h.tenant);
    expect(user).toBe(USER);
    expect(params).toEqual({
      projectId: PROJECT,
      taskId: TASK,
      ticketId: h.ticketId,
      phaseId: PHASE,
      billUnderProject: true,
    });
  });

  it('leaves bill_under_project to the shared default when the caller omits it', async () => {
    await newService().create(baseRequest({ task_id: TASK }), context);

    const [, , , params] = addTicketLinkInTransaction.mock.calls[0] as unknown as any[];
    expect(params.billUnderProject).toBeUndefined();
  });

  it('passes an explicit bill_under_project false through', async () => {
    await newService().create(baseRequest({ task_id: TASK, bill_under_project: false }), context);

    const [, , , params] = addTicketLinkInTransaction.mock.calls[0] as unknown as any[];
    expect(params.billUnderProject).toBe(false);
  });

  it('does not link anything when no project task is named', async () => {
    await newService().create(baseRequest(), context);

    expect(addTicketLinkInTransaction).not.toHaveBeenCalled();
    expect(createSpy).toHaveBeenCalledTimes(1);
  });

  it('rejects a task that does not exist in this tenant', async () => {
    const stranger = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';

    await expect(newService().create(baseRequest({ task_id: stranger }), context))
      .rejects.toBeInstanceOf(ValidationError);

    expect(addTicketLinkInTransaction).not.toHaveBeenCalled();
  });

  it('maps a mutation refusal on the link to a 403, not an unmapped fault, and leaves no orphan ticket', async () => {
    addTicketLinkInTransaction.mockRejectedValue(new Error('Permission denied: Cannot update project'));

    const failure: unknown = await newService().create(baseRequest({ task_id: TASK }), context).catch((error) => error);

    expect(failure).toBeInstanceOf(ForbiddenError);
    expect((failure as ForbiddenError).statusCode).toBe(403);
    expect((failure as ForbiddenError).message).toBe('Permission denied: Cannot update project');
    // The insert happened inside the transaction the rejection unwinds, and the
    // external links and the TICKET_CREATED publication are never reached.
    expect(addTicketLinkInTransaction).toHaveBeenCalledTimes(1);
  });

  it('maps an existing-but-hidden task to a 404, the same non-confirmation the REST link endpoint gives an unreadable task', async () => {
    addTicketLinkInTransaction.mockRejectedValue(new Error('Permission denied: Cannot read project'));

    const failure: unknown = await newService().create(baseRequest({ task_id: TASK }), context).catch((error) => error);

    expect(failure).toBeInstanceOf(NotFoundError);
    expect((failure as NotFoundError).statusCode).toBe(404);
  });

  it('takes the project:update decision on the API context, so an act-as principal is checked too', async () => {
    await newService().create(baseRequest({ task_id: TASK }), context);

    // Not plain hasPermission(user): on an act-as request this call is the only
    // thing that makes the principal hold project:update as well (PRD R5.2).
    expect(hasApiContextPermission).toHaveBeenCalledWith(context, 'project', 'update', h.fakeTrx);
  });

  it('refuses the create when that decision says no, before looking the task up', async () => {
    hasApiContextPermission.mockResolvedValue(false as any);

    const failure: unknown = await newService().create(baseRequest({ task_id: TASK }), context).catch((error) => error);

    expect(failure).toBeInstanceOf(ForbiddenError);
    expect((failure as ForbiddenError).statusCode).toBe(403);
    expect(addTicketLinkInTransaction).not.toHaveBeenCalled();
  });

  it('does not take a project decision at all when no project task is named', async () => {
    await newService().create(baseRequest(), context);

    expect(hasApiContextPermission).not.toHaveBeenCalled();
  });

  it('maps the model duplicate-link guard to a 409, the same conflict the REST link endpoint gives', async () => {
    addTicketLinkInTransaction.mockRejectedValue(new Error('This ticket is already linked to this task'));

    const failure: unknown = await newService().create(baseRequest({ task_id: TASK }), context).catch((error) => error);

    expect(failure).toBeInstanceOf(ConflictError);
    expect((failure as ConflictError).statusCode).toBe(409);
  });
});
