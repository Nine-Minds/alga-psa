import { beforeEach, describe, expect, it, vi } from 'vitest';

const tenantDb = vi.fn();
const hasPermissionMock = vi.fn();
const resolveReportClientScopeMock = vi.fn();
const getUserWithRolesMock = vi.fn();
const figuresMock = vi.fn();
vi.mock('@alga-psa/core/features', () => ({ isEnterprise: true }));
vi.mock('@alga-psa/licensing', () => ({ resolveTenantTier: vi.fn() }));
vi.mock('@shared/services/productPrincipal', () => ({ loadProductPrincipal: vi.fn() }));
vi.mock('@alga-psa/db', () => ({ tenantDb, getUserWithRoles: getUserWithRolesMock }));

vi.mock('@alga-psa/auth', () => ({
  hasPermission: (...args: unknown[]) => hasPermissionMock(...args),
}));
vi.mock('../../catalog/profitabilityFigures', () => ({
  resolveProfitabilityFigures: (...args: unknown[]) => figuresMock(...args),
}));
vi.mock('@alga-psa/authorization/rbac', () => ({
  hasPermission: (...args: unknown[]) => hasPermissionMock(...args),
}));
vi.mock('../reports/clientScope/reportClientScope', () => ({
  resolveReportClientScope: (...args: unknown[]) => resolveReportClientScopeMock(...args),
}));

const { checkScheduledReportAccess } = await import('./reportAccess');
const { findSchedulableReport } = await import('./catalog');

const TENANT = '11111111-1111-1111-1111-111111111111';
const WORKLOAD = findSchedulableReport('ticket-workload')!;
const DEFERRED = findSchedulableReport('deferred-revenue')!;

const knex = {} as never;

function user(overrides: Record<string, unknown> = {}) {
  return {
    user_id: 'user-1',
    tenant: TENANT,
    user_type: 'internal',
    is_inactive: false,
    ...overrides,
  } as never;
}

/** A subject nothing narrows: the common case for a tenant without bundles. */
function unnarrowed() {
  return { narrowed: false, permitsClient: vi.fn(async () => true) };
}

/** A client-restricted subject that may read exactly `allowed`. */
function narrowedTo(allowed: string[]) {
  return {
    narrowed: true,
    permitsClient: vi.fn(async (_db: unknown, _tenant: string, clientId: string) =>
      allowed.includes(clientId),
    ),
  };
}

beforeEach(() => {
  tenantDb.mockReturnValue({});
  hasPermissionMock.mockReset().mockResolvedValue(true);
  resolveReportClientScopeMock.mockReset().mockResolvedValue(unnarrowed());
  figuresMock.mockReset().mockResolvedValue('full');
});

