import { beforeEach, describe, expect, it, vi } from 'vitest';

let currentUser: any;
const state = vi.hoisted(() => ({
  clientRead: true,
  decisions: new Map<string, { allowed: boolean; redactedFields: string[] }>(),
  selectedColumns: [] as string[],
  logoLookups: [] as string[][],
  tagLookups: [] as string[][],
}));
const hasPermissionMock = vi.fn();
const createTenantKnexMock = vi.fn();
const withTransactionMock = vi.fn();

vi.mock('@alga-psa/auth', () => ({
  withAuth: (action: any) => async (...args: any[]) => action(currentUser, { tenant: currentUser.tenant }, ...args),
}));
vi.mock('@alga-psa/auth/rbac', () => ({ hasPermission: (...args: any[]) => hasPermissionMock(...args) }));
vi.mock('@alga-psa/db', () => ({
  createTenantKnex: (...args: any[]) => createTenantKnexMock(...args),
  withTransaction: (...args: any[]) => withTransactionMock(...args),
  tenantDb: (conn: any) => ({
    table: (table: string) => conn(table),
    unscoped: (table: string) => conn(table),
    scoped: (table: string) => ({ builder: conn(table), clone: () => conn(table), withBuilder: (builder: any) => ({ builder, clone: () => ({ builder }) }) }),
    tenantWhereColumn: vi.fn(), tenantJoin: (builder: any) => builder,
    tenantJoinSubquery: (builder: any) => builder,
  }),
  registerAfterCommit: vi.fn(), getConnection: vi.fn(),
}));
vi.mock('@alga-psa/authorization/clientReadAuthorization', () => ({
  createClientAccessDecider: vi.fn(async () => async (row: any) => state.decisions.get(row.client_id) ?? { allowed: true, redactedFields: [] }),
}));
vi.mock('@alga-psa/formatting/avatarUtils', () => ({
  getClientLogoUrlsBatch: vi.fn(async (ids: string[]) => {
    state.logoLookups.push(ids);
    return new Map(ids.map((id) => [id, `https://private.test/${id}-logo`]));
  }),
  getClientLogoUrl: vi.fn(), getUserAvatarUrl: vi.fn(), getEntityImageUrlsBatch: vi.fn(async () => new Map()),
}));
vi.mock('@alga-psa/tags/lib/loadDisplayTags', () => ({
  loadDisplayTagsForEntities: vi.fn(async (_trx: any, _tenant: any, _audience: any, groups: any[]) => {
    const map = new Map();
    for (const group of groups) {
      state.tagLookups.push(group.ids);
      for (const id of group.ids) map.set(`${group.taggedType}:${id}`, [{ tag_id: 'private-tag', tag_text: `${id}-private-tag` }]);
    }
    return map;
  }),
  displayTagKey: (type: string, id: string) => `${type}:${id}`,
}));
vi.mock('@alga-psa/tags/lib/displayTagsQuery', () => ({ displayTagsForEntityQuery: vi.fn(() => queryFor('display_tags')) }));
vi.mock('@alga-psa/authorization/bundles/service', () => ({ resolveBundleNarrowingRulesForEvaluation: vi.fn(async () => []) }));
vi.mock('@alga-psa/authorization/kernel', async (importOriginal) => {
  const actual = await importOriginal<any>();
  return { ...actual, compileTenantScopedResourceReadAuthorizationSql: vi.fn(() => ({ supported: true })) };
});
vi.mock('../lib/ticketFilterPredicates', () => ({ ticketFiltersToPredicates: vi.fn(() => ({ join: 'and', clauses: [] })) }));
vi.mock('../lib/ticketQuerySchema', () => ({ createTicketQuerySchema: vi.fn(() => ({})) }));
vi.mock('../lib/ticketTagFilter', () => ({ resolveTicketTagIdsByText: vi.fn(async () => []) }));
vi.mock('@alga-psa/predicates/sql', async (importOriginal) => ({
  ...await importOriginal<any>(),
  compilePredicateFragment: vi.fn(() => ({ sql: 'TRUE', bindings: [] })),
}));
vi.mock('../lib/clientPortalVisibility.server', () => ({ getClientContactVisibilityContext: vi.fn(async () => null) }));
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }));
vi.mock('../models/ticket', () => ({ default: class Ticket {} }));
vi.mock('@alga-psa/auth/actions', () => ({ getTicketAttributes: vi.fn() }));
vi.mock('@alga-psa/tags/lib/tagCleanup', () => ({ deleteEntityTags: vi.fn() }));
vi.mock('@alga-psa/validation', () => ({ validateData: (_schema: unknown, value: unknown) => value }));
vi.mock('@alga-psa/formatting/blocknoteUtils', () => ({ convertBlockNoteToMarkdown: vi.fn() }));
vi.mock('@alga-psa/event-bus/publishers', () => ({
  publishEvent: vi.fn(), publishWorkflowEvent: vi.fn(), publishStoredWorkflowEvent: vi.fn(),
  publishNonCatalogWorkflowEvent: vi.fn(), publishBuiltWorkflowPayload: vi.fn(),
  publishNonCatalogEventByName: vi.fn(), publishUnregisteredEventType: vi.fn(),
}));
vi.mock('@alga-psa/event-bus', () => ({ getEventBus: () => ({ publish: vi.fn() }), getRedisClient: vi.fn(), getRedisConfig: vi.fn(() => ({ prefix: '' })) }));
vi.mock('@alga-psa/shared/lib/humanWork/assertHumanWorkAssignee', () => ({ assertHumanWorkAssignee: vi.fn(), assertHumanWorkOwner: vi.fn() }));
vi.mock('@alga-psa/shared/lib/tickets/ticketLifecycleEvents', () => ({ publishTicketTransitionsAfterCommit: vi.fn(), captureTicketTransitionSnapshot: vi.fn() }));
vi.mock('@alga-psa/shared/models/ticketModel', () => ({ TicketModel: {} }));
vi.mock('../lib/workflowTicketTransitionEvents', () => ({ buildTicketTransitionWorkflowEvents: vi.fn(() => []) }));
vi.mock('../lib/workflowTicketCommunicationEvents', () => ({ buildTicketCommunicationWorkflowEvents: vi.fn(() => []) }));
vi.mock('@alga-psa/shared/services/tickets/ticketSlaStageEvents', () => ({ buildTicketResolutionSlaStageCompletionEvent: vi.fn(() => null), publishWorkflowTicketSlaStageEvent: vi.fn() }));
vi.mock('../lib/validateTicketClosure', () => ({ enforceTicketCloseRules: vi.fn() }));
vi.mock('./ticketBundleUtils', () => ({
  maybeReopenBundleMasterFromChildReply: vi.fn(), revertBundlePropagationForChild: vi.fn(), previewBundleStatusPropagation: vi.fn(),
  propagateBundleMasterStatus: vi.fn(), mirrorCommentToChild: vi.fn(),
}));

