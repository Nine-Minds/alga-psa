// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextResponse } from 'next/server';

const hoisted = vi.hoisted(() => ({
  requireEntraAccessMock: vi.fn(),
  hasPermissionMock: vi.fn(),
  getActiveConnectionMock: vi.fn(),
  getProviderAdapterMock: vi.fn(),
  confirmEntraMappingsMock: vi.fn(),
  listConfirmedMappingsMock: vi.fn(),
  buildPreviewMock: vi.fn(),
  createTenantKnexMock: vi.fn(),
  runWithTenantMock: vi.fn(),
  axiosGetMock: vi.fn(),
  axiosPostMock: vi.fn(),
  getCippCredentialsMock: vi.fn(),
  refreshDirectTenantTokenMock: vi.fn(),
  resolveMicrosoftCredsMock: vi.fn(),
  portalConfigByWhereMock: vi.fn(),
}));

vi.mock('@ee/app/api/integrations/entra/_guards', () => ({
  requireEntraAccess: hoisted.requireEntraAccessMock,
}));

vi.mock('../../app/api/integrations/entra/_guards', () => ({
  requireEntraAccess: hoisted.requireEntraAccessMock,
}));

vi.mock('@alga-psa/auth/rbac', () => ({
  hasPermission: hoisted.hasPermissionMock,
}));

vi.mock('@ee/lib/integrations/entra/connectionRepository', () => ({
  getActiveEntraPartnerConnection: hoisted.getActiveConnectionMock,
}));

vi.mock('@ee/lib/integrations/entra/providers', () => ({
  getEntraProviderAdapter: hoisted.getProviderAdapterMock,
}));

vi.mock('@ee/lib/integrations/entra/mapping/confirmMappingsService', () => ({
  confirmEntraMappings: hoisted.confirmEntraMappingsMock,
}));

vi.mock('@ee/lib/integrations/entra/mapping/confirmedMappingsService', () => ({
  listConfirmedEntraMappings: hoisted.listConfirmedMappingsMock,
  listConfirmedEntraMappingsWithDb: hoisted.listConfirmedMappingsMock,
}));

vi.mock('@ee/lib/integrations/entra/mapping/mappingPreviewService', () => ({
  buildEntraMappingPreview: hoisted.buildPreviewMock,
}));

vi.mock('@ee/lib/db', () => ({
  createTenantKnex: hoisted.createTenantKnexMock,
  runWithTenant: hoisted.runWithTenantMock,
}));

vi.mock('@/lib/db', () => ({
  createTenantKnex: hoisted.createTenantKnexMock,
  runWithTenant: hoisted.runWithTenantMock,
}));

vi.mock('@alga-psa/db', () => ({
  createTenantKnex: hoisted.createTenantKnexMock,
  tenantDb: (_knex: unknown, _tenant: string) => ({
    table: (tableName: string) => ({
      where: (criteria: Record<string, unknown>) => ({
        count: () => ({ first: async () => ({ count: '0' }) }),
        first: async () => {
          if (tableName === 'entra_client_tenant_mappings') {
            return hoisted.portalConfigByWhereMock(criteria);
          }
          if (tableName === 'entra_managed_tenants') {
            return { entra_tenant_id: 'entra-dir-1' };
          }
          return null;
        },
        select: async () => [],
      }),
      max: () => ({ first: async () => ({ last_discovered_at: null }) }),
      first: async () => null,
      orderByRaw: () => ({ select: async () => [] }),
      select: async () => [],
    }),
  }),
}));

vi.mock('@ee/lib/integrations/entra/providers/cipp/cippSecretStore', () => ({
  getEntraCippCredentials: hoisted.getCippCredentialsMock,
}));

vi.mock('@ee/lib/integrations/entra/auth/microsoftCredentialResolver', () => ({
  resolveMicrosoftCredentialsForTenant: hoisted.resolveMicrosoftCredsMock,
}));

