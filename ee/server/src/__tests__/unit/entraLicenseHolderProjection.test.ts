// @vitest-environment node
import { describe, expect, it, vi } from 'vitest';
import type { Knex } from 'knex';
import {
  projectClientLicenseHolders,
  projectDirectoryLicenseHolders,
  readClientLicenseHoldersWithDb,
  readDirectoryLicenseHoldersWithDb,
  selectClientLicenseHolderProjection,
  toResolverPartitionCriteria,
  toResolverSiblingMappingRule,
  type EntraBillingProfileClassifier,
  type EntraPriorOwnershipContext,
} from '@ee/lib/integrations/entra/projection';
import {
  projectClientLicenseHolders as reExportedProjectClientLicenseHolders,
  projectDirectoryLicenseHolders as reExportedProjectDirectoryLicenseHolders,
  toResolverPartitionCriteria as reExportedToResolverPartitionCriteria,
} from '@ee/lib/integrations/entra';
import type { EntraSiblingMappingRule } from '@ee/lib/integrations/entra/ownership';
import type {
  EntraDirectorySnapshot,
  EntraDirectorySnapshotGroupMembership,
  EntraDirectorySnapshotUser,
} from '@ee/lib/integrations/entra/snapshot';
import type { EntraProviderAdapter } from '@ee/lib/integrations/entra/providers';
import type { EntraMappingPartitionCriteria } from '@ee/interfaces/entra.interfaces';

const PSA_TENANT_1 = '10000000-0000-4000-8000-000000000001';
const PSA_TENANT_2 = '20000000-0000-4000-8000-000000000002';
const MANAGED_TENANT_ID = '30000000-0000-4000-8000-000000000003';
const ENTRA_TENANT_ID = '40000000-0000-4000-8000-000000000004';

const SKU_E3 = '6fd2c87f-b296-42f0-b197-1e91e994b900';
const SKU_E5 = 'c7df2760-2c81-4ef7-b578-5b5392b571df';
const SKU_BP = 'cbdc14ab-d96c-4c30-b9f4-6ada7cdc1d46';
const SKU_EXO = '4b9405b0-7788-4568-add1-99614e613b69';

function buildSnapshotUser(
  overrides: Partial<EntraDirectorySnapshotUser> = {}
): EntraDirectorySnapshotUser {
  const assignedLicenseSkuIds =
    overrides.assignedLicenseSkuIds !== undefined
      ? overrides.assignedLicenseSkuIds
      : [SKU_E3];

  return {
    entraTenantId: ENTRA_TENANT_ID,
    entraObjectId: 'user-obj-1',
    userPrincipalName: 'alice@alpha.example',
    email: 'alice@alpha.example',
    displayName: 'Alice Alpha',
    givenName: 'Alice',
    surname: 'Alpha',
    accountEnabled: true,
    userType: 'Member',
    assignedLicenseCount:
      overrides.assignedLicenseCount !== undefined
        ? overrides.assignedLicenseCount
        : Array.isArray(assignedLicenseSkuIds)
          ? assignedLicenseSkuIds.length
          : null,
    mailboxKind: null,
    jobTitle: 'Operations Manager',
    mobilePhone: null,
    businessPhones: [],
    department: 'Operations',
    companyName: 'Alpha Co',
    assignedLicenseSkuIds,
    directoryStatus: 'active',
    completeness: { status: 'complete' },
    raw: {},
    ...overrides,
  };
}

function buildSnapshot(
  overrides: Partial<EntraDirectorySnapshot> = {}
): EntraDirectorySnapshot {
  const users = overrides.users ?? {
    status: 'complete',
    pages: 1,
    items: [],
    reasons: [],
  };
  const groupMemberships = overrides.groupMemberships ?? {};
  const incompleteReasons = overrides.incompleteReasons ?? [];
  const freshReadIdentityIds = overrides.freshReadIdentityIds ?? [];
  const complete =
    overrides.complete !== undefined
      ? overrides.complete
      : users.status === 'complete' &&
        incompleteReasons.length === 0 &&
        freshReadIdentityIds.length === 0;

  return {
    snapshotId: 'snap-id-001',
    revision: 'snap_v1_abcdef012345678901234567',
    collectedAt: '2026-12-20T18:00:00.000Z',
    entraTenantId: ENTRA_TENANT_ID,
    managedTenantId: MANAGED_TENANT_ID,
    connectionType: 'direct',
    readMode: 'full',
    membershipMode: 'transitive',
    deltaLink: null,
    priorSnapshotRevision: null,
    requestedGroupIds: Object.keys(groupMemberships),
    users,
    groups: { status: 'not_requested', groups: [], pages: 0 },
    groupMemberships,
    sharedMailboxes: { status: 'known', mailboxObjectIds: [] },
    complete,
    incompleteReasons,
    freshReadIdentityIds,
    ...overrides,
  };
}

function buildFourClientMappings(): EntraSiblingMappingRule[] {
  return [
    {
      mappingId: 'map-alpha',
      clientId: 'client-alpha',
      partitionCriteria: { version: 1, mailDomains: ['alpha.example'] },
    },
    {
      mappingId: 'map-beta',
      clientId: 'client-beta',
      partitionCriteria: { version: 1, groupIds: ['grp-beta'] },
    },
    {
      mappingId: 'map-gamma',
      clientId: 'client-gamma',
      partitionCriteria: {
        version: 1,
        upnSuffixes: ['gamma.example'],
        departments: ['finance'],
      },
    },
    {
      mappingId: 'map-delta',
      clientId: 'client-delta',
      partitionCriteria: { version: 1, companyNames: ['Delta Holdings'] },
    },
  ];
}

