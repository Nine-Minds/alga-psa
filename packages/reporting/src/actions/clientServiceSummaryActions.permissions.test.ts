/**
 * Access gates on the MSP client service summary.
 *
 * The data core is exercised against a real database in
 * server/src/test/integration/clientServiceSummary.integration.test.ts; this
 * suite is only about who may ask and which sections they get back, which is
 * the part a refactor is most likely to quietly widen.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { TIER_FEATURES } from '@alga-psa/types';

let limitedResource: string | undefined;
vi.mock('@alga-psa/authorization/readScope', () => ({
  resolveNarrowedReadScope: async (_conn: unknown, { resourceType }: { resourceType: string }) =>
    resourceType === limitedResource ? { bundleRules: [] } : null,
}));

let currentUser: any;
let granted: Set<string>;
let tierAllowed: boolean;
let clientInScope: boolean;
let psaTenant: boolean;
let buildCalls: any[];

const BUILD_RESULT = { marker: 'summary' } as any;

vi.mock('@alga-psa/core/features', () => ({ isEnterprise: false }));
vi.mock('@shared/services/productPrincipal', () => ({
  loadProductPrincipal: async () => ({ rawProductCode: psaTenant ? 'psa' : 'algadesk' }),
}));

vi.mock('@alga-psa/auth', () => ({
  withAuth: (action: any) => async (...args: any[]) =>
    action(currentUser, { tenant: currentUser.tenant }, ...args),
  hasPermission: async (_user: any, resource: string, action: string) =>
    granted.has(`${resource}:${action}`),
}));

vi.mock('@alga-psa/db', () => ({
  createTenantKnex: async () => ({ knex: {} as any, tenant: currentUser.tenant }),
  resolveEffectiveTimeZone: async () => 'UTC',
  localDateForInstant: () => ({ toString: () => '2026-12-31' }),
  tenantDb: () => ({ table: () => ({ where: () => ({ select: () => ({ first: async () => null }) }) }) }),
}));

vi.mock('@alga-psa/licensing', () => ({
  assertTenantTierAccess: async (_tenant: string, feature: string) => {
    if (!tierAllowed) {
      const error: any = new Error('This feature requires the Professional plan or higher.');
      error.name = 'TierAccessError';
      error.feature = feature;
      throw error;
    }
  },
}));

vi.mock('@shared/services/productAccessGuard', () => ({
  assertPsaOnlyTenantAccess: async () => {
    if (!psaTenant) throw new Error('Product access denied');
  },
  ProductAccessError: class ProductAccessError extends Error {},
}));

vi.mock('./report-actions/clientServiceSummary', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./report-actions/clientServiceSummary')>();
  return {
    ...actual,
    buildClientServiceSummary: async (...args: any[]) => {
      buildCalls.push(args);
      return BUILD_RESULT;
    },
  };
});

vi.mock('../lib/reports/clientScope/reportClientScope', () => ({
  resolveReportClientScope: async () => ({
    narrowed: !clientInScope,
    narrowAnchors: () => undefined,
    narrowTable: () => ({ ok: true, value: true }),
    permitsClient: async () => clientInScope,
  }),
}));

function sectionsOf(): string[] {
  return buildCalls.at(-1)?.[5]?.sections ?? [];
}

function omittedOf(): Array<{ section: string; reason: string }> {
  return buildCalls.at(-1)?.[5]?.omitted ?? [];
}

describe('getClientServiceSummaryReport access gates', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.resetModules();
    currentUser = { user_id: 'msp-user-1', user_type: 'internal', tenant: 'tenant-1', roles: [] };
    granted = new Set(['reports:read', 'client:read', 'ticket:read', 'billing:read', 'project:read']);
    tierAllowed = true;
    limitedResource = undefined;
    clientInScope = true;
    psaTenant = true;
    buildCalls = [];
  });

  it('builds every section for a fully permitted internal user', async () => {
    const { getClientServiceSummaryReport } = await import('./clientServiceSummaryActions');

    const result = await getClientServiceSummaryReport('client-a', 30);

    expect(result).toBe(BUILD_RESULT);
    expect(sectionsOf()).toEqual(['tickets', 'sla', 'hours', 'buckets', 'projects', 'csat']);
    expect(omittedOf()).toEqual([]);
    // MSP staff get the handing-to-client detail; the portal never does.
    expect(buildCalls.at(-1)?.[5]?.detail).toBe(true);
  });

  it.each([
    ['ticket', ['tickets', 'sla', 'csat']],
    ['project', ['projects']],
    ['time_entry', ['hours', 'buckets', 'projects']],
  ] as const)('omits client-wide data for a narrowed %s read', async (resource, sections) => {
    limitedResource = resource;
    const { getClientServiceSummaryReport } = await import('./clientServiceSummaryActions');
    await getClientServiceSummaryReport('client-a', 30);
    expect(omittedOf()).toEqual(sections.map(section => ({ section, reason: 'scope' })));
    for (const section of sections) expect(sectionsOf()).not.toContain(section);
  });

  it('refuses a portal user outright, whatever their role holds', async () => {
    currentUser = { user_id: 'portal-user-1', user_type: 'client', tenant: 'tenant-1', roles: [] };
    // A portal role that somehow held every MSP permission still gets nothing.
    const { getClientServiceSummaryReport } = await import('./clientServiceSummaryActions');

    const result: any = await getClientServiceSummaryReport('client-a', 30);

    expect(result.permissionError).toContain('internal users only');
    expect(buildCalls).toHaveLength(0);
  });

  it('refuses without reports:read', async () => {
    granted.delete('reports:read');
    const { getClientServiceSummaryReport } = await import('./clientServiceSummaryActions');

    const result: any = await getClientServiceSummaryReport('client-a', 30);

    expect(result.permissionError).toContain('Cannot read reports');
    expect(buildCalls).toHaveLength(0);
  });

  it('refuses without client:read', async () => {
    granted.delete('client:read');
    const { getClientServiceSummaryReport } = await import('./clientServiceSummaryActions');

    const result: any = await getClientServiceSummaryReport('client-a', 30);

    expect(result.permissionError).toContain('Cannot read clients');
    expect(buildCalls).toHaveLength(0);
  });

  it('refuses a client outside a portfolio-restricted user’s scope', async () => {
    clientInScope = false;
    const { getClientServiceSummaryReport } = await import('./clientServiceSummaryActions');

    const result: any = await getClientServiceSummaryReport('client-b', 30);

    expect(result.permissionError).toBe('You do not have access to this client.');
    expect(buildCalls).toHaveLength(0);
  });

  it('refuses a tenant below the feature tier, saying which plan it needs', async () => {
    tierAllowed = false;
    const { getClientServiceSummaryReport } = await import('./clientServiceSummaryActions');

    const result: any = await getClientServiceSummaryReport('client-a', 30);

    expect(result).toEqual({
      actionError: 'This report requires the Pro plan or higher.',
      messageKey: 'msp/reports:errors.report.tierRequired',
      messageParams: { tierLabel: 'Pro' },
    });
    expect(buildCalls).toHaveLength(0);
    expect(TIER_FEATURES.CLIENT_SERVICE_SUMMARY).toBe('CLIENT_SERVICE_SUMMARY');
  });

  it('omits tickets and SLA, with a reason, when ticket:read is missing', async () => {
    granted.delete('ticket:read');
    const { getClientServiceSummaryReport } = await import('./clientServiceSummaryActions');

    await getClientServiceSummaryReport('client-a', 30);

    expect(sectionsOf()).toEqual(['hours', 'buckets', 'projects']);
    expect(omittedOf()).toEqual([
      { section: 'tickets', reason: 'permission' },
      { section: 'sla', reason: 'permission' },
      { section: 'csat', reason: 'permission' },
    ]);
  });

  it('omits hours and buckets when billing:read is missing', async () => {
    granted.delete('billing:read');
    const { getClientServiceSummaryReport } = await import('./clientServiceSummaryActions');

    await getClientServiceSummaryReport('client-a', 30);

    expect(sectionsOf()).toEqual(['tickets', 'sla', 'projects', 'csat']);
    expect(omittedOf()).toEqual([
      { section: 'hours', reason: 'permission' },
      { section: 'buckets', reason: 'permission' },
    ]);
  });

  it('omits projects when project:read is missing', async () => {
    granted.delete('project:read');
    const { getClientServiceSummaryReport } = await import('./clientServiceSummaryActions');

    await getClientServiceSummaryReport('client-a', 30);

    expect(sectionsOf()).toEqual(['tickets', 'sla', 'hours', 'buckets', 'csat']);
    expect(omittedOf()).toEqual([{ section: 'projects', reason: 'permission' }]);
  });

  it('refuses a product outside the report catalog', async () => {
    psaTenant = false;
    const { getClientServiceSummaryReport } = await import('./clientServiceSummaryActions');

    const result: any = await getClientServiceSummaryReport('client-a', 30);
    expect(result.permissionError).toBeTruthy();
    expect(buildCalls).toHaveLength(0);
  });

  it('requires a client id', async () => {
    const { getClientServiceSummaryReport } = await import('./clientServiceSummaryActions');

    const result: any = await getClientServiceSummaryReport('', 30);

    expect(result.actionError).toContain('A client is required');
    expect(result.messageKey).toBe('msp/reports:reportsPage.serviceSummary.pickClient');
    expect(buildCalls).toHaveLength(0);
  });
});

describe('hasClientServiceSummaryAccess probe', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.resetModules();
    currentUser = { user_id: 'msp-user-1', user_type: 'internal', tenant: 'tenant-1', roles: [] };
    granted = new Set(['reports:read', 'client:read']);
    tierAllowed = true;
    limitedResource = undefined;
    clientInScope = true;
    psaTenant = true;
    buildCalls = [];
  });

  it('is true for a permitted internal user on an in-scope client', async () => {
    const { hasClientServiceSummaryAccess } = await import('./clientServiceSummaryActions');
    await expect(hasClientServiceSummaryAccess('client-a')).resolves.toBe(true);
  });

  it('is false for a client outside the viewer’s scope', async () => {
    clientInScope = false;
    const { hasClientServiceSummaryAccess } = await import('./clientServiceSummaryActions');
    await expect(hasClientServiceSummaryAccess('client-b')).resolves.toBe(false);
  });

  it('is false for a portal user, below tier, or without reports:read', async () => {
    const { hasClientServiceSummaryAccess } = await import('./clientServiceSummaryActions');

    currentUser = { ...currentUser, user_type: 'client' };
    await expect(hasClientServiceSummaryAccess('client-a')).resolves.toBe(false);

    currentUser = { ...currentUser, user_type: 'internal' };
    tierAllowed = false;
    await expect(hasClientServiceSummaryAccess('client-a')).resolves.toBe(false);

    tierAllowed = true;
    granted.delete('reports:read');
    await expect(hasClientServiceSummaryAccess('client-a')).resolves.toBe(false);
  });
});
