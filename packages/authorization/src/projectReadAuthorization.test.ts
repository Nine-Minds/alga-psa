import { beforeEach, describe, expect, it, vi } from 'vitest';

const kernel = vi.hoisted(() => ({ authorizeResource: vi.fn(), authorizeMutation: vi.fn() }));

vi.mock('@alga-psa/db', () => ({
  tenantDb: () => ({
    table: () => {
      const builder: any = { where: () => builder, orderBy: () => builder, select: async () => [] };
      return builder;
    },
  }),
}));
vi.mock('./kernel', () => ({
  BuiltinAuthorizationKernelProvider: class {},
  BundleAuthorizationKernelProvider: class {},
  RequestLocalAuthorizationCache: class {},
  createAuthorizationKernel: () => ({ authorizeResource: kernel.authorizeResource, authorizeMutation: kernel.authorizeMutation }),
}));
vi.mock('./bundles/narrowingProvider', () => ({ createBundleNarrowingProvider: vi.fn() }));
vi.mock('./subject', () => ({ resolveAuthorizationSubject: vi.fn(async () => ({ tenant: 't1', userId: 'u1', userType: 'internal' })) }));
vi.mock('./kernel/builtinRuleResolvers', () => ({ resolveAppliedBuiltinResolvers: () => [] }));

import { createProjectActionDecider, createProjectReadDecider } from './projectReadAuthorization';

const user = { user_id: 'u1', user_type: 'internal', roles: [{ role_id: 'r1' }] } as never;
const conn = {} as never;

beforeEach(() => {
  kernel.authorizeResource.mockReset();
  kernel.authorizeMutation.mockReset();
});

describe('project read authorization', () => {
  it('the decider carries the kernel redaction set with the verdict', async () => {
    kernel.authorizeResource.mockResolvedValue({ allowed: true, redactedFields: ['description', 'project_tasks.task_name'] });
    const decide = await createProjectReadDecider(conn, 't1', user);
    await expect(decide({ project_id: 'p1', client_id: 'c1', assigned_to: null })).resolves.toEqual({
      allowed: true,
      redactedFields: ['description', 'project_tasks.task_name'],
      governed: false,
    });
    expect(kernel.authorizeResource).toHaveBeenCalledWith(expect.objectContaining({ resource: { type: 'project', action: 'read', id: 'p1' } }));
  });

  it('the decider denies a row without a project id and carries no redactions for it', async () => {
    const decide = await createProjectReadDecider(conn, 't1', user);
    await expect(decide({})).resolves.toEqual({ allowed: false, redactedFields: [], governed: false });
    expect(kernel.authorizeResource).not.toHaveBeenCalled();
  });

  it('the authorizer carries the verdict and the kernel redaction set', async () => {
    const authorize = await createProjectActionDecider(conn, 't1', user);
    kernel.authorizeResource.mockResolvedValueOnce({ allowed: true, redactedFields: ['description'] });
    await expect(authorize({ project_id: 'p1' })).resolves.toEqual({
      allowed: true,
      redactedFields: ['description'],
      governed: false,
    });
    kernel.authorizeResource.mockResolvedValueOnce({ allowed: false, redactedFields: [] });
    await expect(authorize({ project_id: 'p2' })).resolves.toEqual({
      allowed: false,
      redactedFields: [],
      governed: false,
    });
    await expect(authorize({})).resolves.toEqual({ allowed: false, redactedFields: [], governed: false });
    expect(kernel.authorizeResource).toHaveBeenCalledTimes(2);
  });

  it.each(['update', 'delete'] as const)('decides %s through the kernel mutation path, which requires read', async (action) => {
    kernel.authorizeMutation.mockResolvedValueOnce({ allowed: true, reasons: [] });
    const authorize = await createProjectActionDecider(conn, 't1', user, action);
    await expect(authorize({ project_id: 'p1' })).resolves.toMatchObject({ allowed: true });
    expect(kernel.authorizeMutation).toHaveBeenCalledWith(expect.objectContaining({ resource: { type: 'project', action, id: 'p1' } }));
    expect(kernel.authorizeResource).not.toHaveBeenCalled();

    kernel.authorizeMutation.mockResolvedValueOnce({ allowed: false, reasons: [] });
    await expect(authorize({ project_id: 'p1' })).resolves.toMatchObject({ allowed: false });
  });
});
