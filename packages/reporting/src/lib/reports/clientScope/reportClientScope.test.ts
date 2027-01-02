import { beforeEach, describe, expect, it, vi } from 'vitest';
import knex from 'knex';

/**
 * Several resources, one scope: the answers are ANDed. The kernel is stubbed so each resource admits a
 * known set of clients; what is under test is how those answers are combined.
 */

const allowed = vi.hoisted(() => new Map<string, string[] | null>());
const bundleRulesByResource = vi.hoisted(() => new Map<string, unknown[]>());
const probeCaches = vi.hoisted(() => new Set<unknown>());

vi.mock('@alga-psa/authorization/subject', () => ({
  probeTenantAuthorizationScope: async (_conn: unknown, _tenant: string, requestCache: unknown) => {
    probeCaches.add(requestCache);
    return { hasPublishedBundleAssignments: true };
  },
}));
vi.mock('@alga-psa/authorization/clientReadScope', async () => {
  const actual = await vi.importActual<typeof import('@alga-psa/authorization/clientReadScope')>(
    '@alga-psa/authorization/clientReadScope',
  );
  return {
    ...actual,
    resolveClientReadScope: async (_conn: unknown, input: { resourceType: string; requestCache: unknown }) => {
      probeCaches.add(input.requestCache);
      const clients = allowed.get(input.resourceType);
      return clients
        ? {
            narrowed: true,
            subject: { userId: 'user-1' },
            applyWith: (builder: any, adapter: { clientColumn: string }) => builder.whereIn(adapter.clientColumn, clients),
          }
        : { narrowed: false, subject: null };
    },
  };
});
vi.mock('@alga-psa/authorization/readScope', () => ({
  resolveNarrowedReadScope: async (_conn: unknown, input: { resourceType: string; requestCache: unknown }) => {
    probeCaches.add(input.requestCache);
    const clients = allowed.get(input.resourceType);
    const bundleRules = bundleRulesByResource.get(input.resourceType);
    if (!clients && !bundleRules) return null;
    return {
      subject: { userId: 'user-1', tenantId: 'tenant-1', roles: [], permissions: [] },
      bundleRules: bundleRules ?? [],
      clients: clients ?? [],
    };
  },
  applyReadScope: (builder: any, scope: { clients: string[] }, options: { adapter: { clientColumn: string } }) =>
    builder.whereIn(options.adapter.clientColumn, scope.clients),
}));

const { resolveReportClientScope } = await import('./reportClientScope');

const pg = knex({ client: 'pg' });
const conn = {} as never;
const input = { tenant: 'tenant-1', user: { user_id: 'user-1' } as never, dataResources: { tickets: ['client'] as const } };
const both = { ...input, dataResources: { tickets: ['client', 'billing'] as const } };

const bindingsOf = (apply: (builder: any) => void) => {
  const builder = pg.queryBuilder().from('tickets as t');
  apply(builder);
  return builder.toSQL().bindings;
};

beforeEach(() => {
  allowed.clear();
  bundleRulesByResource.clear();
  probeCaches.clear();
});

describe('resolveReportClientScope over several resources', () => {
  beforeEach(() => {
    allowed.set('client', ['client-a']);
    allowed.set('billing', ['client-b']);
  });

  it('applies every narrowing resource to anchors and tables', async () => {
    const scope = await resolveReportClientScope(conn, both);

    expect(scope.narrowed).toBe(true);
    expect(bindingsOf((b) => scope.narrowAnchors(b, [{ table: 'tickets', alias: 't' }]))).toEqual([
      'client-a',
      'client-b',
    ]);
    expect(bindingsOf((b) => scope.narrowTable(b, 'tickets as t'))).toEqual(['client-a', 'client-b']);
    expect(probeCaches.size).toBe(1);
  });

  it('asks only about `client` unless told otherwise', async () => {
    const scope = await resolveReportClientScope(conn, input);

    expect(bindingsOf((b) => scope.narrowTable(b, 'tickets as t'))).toEqual(['client-a']);
  });

  it('is narrowed when only one resource narrows', async () => {
    allowed.delete('client');
    const scope = await resolveReportClientScope(conn, both);

    expect(scope.narrowed).toBe(true);
    expect(bindingsOf((b) => scope.narrowTable(b, 'tickets as t'))).toEqual(['client-b']);
  });

  it('is unnarrowed when no resource narrows', async () => {
    allowed.clear();

    expect((await resolveReportClientScope(conn, both)).narrowed).toBe(false);
  });
});

