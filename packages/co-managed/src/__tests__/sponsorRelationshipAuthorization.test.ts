import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createFake, type FakeStore } from './fakeCoManagedDb';

// Sponsor-side relationship authorization against the in-memory co-managed store. The REAL locked home identity
// (users, sessions, team/role/managed-user rows and the user's client portfolio, under share locks), the REAL subject
// assembly and the REAL authorization kernel decide. Only SQL the store cannot run is scripted: the RBAC join, the
// bundle rule rows the subject is assigned, and built-in resolver facts. Run:
//   cd packages/co-managed && npx vitest run src/__tests__/sponsorRelationshipAuthorization.test.ts
const state = vi.hoisted(() => ({
  perms: new Set<string>(), rules: [] as any[], rulesLoaded: 0, subjects: [] as any[], resolverFacts: undefined as Record<string, unknown> | undefined,
  reads: [] as string[], events: [] as string[], transactions: 0, depth: 0,
}));
vi.mock('@alga-psa/db', async () => {
  const fake = await import('./fakeCoManagedDb');
  return {
    tenantDb: (db: any, tenant: string) => {
      const scoped = fake.fakeTenantDb(db, tenant);
      return { ...scoped, table: (name: string) => { state.reads.push(`${tenant}:${name}`); return scoped.table(name); } };
    },
    tenantTableMetadata: {},
    // Like the real helper: a nested call reuses the caller's transaction; only an outermost call opens one.
    withTransaction: async (db: any, work: any) => {
      if (state.depth > 0) return work(db);
      state.transactions++; state.depth++;
      try { return await db.transaction(work); } finally { state.depth--; }
    },
  };
});
vi.mock('@alga-psa/licensing/lifecycle', () => ({
  getCoManagedOperationalState: async () => ({ canWrite: true }),
  assertCoManagedOperationalWrite: async () => { state.events.push(`admit@${state.depth}`); },
  CoManagedLifecycleError: class extends Error {},
}));
vi.mock('@alga-psa/shared/lib/sla/slaPolicyResolver', () => ({ resolveSlaPolicy: async () => ({ policy_name: 'Gold' }) }));
vi.mock('../participationEvidence', () => ({ retainCoManagedBeforeAccessReduction: async () => undefined }));
vi.mock('../localPermission', () => ({ hasCoManagedLocalPermission: async (_db: any, _actor: any, resource: string, action: string) => state.perms.has(`${resource}:${action}`) }));
vi.mock('@alga-psa/authorization', async original => ({
  ...(await original<typeof import('@alga-psa/authorization')>()),
  resolveBundleNarrowingRulesForEvaluation: async (_trx: any, input: any) => {
    state.rulesLoaded++; state.subjects.push(input.subject); state.events.push(`rules@${state.depth}`); return state.rules;
  },
  loadSubjectResolverFacts: async () => state.resolverFacts,
}));

import { CoManagedPolicyError, getCoManagedCollaborationPolicy, listCoManagedLiveSponsoredRelationships, replaceCoManagedStaffAssignments,
  withCoManagedSponsorPolicy } from '../policy';
import { readCoManagedSlaPolicyScreen, replaceCoManagedSlaPriorityMappings } from '../slaPriorityMappings';

const id = (n: number) => `${String(n).repeat(8)}-${String(n).repeat(4)}-4${String(n).repeat(3)}-8${String(n).repeat(3)}-${String(n).repeat(12)}`;
const SPONSOR = id(1), CUSTOMER_A = id(2), CUSTOMER_X = id(3), USER = id(4), SESSION = id(5), TECH = id(6);
const CLIENT_A = id(7), CLIENT_X = id(8), BOARD_A = id(9), BOARD_X = id(0);
const REL_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', REL_X = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const targetA = { customerTenant: CUSTOMER_A, relationshipId: REL_A }, targetX = { customerTenant: CUSTOMER_X, relationshipId: REL_X };
const session = { kind: 'session' as const, tenant: SPONSOR, userId: USER, sessionId: SESSION };
const PRIORITY = { customer: id(11), msp: id(12) };

const rule = (resource: string, action: string, over: Record<string, unknown> = {}) =>
  ({ id: `${resource}:${action}`, resource, action, templateKey: 'selected_clients', selectedClientIds: [CLIENT_A], ...over });