describe('Entra per-client M365 license-holder projection (S4 / T007)', () => {
  it('re-exports projection entry points from the top-level entra barrel', () => {
    expect(reExportedProjectClientLicenseHolders).toBe(projectClientLicenseHolders);
    expect(reExportedProjectDirectoryLicenseHolders).toBe(projectDirectoryLicenseHolders);
    expect(reExportedToResolverPartitionCriteria).toBe(toResolverPartitionCriteria);
  });

  describe('1. Zero-contact read, provenance key distinction, and no writes (F018)', () => {
    it('projects holders directly from an S3 snapshot with distinct tenant/managed/entra/client IDs and snapshot revision', () => {
      const user = buildSnapshotUser({
        entraObjectId: 'obj-alice',
        email: 'alice@alpha.example',
        userPrincipalName: 'alice@alpha.example',
        assignedLicenseSkuIds: [SKU_E5, SKU_E3],
      });
      const snapshot = buildSnapshot({
        snapshotId: 'snap-rev-42',
        revision: 'snap_v1_rev42',
        collectedAt: '2026-12-20T18:15:00.000Z',
        users: { status: 'complete', pages: 1, items: [user], reasons: [] },
      });
      const mappings: EntraSiblingMappingRule[] = [
        {
          mappingId: 'map-alpha',
          clientId: 'client-alpha',
          partitionCriteria: { version: 1, mailDomains: ['alpha.example'] },
        },
      ];

      const result = projectClientLicenseHolders({
        tenantId: PSA_TENANT_1,
        managedTenantId: MANAGED_TENANT_ID,
        clientId: 'client-alpha',
        snapshot,
        expectedSnapshotRevision: 'snap_v1_rev42',
        mappings,
      });

      expect(result.key).toEqual({
        tenantId: PSA_TENANT_1,
        managedTenantId: MANAGED_TENANT_ID,
        entraTenantId: ENTRA_TENANT_ID,
        clientId: 'client-alpha',
        mappingId: 'map-alpha',
        snapshotId: 'snap-rev-42',
        snapshotRevision: 'snap_v1_rev42',
        collectedAt: '2026-12-20T18:15:00.000Z',
      });
      expect(new Set([
        result.tenantId,
        result.managedTenantId,
        result.entraTenantId,
        result.clientId,
      ]).size).toBe(4);
      expect(result.complete).toBe(true);
      expect(result.withholdTotals).toBe(false);
      expect(result.incompleteReasons).toEqual([]);
      expect(result.holderCount).toBe(1);
      expect(result.publishedHolderCount).toBe(1);
      expect(result.ownedUserCount).toBe(1);
      expect(result.unlicensedOwnedUserCount).toBe(0);
      expect(result.holders).toHaveLength(1);
      expect(result.holders[0].entraObjectId).toBe('obj-alice');
      expect(result.holders[0].assignedLicenseSkuIds).toEqual([SKU_E3, SKU_E5]);
      expect(result.observedSkuCounts).toEqual({
        [SKU_E3]: 1,
        [SKU_E5]: 1,
      });
      expect(result.publishedSkuCounts).toEqual({
        [SKU_E3]: 1,
        [SKU_E5]: 1,
      });
      expect(result.unresolvedCounts).toEqual({
        conflictCount: 0,
        deferredCount: 0,
        missingLicenseFactsCount: 0,
        total: 0,
      });
    });
  });

  describe('2. Duplicate SKU deduplication and normalization (F018)', () => {
    it('deduplicates, trims, lowercases, and canonically sorts duplicate/mixed-case SKU entries and counts 1 per SKU', () => {
      const user = buildSnapshotUser({
        entraObjectId: 'obj-dup-sku',
        email: 'dup@alpha.example',
        assignedLicenseSkuIds: [
          `  ${SKU_E5.toUpperCase()}  `,
          SKU_E3.toUpperCase(),
          SKU_E5,
          ` ${SKU_E3} `,
          SKU_BP,
          SKU_BP.toUpperCase(),
        ],
      });
      const snapshot = buildSnapshot({
        users: { status: 'complete', pages: 1, items: [user], reasons: [] },
      });

      const projection = projectClientLicenseHolders({
        tenantId: PSA_TENANT_1,
        managedTenantId: MANAGED_TENANT_ID,
        clientId: 'client-alpha',
        snapshot,
        mappings: [
          {
            mappingId: 'map-alpha',
            clientId: 'client-alpha',
            partitionCriteria: { version: 1, mailDomains: ['alpha.example'] },
          },
        ],
      });

      expect(projection.holders).toHaveLength(1);
      expect(projection.holders[0].assignedLicenseSkuIds).toEqual([SKU_E3, SKU_E5, SKU_BP]);
      expect(projection.observedSkuCounts).toEqual({
        [SKU_E3]: 1,
        [SKU_E5]: 1,
        [SKU_BP]: 1,
      });
      expect(projection.publishedSkuCounts).toEqual({
        [SKU_E3]: 1,
        [SKU_E5]: 1,
        [SKU_BP]: 1,
      });
    });

    it('deduplicates duplicate snapshot rows for the same normalized entraObjectId within one client', () => {
      const userA = buildSnapshotUser({
        entraObjectId: 'OBJ-SAME',
        email: 'same@alpha.example',
        assignedLicenseSkuIds: [SKU_E3],
      });
      const userB = buildSnapshotUser({
        entraObjectId: 'obj-same',
        email: 'same@alpha.example',
        assignedLicenseSkuIds: [SKU_E3, SKU_E5],
      });
      const snapshot = buildSnapshot({
        users: { status: 'complete', pages: 1, items: [userA, userB], reasons: [] },
      });

      const projection = projectClientLicenseHolders({
        tenantId: PSA_TENANT_1,
        managedTenantId: MANAGED_TENANT_ID,
        clientId: 'client-alpha',
        snapshot,
        mappings: [
          {
            mappingId: 'map-alpha',
            clientId: 'client-alpha',
            partitionCriteria: { version: 1, mailDomains: ['alpha.example'] },
          },
        ],
      });

      expect(projection.holders).toHaveLength(1);
      expect(projection.holders[0].assignedLicenseSkuIds).toEqual([SKU_E3, SKU_E5]);
      expect(projection.observedSkuCounts).toEqual({
        [SKU_E3]: 1,
        [SKU_E5]: 1,
      });
    });
  });

  describe('3. One owner per SKU across four sibling clients (F018)', () => {
    it('partitions four sibling clients with disjoint holder sets and zero double counting', () => {
      const mappings = buildFourClientMappings();
      const users: EntraDirectorySnapshotUser[] = [
        buildSnapshotUser({
          entraObjectId: 'u-alpha-1',
          email: 'a1@alpha.example',
          userPrincipalName: 'a1@shared.onmicrosoft.com',
          companyName: 'Alpha Co',
          department: 'Sales',
          assignedLicenseSkuIds: [SKU_E3, SKU_EXO],
        }),
        buildSnapshotUser({
          entraObjectId: 'u-alpha-2',
          email: 'a2@alpha.example',
          userPrincipalName: 'a2@shared.onmicrosoft.com',
          companyName: 'Alpha Co',
          department: 'Sales',
          assignedLicenseSkuIds: [SKU_E3],
        }),
        buildSnapshotUser({
          entraObjectId: 'u-beta-1',
          email: 'b1@shared.example',
          userPrincipalName: 'b1@shared.onmicrosoft.com',
          companyName: 'Beta Co',
          department: 'Ops',
          assignedLicenseSkuIds: [SKU_E3, SKU_BP],
        }),
        buildSnapshotUser({
          entraObjectId: 'u-gamma-1',
          email: 'g1@shared.example',
          userPrincipalName: 'g1@gamma.example',
          companyName: 'Gamma Co',
          department: 'Finance',
          assignedLicenseSkuIds: [SKU_E5],
        }),
        buildSnapshotUser({
          entraObjectId: 'u-delta-1',
          email: 'd1@shared.example',
          userPrincipalName: 'd1@shared.onmicrosoft.com',
          companyName: 'Delta Holdings',
          department: 'IT',
          assignedLicenseSkuIds: [SKU_E3, SKU_E5],
        }),
      ];

      const groupMemberships: Record<string, EntraDirectorySnapshotGroupMembership> = {
        'grp-beta': {
          status: 'known',
          groupId: 'grp-beta',
          memberObjectIds: ['u-beta-1'],
          pages: 1,
        },
      };

      const snapshot = buildSnapshot({
        users: { status: 'complete', pages: 1, items: users, reasons: [] },
        groupMemberships,
      });

      const dir = projectDirectoryLicenseHolders({
        tenantId: PSA_TENANT_1,
        managedTenantId: MANAGED_TENANT_ID,
        snapshot,
        mappings,
      });

      expect(dir.complete).toBe(true);
      expect(dir.withholdTotals).toBe(false);
      expect(dir.clients.map((c) => c.clientId)).toEqual([
        'client-alpha',
        'client-beta',
        'client-delta',
        'client-gamma',
      ]);

      // Verify strict disjointness: no entraObjectId appears in more than one client
      const seenHolders = new Map<string, string>();
      const summedSkuCounts = new Map<string, number>();

      for (const clientProj of dir.clients) {
        expect(clientProj.complete).toBe(true);
        expect(clientProj.publishedSkuCounts).toEqual(clientProj.observedSkuCounts);
        for (const holder of clientProj.holders) {
          expect(seenHolders.has(holder.entraObjectId)).toBe(false);
          seenHolders.set(holder.entraObjectId, clientProj.clientId);
          for (const sku of holder.assignedLicenseSkuIds) {
            summedSkuCounts.set(sku, (summedSkuCounts.get(sku) ?? 0) + 1);
          }
        }
      }

      expect(seenHolders.size).toBe(5);
      expect(Object.fromEntries(summedSkuCounts)).toEqual({
        [SKU_E3]: 4,
        [SKU_E5]: 2,
        [SKU_BP]: 1,
        [SKU_EXO]: 1,
      });

      expect(dir.clientsById['client-alpha'].publishedSkuCounts).toEqual({
        [SKU_EXO]: 1,
        [SKU_E3]: 2,
      });
      expect(dir.clientsById['client-beta'].publishedSkuCounts).toEqual({
        [SKU_E3]: 1,
        [SKU_BP]: 1,
      });
      expect(dir.clientsById['client-gamma'].publishedSkuCounts).toEqual({
        [SKU_E5]: 1,
      });
      expect(dir.clientsById['client-delta'].publishedSkuCounts).toEqual({
        [SKU_E3]: 1,
        [SKU_E5]: 1,
      });

      // selectClientLicenseHolderProjection and projectClientLicenseHolders agree identically
      for (const mapping of mappings) {
        const sliced = selectClientLicenseHolderProjection(dir, mapping.clientId);
        const direct = projectClientLicenseHolders({
          tenantId: PSA_TENANT_1,
          managedTenantId: MANAGED_TENANT_ID,
          clientId: mapping.clientId,
          snapshot,
          mappings,
        });
        expect(sliced).toEqual(direct);
      }
    });
  });

  describe('4. Overlap / conflict handling (F015, F019)', () => {
    it('excludes conflicting identity from both competing clients, withholds their totals, and isolates unrelated siblings', () => {
      const mappings: EntraSiblingMappingRule[] = [
        {
          mappingId: 'map-a',
          clientId: 'client-a',
          partitionCriteria: { version: 1, mailDomains: ['alpha.example'] },
        },
        {
          mappingId: 'map-b',
          clientId: 'client-b',
          partitionCriteria: { version: 1, groupIds: ['grp-b'] },
        },
        {
          mappingId: 'map-c',
          clientId: 'client-c',
          partitionCriteria: { version: 1, mailDomains: ['charlie.example'] },
        },
      ];

      const users: EntraDirectorySnapshotUser[] = [
        buildSnapshotUser({
          entraObjectId: 'u-overlap',
          email: 'overlap@alpha.example',
          userPrincipalName: 'overlap@alpha.example',
          assignedLicenseSkuIds: [SKU_E5],
        }),
        buildSnapshotUser({
          entraObjectId: 'u-a-clean',
          email: 'only-a@alpha.example',
          userPrincipalName: 'only-a@alpha.example',
          assignedLicenseSkuIds: [SKU_E3],
        }),
        buildSnapshotUser({
          entraObjectId: 'u-c-clean',
          email: 'only-c@charlie.example',
          userPrincipalName: 'only-c@charlie.example',
          assignedLicenseSkuIds: [SKU_BP],
        }),
      ];

      const snapshot = buildSnapshot({
        users: { status: 'complete', pages: 1, items: users, reasons: [] },
        groupMemberships: {
          'grp-b': {
            status: 'known',
            groupId: 'grp-b',
            memberObjectIds: ['u-overlap'],
            pages: 1,
          },
        },
      });

      const dir = projectDirectoryLicenseHolders({
        tenantId: PSA_TENANT_1,
        managedTenantId: MANAGED_TENANT_ID,
        snapshot,
        mappings,
      });

      // Directory-level reports the conflict
      expect(dir.complete).toBe(false);
      expect(dir.withholdTotals).toBe(true);
      expect(dir.incompleteReasons).toEqual(['unresolved_ownership_conflict']);
      expect(dir.directoryCounts.conflictCount).toBe(1);

      // Client A: overlap excluded, observed shows only clean holder, published is null
      const projA = dir.clientsById['client-a'];
      expect(projA.holders.map((h) => h.entraObjectId)).toEqual(['u-a-clean']);
      expect(projA.observedSkuCounts).toEqual({ [SKU_E3]: 1 });
      expect(projA.complete).toBe(false);
      expect(projA.withholdTotals).toBe(true);
      expect(projA.publishedSkuCounts).toBeNull();
      expect(projA.publishedHolderCount).toBeNull();
      expect(projA.unresolvedCounts).toEqual({
        conflictCount: 1,
        deferredCount: 0,
        missingLicenseFactsCount: 0,
        total: 1,
      });
      expect(projA.incompleteReasons).toEqual(['unresolved_ownership_conflict']);

      // Client B: overlap excluded (not silently zero!), published is null
      const projB = dir.clientsById['client-b'];
      expect(projB.holders).toEqual([]);
      expect(projB.observedSkuCounts).toEqual({});
      expect(projB.complete).toBe(false);
      expect(projB.withholdTotals).toBe(true);
      expect(projB.publishedSkuCounts).toBeNull();
      expect(projB.publishedHolderCount).toBeNull();
      expect(projB.unresolvedCounts).toEqual({
        conflictCount: 1,
        deferredCount: 0,
        missingLicenseFactsCount: 0,
        total: 1,
      });
      expect(projB.incompleteReasons).toEqual(['unresolved_ownership_conflict']);

      // Unrelated sibling Client C: unaffected by A<->B conflict, still sees directoryCounts.conflictCount === 1
      const projC = dir.clientsById['client-c'];
      expect(projC.holders.map((h) => h.entraObjectId)).toEqual(['u-c-clean']);
      expect(projC.complete).toBe(true);
      expect(projC.withholdTotals).toBe(false);
      expect(projC.publishedSkuCounts).toEqual({ [SKU_BP]: 1 });
      expect(projC.publishedHolderCount).toBe(1);
      expect(projC.unresolvedCounts.total).toBe(0);
      expect(projC.directoryCounts.conflictCount).toBe(1);
    });
  });

  describe('5. Exclusions, no match, departed, and protected shared mailboxes (F010, F018)', () => {
    it('excludes ineligible, unmatched, disabled, and deleted identities while keeping complete: true', () => {
      const mappings: EntraSiblingMappingRule[] = [
        {
          mappingId: 'map-alpha',
          clientId: 'client-alpha',
          partitionCriteria: { version: 1, mailDomains: ['alpha.example'] },
        },
      ];

      const users: EntraDirectorySnapshotUser[] = [
        buildSnapshotUser({
          entraObjectId: 'u-valid',
          email: 'valid@alpha.example',
          assignedLicenseSkuIds: [SKU_E3],
        }),
        buildSnapshotUser({
          entraObjectId: 'u-guest',
          email: 'guest@alpha.example',
          userType: 'Guest',
          assignedLicenseSkuIds: [SKU_E3],
        }),
        buildSnapshotUser({
          entraObjectId: 'u-svc',
          email: 'svc-automation@alpha.example',
          userPrincipalName: 'svc-automation@alpha.example',
          assignedLicenseSkuIds: [SKU_E3],
        }),
        buildSnapshotUser({
          entraObjectId: 'u-custom-pattern',
          email: 'contractor@alpha.example',
          displayName: 'Bob Contractor',
          assignedLicenseSkuIds: [SKU_E3],
        }),
        buildSnapshotUser({
          entraObjectId: 'u-excluded-grp',
          email: 'exgrp@alpha.example',
          assignedLicenseSkuIds: [SKU_E3],
        }),
        buildSnapshotUser({
          entraObjectId: 'u-not-in-include',
          email: 'notinc@alpha.example',
          assignedLicenseSkuIds: [SKU_E3],
        }),
        buildSnapshotUser({
          entraObjectId: 'u-unlicensed',
          email: 'nolic@alpha.example',
          assignedLicenseCount: 0,
          assignedLicenseSkuIds: [],
        }),
        buildSnapshotUser({
          entraObjectId: 'u-unmatched',
          email: 'other@unmatched.example',
          userPrincipalName: 'other@unmatched.example',
          assignedLicenseSkuIds: [SKU_E3],
        }),
        buildSnapshotUser({
          entraObjectId: 'u-disabled',
          email: 'disabled@alpha.example',
          accountEnabled: false,
          assignedLicenseSkuIds: [SKU_E3],
        }),
        buildSnapshotUser({
          entraObjectId: 'u-deleted',
          email: 'deleted@alpha.example',
          directoryStatus: 'deleted',
          assignedLicenseSkuIds: [SKU_E3],
        }),
        buildSnapshotUser({
          entraObjectId: 'u-shared-mbx',
          email: 'support@alpha.example',
          accountEnabled: false,
          mailboxKind: null,
          assignedLicenseSkuIds: [SKU_EXO],
        }),
      ];

      const groupMemberships: Record<string, EntraDirectorySnapshotGroupMembership> = {
        'grp-include': {
          status: 'known',
          groupId: 'grp-include',
          memberObjectIds: [
            'u-valid',
            'u-guest',
            'u-svc',
            'u-custom-pattern',
            'u-excluded-grp',
            'u-unlicensed',
            'u-unmatched',
            'u-disabled',
            'u-deleted',
            'u-shared-mbx',
          ],
          pages: 1,
        },
        'grp-exclude': {
          status: 'known',
          groupId: 'grp-exclude',
          memberObjectIds: ['u-excluded-grp'],
          pages: 1,
        },
      };

      const snapshot = buildSnapshot({
        users: { status: 'complete', pages: 1, items: users, reasons: [] },
        groupMemberships,
        sharedMailboxes: { status: 'known', mailboxObjectIds: ['u-shared-mbx'] },
      });

      // First: importSharedMailboxes = false -> shared mailbox excluded
      const withoutShared = projectClientLicenseHolders({
        tenantId: PSA_TENANT_1,
        managedTenantId: MANAGED_TENANT_ID,
        clientId: 'client-alpha',
        snapshot,
        mappings,
        filterOptions: {
          memberUsersOnly: true,
          licensedUsersOnly: true,
          customExclusionPatterns: ['contractor$'],
          includeGroupIds: ['grp-include'],
          excludeGroupIds: ['grp-exclude'],
          importSharedMailboxes: false,
        },
      });

      expect(withoutShared.complete).toBe(true);
      expect(withoutShared.withholdTotals).toBe(false);
      expect(withoutShared.holders.map((h) => h.entraObjectId)).toEqual(['u-valid']);
      expect(withoutShared.publishedSkuCounts).toEqual({ [SKU_E3]: 1 });
      expect(withoutShared.directoryCounts).toMatchObject({
        totalEvaluated: 11,
        ownedCount: 1,
        excludedCount: 7,
        unmatchedCount: 1,
        departedCount: 2,
        conflictCount: 0,
        deferredCount: 0,
      });

      // Second: importSharedMailboxes = true -> protected shared mailbox is included even though accountEnabled === false
      const withShared = projectClientLicenseHolders({
        tenantId: PSA_TENANT_1,
        managedTenantId: MANAGED_TENANT_ID,
        clientId: 'client-alpha',
        snapshot,
        mappings,
        filterOptions: {
          memberUsersOnly: true,
          licensedUsersOnly: true,
          customExclusionPatterns: ['contractor$'],
          includeGroupIds: ['grp-include'],
          excludeGroupIds: ['grp-exclude'],
          importSharedMailboxes: true,
        },
      });

      expect(withShared.complete).toBe(true);
      expect(withShared.holders.map((h) => h.entraObjectId)).toEqual(['u-shared-mbx', 'u-valid']);
      expect(withShared.publishedSkuCounts).toEqual({
        [SKU_EXO]: 1,
        [SKU_E3]: 1,
      });
      const sharedHolder = withShared.holders.find((h) => h.entraObjectId === 'u-shared-mbx')!;
      expect(sharedHolder.billingProfileClassification.mailboxKind).toBe('shared');
    });
  });

  describe('6. Incomplete snapshots & unavailable license facts — no false zeros (F016, F019)', () => {
    it('withholds totals on missing page / truncated user read and counts deferred absent known identities', () => {
      const snapshot = buildSnapshot({
        users: {
          status: 'incomplete',
          pages: 1,
          items: [
            buildSnapshotUser({
              entraObjectId: 'u-page1',
              email: 'p1@alpha.example',
              assignedLicenseSkuIds: [SKU_E3],
            }),
          ],
          reasons: ['missing_page'],
        },
        complete: false,
        incompleteReasons: ['missing_page'],
      });

      const projection = projectClientLicenseHolders({
        tenantId: PSA_TENANT_1,
        managedTenantId: MANAGED_TENANT_ID,
        clientId: 'client-alpha',
        snapshot,
        mappings: [
          {
            mappingId: 'map-alpha',
            clientId: 'client-alpha',
            partitionCriteria: { version: 1, mailDomains: ['alpha.example'] },
          },
        ],
        knownIdentityIds: ['u-page1', 'u-missing-from-page2'],
      });

      expect(projection.complete).toBe(false);
      expect(projection.withholdTotals).toBe(true);
      expect(projection.publishedSkuCounts).toBeNull();
      expect(projection.publishedHolderCount).toBeNull();
      expect(projection.observedSkuCounts).toEqual({ [SKU_E3]: 1 });
      expect(projection.unresolvedCounts).toEqual({
        conflictCount: 0,
        deferredCount: 1,
        missingLicenseFactsCount: 0,
        total: 1,
      });
      expect(projection.incompleteReasons).toEqual([
        'deferred_ownership_decision',
        'incomplete_directory_snapshot',
        'missing_page',
      ]);
    });

    it('withholds totals on incomplete delta reads', () => {
      const snapshot = buildSnapshot({
        readMode: 'delta',
        users: {
          status: 'incomplete',
          pages: 1,
          items: [],
          reasons: ['incomplete_delta'],
        },
        complete: false,
        incompleteReasons: ['incomplete_delta'],
      });

      const projection = projectClientLicenseHolders({
        tenantId: PSA_TENANT_1,
        managedTenantId: MANAGED_TENANT_ID,
        clientId: 'client-alpha',
        snapshot,
        mappings: [
          {
            mappingId: 'map-alpha',
            clientId: 'client-alpha',
            partitionCriteria: { version: 1, mailDomains: ['alpha.example'] },
          },
        ],
        knownIdentityIds: ['u-prior-1'],
      });

      expect(projection.complete).toBe(false);
      expect(projection.withholdTotals).toBe(true);
      expect(projection.publishedSkuCounts).toBeNull();
      expect(projection.unresolvedCounts.deferredCount).toBe(1);
      expect(projection.incompleteReasons).toContain('incomplete_delta');
      expect(projection.incompleteReasons).toContain('incomplete_directory_snapshot');
      expect(projection.incompleteReasons).toContain('deferred_ownership_decision');
    });

    it('withholds totals and marks deferred counts when a group membership read fails (including matched sibling)', () => {
      const mappings: EntraSiblingMappingRule[] = [
        {
          mappingId: 'map-alpha',
          clientId: 'client-alpha',
          partitionCriteria: { version: 1, mailDomains: ['alpha.example'] },
        },
        {
          mappingId: 'map-beta',
          clientId: 'client-beta',
          partitionCriteria: { version: 1, groupIds: ['grp-beta'] },
        },
      ];

      const snapshot = buildSnapshot({
        users: {
          status: 'complete',
          pages: 1,
          items: [
            buildSnapshotUser({
              entraObjectId: 'u-uncertain',
              email: 'uncertain@alpha.example',
              assignedLicenseSkuIds: [SKU_E3],
            }),
          ],
          reasons: [],
        },
        groupMemberships: {
          'grp-beta': {
            status: 'unknown',
            groupId: 'grp-beta',
            reason: 'group_read_failed',
          },
        },
        complete: false,
        incompleteReasons: ['group_read_failed'],
      });

      const dir = projectDirectoryLicenseHolders({
        tenantId: PSA_TENANT_1,
        managedTenantId: MANAGED_TENANT_ID,
        snapshot,
        mappings,
      });

      // Both client-alpha (matchedOwner) and client-beta (indeterminateMapping) are affected!
      for (const clientId of ['client-alpha', 'client-beta']) {
        const proj = dir.clientsById[clientId];
        expect(proj.complete).toBe(false);
        expect(proj.withholdTotals).toBe(true);
        expect(proj.publishedSkuCounts).toBeNull();
        expect(proj.holders).toEqual([]);
        expect(proj.unresolvedCounts.deferredCount).toBe(1);
        expect(proj.incompleteReasons).toEqual([
          'deferred_ownership_decision',
          'group_read_failed',
          'incomplete_directory_snapshot',
        ]);
      }
    });

    it('never coerces assignedLicenseSkuIds: null to [] when licensedUsersOnly is false', () => {
      const userWithNullSkus = buildSnapshotUser({
        entraObjectId: 'u-null-sku',
        email: 'nullsku@alpha.example',
        assignedLicenseCount: null,
        assignedLicenseSkuIds: null,
        completeness: { status: 'complete' },
      });
      const snapshot = buildSnapshot({
        users: { status: 'complete', pages: 1, items: [userWithNullSkus], reasons: [] },
        complete: true,
      });

      const projection = projectClientLicenseHolders({
        tenantId: PSA_TENANT_1,
        managedTenantId: MANAGED_TENANT_ID,
        clientId: 'client-alpha',
        snapshot,
        mappings: [
          {
            mappingId: 'map-alpha',
            clientId: 'client-alpha',
            partitionCriteria: { version: 1, mailDomains: ['alpha.example'] },
          },
        ],
        filterOptions: { licensedUsersOnly: false },
      });

      expect(projection.holders).toEqual([]);
      expect(projection.ownedUserCount).toBe(1);
      expect(projection.unlicensedOwnedUserCount).toBe(0);
      expect(projection.unresolvedCounts).toEqual({
        conflictCount: 0,
        deferredCount: 0,
        missingLicenseFactsCount: 1,
        total: 1,
      });
      expect(projection.complete).toBe(false);
      expect(projection.withholdTotals).toBe(true);
      expect(projection.publishedSkuCounts).toBeNull();
      expect(projection.publishedHolderCount).toBeNull();
      expect(projection.incompleteReasons).toEqual(['unavailable_license_facts']);
      expect(projection.billingProfileClassificationInputs).toEqual([]);
    });

    it('detects unavailableFields: ["assignedLicenses"] on an owned user when freshReadRequired is false', () => {
      const userWithUnavailableField = buildSnapshotUser({
        entraObjectId: 'u-unavail-lic',
        email: 'unavaillic@alpha.example',
        assignedLicenseSkuIds: [],
        completeness: {
          status: 'incomplete',
          reasons: ['unavailable'],
          freshReadRequired: false,
          unavailableFields: ['assignedLicenses'],
        },
      });
      // Even if a caller passes snapshot.complete: true synthetically, projection must catch unavailableFields
      const snapshot = buildSnapshot({
        users: { status: 'complete', pages: 1, items: [userWithUnavailableField], reasons: [] },
        complete: true,
      });

      const projection = projectClientLicenseHolders({
        tenantId: PSA_TENANT_1,
        managedTenantId: MANAGED_TENANT_ID,
        clientId: 'client-alpha',
        snapshot,
        mappings: [
          {
            mappingId: 'map-alpha',
            clientId: 'client-alpha',
            partitionCriteria: { version: 1, mailDomains: ['alpha.example'] },
          },
        ],
        filterOptions: { licensedUsersOnly: false },
      });

      expect(projection.holders).toEqual([]);
      expect(projection.unlicensedOwnedUserCount).toBe(0);
      expect(projection.unresolvedCounts.missingLicenseFactsCount).toBe(1);
      expect(projection.complete).toBe(false);
      expect(projection.withholdTotals).toBe(true);
      expect(projection.publishedSkuCounts).toBeNull();
      expect(projection.incompleteReasons).toEqual(['unavailable_license_facts']);
    });

    it('distinguishes confirmed empty assignedLicenseSkuIds: [] as complete with zero SKUs and unlicensedOwnedUserCount: 1', () => {
      const confirmedUnlicensedUser = buildSnapshotUser({
        entraObjectId: 'u-zero-lic',
        email: 'zero@alpha.example',
        assignedLicenseCount: 0,
        assignedLicenseSkuIds: [],
        completeness: { status: 'complete' },
      });
      const snapshot = buildSnapshot({
        users: { status: 'complete', pages: 1, items: [confirmedUnlicensedUser], reasons: [] },
      });

      const projection = projectClientLicenseHolders({
        tenantId: PSA_TENANT_1,
        managedTenantId: MANAGED_TENANT_ID,
        clientId: 'client-alpha',
        snapshot,
        mappings: [
          {
            mappingId: 'map-alpha',
            clientId: 'client-alpha',
            partitionCriteria: { version: 1, mailDomains: ['alpha.example'] },
          },
        ],
        filterOptions: { licensedUsersOnly: false },
      });

      expect(projection.complete).toBe(true);
      expect(projection.withholdTotals).toBe(false);
      expect(projection.holders).toEqual([]);
      expect(projection.holderCount).toBe(0);
      expect(projection.publishedHolderCount).toBe(0);
      expect(projection.ownedUserCount).toBe(1);
      expect(projection.unlicensedOwnedUserCount).toBe(1);
      expect(projection.observedSkuCounts).toEqual({});
      expect(projection.publishedSkuCounts).toEqual({});
      expect(projection.unresolvedCounts.total).toBe(0);
      expect(projection.incompleteReasons).toEqual([]);
    });
  });

  describe('7. Transfer A -> B and billing-profile classifier input contract (F020)', () => {
    it('moves holder exclusively from A to B, exposes directory facts, drops prior billing profile on transfer, and omits non-owned identities', () => {
      const mappings: EntraSiblingMappingRule[] = [
        {
          mappingId: 'map-a',
          clientId: 'client-a',
          partitionCriteria: { version: 1, groupIds: ['grp-a'] },
        },
        {
          mappingId: 'map-b',
          clientId: 'client-b',
          partitionCriteria: { version: 1, groupIds: ['grp-b'] },
        },
      ];

      const mover = buildSnapshotUser({
        entraObjectId: 'u-mover',
        email: 'morgan@shared.example',
        userPrincipalName: 'morgan@shared.onmicrosoft.com',
        department: 'Finance',
        companyName: 'Holding Group',
        userType: 'Member',
        jobTitle: 'Controller',
        assignedLicenseSkuIds: [SKU_E5, SKU_E3],
      });
      const stayer = buildSnapshotUser({
        entraObjectId: 'u-stayer',
        email: 'sam@shared.example',
        userPrincipalName: 'sam@shared.onmicrosoft.com',
        department: 'IT',
        companyName: 'Holding Group',
        assignedLicenseSkuIds: [SKU_E3],
      });
      const conflictingUser = buildSnapshotUser({
        entraObjectId: 'u-conflict',
        email: 'conflict@shared.example',
        assignedLicenseSkuIds: [SKU_E3],
      });
      const unmatchedUser = buildSnapshotUser({
        entraObjectId: 'u-unmatched',
        email: 'unmatched@shared.example',
        assignedLicenseSkuIds: [SKU_E3],
      });
      const departedUser = buildSnapshotUser({
        entraObjectId: 'u-departed',
        email: 'departed@shared.example',
        accountEnabled: false,
        assignedLicenseSkuIds: [SKU_E3],
      });

      // Before transfer: u-mover and u-stayer in grp-a
      const beforeSnapshot = buildSnapshot({
        snapshotId: 'snap-before',
        revision: 'snap_v1_before',
        users: {
          status: 'complete',
          pages: 1,
          items: [mover, stayer],
          reasons: [],
        },
        groupMemberships: {
          'grp-a': {
            status: 'known',
            groupId: 'grp-a',
            memberObjectIds: ['u-mover', 'u-stayer'],
            pages: 1,
          },
          'grp-b': {
            status: 'known',
            groupId: 'grp-b',
            memberObjectIds: [],
            pages: 1,
          },
        },
      });

      const beforeDir = projectDirectoryLicenseHolders({
        tenantId: PSA_TENANT_1,
        managedTenantId: MANAGED_TENANT_ID,
        snapshot: beforeSnapshot,
        mappings,
      });

      expect(beforeDir.clientsById['client-a'].holders.map((h) => h.entraObjectId)).toEqual([
        'u-mover',
        'u-stayer',
      ]);
      expect(beforeDir.clientsById['client-b'].holders).toEqual([]);

      // After transfer: u-mover moves to grp-b (+ extra known billing tag group, plus one unknown group ignored)
      const afterSnapshot = buildSnapshot({
        snapshotId: 'snap-after',
        revision: 'snap_v1_after',
        users: {
          status: 'complete',
          pages: 1,
          items: [mover, stayer, conflictingUser, unmatchedUser, departedUser],
          reasons: [],
        },
        groupMemberships: {
          'grp-a': {
            status: 'known',
            groupId: 'grp-a',
            memberObjectIds: ['u-stayer', 'u-conflict'],
            pages: 1,
          },
          'grp-b': {
            status: 'known',
            groupId: 'grp-b',
            memberObjectIds: ['u-mover', 'u-conflict'],
            pages: 1,
          },
          'GRP-FINANCE-TAG': {
            status: 'known',
            groupId: 'GRP-FINANCE-TAG',
            memberObjectIds: ['U-MOVER'],
            pages: 1,
          },
          'grp-unknown-extra': {
            status: 'unknown',
            groupId: 'grp-unknown-extra',
            reason: 'group_read_failed',
          },
        },
        // Snapshot complete flag true to focus on group membership fact filtering
        complete: true,
      });

      const priorOwnershipByObjectId: Record<string, EntraPriorOwnershipContext> = {
        'U-MOVER': {
          clientId: 'client-a',
          billingProfileId: 'profile-a-exec',
        },
        'u-stayer': {
          clientId: 'client-a',
          billingProfileId: 'profile-a-standard',
        },
      };

      const afterDir = projectDirectoryLicenseHolders({
        tenantId: PSA_TENANT_1,
        managedTenantId: MANAGED_TENANT_ID,
        snapshot: afterSnapshot,
        mappings,
        priorOwnershipByObjectId,
      });

      // Mover removed from A and exclusively under B
      expect(afterDir.clientsById['client-a'].holders.map((h) => h.entraObjectId)).toEqual([
        'u-stayer',
      ]);
      expect(afterDir.clientsById['client-b'].holders.map((h) => h.entraObjectId)).toEqual([
        'u-mover',
      ]);

      // Non-owned identities never appear in classification inputs
      const allClassifiedIds = afterDir.clients.flatMap((c) =>
        c.billingProfileClassificationInputs.map((i) => i.entraObjectId)
      );
      expect(allClassifiedIds).toEqual(['u-stayer', 'u-mover']);

      // Mover's classification input under Client B: prior profile from A dropped, billingProfileId === null
      const moverInput = afterDir.clientsById['client-b'].billingProfileClassificationInputs[0];
      expect(moverInput).toEqual({
        tenantId: PSA_TENANT_1,
        managedTenantId: MANAGED_TENANT_ID,
        entraTenantId: ENTRA_TENANT_ID,
        clientId: 'client-b',
        mappingId: 'map-b',
        snapshotId: 'snap-after',
        snapshotRevision: 'snap_v1_after',
        entraObjectId: 'u-mover',
        matchedCriteria: {
          legacyUnrestricted: false,
          groupIds: ['grp-b'],
          mailDomains: [],
          upnSuffixes: [],
          departments: [],
          companyNames: [],
        },
        email: 'morgan@shared.example',
        userPrincipalName: 'morgan@shared.onmicrosoft.com',
        department: 'Finance',
        companyName: 'Holding Group',
        userType: 'Member',
        jobTitle: 'Controller',
        mailboxKind: null,
        assignedLicenseSkuIds: [SKU_E3, SKU_E5],
        knownMemberGroupIds: ['grp-b', 'grp-finance-tag'],
        ownerChanged: true,
        priorClientId: 'client-a',
        priorProfileDroppedOnTransfer: true,
        billingProfileId: null,
      });

      // Stayer under Client A: ownerChanged is false, still billingProfileId === null
      const stayerInput = afterDir.clientsById['client-a'].billingProfileClassificationInputs[0];
      expect(stayerInput.ownerChanged).toBe(false);
      expect(stayerInput.priorClientId).toBe('client-a');
      expect(stayerInput.priorProfileDroppedOnTransfer).toBe(false);
      expect(stayerInput.billingProfileId).toBeNull();

      // Verify optional read-only classifier seam works purely over the contract
      const classifier: EntraBillingProfileClassifier = (input) => {
        if (input.clientId === 'client-b' && input.department === 'Finance') {
          return { billingProfileId: 'profile-b-finance', reason: 'department_match' };
        }
        return null;
      };
      expect(classifier(moverInput)).toEqual({
        billingProfileId: 'profile-b-finance',
        reason: 'department_match',
      });
    });
  });

  describe('8. Determinism, immutability, and fail-fast validation', () => {
    it('produces identical output regardless of sibling rule order, user order, or SKU order without mutating inputs', () => {
      const mappingsForward = buildFourClientMappings();
      const mappingsReversed = [...mappingsForward].reverse();

      const usersForward: EntraDirectorySnapshotUser[] = [
        buildSnapshotUser({
          entraObjectId: 'u-1',
          email: 'u1@alpha.example',
          assignedLicenseSkuIds: [SKU_E5, SKU_E3],
        }),
        buildSnapshotUser({
          entraObjectId: 'u-2',
          email: 'u2@shared.example',
          companyName: 'Delta Holdings',
          assignedLicenseSkuIds: [SKU_BP, SKU_EXO],
        }),
        buildSnapshotUser({
          entraObjectId: 'u-3',
          email: 'u3@alpha.example',
          assignedLicenseSkuIds: [SKU_E3, SKU_E5, SKU_E3],
        }),
      ];
      const usersReversed: EntraDirectorySnapshotUser[] = [
        buildSnapshotUser({
          entraObjectId: 'u-3',
          email: 'u3@alpha.example',
          assignedLicenseSkuIds: [SKU_E5, SKU_E3],
        }),
        buildSnapshotUser({
          entraObjectId: 'u-2',
          email: 'u2@shared.example',
          companyName: 'Delta Holdings',
          assignedLicenseSkuIds: [SKU_EXO, SKU_BP],
        }),
        buildSnapshotUser({
          entraObjectId: 'u-1',
          email: 'u1@alpha.example',
          assignedLicenseSkuIds: [SKU_E3, SKU_E5],
        }),
      ];

      const groupMemberships: Record<string, EntraDirectorySnapshotGroupMembership> = {
        'grp-beta': { status: 'known', groupId: 'grp-beta', memberObjectIds: [], pages: 1 },
      };

      const snapshotA = buildSnapshot({
        users: { status: 'complete', pages: 1, items: usersForward, reasons: [] },
        groupMemberships,
      });
      const snapshotB = buildSnapshot({
        users: { status: 'complete', pages: 1, items: usersReversed, reasons: [] },
        groupMemberships,
      });

      const snapshotABefore = JSON.stringify(snapshotA);
      const mappingsBefore = JSON.stringify(mappingsForward);

      const projA = projectDirectoryLicenseHolders({
        tenantId: PSA_TENANT_1,
        managedTenantId: MANAGED_TENANT_ID,
        snapshot: snapshotA,
        mappings: mappingsForward,
      });
      const projB = projectDirectoryLicenseHolders({
        tenantId: PSA_TENANT_1,
        managedTenantId: MANAGED_TENANT_ID,
        snapshot: snapshotB,
        mappings: mappingsReversed,
      });

      expect(projA).toEqual(projB);
      expect(JSON.stringify(snapshotA)).toBe(snapshotABefore);
      expect(JSON.stringify(mappingsForward)).toBe(mappingsBefore);
    });

    it('fails fast on invalid keys, revision mismatch, managedTenantId mismatch, duplicate client rules, and unmapped client', () => {
      const snapshot = buildSnapshot({
        managedTenantId: MANAGED_TENANT_ID,
        revision: 'snap_v1_expected',
        users: { status: 'complete', pages: 1, items: [], reasons: [] },
      });
      const validMappings: EntraSiblingMappingRule[] = [
        {
          mappingId: 'map-a',
          clientId: 'client-a',
          partitionCriteria: { version: 1, mailDomains: ['alpha.example'] },
        },
      ];

      expect(() =>
        projectDirectoryLicenseHolders({
          tenantId: '   ',
          managedTenantId: MANAGED_TENANT_ID,
          snapshot,
          mappings: validMappings,
        })
      ).toThrow(/tenantId/i);

      expect(() =>
        projectDirectoryLicenseHolders({
          tenantId: PSA_TENANT_1,
          managedTenantId: '',
          snapshot,
          mappings: validMappings,
        })
      ).toThrow(/managedTenantId/i);

      expect(() =>
        projectDirectoryLicenseHolders({
          tenantId: PSA_TENANT_1,
          managedTenantId: '99999999-9999-4999-8999-999999999999',
          snapshot,
          mappings: validMappings,
        })
      ).toThrow(/does not match requested managedTenantId/i);

      expect(() =>
        projectDirectoryLicenseHolders({
          tenantId: PSA_TENANT_1,
          managedTenantId: MANAGED_TENANT_ID,
          snapshot,
          expectedSnapshotRevision: 'snap_v1_stale',
          mappings: validMappings,
        })
      ).toThrow(/Snapshot revision mismatch/i);

      expect(() =>
        projectDirectoryLicenseHolders({
          tenantId: PSA_TENANT_1,
          managedTenantId: MANAGED_TENANT_ID,
          snapshot,
          mappings: [
            { mappingId: 'map-1', clientId: 'client-a', partitionCriteria: null },
            { mappingId: 'map-2', clientId: 'CLIENT-A', partitionCriteria: null },
          ],
        })
      ).toThrow(/Duplicate active clientId/i);

      expect(() =>
        projectDirectoryLicenseHolders({
          tenantId: PSA_TENANT_1,
          managedTenantId: MANAGED_TENANT_ID,
          snapshot,
          mappings: [
            { mappingId: 'map-dup', clientId: 'client-a', partitionCriteria: null },
            { mappingId: 'map-dup', clientId: 'client-b', partitionCriteria: null },
          ],
        })
      ).toThrow(/Duplicate mappingId/i);

      expect(() =>
        projectClientLicenseHolders({
          tenantId: PSA_TENANT_1,
          managedTenantId: MANAGED_TENANT_ID,
          clientId: '   ',
          snapshot,
          mappings: validMappings,
        })
      ).toThrow(/clientId/i);

      expect(() =>
        projectClientLicenseHolders({
          tenantId: PSA_TENANT_1,
          managedTenantId: MANAGED_TENANT_ID,
          clientId: 'client-unmapped',
          snapshot,
          mappings: validMappings,
        })
      ).toThrow(/has no active Entra mapping/i);
    });
  });

  describe('9. Multi-PSA-tenant isolation (F018, F019)', () => {
    it('isolates two PSA tenants sharing identical external entraTenantId and entraObjectId values', () => {
      const sharedUser = buildSnapshotUser({
        entraTenantId: ENTRA_TENANT_ID,
        entraObjectId: 'shared-obj-id-1',
        email: 'user@shared.example',
        assignedLicenseSkuIds: [SKU_E3],
      });

      const incompleteTenant1Snapshot = buildSnapshot({
        snapshotId: 'snap-t1',
        revision: 'snap_v1_t1',
        entraTenantId: ENTRA_TENANT_ID,
        managedTenantId: 'mt-tenant-1',
        users: {
          status: 'incomplete',
          pages: 1,
          items: [sharedUser],
          reasons: ['page_fetch_failed'],
        },
        complete: false,
        incompleteReasons: ['page_fetch_failed'],
      });

      const completeTenant2Snapshot = buildSnapshot({
        snapshotId: 'snap-t2',
        revision: 'snap_v1_t2',
        entraTenantId: ENTRA_TENANT_ID,
        managedTenantId: 'mt-tenant-2',
        users: {
          status: 'complete',
          pages: 1,
          items: [sharedUser],
          reasons: [],
        },
        complete: true,
        incompleteReasons: [],
      });

      const projTenant1 = projectClientLicenseHolders({
        tenantId: PSA_TENANT_1,
        managedTenantId: 'mt-tenant-1',
        clientId: 'client-shared-name',
        snapshot: incompleteTenant1Snapshot,
        mappings: [
          {
            mappingId: 'map-t1',
            clientId: 'client-shared-name',
            partitionCriteria: { version: 1, mailDomains: ['shared.example'] },
          },
        ],
      });

      const projTenant2 = projectClientLicenseHolders({
        tenantId: PSA_TENANT_2,
        managedTenantId: 'mt-tenant-2',
        clientId: 'client-shared-name',
        snapshot: completeTenant2Snapshot,
        mappings: [
          {
            mappingId: 'map-t2',
            clientId: 'client-shared-name',
            partitionCriteria: { version: 1, mailDomains: ['shared.example'] },
          },
        ],
      });

      expect(projTenant1.tenantId).toBe(PSA_TENANT_1);
      expect(projTenant1.complete).toBe(false);
      expect(projTenant1.withholdTotals).toBe(true);
      expect(projTenant1.publishedSkuCounts).toBeNull();

      expect(projTenant2.tenantId).toBe(PSA_TENANT_2);
      expect(projTenant2.complete).toBe(true);
      expect(projTenant2.withholdTotals).toBe(false);
      expect(projTenant2.publishedSkuCounts).toEqual({ [SKU_E3]: 1 });
      expect(projTenant2.billingProfileClassificationInputs[0].tenantId).toBe(PSA_TENANT_2);
    });
  });

  describe('10. S1 -> S2 criteria adapter and read-only tenant-scoped DB reader', () => {
    it('maps persisted S1 emailDomains to S2 mailDomains without dropping any selector fields', () => {
      const persisted: EntraMappingPartitionCriteria = {
        version: 1,
        groupIds: ['grp-1', 'grp-2'],
        emailDomains: ['alpha.example', 'sub.alpha.example'],
        upnSuffixes: ['alpha.onmicrosoft.com'],
        departments: ['engineering'],
        companyNames: ['alpha corp'],
      };

      const mapped = toResolverPartitionCriteria(persisted);
      expect(mapped).toEqual({
        version: 1,
        groupIds: ['grp-1', 'grp-2'],
        mailDomains: ['alpha.example', 'sub.alpha.example'],
        upnSuffixes: ['alpha.onmicrosoft.com'],
        departments: ['engineering'],
        companyNames: ['alpha corp'],
      });
      expect(toResolverPartitionCriteria(null)).toBeNull();
      expect(toResolverPartitionCriteria(undefined)).toBeNull();
      expect(() =>
        toResolverPartitionCriteria({
          ...persisted,
          version: 2 as unknown as 1,
        })
      ).toThrow(/Unsupported persisted Entra partition criteria version/i);

      const rule = toResolverSiblingMappingRule({
        mapping_id: 'map-row-1',
        client_id: 'client-row-1',
        partition_criteria: persisted,
      });
      expect(rule.partitionCriteria?.mailDomains).toEqual(['alpha.example', 'sub.alpha.example']);

      expect(() =>
        toResolverSiblingMappingRule({
          mapping_id: 'map-row-2',
          client_id: null,
          partition_criteria: null,
        })
      ).toThrow(/client_id/i);
    });

    function createMockReadOnlyKnex(fixture: {
      managedTenantRow?: Record<string, unknown>;
      mappingRows?: Array<Record<string, unknown>>;
      settingsRow?: Record<string, unknown>;
      filterOverrideRow?: Record<string, unknown>;
    }) {
      const queriedTables: string[] = [];
      const joinedTables: string[] = [];
      const tenantPredicates: Array<{ table: string; where: Record<string, unknown> }> = [];
      const writeAttempted: string[] = [];

      const makeBuilder = (tableName: string) => {
        const baseTable = tableName.split(/\s+as\s+/i)[0].trim();
        const builder: Record<string, unknown> = {
          where(condition: Record<string, unknown> | string) {
            if (typeof condition === 'object' && condition !== null && 'tenant' in condition) {
              tenantPredicates.push({ table: baseTable, where: condition });
            }
            return builder;
          },
          andWhere() {
            return builder;
          },
          whereNotNull() {
            return builder;
          },
          select() {
            return builder;
          },
          orderBy() {
            return builder;
          },
          innerJoin(joinedTable: string, callback?: (this: Record<string, unknown>) => void) {
            joinedTables.push(joinedTable);
            if (typeof callback === 'function') {
              const joinClause = {
                on() {
                  return joinClause;
                },
                andOn() {
                  return joinClause;
                },
              };
              callback.call(joinClause);
            }
            return builder;
          },
          join(joinedTable: string, callback?: (this: Record<string, unknown>) => void) {
            joinedTables.push(joinedTable);
            if (typeof callback === 'function') {
              const joinClause = {
                on() {
                  return joinClause;
                },
                andOn() {
                  return joinClause;
                },
              };
              callback.call(joinClause);
            }
            return builder;
          },
          async first() {
            if (baseTable === 'entra_managed_tenants') return fixture.managedTenantRow;
            if (baseTable === 'entra_sync_settings') return fixture.settingsRow;
            if (baseTable === 'entra_managed_tenant_user_filters') {
              return fixture.filterOverrideRow;
            }
            return undefined;
          },
          then(
            onFulfilled: (value: unknown) => unknown,
            onRejected?: (reason: unknown) => unknown
          ) {
            const rows =
              baseTable === 'entra_client_tenant_mappings' ? (fixture.mappingRows ?? []) : [];
            return Promise.resolve(rows).then(onFulfilled, onRejected);
          },
          insert() {
            writeAttempted.push(`insert:${baseTable}`);
            throw new Error(`Unexpected write on ${baseTable}`);
          },
          update() {
            writeAttempted.push(`update:${baseTable}`);
            throw new Error(`Unexpected write on ${baseTable}`);
          },
          del() {
            writeAttempted.push(`del:${baseTable}`);
            throw new Error(`Unexpected write on ${baseTable}`);
          },
          delete() {
            writeAttempted.push(`delete:${baseTable}`);
            throw new Error(`Unexpected write on ${baseTable}`);
          },
        };
        return builder;
      };

      const knex = ((tableName: string) => {
        queriedTables.push(tableName);
        return makeBuilder(tableName);
      }) as unknown as Knex;

      return { knex, queriedTables, joinedTables, tenantPredicates, writeAttempted };
    }

    it('reads active sibling mappings via tenantDb, preserves persisted emailDomains -> mailDomains, and never touches contacts or writes', async () => {
      const mockDb = createMockReadOnlyKnex({
        managedTenantRow: {
          managed_tenant_id: MANAGED_TENANT_ID,
          entra_tenant_id: ENTRA_TENANT_ID,
        },
        mappingRows: [
          {
            mapping_id: 'map-email-domain',
            client_id: 'client-email-domain',
            partition_criteria: {
              version: 1,
              groupIds: [],
              emailDomains: ['alpha.example'],
              upnSuffixes: [],
              departments: [],
              companyNames: [],
            },
          },
          {
            mapping_id: 'map-other',
            client_id: 'client-other',
            partition_criteria: {
              version: 1,
              groupIds: [],
              emailDomains: ['other.example'],
              upnSuffixes: [],
              departments: [],
              companyNames: [],
            },
          },
        ],
        settingsRow: {
          user_filter_config: {
            version: 1,
            memberUsersOnly: true,
            licensedUsersOnly: false,
            includeGroupIds: [],
            excludeGroupIds: [],
            exclusionPatterns: [],
            deactivateExcludedContacts: false,
            importSharedMailboxes: false,
          },
        },
        filterOverrideRow: undefined,
      });

      const snapshot = buildSnapshot({
        users: {
          status: 'complete',
          pages: 1,
          items: [
            buildSnapshotUser({
              entraObjectId: 'u-alpha-member',
              email: 'member@alpha.example',
              userPrincipalName: 'member@shared.onmicrosoft.com',
              userType: 'Member',
              assignedLicenseSkuIds: [SKU_E3],
            }),
            buildSnapshotUser({
              entraObjectId: 'u-alpha-guest',
              email: 'guest@alpha.example',
              userPrincipalName: 'guest@shared.onmicrosoft.com',
              userType: 'Guest',
              assignedLicenseSkuIds: [SKU_E3],
            }),
          ],
          reasons: [],
        },
      });

      const result = await readClientLicenseHoldersWithDb(mockDb.knex, {
        tenantId: PSA_TENANT_1,
        managedTenantId: MANAGED_TENANT_ID,
        clientId: 'client-email-domain',
        snapshot,
      });

      expect(result.complete).toBe(true);
      expect(result.holders.map((h) => h.entraObjectId)).toEqual(['u-alpha-member']);
      expect(result.holders[0].matchedCriteria.mailDomains).toEqual(['alpha.example']);
      expect(result.publishedSkuCounts).toEqual({ [SKU_E3]: 1 });
      expect(result.directoryCounts.excludedCount).toBe(1);

      // Strictly read-only, tenant-scoped, zero contact/contact-link reads
      expect(mockDb.writeAttempted).toEqual([]);
      expect(mockDb.queriedTables.some((t) => t.includes('contact'))).toBe(false);
      expect(mockDb.joinedTables).toContain('entra_managed_tenants as t');
      expect(mockDb.queriedTables.map((t) => t.split(' ')[0]).sort()).toEqual([
        'entra_client_tenant_mappings',
        'entra_managed_tenant_user_filters',
        'entra_managed_tenants',
        'entra_sync_settings',
      ]);
    });

    it('collects a snapshot through an EntraProviderAdapter when snapshot is omitted and fails fast on tenant mismatch or missing inputs', async () => {
      const mockDb = createMockReadOnlyKnex({
        managedTenantRow: {
          managed_tenant_id: MANAGED_TENANT_ID,
          entra_tenant_id: ENTRA_TENANT_ID,
        },
        mappingRows: [
          {
            mapping_id: 'map-alpha',
            client_id: 'client-alpha',
            partition_criteria: {
              version: 1,
              groupIds: [],
              emailDomains: ['alpha.example'],
              upnSuffixes: [],
              departments: [],
              companyNames: [],
            },
          },
        ],
        settingsRow: undefined,
        filterOverrideRow: undefined,
      });

      const collectedSnapshot = buildSnapshot({
        users: {
          status: 'complete',
          pages: 1,
          items: [
            buildSnapshotUser({
              entraObjectId: 'u-via-adapter',
              email: 'via@alpha.example',
              assignedLicenseSkuIds: [SKU_BP],
            }),
          ],
          reasons: [],
        },
      });

      const collectDirectorySnapshot = vi.fn(async () => collectedSnapshot);
      const adapter = {
        connectionType: 'direct',
        collectDirectorySnapshot,
      } as unknown as EntraProviderAdapter;

      const dirProj = await readDirectoryLicenseHoldersWithDb(mockDb.knex, {
        tenantId: PSA_TENANT_1,
        managedTenantId: MANAGED_TENANT_ID,
        adapter,
      });

      expect(collectDirectorySnapshot).toHaveBeenCalledTimes(1);
      expect(collectDirectorySnapshot).toHaveBeenCalledWith(
        expect.objectContaining({
          tenant: PSA_TENANT_1,
          managedTenantId: MANAGED_TENANT_ID,
          entraTenantId: ENTRA_TENANT_ID,
          siblingMappings: [
            expect.objectContaining({
              mappingId: 'map-alpha',
              clientId: 'client-alpha',
              partitionCriteria: expect.objectContaining({
                mailDomains: ['alpha.example'],
              }),
            }),
          ],
        })
      );
      expect(dirProj.clientsById['client-alpha'].publishedSkuCounts).toEqual({ [SKU_BP]: 1 });

      // Fail fast when neither snapshot nor adapter is provided
      await expect(
        readDirectoryLicenseHoldersWithDb(mockDb.knex, {
          tenantId: PSA_TENANT_1,
          managedTenantId: MANAGED_TENANT_ID,
        })
      ).rejects.toThrow(/requires either a pre-collected snapshot or an EntraProviderAdapter/i);

      // Fail fast when snapshot entraTenantId disagrees with managed directory row
      await expect(
        readDirectoryLicenseHoldersWithDb(mockDb.knex, {
          tenantId: PSA_TENANT_1,
          managedTenantId: MANAGED_TENANT_ID,
          snapshot: buildSnapshot({
            entraTenantId: '99999999-9999-4999-8999-999999999999',
          }),
        })
      ).rejects.toThrow(/does not match managed directory/i);

      // Fail fast when managed directory does not exist in this PSA tenant
      const missingDb = createMockReadOnlyKnex({ managedTenantRow: undefined });
      await expect(
        readDirectoryLicenseHoldersWithDb(missingDb.knex, {
          tenantId: PSA_TENANT_1,
          managedTenantId: MANAGED_TENANT_ID,
          snapshot: collectedSnapshot,
        })
      ).rejects.toThrow(/was not found for tenant/i);
    });
  });
});
