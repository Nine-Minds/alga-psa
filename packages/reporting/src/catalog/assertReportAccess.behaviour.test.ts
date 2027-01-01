// @vitest-environment node

import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { IUserWithRoles } from '@alga-psa/types';

/**
 * The gate, executed.
 *
 * `reportEnforcement.contract.test.ts` proves every action *calls* this; these tests run the refusal paths
 * themselves — a portal user, a tenant below the tier floor, a role missing a permission, and a
 * client-restricted viewer asking for a report that cannot be limited to clients — so a regression that
 * makes one of them fall through is a failure rather than a grep that still matches.
 */

const hasPermissionMock = vi.fn();
const resolveTenantTierMock = vi.fn();
const loadProductPrincipalMock = vi.fn();
const resolveReportClientScopeMock = vi.fn();
const teamMemberRows = vi.fn<() => Promise<{ user_id: string }[]>>();
const reportsToIds = vi.fn<() => Promise<string[]>>();

vi.mock('@alga-psa/auth', () => ({ hasPermission: hasPermissionMock }));
vi.mock('@alga-psa/authorization/rbac', () => ({ hasPermission: hasPermissionMock }));
// The two tables the managed-roster half of `resolveRosterScope` reads.
vi.mock('@alga-psa/db', () => ({
  tenantDb: () => ({
    table: () => {
      const builder = {
        where: () => builder,
        select: () => teamMemberRows(),
      };
      return builder;
    },
    tenantJoin: (query: unknown) => query,
  }),
  User: { getReportsToSubordinateIds: () => reportsToIds() },
}));
vi.mock('@alga-psa/core/features', () => ({ isEnterprise: true }));
vi.mock('@alga-psa/licensing', () => ({ resolveTenantTier: resolveTenantTierMock }));
vi.mock('@shared/services/productPrincipal', () => ({ loadProductPrincipal: loadProductPrincipalMock }));
vi.mock('../lib/reports/clientScope/reportClientScope', () => ({
  resolveReportClientScope: resolveReportClientScopeMock,
}));

const { assertReportAccess, reportAccessRefusal, resolveRosterScope } = await import('./assertReportAccess');
const { REPORT_CATALOG, INVENTORY_HAS_NO_PLAN_FLOOR, isUnrestrictedOnly } = await import('./reportCatalog');
const { resolveReportAccessSubject } = await import('./resolveReportSubject');
const { reportRefusalFor } = await import('./reportAccess');
const { ClientScopeRefusedError } = await import('../lib/reports/clientScope/refusal');
const { describeClientScopeRefusal } = await import('../lib/reports/clientScope/refusal');

const TENANT = 'tenant-1';
const knex = {} as never;

function user(overrides: Partial<IUserWithRoles> = {}): IUserWithRoles {
  return { user_id: 'user-1', tenant: TENANT, user_type: 'internal', ...overrides } as IUserWithRoles;
}

/** Every entry declares `psa`, so one product answer covers the whole catalog. */
function allowEverything() {
  hasPermissionMock.mockResolvedValue(true);
  resolveTenantTierMock.mockResolvedValue('pro');
  loadProductPrincipalMock.mockResolvedValue({ rawProductCode: 'psa' });
  resolveReportClientScopeMock.mockResolvedValue({ narrowed: false });
}

async function refusalOf(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
    return null;
  } catch (error) {
    return error;
  }
}

beforeEach(() => {
  hasPermissionMock.mockReset();
  resolveTenantTierMock.mockReset();
  loadProductPrincipalMock.mockReset();
  resolveReportClientScopeMock.mockReset();
  allowEverything();
});

describe('assertReportAccess: a client-portal session', () => {
  it.each(REPORT_CATALOG.map((entry) => entry.id))(
    'refuses %s even when the role holds every report permission',
    async (reportId) => {
      const error = await refusalOf(
        assertReportAccess(user({ user_type: 'client' }), TENANT, reportId, knex),
      );

      expect((error as Error).message).toContain('internal users only');
      // Refused before the permission check runs: holding the permission must not matter.
      expect(hasPermissionMock).not.toHaveBeenCalled();
      expect((error as { messageKey?: string }).messageKey).toBe(
        'msp/reports:errors.report.access.internalOnly',
      );
    },
  );

  it('answers the portal session with a localisable payload rather than a thrown string', async () => {
    const refusal = await reportAccessRefusal(user({ user_type: 'client' }), TENANT, 'sla', knex);

    // withAuth rewrites `messageKey` into the caller's language on the way out; a bare message could not be.
    expect(refusal).toMatchObject({ messageKey: 'msp/reports:errors.report.access.internalOnly' });
  });
});

