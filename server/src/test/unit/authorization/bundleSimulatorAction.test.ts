import { beforeEach, describe, expect, it, vi } from 'vitest';

type Row = Record<string, unknown>;

type KnexMock = ((tableName: string) => {
  leftJoin: (_table: string, _join: (...args: unknown[]) => void) => any;
  where: (clause: Row | string, value?: unknown) => any;
  orderBy: (_column: string, _direction?: string) => any;
  limit: (_count: number) => any;
  select: (...columns: string[]) => Promise<Row[]>;
  first: (...columns: string[]) => Promise<Row | undefined>;
}) & {
  __calls: {
    table: string;
    where: Row[];
  }[];
};

const authContext = {
  tenant: 'tenant-sim',
  actingUserId: 'actor-user',
};

const revisionContext = {
  draftRevisionId: 'draft-revision-id',
  publishedRevisionId: 'published-revision-id',
};

const serviceMocks = vi.hoisted(() => ({
  ensureDraftBundleRevision: vi.fn(async () => ({ revisionId: revisionContext.draftRevisionId })),
  listBundleRulesForRevision: vi.fn(async (_knex: unknown, input: { revisionId: string }) => {
    if (input.revisionId === revisionContext.draftRevisionId) {
      return [
        {
          ruleId: 'draft-rule',
          resourceType: 'ticket',
          action: 'read',
          templateKey: 'assigned',
          constraintKey: null,
          config: {},
          position: 0,
        },
      ];
    }

    return [
      {
        ruleId: 'published-rule',
        resourceType: 'ticket',
        action: 'read',
        templateKey: 'own',
        constraintKey: null,
        config: {},
        position: 0,
      },
    ];
  }),
  archiveBundle: vi.fn(),
  cloneAuthorizationBundle: vi.fn(),
  createBundleAssignment: vi.fn(),
  deleteBundleRule: vi.fn(),
  createAuthorizationBundle: vi.fn(),
  listAuthorizationBundles: vi.fn(async () => []),
  publishBundleRevision: vi.fn(),
  setBundleAssignmentStatus: vi.fn(),
  upsertBundleRule: vi.fn(),
}));

const dbMocks = vi.hoisted(() => ({
  createTenantKnex: vi.fn(async () => ({ knex: null as unknown as KnexMock, tenant: authContext.tenant })),
}));

const assertTierAccessMock = vi.hoisted(() => vi.fn(async () => undefined));
const hasPermissionMock = vi.hoisted(() => vi.fn(async () => true));
// The sole-approver predicate is DB-backed and covered against real Postgres in
// quoteSelfApproval.integration.test.ts; here it is a controllable seam.
const resolveAllowSelfApprovalFlagMock = vi.hoisted(() => vi.fn(async () => false));

// The kernel's default rbacEvaluator resolves roles via User.getUserRolesWithPermissions;
// grant every simulator resource/action so the bundle/builtin narrowing stages stay decisive.
const kernelRbacRoles = vi.hoisted(() => {
  const resources = ['ticket', 'document', 'time_entry', 'project', 'asset', 'billing'];
  const actions = ['read', 'approve'];
  return [
    {
      role_id: 'role-admin',
      role_name: 'Admin',
      description: '',
      msp: true,
      client: true,
      permissions: resources.flatMap((resource) =>
        actions.map((action) => ({
          permission_id: `${resource}-${action}`,
          resource,
          action,
          msp: true,
          client: true,
        }))
      ),
    },
  ];
});

// Strip a table alias: 'users as u' -> 'users'.
function parseTable(tableName: string): string {
  return tableName.split(/\s+as\s+/i)[0];
}

// Strip a column's table prefix: 'u.tenant' -> 'tenant'.
function stripPrefix(column: string): string {
  return column.split('.').pop() as string;
}

// 'u.user_id as user_id' reads row.user_id into picked.user_id.
function pickColumns(row: Row | undefined, columns: string[]): Row | undefined {
  if (!row) {
    return undefined;
  }
  if (columns.length === 0) {
    return row;
  }
  const picked: Row = {};
  for (const column of columns) {
    const [source, alias] = column.split(/\s+as\s+/i);
    if (stripPrefix(source) === '*') {
      Object.assign(picked, row);
    } else {
      picked[alias ?? stripPrefix(source)] = row[stripPrefix(source)];
    }
  }
  return picked;
}