const narrowedTo = (templateKey: 'selected_clients' | 'client_portfolio') => ['client:read', 'ticket:read', 'co_management:manage', 'co_management:read']
  .map(key => rule(...(key.split(':') as [string, string]), { templateKey }));

function seed({ portfolio = [] as string[] } = {}): { store: FakeStore; db: any } {
  const { store, db } = createFake();
  store.seed('tenants', { tenant: SPONSOR, product_code: 'psa', suspended_at: null, client_name: 'MSP' },
    { tenant: CUSTOMER_A, product_code: 'co_managed', suspended_at: null, client_name: 'Customer A' },
    { tenant: CUSTOMER_X, product_code: 'co_managed', suspended_at: null, client_name: 'Customer X' });
  // The sponsor user's real home identity: active internal user, live session and stored client portfolio.
  store.seed('users', { tenant: SPONSOR, user_id: USER, user_type: 'internal', is_inactive: false },
    { tenant: SPONSOR, user_id: TECH, user_type: 'internal', is_inactive: false });
  store.seed('sessions', { tenant: SPONSOR, session_id: SESSION, user_id: USER, revoked_at: null, expires_at: '2999-01-01T00:00:00.000Z' });
  store.seed('user_client_portfolios', ...portfolio.map(client_id => ({ tenant: SPONSOR, user_id: USER, client_id })),
    // Another user's portfolio never counts for this one.
    { tenant: SPONSOR, user_id: TECH, client_id: CLIENT_X });
  store.seed('clients', { tenant: SPONSOR, client_id: CLIENT_A }, { tenant: SPONSOR, client_id: CLIENT_X });
  store.seed('boards', { tenant: SPONSOR, board_id: BOARD_A }, { tenant: SPONSOR, board_id: BOARD_X });
  store.seed('co_managed_provisioning_operations',
    { tenant: SPONSOR, operation_id: 'oA', relationship_id: REL_A, customer_tenant: CUSTOMER_A },
    { tenant: SPONSOR, operation_id: 'oX', relationship_id: REL_X, customer_tenant: CUSTOMER_X });
  store.seed('co_management_relationships',
    { tenant: CUSTOMER_A, relationship_id: REL_A, sponsor_tenant: SPONSOR, state: 'active', ended_at: null, revision: 1, visibility_mode: 'board_scope',
      sponsor_client_id: CLIENT_A, escalation_board_id: BOARD_A },
    { tenant: CUSTOMER_X, relationship_id: REL_X, sponsor_tenant: SPONSOR, state: 'active', ended_at: null, revision: 1, visibility_mode: 'board_scope',
      sponsor_client_id: CLIENT_X, escalation_board_id: BOARD_X });
  const assignment = (customer: string, relationship: string) => ({ tenant: SPONSOR, customer_tenant: customer, relationship_id: relationship,
    principal_type: 'user', principal_id: TECH, relationship_role: 'viewer' });
  store.seed('co_management_staff_assignments', assignment(CUSTOMER_A, REL_A), assignment(CUSTOMER_X, REL_X));
  store.seed('co_managed_sla_priority_mappings',
    ...[[CUSTOMER_A, REL_A], [CUSTOMER_X, REL_X]].map(([customer_tenant, relationship_id]) => ({ tenant: SPONSOR, customer_tenant, relationship_id,
      customer_priority_id: PRIORITY.customer, msp_priority_id: PRIORITY.msp })));
  return { store, db };
}
const rows = (store: FakeStore, table: string, relationship: string) => store.rows(table).filter(row => row.relationship_id === relationship);
const forbidden = (promise: Promise<unknown>) => expect(promise).rejects.toMatchObject({ name: 'CoManagedPolicyError', code: 'FORBIDDEN' });
const relationshipRow = (store: FakeStore, relationship: string) => store.rows('co_management_relationships').find(row => row.relationship_id === relationship)!;

beforeEach(() => {
  state.perms = new Set(['co_management:manage', 'co_management:read', 'client:read', 'ticket:read']);
  Object.assign(state, { rules: [], rulesLoaded: 0, subjects: [], resolverFacts: undefined, reads: [], events: [], transactions: 0, depth: 0 });
});