describe('checkScheduledReportAccess', () => {
  const entitlement = { productCode: 'psa' as const, tier: 'pro' as const };

  it('admits an active internal user with the permission, product and tier', async () => {
    const result = await checkScheduledReportAccess(knex, {
      tenant: TENANT,
      user: user(),
      report: WORKLOAD,
      entitlement,
    });
    expect(result).toEqual({ ok: true });
    expect(hasPermissionMock).toHaveBeenCalledWith(expect.anything(), 'reports', 'read', knex);
  });

  it('refuses a client-portal user outright', async () => {
    const result = await checkScheduledReportAccess(knex, {
      tenant: TENANT,
      user: user({ user_type: 'client' }),
      report: WORKLOAD,
      entitlement,
    });
    expect(result).toMatchObject({ ok: false, reason: 'not_internal' });
    // The cheaper refusal short-circuits before any permission statement runs.
    expect(hasPermissionMock).not.toHaveBeenCalled();
  });

  it('refuses a deactivated user, which is how a schedule finds a gone owner', async () => {
    const result = await checkScheduledReportAccess(knex, {
      tenant: TENANT,
      user: user({ is_inactive: true }),
      report: WORKLOAD,
      entitlement,
    });
    expect(result).toMatchObject({ ok: false, reason: 'inactive' });
  });

  it('refuses a user without the report permission', async () => {
    hasPermissionMock.mockResolvedValue(false);
    const result = await checkScheduledReportAccess(knex, {
      tenant: TENANT,
      user: user(),
      report: DEFERRED,
      entitlement,
    });
    expect(result).toMatchObject({ ok: false, reason: 'missing_permission' });
  });

  it('refuses a report the tenant product does not carry', async () => {
    const result = await checkScheduledReportAccess(knex, {
      tenant: TENANT,
      user: user(),
      // Time utilization is PSA-only; algadesk does not carry it.
      report: findSchedulableReport('time-utilization')!,
      entitlement: { productCode: 'algadesk', tier: 'pro' },
    });
    expect(result).toMatchObject({ ok: false, reason: 'product_not_included' });
  });

  it('refuses a report above the tenant tier', async () => {
    const result = await checkScheduledReportAccess(knex, {
      tenant: TENANT,
      user: user(),
      report: findSchedulableReport('team-performance')!,
      entitlement: { productCode: 'psa', tier: 'essentials' },
    });
    expect(result).toMatchObject({ ok: false, reason: 'tier_not_included' });
  });

  it('refuses a tenant-wide report for a client-narrowed user', async () => {
    // Otherwise the mail would either leak other clients' rows or report on a
    // subset labelled as the whole workspace.
    resolveReportClientScopeMock.mockResolvedValue(narrowedTo(['client-a']));
    const result = await checkScheduledReportAccess(knex, {
      tenant: TENANT,
      user: user(),
      report: WORKLOAD,
      entitlement,
    });
    expect(result).toMatchObject({ ok: false, reason: 'client_narrowed_user' });
  });

  it('admits a per-client report for a client inside the user scope', async () => {
    const scope = narrowedTo(['client-a']);
    resolveReportClientScopeMock.mockResolvedValue(scope);
    const result = await checkScheduledReportAccess(knex, {
      tenant: TENANT,
      user: user(),
      report: { ...WORKLOAD, perClient: true },
      clientId: 'client-a',
      entitlement,
    });
    expect(result).toEqual({ ok: true });
    expect(scope.permitsClient).toHaveBeenCalledWith(knex, TENANT, 'client-a');
  });

  it('refuses a per-client report for a client outside the user scope', async () => {
    resolveReportClientScopeMock.mockResolvedValue(narrowedTo(['client-a']));
    const result = await checkScheduledReportAccess(knex, {
      tenant: TENANT,
      user: user(),
      report: { ...WORKLOAD, perClient: true },
      clientId: 'client-b',
      entitlement,
    });
    expect(result).toMatchObject({ ok: false, reason: 'client_not_in_scope' });
  });

  it('refuses a per-client report with no client at all', async () => {
    const result = await checkScheduledReportAccess(knex, {
      tenant: TENANT,
      user: user(),
      report: { ...WORKLOAD, perClient: true },
      clientId: null,
      entitlement,
    });
    expect(result).toMatchObject({ ok: false, reason: 'client_not_in_scope' });
  });
});

it('requires billing read for Deferred Revenue through the real hub assertion', async () => {
  hasPermissionMock.mockImplementation(async (_user, resource) => resource !== 'billing');
  expect(await checkScheduledReportAccess(knex, {
    tenant: TENANT, user: user(), report: DEFERRED,
    entitlement: { productCode: 'psa', tier: 'pro' },
  })).toMatchObject({ ok: false, reason: 'missing_permission' });
});

it('refuses another employee’s owner-rendered hours even when both may read reports', async () => {
  hasPermissionMock.mockImplementation(async (_user, resource) => resource === 'reports' || resource === 'time_entry');
  getUserWithRolesMock.mockResolvedValue(user({ user_id: 'owner' }));
  expect(await checkScheduledReportAccess(knex, {
    tenant: TENANT, user: user(), dataOwnerId: 'owner',
    report: findSchedulableReport('employee-utilization')!,
    entitlement: { productCode: 'psa', tier: 'pro' },
  })).toMatchObject({ ok: false, reason: 'missing_permission' });
});

it('allows an employee to receive their own roster report', async () => {
  hasPermissionMock.mockImplementation(async (_user, resource) => resource === 'reports' || resource === 'time_entry');
  expect(await checkScheduledReportAccess(knex, {
    tenant: TENANT, user: user(), dataOwnerId: 'user-1',
    report: findSchedulableReport('employee-utilization')!,
    entitlement: { productCode: 'psa', tier: 'pro' },
  })).toEqual({ ok: true });
});

