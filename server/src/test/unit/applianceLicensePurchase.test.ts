import { beforeEach, describe, expect, it, vi } from 'vitest';
import { purchaseApplianceLicense } from '../../../../ee/server/src/lib/actions/applianceLicenseActions';
import { createApplianceLicenseCheckout } from '../../../../ee/server/src/lib/appliance-license/checkout';

const mocks = vi.hoisted(() => ({
  session: { user: { id: 'user-a', tenant: 'tenant-a' } } as any,
  rows: {} as Record<string, Record<string, unknown>[]>,
  flag: true,
  flagPredicate: null as null | ((context?: Record<string, unknown>) => boolean),
  flagContexts: [] as Array<Record<string, unknown> | undefined>,
  distribution: true,
  checkout: vi.fn(),
  acceptance: vi.fn(),
  updates: vi.fn(),
  tables: vi.fn(),
  knex: { fn: { now: () => 'now' } },
}));
vi.mock('@alga-psa/auth', () => ({
  getSession: async () => mocks.session,
  withAuth: (action: any) => async (...args: any[]) =>
    action({ user_id: 'user-a', tenant: 'tenant-a', user_type: 'client', contact_id: 'contact-a' }, { tenant: 'tenant-a' }, ...args),
}));
vi.mock('@alga-psa/core', () => ({ isFeatureFlagEnabled: async (flag: string, context?: Record<string, unknown>) => {
  expect(flag).toBe('release-v1.5-feature');
  mocks.flagContexts.push(context);
  return mocks.flagPredicate ? mocks.flagPredicate(context) : mocks.flag;
} }));
vi.mock('@alga-psa/licensing', () => ({ isLicenseDistributionTenant: () => mocks.distribution }));
vi.mock('@alga-psa/core/logger', () => ({ default: { info: vi.fn() } }));
vi.mock('@alga-psa/core/secrets', () => ({
  getSecretProviderInstance: async () => ({ getAppSecret: async () => 'test-secret' }),
}));
vi.mock('stripe', () => ({ default: class {
  checkout = { sessions: { create: mocks.checkout } };
} }));
vi.mock('@alga-psa/licensing/lib/agreement-acceptance', () => ({
  getCurrentAgreementAcceptanceForClient: (...args: unknown[]) => mocks.acceptance(...args),
}));
// A filtering store exercises the actual action + checkout together. Matching
// rows depends on both the tenant facade and the action's authorization predicates.
vi.mock('@alga-psa/db', () => ({
  createTenantKnex: async (tenant: string) => ({ knex: mocks.knex, tenant }),
  tenantDb: (_knex: unknown, tenant: string) => ({
    table: (table: string) => {
      mocks.tables(table);
      let rows = (mocks.rows[table] ?? []).filter(row => row.tenant === tenant);
      const query = {
        where: (criteria: Record<string, unknown>) => {
          rows = rows.filter(row => Object.entries(criteria).every(([key, value]) => row[key] === value));
          return query;
        },
        first: async () => rows[0],
        update: async (values: Record<string, unknown>) => {
          mocks.updates(rows, values);
          rows.forEach(row => Object.assign(row, values));
          return rows.length;
        },
      };
      return query;
    },
  }),
}));

async function portalState() {
  const { getAgreementAcceptanceState } = await import('../../../../packages/client-portal/src/actions/client-portal-actions/client-agreement');
  return getAgreementAcceptanceState();
}