describe('assertReportAccess: the tier floor', () => {
  it('refuses a pro report on a solo tenant', async () => {
    resolveTenantTierMock.mockResolvedValue('solo');

    const error = await refusalOf(assertReportAccess(user(), TENANT, 'team-performance', knex));

    expect((error as { messageKey?: string }).messageKey).toBe(
      'msp/reports:errors.report.access.planRequired',
    );
  });

  it('still allows a solo report on a solo tenant', async () => {
    resolveTenantTierMock.mockResolvedValue('solo');

    await expect(assertReportAccess(user(), TENANT, 'ticket-workload', knex)).resolves.toMatchObject({
      id: 'ticket-workload',
    });
  });

  it('trusts a tier the caller already resolved instead of probing again', async () => {
    await expect(
      assertReportAccess(user(), TENANT, 'team-performance', knex, { tier: 'solo' }),
    ).rejects.toThrow(/plan or higher/);
    expect(resolveTenantTierMock).not.toHaveBeenCalled();
  });

  /**
   * Every floor in the catalog, enforced here rather than trusted from the UI: a report must not be
   * openable by calling its action or typing its URL on a tenant whose plan does not include it. Driven
   * off the catalog so a report added with a floor cannot skip this.
   */
  it.each(REPORT_CATALOG.filter((entry) => entry.minimumTier === 'pro').map((entry) => entry.id))(
    'refuses %s on a tenant below its floor',
    async (reportId) => {
      resolveTenantTierMock.mockResolvedValue('essentials');

      const error = await refusalOf(assertReportAccess(user(), TENANT, reportId, knex));

      expect((error as { messageKey?: string }).messageKey).toBe(
        'msp/reports:errors.report.access.planRequired',
      );
    },
  );

  it.each(INVENTORY_HAS_NO_PLAN_FLOOR)('allows %s on the lowest tier, as inventory has no floor', async (reportId) => {
    resolveTenantTierMock.mockResolvedValue('essentials');
    // The unrestricted-only inventory reports still need an unnarrowed subject; `allowEverything` gives one.
    await expect(assertReportAccess(user(), TENANT, reportId, knex)).resolves.toMatchObject({ id: reportId });
  });
});

describe('assertReportAccess: permissions and product', () => {
  it('refuses when one of the required permissions is missing', async () => {
    // Deferred revenue needs reports:read AND billing:read.
    hasPermissionMock.mockImplementation(async (_u, resource: string) => resource !== 'billing');

    const error = await refusalOf(assertReportAccess(user(), TENANT, 'deferred-revenue', knex));

    expect((error as Error).message).toContain('Cannot read billing');
    expect((error as { messageKey?: string }).messageKey).toBe(
      'msp/reports:errors.report.access.notPermitted',
    );
  });

  it('refuses a psa-only report on an algadesk tenant', async () => {
    loadProductPrincipalMock.mockResolvedValue({ rawProductCode: 'algadesk' });

    const error = await refusalOf(assertReportAccess(user(), TENANT, 'profitability', knex));

    expect((error as { messageKey?: string }).messageKey).toBe(
      'msp/reports:errors.report.access.productUnavailable',
    );
  });

  it('refuses an unknown id the same way as a forbidden one — no key that names it', async () => {
    const error = await refusalOf(assertReportAccess(user(), TENANT, 'no-such-report' as never, knex));

    expect((error as { messageKey?: string }).messageKey).toBe(
      'msp/reports:errors.report.access.notPermitted',
    );
  });
});