it('refuses delivery when the reader has a ticket restriction and unrestricted client scope', async () => {
  resolveReportClientScopeMock.mockImplementation(async (_db, input) =>
    input.dataResources?.tickets?.includes('ticket') ? narrowedTo(['client-a']) : unnarrowed(),
  );
  expect(await checkScheduledReportAccess(knex, {
    tenant: TENANT, user: user(), report: WORKLOAD,
    entitlement: { productCode: 'psa', tier: 'pro' },
  })).toMatchObject({ ok: false, reason: 'client_narrowed_user' });
});

it('allows opening a per-client picker but still requires an authorized client to run', async () => {
  resolveReportClientScopeMock.mockResolvedValue(narrowedTo(['client-a']));
  const request = { tenant: TENANT, user: user(), report: findSchedulableReport('spend-by-billing-profile')!, entitlement: { productCode: 'psa' as const, tier: 'pro' as const } };
  expect(await checkScheduledReportAccess(knex, { ...request, selectingClient: true })).toEqual({ ok: true });
  expect(await checkScheduledReportAccess(knex, request)).toMatchObject({ ok: false, reason: 'client_not_in_scope' });
  expect(await checkScheduledReportAccess(knex, { ...request, clientId: 'client-b' })).toMatchObject({ ok: false });
});

describe('spend comparison prerequisites for owners and recipients', () => {
  const request = { tenant: TENANT, user: user(), clientId: 'client-a',
    report: findSchedulableReport('spend-by-billing-profile')!,
    entitlement: { productCode: 'psa' as const, tier: 'pro' as const } };
  it('requires billing read even with the report-specific grant', async () => {
    hasPermissionMock.mockImplementation(async (_user, resource) => resource !== 'billing');
    expect(await checkScheduledReportAccess(knex, request)).toMatchObject({ ok: false, reason: 'missing_permission' });
  });
  it('excludes a financial recipient who lost billing read since the schedule was saved', async () => {
    const { qualifyRecipients } = await import('./recipients');
    tenantDb.mockReturnValue({ table: () => ({ whereIn: () => ({
      select: async () => [{ user_id: 'manager', tenant: TENANT, user_type: 'internal', is_inactive: false, email: 'manager@example.test' }],
    }) }) });
    hasPermissionMock.mockImplementation(async (_user, resource) => resource !== 'billing');
    const result = await qualifyRecipients(knex, {
      ...request, dataOwnerId: 'owner', userIds: ['manager'], contactIds: [],
    });
    expect(result.users).toEqual([]);
    expect(result.refused).toMatchObject([{ id: 'manager', code: 'missing_permission' }]);
  });
  it.each([null, 0, 1, 2])('checks the client and active profile count (%s)', async count => {
    const query = {
      where: vi.fn().mockReturnThis(), first: async () => count === null ? undefined : {},
      limit: vi.fn().mockReturnThis(), select: async () => Array(count ?? 0).fill({}),
    };
    tenantDb.mockReturnValue({ table: () => query });
    expect(await checkScheduledReportAccess(knex, request)).toMatchObject({ ok: count === 2 });
    expect(tenantDb).toHaveBeenCalledWith(knex, TENANT);
    if (count !== null) expect(query.where).toHaveBeenCalledWith({ client_id: 'client-a', is_active: true });
  });
});

describe('a billing-restricted viewer, as schedule owner or recipient', () => {
  const entitlement = { productCode: 'psa' as const, tier: 'pro' as const };

  beforeEach(() => {
    // Narrowed only when `billing` is among the resources asked about.
    resolveReportClientScopeMock.mockImplementation(async (_knex, input: { resources?: string[] }) =>
      input.resources?.includes('billing') ? narrowedTo(['client-a']) : unnarrowed(),
    );
  });

  it.each(['profitability', 'deferred-revenue'])('refuses delivery of %s', async (reportId) => {
    const result = await checkScheduledReportAccess(knex, {
      tenant: TENANT, user: user(), report: findSchedulableReport(reportId)!, entitlement,
    });
    expect(result).toMatchObject({ ok: false, reason: 'client_narrowed_user' });
  });

  it('applies the same scope to the narrowed billing reports', async () => {
    expect(await checkScheduledReportAccess(knex, {
      tenant: TENANT, user: user(), report: findSchedulableReport('contract-reports')!, entitlement,
    })).toMatchObject({ ok: false, reason: 'client_narrowed_user' });
    expect(await checkScheduledReportAccess(knex, {
      tenant: TENANT, user: user(), report: findSchedulableReport('spend-by-billing-profile')!,
      clientId: 'client-b', entitlement,
    })).toMatchObject({ ok: false, reason: 'client_not_in_scope' });
  });

  it('leaves a report that shows no billing records alone', async () => {
    const result = await checkScheduledReportAccess(knex, {
      tenant: TENANT, user: user(), report: WORKLOAD, entitlement,
    });
    expect(result).toEqual({ ok: true });
  });
});