vi.mock('@ee/lib/integrations/entra/auth/refreshDirectToken', () => ({
  refreshEntraDirectToken: vi.fn(),
  refreshEntraDirectAccessTokenForTenant: hoisted.refreshDirectTenantTokenMock,
}));

vi.mock('axios', () => ({
  default: {
    get: hoisted.axiosGetMock,
    post: hoisted.axiosPostMock,
    isAxiosError: (e: unknown) => Boolean((e as { isAxiosError?: boolean })?.isAxiosError),
  },
  get: hoisted.axiosGetMock,
  post: hoisted.axiosPostMock,
  isAxiosError: (e: unknown) => Boolean((e as { isAxiosError?: boolean })?.isAxiosError),
}));

import {
  EntraMappingRevisionConflictError,
  EntraMappingValidationError,
} from '@ee/lib/integrations/entra/mapping/validation';
import {
  ENTRA_SHARED_DIRECTORY_WRITES_ENABLED,
  isEntraSharedDirectoryWritesEnabled,
} from '@ee/lib/integrations/entra/mapping/sharedDirectoryCapability';
import { DirectProviderAdapter } from '@ee/lib/integrations/entra/providers/direct/directProviderAdapter';
import { CippProviderAdapter } from '@ee/lib/integrations/entra/providers/cipp/cippProviderAdapter';
import { runEntraClientAccessDiagnostics } from '@ee/lib/integrations/entra/diagnostics/clientDiagnostics';
import { signContinuation } from '@ee/lib/integrations/entra/diagnostics/continuation';

const AUTH_GATE = {
  tenantId: 'tenant-1',
  userId: 'user-1',
  user: { user_id: 'user-1', tenant: 'tenant-1', user_type: 'internal' },
};

