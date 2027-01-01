import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

const prevEdition = process.env.EDITION;
const prevPublicEdition = process.env.NEXT_PUBLIC_EDITION;

const hasPermissionMock = vi.fn();
const mappingsGetMock = vi.fn();
const mappingsGroupsGetMock = vi.fn();
const mappingsConfirmPostMock = vi.fn();
const mappingsUnmapPostMock = vi.fn();
const mappingsRemapPostMock = vi.fn();
const syncPreflightPostMock = vi.fn();

vi.mock('@alga-psa/auth', () => ({
  withAuth: (fn: unknown) => fn,
}));

vi.mock('@alga-psa/auth/rbac', () => ({
  hasPermission: hasPermissionMock,
}));

vi.mock('@alga-psa/db', () => ({
  createTenantKnex: vi.fn(),
  withTransaction: vi.fn(),
  tenantDb: vi.fn(),
}));

vi.mock('@alga-psa/integrations/entra/routes/entry', () => ({
  routes: {
    mappingsRoute: async () => ({ GET: mappingsGetMock }),
    mappingsGroupsRoute: async () => ({ GET: mappingsGroupsGetMock }),
    mappingsConfirmRoute: async () => ({ POST: mappingsConfirmPostMock }),
    mappingsUnmapRoute: async () => ({ POST: mappingsUnmapPostMock }),
    mappingsRemapRoute: async () => ({ POST: mappingsRemapPostMock }),
    syncPreflightRoute: async () => ({ POST: syncPreflightPostMock }),
  },
}));