describe('hidden billing fields on the profitability report', () => {
  type Figures = 'full' | 'cost-hidden' | 'refused';
  const check = (viewer: Figures, owner: Figures, dataOwnerId: string | undefined = 'owner') => {
    figuresMock.mockImplementation(async (_knex, input: { user: { user_id: string } }) =>
      input.user.user_id === 'owner' ? owner : viewer);
    getUserWithRolesMock.mockResolvedValue(user({ user_id: 'owner' }));
    return checkScheduledReportAccess(knex, {
      tenant: TENANT, user: user(), dataOwnerId, report: findSchedulableReport('profitability')!,
      entitlement: { productCode: 'psa', tier: 'pro' },
    });
  };
  const refusal = { ok: false, reason: 'missing_permission' };

  it.each([
    ['full', 'full'], ['full', 'cost-hidden'], ['full', 'refused'],
    ['cost-hidden', 'cost-hidden'], ['cost-hidden', 'refused'],
  ] as const)('admits a %s user to a %s owner’s file', async (viewer, owner) => {
    expect(await check(viewer, owner)).toEqual({ ok: true });
  });

  it.each([
    ['cost-hidden', 'full'],
    ['refused', 'full'], ['refused', 'cost-hidden'], ['refused', 'refused'],
  ] as const)('refuses a %s user a %s owner’s file', async (viewer, owner) => {
    expect(await check(viewer, owner)).toMatchObject(refusal);
  });

  it('judges an owner by their own rules alone', async () => {
    expect(await check('cost-hidden', 'full', 'user-1')).toEqual({ ok: true });
    expect(await check('refused', 'full', 'user-1')).toMatchObject(refusal);
  });

  it('refuses a restricted user when the owner no longer exists', async () => {
    figuresMock.mockResolvedValue('cost-hidden');
    getUserWithRolesMock.mockResolvedValue(null);
    expect(await checkScheduledReportAccess(knex, {
      tenant: TENANT, user: user(), dataOwnerId: 'gone', report: findSchedulableReport('profitability')!,
      entitlement: { productCode: 'psa', tier: 'pro' },
    })).toMatchObject(refusal);
  });

  it('only opts profitability into allowBillingFieldRedaction, refusing non-profitability billing schedules', async () => {
    // Models a billing:read hide_sensitive_fields (templateKey: 'own') rule:
    // unnarrowed only when allowBillingFieldRedaction is true.
    resolveReportClientScopeMock.mockImplementation(
      async (_knex, input: { resources?: string[]; allowBillingFieldRedaction?: boolean }) =>
        input.resources?.includes('billing') && !input.allowBillingFieldRedaction
          ? narrowedTo(['client-a'])
          : unnarrowed(),
    );
    figuresMock.mockResolvedValue('cost-hidden');

    for (const reportId of ['deferred-revenue', 'contract-reports'] as const) {
      expect(await checkScheduledReportAccess(knex, {
        tenant: TENANT,
        user: user(),
        report: findSchedulableReport(reportId)!,
        entitlement: { productCode: 'psa', tier: 'pro' },
      })).toMatchObject({ ok: false, reason: 'client_narrowed_user' });
      expect(resolveReportClientScopeMock).toHaveBeenLastCalledWith(
        knex,
        expect.objectContaining({ allowBillingFieldRedaction: false }),
      );
    }

    expect(await checkScheduledReportAccess(knex, {
      tenant: TENANT,
      user: user(),
      dataOwnerId: 'user-1',
      report: findSchedulableReport('profitability')!,
      entitlement: { productCode: 'psa', tier: 'pro' },
    })).toEqual({ ok: true });
    expect(resolveReportClientScopeMock).toHaveBeenLastCalledWith(
      knex,
      expect.objectContaining({ allowBillingFieldRedaction: true }),
    );
  });
});