describe('S13: shared-directory capability, EE mapping routes, providers, and non-collapsing readers', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    hoisted.requireEntraAccessMock.mockResolvedValue(AUTH_GATE);
    hoisted.hasPermissionMock.mockResolvedValue(true);
    hoisted.getActiveConnectionMock.mockResolvedValue({
      tenant: 'tenant-1',
      connection_id: 'conn-1',
      connection_type: 'direct',
      status: 'connected',
      is_active: true,
      last_validated_at: null,
      last_validation_error: {},
    });
    hoisted.createTenantKnexMock.mockResolvedValue({ knex: {} });
    hoisted.runWithTenantMock.mockImplementation(async (_t: string, fn: () => Promise<unknown>) =>
      fn()
    );
    hoisted.resolveMicrosoftCredsMock.mockResolvedValue({
      clientId: 'app-1',
      clientSecret: 'secret',
      tenantId: 'partner-tid',
      source: 'profile',
      profileId: 'prof-1',
      profileDisplayName: 'Partner App',
    });
    hoisted.refreshDirectTenantTokenMock.mockResolvedValue({
      accessToken: 'graph-token',
      expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
    });
  });

  describe('Capability gate & GET /api/integrations/entra', () => {
    it('enables sharedDirectoryWrites (true) by default and exposes it in status response', async () => {
      expect(ENTRA_SHARED_DIRECTORY_WRITES_ENABLED).toBe(true);
      expect(isEntraSharedDirectoryWritesEnabled()).toBe(true);

      const { GET } = await import('../../app/api/integrations/entra/route');
      const res = await GET();
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.success).toBe(true);
      expect(body.data.capabilities).toEqual({ sharedDirectoryWrites: true });
    });
  });

  describe('POST /api/integrations/entra/mappings/confirm', () => {
    it('enforces 401 unauthenticated, 403 client-portal, 403 missing update, and 403 missing client:create', async () => {
      const { POST } = await import('../../app/api/integrations/entra/mappings/confirm/route');

      // 401
      hoisted.requireEntraAccessMock.mockResolvedValueOnce(
        NextResponse.json({ success: false, error: 'Authentication required' }, { status: 401 })
      );
      const unauth = await POST(
        new Request('http://localhost/api/integrations/entra/mappings/confirm', {
          method: 'POST',
          body: JSON.stringify({ mappings: [] }),
        })
      );
      expect(unauth.status).toBe(401);

      // 403 from guard (client-portal or missing system_settings:update)
      hoisted.requireEntraAccessMock.mockResolvedValueOnce(
        NextResponse.json({ success: false, error: 'Forbidden' }, { status: 403 })
      );
      const forbidden = await POST(
        new Request('http://localhost/api/integrations/entra/mappings/confirm', {
          method: 'POST',
          body: JSON.stringify({ mappings: [] }),
        })
      );
      expect(forbidden.status).toBe(403);

      // 403 missing client:create when mappingState=create_new
      hoisted.hasPermissionMock.mockResolvedValueOnce(false);
      const noCreate = await POST(
        new Request('http://localhost/api/integrations/entra/mappings/confirm', {
          method: 'POST',
          body: JSON.stringify({
            mappings: [{ managedTenantId: 'mt-1', mappingState: 'create_new' }],
          }),
        })
      );
      expect(noCreate.status).toBe(403);
      expect(hoisted.confirmEntraMappingsMock).not.toHaveBeenCalled();
    });

    it('forwards multi-client sibling writes to confirmEntraMappings with allowSharedDirectoryWrites: true', async () => {
      let capturedParams: Record<string, unknown> | null = null;
      hoisted.confirmEntraMappingsMock.mockImplementationOnce(async (params: any) => {
        capturedParams = params;
        return {
          confirmedMappings: 2,
          mappings: [
            {
              mappingId: 'map-a',
              managedTenantId: 'mt-shared',
              clientId: 'client-a',
              mappingState: 'mapped',
              revision: 1,
            },
            {
              mappingId: 'map-b',
              managedTenantId: 'mt-shared',
              clientId: 'client-b',
              mappingState: 'mapped',
              revision: 1,
            },
          ],
        };
      });

      const { POST } = await import('../../app/api/integrations/entra/mappings/confirm/route');
      const res = await POST(
        new Request('http://localhost/api/integrations/entra/mappings/confirm', {
          method: 'POST',
          body: JSON.stringify({
            mappings: [
              {
                managedTenantId: 'mt-shared',
                clientId: 'client-a',
                mappingState: 'mapped',
                partitionCriteria: { version: 1, emailDomains: ['a.example.test'] },
              },
              {
                managedTenantId: 'mt-shared',
                clientId: 'client-b',
                mappingState: 'mapped',
                partitionCriteria: { version: 1, emailDomains: ['b.example.test'] },
              },
            ],
          }),
        })
      );

      expect(res.status).toBe(200);
      expect(hoisted.confirmEntraMappingsMock).toHaveBeenCalledTimes(1);
      expect(capturedParams).toMatchObject({
        tenant: 'tenant-1',
        userId: 'user-1',
        allowSharedDirectoryWrites: true,
      });
      expect((capturedParams as any)?.mappings).toHaveLength(2);
    });

    it('preserves explicit deactivateExcludedContacts: false, validates partition groups (security + M365) vs entitlement groups (security only), and maps 409 / 400 errors', async () => {
      const listDirectoryGroupsForTenant = vi.fn(async () => [
        { id: 'sec-grp-1', displayName: 'Sec Group', securityEnabled: true, groupTypes: [], kind: 'security' },
        { id: 'm365-grp-1', displayName: 'M365 Group', securityEnabled: false, groupTypes: ['Unified'], kind: 'microsoft365' },
      ]);
      const listSecurityGroupsForTenant = vi.fn(async () => [
        { id: 'sec-grp-1', displayName: 'Sec Group' },
      ]);
      hoisted.getProviderAdapterMock.mockReturnValue({
        listDirectoryGroupsForTenant,
        listSecurityGroupsForTenant,
      });

      let capturedParams: Record<string, unknown> | null = null;
      hoisted.confirmEntraMappingsMock.mockImplementationOnce(async (params: any) => {
        capturedParams = params;
        // Invoke validateDirectoryGroups with both a valid M365 partition group and a valid security entitlement group
        await params.validateDirectoryGroups({
          tenant: 'tenant-1',
          managedTenantId: 'mt-1',
          entraTenantId: 'entra-1',
          partitionGroupIds: ['M365-GRP-1'],
          entitlementGroupIds: ['SEC-GRP-1'],
        });
        return {
          confirmedMappings: 1,
          mappings: [
            {
              mappingId: 'map-1',
              managedTenantId: 'mt-1',
              clientId: 'client-1',
              mappingState: 'mapped',
              revision: 2,
            },
          ],
        };
      });

      const { POST } = await import('../../app/api/integrations/entra/mappings/confirm/route');
      const okRes = await POST(
        new Request('http://localhost/api/integrations/entra/mappings/confirm', {
          method: 'POST',
          body: JSON.stringify({
            mappings: [
              {
                mappingId: 'map-1',
                managedTenantId: 'mt-1',
                clientId: 'client-1',
                mappingState: 'mapped',
                deactivateExcludedContacts: false,
                expectedRevision: 1,
                partitionCriteria: { version: 1, groupIds: ['M365-GRP-1'] },
                clientPortalEntitlementGroupId: 'SEC-GRP-1',
              },
            ],
          }),
        })
      );

      expect(okRes.status).toBe(200);
      expect(listDirectoryGroupsForTenant).toHaveBeenCalledTimes(1);
      expect(listSecurityGroupsForTenant).toHaveBeenCalledTimes(1);
      expect((capturedParams as any)?.mappings?.[0]).toMatchObject({
        mappingId: 'map-1',
        deactivateExcludedContacts: false,
        expectedRevision: 1,
      });

      // M365 group rejected as portal entitlement group (security-only)
      hoisted.confirmEntraMappingsMock.mockImplementationOnce(async (params: any) => {
        await params.validateDirectoryGroups({
          tenant: 'tenant-1',
          managedTenantId: 'mt-1',
          entraTenantId: 'entra-1',
          partitionGroupIds: [],
          entitlementGroupIds: ['m365-grp-1'],
        });
        return { confirmedMappings: 1 };
      });
      const badEntitlementRes = await POST(
        new Request('http://localhost/api/integrations/entra/mappings/confirm', {
          method: 'POST',
          body: JSON.stringify({
            mappings: [{ managedTenantId: 'mt-1', clientId: 'client-1', mappingState: 'mapped' }],
          }),
        })
      );
      expect(badEntitlementRes.status).toBe(400);
      expect(await badEntitlementRes.json()).toMatchObject({
        success: false,
        error: 'Selected entitlement group must belong to the managed Entra tenant.',
      });

      // Revision conflict -> HTTP 409 with STALE_REVISION
      hoisted.confirmEntraMappingsMock.mockRejectedValueOnce(
        new EntraMappingRevisionConflictError('Mapping revision is stale.')
      );
      const conflictRes = await POST(
        new Request('http://localhost/api/integrations/entra/mappings/confirm', {
          method: 'POST',
          body: JSON.stringify({
            mappings: [{ managedTenantId: 'mt-1', clientId: 'client-1', mappingState: 'mapped' }],
          }),
        })
      );
      expect(conflictRes.status).toBe(409);
      expect(await conflictRes.json()).toEqual({
        success: false,
        error: 'Mapping revision is stale.',
        code: 'STALE_REVISION',
      });

      // Validation error -> HTTP 400
      hoisted.confirmEntraMappingsMock.mockRejectedValueOnce(
        new EntraMappingValidationError('Invalid criteria payload.')
      );
      const validationRes = await POST(
        new Request('http://localhost/api/integrations/entra/mappings/confirm', {
          method: 'POST',
          body: JSON.stringify({
            mappings: [{ managedTenantId: 'mt-1', clientId: 'client-1', mappingState: 'mapped' }],
          }),
        })
      );
      expect(validationRes.status).toBe(400);
      expect(await validationRes.json()).toEqual({
        success: false,
        error: 'Invalid criteria payload.',
      });

      // Closed shared-directory capability gate (rollback posture) -> HTTP 409 with SHARED_DIRECTORY_WRITES_DISABLED
      hoisted.confirmEntraMappingsMock.mockRejectedValueOnce(
        new EntraMappingValidationError(
          'Shared multi-client Entra directory mappings are not enabled.',
          'SHARED_DIRECTORY_WRITES_DISABLED'
        )
      );
      const gatedRes = await POST(
        new Request('http://localhost/api/integrations/entra/mappings/confirm', {
          method: 'POST',
          body: JSON.stringify({
            mappings: [
              { managedTenantId: 'mt-1', clientId: 'client-1', mappingState: 'mapped' },
              { managedTenantId: 'mt-1', clientId: 'client-2', mappingState: 'mapped' },
            ],
          }),
        })
      );
      expect(gatedRes.status).toBe(409);
      expect(await gatedRes.json()).toEqual({
        success: false,
        error: 'Shared multi-client Entra directory mappings are not enabled.',
        code: 'SHARED_DIRECTORY_WRITES_DISABLED',
      });
    });

    it('preserves omitted confidenceScore as undefined and forwards explicit invalid enum/config inputs for service validation', async () => {
      let capturedInput: Record<string, unknown> | null = null;
      hoisted.confirmEntraMappingsMock.mockImplementationOnce(async (params: any) => {
        capturedInput = params.mappings[0];
        return { confirmedMappings: 1 };
      });

      const { POST } = await import('../../app/api/integrations/entra/mappings/confirm/route');
      const res = await POST(
        new Request('http://localhost/api/integrations/entra/mappings/confirm', {
          method: 'POST',
          body: JSON.stringify({
            mappings: [
              {
                mappingId: 'map-1',
                managedTenantId: 'mt-1',
                clientId: 'client-1',
                mappingState: 123,
                clientPortalEntraProvisioningMode: 'bogus_mode',
                clientPortalEntitlementMembershipMode: 'direct',
                clientPortalWorkflowConfig: ['not-an-object'],
              },
            ],
          }),
        })
      );

      expect(res.status).toBe(200);
      expect(capturedInput).toMatchObject({
        mappingId: 'map-1',
        managedTenantId: 'mt-1',
        clientId: 'client-1',
        mappingState: 123,
        confidenceScore: undefined,
        clientPortalEntraProvisioningMode: 'bogus_mode',
        clientPortalEntitlementMembershipMode: 'direct',
        clientPortalWorkflowConfig: ['not-an-object'],
      });
    });
  });

  describe('GET /api/integrations/entra/mappings, preview, and groups', () => {
    it('enforces read permissions and forwards query filters on GET /api/integrations/entra/mappings', async () => {
      const { GET: getMappings } = await import('../../app/api/integrations/entra/mappings/route');
      const { GET: getPreview } = await import('../../app/api/integrations/entra/mappings/preview/route');

      hoisted.requireEntraAccessMock.mockResolvedValueOnce(
        NextResponse.json({ success: false, error: 'Forbidden' }, { status: 403 })
      );
      expect((await getMappings(new Request('http://localhost/api/integrations/entra/mappings'))).status).toBe(403);

      hoisted.requireEntraAccessMock.mockResolvedValueOnce(
        NextResponse.json({ success: false, error: 'Forbidden' }, { status: 403 })
      );
      expect((await getPreview()).status).toBe(403);

      hoisted.listConfirmedMappingsMock.mockResolvedValueOnce([
        { mappingId: 'm-1', managedTenantId: 'mt-1', clientId: 'c-1' },
      ]);
      const res = await getMappings(
        new Request(
          'http://localhost/api/integrations/entra/mappings?managedTenantId=mt-1&mappingId=m-1&clientId=c-1'
        )
      );
      expect(res.status).toBe(200);
      expect(hoisted.listConfirmedMappingsMock).toHaveBeenCalledWith('tenant-1', {
        managedTenantId: 'mt-1',
        mappingId: 'm-1',
        clientId: 'c-1',
      });

      hoisted.listConfirmedMappingsMock.mockRejectedValueOnce(new Error('invalid input syntax for type uuid'));
      const badFilterRes = await getMappings(
        new Request('http://localhost/api/integrations/entra/mappings?mappingId=not-a-uuid')
      );
      expect(badFilterRes.status).toBe(400);
      expect(await badFilterRes.json()).toMatchObject({
        success: false,
      });
    });

    it('returns security groups by default and security + M365 groups when scope=partition on GET /mappings/groups', async () => {
      const listSecurityGroupsForTenant = vi.fn(async () => [
        { id: 'sec-1', displayName: 'Beta Security' },
      ]);
      const listDirectoryGroupsForTenant = vi.fn(async () => [
        { id: 'sec-1', displayName: 'Beta Security', securityEnabled: true, groupTypes: [], kind: 'security' },
        { id: 'm365-1', displayName: 'Alpha Team', securityEnabled: false, groupTypes: ['Unified'], kind: 'microsoft365' },
      ]);
      hoisted.getProviderAdapterMock.mockReturnValue({
        listSecurityGroupsForTenant,
        listDirectoryGroupsForTenant,
      });

      const { GET } = await import('../../app/api/integrations/entra/mappings/groups/route');

      const defaultRes = await GET(
        new Request('http://localhost/api/integrations/entra/mappings/groups?managedTenantId=mt-1')
      );
      expect(defaultRes.status).toBe(200);
      expect(await defaultRes.json()).toEqual({
        success: true,
        data: { groups: [{ id: 'sec-1', displayName: 'Beta Security' }] },
      });
      expect(listSecurityGroupsForTenant).toHaveBeenCalledTimes(1);
      expect(listDirectoryGroupsForTenant).not.toHaveBeenCalled();

      const partitionRes = await GET(
        new Request(
          'http://localhost/api/integrations/entra/mappings/groups?managedTenantId=mt-1&scope=partition'
        )
      );
      expect(partitionRes.status).toBe(200);
      expect(await partitionRes.json()).toEqual({
        success: true,
        data: {
          groups: [
            { id: 'm365-1', displayName: 'Alpha Team', kind: 'microsoft365', securityEnabled: false },
            { id: 'sec-1', displayName: 'Beta Security', kind: 'security', securityEnabled: true },
          ],
        },
      });
    });
  });

  describe('Provider adapters listDirectoryGroupsForTenant', () => {
    it('DirectProviderAdapter paginates and includes security + M365 groups while excluding plain distribution lists', async () => {
      hoisted.axiosGetMock
        .mockResolvedValueOnce({
          data: {
            value: [
              { id: 'g-sec', displayName: 'Security', securityEnabled: true, groupTypes: [] },
              { id: 'g-dl', displayName: 'Plain DL', securityEnabled: false, groupTypes: [] },
            ],
            '@odata.nextLink': 'https://graph.microsoft.com/v1.0/groups?$skiptoken=page2',
          },
        })
        .mockResolvedValueOnce({
          data: {
            value: [
              { id: 'g-m365', displayName: 'Project Team', securityEnabled: false, groupTypes: ['Unified'] },
              { id: 'g-both', displayName: 'Sec Team', securityEnabled: true, groupTypes: ['Unified'] },
            ],
          },
        });

      const adapter = new DirectProviderAdapter();
      const groups = await adapter.listDirectoryGroupsForTenant({
        tenant: 'tenant-1',
        managedTenantId: 'entra-dir-1',
      });

      expect(groups).toEqual([
        { id: 'g-sec', displayName: 'Security', securityEnabled: true, groupTypes: [], kind: 'security' },
        { id: 'g-m365', displayName: 'Project Team', securityEnabled: false, groupTypes: ['Unified'], kind: 'microsoft365' },
        { id: 'g-both', displayName: 'Sec Team', securityEnabled: true, groupTypes: ['Unified'], kind: 'security_microsoft365' },
      ]);
    });

    it('CippProviderAdapter includes security + M365 groups and excludes plain distribution lists', async () => {
      hoisted.getCippCredentialsMock.mockResolvedValue({
        authType: 'legacy_api_token',
        baseUrl: 'https://cipp.example.test',
        apiToken: 'token-123',
      });
      hoisted.axiosGetMock.mockResolvedValueOnce({
        data: [
          { id: 'cipp-sec', displayName: 'Sec', securityEnabled: true, groupTypes: [] },
          { id: 'cipp-m365', displayName: 'M365', securityEnabled: false, groupTypes: ['Unified'] },
          { id: 'cipp-dl', displayName: 'DL', securityEnabled: false, groupTypes: [] },
        ],
      });

      const adapter = new CippProviderAdapter();
      const groups = await adapter.listDirectoryGroupsForTenant({
        tenant: 'tenant-1',
        managedTenantId: 'entra-dir-1',
      });

      expect(groups).toEqual([
        { id: 'cipp-sec', displayName: 'Sec', securityEnabled: true, groupTypes: [], kind: 'security' },
        { id: 'cipp-m365', displayName: 'M365', securityEnabled: false, groupTypes: ['Unified'], kind: 'microsoft365' },
      ]);
    });
  });

  describe('clientDiagnostics sibling isolation', () => {
    it('resolves each sibling client own entitlement group by mappingId instead of collapsing by managedTenantId', async () => {
      process.env.ENTRA_DIAGNOSTICS_JOB_SECRET = 'sibling-diagnostics-secret-12345';
      const siblingMappings = [
        {
          mappingId: 'map-sib-a',
          managedTenantId: 'shared-mt-1',
          entraTenantId: 'entra-shared-1',
          clientId: 'client-a',
          clientName: 'Alpha',
          displayName: 'Shared Corp',
          primaryDomain: 'shared.example.test',
          mappingState: 'mapped',
          revision: 1,
          partitionCriteria: {
            version: 1,
            groupIds: [],
            emailDomains: ['alpha.example.test'],
            upnSuffixes: [],
            departments: [],
            companyNames: [],
          },
          deactivateExcludedContacts: false,
          clientPortalEntraProvisioningMode: 'built_in',
          clientPortalEntitlementGroupId: 'grp-alpha',
          clientPortalEntitlementMembershipMode: 'transitive',
          clientPortalDefaultRoleName: null,
          clientPortalWorkflowTarget: null,
          clientPortalWorkflowConfig: null,
          sourceUserCount: 10,
          userCount: 10,
          userCountSource: 'discovery',
          userCountObservedAt: null,
          lastSyncedAt: null,
          lastRunStatus: null,
        },
        {
          mappingId: 'map-sib-b',
          managedTenantId: 'shared-mt-1',
          entraTenantId: 'entra-shared-1',
          clientId: 'client-b',
          clientName: 'Beta',
          displayName: 'Shared Corp',
          primaryDomain: 'shared.example.test',
          mappingState: 'mapped',
          revision: 1,
          partitionCriteria: {
            version: 1,
            groupIds: [],
            emailDomains: ['beta.example.test'],
            upnSuffixes: [],
            departments: [],
            companyNames: [],
          },
          deactivateExcludedContacts: true,
          clientPortalEntraProvisioningMode: 'built_in',
          clientPortalEntitlementGroupId: 'grp-beta',
          clientPortalEntitlementMembershipMode: 'transitive',
          clientPortalDefaultRoleName: null,
          clientPortalWorkflowTarget: null,
          clientPortalWorkflowConfig: null,
          sourceUserCount: 10,
          userCount: 10,
          userCountSource: 'discovery',
          userCountObservedAt: null,
          lastSyncedAt: null,
          lastRunStatus: null,
        },
      ];
      hoisted.listConfirmedMappingsMock.mockResolvedValue(siblingMappings);

      hoisted.portalConfigByWhereMock.mockImplementation((where: Record<string, unknown>) => {
        if (where.mapping_id === 'map-sib-a') {
          return {
            client_portal_entitlement_group_id: 'grp-alpha',
            client_portal_entitlement_membership_mode: 'transitive',
          };
        }
        if (where.mapping_id === 'map-sib-b') {
          return {
            client_portal_entitlement_group_id: 'grp-beta',
            client_portal_entitlement_membership_mode: 'transitive',
          };
        }
        return null;
      });

      const requestedGroupUrls: string[] = [];
      hoisted.axiosGetMock.mockImplementation(async (url: string) => {
        if (url.includes('/users?')) {
          return { status: 200, data: { value: [{ id: 'u1' }] }, headers: {} };
        }
        if (url.includes('/groups?')) {
          return { status: 200, data: { value: [{ id: 'g1' }] }, headers: {} };
        }
        if (/\/groups\/[^?]/.test(url)) {
          requestedGroupUrls.push(url);
          const id = url.includes('grp-alpha') ? 'grp-alpha' : 'grp-beta';
          return {
            status: 200,
            data: { id, displayName: `Portal ${id}`, securityEnabled: true },
            headers: {},
          };
        }
        return { status: 200, data: {}, headers: {} };
      });
      hoisted.axiosPostMock.mockResolvedValue({ status: 200, data: { value: [] }, headers: {} });

      const result = await runEntraClientAccessDiagnostics('tenant-1', 'user-1', {
        clientIds: ['client-a', 'client-b'],
      });

      expect(result.clients).toHaveLength(2);
      const alphaStep = result.clients
        .find((c) => c.clientId === 'client-a')
        ?.steps.find((s) => s.id === 'entitlement_group_resolves');
      const betaStep = result.clients
        .find((c) => c.clientId === 'client-b')
        ?.steps.find((s) => s.id === 'entitlement_group_resolves');

      expect((alphaStep?.data as { groupId?: string })?.groupId).toBe('grp-alpha');
      expect((betaStep?.data as { groupId?: string })?.groupId).toBe('grp-beta');
      expect(requestedGroupUrls.some((u) => u.includes('grp-alpha'))).toBe(true);
      expect(requestedGroupUrls.some((u) => u.includes('grp-beta'))).toBe(true);

      // Continuation bound to mappingId rejects if mappingId changed
      const token = signContinuation({
        v: 1,
        tenant: 'tenant-1',
        userId: 'user-1',
        scope: 'clients',
        connectionType: 'direct',
        connectionId: 'conn-1',
        selection: [
          {
            mappingId: 'map-sib-STALE',
            clientId: 'client-a',
            managedTenantId: 'shared-mt-1',
            entraTenantId: 'entra-shared-1',
          },
        ],
        includeUserYield: false,
        offset: 0,
        total: 1,
        recentResults: [],
        aggregate: { ok: 0, need_consent: 0, conditional_access: 0, missing_role: 0, other: 0 },
        failedCount: 0,
        warnCount: 0,
        recommendations: [],
        pending: null,
        startedAt: Date.now(),
        exp: Date.now() + 60_000,
      });

      const staleRes = await runEntraClientAccessDiagnostics('tenant-1', 'user-1', {
        continuation: token,
      });
      expect(staleRes.error).toMatch(/changed or were removed/);
    });
  });
});
