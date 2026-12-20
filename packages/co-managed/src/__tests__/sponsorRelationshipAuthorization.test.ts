import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createFake, type FakeStore } from './fakeCoManagedDb';

// Sponsor-side relationship authorization against the in-memory co-managed store. The REAL authorization kernel
// evaluates the bundle rules; only the rule/credential/RBAC lookups are scripted. Run:
//   npx vitest run packages/co-managed/src/__tests__/sponsorRelationshipAuthorization.test.ts
const state = vi.hoisted(() => ({ perms: new Set<string>(), rules: [] as any[], portfolio: [] as string[], rulesLoaded: 0 }));
vi.mock('@alga-psa/db', async () => {
  const fake = await import('./fakeCoManagedDb');
  return { tenantDb: (db: any, tenant: string) => fake.fakeTenantDb(db, tenant), tenantTableMetadata: {}, withTransaction: (db: any, work: any) => db.transaction(work) };
});
vi.mock('@alga-psa/licensing/lifecycle', () => ({
  getCoManagedOperationalState: async () => ({ canWrite: true }), assertCoManagedOperationalWrite: async () => undefined, CoManagedLifecycleError: class extends Error {},
}));
vi.mock('@alga-psa/shared/lib/sla/slaPolicyResolver', () => ({ resolveSlaPolicy: async () => ({ policy_name: 'Gold' }) }));
vi.mock('../participationEvidence', () => ({ retainCoManagedBeforeAccessReduction: async () => undefined }));
vi.mock('../localPermission', () => ({ hasCoManagedLocalPermission: async (_db: any, _actor: any, resource: string, action: string) => state.perms.has(`${resource}:${action}`) }));
vi.mock('../localAuthentication', () => ({
  lockCoManagedLocalAuthentication: async (_trx: any, actor: any) => ({ actor, assertCurrent: async () => undefined,
    subject: { tenant: actor.tenant, userId: actor.userId, userType: 'internal', portfolioClientIds: state.portfolio } }),
}));
vi.mock('@alga-psa/authorization', async original => ({
  ...(await original<typeof import('@alga-psa/authorization')>()),
  resolveBundleNarrowingRulesForEvaluation: async () => { state.rulesLoaded++; return state.rules; },
}));

import { CoManagedPolicyError, getCoManagedCollaborationPolicy, listCoManagedLiveSponsoredRelationships, replaceCoManagedStaffAssignments } from '../policy';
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

function seed(): { store: FakeStore; db: any } {
  const { store, db } = createFake();
  store.seed('tenants', { tenant: SPONSOR, product_code: 'psa', suspended_at: null, client_name: 'MSP' },
    { tenant: CUSTOMER_A, product_code: 'co_managed', suspended_at: null, client_name: 'Customer A' },
    { tenant: CUSTOMER_X, product_code: 'co_managed', suspended_at: null, client_name: 'Customer X' });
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
  store.seed('users', { tenant: SPONSOR, user_id: TECH, user_type: 'internal', is_inactive: false });
  return { store, db };
}
const rows = (store: FakeStore, table: string, relationship: string) => store.rows(table).filter(row => row.relationship_id === relationship);
const forbidden = (promise: Promise<unknown>) => expect(promise).rejects.toMatchObject({ name: 'CoManagedPolicyError', code: 'FORBIDDEN' });

beforeEach(() => {
  state.perms = new Set(['co_management:manage', 'co_management:read', 'client:read', 'ticket:read']);
  state.rules = []; state.portfolio = []; state.rulesLoaded = 0;
});

describe.each([
  ['selected clients bundle', () => { state.rules = narrowedTo('selected_clients'); }],
  ['client portfolio bundle', () => { state.rules = narrowedTo('client_portfolio'); state.portfolio = [CLIENT_A]; }],
])('a sponsor manager narrowed by a %s', (_name, narrow) => {
  beforeEach(narrow);

  it('lists only the in-scope relationship', async () => {
    const { db } = seed();
    expect(await listCoManagedLiveSponsoredRelationships(db, session)).toEqual([{ relationshipId: REL_A, customerTenant: CUSTOMER_A, name: 'Customer A' }]);
  });

  it('reads the in-scope policy but refuses the out-of-scope one exactly like a missing relationship', async () => {
    const { db } = seed();
    expect((await getCoManagedCollaborationPolicy(db, session, targetA)).assignments).toHaveLength(1);
    const missing = await getCoManagedCollaborationPolicy(db, session, { ...targetX, relationshipId: id(5) }).catch(error => error);
    const outOfScope = await getCoManagedCollaborationPolicy(db, session, targetX).catch(error => error);
    expect(outOfScope).toBeInstanceOf(CoManagedPolicyError);
    expect([outOfScope.code, outOfScope.message]).toEqual([missing.code, missing.message]);
  });

  it('cannot replace out-of-scope staff, leaving the assignment rows unchanged, but can for the in-scope client', async () => {
    const { db, store } = seed();
    const before = structuredClone(rows(store, 'co_management_staff_assignments', REL_X));
    await forbidden(replaceCoManagedStaffAssignments(db, session, targetX, 1, []));
    expect(rows(store, 'co_management_staff_assignments', REL_X)).toEqual(before);
    expect(rows(store, 'co_management_relationship_events' as any, REL_X)).toEqual([]);
    await replaceCoManagedStaffAssignments(db, session, targetA, 1, [{ kind: 'user', principalId: TECH, role: 'technician' }]);
    expect(rows(store, 'co_management_staff_assignments', REL_A).map(row => row.relationship_role)).toEqual(['technician']);
  });

  it('cannot read or write out-of-scope SLA mappings, but can for the in-scope client', async () => {
    const { db, store } = seed();
    await forbidden(readCoManagedSlaPolicyScreen(db, session, targetX));
    await forbidden(replaceCoManagedSlaPriorityMappings(db, session, targetX, []));
    expect(rows(store, 'co_managed_sla_priority_mappings', REL_X)).toHaveLength(1);
    expect((await readCoManagedSlaPolicyScreen(db, session, targetA)).mappings).toEqual([{ customerPriorityId: PRIORITY.customer, mspPriorityId: PRIORITY.msp }]);
    await replaceCoManagedSlaPriorityMappings(db, session, targetA, []);
    expect(rows(store, 'co_managed_sla_priority_mappings', REL_A)).toEqual([]);
  });

  it('is refused when the client id is redacted', async () => {
    state.rules = state.rules.map(item => ({ ...item, templateKey: undefined, redactedFields: ['client_id'] }));
    const { db } = seed();
    expect(await listCoManagedLiveSponsoredRelationships(db, session)).toEqual([]);
    await forbidden(getCoManagedCollaborationPolicy(db, session, targetA));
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
