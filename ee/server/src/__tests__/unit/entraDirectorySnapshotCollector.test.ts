// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest';

const hoisted = vi.hoisted(() => ({
  axiosGet: vi.fn(),
  axiosPost: vi.fn(),
  refreshDirectToken: vi.fn(),
  refreshDirectTenantToken: vi.fn(),
  cippCredentials: {
    baseUrl: 'https://cipp.test',
    apiToken: 'super-secret-cipp-token',
  } as { baseUrl: string; apiToken: string } | null,
}));

vi.mock('axios', () => {
  const isAxiosError = (error: unknown) =>
    Boolean((error as { isAxiosError?: boolean } | null)?.isAxiosError);
  return {
    default: {
      get: hoisted.axiosGet,
      post: hoisted.axiosPost,
      isAxiosError,
    },
    get: hoisted.axiosGet,
    post: hoisted.axiosPost,
    isAxiosError,
  };
});

vi.mock('@alga-psa/core/secrets', () => ({
  getSecretProviderInstance: vi.fn(async () => ({
    getTenantSecret: vi.fn(async (_tenant: string, key: string) => {
      if (key === 'entra_direct_access_token') return 'partner-secret-token';
      if (key === 'entra_direct_token_expires_at') {
        return new Date(Date.now() + 3600_000).toISOString();
      }
      return null;
    }),
  })),
}));

vi.mock('@ee/lib/integrations/entra/auth/refreshDirectToken', () => ({
  refreshEntraDirectToken: hoisted.refreshDirectToken,
  refreshEntraDirectAccessTokenForTenant: hoisted.refreshDirectTenantToken,
}));

vi.mock('@ee/lib/integrations/entra/providers/cipp/cippSecretStore', () => ({
  getEntraCippCredentials: vi.fn(async () => hoisted.cippCredentials),
  saveEntraCippCredentials: vi.fn(),
  clearEntraCippCredentials: vi.fn(),
}));

import { DirectProviderAdapter } from '@ee/lib/integrations/entra/providers/direct/directProviderAdapter';
import { CippProviderAdapter } from '@ee/lib/integrations/entra/providers/cipp/cippProviderAdapter';
import {
  resolveDirectorySnapshotOwnership,
  type EntraSiblingMappingRule,
} from '@ee/lib/integrations/entra/ownership';

const ENTRA_TENANT_ID = '22222222-2222-4222-8222-222222222222';
const SEC_GROUP_ID = 'aaaaaaaa-1111-4111-8111-111111111111';
const M365_GROUP_ID = 'bbbbbbbb-2222-4222-8222-222222222222';
const EMPTY_GROUP_ID = 'cccccccc-3333-4333-8333-333333333333';
const ELIG_INCLUDE_GROUP_ID = 'dddddddd-4444-4444-8444-444444444444';
const ELIG_EXCLUDE_GROUP_ID = 'eeeeeeee-5555-4555-8555-555555555555';

function makeAxiosHttpError(
  status: number,
  data: unknown,
  authHeader = 'Bearer super-secret-graph-token'
) {
  return Object.assign(new Error(`Request failed with status code ${status}`), {
    isAxiosError: true,
    config: {
      headers: {
        Authorization: authHeader,
        'X-API-KEY': 'super-secret-cipp-token',
      },
    },
    response: {
      status,
      data,
    },
  });
}

