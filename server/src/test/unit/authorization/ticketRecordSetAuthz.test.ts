// @vitest-environment node

import { beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  rows: [] as Array<Record<string, any>>,
  queries: [] as Array<{ table: string; whereIn?: unknown[]; orderBy?: [string, string?]; locked: boolean }>,
  bundleRules: [] as any[],
  restDecisions: new Map<string, { allowed: boolean; redactedFields?: string[] }>(),
}));

vi.mock('@alga-psa/db', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@alga-psa/db')>();
  const makeBuilder = (table: string) => {
    const rec: { table: string; whereIn?: unknown[]; orderBy?: [string, string?]; locked: boolean } = {
      table,
      locked: false,
    };
    let subset = [...state.rows];
    const b: any = {
      where: () => b,
      andWhere: () => b,
      whereRaw: () => b,
      whereIn: (_col: string, ids: unknown[]) => {
        rec.whereIn = [...ids];
        subset = subset.filter((r) => ids.includes(r.ticket_id));
        return b;
      },
      select: () => b,
      orderBy: (col: string, dir?: string) => {
        rec.orderBy = [col, dir];
        subset = [...subset].sort((a, z) => String(a[col]).localeCompare(String(z[col])));
        return b;
      },
      forUpdate: () => {
        rec.locked = true;
        return b;
      },
      first: async () => subset[0],
      then: (resolve: any, reject: any) => {
        state.queries.push(rec);
        return Promise.resolve(subset).then(resolve, reject);
      },
    };
    return b;
  };
  return {
    ...actual,
    tenantDb: vi.fn(() => ({
      table: (t: string) => makeBuilder(t),
      scoped: (t: string) => ({ builder: makeBuilder(t) }),
    })),
  };
});

vi.mock('@alga-psa/authorization/rbac', () => ({
  hasPermission: vi.fn(async () => true),
}));

vi.mock('@alga-psa/authorization/portal/visibility.server', () => ({
  getClientContactVisibilityContext: vi.fn(async () => undefined),
}));

vi.mock('@alga-psa/authorization/bundles/service', () => ({
  bundleNarrowingRuleFromRow: (rule: any) => rule,
  loadAuthorizationEvaluationSnapshot: vi.fn(async () => ({
    roleIds: [],
    teamIds: [],
    managedUserIds: [],
    portfolioClientIds: [],
    rules: state.bundleRules,
  })),
}));

vi.mock('@alga-psa/authorization/subject', () => ({
  resolveAuthorizationSubject: vi.fn(async (_trx: unknown, input: any) => ({
    tenant: input.tenant,
    userId: input.user?.user_id ?? '',
    userType: input.user?.user_type ?? 'internal',
    roleIds: [],
    teamIds: [],
    managedUserIds: [],
    portfolioClientIds: [],
    ...(input.apiKeyId ? { apiKeyId: input.apiKeyId } : {}),
  })),
}));

vi.mock('server/src/lib/authorization/kernel', () => ({
  getAuthorizationKernel: vi.fn(async () => ({
    authorizeResource: vi.fn(async (input: { record?: { id?: string } }) => {
      const entry = state.restDecisions.get(input.record?.id ?? '');
      return entry
        ? { allowed: entry.allowed, redactedFields: entry.redactedFields ?? [] }
        : { allowed: true, redactedFields: [] };
    }),
    authorizeMutation: vi.fn(async (input: { record?: { id?: string } }) => {
      const entry = state.restDecisions.get(input.record?.id ?? '');
      return entry ? { allowed: entry.allowed } : { allowed: true };
    }),
  })),
}));

import { escapeLike } from '@alga-psa/db';
import {
  assertAllTicketsAllowed,
  authorizeTicketRecordSet,
  createTicketKernelRecordDecider,
  filterAllowedTickets,
  type TicketRecordSetDecider,
} from '@alga-psa/authorization/ticketRecordAuthorization';
import { buildTicketReadSqlNarrower } from '@alga-psa/authorization/ticketReadAuthorization';
import { createRestTicketRecordDecider } from '../../../lib/api/controllers/authorizationKernel';