describe('billing hide_sensitive_fields exemption (allowBillingFieldRedaction)', () => {
  const hideMarginOwnRule = {
    bundleId: 'bundle-1',
    bundleName: 'Hide margin',
    revisionId: 'rev-1',
    resource: 'billing',
    action: 'read',
    templateKey: 'own',
    constraintKey: 'hide_sensitive_fields',
    redactedFields: ['margin'],
  };

  it('keeps narrowed true by default for a billing hide_sensitive_fields (own) rule', async () => {
    bundleRulesByResource.set('billing', [hideMarginOwnRule]);

    const scope = await resolveReportClientScope(conn, {
      tenant: 'tenant-1',
      user: { user_id: 'user-1' } as never,
      resources: ['client', 'billing'],
      dataResources: { invoices: ['client', 'billing'] },
    });

    expect(scope.narrowed).toBe(true);
  });

  it('clears narrowed only when allowBillingFieldRedaction is explicitly enabled', async () => {
    bundleRulesByResource.set('billing', [hideMarginOwnRule]);

    const scope = await resolveReportClientScope(conn, {
      tenant: 'tenant-1',
      user: { user_id: 'user-1' } as never,
      resources: ['client', 'billing'],
      dataResources: { invoices: ['billing'] },
      allowBillingFieldRedaction: true,
    });

    expect(scope.narrowed).toBe(false);
  });

  it('still keeps narrowed true when the billing rule also limits clients even with allowBillingFieldRedaction', async () => {
    bundleRulesByResource.set('billing', [
      { ...hideMarginOwnRule, templateKey: 'selected_clients' },
    ]);

    const scope = await resolveReportClientScope(conn, {
      tenant: 'tenant-1',
      user: { user_id: 'user-1' } as never,
      resources: ['client', 'billing'],
      dataResources: { invoices: ['billing'] },
      allowBillingFieldRedaction: true,
    });

    expect(scope.narrowed).toBe(true);
  });

  it('applies billing client scope for cost/margin-only redaction while still failing closed on non-cost billing fields', async () => {
    allowed.set('billing', ['client-a']);
    bundleRulesByResource.set('billing', [
      { ...hideMarginOwnRule, templateKey: 'client_portfolio', redactedFields: ['internal_cost', 'margin'] },
    ]);

    const costOnlyScope = await resolveReportClientScope(conn, {
      tenant: 'tenant-1',
      user: { user_id: 'user-1' } as never,
      dataResources: { invoices: ['billing'] },
    });
    const costOnlyBuilder = pg.queryBuilder().from('invoices as i');
    costOnlyScope.narrowTable(costOnlyBuilder, 'invoices as i');
    expect(costOnlyBuilder.toSQL().sql).not.toContain('1 = 0');
    expect(costOnlyBuilder.toSQL().bindings).toEqual(['client-a']);

    bundleRulesByResource.set('billing', [
      { ...hideMarginOwnRule, templateKey: 'client_portfolio', redactedFields: ['total_amount'] },
    ]);

    const nonCostScope = await resolveReportClientScope(conn, {
      tenant: 'tenant-1',
      user: { user_id: 'user-1' } as never,
      dataResources: { invoices: ['billing'] },
    });
    const nonCostBuilder = pg.queryBuilder().from('invoices as i');
    nonCostScope.narrowTable(nonCostBuilder, 'invoices as i');
    expect(nonCostBuilder.toSQL().sql).toContain('1 = 0');
    expect(nonCostBuilder.toSQL().bindings).toEqual([]);
  });
});