function buildKnexMock(input: {
  principal: Row;
  ticket: Row;
  quote?: Row;
  document?: Row;
  bundle: Row;
  principalOptions: Row[];
  /** Baseline per revision id; revisions not listed read as open. */
  revisionBaselines?: Record<string, 'open' | 'closed'>;
}): KnexMock {
  const calls: Array<{ table: string; where: Row[] }> = [];

  const knex = ((tableName: string) => {
    const state = {
      table: parseTable(tableName),
      whereClauses: [] as Row[],
    };
    calls.push({ table: state.table, where: state.whereClauses });

    const builder = {
      leftJoin(_table: string, _join: (...args: unknown[]) => void) {
        return builder;
      },
      where(clause: Row | string, value?: unknown) {
        const normalized: Row = {};
        if (typeof clause === 'string') {
          normalized[stripPrefix(clause)] = value;
        } else {
          for (const [key, value] of Object.entries(clause)) {
            normalized[stripPrefix(key)] = value;
          }
        }
        state.whereClauses.push(normalized);
        return builder;
      },
      orderBy(_column: string, _direction?: string) {
        return builder;
      },
      limit(_count: number) {
        return builder;
      },
      async select(...columns: string[]) {
        if (state.table === 'users') {
          if (state.whereClauses.some((clause) => 'reports_to' in clause)) {
            return [];
          }
          return input.principalOptions
            .filter((row) => state.whereClauses.every((clause) => Object.entries(clause).every(([key, value]) => row[key] === value)))
            .map((row) => pickColumns(row, columns) as Row);
        }

        if (state.table === 'tickets') {
          return [pickColumns(input.ticket, columns) as Row];
        }

        if (state.table === 'quotes') {
          return input.quote ? [pickColumns(input.quote, columns) as Row] : [];
        }

        if (state.table === 'documents') {
          return input.document ? [pickColumns(input.document, columns) as Row] : [];
        }

        return [];
      },
      async first(...columns: string[]) {
        if (state.table === 'users') {
          if (state.whereClauses.some((clause) => 'reports_to' in clause)) {
            return undefined;
          }
          const row = state.whereClauses.some((clause) => 'user_id' in clause)
            ? input.principal
            : input.principalOptions[0];
          return pickColumns(row, columns);
        }

        if (state.table === 'user_roles' || state.table === 'team_members') {
          return undefined;
        }

        if (state.table === 'authorization_bundles') {
          return pickColumns(input.bundle, columns);
        }

        if (state.table === 'authorization_bundle_revisions') {
          const revisionId = state.whereClauses.find((clause) => 'revision_id' in clause)?.revision_id as string | undefined;
          const baseline = revisionId ? input.revisionBaselines?.[revisionId] : undefined;
          return baseline ? { baseline } : undefined;
        }

        if (state.table === 'tickets') {
          return pickColumns(input.ticket, columns);
        }

        if (state.table === 'quotes') {
          return pickColumns(input.quote, columns);
        }

        if (state.table === 'documents') {
          return pickColumns(input.document, columns);
        }

        return undefined;
      },
    };

    return builder;
  }) as KnexMock;

  knex.__calls = calls;
  return knex;
}

vi.mock('@alga-psa/auth', () => ({
  withAuth: (handler: (...args: any[]) => unknown) =>
    async (...args: any[]) =>
      handler(
        {
          user_id: authContext.actingUserId,
          tenant: authContext.tenant,
          roles: [{ role_name: 'Admin' }],
        },
        { tenant: authContext.tenant },
        ...args
      ),
}));

vi.mock('@alga-psa/auth/rbac', () => ({
  hasPermission: (...args: unknown[]) => hasPermissionMock(...args),
}));

vi.mock('@alga-psa/authorization/quoteSelfApproval', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@alga-psa/authorization/quoteSelfApproval')>()),
  resolveAllowSelfApprovalFlag: (...args: unknown[]) => (resolveAllowSelfApprovalFlagMock as any)(...args),
}));

vi.mock('@alga-psa/db/models/user', () => ({
  default: {
    getUserRolesWithPermissions: vi.fn(async () => kernelRbacRoles),
  },
}));

vi.mock('server/src/lib/auth/rbac', () => ({
  hasPermission: vi.fn(async () => true),
}));

vi.mock('server/src/lib/tier-gating/assertTierAccess', () => ({
  assertTierAccess: (...args: unknown[]) => assertTierAccessMock(...args),
}));

vi.mock('@/lib/db', () => ({
  createTenantKnex: (...args: unknown[]) => dbMocks.createTenantKnex(...args),
}));