const ID_A = '11111111-1111-4111-8111-111111111111';
const ID_B = '22222222-2222-4222-8222-222222222222';
const ID_C = '33333333-3333-4333-8333-333333333333';
const ID_MISSING = '44444444-4444-4444-8444-444444444444';
const TENANT = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';

describe('T012: set-oriented ticket record authorization helper & read-scope builder', () => {
  beforeEach(() => {
    state.queries = [];
    state.bundleRules = [];
    state.restDecisions.clear();
    state.rows = [
      { ticket_id: ID_C, client_id: 'client-2', board_id: 'b1', assigned_to: null, entered_by: 'u1', assigned_team_id: null },
      { ticket_id: ID_A, client_id: 'client-1', board_id: 'b1', assigned_to: null, entered_by: 'u1', assigned_team_id: null },
      { ticket_id: ID_B, client_id: 'client-1', board_id: 'b2', assigned_to: null, entered_by: 'u1', assigned_team_id: null },
    ];
  });

  it('treats an empty set as a no-op (zero queries, zero context loads)', async () => {
    const prepareContext = vi.fn(async () => ({}));
    const evaluateRow = vi.fn(async () => ({ allowed: true }));
    const decider: TicketRecordSetDecider = { prepareContext, evaluateRow };

    const res = await authorizeTicketRecordSet({
      trx: {} as any,
      tenant: TENANT,
      ticketIds: [],
      action: 'update',
      decider,
      lock: true,
    });
    expect(res.decisions).toEqual([]);
    expect(await assertAllTicketsAllowed({ trx: {} as any, tenant: TENANT, ticketIds: [], action: 'update', decider })).toEqual([]);
    expect(await filterAllowedTickets({ trx: {} as any, tenant: TENANT, ticketIds: [], action: 'read', decider })).toEqual([]);
    expect(state.queries).toHaveLength(0);
    expect(prepareContext).not.toHaveBeenCalled();
    expect(evaluateRow).not.toHaveBeenCalled();
  });

  it('loads rows once in deterministic ticket_id order with optional FOR UPDATE and prepares context once', async () => {
    const prepareContext = vi.fn(async () => ({ tag: 'ctx-1' }));
    const seenOrder: string[] = [];
    const decider: TicketRecordSetDecider<{ tag: string }> = {
      prepareContext,
      evaluateRow: async ({ row }) => {
        seenOrder.push(row.ticket_id);
        return { allowed: row.client_id === 'client-1', redactedFields: row.ticket_id === ID_B ? ['tickets.title'] : [] };
      },
    };

    const result = await authorizeTicketRecordSet({
      trx: {} as any,
      tenant: TENANT,
      // Deliberately unsorted with a duplicate
      ticketIds: [ID_C, ID_A, ID_B, ID_A],
      action: 'read',
      decider,
      lock: true,
    });

    expect(prepareContext).toHaveBeenCalledTimes(1);
    expect(state.queries).toHaveLength(1);
    expect(state.queries[0]).toMatchObject({
      table: 'tickets',
      whereIn: [ID_A, ID_B, ID_C],
      orderBy: ['ticket_id', 'asc'],
      locked: true,
    });
    expect(seenOrder).toEqual([ID_A, ID_B, ID_C]);
    expect(result.allowedRows.map((r) => r.ticket_id)).toEqual([ID_A, ID_B]);
    expect(result.deniedIds).toEqual([ID_C]);
    expect(result.missingIds).toEqual([]);
    expect(result.decisionById.get(ID_B)?.redactedFields).toEqual(['tickets.title']);
  });

  it('produces identical concealed errors for missing and unauthorized IDs in assertAllTicketsAllowed', async () => {
    const decider: TicketRecordSetDecider = {
      prepareContext: async () => ({}),
      evaluateRow: async ({ row }) => ({ allowed: row.client_id === 'client-1' }),
    };

    const capture = async (ticketIds: string[]) => {
      try {
        await assertAllTicketsAllowed({ trx: {} as any, tenant: TENANT, ticketIds, action: 'update', decider });
        return null;
      } catch (e) {
        return e instanceof Error ? e.message : String(e);
      }
    };

    const missingErr = await capture([ID_A, ID_MISSING]);
    const unauthorizedErr = await capture([ID_A, ID_C]);
    expect(missingErr).toBe('Ticket not found');
    expect(unauthorizedErr).toBe(missingErr);

    const allowed = await assertAllTicketsAllowed({ trx: {} as any, tenant: TENANT, ticketIds: [ID_B, ID_A], action: 'update', decider });
    expect(allowed.map((r) => r.ticket_id)).toEqual([ID_A, ID_B]);
  });

  it('supports both the MSP kernel decider and the REST decider (including apiKeyId and redaction suppression)', async () => {
    // 1) MSP kernel decider with selected_clients bundle rule restricting to client-1
    state.bundleRules = [
      {
        id: 'rule-1',
        resource: 'ticket',
        action: 'update',
        templateKey: 'selected_clients',
        constraintKey: null,
        constraints: [],
        redactedFields: [],
        selectedClientIds: ['client-1'],
      },
    ];
    const mspUser = { user_id: 'u1', user_type: 'internal', roles: [] } as any;
    const kernelDecider = createTicketKernelRecordDecider(mspUser);
    const kernelResult = await authorizeTicketRecordSet({
      trx: {} as any,
      tenant: TENANT,
      ticketIds: [ID_A, ID_C],
      action: 'update',
      decider: kernelDecider,
    });
    expect(kernelResult.allowedRows.map((r) => r.ticket_id)).toEqual([ID_A]);
    expect(kernelResult.deniedIds).toEqual([ID_C]);

    // 2) REST decider with apiKeyId and identifier suppression
    state.restDecisions.set(ID_A, { allowed: true, redactedFields: ['tickets.title'] });
    state.restDecisions.set(ID_B, { allowed: true, redactedFields: ['tickets.ticket_id'] }); // suppressed identity -> denied
    state.restDecisions.set(ID_C, { allowed: false, redactedFields: [] });
    const restDecider = createRestTicketRecordDecider({
      user: { user_id: 'u1', user_type: 'internal' },
      apiKeyId: 'key-1',
    });
    const restFiltered = await filterAllowedTickets({
      trx: {} as any,
      tenant: TENANT,
      ticketIds: [ID_A, ID_B, ID_C],
      action: 'read',
      decider: restDecider,
    });
    expect(restFiltered.map((e) => e.row.ticket_id)).toEqual([ID_A]);
    expect(restFiltered[0].redactedFields).toEqual(['tickets.title']);
  });

  it('buildTicketReadSqlNarrower returns null when policy has field redactions or unsupported rules', () => {
    const subject = {
      tenant: TENANT,
      userId: 'u1',
      userType: 'internal' as const,
      roleIds: [],
      teamIds: [],
      managedUserIds: [],
      portfolioClientIds: [],
    };

    expect(
      buildTicketReadSqlNarrower({} as any, {
        subject,
        builtinRules: [],
        bundleRules: [
          {
            id: 'r1',
            resource: 'ticket',
            action: 'read',
            templateKey: 'selected_clients',
            selectedClientIds: ['client-1'],
            redactedFields: ['tickets.title'],
          } as any,
        ],
      })
    ).toBeNull();

    expect(
      buildTicketReadSqlNarrower({} as any, {
        subject,
        builtinRules: [],
        bundleRules: [
          {
            id: 'r2',
            resource: 'ticket',
            action: 'read',
            templateKey: null,
            constraintKey: 'hide_sensitive_fields',
            redactedFields: [],
          } as any,
        ],
      })
    ).toBeNull();

    expect(
      buildTicketReadSqlNarrower({} as any, {
        subject,
        builtinRules: [],
        bundleRules: [],
        builtinRedactedFields: ['tickets.description'],
      })
    ).toBeNull();

    // Shared escapeLike escapes %, _, and backslash
    expect(escapeLike('100%_test\\path')).toBe('100\\%\\_test\\\\path');
  });
});