describe.each([
  ['selected clients bundle', () => { state.rules = narrowedTo('selected_clients'); }, [] as string[]],
  ['client portfolio bundle (stored user_client_portfolios rows)', () => { state.rules = narrowedTo('client_portfolio'); }, [CLIENT_A]],
])('a sponsor manager narrowed by a %s', (_name, narrow, portfolio) => {
  beforeEach(narrow);

  it('lists only the in-scope relationship, never reading the hidden customer name', async () => {
    const { db } = seed({ portfolio });
    expect(await listCoManagedLiveSponsoredRelationships(db, session)).toEqual([{ relationshipId: REL_A, customerTenant: CUSTOMER_A, name: 'Customer A' }]);
    expect(state.reads).toContain(`${CUSTOMER_A}:tenants`);
    expect(state.reads).not.toContain(`${CUSTOMER_X}:tenants`);
  });

  it('reads the in-scope policy but refuses the out-of-scope one exactly like a missing relationship', async () => {
    const { db } = seed({ portfolio });
    expect((await getCoManagedCollaborationPolicy(db, session, targetA)).assignments).toHaveLength(1);
    const missing = await getCoManagedCollaborationPolicy(db, session, { ...targetX, relationshipId: id(5) }).catch(error => error);
    const outOfScope = await getCoManagedCollaborationPolicy(db, session, targetX).catch(error => error);
    expect(outOfScope).toBeInstanceOf(CoManagedPolicyError);
    expect([outOfScope.code, outOfScope.message]).toEqual([missing.code, missing.message]);
  });

  it('cannot replace out-of-scope staff, leaving the assignment rows unchanged, but can for the in-scope client', async () => {
    const { db, store } = seed({ portfolio });
    const before = structuredClone(rows(store, 'co_management_staff_assignments', REL_X));
    await forbidden(replaceCoManagedStaffAssignments(db, session, targetX, 1, []));
    expect(rows(store, 'co_management_staff_assignments', REL_X)).toEqual(before);
    expect(rows(store, 'co_management_relationship_events', REL_X)).toEqual([]);
    expect(relationshipRow(store, REL_X).revision).toBe(1);
    await replaceCoManagedStaffAssignments(db, session, targetA, 1, [{ kind: 'user', principalId: TECH, role: 'technician' }]);
    expect(rows(store, 'co_management_staff_assignments', REL_A).map(row => row.relationship_role)).toEqual(['technician']);
  });

  it('cannot read or write out-of-scope SLA mappings, but can for the in-scope client', async () => {
    const { db, store } = seed({ portfolio });
    await forbidden(readCoManagedSlaPolicyScreen(db, session, targetX));
    await forbidden(replaceCoManagedSlaPriorityMappings(db, session, targetX, []));
    expect(rows(store, 'co_managed_sla_priority_mappings', REL_X)).toHaveLength(1);
    const screen = await readCoManagedSlaPolicyScreen(db, session, targetA);
    expect(screen.mappings).toEqual([{ customerPriorityId: PRIORITY.customer, mspPriorityId: PRIORITY.msp }]);
    expect(screen.canWrite).toBe(true);
    await replaceCoManagedSlaPriorityMappings(db, session, targetA, []);
    expect(rows(store, 'co_managed_sla_priority_mappings', REL_A)).toEqual([]);
  });

  it('is refused when the client id is redacted', async () => {
    state.rules = state.rules.map(item => ({ ...item, templateKey: undefined, redactedFields: ['client_id'] }));
    const { db } = seed({ portfolio });
    expect(await listCoManagedLiveSponsoredRelationships(db, session)).toEqual([]);
    await forbidden(getCoManagedCollaborationPolicy(db, session, targetA));
  });
});

