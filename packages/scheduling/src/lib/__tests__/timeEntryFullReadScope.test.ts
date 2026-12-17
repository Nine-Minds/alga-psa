/**
 * T012 (F013, F005):
 * Unit tests for `resolveFullTimeEntryReadScope`:
 *  - Zero-query fast path when a tenant has no published assignments (and no built-in resolver subjects).
 *  - Unsupported constraints fail closed (`1 = 0`) without emitting a partial predicate, and expose `sqlSupported: false`.
 *  - `managed`, `own`, and client-scope rules compose with AND semantics (in SQL and per-row `authorizeRecord`).
 *  - `hide_sensitive_fields` redacts configured fields via `projectRow`/`projectRows` and `isFieldHidden`.
 *  - `apiKeyId` is propagated to `resolveAuthorizationSubject`.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import knexLib from 'knex';

const mocks = vi.hoisted(() => ({
  probeTenantAuthorizationScope: vi.fn(),
  resolveAuthorizationSubject: vi.fn(),
  resolveBundleNarrowingRulesForEvaluation: vi.fn(),
  resolveClient: vi.fn(),
}));

vi.mock('@alga-psa/authorization/subject/tenantScope', () => ({
  probeTenantAuthorizationScope: (...args: any[]) => mocks.probeTenantAuthorizationScope(...args),
}));

vi.mock('@alga-psa/authorization/subject/resolver', () => ({
  resolveAuthorizationSubject: (...args: any[]) => mocks.resolveAuthorizationSubject(...args),
}));

vi.mock('@alga-psa/authorization/bundles/service', () => ({
  resolveBundleNarrowingRulesForEvaluation: (...args: any[]) =>
    mocks.resolveBundleNarrowingRulesForEvaluation(...args),
}));

vi.mock('@alga-psa/authorization/kernel', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@alga-psa/authorization/kernel')>();
  return {
    ...actual,
    clientResolvers: {
      ...actual.clientResolvers,
      resolveClient: (...args: any[]) => mocks.resolveClient(...args),
    },
  };
});

import { resolveFullTimeEntryReadScope } from '../timeEntryAuthorizationSql';

const pgKnex = knexLib({ client: 'pg' });

describe('T012: resolveFullTimeEntryReadScope', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.probeTenantAuthorizationScope.mockResolvedValue({
      publishedAssignments: true,
      portfolios: false,
      resolverSubjects: false,
    });
    mocks.resolveAuthorizationSubject.mockResolvedValue({
      tenant: 'tenant-1',
      userId: 'manager-1',
      userType: 'internal',
      roleIds: [],
      teamIds: [],
      managedUserIds: ['managed-1', 'managed-2'],
      clientId: null,
      portfolioClientIds: ['client-a'],
      apiKeyId: 'key-1',
    });
    mocks.resolveClient.mockResolvedValue('client-a');
  });

  it('is query-free and a no-op when the tenant has no published assignments and no resolver subjects', async () => {
    mocks.probeTenantAuthorizationScope.mockResolvedValueOnce({
      publishedAssignments: false,
      portfolios: false,
      resolverSubjects: false,
    });

    const scope = await resolveFullTimeEntryReadScope(pgKnex, 'tenant-1', { user_id: 'u1' });
    expect(scope.narrowed).toBe(false);
    expect(scope.sqlSupported).toBe(true);
    expect(scope.subject).toBeNull();
    expect(mocks.resolveAuthorizationSubject).not.toHaveBeenCalled();
    expect(mocks.resolveBundleNarrowingRulesForEvaluation).not.toHaveBeenCalled();

    const qb = pgKnex('time_entries').select('*');
    scope.apply(qb);
    expect(qb.toSQL().sql).toBe('select * from "time_entries"');
  });

  it('fails closed (1 = 0) without running a partial predicate when a rule uses an unsupported constraint', async () => {
    mocks.resolveBundleNarrowingRulesForEvaluation.mockResolvedValueOnce([
      {
        id: 'rule-managed',
        resource: 'time_entry',
        action: 'read',
        templateKey: 'managed',
      },
      {
        id: 'rule-unsupported',
        resource: 'time_entry',
        action: 'read',
        templateKey: 'client_portfolio',
        constraintKey: 'future_uncompiled_constraint',
      },
    ]);

    const scope = await resolveFullTimeEntryReadScope(pgKnex, 'tenant-1', {
      user_id: 'manager-1',
      apiKeyId: 'key-1',
    });

    expect(scope.narrowed).toBe(true);
    expect(scope.sqlSupported).toBe(false);

    const qb = pgKnex('time_entries').select('*');
    scope.apply(qb);
    const compiled = qb.toSQL();
    expect(compiled.sql).toBe('select * from "time_entries" where 1 = 0');
    expect(compiled.bindings).toEqual([]);
  });

  it('composes managed, own, and client_portfolio rules with AND semantics in SQL and kernel evaluation', async () => {
    mocks.resolveBundleNarrowingRulesForEvaluation.mockResolvedValueOnce([
      {
        id: 'rule-managed',
        resource: 'time_entry',
        action: 'read',
        templateKey: 'managed',
      },
      {
        id: 'rule-client',
        resource: 'time_entry',
        action: 'read',
        templateKey: 'client_portfolio',
      },
    ]);

    const scope = await resolveFullTimeEntryReadScope(pgKnex, 'tenant-1', {
      user_id: 'manager-1',
      apiKeyId: 'key-1',
    });

    expect(scope.narrowed).toBe(true);
    expect(scope.sqlSupported).toBe(true);
    expect(mocks.resolveAuthorizationSubject).toHaveBeenCalledWith(
      pgKnex,
      expect.objectContaining({
        tenant: 'tenant-1',
        user: expect.objectContaining({ user_id: 'manager-1', apiKeyId: 'key-1' }),
      }),
    );

    const qb = pgKnex('time_entries').select('*');
    scope.apply(qb);
    const { sql, bindings } = qb.toSQL();
    // Both managed (`user_id in (...)`) AND client_portfolio (`exists (...)`) are ANDed together
    expect(sql).toContain('"time_entries"."user_id" in (?, ?)');
    expect(sql).toContain('and (');
    expect(bindings).toContain('managed-1');
    expect(bindings).toContain('managed-2');
    expect(bindings).toContain('client-a');

    // Kernel per-row evaluation matches AND semantics:
    // Managed user + in-scope client -> allowed
    mocks.resolveClient.mockResolvedValueOnce('client-a');
    expect(
      (await scope.authorizeRecord(pgKnex, { entry_id: 'e1', user_id: 'managed-1', work_item_type: 'ticket', work_item_id: 't1' })).allowed,
    ).toBe(true);

    // Managed user + out-of-scope client -> denied
    mocks.resolveClient.mockResolvedValueOnce('client-b');
    expect(
      (await scope.authorizeRecord(pgKnex, { entry_id: 'e2', user_id: 'managed-1', work_item_type: 'ticket', work_item_id: 't2' })).allowed,
    ).toBe(false);

    // Unmanaged user + in-scope client -> denied
    mocks.resolveClient.mockResolvedValueOnce('client-a');
    expect(
      (await scope.authorizeRecord(pgKnex, { entry_id: 'e3', user_id: 'other-user', work_item_type: 'ticket', work_item_id: 't1' })).allowed,
    ).toBe(false);
  });

  it('denies everything in SQL when a closed bundle does not name time_entry:read', async () => {
    mocks.resolveBundleNarrowingRulesForEvaluation.mockResolvedValueOnce([
      {
        id: 'rule-ticket',
        bundleId: 'bundle-closed',
        revisionId: 'rev-1',
        baseline: 'closed',
        resource: 'ticket',
        action: 'read',
        templateKey: 'client_portfolio',
      },
    ]);

    const scope = await resolveFullTimeEntryReadScope(pgKnex, 'tenant-1', { user_id: 'manager-1' });
    expect(scope.narrowed).toBe(true);
    expect(scope.sqlSupported).toBe(true);

    const qb = pgKnex('time_entries').select('*');
    scope.apply(qb);
    expect(qb.toSQL().sql).toContain('1 = 0');
  });

  it('projects redacted fields when hide_sensitive_fields applies without breaking SQL narrowing', async () => {
    mocks.resolveBundleNarrowingRulesForEvaluation.mockResolvedValueOnce([
      {
        id: 'rule-redact',
        resource: 'time_entry',
        action: 'read',
        templateKey: 'managed',
        constraintKey: 'hide_sensitive_fields',
        redactedFields: ['notes'],
      },
    ]);

    const scope = await resolveFullTimeEntryReadScope(pgKnex, 'tenant-1', { user_id: 'manager-1' });
    expect(scope.narrowed).toBe(true);
    expect(scope.sqlSupported).toBe(true);
    expect(scope.isFieldHidden('notes')).toBe(true);
    expect(scope.isFieldHidden('work_date')).toBe(false);

    const projected = scope.projectRow({ entry_id: 'e1', notes: 'secret', billable_duration: 60 });
    expect(projected).toEqual({ entry_id: 'e1', billable_duration: 60 });
  });
});