const input = {
  submissionId: 'order-a', tier: 'pro' as const,
  seats: 2, transport: 'connected-monthly' as const,
};
beforeEach(() => {
  vi.clearAllMocks();
  mocks.session = { user: { id: 'user-a', tenant: 'tenant-a' } };
  mocks.flag = true;
  mocks.flagPredicate = null;
  mocks.flagContexts = [];
  mocks.distribution = true;
  mocks.rows = {
    users: [{ tenant: 'tenant-a', user_id: 'user-a', contact_id: 'contact-a', user_type: 'client', is_inactive: false }],
    contacts: [{ tenant: 'tenant-a', contact_name_id: 'contact-a', client_id: 'client-a' }],
    service_request_submissions: [
      { tenant: 'tenant-a', submission_id: 'order-a', requester_user_id: 'user-a', client_id: 'client-a' },
      { tenant: 'tenant-a', submission_id: 'order-b', requester_user_id: 'user-b', client_id: 'client-b' },
      { tenant: 'tenant-b', submission_id: 'order-foreign', requester_user_id: 'user-a', client_id: 'client-a' },
    ],
  };
  mocks.acceptance.mockImplementation(async (_db, { clientId }) => clientId === 'client-b' ? { acceptanceId: 'accepted-b' } : null);
  mocks.checkout.mockResolvedValue({ url: 'https://checkout.example/test', id: 'cs_test' });
  process.env.STRIPE_APPLIANCE_PRO_CONNECTED_MONTHLY_PRICE_ID = 'price-test';
});

describe('release-flag targeting agrees between the checkout gate and the portal state', () => {
  const gate = () => createApplianceLicenseCheckout({
    ...input, clientId: 'client-a', requesterUserId: 'user-a', knex: mocks.knex as any, tenant: 'tenant-a',
  });

  it('user-targeted flag: both sides enabled; gate blocks and passes {tenantId,userId}', async () => {
    mocks.flagPredicate = ctx => !!ctx?.userId;
    await expect(gate()).rejects.toThrow('must accept the current Master Terms');
    const state = await portalState();
    expect(state.enabled).toBe(true);
    expect(mocks.flagContexts).toEqual([
      { tenantId: 'tenant-a', userId: 'user-a' },
      { tenantId: 'tenant-a', userId: 'user-a' },
    ]);
  });
  it('tenant-only flag: both sides disabled; gate does not fire', async () => {
    mocks.flagPredicate = ctx => !!ctx && !ctx.userId;
    await gate();
    expect(mocks.acceptance).not.toHaveBeenCalled();
    expect((await portalState()).enabled).toBe(false);
    expect(mocks.flagContexts.every(c => c?.userId === 'user-a')).toBe(true);
  });
  it('rejects a requester that does not own the submission (flag on)', async () => {
    await expect(createApplianceLicenseCheckout({
      ...input, clientId: 'client-a', requesterUserId: 'user-z', knex: mocks.knex as any, tenant: 'tenant-a',
    })).rejects.toThrow('requester does not match');
    expect(mocks.checkout).not.toHaveBeenCalled();
  });
});

