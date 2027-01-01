import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createFake, type FakeStore } from './fakeCoManagedDb';

// The locked co-managed home identity (lockCoManagedHomeIdentity) is shared by every co-managed path, not only sponsor
// administration. This pins what its client-portfolio subject means for the shared-work ticket read and update path
// (withCoManagedSharedWork -> loadCoManagedHomeFacts), whose home record is { clientId: relationship.sponsor_client_id }.
// REAL: locked identity, subject assembly, authorization kernel, grant/lifecycle/staff facts and the access evaluator.
// Scripted: the RBAC join, the bundle rule rows assigned to the subject, and built-in resolver facts. Run:
//   cd packages/co-managed && npx vitest run src/__tests__/sharedWorkPortfolioSubject.test.ts
const state = vi.hoisted(() => ({ perms: new Set<string>(), rules: [] as any[], subjects: [] as any[], resolverFacts: undefined as Record<string, unknown> | undefined }));
vi.mock('@alga-psa/db', async () => {
  const fake = await import('./fakeCoManagedDb');
  return {
    tenantDb: (db: any, tenant: string) => ({ ...fake.fakeTenantDb(db, tenant), tenantJoin: () => undefined }),
    tenantTableMetadata: {},
    withTransaction: async (db: any, work: any) => db.transaction(work),
    registerAfterCommit: () => undefined,
  };
});
vi.mock('@alga-psa/licensing/lifecycle', () => ({
  getCoManagedOperationalState: async () => ({ canWrite: true }),
  assertCoManagedOperationalWrite: async () => undefined,
  CoManagedLifecycleError: class extends Error {},
}));
vi.mock('../localPermission', () => ({ hasCoManagedLocalPermission: async (_db: any, _actor: any, resource: string, action: string) => state.perms.has(`${resource}:${action}`) }));
vi.mock('@alga-psa/authorization', async original => ({
  ...(await original<typeof import('@alga-psa/authorization')>()),
  resolveBundleNarrowingRulesForEvaluation: async (_trx: any, input: any) => { state.subjects.push(input.subject); return state.rules; },
  loadSubjectResolverFacts: async () => state.resolverFacts,
}));

import { withCoManagedSharedWork } from '../sharedWork';
import { isCoManagedSharedWorkError } from '../sharedWorkIdentity';
import { CO_MANAGED_SEAT_RESOLVER_ID, registerCoManagedSeatAuthority } from '../seatAuthority';

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const SPONSOR = id(1), CUSTOMER = id(2), USER = id(3), SESSION = id(4), OTHER = id(5);
const CLIENT_IN = id(6), CLIENT_OUT = id(7), REL_IN = id(8), REL_OUT = id(9), BOARD = id(10), TICKET_IN = id(11), TICKET_OUT = id(12);
const session = { kind: 'session' as const, tenant: SPONSOR, userId: USER, sessionId: SESSION };
const portfolioRules = ['read', 'update'].map(action => ({ id: `ticket:${action}`, resource: 'ticket', action, templateKey: 'client_portfolio' }));

function seed(portfolio: string[]): { store: FakeStore; db: any } {
  const { store, db } = createFake();
  store.seed('tenants', { tenant: SPONSOR, product_code: 'psa', suspended_at: null }, { tenant: CUSTOMER, product_code: 'co_managed', suspended_at: null });
  store.seed('users', { tenant: SPONSOR, user_id: USER, user_type: 'internal', is_inactive: false }, { tenant: SPONSOR, user_id: OTHER, user_type: 'internal', is_inactive: false });
  store.seed('sessions', { tenant: SPONSOR, session_id: SESSION, user_id: USER, revoked_at: null, expires_at: '2999-01-01T00:00:00.000Z' });
  store.seed('user_client_portfolios', ...portfolio.map(client_id => ({ tenant: SPONSOR, user_id: USER, client_id })),
    { tenant: SPONSOR, user_id: OTHER, client_id: CLIENT_OUT });
  // Two relationships with one customer workspace each projecting a different sponsor client.
  for (const [relationship, client, ticket] of [[REL_IN, CLIENT_IN, TICKET_IN], [REL_OUT, CLIENT_OUT, TICKET_OUT]]) {
    store.seed('co_management_relationships', { tenant: CUSTOMER, relationship_id: relationship, sponsor_tenant: SPONSOR, sponsor_client_id: client,
      escalation_board_id: BOARD, state: 'active', ended_at: null, visibility_mode: 'board_scope', revision: 1, redacted_fields: [] });
    store.seed('co_management_staff_assignments', { tenant: SPONSOR, customer_tenant: CUSTOMER, relationship_id: relationship,
      principal_type: 'user', principal_id: USER, relationship_role: 'technician' });
    store.seed('co_management_board_scopes', { tenant: CUSTOMER, relationship_id: relationship, board_id: BOARD, can_collaborate: true });
    store.seed('tickets', { tenant: CUSTOMER, ticket_id: ticket, board_id: BOARD });
  }
  return { store, db };
}