import { getConsolidatedTicketListData, getTicketFormOptions } from './optimizedTicketActions';

const canaryRows = {
  clients: [
    { client_id: 'client-visible', client_name: 'Visible MSP client', client_type: 'company', is_inactive: false,
      tax_id_number: 'CANARY-TAX', notes: 'CANARY-NOTES', properties: { secret: 'CANARY-PROPERTIES' } },
    { client_id: 'client-hidden', client_name: 'Hidden record client', client_type: 'company', is_inactive: false,
      tax_id_number: 'CANARY-RECORD', notes: 'CANARY-HIDDEN-NOTES' },
    { client_id: 'client-redacted', client_name: 'CANARY-NAME', client_type: 'company', is_inactive: false,
      tax_id_number: 'CANARY-REDACTED', notes: 'CANARY-REDACTED-NOTES' },
  ],
  users: [{ user_id: 'agent-visible', first_name: 'Visible', last_name: 'Agent',
    user_type: 'internal', is_inactive: false, hashed_password: 'CANARY-PASSWORD-HASH',
    two_factor_secret: 'CANARY-TOTP-SECRET', date_of_birth: 'CANARY-BIRTH-DATE' }],
};

function queryFor(table: string) {
  const rows = table.includes('clients') ? canaryRows.clients : table === 'users' ? canaryRows.users : [];
  const query: any = {
    select: (...columns: string[]) => { if (table.includes('clients')) state.selectedColumns.push(...columns); return query; },
    where: () => query, whereRaw: () => query, whereIn: () => query, orderBy: () => query,
    distinctOn: () => query, whereExists: () => query, orWhereExists: () => query,
    whereNotNull: () => query, whereNull: () => query, groupBy: () => query, as: () => query,
    leftJoin: () => query, join: () => query, on: () => query, andOn: () => query, andOnVal: () => query,
    modify: (callback: any) => { callback(query); return query; }, limit: () => query, offset: () => query,
    clone: () => query, clearSelect: () => query, clearOrder: () => query, countDistinct: () => query,
    orderByRaw: () => query, toSQL: () => ({ sql: `select * from ${table}`, bindings: [] }),
    first: async () => undefined,
    catch: (reject: any) => Promise.resolve(rows).catch(reject),
    then: (resolve: any, reject: any) => Promise.resolve(rows).then(resolve, reject),
  };
  return query;
}