describe('the locked subject', () => {
  it('carries the stored client portfolio (share-locked) and built-in resolver facts, as the shared subject resolver does', async () => {
    state.rules = narrowedTo('client_portfolio');
    state.resolverFacts = { 'example.resolver': { member: true } };
    const { db, store } = seed({ portfolio: [CLIENT_A] });
    await getCoManagedCollaborationPolicy(db, session, targetA);
    expect(state.subjects[0]).toMatchObject({ tenant: SPONSOR, userId: USER, userType: 'internal', portfolioClientIds: [CLIENT_A],
      resolverFacts: { 'example.resolver': { member: true } } });
    expect(store.locks).toContain(`${SPONSOR}:user_client_portfolios:share`);
  });

  it('a client_portfolio rule passes for an in-portfolio client only; an empty portfolio admits nothing', async () => {
    state.rules = narrowedTo('client_portfolio');
    const inPortfolio = seed({ portfolio: [CLIENT_X] });
    expect((await listCoManagedLiveSponsoredRelationships(inPortfolio.db, session)).map(item => item.relationshipId)).toEqual([REL_X]);
    const none = seed();
    expect(await listCoManagedLiveSponsoredRelationships(none.db, session)).toEqual([]);
    await forbidden(getCoManagedCollaborationPolicy(none.db, session, targetA));
  });

  it('refuses a revoked session on every sponsor surface', async () => {
    const { db, store } = seed();
    store.rows('sessions')[0].revoked_at = '2026-12-20T00:00:00.000Z';
    await forbidden(listCoManagedLiveSponsoredRelationships(db, session));
    await forbidden(getCoManagedCollaborationPolicy(db, session, targetA));
    await forbidden(replaceCoManagedStaffAssignments(db, session, targetA, 1, []));
    await forbidden(replaceCoManagedSlaPriorityMappings(db, session, targetA, []));
    expect(rows(store, 'co_management_staff_assignments', REL_A)).toHaveLength(1);
    expect(rows(store, 'co_managed_sla_priority_mappings', REL_A)).toHaveLength(1);
  });
});

describe('enumeration', () => {
  it('loads the locked subject and bundle rules once, however many relationships it evaluates', async () => {
    state.rules = narrowedTo('selected_clients');
    const { db } = seed();
    await listCoManagedLiveSponsoredRelationships(db, session);
    expect(state.rulesLoaded).toBe(1);
  });
});

describe('read authority is co_management read OR manage on the concrete record', () => {
  // Both coarse permissions are held; the bundle lets co_management:manage reach client A but co_management:read only client X.
  beforeEach(() => {
    state.rules = [rule('client', 'read'), rule('ticket', 'read'), rule('co_management', 'read', { selectedClientIds: [CLIENT_X] }), rule('co_management', 'manage')];
  });

  it('lists and reads a relationship a manage-only rule admits', async () => {
    const { db } = seed();
    expect((await listCoManagedLiveSponsoredRelationships(db, session)).map(item => item.relationshipId)).toEqual([REL_A]);
    expect((await getCoManagedCollaborationPolicy(db, session, targetA)).sponsorTenant).toBe(SPONSOR);
    expect((await readCoManagedSlaPolicyScreen(db, session, targetA)).canWrite).toBe(true);
    // X passes co_management:read but not client:read / ticket:read, so it stays hidden.
    await forbidden(getCoManagedCollaborationPolicy(db, session, targetX));
  });

  it('a manager with only coarse manage reads through the manage decision', async () => {
    state.perms.delete('co_management:read');
    const { db } = seed();
    expect((await listCoManagedLiveSponsoredRelationships(db, session)).map(item => item.relationshipId)).toEqual([REL_A]);
  });
});

describe('canManage reflects the manage decision on the record, not the coarse permission', () => {
  it('is false when the bundle admits read but not manage for this relationship', async () => {
    state.rules = [rule('client', 'read'), rule('ticket', 'read'), rule('co_management', 'read'), rule('co_management', 'manage', { selectedClientIds: [CLIENT_X] })];
    const { db, store } = seed();
    expect(await withCoManagedSponsorPolicy(db, session, targetA, false, async context => context.canManage)).toBe(false);
    expect((await readCoManagedSlaPolicyScreen(db, session, targetA)).canWrite).toBe(false);
    await forbidden(replaceCoManagedSlaPriorityMappings(db, session, targetA, []));
    await forbidden(replaceCoManagedStaffAssignments(db, session, targetA, 1, []));
    expect(rows(store, 'co_managed_sla_priority_mappings', REL_A)).toHaveLength(1);
  });

  it('is true for an unrestricted manager', async () => {
    const { db } = seed();
    expect(await withCoManagedSponsorPolicy(db, session, targetA, false, async context => context.canManage)).toBe(true);
  });
});