vi.mock('@alga-psa/authorization/bundles/service', async (importOriginal) => ({
  // Pure helper: the real one, so the simulator reads baselines exactly as the product does.
  normalizeBundleBaseline: (await importOriginal<typeof import('@alga-psa/authorization/bundles/service')>()).normalizeBundleBaseline,
  archiveBundle: serviceMocks.archiveBundle,
  cloneAuthorizationBundle: serviceMocks.cloneAuthorizationBundle,
  createBundleAssignment: serviceMocks.createBundleAssignment,
  deleteBundleRule: serviceMocks.deleteBundleRule,
  createAuthorizationBundle: serviceMocks.createAuthorizationBundle,
  ensureDraftBundleRevision: serviceMocks.ensureDraftBundleRevision,
  listBundleRulesForRevision: serviceMocks.listBundleRulesForRevision,
  listAuthorizationBundles: serviceMocks.listAuthorizationBundles,
  publishBundleRevision: serviceMocks.publishBundleRevision,
  setBundleAssignmentStatus: serviceMocks.setBundleAssignmentStatus,
  upsertBundleRule: serviceMocks.upsertBundleRule,
  // No billing_areas rule reaches the principal, so a granted billing permission stands as plain RBAC.
  loadBillingAreaRulesForUser: vi.fn(async () => []),
}));

import {
  type AuthorizationBundleSimulationActionResult,
  type AuthorizationBundleSimulationPayload,
  listAuthorizationBundlesAction,
  listAuthorizationSimulationPrincipalsAction,
  listAuthorizationSimulationRecordsAction,
  runAuthorizationBundleSimulationAction,
} from '../../../../../ee/server/src/lib/actions/auth/authorizationBundleActions';

function expectSuccessfulSimulation(
  result: AuthorizationBundleSimulationActionResult
): AuthorizationBundleSimulationPayload {
  expect(result.ok).toBe(true);
  if (!result.ok) {
    throw new Error(result.error.message);
  }
  return result.data;
}

