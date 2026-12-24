/**
 * Authorization contract for the reference data of the project phase/task CSV import dialog.
 *
 * It returns the tenant's internal user directory, so it needs a read gate of its own. That gate is
 * tenant-wide: holding project:read does not mean the caller may reach *this* project, so the loader also
 * has to clear the record-level kernel decision the task actions apply. The import itself is tested in
 * server/src/test/integration/recordsImport/projectTasksRecordsImport.integration.test.ts.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

const hasPermissionMock = vi.hoisted(() => vi.fn());
const authorizeResourceMock = vi.hoisted(() => vi.fn(async () => ({ allowed: true })));
const createTenantKnexMock = vi.hoisted(() => vi.fn());
const withTransactionMock = vi.hoisted(() => vi.fn());
const projectGetByIdMock = vi.hoisted(() => vi.fn(async () => ({ project_id: 'project-1' })));
const getPhasesMock = vi.hoisted(() => vi.fn(async () => []));

/** Chainable thenable stub — enough to let queries run without a database. */
function stubQuery(): any {
  const builder: any = new Proxy(
    {},
    {
      get(_t, prop) {
        if (prop === 'then') return undefined;
        if (prop === 'first') return async () => undefined;
        return () => builder;
      },
    },
  );
  return builder;
}

vi.mock('@alga-psa/auth', () => ({
  withAuth: (fn: any) => (...args: any[]) =>
    fn({ user_id: 'user-1', user_type: 'internal', tenant: 'tenant-1' }, { tenant: 'tenant-1' }, ...args),
}));

vi.mock('@alga-psa/auth/rbac', () => ({ hasPermission: hasPermissionMock }));

vi.mock('@alga-psa/db', () => ({
  createTenantKnex: createTenantKnexMock,
  tenantDb: () => ({
    table: () => stubQuery(),
    // Callers use tenantJoin for its side effect on the passed query builder.
    tenantJoin: (query: any) => query,
  }),
}));

vi.mock('@alga-psa/shared/db', () => ({ withTransaction: withTransactionMock }));
vi.mock('@alga-psa/core', () => ({ unparseCSV: vi.fn(() => '') }));
vi.mock('@alga-psa/projects/models/project', () => ({
  default: {
    getById: projectGetByIdMock,
    getPhases: getPhasesMock,
  },
}));
vi.mock('@alga-psa/authorization/kernel', () => ({
  BuiltinAuthorizationKernelProvider: class {},
  BundleAuthorizationKernelProvider: class {
    constructor(_options: unknown) {}
  },
  RequestLocalAuthorizationCache: class {},
  createAuthorizationKernel: () => ({
    authorizeResource: authorizeResourceMock,
    authorizeMutation: vi.fn(),
  }),
}));
vi.mock('@alga-psa/authorization/bundles/service', () => ({
  resolveBundleNarrowingRulesForEvaluation: async () => [],
}));

import { unparseCSV } from '@alga-psa/core';
import { generatePhaseTaskCSVTemplate, getImportReferenceData } from './phaseTaskImportActions';

beforeEach(() => {
  vi.clearAllMocks();
  createTenantKnexMock.mockResolvedValue({ knex: stubQuery(), tenant: 'tenant-1' });
  withTransactionMock.mockImplementation(async (_db: unknown, cb: any) => cb(stubQuery()));
  authorizeResourceMock.mockResolvedValue({ allowed: true });
  projectGetByIdMock.mockResolvedValue({ project_id: 'project-1' } as any);
  getPhasesMock.mockResolvedValue([]);
});

describe('getImportReferenceData authorization', () => {
  it('requires project:read before returning tenant reference data', async () => {
    // Returns every active internal user with their email address, plus the
    // tenant's priorities, services and statuses. Authentication alone must not
    // be enough to enumerate the staff directory.
    hasPermissionMock.mockResolvedValue(false);

    await expect(getImportReferenceData('project-1')).rejects.toThrow(/permission/i);
  });

  it('does not touch the database when the caller is denied', async () => {
    hasPermissionMock.mockResolvedValue(false);

    await getImportReferenceData('project-1').catch(() => undefined);

    expect(hasPermissionMock).toHaveBeenCalledWith(expect.anything(), 'project', 'read');
    expect(createTenantKnexMock).not.toHaveBeenCalled();
  });

  it('returns reference data when project:read is granted', async () => {
    hasPermissionMock.mockResolvedValue(true);

    const result = await getImportReferenceData('project-1');

    expect(result).toBeDefined();
    expect(createTenantKnexMock).toHaveBeenCalled();
  });

  it('refuses reference data for a project the caller is restricted from', async () => {
    hasPermissionMock.mockResolvedValue(true);
    authorizeResourceMock.mockResolvedValue({ allowed: false });

    await expect(getImportReferenceData('project-1')).rejects.toThrow(
      /Permission denied: Cannot read project/,
    );
    expect(getPhasesMock).not.toHaveBeenCalled();
  });

  it('loads the project phases when the caller may read that project', async () => {
    hasPermissionMock.mockResolvedValue(true);
    authorizeResourceMock.mockResolvedValue({ allowed: true });

    await getImportReferenceData('project-1');

    expect(getPhasesMock).toHaveBeenCalled();
  });
});

describe('generatePhaseTaskCSVTemplate', () => {
  it('offers a start_date column', async () => {
    // unparseCSV is mocked in this file, so assert on what it is asked to write.
    await generatePhaseTaskCSVTemplate();
    const [rows, fields] = vi.mocked(unparseCSV).mock.calls.at(-1) as unknown as [Array<Record<string, string>>, string[]];

    expect(fields.indexOf('start_date')).toBe(fields.indexOf('due_date') - 1);
    expect(rows[0].start_date).toBeTruthy();
  });
});
