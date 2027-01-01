import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@alga-psa/db/models/user', () => ({
  default: {
    getUserRolesWithPermissions: vi.fn()
  }
}));

vi.mock('@alga-psa/db', () => ({
  createTenantKnex: vi.fn(async () => ({ knex: {} })),
  runWithTenant: vi.fn(async (_tenant: string, fn: () => Promise<unknown>) => fn())
}));

const loadBillingAreaRulesMock = vi.hoisted(() => vi.fn());

vi.mock('@alga-psa/authorization/bundles/service', () => ({
  loadBillingAreaRulesForUser: loadBillingAreaRulesMock
}));

import { hasPermission, checkMultiplePermissions } from './rbac';
import type { IUser, IRoleWithPermissions, IPermission } from '@alga-psa/types';

const buildPermission = (resource: string, action: string, msp: boolean, client: boolean): IPermission => ({
  permission_id: `${resource}:${action}:${msp ? 'msp' : 'client'}`,
  resource,
  action,
  msp,
  client
});

const buildRole = (permissions: IPermission[], msp: boolean, client: boolean): IRoleWithPermissions => ({
  role_id: `${msp ? 'msp' : 'client'}-role`,
  role_name: 'role',
  description: 'role',
  permissions,
  msp,
  client
});

describe('rbac permission checks', () => {
  beforeEach(async () => {
    const { default: User } = await import('@alga-psa/db/models/user');
    vi.mocked(User.getUserRolesWithPermissions).mockReset();
  });

  it('allows internal users to use MSP permissions only', async () => {
    const { default: User } = await import('@alga-psa/db/models/user');
    const mspPermissions = [
      buildPermission('client', 'read', true, false),
      buildPermission('client', 'write', true, false)
    ];
    const clientPermissions = [
      buildPermission('client', 'read', false, true),
      buildPermission('client', 'write', false, true)
    ];

    vi.mocked(User.getUserRolesWithPermissions).mockResolvedValue([
      buildRole(mspPermissions, true, false),
      buildRole(clientPermissions, false, true)
    ]);

    const user: IUser = {
      user_id: 'u1',
      username: 'u1',
      email: 'u1@example.com',
      hashed_password: 'hash',
      is_inactive: false,
      tenant: 'tenant-1',
      user_type: 'internal',
      created_at: new Date()
    };

    await expect(hasPermission(user, 'client', 'read')).resolves.toBe(true);
    await expect(hasPermission(user, 'client', 'write')).resolves.toBe(true);
  });

  it('allows client users to use client permissions only', async () => {
    const { default: User } = await import('@alga-psa/db/models/user');
    const mspPermissions = [
      buildPermission('client', 'read', true, false)
    ];
    const clientPermissions = [
      buildPermission('client', 'read', false, true),
      buildPermission('client', 'write', false, true)
    ];

    vi.mocked(User.getUserRolesWithPermissions).mockResolvedValue([
      buildRole(mspPermissions, true, false),
      buildRole(clientPermissions, false, true)
    ]);

    const user: IUser = {
      user_id: 'u2',
      username: 'u2',
      email: 'u2@example.com',
      hashed_password: 'hash',
      is_inactive: false,
      tenant: 'tenant-1',
      user_type: 'client',
      created_at: new Date()
    };

    await expect(hasPermission(user, 'client', 'read')).resolves.toBe(true);
    await expect(hasPermission(user, 'client', 'write')).resolves.toBe(true);
  });

  it('returns aggregated permission results', async () => {
    const { default: User } = await import('@alga-psa/db/models/user');
    const permissions = [
      buildPermission('client', 'read', true, false),
      buildPermission('projects', 'write', true, false)
    ];

    vi.mocked(User.getUserRolesWithPermissions).mockResolvedValue([
      buildRole(permissions, true, false)
    ]);

    const user: IUser = {
      user_id: 'u3',
      username: 'u3',
      email: 'u3@example.com',
      hashed_password: 'hash',
      is_inactive: false,
      tenant: 'tenant-1',
      user_type: 'internal',
      created_at: new Date()
    };

    const results = await checkMultiplePermissions(user, [
      { resource: 'client', action: 'read' },
      { resource: 'projects', action: 'write' },
      { resource: 'projects', action: 'read' }
    ]);

    expect(results).toEqual([
      { resource: 'client', action: 'read', granted: true },
      { resource: 'projects', action: 'write', granted: true },
      { resource: 'projects', action: 'read', granted: false }
    ]);
  });
});