describe('Entra Directory Snapshot Collector & T006 Completeness (S3)', () => {
  beforeEach(() => {
    process.env.MICROSOFT_GRAPH_BASE_URL = 'https://graph.test/v1.0';
    delete process.env.ENTRA_DIRECT_SMOKE_SELF_TENANT_MODE;
    hoisted.axiosGet.mockReset();
    hoisted.axiosPost.mockReset();
    hoisted.refreshDirectToken.mockReset();
    hoisted.refreshDirectTenantToken.mockReset();
    hoisted.refreshDirectTenantToken.mockResolvedValue({
      accessToken: 'super-secret-graph-token',
      refreshToken: 'refresh-token',
      expiresAt: new Date(Date.now() + 3600_000).toISOString(),
      scope: null,
    });
    hoisted.cippCredentials = {
      baseUrl: 'https://cipp.test',
      apiToken: 'super-secret-cipp-token',
    };
  });

  describe('F009: DirectProviderAdapter coherent full snapshot collection', () => {
    it('collects multi-page users (department, companyName, deduplicated license SKUs), security + M365 Unified groups, and confirmed empty memberships', async () => {
      const siblingMappings: EntraSiblingMappingRule[] = [
        {
          clientId: 'client-alpha',
          mappingId: 'map-alpha',
          partitionCriteria: {
            version: 1,
            groupIds: [SEC_GROUP_ID.toUpperCase()],
            departments: ['Engineering'],
          },
        },
        {
          clientId: 'client-beta',
          mappingId: 'map-beta',
          partitionCriteria: {
            version: 1,
            groupIds: [M365_GROUP_ID],
            companyNames: ['Beta LLC'],
          },
        },
      ];

      hoisted.axiosGet.mockImplementation(async (url: string) => {
        if (url.startsWith('https://graph.test/v1.0/users?$select=')) {
          expect(url).toContain('department');
          expect(url).toContain('companyName');
          expect(url).toContain('assignedLicenses');
          return {
            data: {
              value: [
                {
                  id: 'u-alpha',
                  displayName: 'Alice Alpha',
                  mail: 'alice@alpha.example',
                  userPrincipalName: 'alice@holding.onmicrosoft.com',
                  accountEnabled: true,
                  userType: 'Member',
                  department: ' Engineering ',
                  companyName: 'Alpha Inc',
                  assignedLicenses: [
                    { skuId: 'SKU-E5' },
                    { skuId: 'sku-e5' },
                    { skuId: 'SKU-DEFENDER' },
                  ],
                },
                {
                  id: 'u-beta',
                  displayName: 'Bob Beta',
                  mail: null,
                  userPrincipalName: 'bob@beta.example',
                  accountEnabled: true,
                  userType: 'Member',
                  department: null,
                  companyName: 'Beta LLC',
                  assignedLicenses: [],
                },
              ],
              '@odata.nextLink': 'https://graph.test/v1.0/users?$skiptoken=page-2',
            },
          };
        }

        if (url === 'https://graph.test/v1.0/users?$skiptoken=page-2') {
          return {
            data: {
              value: [
                {
                  id: 'u-no-license-field',
                  displayName: 'Carol UnknownLic',
                  mail: 'carol@other.example',
                  userPrincipalName: 'carol@other.example',
                  accountEnabled: true,
                  userType: 'Member',
                  department: 'Ops',
                  companyName: 'Other Co',
                },
              ],
            },
          };
        }

        if (url.startsWith('https://graph.test/v1.0/groups?$select=id,displayName,securityEnabled,groupTypes')) {
          return {
            data: {
              value: [
                {
                  id: SEC_GROUP_ID,
                  displayName: 'Alpha Security',
                  securityEnabled: true,
                  groupTypes: [],
                },
                {
                  id: M365_GROUP_ID,
                  displayName: 'Beta Microsoft 365',
                  securityEnabled: false,
                  groupTypes: ['Unified'],
                },
                {
                  id: 'dist-list-ignored',
                  displayName: 'Distribution List',
                  securityEnabled: false,
                  groupTypes: [],
                },
                {
                  id: EMPTY_GROUP_ID,
                  displayName: 'Empty M365 Security',
                  securityEnabled: true,
                  groupTypes: ['Unified'],
                },
              ],
            },
          };
        }

        if (
          url
            .toLowerCase()
            .includes(`/groups/${SEC_GROUP_ID}/transitivemembers/microsoft.graph.user`)
        ) {
          return {
            data: {
              value: [{ id: 'u-alpha' }],
              '@odata.nextLink': `https://graph.test/v1.0/groups/${SEC_GROUP_ID}/transitiveMembers?$skiptoken=2`,
            },
          };
        }

        if (url === `https://graph.test/v1.0/groups/${SEC_GROUP_ID}/transitiveMembers?$skiptoken=2`) {
          return {
            data: { value: [{ id: 'u-alpha-nested' }] },
          };
        }

        if (url.includes(`/groups/${M365_GROUP_ID}/transitiveMembers/microsoft.graph.user`)) {
          return {
            data: { value: [{ id: 'u-beta' }] },
          };
        }

        if (url.includes(`/groups/${EMPTY_GROUP_ID}/transitiveMembers/microsoft.graph.user`)) {
          return {
            data: { value: [] },
          };
        }

        throw new Error(`Unexpected GET URL: ${url}`);
      });

      const adapter = new DirectProviderAdapter();
      const snapshot = await adapter.collectDirectorySnapshot({
        tenant: 'msp-1',
        managedTenantId: 'managed-row-1',
        entraTenantId: ENTRA_TENANT_ID,
        siblingMappings,
        requestedGroupIds: [EMPTY_GROUP_ID],
      });

      expect(snapshot.complete).toBe(true);
      expect(snapshot.incompleteReasons).toEqual([]);
      expect(snapshot.freshReadIdentityIds).toEqual([]);
      expect(snapshot.entraTenantId).toBe(ENTRA_TENANT_ID);
      expect(snapshot.managedTenantId).toBe('managed-row-1');
      // External Entra tenant ID must be used for Graph token authority, never the internal managed row ID.
      expect(hoisted.refreshDirectTenantToken).toHaveBeenCalledWith('msp-1', ENTRA_TENANT_ID);
      expect(hoisted.refreshDirectTenantToken).not.toHaveBeenCalledWith('msp-1', 'managed-row-1');
      expect(snapshot.connectionType).toBe('direct');
      expect(snapshot.readMode).toBe('full');
      expect(snapshot.snapshotId).toMatch(/^[0-9a-f-]{36}$/);
      expect(snapshot.revision).toMatch(/^snap_v1_[0-9a-f]{24}$/);

      // Users & license SKU semantics ([] vs null, deduplicated, mail kept distinct from UPN)
      expect(snapshot.users.status).toBe('complete');
      expect(snapshot.users.pages).toBe(2);
      expect(snapshot.users.items).toHaveLength(3);

      const alice = snapshot.users.items.find((u) => u.entraObjectId === 'u-alpha')!;
      expect(alice.department).toBe('Engineering');
      expect(alice.companyName).toBe('Alpha Inc');
      expect(alice.assignedLicenseSkuIds).toEqual(['sku-defender', 'sku-e5']);
      expect(alice.assignedLicenseCount).toBe(3);
      expect(alice.email).toBe('alice@alpha.example');
      expect(alice.userPrincipalName).toBe('alice@holding.onmicrosoft.com');
      expect(alice.directoryStatus).toBe('active');
      expect(alice.completeness).toEqual({ status: 'complete' });

      const bob = snapshot.users.items.find((u) => u.entraObjectId === 'u-beta')!;
      expect(bob.email).toBeNull();
      expect(bob.userPrincipalName).toBe('bob@beta.example');
      expect(bob.companyName).toBe('Beta LLC');
      expect(bob.assignedLicenseSkuIds).toEqual([]);
      expect(bob.assignedLicenseCount).toBe(0);

      const carol = snapshot.users.items.find((u) => u.entraObjectId === 'u-no-license-field')!;
      expect(carol.assignedLicenseSkuIds).toBeNull();
      expect(carol.assignedLicenseCount).toBeNull();

      // Group catalog includes security + M365 Unified and excludes plain distribution list
      expect(snapshot.groups.status).toBe('known');
      expect(snapshot.groups.groups.map((g) => ({ id: g.id, kind: g.kind }))).toEqual([
        { id: SEC_GROUP_ID, kind: 'security' },
        { id: M365_GROUP_ID, kind: 'microsoft365' },
        { id: EMPTY_GROUP_ID, kind: 'security_microsoft365' },
      ]);

      // Group memberships distinguish paginated sets and confirmed empty sets
      expect(snapshot.groupMemberships[SEC_GROUP_ID]).toEqual({
        status: 'known',
        groupId: SEC_GROUP_ID,
        memberObjectIds: ['u-alpha', 'u-alpha-nested'],
        pages: 2,
      });
      expect(snapshot.groupMemberships[M365_GROUP_ID]).toEqual({
        status: 'known',
        groupId: M365_GROUP_ID,
        memberObjectIds: ['u-beta'],
        pages: 1,
      });
      expect(snapshot.groupMemberships[EMPTY_GROUP_ID]).toEqual({
        status: 'known',
        groupId: EMPTY_GROUP_ID,
        memberObjectIds: [],
        pages: 1,
      });

      // Shared mailbox detection explicitly unknown on Direct (never collapsed to empty known set)
      expect(snapshot.sharedMailboxes.status).toBe('unknown');

      // Feed directly into the pure resolver
      const resolution = resolveDirectorySnapshotOwnership({
        snapshot,
        mappings: siblingMappings,
      });
      expect(resolution.snapshotComplete).toBe(true);
      expect(
        resolution.decisions.map((d) => ({
          id: d.identity.entraObjectId,
          outcome: d.outcome,
          clientId: d.outcome === 'owned' ? d.owner.clientId : null,
        }))
      ).toEqual([
        { id: 'u-alpha', outcome: 'owned', clientId: 'client-alpha' },
        { id: 'u-beta', outcome: 'owned', clientId: 'client-beta' },
        { id: 'u-no-license-field', outcome: 'unassigned', clientId: null },
      ]);
    });

    it('sanitizes Graph errors without leaking Authorization tokens or raw AxiosError dumps', async () => {
      hoisted.axiosGet.mockRejectedValue(
        makeAxiosHttpError(
          503,
          { error: { code: 'ServiceUnavailable', message: 'Temporarily busy' } },
          'Bearer TOP-SECRET-DO-NOT-LEAK'
        )
      );

      const snapshot = await new DirectProviderAdapter().collectDirectorySnapshot({
        tenant: 'msp-1',
        managedTenantId: ENTRA_TENANT_ID,
        requestedGroupIds: [SEC_GROUP_ID],
      });

      expect(snapshot.complete).toBe(false);
      expect(snapshot.users.status).toBe('incomplete');
      expect(snapshot.users.detail).toContain('HTTP 503');
      expect(snapshot.users.detail).toContain('ServiceUnavailable');
      const serialized = JSON.stringify(snapshot);
      expect(serialized).not.toContain('TOP-SECRET-DO-NOT-LEAK');
      expect(serialized).not.toContain('Authorization');
    });
  });

  describe('F009: CippProviderAdapter coherent snapshot collection', () => {
    it('extracts department, companyName, license SKUs, M365+security groups, shared mailboxes, and fetches /api/listusergroups once per user across multiple groups', async () => {
      const siblingMappings: EntraSiblingMappingRule[] = [
        {
          clientId: 'client-a',
          mappingId: 'map-a',
          partitionCriteria: { version: 1, groupIds: [SEC_GROUP_ID] },
        },
        {
          clientId: 'client-b',
          mappingId: 'map-b',
          partitionCriteria: { version: 1, groupIds: [M365_GROUP_ID] },
        },
      ];

      let listUserGroupsCalls = 0;

      hoisted.axiosGet.mockImplementation(async (url: string) => {
        if (url.includes('/api/listusers?tenantFilter=')) {
          return {
            data: [
              {
                id: 'u-1',
                displayName: 'Alice CIPP',
                mail: 'alice@a.example',
                userPrincipalName: 'alice@a.example',
                accountEnabled: true,
                UserType: 'Member',
                Department: 'Sales',
                CompanyName: 'Alpha Co',
                AssignedLicenses: [{ SkuId: 'SKU-1' }, { skuId: 'sku-1' }, { SkuId: 'SKU-2' }],
              },
              {
                id: 'u-2',
                displayName: 'Shared Desk',
                mail: 'desk@b.example',
                userPrincipalName: 'desk@b.example',
                accountEnabled: false,
                userType: 'Member',
                department: 'Support',
                companyName: 'Beta Co',
                assignedLicenses: [],
              },
              {
                id: 'u-3',
                displayName: 'Carol NoLicField',
                mail: 'carol@c.example',
                userPrincipalName: 'carol@c.example',
                accountEnabled: true,
              },
            ],
          };
        }

        if (url.includes('/api/ListMailboxes?tenantFilter=')) {
          return {
            data: [
              { ExternalDirectoryObjectId: 'u-2', RecipientTypeDetails: 'SharedMailbox' },
            ],
          };
        }

        if (url.includes('/api/listgroups?tenantFilter=')) {
          return {
            data: [
              { id: SEC_GROUP_ID, displayName: 'Sec Group', securityEnabled: true, groupTypes: [] },
              {
                id: M365_GROUP_ID,
                displayName: 'M365 Unified',
                securityEnabled: false,
                groupTypes: ['Unified'],
              },
              {
                id: 'dist-only',
                displayName: 'Distribution List',
                securityEnabled: false,
                groupTypes: [],
              },
            ],
          };
        }

        if (url.includes('/api/listusergroups?tenantFilter=')) {
          listUserGroupsCalls += 1;
          if (url.includes('userId=u-1')) {
            return { data: [{ id: SEC_GROUP_ID, DisplayName: 'Sec Group' }] };
          }
          if (url.includes('userId=u-2')) {
            return { data: [{ id: M365_GROUP_ID, DisplayName: 'M365 Unified' }] };
          }
          return { data: [] };
        }

        throw new Error(`Unexpected CIPP GET URL: ${url}`);
      });

      const adapter = new CippProviderAdapter();
      const snapshot = await adapter.collectDirectorySnapshot({
        tenant: 'msp-cipp',
        managedTenantId: 'managed-row-1',
        entraTenantId: ENTRA_TENANT_ID,
        siblingMappings,
        requestedGroupIds: [EMPTY_GROUP_ID],
      });

      // Single pass per user: 3 users x 1 call = 3 calls (NOT 3 users x 3 groups = 9)
      expect(listUserGroupsCalls).toBe(3);
      expect(snapshot.complete).toBe(true);
      expect(snapshot.connectionType).toBe('cipp');
      expect(snapshot.managedTenantId).toBe('managed-row-1');
      expect(snapshot.entraTenantId).toBe(ENTRA_TENANT_ID);
      expect(snapshot.users.status).toBe('complete');

      // Every CIPP request must scope tenantFilter to the external Entra tenant ID, never the internal row ID.
      const requestedUrls = hoisted.axiosGet.mock.calls.map((call) => String(call[0]));
      expect(requestedUrls.length).toBeGreaterThan(0);
      for (const url of requestedUrls) {
        expect(url).toContain(`tenantFilter=${encodeURIComponent(ENTRA_TENANT_ID)}`);
        expect(url).not.toContain('tenantFilter=managed-row-1');
      }

      const u1 = snapshot.users.items.find((u) => u.entraObjectId === 'u-1')!;
      expect(u1.department).toBe('Sales');
      expect(u1.companyName).toBe('Alpha Co');
      expect(u1.assignedLicenseSkuIds).toEqual(['sku-1', 'sku-2']);
      expect(u1.userType).toBe('Member');

      const u2 = snapshot.users.items.find((u) => u.entraObjectId === 'u-2')!;
      expect(u2.mailboxKind).toBe('shared');
      expect(u2.assignedLicenseSkuIds).toEqual([]);

      const u3 = snapshot.users.items.find((u) => u.entraObjectId === 'u-3')!;
      expect(u3.assignedLicenseSkuIds).toBeNull();

      // Group catalog includes security + Unified, excludes distribution list
      expect(snapshot.groups.status).toBe('known');
      expect(snapshot.groups.groups.map((g) => g.id)).toEqual([SEC_GROUP_ID, M365_GROUP_ID]);

      // Group memberships include confirmed empty group
      expect(snapshot.groupMemberships[SEC_GROUP_ID]).toMatchObject({
        status: 'known',
        memberObjectIds: ['u-1'],
      });
      expect(snapshot.groupMemberships[M365_GROUP_ID]).toMatchObject({
        status: 'known',
        memberObjectIds: ['u-2'],
      });
      expect(snapshot.groupMemberships[EMPTY_GROUP_ID]).toMatchObject({
        status: 'known',
        memberObjectIds: [],
      });

      expect(snapshot.sharedMailboxes).toEqual({
        status: 'known',
        mailboxObjectIds: ['u-2'],
      });

      // Resolver respects protected shared mailbox with importSharedMailboxes=true
      const resolved = resolveDirectorySnapshotOwnership({
        snapshot,
        mappings: siblingMappings,
        filterOptions: { importSharedMailboxes: true },
      });
      expect(resolved.decisions.find((d) => d.identity.entraObjectId === 'u-1')?.outcome).toBe(
        'owned'
      );
      expect(resolved.decisions.find((d) => d.identity.entraObjectId === 'u-2')?.outcome).toBe(
        'owned'
      );
      expect(resolved.decisions.find((d) => d.identity.entraObjectId === 'u-3')?.outcome).toBe(
        'unassigned'
      );
    });

    it('marks users incomplete on malformed /api/listusers payload and never collapses unavailable ListMailboxes into empty known set', async () => {
      hoisted.axiosGet.mockImplementation(async (url: string) => {
        if (url.includes('/api/listusers')) {
          return { data: { unexpected: 'not-a-list' } };
        }
        if (url.includes('/api/ListMailboxes')) {
          throw makeAxiosHttpError(403, { error: 'Forbidden' });
        }
        if (url.includes('/api/listgroups')) {
          return { data: [] };
        }
        throw new Error(`Unexpected URL: ${url}`);
      });

      const snapshot = await new CippProviderAdapter().collectDirectorySnapshot({
        tenant: 'msp-cipp',
        managedTenantId: ENTRA_TENANT_ID,
        requestedGroupIds: [SEC_GROUP_ID],
      });

      expect(snapshot.complete).toBe(false);
      expect(snapshot.users.status).toBe('incomplete');
      expect(snapshot.users.reasons).toContain('invalid_payload');
      expect(snapshot.groupMemberships[SEC_GROUP_ID]?.status).toBe('unknown');
      expect(snapshot.sharedMailboxes.status).toBe('unknown');
    });

    it('marks affected group memberships unknown and failed user incomplete when one user /api/listusergroups fails (never leaking tokens)', async () => {
      hoisted.axiosGet.mockImplementation(async (url: string) => {
        if (url.includes('/api/listusers')) {
          return {
            data: [
              { id: 'u-ok', mail: 'ok@a.example', userPrincipalName: 'ok@a.example', accountEnabled: true },
              { id: 'u-fail', mail: 'fail@a.example', userPrincipalName: 'fail@a.example', accountEnabled: true },
            ],
          };
        }
        if (url.includes('/api/ListMailboxes')) {
          return { data: [] };
        }
        if (url.includes('/api/listgroups')) {
          return { data: [{ id: SEC_GROUP_ID, displayName: 'Sec', securityEnabled: true }] };
        }
        if (url.includes('/api/listusergroups') && url.includes('userId=u-ok')) {
          return { data: [{ id: SEC_GROUP_ID }] };
        }
        if (url.includes('/api/listusergroups') && url.includes('userId=u-fail')) {
          throw makeAxiosHttpError(502, { error: 'Bad Gateway' });
        }
        throw new Error(`Unexpected URL: ${url}`);
      });

      const snapshot = await new CippProviderAdapter().collectDirectorySnapshot({
        tenant: 'msp-cipp',
        managedTenantId: ENTRA_TENANT_ID,
        requestedGroupIds: [SEC_GROUP_ID, M365_GROUP_ID],
      });

      expect(snapshot.complete).toBe(false);
      expect(snapshot.groupMemberships[SEC_GROUP_ID]?.status).toBe('unknown');
      expect(snapshot.groupMemberships[M365_GROUP_ID]?.status).toBe('unknown');
      expect(snapshot.freshReadIdentityIds).toContain('u-fail');

      const failedUser = snapshot.users.items.find((u) => u.entraObjectId === 'u-fail')!;
      expect(failedUser.completeness.status).toBe('incomplete');

      const serialized = JSON.stringify(snapshot);
      expect(serialized).not.toContain('super-secret-cipp-token');

      const resolved = resolveDirectorySnapshotOwnership({
        snapshot,
        mappings: [
          {
            clientId: 'client-a',
            mappingId: 'map-a',
            partitionCriteria: { version: 1, groupIds: [SEC_GROUP_ID] },
          },
        ],
      });

      expect(resolved.decisions.every((d) => d.outcome === 'deferred')).toBe(true);
      expect(resolved.decisions.filter((d) => d.outcome === 'departed')).toHaveLength(0);
    });

    it('marks CIPP delta reads incomplete and requires fresh full read when delta mode is requested', async () => {
      const snapshot = await new CippProviderAdapter().collectDirectorySnapshot({
        tenant: 'msp-cipp',
        managedTenantId: ENTRA_TENANT_ID,
        readMode: 'delta',
        requestedGroupIds: [SEC_GROUP_ID],
      });

      expect(snapshot.complete).toBe(false);
      expect(snapshot.users.status).toBe('incomplete');
      expect(snapshot.incompleteReasons).toContain('delta_not_supported');
      expect(snapshot.incompleteReasons).toContain('missing_prior_facts');
      expect(snapshot.groupMemberships[SEC_GROUP_ID]?.status).toBe('unknown');

      const resolved = resolveDirectorySnapshotOwnership({
        snapshot,
        mappings: [
          {
            clientId: 'client-a',
            mappingId: 'map-a',
            partitionCriteria: { version: 1, groupIds: [SEC_GROUP_ID] },
          },
        ],
        knownIdentityIds: ['u-existing-1'],
      });
      expect(resolved.decisions).toHaveLength(1);
      expect(resolved.decisions[0]?.outcome).toBe('deferred');
      expect(resolved.decisions.filter((d) => d.outcome === 'departed')).toHaveLength(0);
    });
  });

  describe('T006: Missing Graph page, failed group read, incomplete delta, confirmed departures, and protected shared mailbox', () => {
    it('T006.1 (missing Graph page): mid-stream page 2 failure marks users incomplete, defers absent prior identities, and produces zero inferred departures', async () => {
      hoisted.axiosGet.mockImplementation(async (url: string) => {
        if (url.startsWith('https://graph.test/v1.0/users?$select=')) {
          return {
            data: {
              value: [
                {
                  id: 'u-page-1',
                  mail: 'alice@acme.example',
                  userPrincipalName: 'alice@acme.example',
                  accountEnabled: true,
                  assignedLicenses: [{ skuId: 'sku-1' }],
                },
              ],
              '@odata.nextLink': 'https://graph.test/v1.0/users?$skiptoken=page-2',
            },
          };
        }
        if (url === 'https://graph.test/v1.0/users?$skiptoken=page-2') {
          throw makeAxiosHttpError(500, { error: { code: 'InternalServerError', message: 'Page 2 failed' } });
        }
        if (url.startsWith('https://graph.test/v1.0/groups?$select=')) {
          return { data: { value: [] } };
        }
        throw new Error(`Unexpected URL: ${url}`);
      });

      const snapshot = await new DirectProviderAdapter().collectDirectorySnapshot({
        tenant: 'msp-1',
        managedTenantId: ENTRA_TENANT_ID,
      });

      expect(snapshot.complete).toBe(false);
      expect(snapshot.users.status).toBe('incomplete');
      expect(snapshot.users.pages).toBe(1);
      expect(snapshot.users.reasons).toContain('missing_page');
      expect(snapshot.users.reasons).toContain('page_fetch_failed');

      const resolved = resolveDirectorySnapshotOwnership({
        snapshot,
        mappings: [
          {
            clientId: 'client-acme',
            mappingId: 'map-acme',
            partitionCriteria: { version: 1, mailDomains: ['acme.example'] },
          },
        ],
        knownIdentityIds: ['u-page-1', 'u-page-2-prior-contact'],
      });

      expect(resolved.snapshotComplete).toBe(false);
      expect(resolved.decisions.filter((d) => d.outcome === 'departed')).toHaveLength(0);

      const page2Missing = resolved.decisions.find(
        (d) => d.identity.entraObjectId === 'u-page-2-prior-contact'
      );
      expect(page2Missing?.outcome).toBe('deferred');
      if (page2Missing?.outcome === 'deferred') {
        expect(page2Missing.reason).toBe('incomplete_directory_read');
        expect(page2Missing.freshReadRequired).toBe(true);
      }
    });

    it('T006.1b (truncated page budget): stopping with unfollowed @odata.nextLink yields incomplete users and zero inferred departures', async () => {
      hoisted.axiosGet.mockImplementation(async (url: string) => {
        if (url.startsWith('https://graph.test/v1.0/users?$select=')) {
          return {
            data: {
              value: [
                {
                  id: 'u-1',
                  mail: 'u1@acme.example',
                  userPrincipalName: 'u1@acme.example',
                  accountEnabled: true,
                },
              ],
              '@odata.nextLink': 'https://graph.test/v1.0/users?$skiptoken=2',
            },
          };
        }
        if (url.startsWith('https://graph.test/v1.0/groups?$select=')) {
          return { data: { value: [] } };
        }
        throw new Error(`Unexpected URL: ${url}`);
      });

      const snapshot = await new DirectProviderAdapter().collectDirectorySnapshot({
        tenant: 'msp-1',
        managedTenantId: ENTRA_TENANT_ID,
        maxUserPages: 1,
      });

      expect(snapshot.complete).toBe(false);
      expect(snapshot.users.status).toBe('incomplete');
      expect(snapshot.users.reasons).toContain('truncated');
      expect(snapshot.users.reasons).toContain('missing_page');

      const resolved = resolveDirectorySnapshotOwnership({
        snapshot,
        mappings: [
          {
            clientId: 'client-acme',
            mappingId: 'map-acme',
            partitionCriteria: { version: 1, mailDomains: ['acme.example'] },
          },
        ],
        knownIdentityIds: ['u-1', 'u-on-page-2'],
      });

      expect(resolved.decisions.filter((d) => d.outcome === 'departed')).toHaveLength(0);
      expect(
        resolved.decisions.find((d) => d.identity.entraObjectId === 'u-on-page-2')?.outcome
      ).toBe('deferred');
    });

    it('T006.2 (failed group read): failed security/M365 group member read yields unknown status and deferred outcome (never excluded or departed) while unrelated deterministic non-matches stay clean', async () => {
      const siblingMappings: EntraSiblingMappingRule[] = [
        {
          clientId: 'client-alpha',
          mappingId: 'map-alpha',
          partitionCriteria: { version: 1, mailDomains: ['alpha.example'] },
        },
        {
          clientId: 'client-beta',
          mappingId: 'map-beta',
          partitionCriteria: {
            version: 1,
            mailDomains: ['beta.example'],
            groupIds: [M365_GROUP_ID],
          },
        },
        {
          clientId: 'client-gamma',
          mappingId: 'map-gamma',
          partitionCriteria: { version: 1, groupIds: [SEC_GROUP_ID] },
        },
      ];

      hoisted.axiosGet.mockImplementation(async (url: string) => {
        if (url.startsWith('https://graph.test/v1.0/users?$select=')) {
          return {
            data: {
              value: [
                {
                  id: 'u-alpha-only',
                  mail: 'alice@alpha.example',
                  userPrincipalName: 'alice@alpha.example',
                  accountEnabled: true,
                },
                {
                  id: 'u-beta-needs-m365',
                  mail: 'bob@beta.example',
                  userPrincipalName: 'bob@beta.example',
                  accountEnabled: true,
                },
              ],
            },
          };
        }
        if (url.startsWith('https://graph.test/v1.0/groups?$select=')) {
          return {
            data: {
              value: [
                { id: SEC_GROUP_ID, displayName: 'Gamma Sec', securityEnabled: true, groupTypes: [] },
                { id: M365_GROUP_ID, displayName: 'Beta M365', securityEnabled: false, groupTypes: ['Unified'] },
              ],
            },
          };
        }
        if (url.includes(`/groups/${SEC_GROUP_ID}/transitiveMembers`)) {
          // Confirmed empty group!
          return { data: { value: [] } };
        }
        if (url.includes(`/groups/${M365_GROUP_ID}/transitiveMembers`)) {
          // Page 1 succeeds, page 2 fails!
          if (url.includes('$skiptoken=2')) {
            throw makeAxiosHttpError(503, { error: { code: 'ServiceUnavailable', message: 'Throttled' } });
          }
          return {
            data: {
              value: [{ id: 'u-someone-else' }],
              '@odata.nextLink': `https://graph.test/v1.0/groups/${M365_GROUP_ID}/transitiveMembers?$skiptoken=2`,
            },
          };
        }
        if (url.includes(`/groups/${ELIG_INCLUDE_GROUP_ID}/transitiveMembers`)) {
          throw makeAxiosHttpError(500, { error: { code: 'UnknownError', message: 'Boom' } });
        }
        throw new Error(`Unexpected URL: ${url}`);
      });

      const snapshot = await new DirectProviderAdapter().collectDirectorySnapshot({
        tenant: 'msp-1',
        managedTenantId: ENTRA_TENANT_ID,
        siblingMappings,
        includeGroupIds: [ELIG_INCLUDE_GROUP_ID],
      });

      expect(snapshot.complete).toBe(false);
      // Confirmed empty security group is 'known'
      expect(snapshot.groupMemberships[SEC_GROUP_ID]).toEqual({
        status: 'known',
        groupId: SEC_GROUP_ID,
        memberObjectIds: [],
        pages: 1,
      });
      // Failed M365 group is 'unknown' with 'missing_page' (NOT partial 'known'!)
      expect(snapshot.groupMemberships[M365_GROUP_ID]).toMatchObject({
        status: 'unknown',
        groupId: M365_GROUP_ID,
        reason: 'missing_page',
      });
      expect(snapshot.groupMemberships[ELIG_INCLUDE_GROUP_ID]).toMatchObject({
        status: 'unknown',
        groupId: ELIG_INCLUDE_GROUP_ID,
        reason: 'group_read_failed',
      });

      // Without the failing eligibility include group: u-alpha-only short-circuits client-beta on mailDomains
      // and resolves deterministically to owned/client-alpha, while u-beta-needs-m365 defers!
      const resolvedPartition = resolveDirectorySnapshotOwnership({
        snapshot,
        mappings: siblingMappings,
      });
      expect(resolvedPartition.decisions.filter((d) => d.outcome === 'departed')).toHaveLength(0);

      const alphaDecision = resolvedPartition.decisions.find(
        (d) => d.identity.entraObjectId === 'u-alpha-only'
      );
      expect(alphaDecision?.outcome).toBe('owned');

      const betaDecision = resolvedPartition.decisions.find(
        (d) => d.identity.entraObjectId === 'u-beta-needs-m365'
      );
      expect(betaDecision?.outcome).toBe('deferred');
      if (betaDecision?.outcome === 'deferred') {
        expect(betaDecision.reason).toBe('unknown_group_membership');
        expect(betaDecision.missingFacts).toContain(`group:${M365_GROUP_ID}`);
      }

      // With the failing eligibility includeGroupIds enabled: neither user is silently excluded as not_in_included_group!
      const resolvedEligibility = resolveDirectorySnapshotOwnership({
        snapshot,
        mappings: siblingMappings,
        filterOptions: { includeGroupIds: [ELIG_INCLUDE_GROUP_ID] },
      });
      expect(resolvedEligibility.decisions.every((d) => d.outcome === 'deferred')).toBe(true);
      for (const decision of resolvedEligibility.decisions) {
        if (decision.outcome === 'deferred') {
          expect(decision.reason).toBe('unknown_eligibility_group');
        }
      }
    });

    it('T006.3a (incomplete delta missing prior facts): marks affected identity freshReadRequired and defers with zero inferred departures', async () => {
      const siblingMappings: EntraSiblingMappingRule[] = [
        {
          clientId: 'client-alpha',
          mappingId: 'map-alpha',
          partitionCriteria: { version: 1, groupIds: [SEC_GROUP_ID], departments: ['Engineering'] },
        },
        {
          clientId: 'client-beta',
          mappingId: 'map-beta',
          partitionCriteria: { version: 1, groupIds: [M365_GROUP_ID] },
        },
      ];

      // Prior snapshot only has groupMembership for SEC_GROUP_ID (missing M365_GROUP_ID) and lacks 'u-partial-no-prior'
      const priorSnapshot = {
        snapshotId: 'prior-1',
        revision: 'snap_v1_prior',
        collectedAt: '2026-12-19T00:00:00.000Z',
        entraTenantId: ENTRA_TENANT_ID,
        managedTenantId: ENTRA_TENANT_ID,
        connectionType: 'direct' as const,
        readMode: 'full' as const,
        membershipMode: 'transitive' as const,
        deltaLink: 'https://graph.test/v1.0/users/delta?$deltatoken=tok-1',
        priorSnapshotRevision: null,
        requestedGroupIds: [SEC_GROUP_ID],
        users: {
          status: 'complete' as const,
          pages: 1,
          reasons: [],
          items: [
            {
              entraTenantId: ENTRA_TENANT_ID,
              entraObjectId: 'u-changed',
              userPrincipalName: 'changed@alpha.example',
              email: 'changed@alpha.example',
              displayName: 'Changed User',
              givenName: 'Changed',
              surname: 'User',
              accountEnabled: true,
              userType: 'Member' as const,
              assignedLicenseCount: 1,
              jobTitle: null,
              mobilePhone: null,
              businessPhones: [],
              department: 'Engineering',
              companyName: 'Alpha',
              assignedLicenseSkuIds: ['sku-1'],
              directoryStatus: 'active' as const,
              completeness: { status: 'complete' as const },
              raw: {},
            },
          ],
        },
        groups: { status: 'known' as const, groups: [], pages: 1 },
        groupMemberships: {
          [SEC_GROUP_ID]: {
            status: 'known' as const,
            groupId: SEC_GROUP_ID,
            memberObjectIds: ['u-changed'],
            pages: 1,
          },
        },
        sharedMailboxes: { status: 'unknown' as const, reason: 'unavailable' as const },
        complete: true,
        incompleteReasons: [],
        freshReadIdentityIds: [],
      };

      hoisted.axiosGet.mockImplementation(async (url: string) => {
        if (url === 'https://graph.test/v1.0/users/delta?$deltatoken=tok-1') {
          return {
            data: {
              value: [
                // Partial delta update for user WITH prior record, while sibling B's prior group is missing
                { id: 'u-changed', displayName: 'Changed User v2' },
                // Partial delta update for user WITHOUT prior record (omits mail, UPN, department, accountEnabled)
                { id: 'u-partial-no-prior', department: 'Engineering' },
              ],
              '@odata.deltaLink': 'https://graph.test/v1.0/users/delta?$deltatoken=tok-2',
            },
          };
        }
        if (url.startsWith('https://graph.test/v1.0/groups?$select=')) {
          return { data: { value: [] } };
        }
        throw new Error(`Unexpected URL: ${url}`);
      });

      const snapshot = await new DirectProviderAdapter().collectDirectorySnapshot({
        tenant: 'msp-1',
        managedTenantId: ENTRA_TENANT_ID,
        readMode: 'delta',
        deltaLink: 'https://graph.test/v1.0/users/delta?$deltatoken=tok-1',
        priorSnapshot,
        reusePriorGroupMemberships: true,
        siblingMappings,
      });

      expect(snapshot.complete).toBe(false);
      expect(snapshot.groupMemberships[M365_GROUP_ID]).toMatchObject({
        status: 'unknown',
        reason: 'missing_prior_facts',
      });
      expect(snapshot.freshReadIdentityIds).toContain('u-changed');
      expect(snapshot.freshReadIdentityIds).toContain('u-partial-no-prior');

      const resolved = resolveDirectorySnapshotOwnership({
        snapshot,
        mappings: siblingMappings,
        knownIdentityIds: ['u-changed', 'u-partial-no-prior', 'u-untracked-prior'],
      });

      expect(resolved.decisions.filter((d) => d.outcome === 'departed')).toHaveLength(0);
      for (const id of ['u-changed', 'u-partial-no-prior', 'u-untracked-prior']) {
        const decision = resolved.decisions.find((d) => d.identity.entraObjectId === id);
        expect(decision?.outcome).toBe('deferred');
        if (decision?.outcome === 'deferred') {
          expect(decision.freshReadRequired).toBe(true);
        }
      }
    });

    it('T006.3b (truncated delta before @odata.deltaLink): marks delta incomplete, defers absent identities, and asserts zero inferred departures', async () => {
      hoisted.axiosGet.mockImplementation(async (url: string) => {
        if (url.startsWith('https://graph.test/v1.0/users/delta')) {
          return {
            data: {
              value: [
                {
                  id: 'u-1',
                  mail: 'u1@alpha.example',
                  userPrincipalName: 'u1@alpha.example',
                  accountEnabled: true,
                },
              ],
              // Terminates WITHOUT @odata.deltaLink!
            },
          };
        }
        if (url.startsWith('https://graph.test/v1.0/groups?$select=')) {
          return { data: { value: [] } };
        }
        throw new Error(`Unexpected URL: ${url}`);
      });

      const snapshot = await new DirectProviderAdapter().collectDirectorySnapshot({
        tenant: 'msp-1',
        managedTenantId: ENTRA_TENANT_ID,
        readMode: 'delta',
      });

      expect(snapshot.complete).toBe(false);
      expect(snapshot.users.status).toBe('incomplete');
      expect(snapshot.users.reasons).toContain('incomplete_delta');
      expect(snapshot.deltaLink).toBeNull();

      const resolved = resolveDirectorySnapshotOwnership({
        snapshot,
        mappings: [
          {
            clientId: 'client-alpha',
            mappingId: 'map-alpha',
            partitionCriteria: { version: 1, mailDomains: ['alpha.example'] },
          },
        ],
        knownIdentityIds: ['u-1', 'u-absent-in-truncated-delta'],
      });

      expect(resolved.decisions.filter((d) => d.outcome === 'departed')).toHaveLength(0);
      expect(
        resolved.decisions.find((d) => d.identity.entraObjectId === 'u-absent-in-truncated-delta')
          ?.outcome
      ).toBe('deferred');
    });

    it('T006.3c (complete delta with complete prior facts): merges unchanged + updated users cleanly and resolves owned, unassigned, and conflict deterministically', async () => {
      const siblingMappings: EntraSiblingMappingRule[] = [
        {
          clientId: 'client-alpha',
          mappingId: 'map-alpha',
          partitionCriteria: { version: 1, groupIds: [SEC_GROUP_ID] },
        },
        {
          clientId: 'client-beta',
          mappingId: 'map-beta',
          partitionCriteria: { version: 1, mailDomains: ['beta.example'] },
        },
      ];

      // Step 1: Initial delta bootstrap
      hoisted.axiosGet.mockImplementation(async (url: string) => {
        if (url.startsWith('https://graph.test/v1.0/users/delta?$select=')) {
          return {
            data: {
              value: [
                {
                  id: 'u-alpha',
                  mail: 'alice@alpha.example',
                  userPrincipalName: 'alice@alpha.example',
                  accountEnabled: true,
                  department: 'Eng',
                  companyName: 'Alpha',
                  assignedLicenses: [{ skuId: 'sku-1' }],
                },
                {
                  id: 'u-overlap',
                  mail: 'sam@other.example',
                  userPrincipalName: 'sam@other.example',
                  accountEnabled: true,
                  department: 'Ops',
                  companyName: 'Holding',
                  assignedLicenses: [{ skuId: 'sku-1' }],
                },
                {
                  id: 'u-unassigned',
                  mail: 'nobody@other.example',
                  userPrincipalName: 'nobody@other.example',
                  accountEnabled: true,
                  department: 'Ops',
                  companyName: 'Holding',
                  assignedLicenses: [],
                },
              ],
              '@odata.deltaLink': 'https://graph.test/v1.0/users/delta?$deltatoken=v1',
            },
          };
        }
        if (url.startsWith('https://graph.test/v1.0/groups?$select=')) {
          return {
            data: {
              value: [{ id: SEC_GROUP_ID, displayName: 'Alpha Sec', securityEnabled: true, groupTypes: [] }],
            },
          };
        }
        if (url.includes(`/groups/${SEC_GROUP_ID}/transitiveMembers`)) {
          return { data: { value: [{ id: 'u-alpha' }, { id: 'u-overlap' }] } };
        }
        throw new Error(`Unexpected URL: ${url}`);
      });

      const adapter = new DirectProviderAdapter();
      const initialDelta = await adapter.collectDirectorySnapshot({
        tenant: 'msp-1',
        managedTenantId: ENTRA_TENANT_ID,
        readMode: 'delta',
        siblingMappings,
      });
      expect(initialDelta.complete).toBe(true);
      expect(initialDelta.deltaLink).toBe('https://graph.test/v1.0/users/delta?$deltatoken=v1');

      // Step 2: Incremental delta updates u-overlap's mail to beta.example (creating a conflict)
      hoisted.axiosGet.mockImplementation(async (url: string) => {
        if (url === 'https://graph.test/v1.0/users/delta?$deltatoken=v1') {
          return {
            data: {
              value: [{ id: 'u-overlap', mail: 'sam@beta.example' }],
              '@odata.deltaLink': 'https://graph.test/v1.0/users/delta?$deltatoken=v2',
            },
          };
        }
        if (url.startsWith('https://graph.test/v1.0/groups?$select=')) {
          return {
            data: {
              value: [{ id: SEC_GROUP_ID, displayName: 'Alpha Sec', securityEnabled: true, groupTypes: [] }],
            },
          };
        }
        if (url.includes(`/groups/${SEC_GROUP_ID}/transitiveMembers`)) {
          return { data: { value: [{ id: 'u-alpha' }, { id: 'u-overlap' }] } };
        }
        throw new Error(`Unexpected URL: ${url}`);
      });

      const incrementalDelta = await adapter.collectDirectorySnapshot({
        tenant: 'msp-1',
        managedTenantId: ENTRA_TENANT_ID,
        readMode: 'delta',
        deltaLink: initialDelta.deltaLink,
        priorSnapshot: initialDelta,
        siblingMappings,
      });

      expect(incrementalDelta.complete).toBe(true);
      expect(incrementalDelta.priorSnapshotRevision).toBe(initialDelta.revision);
      expect(incrementalDelta.deltaLink).toBe('https://graph.test/v1.0/users/delta?$deltatoken=v2');

      const resolved = resolveDirectorySnapshotOwnership({
        snapshot: incrementalDelta,
        mappings: siblingMappings,
      });

      expect(
        resolved.decisions.map((d) => ({
          id: d.identity.entraObjectId,
          outcome: d.outcome,
        }))
      ).toEqual([
        { id: 'u-alpha', outcome: 'owned' },
        { id: 'u-overlap', outcome: 'conflict' },
        { id: 'u-unassigned', outcome: 'unassigned' },
      ]);
    });

    it('T006.4 (confirmed disabled, @removed deleted outside old groups, and protected shared mailbox): preserves departure and shared-mailbox semantics even when sibling group reads fail', async () => {
      const siblingMappings: EntraSiblingMappingRule[] = [
        {
          clientId: 'client-alpha',
          mappingId: 'map-alpha',
          partitionCriteria: { version: 1, groupIds: [SEC_GROUP_ID], mailDomains: ['alpha.example'] },
        },
      ];

      // Prior complete snapshot with a disabled user, a soon-to-be-deleted user, and a protected shared mailbox
      const priorSnapshot = {
        snapshotId: 'prior-t006-4',
        revision: 'snap_v1_prior4',
        collectedAt: '2026-12-19T00:00:00.000Z',
        entraTenantId: ENTRA_TENANT_ID,
        managedTenantId: ENTRA_TENANT_ID,
        connectionType: 'direct' as const,
        readMode: 'full' as const,
        membershipMode: 'transitive' as const,
        deltaLink: 'https://graph.test/v1.0/users/delta?$deltatoken=prev',
        priorSnapshotRevision: null,
        requestedGroupIds: [SEC_GROUP_ID],
        users: {
          status: 'complete' as const,
          pages: 1,
          reasons: [],
          items: [
            {
              entraTenantId: ENTRA_TENANT_ID,
              entraObjectId: 'u-disabled-outside',
              userPrincipalName: 'leaver@other.example',
              email: 'leaver@other.example',
              displayName: 'Leaver Disabled',
              givenName: 'Leaver',
              surname: 'Disabled',
              accountEnabled: true,
              userType: 'Member' as const,
              assignedLicenseCount: 1,
              jobTitle: null,
              mobilePhone: null,
              businessPhones: [],
              department: null,
              companyName: null,
              assignedLicenseSkuIds: ['sku-1'],
              directoryStatus: 'active' as const,
              completeness: { status: 'complete' as const },
              raw: {},
            },
            {
              entraTenantId: ENTRA_TENANT_ID,
              entraObjectId: 'u-deleted-outside',
              userPrincipalName: 'gone@other.example',
              email: 'gone@other.example',
              displayName: 'Gone Deleted',
              givenName: 'Gone',
              surname: 'Deleted',
              accountEnabled: true,
              userType: 'Member' as const,
              assignedLicenseCount: 1,
              jobTitle: null,
              mobilePhone: null,
              businessPhones: [],
              department: null,
              companyName: null,
              assignedLicenseSkuIds: ['sku-1'],
              directoryStatus: 'active' as const,
              completeness: { status: 'complete' as const },
              raw: {},
            },
            {
              entraTenantId: ENTRA_TENANT_ID,
              entraObjectId: 'u-shared-protected',
              userPrincipalName: 'billing@alpha.example',
              email: 'billing@alpha.example',
              displayName: 'Billing Shared Mailbox',
              givenName: null,
              surname: null,
              accountEnabled: false,
              userType: 'Member' as const,
              assignedLicenseCount: 0,
              mailboxKind: 'shared' as const,
              jobTitle: null,
              mobilePhone: null,
              businessPhones: [],
              department: null,
              companyName: null,
              assignedLicenseSkuIds: [],
              directoryStatus: 'active' as const,
              completeness: { status: 'complete' as const },
              raw: {},
            },
          ],
        },
        groups: { status: 'known' as const, groups: [], pages: 1 },
        groupMemberships: {
          [SEC_GROUP_ID]: {
            status: 'known' as const,
            groupId: SEC_GROUP_ID,
            memberObjectIds: [],
            pages: 1,
          },
        },
        sharedMailboxes: { status: 'known' as const, mailboxObjectIds: ['u-shared-protected'] },
        complete: true,
        incompleteReasons: [],
        freshReadIdentityIds: [],
      };

      hoisted.axiosGet.mockImplementation(async (url: string) => {
        if (url === 'https://graph.test/v1.0/users/delta?$deltatoken=prev') {
          return {
            data: {
              value: [
                // Confirmed disabled outside old groups
                { id: 'u-disabled-outside', accountEnabled: false },
                // Authoritative Graph delta deletion
                { id: 'u-deleted-outside', '@removed': { reason: 'deleted' } },
              ],
              '@odata.deltaLink': 'https://graph.test/v1.0/users/delta?$deltatoken=next',
            },
          };
        }
        if (url.startsWith('https://graph.test/v1.0/groups?$select=')) {
          return { data: { value: [] } };
        }
        if (url.includes(`/groups/${SEC_GROUP_ID}/transitiveMembers`)) {
          // Sibling group read FAILS!
          throw makeAxiosHttpError(503, { error: { code: 'ServiceUnavailable', message: 'Down' } });
        }
        throw new Error(`Unexpected URL: ${url}`);
      });

      const snapshot = await new DirectProviderAdapter().collectDirectorySnapshot({
        tenant: 'msp-1',
        managedTenantId: ENTRA_TENANT_ID,
        readMode: 'delta',
        deltaLink: 'https://graph.test/v1.0/users/delta?$deltatoken=prev',
        priorSnapshot,
        siblingMappings,
      });

      expect(snapshot.groupMemberships[SEC_GROUP_ID]?.status).toBe('unknown');

      // 1. With importSharedMailboxes = false -> shared mailbox excluded (NOT departed)
      const resolvedExcludeShared = resolveDirectorySnapshotOwnership({
        snapshot,
        mappings: siblingMappings,
        filterOptions: { importSharedMailboxes: false },
      });

      expect(
        resolvedExcludeShared.decisions.find(
          (d) => d.identity.entraObjectId === 'u-disabled-outside'
        )
      ).toEqual({
        outcome: 'departed',
        identity: { entraTenantId: ENTRA_TENANT_ID, entraObjectId: 'u-disabled-outside' },
        reason: 'disabled',
      });

      expect(
        resolvedExcludeShared.decisions.find(
          (d) => d.identity.entraObjectId === 'u-deleted-outside'
        )
      ).toEqual({
        outcome: 'departed',
        identity: { entraTenantId: ENTRA_TENANT_ID, entraObjectId: 'u-deleted-outside' },
        reason: 'deleted',
      });

      expect(
        resolvedExcludeShared.decisions.find(
          (d) => d.identity.entraObjectId === 'u-shared-protected'
        )
      ).toEqual({
        outcome: 'unassigned',
        identity: { entraTenantId: ENTRA_TENANT_ID, entraObjectId: 'u-shared-protected' },
        reason: 'excluded',
        exclusionReason: 'shared_mailbox',
      });

      // 2. With importSharedMailboxes = true -> shared mailbox is eligible for partition evaluation (NOT departed),
      //    so it defers because SEC_GROUP_ID failed — or matches a domain-only sibling cleanly!
      const resolvedIncludeShared = resolveDirectorySnapshotOwnership({
        snapshot,
        mappings: [
          {
            clientId: 'client-alpha',
            mappingId: 'map-alpha',
            partitionCriteria: { version: 1, mailDomains: ['alpha.example'] },
          },
        ],
        filterOptions: { importSharedMailboxes: true },
      });
      const sharedOwned = resolvedIncludeShared.decisions.find(
        (d) => d.identity.entraObjectId === 'u-shared-protected'
      );
      expect(sharedOwned?.outcome).toBe('owned');
    });

    it('detects looping and cross-origin @odata.nextLink on Direct Graph without looping or leaking', async () => {
      // Cross-origin nextLink
      hoisted.axiosGet.mockResolvedValueOnce({
        data: {
          value: [{ id: 'u-1', mail: 'a@x.example', userPrincipalName: 'a@x.example' }],
          '@odata.nextLink': 'https://evil.example/users?page=2',
        },
      });
      hoisted.axiosGet.mockResolvedValueOnce({ data: { value: [] } });

      const crossOrigin = await new DirectProviderAdapter().collectDirectorySnapshot({
        tenant: 'msp-1',
        managedTenantId: ENTRA_TENANT_ID,
      });
      expect(crossOrigin.complete).toBe(false);
      expect(crossOrigin.users.status).toBe('incomplete');
      expect(crossOrigin.users.reasons).toContain('unexpected_next_link');

      // Looping nextLink
      hoisted.axiosGet.mockReset();
      const loopUrl = 'https://graph.test/v1.0/users?$skiptoken=loop';
      hoisted.axiosGet.mockResolvedValueOnce({
        data: {
          value: [{ id: 'u-1', mail: 'a@x.example', userPrincipalName: 'a@x.example' }],
          '@odata.nextLink': loopUrl,
        },
      });
      hoisted.axiosGet.mockResolvedValueOnce({
        data: {
          value: [{ id: 'u-2', mail: 'b@x.example', userPrincipalName: 'b@x.example' }],
          '@odata.nextLink': loopUrl,
        },
      });
      hoisted.axiosGet.mockResolvedValueOnce({ data: { value: [] } });

      const looped = await new DirectProviderAdapter().collectDirectorySnapshot({
        tenant: 'msp-1',
        managedTenantId: ENTRA_TENANT_ID,
      });
      expect(looped.complete).toBe(false);
      expect(looped.users.status).toBe('incomplete');
      expect(looped.users.reasons).toContain('next_link_loop');
    });

    it('refuses to reuse prior direct group memberships as known during a transitive delta read (Direct and CIPP)', async () => {
      const siblingMappings: EntraSiblingMappingRule[] = [
        {
          clientId: 'client-alpha',
          mappingId: 'map-alpha',
          partitionCriteria: { version: 1, groupIds: [SEC_GROUP_ID] },
        },
      ];

      const directModePriorSnapshot = {
        snapshotId: 'prior-direct-mode',
        revision: 'snap_v1_prior_direct',
        collectedAt: '2026-12-19T00:00:00.000Z',
        entraTenantId: ENTRA_TENANT_ID,
        managedTenantId: 'managed-row-1',
        connectionType: 'direct' as const,
        readMode: 'full' as const,
        membershipMode: 'direct' as const,
        deltaLink: 'https://graph.test/v1.0/users/delta?$deltatoken=tok-direct',
        priorSnapshotRevision: null,
        requestedGroupIds: [SEC_GROUP_ID],
        users: {
          status: 'complete' as const,
          pages: 1,
          reasons: [],
          items: [
            {
              entraTenantId: ENTRA_TENANT_ID,
              entraObjectId: 'u-nested',
              userPrincipalName: 'nested@alpha.example',
              email: 'nested@alpha.example',
              displayName: 'Nested User',
              givenName: 'Nested',
              surname: 'User',
              accountEnabled: true,
              userType: 'Member' as const,
              assignedLicenseCount: 1,
              jobTitle: null,
              mobilePhone: null,
              businessPhones: [],
              department: null,
              companyName: null,
              assignedLicenseSkuIds: ['sku-1'],
              directoryStatus: 'active' as const,
              completeness: { status: 'complete' as const },
              raw: {},
            },
          ],
        },
        groups: { status: 'known' as const, groups: [], pages: 1 },
        groupMemberships: {
          [SEC_GROUP_ID]: {
            status: 'known' as const,
            groupId: SEC_GROUP_ID,
            memberObjectIds: [],
            pages: 1,
          },
        },
        sharedMailboxes: { status: 'unknown' as const, reason: 'unavailable' as const },
        complete: true,
        incompleteReasons: [],
        freshReadIdentityIds: [],
      };

      hoisted.axiosGet.mockImplementation(async (url: string) => {
        if (url === 'https://graph.test/v1.0/users/delta?$deltatoken=tok-direct') {
          return {
            data: {
              value: [{ id: 'u-nested', displayName: 'Nested User v2' }],
              '@odata.deltaLink': 'https://graph.test/v1.0/users/delta?$deltatoken=tok-next',
            },
          };
        }
        if (url.startsWith('https://graph.test/v1.0/groups?$select=')) {
          return { data: { value: [] } };
        }
        throw new Error(`Unexpected URL: ${url}`);
      });

      const directDelta = await new DirectProviderAdapter().collectDirectorySnapshot({
        tenant: 'msp-1',
        managedTenantId: 'managed-row-1',
        entraTenantId: ENTRA_TENANT_ID,
        readMode: 'delta',
        membershipMode: 'transitive',
        deltaLink: 'https://graph.test/v1.0/users/delta?$deltatoken=tok-direct',
        priorSnapshot: directModePriorSnapshot,
        reusePriorGroupMemberships: true,
        siblingMappings,
      });

      expect(directDelta.complete).toBe(false);
      expect(directDelta.groupMemberships[SEC_GROUP_ID]).toMatchObject({
        status: 'unknown',
        groupId: SEC_GROUP_ID,
        reason: 'missing_prior_facts',
      });
      expect(directDelta.freshReadIdentityIds).toContain('u-nested');

      const directResolved = resolveDirectorySnapshotOwnership({
        snapshot: directDelta,
        mappings: siblingMappings,
      });
      expect(directResolved.decisions[0]?.outcome).toBe('deferred');

      // CIPP delta fallback must also reject prior direct-mode group memberships for a transitive read.
      const cippDelta = await new CippProviderAdapter().collectDirectorySnapshot({
        tenant: 'msp-cipp',
        managedTenantId: 'managed-row-1',
        entraTenantId: ENTRA_TENANT_ID,
        readMode: 'delta',
        membershipMode: 'transitive',
        priorSnapshot: {
          ...directModePriorSnapshot,
          connectionType: 'cipp',
        },
        siblingMappings,
      });

      expect(cippDelta.complete).toBe(false);
      expect(cippDelta.groupMemberships[SEC_GROUP_ID]).toMatchObject({
        status: 'unknown',
        groupId: SEC_GROUP_ID,
        reason: 'missing_prior_facts',
      });
    });
  });
});