describe('purchase client authorization and clickwrap gate', () => {
  it.each([
    { submissionId: 'order-b' },
    { submissionId: 'order-foreign' },
    { submissionId: 'missing' },
  ])('rejects caller-selected submission scope before Stripe or mutation: %j', async overrides => {
    await expect(purchaseApplianceLicense({ ...input, ...overrides })).rejects.toThrow('Unauthorized purchase');
    expect(mocks.acceptance).not.toHaveBeenCalled();
    expect(mocks.checkout).not.toHaveBeenCalled();
    expect(mocks.updates).not.toHaveBeenCalled();
  });
  it('does not honor a caller-supplied client id (scope is derived from the session)', async () => {
    // Only client-b has an acceptance on record. A stale clientId field on the
    // call must not select scope: the derived client is client-a, which has not
    // accepted, so the clickwrap gate must refuse before Stripe is reached.
    const staleFieldCall = { ...input, clientId: 'client-b' };
    await expect(purchaseApplianceLicense(staleFieldCall)).rejects.toThrow('must accept the current Master Terms');
    expect(mocks.acceptance).toHaveBeenCalledWith(expect.anything(), { clientId: 'client-a' });
    expect(mocks.checkout).not.toHaveBeenCalled();
    expect(mocks.updates).not.toHaveBeenCalled();
  });
  it('does not allow another requester’s submission within the same client', async () => {
    mocks.rows.service_request_submissions[1].client_id = 'client-a';
    await expect(purchaseApplianceLicense({ ...input, submissionId: 'order-b' })).rejects.toThrow('Unauthorized purchase');
    expect(mocks.checkout).not.toHaveBeenCalled();
  });
  it('blocks the authenticated client when only a different client has accepted', async () => {
    await expect(purchaseApplianceLicense(input)).rejects.toThrow('must accept the current Master Terms');
    expect(mocks.acceptance).toHaveBeenCalledWith(expect.anything(), { clientId: 'client-a' });
    expect(mocks.checkout).not.toHaveBeenCalled();
    expect(mocks.updates).not.toHaveBeenCalled();
  });
  it('uses the authorized client for the gate, Stripe metadata, and submission update', async () => {
    mocks.acceptance.mockResolvedValue({ acceptanceId: 'accepted-a' });
    await expect(purchaseApplianceLicense(input)).resolves.toEqual({ checkoutUrl: 'https://checkout.example/test' });
    expect(mocks.checkout).toHaveBeenCalledWith(expect.objectContaining({ metadata: expect.objectContaining({
      client_id: 'client-a', service_request_submission_id: 'order-a',
    }) }));
    expect(mocks.rows.service_request_submissions[0].workflow_execution_id).toBe('stripe_session_cs_test');
    expect(mocks.rows.service_request_submissions[1].workflow_execution_id).toBeUndefined();
  });
  it.each([null, { user: { id: 'user-a' } }])('requires an authenticated tenant session %j', async session => {
    mocks.session = session;
    await expect(purchaseApplianceLicense(input)).rejects.toThrow('Unauthorized');
    expect(mocks.tables).not.toHaveBeenCalled();
    expect(mocks.checkout).not.toHaveBeenCalled();
  });
  it.each([{ contact_id: null }, { user_type: 'internal' }, { is_inactive: true }])('rejects ineligible portal users %j', async overrides => {
    Object.assign(mocks.rows.users[0], overrides);
    await expect(purchaseApplianceLicense(input)).rejects.toThrow('client portal user');
    expect(mocks.checkout).not.toHaveBeenCalled();
  });
  it('rejects a contact belonging to another tenant', async () => {
    mocks.rows.contacts[0].tenant = 'tenant-b';
    await expect(purchaseApplianceLicense(input)).rejects.toThrow('Unauthorized purchase');
    expect(mocks.checkout).not.toHaveBeenCalled();
  });
  it('keeps the agreement gate off while retaining purchase scope authorization', async () => {
    mocks.flag = false;
    await expect(purchaseApplianceLicense(input)).resolves.toHaveProperty('checkoutUrl');
    expect(mocks.acceptance).not.toHaveBeenCalled();
    // Purchase-scope authorization is NOT flag-gated: a submission owned by a
    // different requester/client is still rejected before Stripe with the flag off.
    await expect(purchaseApplianceLicense({ ...input, submissionId: 'order-b' })).rejects.toThrow('Unauthorized purchase');
    expect(mocks.checkout).toHaveBeenCalledTimes(1);
  });
  it('checks persisted submission scope in the trusted provider entry', async () => {
    await expect(createApplianceLicenseCheckout({ ...input, clientId: 'client-b', requesterUserId: 'user-a',
      knex: mocks.knex as any, tenant: 'tenant-a' })).rejects.toThrow('does not match');
    expect(mocks.acceptance).not.toHaveBeenCalled();
    expect(mocks.checkout).not.toHaveBeenCalled();
  });
  it('preserves the trusted provider’s flag-off path without agreement queries', async () => {
    mocks.flag = false;
    await createApplianceLicenseCheckout({ ...input, clientId: 'client-a', requesterUserId: 'user-a', knex: mocks.knex as any, tenant: 'tenant-a' });
    expect(mocks.tables).not.toHaveBeenCalled();
    expect(mocks.acceptance).not.toHaveBeenCalled();
    expect(mocks.checkout).toHaveBeenCalledTimes(1);
  });
  it('preserves distribution-tenant enforcement', async () => {
    mocks.distribution = false;
    await expect(purchaseApplianceLicense(input)).rejects.toThrow('not available for this tenant');
    expect(mocks.checkout).not.toHaveBeenCalled();
  });
});