describe('billing area narrowing', () => {
  const technician: IUser = {
    user_id: 'tech-1',
    username: 'tech-1',
    email: 'tech-1@example.com',
    hashed_password: 'hash',
    is_inactive: false,
    tenant: 'tenant-1',
    user_type: 'internal',
    created_at: new Date()
  };
  const contractsReadRule = {
    id: 'rule-1',
    resource: 'billing',
    action: 'read',
    templateKey: 'own',
    constraintKey: 'billing_areas',
    billingAreas: ['contracts']
  };

  beforeEach(async () => {
    const { default: User } = await import('@alga-psa/db/models/user');
    vi.mocked(User.getUserRolesWithPermissions).mockReset();
    vi.mocked(User.getUserRolesWithPermissions).mockResolvedValue([
      buildRole([
        buildPermission('billing', 'read', true, false),
        buildPermission('billing', 'update', true, false),
        buildPermission('client', 'read', true, false)
      ], true, false)
    ]);
    loadBillingAreaRulesMock.mockReset();
    loadBillingAreaRulesMock.mockResolvedValue([]);
  });

  it('keeps every billing result as RBAC gives it when no billing-areas rule exists', async () => {
    await expect(hasPermission(technician, 'billing', 'read')).resolves.toBe(true);
    await expect(hasPermission(technician, 'billing', 'read', undefined, { billingAreas: ['pricing'] })).resolves.toBe(true);
    await expect(hasPermission(technician, 'billing', 'update')).resolves.toBe(true);
    await expect(hasPermission(technician, 'billing', 'delete', undefined, { billingAreas: ['contracts'] })).resolves.toBe(false);

    await expect(checkMultiplePermissions(technician, [
      { resource: 'billing', action: 'read' },
      { resource: 'billing', action: 'read', billingAreas: ['contracts'] },
      { resource: 'billing', action: 'update', billingAreas: ['pricing'] },
      { resource: 'billing', action: 'delete' },
      { resource: 'client', action: 'read' }
    ])).resolves.toEqual([
      { resource: 'billing', action: 'read', granted: true },
      { resource: 'billing', action: 'read', granted: true },
      { resource: 'billing', action: 'update', granted: true },
      { resource: 'billing', action: 'delete', granted: false },
      { resource: 'client', action: 'read', granted: true }
    ]);
  });

  it('does not look for billing-areas rules when no billing permission is granted', async () => {
    await expect(hasPermission(technician, 'client', 'read')).resolves.toBe(true);
    await expect(hasPermission(technician, 'billing', 'delete')).resolves.toBe(false);
    await checkMultiplePermissions(technician, [{ resource: 'client', action: 'read' }]);

    expect(loadBillingAreaRulesMock).not.toHaveBeenCalled();
  });

  it('narrows granted billing checks to the areas of a matching rule', async () => {
    loadBillingAreaRulesMock.mockResolvedValue([contractsReadRule]);

    await expect(hasPermission(technician, 'billing', 'read')).resolves.toBe(false);
    await expect(hasPermission(technician, 'billing', 'read', undefined, { billingAreas: ['contracts'] })).resolves.toBe(true);
    await expect(hasPermission(technician, 'billing', 'read', undefined, { billingAreas: ['pricing'] })).resolves.toBe(false);
    await expect(hasPermission(technician, 'billing', 'update')).resolves.toBe(true);

    loadBillingAreaRulesMock.mockClear();
    await expect(checkMultiplePermissions(technician, [
      { resource: 'billing', action: 'read' },
      { resource: 'billing', action: 'read', billingAreas: ['contracts', 'pricing'] },
      { resource: 'billing', action: 'read', billingAreas: ['pricing'] },
      { resource: 'client', action: 'read' }
    ])).resolves.toEqual([
      { resource: 'billing', action: 'read', granted: false },
      { resource: 'billing', action: 'read', granted: true },
      { resource: 'billing', action: 'read', granted: false },
      { resource: 'client', action: 'read', granted: true }
    ]);
    expect(loadBillingAreaRulesMock).toHaveBeenCalledTimes(1);
  });

  it('skips the rule load when the request cache proves the tenant has no published bundle assignments', async () => {
    loadBillingAreaRulesMock.mockResolvedValue([contractsReadRule]);
    const scopeCache = (publishedAssignments: boolean) => ({
      getOrLoad: vi.fn(),
      set: vi.fn(),
      get: vi.fn(() => ({ publishedAssignments, portfolios: false, resolverSubjects: false })),
    });

    const noAssignments = scopeCache(false);
    await expect(hasPermission(technician, 'billing', 'read', undefined, { requestCache: noAssignments })).resolves.toBe(true);
    await expect(checkMultiplePermissions(technician, [
      { resource: 'billing', action: 'read' },
      { resource: 'billing', action: 'read', billingAreas: ['pricing'] }
    ], undefined, { requestCache: noAssignments })).resolves.toEqual([
      { resource: 'billing', action: 'read', granted: true },
      { resource: 'billing', action: 'read', granted: true }
    ]);
    expect(loadBillingAreaRulesMock).not.toHaveBeenCalled();

    await expect(checkMultiplePermissions(technician, [
      { resource: 'billing', action: 'read' }
    ], undefined, { requestCache: scopeCache(true) })).resolves.toEqual([
      { resource: 'billing', action: 'read', granted: false }
    ]);
    expect(loadBillingAreaRulesMock).toHaveBeenCalledTimes(1);
  });
});