describe('runAuthorizationBundleSimulationAction', () => {
  const principalUserId = 'principal-user';
  const ticketId = 'ticket-1';
  const quoteId = 'quote-1';
  const documentId = 'document-1';

  beforeEach(() => {
    const knex = buildKnexMock({
      principal: {
        user_id: principalUserId,
        user_type: 'internal',
        client_id: null,
      },
      principalOptions: [
        {
          user_id: principalUserId,
          first_name: 'Sim',
          last_name: 'User',
          username: 'sim-user',
          email: 'sim@example.com',
          tenant: authContext.tenant,
        },
      ],
      ticket: {
        ticket_id: ticketId,
        user_id: principalUserId,
        title: 'Ticket 1',
        tenant: authContext.tenant,
      },
      quote: {
        quote_id: quoteId,
        quote_number: 'Q-1001',
        created_by: principalUserId,
        client_id: 'client-1',
        tenant: authContext.tenant,
      },
      document: {
        document_id: documentId,
        document_name: 'Doc 1',
        created_by: 'another-user',
        client_id: 'client-1',
        is_client_visible: false,
        tenant: authContext.tenant,
      },
      bundle: {
        published_revision_id: revisionContext.publishedRevisionId,
      },
    });

    dbMocks.createTenantKnex.mockResolvedValue({
      knex,
      tenant: authContext.tenant,
    });

    serviceMocks.ensureDraftBundleRevision.mockClear();
    serviceMocks.listBundleRulesForRevision.mockClear();
    serviceMocks.listAuthorizationBundles.mockClear();
    assertTierAccessMock.mockReset();
    assertTierAccessMock.mockResolvedValue(undefined);
    hasPermissionMock.mockReset();
    hasPermissionMock.mockResolvedValue(true);
    resolveAllowSelfApprovalFlagMock.mockReset();
    resolveAllowSelfApprovalFlagMock.mockResolvedValue(false);
  });

  it('denies bundle-management actions when tier access is not entitled', async () => {
    assertTierAccessMock.mockRejectedValueOnce(new Error('Tier access denied'));

    await expect(listAuthorizationBundlesAction()).rejects.toThrow('Tier access denied');
    expect(serviceMocks.listAuthorizationBundles).not.toHaveBeenCalled();
  });

  it('evaluates real principal + persisted record and returns draft-vs-published explainability', async () => {
    const principalOptions = await listAuthorizationSimulationPrincipalsAction();
    expect(principalOptions).toEqual([{ id: principalUserId, label: 'Sim User' }]);

    const recordOptions = await listAuthorizationSimulationRecordsAction({ resourceType: 'ticket' });
    expect(recordOptions).toEqual([{ id: ticketId, label: 'Ticket 1' }]);

    const result = expectSuccessfulSimulation(await runAuthorizationBundleSimulationAction({
      bundleId: 'bundle-1',
      principalUserId,
      resourceType: 'ticket',
      action: 'read',
      resourceId: ticketId,
    }));

    expect(result.published.allowed).toBe(true);
    expect(result.draft.allowed).toBe(false);
    expect(result.published.reasonCodes).toContain('rbac:rbac_allowed');
    expect(result.published.reasonCodes).toContain('bundle:bundle_narrowing_applied');
    expect(result.draft.reasonCodes).toContain('rbac:rbac_allowed');
    expect(result.draft.reasonCodes).toContain('bundle:bundle_template_denied');
    expect(serviceMocks.listBundleRulesForRevision).toHaveBeenCalledTimes(2);
  });

  it('simulates each revision with its own baseline, so a closed draft denies what it does not name', async () => {
    const knex = buildKnexMock({
      principal: { user_id: principalUserId, user_type: 'internal', client_id: null },
      principalOptions: [],
      ticket: { ticket_id: ticketId, user_id: principalUserId, title: 'Ticket 1', tenant: authContext.tenant },
      bundle: { published_revision_id: revisionContext.publishedRevisionId },
      revisionBaselines: { [revisionContext.draftRevisionId]: 'closed' },
    });
    dbMocks.createTenantKnex.mockResolvedValue({ knex, tenant: authContext.tenant });

    // Both revisions name only ticket read; documents are unnamed. Closed draft: denied by the baseline. Open
    // published: not narrowed at all.
    const result = expectSuccessfulSimulation(await runAuthorizationBundleSimulationAction({
      bundleId: 'bundle-1',
      principalUserId,
      resourceType: 'document',
      action: 'read',
      syntheticRecord: { ownerUserId: principalUserId, clientId: null, boardId: null, isClientVisible: false },
    }));

    expect(result.draft.allowed).toBe(false);
    expect(result.draft.reasonCodes).toContain('bundle:bundle_closed_baseline_denied');
    expect(result.draft.explanations.map((explanation) => explanation.kind)).toContain('closed_baseline');
    expect(result.published.allowed).toBe(true);
    expect(result.published.reasonCodes).not.toContain('bundle:bundle_closed_baseline_denied');
  });

  it('supports synthetic scenarios without a persisted resource lookup', async () => {
    const result = expectSuccessfulSimulation(await runAuthorizationBundleSimulationAction({
      bundleId: 'bundle-1',
      principalUserId,
      resourceType: 'ticket',
      action: 'read',
      syntheticRecord: {
        ownerUserId: principalUserId,
        clientId: null,
        boardId: null,
        isClientVisible: true,
      },
    }));

    expect(result.published.allowed).toBe(true);
    expect(result.draft.allowed).toBe(false);
    expect(result.published.reasonCodes).toContain('rbac:rbac_allowed');
    expect(result.draft.reasonCodes).toContain('bundle:bundle_template_denied');
  });

  it('does not create draft revisions during simulation for read-only users', async () => {
    hasPermissionMock.mockImplementation(async (_user: unknown, resource: string, action: string) => {
      if (resource === 'system_settings' && action === 'update') {
        return false;
      }
      if (resource === 'system_settings' && action === 'read') {
        return true;
      }
      return true;
    });

    const result = expectSuccessfulSimulation(await runAuthorizationBundleSimulationAction({
      bundleId: 'bundle-1',
      principalUserId,
      resourceType: 'ticket',
      action: 'read',
      resourceId: ticketId,
    }));

    expect(result.published.allowed).toBe(true);
    expect(result.draft.allowed).toBe(true);
    expect(serviceMocks.ensureDraftBundleRevision).not.toHaveBeenCalled();
  });

  it('loads billing simulation records from quotes and honors approve self-approval guard', async () => {
    const recordOptions = await listAuthorizationSimulationRecordsAction({ resourceType: 'billing' });
    expect(recordOptions).toEqual([{ id: quoteId, label: 'Q-1001' }]);

    const result = expectSuccessfulSimulation(await runAuthorizationBundleSimulationAction({
      bundleId: 'bundle-1',
      principalUserId,
      resourceType: 'billing',
      action: 'approve',
      resourceId: quoteId,
    }));

    expect(result.published.allowed).toBe(false);
    expect(result.draft.allowed).toBe(false);
    expect(result.published.reasonCodes).toContain('mutation:billing_not_self_approver_denied');
    expect(result.draft.reasonCodes).toContain('mutation:billing_not_self_approver_denied');
  });

  it('allows the simulated approve when the principal is the sole approver (allowSelfApproval flag)', async () => {
    resolveAllowSelfApprovalFlagMock.mockResolvedValue(true);

    const result = expectSuccessfulSimulation(await runAuthorizationBundleSimulationAction({
      bundleId: 'bundle-1',
      principalUserId,
      resourceType: 'billing',
      action: 'approve',
      resourceId: quoteId,
    }));

    expect(result.published.reasonCodes).not.toContain('mutation:billing_not_self_approver_denied');
    expect(result.draft.reasonCodes).not.toContain('mutation:billing_not_self_approver_denied');
    expect(resolveAllowSelfApprovalFlagMock).toHaveBeenCalledWith(expect.anything(), authContext.tenant, principalUserId, principalUserId);
  });

  it('applies document client-visibility invariant and rejects unsupported simulator actions', async () => {
    const clientPrincipalId = 'client-principal';
    const knex = buildKnexMock({
      principal: {
        user_id: clientPrincipalId,
        user_type: 'client',
        client_id: 'client-1',
      },
      principalOptions: [
        {
          user_id: clientPrincipalId,
          first_name: 'Client',
          last_name: 'Principal',
          username: 'client-principal',
          email: 'client@example.com',
          tenant: authContext.tenant,
        },
      ],
      ticket: {
        ticket_id: ticketId,
        user_id: principalUserId,
        title: 'Ticket 1',
        tenant: authContext.tenant,
      },
      document: {
        document_id: documentId,
        document_name: 'Doc 1',
        created_by: 'another-user',
        client_id: 'client-1',
        is_client_visible: false,
        tenant: authContext.tenant,
      },
      bundle: {
        published_revision_id: revisionContext.publishedRevisionId,
      },
    });

    dbMocks.createTenantKnex.mockResolvedValue({
      knex,
      tenant: authContext.tenant,
    });

    const documentDecision = expectSuccessfulSimulation(await runAuthorizationBundleSimulationAction({
      bundleId: 'bundle-1',
      principalUserId: clientPrincipalId,
      resourceType: 'document',
      action: 'read',
      resourceId: documentId,
    }));

    expect(documentDecision.published.allowed).toBe(false);
    expect(documentDecision.published.reasonCodes).toContain('builtin:document_client_visibility_denied');

    const unsupportedAction = await runAuthorizationBundleSimulationAction({
      bundleId: 'bundle-1',
      principalUserId,
      resourceType: 'ticket',
      action: 'export',
      resourceId: ticketId,
    });

    expect(unsupportedAction).toEqual({
      ok: false,
      error: expect.objectContaining({
        code: 'unsupported_simulation_action',
        message: expect.stringContaining('unavailable for the selected simulator resource'),
      }),
    });
  });

  it.each([
    ['client', { ownerUserId: null, clientId: 'client-1' }],
    ['client', undefined],
    ['internal', { ownerUserId: null, clientId: 'client-1' }],
    ['internal', undefined],
  ] as const)('refuses service requests for a %s principal (synthetic record: %o)', async (userType, syntheticRecord) => {
    dbMocks.createTenantKnex.mockResolvedValue({
      knex: buildKnexMock({
        principal: { user_id: principalUserId, user_type: userType, client_id: userType === 'client' ? 'client-1' : null },
        principalOptions: [],
        ticket: {},
        bundle: { published_revision_id: revisionContext.publishedRevisionId },
      }),
      tenant: authContext.tenant,
    });

    // A decision here would always be "Denied": the portal's group context and permission rule are not simulated.
    await expect(runAuthorizationBundleSimulationAction({
      bundleId: 'bundle-1',
      principalUserId,
      resourceType: 'service_request_submission',
      action: 'read',
      syntheticRecord,
    })).resolves.toEqual({
      ok: false,
      error: {
        code: 'unsupported_service_request_simulation',
        message: expect.stringContaining('Service request checks are not available in the simulator yet'),
      },
    });
  });

  it('fails closed for unsupported simulator resource types', async () => {
    await expect(
      listAuthorizationSimulationRecordsAction({ resourceType: 'unknown_resource' })
    ).rejects.toThrow('Unsupported simulation resource type: unknown_resource');

    const unsupportedResource = await runAuthorizationBundleSimulationAction({
      bundleId: 'bundle-1',
      principalUserId,
      resourceType: 'unknown_resource',
      action: 'read',
      syntheticRecord: { ownerUserId: principalUserId },
    });

    expect(unsupportedResource).toEqual({
      ok: false,
      error: {
        code: 'unsupported_simulation_resource_type',
        message: 'This record type is not available in the simulator yet. Choose a supported record type and try again.',
      },
    });
  });
});
