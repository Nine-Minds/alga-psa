import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

const prevEdition = process.env.EDITION;
const prevPublicEdition = process.env.NEXT_PUBLIC_EDITION;

const hasPermissionMock = vi.fn();
const createTenantKnexMock = vi.fn();
const routeLoaderSpy = vi.fn();

vi.mock('@alga-psa/auth', () => ({
  withAuth: (fn: unknown) => fn,
}));

vi.mock('@alga-psa/auth/rbac', () => ({
  hasPermission: hasPermissionMock,
}));

vi.mock('@alga-psa/db', () => ({
  createTenantKnex: createTenantKnexMock,
  withTransaction: vi.fn(),
  tenantDb: vi.fn(),
}));

vi.mock('@alga-psa/integrations/entra/routes/entry', () => ({
  routes: {
    route: routeLoaderSpy,
    mappingsRoute: routeLoaderSpy,
    mappingsPreviewRoute: routeLoaderSpy,
    mappingsGroupsRoute: routeLoaderSpy,
    mappingsConfirmRoute: routeLoaderSpy,
    mappingsUnmapRoute: routeLoaderSpy,
    mappingsRemapRoute: routeLoaderSpy,
    syncPreflightRoute: routeLoaderSpy,
  },
}));

describe('Entra actions CE inertness (F045)', () => {
  beforeEach(() => {
    vi.resetModules();
    process.env.EDITION = 'community';
    delete process.env.NEXT_PUBLIC_EDITION;
    hasPermissionMock.mockReset();
    hasPermissionMock.mockResolvedValue(true);
    createTenantKnexMock.mockReset();
    routeLoaderSpy.mockReset();
  });

  afterAll(() => {
    if (prevEdition === undefined) delete process.env.EDITION;
    else process.env.EDITION = prevEdition;
    if (prevPublicEdition === undefined) delete process.env.NEXT_PUBLIC_EDITION;
    else process.env.NEXT_PUBLIC_EDITION = prevPublicEdition;
  });

  it('returns EE-unavailable and performs zero EE route imports or DB writes in Community Edition', async () => {
    const {
      getEntraIntegrationStatus,
      getEntraConfirmedMappings,
      getEntraMappingPreview,
      listEntraMappingGroups,
      listEntraClientPortalRoles,
      confirmEntraMappings,
      inspectEntraMappingAffectedLinks,
      unmapEntraTenant,
      remapEntraTenant,
      runEntraPreflight,
      startEntraSync,
    } = await import('@alga-psa/integrations/actions/integrations/entraActions');

    const user = { user_id: 'user-ce', user_type: 'internal' } as any;
    const ctx = { tenant: 'tenant-ce' };
    const expected = {
      success: false,
      error: 'Microsoft Entra integration is only available in Enterprise Edition.',
    };

    expect(await getEntraIntegrationStatus(user, ctx)).toEqual(expected);
    expect(await getEntraConfirmedMappings(user, ctx, { managedTenantId: 'mt-1' })).toEqual(expected);
    expect(await getEntraMappingPreview(user, ctx)).toEqual(expected);
    expect(
      await listEntraMappingGroups(user, ctx, { managedTenantId: 'mt-1', scope: 'partition' })
    ).toEqual(expected);
    expect(await listEntraClientPortalRoles(user, ctx)).toEqual(expected);
    expect(
      await confirmEntraMappings(user, ctx, {
        mappings: [{ managedTenantId: 'mt-1', clientId: 'client-1', mappingState: 'mapped' }],
      })
    ).toEqual(expected);
    expect(
      await inspectEntraMappingAffectedLinks(user, ctx, { mappingId: 'map-1', managedTenantId: 'mt-1' })
    ).toEqual(expected);
    expect(
      await unmapEntraTenant(user, ctx, {
        mappingId: 'map-1',
        managedTenantId: 'mt-1',
        expectedRevision: 1,
        linkReconciliation: 'deactivate_links_and_contacts',
      })
    ).toEqual(expected);
    expect(
      await remapEntraTenant(user, ctx, {
        mappingId: 'map-1',
        managedTenantId: 'mt-1',
        targetClientId: 'client-2',
        expectedRevision: 1,
        linkReconciliation: 'transfer_to_target',
      })
    ).toEqual(expected);
    expect(
      await runEntraPreflight(user, ctx, {
        managedTenantId: 'mt-1',
        proposedMappings: [
          {
            clientId: 'client-1',
            partitionCriteria: { version: 1, emailDomains: ['alpha.test'] },
          },
        ],
      })
    ).toEqual(expected);
    expect(
      await startEntraSync(user, ctx, { scope: 'single-client', clientId: 'client-1' })
    ).toEqual(expected);

    expect(routeLoaderSpy).not.toHaveBeenCalled();
    expect(createTenantKnexMock).not.toHaveBeenCalled();
  });
});