describe('Entra mapping server actions wiring (S13)', () => {
  beforeEach(() => {
    vi.resetModules();
    process.env.EDITION = 'ee';
    process.env.NEXT_PUBLIC_EDITION = 'enterprise';
    hasPermissionMock.mockReset();
    hasPermissionMock.mockResolvedValue(true);
    mappingsGetMock.mockReset();
    mappingsGroupsGetMock.mockReset();
    mappingsConfirmPostMock.mockReset();
    mappingsUnmapPostMock.mockReset();
    mappingsRemapPostMock.mockReset();
    syncPreflightPostMock.mockReset();
  });

  afterAll(() => {
    if (prevEdition === undefined) delete process.env.EDITION;
    else process.env.EDITION = prevEdition;
    if (prevPublicEdition === undefined) delete process.env.NEXT_PUBLIC_EDITION;
    else process.env.NEXT_PUBLIC_EDITION = prevPublicEdition;
  });

  it('forwards mappingId/managedTenantId/clientId filters on getEntraConfirmedMappings and scope on listEntraMappingGroups', async () => {
    mappingsGetMock.mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          success: true,
          data: {
            mappings: [
              {
                mappingId: 'map-1',
                managedTenantId: 'mt-1',
                clientId: 'client-1',
                revision: 2,
                deactivateExcludedContacts: false,
              },
            ],
          },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      )
    );
    mappingsGroupsGetMock.mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          success: true,
          data: {
            groups: [{ id: 'g-1', displayName: 'M365 Group', kind: 'microsoft365' }],
          },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      )
    );

    const { getEntraConfirmedMappings, listEntraMappingGroups } = await import(
      '@alga-psa/integrations/actions/integrations/entraActions'
    );

    const user = { user_id: 'user-ee', user_type: 'internal' } as any;
    const ctx = { tenant: 'tenant-ee' };

    const mappingsRes = await getEntraConfirmedMappings(user, ctx, {
      managedTenantId: 'mt-1',
      mappingId: 'map-1',
      clientId: 'client-1',
    });
    expect(mappingsRes.success).toBe(true);
    const mappingsUrl = new URL((mappingsGetMock.mock.calls[0][0] as Request).url);
    expect(mappingsUrl.searchParams.get('managedTenantId')).toBe('mt-1');
    expect(mappingsUrl.searchParams.get('mappingId')).toBe('map-1');
    expect(mappingsUrl.searchParams.get('clientId')).toBe('client-1');

    const groupsRes = await listEntraMappingGroups(user, ctx, {
      managedTenantId: 'mt-1',
      scope: 'partition',
      includeMicrosoft365: true,
    });
    expect(groupsRes.success).toBe(true);
    const groupsUrl = new URL((mappingsGroupsGetMock.mock.calls[0][0] as Request).url);
    expect(groupsUrl.searchParams.get('managedTenantId')).toBe('mt-1');
    expect(groupsUrl.searchParams.get('scope')).toBe('partition');
    expect(groupsUrl.searchParams.get('includeMicrosoft365')).toBe('true');
  });

  it('preserves STALE_REVISION conflict code from confirmEntraMappings route error payloads', async () => {
    mappingsConfirmPostMock.mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          success: false,
          error: 'Mapping was modified by another request.',
          code: 'STALE_REVISION',
        }),
        { status: 409, headers: { 'content-type': 'application/json' } }
      )
    );

    const { confirmEntraMappings } = await import(
      '@alga-psa/integrations/actions/integrations/entraActions'
    );

    const user = { user_id: 'user-ee', user_type: 'internal' } as any;
    const ctx = { tenant: 'tenant-ee' };
    const res = await confirmEntraMappings(user, ctx, {
      mappings: [
        {
          mappingId: 'map-1',
          managedTenantId: 'mt-1',
          clientId: 'client-1',
          mappingState: 'mapped',
          expectedRevision: 1,
        },
      ],
    });

    expect(res).toEqual({
      success: false,
      error: 'Mapping was modified by another request.',
      code: 'STALE_REVISION',
    });
  });

  it('wires S14 inspect/unmap/remap actions and preserves structured 409 conflict data (S16)', async () => {
    mappingsUnmapPostMock
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            success: true,
            data: {
              mappingId: 'map-1',
              managedTenantId: 'mt-1',
              clientId: 'client-1',
              affectedLinkCount: 1,
              affectedLinks: [
                {
                  linkId: 'link-1',
                  contactNameId: 'contact-1',
                  clientId: 'client-1',
                  entraTenantId: 'et-1',
                  entraObjectId: 'obj-1',
                  fullName: 'Alice Example',
                  email: 'alice@example.com',
                  linkStatus: 'active',
                },
              ],
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        )
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            success: false,
            error: 'Choose link reconciliation.',
            code: 'ORPHANED_LINKS_RECONCILIATION_REQUIRED',
            data: {
              mappingId: 'map-1',
              affectedLinks: [{ linkId: 'link-1', fullName: 'Alice Example' }],
            },
          }),
          { status: 409, headers: { 'content-type': 'application/json' } }
        )
      );

    mappingsRemapPostMock.mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          success: false,
          error: 'Ambiguous transfer destination.',
          code: 'REMAP_TRANSFER_AMBIGUOUS_DESTINATION',
          data: {
            mappingId: 'map-1',
            ambiguousLinks: [
              {
                linkId: 'link-1',
                fullName: 'Alice Example',
                email: 'alice@example.com',
                candidates: [{ contactNameId: 'c1', fullName: 'Alice A', email: 'alice@example.com', isInactive: false }],
              },
            ],
          },
        }),
        { status: 409, headers: { 'content-type': 'application/json' } }
      )
    );

    syncPreflightPostMock.mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          success: true,
          data: {
            runId: 'preflight-draft-1',
            managedTenantId: 'mt-1',
            clientId: 'client-1',
            checkedAt: '2026-12-25T12:00:00.000Z',
            totalIdentities: 2,
            counters: { created: 2, linked: 0, updated: 0, ambiguous: 0, inactivated: 0 },
            buckets: [],
          },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      )
    );

    const {
      inspectEntraMappingAffectedLinks,
      unmapEntraTenant,
      remapEntraTenant,
      runEntraPreflight,
    } = await import('@alga-psa/integrations/actions/integrations/entraActions');

    const user = { user_id: 'user-ee', user_type: 'internal' } as any;
    const ctx = { tenant: 'tenant-ee' };

    const inspectRes = await inspectEntraMappingAffectedLinks(user, ctx, {
      mappingId: 'map-1',
      managedTenantId: 'mt-1',
    });
    expect(inspectRes.success).toBe(true);
    expect(JSON.parse(await (mappingsUnmapPostMock.mock.calls[0][0] as Request).text())).toEqual({
      mappingId: 'map-1',
      managedTenantId: 'mt-1',
      inspectOnly: true,
    });

    const unmapConflict = await unmapEntraTenant(user, ctx, {
      mappingId: 'map-1',
      managedTenantId: 'mt-1',
      expectedRevision: 2,
    });
    expect(unmapConflict).toMatchObject({
      success: false,
      code: 'ORPHANED_LINKS_RECONCILIATION_REQUIRED',
      data: { mappingId: 'map-1' },
    });

    const remapConflict = await remapEntraTenant(user, ctx, {
      mappingId: 'map-1',
      managedTenantId: 'mt-1',
      targetClientId: 'client-2',
      expectedRevision: 2,
      linkReconciliation: 'transfer_to_target',
    });
    expect(remapConflict).toMatchObject({
      success: false,
      code: 'REMAP_TRANSFER_AMBIGUOUS_DESTINATION',
      data: { mappingId: 'map-1' },
    });

    const preflightRes = await runEntraPreflight(user, ctx, {
      managedTenantId: 'mt-1',
      proposedMappings: [
        {
          clientId: 'client-1',
          partitionCriteria: { version: 1, emailDomains: ['alpha.test'] },
          deactivateExcludedContacts: false,
        },
      ],
    });
    expect(preflightRes.success).toBe(true);
    expect(JSON.parse(await (syncPreflightPostMock.mock.calls[0][0] as Request).text())).toMatchObject({
      managedTenantId: 'mt-1',
      proposedMappings: [
        {
          clientId: 'client-1',
          deactivateExcludedContacts: false,
        },
      ],
    });
  });
});