describe('assertReportAccess: a client-restricted viewer', () => {
  beforeEach(() => {
    resolveReportClientScopeMock.mockResolvedValue({ narrowed: true });
  });

  const unrestrictedOnly = REPORT_CATALOG.filter(isUnrestrictedOnly);
  const narrowed = REPORT_CATALOG.filter((entry) => !isUnrestrictedOnly(entry));

  it('covers both halves of the catalog, so neither list can quietly empty', () => {
    expect(unrestrictedOnly.length).toBeGreaterThan(0);
    expect(narrowed.length).toBeGreaterThan(0);
  });

  it.each(unrestrictedOnly.map((entry) => [entry.id, entry.clientScope] as const))(
    'refuses %s with its catalogued reason',
    async (reportId, clientScope) => {
      const error = await refusalOf(assertReportAccess(user(), TENANT, reportId, knex));

      expect(error).toBeInstanceOf(ClientScopeRefusedError);
      const { refusal } = error as InstanceType<typeof ClientScopeRefusedError>;
      expect(refusal.code).toBe((clientScope as { reason: string }).reason);
      expect(refusal.reportId).toBe(reportId);

      // The sentence must come out whole: a code whose copy names a table has to be given one.
      const { message } = describeClientScopeRefusal(refusal);
      expect(message).not.toMatch(/\{\{table\}\}/);
      expect(message).not.toMatch(/reads , which/);
    },
  );

  it.each(narrowed.map((entry) => entry.id))('lets %s through, narrowed rather than refused', async (reportId) => {
    await expect(assertReportAccess(user(), TENANT, reportId, knex)).resolves.toMatchObject({
      clientScope: 'narrowed',
    });
  });

  it('does not probe the client scope for a report that narrows', async () => {
    await assertReportAccess(user(), TENANT, 'ticket-aging', knex);
    expect(resolveReportClientScopeMock).not.toHaveBeenCalled();
  });
});

describe('a billing-restricted viewer: the hub list and the server refusal', () => {
  beforeEach(() => {
    // Narrowed only when `billing` is among the resources asked about.
    resolveReportClientScopeMock.mockImplementation(async (_knex, input: { resources?: string[] }) => ({
      narrowed: Boolean(input.resources?.includes('billing')),
    }));
  });

  it.each(REPORT_CATALOG.map((entry) => [entry.id, entry] as const))('agree on %s', async (reportId, entry) => {
    const subject = await resolveReportAccessSubject(user(), TENANT, knex, 'psa');
    const error = await refusalOf(assertReportAccess(user(), TENANT, reportId, knex));

    expect(reportRefusalFor(entry, subject) === 'client_scope').toBe(error instanceof ClientScopeRefusedError);
    expect(error instanceof ClientScopeRefusedError).toBe(
      reportId === 'profitability' || reportId === 'deferred-revenue',
    );
  });
});

describe('resolveRosterScope', () => {
  /** `time_sheet` grants only; anything else is denied, so each case names exactly what it holds. */
  function holding(...granted: string[]) {
    hasPermissionMock.mockImplementation(async (_user, resource, action) =>
      granted.includes(`${resource}:${action}`),
    );
  }

  beforeEach(() => {
    teamMemberRows.mockReset().mockResolvedValue([]);
    reportsToIds.mockReset().mockResolvedValue([]);
  });

  it('shows the whole roster to a tenant-wide approver (approve + read_all)', async () => {
    holding('time_sheet:approve', 'time_sheet:read_all');

    await expect(resolveRosterScope(user(), knex)).resolves.toEqual({ scope: 'all', userIds: null });
    expect(hasPermissionMock).toHaveBeenCalledWith(expect.anything(), 'time_sheet', 'approve', knex);
    expect(hasPermissionMock).toHaveBeenCalledWith(expect.anything(), 'time_sheet', 'read_all', knex);
  });

  it('shows a team approver the people they manage, plus themselves', async () => {
    holding('time_sheet:approve');
    teamMemberRows.mockResolvedValue([{ user_id: 'tech-a' }, { user_id: 'tech-b' }]);
    reportsToIds.mockResolvedValue(['tech-b', 'tech-c']);

    const scope = await resolveRosterScope(user(), knex);
    // Narrower than the tenant and wider than the caller, which the pane has to mark as such.
    expect(scope.scope).toBe('managed');
    expect([...(scope.userIds ?? [])].sort()).toEqual(['tech-a', 'tech-b', 'tech-c', 'user-1']);
  });

  it('narrows an approver who manages nobody to their own rows', async () => {
    holding('time_sheet:approve');

    await expect(resolveRosterScope(user(), knex)).resolves.toEqual({
      scope: 'self',
      userIds: ['user-1'],
    });
  });

  it('narrows a technician holding read_all but not approve to their own rows', async () => {
    // The default PSA grants hand `time_sheet:read_all` to Technician and withhold it from Manager, so
    // read_all on its own is the wrong predicate: it only ever widens `approve` from the managed team
    // to the tenant, which is how timesheet approval reads it too.
    holding('time_sheet:read_all', 'reports:read');

    await expect(resolveRosterScope(user(), knex)).resolves.toEqual({
      scope: 'self',
      userIds: ['user-1'],
    });
    // No point asking the roster tables: the caller is not an approver of anyone.
    expect(teamMemberRows).not.toHaveBeenCalled();
    expect(reportsToIds).not.toHaveBeenCalled();
  });
});