function makeTrx() {
  const trx: any = (table: string) => queryFor(table);
  trx.raw = (text: string) => text;
  trx.ref = (column: string) => column;
  return trx;
}

describe('getTicketFormOptions client data boundary', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    state.clientRead = true;
    state.decisions = new Map([
      ['client-visible', { allowed: true, redactedFields: [] }],
      ['client-hidden', { allowed: false, redactedFields: [] }],
      ['client-redacted', { allowed: true, redactedFields: ['client_name', 'logo', 'client_tags', 'notes', 'tax_id_number'] }],
    ]);
    state.selectedColumns = [];
    state.logoLookups = [];
    state.tagLookups = [];
    currentUser = { user_id: 'msp-user', tenant: 'tenant-1', user_type: 'internal', roles: [] };
    const trx = makeTrx();
    createTenantKnexMock.mockResolvedValue({ knex: {} });
    withTransactionMock.mockImplementation(async (_db: unknown, callback: any) => callback(trx));
    hasPermissionMock.mockImplementation(async (_user: any, resource: string) => resource !== 'client' || state.clientRead);
  });

  it('returns a safe full initial action payload and consolidated refresh response', async () => {
    // The tickets server page serializes this action result as consolidatedData
    // both on its initial render and after router.refresh() following a drawer
    // mutation. Serialize the real action result directly so the assertion
    // covers every field that can cross that response boundary.
    const initialPageResponse = JSON.stringify(await getConsolidatedTicketListData({} as any, 1, 10));
    const postSaveRefreshResponse = JSON.stringify(await getConsolidatedTicketListData({} as any, 1, 10));

    for (const payload of [initialPageResponse, postSaveRefreshResponse]) {
      expect(payload).toContain('Visible MSP client');
      for (const canary of ['CANARY-TAX', 'CANARY-NOTES', 'CANARY-PROPERTIES', 'CANARY-RECORD', 'CANARY-HIDDEN-NOTES', 'CANARY-NAME', 'CANARY-REDACTED']) {
        expect(payload).not.toContain(canary);
      }
    }
    expect(state.selectedColumns).toContain('c.client_id');
    expect(state.selectedColumns).not.toContain('c.*');
    expect(state.logoLookups).toEqual([['client-visible'], ['client-visible']]);
    expect(state.tagLookups).toEqual([['client-visible'], ['client-visible']]);
  });

  it('omits all client rows and metadata when coarse client read is denied', async () => {
    state.clientRead = false;
    const options = await getTicketFormOptions();
    const serialized = JSON.stringify(options);
    expect(options.clients).toEqual([]);
    expect(serialized).not.toContain('CANARY-');
    expect(state.logoLookups).toEqual([]);
    expect(state.tagLookups).toEqual([]);
  });

  it('keeps assignee options usable without serializing user credentials or private profile fields', async () => {
    const options = await getTicketFormOptions();
    expect(options.users).toEqual([{ user_id: 'agent-visible', first_name: 'Visible', last_name: 'Agent',
      user_type: 'internal', is_inactive: false }]);
    expect(options.agentOptions).toContainEqual({ value: 'agent-visible', label: 'Visible Agent' });
    const response = JSON.stringify(await getConsolidatedTicketListData({} as any, 1, 10));
    for (const secret of ['CANARY-PASSWORD-HASH', 'CANARY-TOTP-SECRET', 'CANARY-BIRTH-DATE']) {
      expect(response).not.toContain(secret);
    }
  });

  it('does not emit a consolidated response when ticket read is denied', async () => {
    hasPermissionMock.mockResolvedValue(false);
    const result = await getConsolidatedTicketListData({} as any, 1, 10);
    expect(result).toMatchObject({ permissionError: expect.stringMatching(/^Permission denied:/) });
  });
});