describe('the persisted relationship projection', () => {
  it.each([
    ['a sponsor client that does not exist in the sponsor workspace', (store: FakeStore) => { relationshipRow(store, REL_A).sponsor_client_id = id(13); }],
    ['an escalation board that does not exist in the sponsor workspace', (store: FakeStore) => { relationshipRow(store, REL_A).escalation_board_id = id(14); }],
    ['a sponsor client owned by another workspace', (store: FakeStore) => { store.rows('clients').find(row => row.client_id === CLIENT_A)!.tenant = CUSTOMER_A; }],
    ['a malformed sponsor client id', (store: FakeStore) => { relationshipRow(store, REL_A).sponsor_client_id = 'not-a-uuid'; }],
    ['a missing escalation board id', (store: FakeStore) => { relationshipRow(store, REL_A).escalation_board_id = null; }],
  ])('fails closed for %s, even for an unrestricted manager', async (_name, corrupt) => {
    const { db, store } = seed();
    corrupt(store);
    expect((await listCoManagedLiveSponsoredRelationships(db, session)).map(item => item.relationshipId)).toEqual([REL_X]);
    await forbidden(getCoManagedCollaborationPolicy(db, session, targetA));
    await forbidden(replaceCoManagedStaffAssignments(db, session, targetA, 1, []));
    await forbidden(replaceCoManagedSlaPriorityMappings(db, session, targetA, []));
    expect(rows(store, 'co_management_staff_assignments', REL_A)).toHaveLength(1);
    expect(rows(store, 'co_managed_sla_priority_mappings', REL_A)).toHaveLength(1);
  });

  it('share-locks the sponsor client and escalation board it authorizes', async () => {
    const { db, store } = seed();
    await getCoManagedCollaborationPolicy(db, session, targetA);
    expect(store.locks).toEqual(expect.arrayContaining([`${SPONSOR}:clients:share`, `${SPONSOR}:boards:share`]));
  });
});

describe('SLA mapping writes', () => {
  it('admit, authorize and write in ONE transaction, admission first', async () => {
    const { db } = seed();
    await replaceCoManagedSlaPriorityMappings(db, session, targetA, []);
    expect(state.transactions).toBe(1);
    expect(state.events.indexOf('admit@1')).toBeGreaterThanOrEqual(0);
    expect(state.events.indexOf('admit@1')).toBeLessThan(state.events.indexOf('rules@1'));
  });
});

describe('an unrestricted sponsor manager', () => {
  it('lists, reads, replaces staff and maps SLA priorities for every relationship', async () => {
    const { db, store } = seed();
    expect((await listCoManagedLiveSponsoredRelationships(db, session)).map(item => item.relationshipId).sort()).toEqual([REL_A, REL_X]);
    expect((await getCoManagedCollaborationPolicy(db, session, targetX)).sponsorTenant).toBe(SPONSOR);
    await replaceCoManagedStaffAssignments(db, session, targetX, 1, []);
    expect(rows(store, 'co_management_staff_assignments', REL_X)).toEqual([]);
    await replaceCoManagedSlaPriorityMappings(db, session, targetX, []);
    expect(rows(store, 'co_managed_sla_priority_mappings', REL_X)).toEqual([]);
  });

  it('still needs the home permissions the management composition requires', async () => {
    state.perms.delete('ticket:read');
    const { db } = seed();
    expect(await listCoManagedLiveSponsoredRelationships(db, session)).toEqual([]);
    await forbidden(getCoManagedCollaborationPolicy(db, session, targetA));
  });
});

describe('the customer-side path', () => {
  it('reads its own policy without a session and without consulting sponsor bundle rules', async () => {
    state.rules = narrowedTo('selected_clients');
    const { db } = seed();
    const policy = await getCoManagedCollaborationPolicy(db, { tenant: CUSTOMER_X, userId: USER }, targetX);
    expect(policy.sponsorTenant).toBe(SPONSOR);
    expect(state.rulesLoaded).toBe(0);
  });
});