/** 'allowed' when the shared-work command ran, 'denied' when the boundary refused with the opaque shared-work error. */
async function decide(db: any, relationshipId: string, ticket: string, action: 'read' | 'update') {
  try {
    await withCoManagedSharedWork(db, session, { tenant: CUSTOMER, relationshipId, kind: 'ticket', id: ticket }, action, async () => undefined);
    return 'allowed';
  } catch (error) {
    if (isCoManagedSharedWorkError(error)) return 'denied';
    throw error;
  }
}
const matrix = async (db: any) => ({
  inPortfolio: { read: await decide(db, REL_IN, TICKET_IN, 'read'), update: await decide(db, REL_IN, TICKET_IN, 'update') },
  outOfPortfolio: { read: await decide(db, REL_OUT, TICKET_OUT, 'read'), update: await decide(db, REL_OUT, TICKET_OUT, 'update') },
});

beforeEach(() => { state.perms = new Set(['ticket:read', 'ticket:update']); state.rules = []; state.subjects = []; state.resolverFacts = undefined; });

describe('shared-work ticket read/update for a sponsor user narrowed by a client_portfolio bundle', () => {
  it('allows the ticket of a relationship whose sponsor client is in the stored portfolio, and denies the other', async () => {
    state.rules = portfolioRules;
    const { db } = seed([CLIENT_IN]);
    // Before this card the locked subject carried no portfolioClientIds, so both rows were denied.
    expect(await matrix(db)).toEqual({ inPortfolio: { read: 'allowed', update: 'allowed' }, outOfPortfolio: { read: 'denied', update: 'denied' } });
    expect(state.subjects.every(subject => JSON.stringify(subject.portfolioClientIds) === JSON.stringify([CLIENT_IN]))).toBe(true);
  });

  it('denies both relationships when the user has no stored portfolio (another user\'s portfolio never counts)', async () => {
    state.rules = portfolioRules;
    const { db } = seed([]);
    expect(await matrix(db)).toEqual({ inPortfolio: { read: 'denied', update: 'denied' }, outOfPortfolio: { read: 'denied', update: 'denied' } });
  });

  it('is unchanged for a user with no bundle: RBAC alone decides, both relationships allowed', async () => {
    const { db } = seed([CLIENT_IN]);
    expect(await matrix(db)).toEqual({ inPortfolio: { read: 'allowed', update: 'allowed' }, outOfPortfolio: { read: 'allowed', update: 'allowed' } });
  });

  it('is unchanged for RBAC read without update: reads allowed, updates denied', async () => {
    state.perms = new Set(['ticket:read']);
    const { db } = seed([CLIENT_IN]);
    expect(await matrix(db)).toEqual({ inPortfolio: { read: 'allowed', update: 'denied' }, outOfPortfolio: { read: 'allowed', update: 'denied' } });
  });
});

// The locked subject now also carries built-in resolver facts, so the co-managed seat resolver (closed baseline) applies on
// this path to a user holding a live seat assignment, exactly as it already did on native product paths.
describe('shared-work ticket read/update for a co-managed seat technician', () => {
  beforeEach(() => { registerCoManagedSeatAuthority(); });
  const ARRANGEMENT = id(20);
  const seatFacts = { [CO_MANAGED_SEAT_RESOLVER_ID]: { assignments: [{ arrangement_id: ARRANGEMENT, state: 'active' }],
    arrangements: [{ arrangement_id: ARRANGEMENT, client_id: CLIENT_IN, state: 'active' }],
    boards: [{ arrangement_id: ARRANGEMENT, board_id: BOARD, can_create: true }], projects: [] } };

  it('a live seat subject is closed by the seat baseline on shared work (the home record has no board projection)', async () => {
    state.resolverFacts = seatFacts;
    const { db } = seed([]);
    const result = await matrix(db);
    expect(result).toEqual({ inPortfolio: { read: 'denied', update: 'denied' }, outOfPortfolio: { read: 'denied', update: 'denied' } });
    expect(state.subjects.length === 0 || state.subjects.every(subject => subject.resolverFacts?.[CO_MANAGED_SEAT_RESOLVER_ID])).toBe(true);
  });

  it('a user with no seat facts is unaffected by the seat resolver', async () => {
    state.resolverFacts = { [CO_MANAGED_SEAT_RESOLVER_ID]: { assignments: [], arrangements: [], boards: [], projects: [] } };
    const { db } = seed([]);
    expect(await matrix(db)).toEqual({ inPortfolio: { read: 'allowed', update: 'allowed' }, outOfPortfolio: { read: 'allowed', update: 'allowed' } });
  });
});
