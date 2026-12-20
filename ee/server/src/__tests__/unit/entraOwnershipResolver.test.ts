import { describe, expect, it } from 'vitest';
import {
  extractExactDomain,
  isPartitionCriteriaEmpty,
  normalizePartitionCriteria,
  resolveDirectoryIdentityOwnership,
  resolveDirectoryOwnership,
  resolveDirectorySnapshotOwnership,
  type EntraDirectorySnapshot,
  type EntraFilterExclusionReason,
  type EntraGroupMembershipFacts,
  type EntraOwnershipDecision,
  type EntraOwnershipDirectoryUser,
  type EntraPartitionCriteria,
  type EntraSiblingMappingRule,
} from '@ee/lib/integrations/entra/ownership';
import type { EntraUserFilterOptions } from '@ee/lib/integrations/entra/sync/userFilterPipeline';

const ENTRA_TENANT_ID = '11111111-1111-4111-8111-111111111111';

function buildUser(
  overrides: Partial<EntraOwnershipDirectoryUser> = {}
): EntraOwnershipDirectoryUser {
  return {
    entraTenantId: ENTRA_TENANT_ID,
    entraObjectId: 'user-obj-1',
    userPrincipalName: 'alice@acme.com',
    email: 'alice@acme.com',
    displayName: 'Alice Example',
    givenName: 'Alice',
    surname: 'Example',
    accountEnabled: true,
    userType: 'Member',
    assignedLicenseCount: 1,
    jobTitle: 'Engineer',
    mobilePhone: null,
    businessPhones: [],
    department: 'Engineering',
    companyName: 'Acme Corp',
    raw: {},
    ...overrides,
  };
}

function buildMapping(
  clientId: string,
  mappingId: string,
  partitionCriteria?: EntraPartitionCriteria | null
): EntraSiblingMappingRule {
  return {
    clientId,
    mappingId,
    partitionCriteria,
  };
}

describe('Entra directory ownership resolver (S2)', () => {
  describe('F010: inherited eligibility, exclusions, and shared-mailbox protection', () => {
    const acmeRule = buildMapping('client-acme', 'map-acme', {
      version: 1,
      mailDomains: ['acme.com'],
      groupIds: ['grp-acme'],
    });
    const knownGroups: EntraGroupMembershipFacts = {
      'grp-acme': { status: 'known', memberObjectIds: new Set(['u-excl']) },
    };

    const exclusionCases: Array<{
      label: string;
      user: EntraOwnershipDirectoryUser;
      filterOptions: EntraUserFilterOptions;
      expectedReason: EntraFilterExclusionReason;
    }> = [
      {
        label: 'missing_identity when neither UPN nor email is a valid email',
        user: buildUser({
          entraObjectId: 'u-excl',
          userPrincipalName: 'invalid-upn',
          email: null,
        }),
        filterOptions: {},
        expectedReason: 'missing_identity',
      },
      {
        label: 'guest_user when memberUsersOnly is enabled',
        user: buildUser({
          entraObjectId: 'u-excl',
          userType: 'Guest',
        }),
        filterOptions: { memberUsersOnly: true },
        expectedReason: 'guest_user',
      },
      {
        label: 'unlicensed when licensedUsersOnly is enabled',
        user: buildUser({
          entraObjectId: 'u-excl',
          assignedLicenseCount: 0,
        }),
        filterOptions: { licensedUsersOnly: true },
        expectedReason: 'unlicensed',
      },
      {
        label: 'service_account from default service-account patterns',
        user: buildUser({
          entraObjectId: 'u-excl',
          userPrincipalName: 'svc-backup@acme.com',
          email: 'svc-backup@acme.com',
          displayName: 'Backup Service',
        }),
        filterOptions: {},
        expectedReason: 'service_account',
      },
      {
        label: 'tenant_custom_pattern from customExclusionPatterns',
        user: buildUser({
          entraObjectId: 'u-excl',
          displayName: 'Alice Contractor',
        }),
        filterOptions: { customExclusionPatterns: ['contractor$'] },
        expectedReason: 'tenant_custom_pattern',
      },
      {
        label: 'excluded_group from directory-level excludeMemberIds',
        user: buildUser({ entraObjectId: 'u-excl' }),
        filterOptions: {
          excludeGroupIds: ['dir-deny'],
          excludeMemberIds: new Set(['u-excl']),
        },
        expectedReason: 'excluded_group',
      },
      {
        label: 'not_in_included_group from directory-level includeGroupIds',
        user: buildUser({ entraObjectId: 'u-excl' }),
        filterOptions: {
          includeGroupIds: ['dir-allow'],
          includeMemberIds: new Set(['someone-else']),
        },
        expectedReason: 'not_in_included_group',
      },
    ];

    it.each(exclusionCases)(
      'applies $label before partitioning',
      ({ user, filterOptions, expectedReason }) => {
        const decision = resolveDirectoryIdentityOwnership({
          user,
          mappings: [acmeRule],
          groupMemberships: knownGroups,
          filterOptions,
        });

        expect(decision).toEqual({
          outcome: 'unassigned',
          identity: {
            entraTenantId: ENTRA_TENANT_ID,
            entraObjectId: 'u-excl',
          },
          reason: 'excluded',
          exclusionReason: expectedReason,
        });
      }
    );

    const sharedMailboxCases: Array<{
      label: string;
      user: EntraOwnershipDirectoryUser;
      filterOptions: EntraUserFilterOptions;
      expected: EntraOwnershipDecision;
    }> = [
      {
        label: 'shared mailbox via sharedMailboxIds with importSharedMailboxes=false is excluded as shared_mailbox, not disabled',
        user: buildUser({
          entraObjectId: 'shared-1',
          mailboxKind: undefined,
          accountEnabled: false,
          assignedLicenseCount: 0,
          userType: 'Guest',
          email: 'support@acme.com',
          userPrincipalName: 'support@acme.com',
        }),
        filterOptions: {
          importSharedMailboxes: false,
          memberUsersOnly: true,
          licensedUsersOnly: true,
          sharedMailboxIds: new Set(['shared-1']),
        },
        expected: {
          outcome: 'unassigned',
          identity: { entraTenantId: ENTRA_TENANT_ID, entraObjectId: 'shared-1' },
          reason: 'excluded',
          exclusionReason: 'shared_mailbox',
        },
      },
      {
        label: 'shared mailbox with importSharedMailboxes=true bypasses disabled/guest/unlicensed and proceeds to partitioning',
        user: buildUser({
          entraObjectId: 'shared-2',
          mailboxKind: undefined,
          accountEnabled: false,
          assignedLicenseCount: 0,
          userType: 'Guest',
          email: 'billing@acme.com',
          userPrincipalName: 'billing@acme.com',
        }),
        filterOptions: {
          importSharedMailboxes: true,
          memberUsersOnly: true,
          licensedUsersOnly: true,
          sharedMailboxIds: new Set(['shared-2']),
        },
        expected: {
          outcome: 'owned',
          identity: { entraTenantId: ENTRA_TENANT_ID, entraObjectId: 'shared-2' },
          owner: {
            clientId: 'client-acme',
            mappingId: 'map-acme',
            matchedCriteria: {
              legacyUnrestricted: false,
              groupIds: [],
              mailDomains: ['acme.com'],
              upnSuffixes: [],
              departments: [],
              companyNames: [],
            },
          },
        },
      },
      {
        label: 'shared mailbox with importSharedMailboxes=true still respects custom exclusion patterns',
        user: buildUser({
          entraObjectId: 'shared-3',
          mailboxKind: 'shared',
          accountEnabled: false,
          email: 'archive-box@acme.com',
          userPrincipalName: 'archive-box@acme.com',
        }),
        filterOptions: {
          importSharedMailboxes: true,
          customExclusionPatterns: ['^archive-'],
        },
        expected: {
          outcome: 'unassigned',
          identity: { entraTenantId: ENTRA_TENANT_ID, entraObjectId: 'shared-3' },
          reason: 'excluded',
          exclusionReason: 'tenant_custom_pattern',
        },
      },
      {
        label: 'shared mailbox with importSharedMailboxes=true still respects service-account patterns',
        user: buildUser({
          entraObjectId: 'shared-4',
          mailboxKind: 'shared',
          accountEnabled: false,
          email: 'noreply@acme.com',
          userPrincipalName: 'noreply@acme.com',
        }),
        filterOptions: {
          importSharedMailboxes: true,
        },
        expected: {
          outcome: 'unassigned',
          identity: { entraTenantId: ENTRA_TENANT_ID, entraObjectId: 'shared-4' },
          reason: 'excluded',
          exclusionReason: 'service_account',
        },
      },
      {
        label: 'shared mailbox with importSharedMailboxes=true still respects directory-level excluded_group',
        user: buildUser({
          entraObjectId: 'shared-5',
          mailboxKind: 'shared',
          accountEnabled: false,
          email: 'ops@acme.com',
          userPrincipalName: 'ops@acme.com',
        }),
        filterOptions: {
          importSharedMailboxes: true,
          excludeGroupIds: ['dir-deny'],
          excludeMemberIds: new Set(['shared-5']),
        },
        expected: {
          outcome: 'unassigned',
          identity: { entraTenantId: ENTRA_TENANT_ID, entraObjectId: 'shared-5' },
          reason: 'excluded',
          exclusionReason: 'excluded_group',
        },
      },
      {
        label: 'shared mailbox with importSharedMailboxes=true still respects directory-level not_in_included_group',
        user: buildUser({
          entraObjectId: 'shared-6',
          mailboxKind: 'shared',
          accountEnabled: false,
          email: 'ops@acme.com',
          userPrincipalName: 'ops@acme.com',
        }),
        filterOptions: {
          importSharedMailboxes: true,
          includeGroupIds: ['dir-allow'],
          includeMemberIds: new Set(),
        },
        expected: {
          outcome: 'unassigned',
          identity: { entraTenantId: ENTRA_TENANT_ID, entraObjectId: 'shared-6' },
          reason: 'excluded',
          exclusionReason: 'not_in_included_group',
        },
      },
    ];

    it.each(sharedMailboxCases)('$label', ({ user, filterOptions, expected }) => {
      const domainOnlyRule = buildMapping('client-acme', 'map-acme', {
        version: 1,
        mailDomains: ['acme.com'],
      });
      const decision = resolveDirectoryIdentityOwnership({
        user,
        mappings: [domainOnlyRule],
        filterOptions,
      });

      expect(decision).toEqual(expected);
    });

    it('propagates unknownFieldCounts and warnings from filterEntraUsers without failing open on exclusions', () => {
      const result = resolveDirectoryOwnership({
        users: [
          buildUser({
            entraObjectId: 'u-unknown-fields',
            userType: null,
            assignedLicenseCount: null,
          }),
        ],
        mappings: [
          buildMapping('client-acme', 'map-acme', { version: 1, mailDomains: ['acme.com'] }),
        ],
        filterOptions: {
          memberUsersOnly: true,
          licensedUsersOnly: true,
          mailboxDetectionWarning: 'Exchange probe degraded',
        },
      });

      expect(result.decisions[0]?.outcome).toBe('owned');
      expect(result.unknownFieldCounts).toEqual({ userType: 1, assignedLicenseCount: 1 });
      expect(result.warnings).toEqual(['Exchange probe degraded']);
    });
  });

  describe('F011: security and M365 group matching by stable ID, pagination, and known vs unknown facts', () => {
    const secGroupId = 'aaaaaaaa-1111-4111-8111-111111111111';
    const m365GroupId = 'bbbbbbbb-2222-4222-8222-222222222222';

    it('matches security and Microsoft 365 groups by stable ID with case/whitespace normalization', () => {
      const mappings: EntraSiblingMappingRule[] = [
        buildMapping('client-sec', 'map-sec', {
          version: 1,
          groupIds: [`  ${secGroupId.toUpperCase()}  `],
        }),
        buildMapping('client-m365', 'map-m365', {
          version: 1,
          groupIds: [m365GroupId],
        }),
      ];

      const memberships: EntraGroupMembershipFacts = new Map([
        [secGroupId.toLowerCase(), { status: 'known', memberObjectIds: new Set(['USER-SEC-1']) }],
        [m365GroupId.toUpperCase(), { status: 'known', memberObjectIds: ['user-m365-1'] }],
      ]);

      const secDecision = resolveDirectoryIdentityOwnership({
        user: buildUser({ entraObjectId: 'user-sec-1' }),
        mappings,
        groupMemberships: memberships,
      });
      const m365Decision = resolveDirectoryIdentityOwnership({
        user: buildUser({ entraObjectId: 'USER-M365-1' }),
        mappings,
        groupMemberships: memberships,
      });

      expect(secDecision).toEqual({
        outcome: 'owned',
        identity: { entraTenantId: ENTRA_TENANT_ID, entraObjectId: 'user-sec-1' },
        owner: {
          clientId: 'client-sec',
          mappingId: 'map-sec',
          matchedCriteria: {
            legacyUnrestricted: false,
            groupIds: [secGroupId],
            mailDomains: [],
            upnSuffixes: [],
            departments: [],
            companyNames: [],
          },
        },
      });

      expect(m365Decision).toEqual({
        outcome: 'owned',
        identity: { entraTenantId: ENTRA_TENANT_ID, entraObjectId: 'USER-M365-1' },
        owner: {
          clientId: 'client-m365',
          mappingId: 'map-m365',
          matchedCriteria: {
            legacyUnrestricted: false,
            groupIds: [m365GroupId],
            mailDomains: [],
            upnSuffixes: [],
            departments: [],
            companyNames: [],
          },
        },
      });
    });

    it('keeps ownership stable across group display-name renames (depends only on stable ID)', () => {
      // Simulate upstream directory metadata where group displayName changed from "Alpha Staff" to "Renamed Corp All".
      const groupBeforeRename = { id: secGroupId, displayName: 'Alpha Staff' };
      const groupAfterRename = { id: secGroupId, displayName: 'Renamed Corp All' };

      const user = buildUser({ entraObjectId: 'u-stable' });
      const ruleBefore = buildMapping('client-alpha', 'map-alpha', {
        version: 1,
        groupIds: [groupBeforeRename.id],
      });
      const ruleAfter = buildMapping('client-alpha', 'map-alpha', {
        version: 1,
        groupIds: [groupAfterRename.id],
      });
      const memberships: EntraGroupMembershipFacts = {
        [secGroupId]: { status: 'known', memberObjectIds: new Set(['u-stable']) },
      };

      const before = resolveDirectoryIdentityOwnership({
        user,
        mappings: [ruleBefore],
        groupMemberships: memberships,
      });
      const after = resolveDirectoryIdentityOwnership({
        user,
        mappings: [ruleAfter],
        groupMemberships: memberships,
      });

      expect(after).toEqual(before);
      expect(after.outcome).toBe('owned');
    });

    it('evaluates paginated/multi-chunk group membership sets accurately', () => {
      const pages = [
        ['u-page-1-a', 'u-page-1-b'],
        ['u-page-2-a', 'u-page-2-b'],
        ['u-page-3-a'],
      ];
      const mergedMembers = new Set(pages.flat());
      const mappings = [
        buildMapping('client-paged', 'map-paged', { version: 1, groupIds: [secGroupId] }),
      ];
      const memberships: EntraGroupMembershipFacts = {
        [secGroupId]: { status: 'known', memberObjectIds: mergedMembers },
      };

      const result = resolveDirectoryOwnership({
        users: [
          buildUser({ entraObjectId: 'u-page-1-a' }),
          buildUser({ entraObjectId: 'u-page-3-a' }),
          buildUser({ entraObjectId: 'u-not-in-any-page' }),
        ],
        mappings,
        groupMemberships: memberships,
      });

      expect(result.decisions.map((d) => d.outcome)).toEqual(['owned', 'owned', 'unassigned']);
      expect(result.decisions[2]).toEqual({
        outcome: 'unassigned',
        identity: { entraTenantId: ENTRA_TENANT_ID, entraObjectId: 'u-not-in-any-page' },
        reason: 'no_matching_rule',
      });
    });

    it('distinguishes confirmed non-membership from explicit unknown and missing group membership facts', () => {
      const mappings = [
        buildMapping('client-a', 'map-a', { version: 1, groupIds: [secGroupId] }),
      ];
      const user = buildUser({ entraObjectId: 'u-check' });

      // Confirmed empty membership set => confirmed non-member => unassigned.
      const confirmedNonMember = resolveDirectoryIdentityOwnership({
        user,
        mappings,
        groupMemberships: {
          [secGroupId]: { status: 'known', memberObjectIds: new Set() },
        },
      });
      expect(confirmedNonMember).toEqual({
        outcome: 'unassigned',
        identity: { entraTenantId: ENTRA_TENANT_ID, entraObjectId: 'u-check' },
        reason: 'no_matching_rule',
      });

      // Explicit unknown membership => deferred (never silently unassigned).
      const explicitUnknown = resolveDirectoryIdentityOwnership({
        user,
        mappings,
        groupMemberships: {
          [secGroupId]: { status: 'unknown', reason: 'graph_throttled' },
        },
      });
      expect(explicitUnknown).toEqual({
        outcome: 'deferred',
        identity: { entraTenantId: ENTRA_TENANT_ID, entraObjectId: 'u-check' },
        reason: 'unknown_group_membership',
        reasons: ['unknown_group_membership'],
        matchedOwners: [],
        indeterminateMappings: [
          {
            clientId: 'client-a',
            mappingId: 'map-a',
            unknownGroups: [{ groupId: secGroupId, reason: 'graph_throttled' }],
          },
        ],
        freshReadRequired: true,
        missingFacts: [`group:${secGroupId}`],
      });

      // Missing group entry in groupMemberships => deferred (never treated as empty).
      const missingGroupEntry = resolveDirectoryIdentityOwnership({
        user,
        mappings,
        groupMemberships: {},
      });
      expect(missingGroupEntry).toEqual({
        outcome: 'deferred',
        identity: { entraTenantId: ENTRA_TENANT_ID, entraObjectId: 'u-check' },
        reason: 'unknown_group_membership',
        reasons: ['unknown_group_membership'],
        matchedOwners: [],
        indeterminateMappings: [
          {
            clientId: 'client-a',
            mappingId: 'map-a',
            unknownGroups: [{ groupId: secGroupId, reason: 'missing_group_membership' }],
          },
        ],
        freshReadRequired: true,
        missingFacts: [`group:${secGroupId}`],
      });
    });

    it('applies Kleene 3-valued logic for OR within groupIds, AND with attributes, and sibling conflict safety', () => {
      const user = buildUser({
        entraObjectId: 'u-kleene',
        email: 'user@acme.com',
        userPrincipalName: 'user@acme.com',
      });

      // 1. Confirmed match in one alternative group satisfies groupIds even if another alternative group is unknown.
      const satisfiedOr = resolveDirectoryIdentityOwnership({
        user,
        mappings: [
          buildMapping('client-a', 'map-a', {
            version: 1,
            groupIds: [secGroupId, m365GroupId],
          }),
        ],
        groupMemberships: {
          [secGroupId]: { status: 'known', memberObjectIds: new Set(['u-kleene']) },
          [m365GroupId]: { status: 'unknown', reason: 'timeout' },
        },
      });
      expect(satisfiedOr.outcome).toBe('owned');
      if (satisfiedOr.outcome === 'owned') {
        expect(satisfiedOr.owner.matchedCriteria.groupIds).toEqual([secGroupId]);
      }

      // 2. Deterministic attribute mismatch short-circuits unknown group on sibling B (false AND unknown === false).
      const shortCircuited = resolveDirectoryIdentityOwnership({
        user,
        mappings: [
          buildMapping('client-acme', 'map-acme', { version: 1, mailDomains: ['acme.com'] }),
          buildMapping('client-beta', 'map-beta', {
            version: 1,
            mailDomains: ['beta.com'],
            groupIds: [m365GroupId],
          }),
        ],
        groupMemberships: {
          [m365GroupId]: { status: 'unknown', reason: 'timeout' },
        },
      });
      expect(shortCircuited.outcome).toBe('owned');
      if (shortCircuited.outcome === 'owned') {
        expect(shortCircuited.owner.clientId).toBe('client-acme');
      }

      // 3. When sibling A matches and sibling B's sole group selector is unknown, return deferred to avoid hiding a conflict.
      const potentialConflict = resolveDirectoryIdentityOwnership({
        user,
        mappings: [
          buildMapping('client-acme', 'map-acme', { version: 1, mailDomains: ['acme.com'] }),
          buildMapping('client-beta', 'map-beta', { version: 1, groupIds: [m365GroupId] }),
        ],
        groupMemberships: {
          [m365GroupId]: { status: 'unknown', reason: 'graph_503' },
        },
      });
      expect(potentialConflict).toEqual({
        outcome: 'deferred',
        identity: { entraTenantId: ENTRA_TENANT_ID, entraObjectId: 'u-kleene' },
        reason: 'unknown_group_membership',
        reasons: ['unknown_group_membership'],
        matchedOwners: [
          {
            clientId: 'client-acme',
            mappingId: 'map-acme',
            matchedCriteria: {
              legacyUnrestricted: false,
              groupIds: [],
              mailDomains: ['acme.com'],
              upnSuffixes: [],
              departments: [],
              companyNames: [],
            },
          },
        ],
        indeterminateMappings: [
          {
            clientId: 'client-beta',
            mappingId: 'map-beta',
            unknownGroups: [{ groupId: m365GroupId, reason: 'graph_503' }],
          },
        ],
        freshReadRequired: true,
        missingFacts: [`group:${m365GroupId}`],
      });
    });
  });

  describe('F012: exact normalized mailDomains and upnSuffixes independently', () => {
    const domainTable: Array<{
      label: string;
      email: string | null;
      upn: string | null;
      criteria: EntraPartitionCriteria;
      shouldMatch: boolean;
    }> = [
      {
        label: 'exact mailDomain matches email with case and whitespace normalization',
        email: '  Alice@ACME.COM  ',
        upn: 'alice@contoso.onmicrosoft.com',
        criteria: { version: 1, mailDomains: [' acme.com '] },
        shouldMatch: true,
      },
      {
        label: 'exact upnSuffix matches userPrincipalName with case and whitespace normalization',
        email: 'alice@other.example',
        upn: '  ALICE@Acme.OnMicrosoft.Com  ',
        criteria: { version: 1, upnSuffixes: [' ACME.ONMICROSOFT.COM '] },
        shouldMatch: true,
      },
      {
        label: 'mailDomains does NOT fall back to userPrincipalName when email is null',
        email: null,
        upn: 'alice@acme.com',
        criteria: { version: 1, mailDomains: ['acme.com'] },
        shouldMatch: false,
      },
      {
        label: 'mailDomains does NOT fall back to userPrincipalName when email has different domain',
        email: 'alice@other.com',
        upn: 'alice@acme.com',
        criteria: { version: 1, mailDomains: ['acme.com'] },
        shouldMatch: false,
      },
      {
        label: 'upnSuffixes does NOT fall back to email when userPrincipalName is null',
        email: 'alice@acme.com',
        upn: null,
        criteria: { version: 1, upnSuffixes: ['acme.com'] },
        shouldMatch: false,
      },
      {
        label: 'upnSuffixes does NOT fall back to email when UPN has different suffix',
        email: 'alice@acme.com',
        upn: 'alice@other.onmicrosoft.com',
        criteria: { version: 1, upnSuffixes: ['acme.com'] },
        shouldMatch: false,
      },
      {
        label: 'rejects prefix lookalike notacme.com against acme.com',
        email: 'alice@notacme.com',
        upn: 'alice@notacme.com',
        criteria: { version: 1, mailDomains: ['acme.com'] },
        shouldMatch: false,
      },
      {
        label: 'rejects subdomain lookalike sub.acme.com against acme.com',
        email: 'alice@sub.acme.com',
        upn: 'alice@sub.acme.com',
        criteria: { version: 1, mailDomains: ['acme.com'] },
        shouldMatch: false,
      },
      {
        label: 'rejects trailing domain lookalike acme.com.evil.org against acme.com',
        email: 'alice@acme.com.evil.org',
        upn: 'alice@acme.com.evil.org',
        criteria: { version: 1, mailDomains: ['acme.com'] },
        shouldMatch: false,
      },
      {
        label: 'rejects local-part spoof acme.com@evil.org against acme.com',
        email: 'acme.com@evil.org',
        upn: 'acme.com@evil.org',
        criteria: { version: 1, mailDomains: ['acme.com'] },
        shouldMatch: false,
      },
      {
        label: 'rejects UPN suffix lookalike sub.acme.com against acme.com',
        email: 'alice@valid.example',
        upn: 'alice@sub.acme.com',
        criteria: { version: 1, upnSuffixes: ['acme.com'] },
        shouldMatch: false,
      },
      {
        label: 'rejects malformed email with multiple @ signs',
        email: 'a@b@acme.com',
        upn: 'alice@valid.example',
        criteria: { version: 1, mailDomains: ['acme.com'] },
        shouldMatch: false,
      },
      {
        label: 'rejects malformed email with empty local part (@acme.com)',
        email: '@acme.com',
        upn: 'alice@valid.example',
        criteria: { version: 1, mailDomains: ['acme.com'] },
        shouldMatch: false,
      },
      {
        label: 'rejects malformed email with trailing dot (alice@acme.com.)',
        email: 'alice@acme.com.',
        upn: 'alice@valid.example',
        criteria: { version: 1, mailDomains: ['acme.com'] },
        shouldMatch: false,
      },
      {
        label: 'rejects malformed email with leading dot (alice@.acme.com)',
        email: 'alice@.acme.com',
        upn: 'alice@valid.example',
        criteria: { version: 1, mailDomains: ['acme.com'] },
        shouldMatch: false,
      },
      {
        label: 'matches exact subdomain sub.acme.com when explicitly configured',
        email: 'alice@sub.acme.com',
        upn: 'alice@valid.example',
        criteria: { version: 1, mailDomains: ['sub.acme.com'] },
        shouldMatch: true,
      },
    ];

    it.each(domainTable)('$label', ({ email, upn, criteria, shouldMatch }) => {
      const decision = resolveDirectoryIdentityOwnership({
        user: buildUser({ email, userPrincipalName: upn }),
        mappings: [buildMapping('client-a', 'map-a', criteria)],
      });

      expect(decision.outcome).toBe(shouldMatch ? 'owned' : 'unassigned');
    });

    it('extractExactDomain returns null for invalid shapes', () => {
      expect(extractExactDomain(null)).toBeNull();
      expect(extractExactDomain(undefined)).toBeNull();
      expect(extractExactDomain('   ')).toBeNull();
      expect(extractExactDomain('alice@')).toBeNull();
      expect(extractExactDomain('@acme.com')).toBeNull();
      expect(extractExactDomain('alice@ acme.com')).toBeNull();
      expect(extractExactDomain('alice@acme..com')).toBeNull();
      expect(extractExactDomain('  Alice@Sub.Acme.COM  ')).toBe('sub.acme.com');
    });
  });

  describe('F013: OR within each field, AND across populated fields, including department and companyName', () => {
    const combinedRule = buildMapping('client-north', 'map-north', {
      version: 1,
      groupIds: ['grp-north-1', 'grp-north-2'],
      mailDomains: ['north.example', 'north-subsidiary.example'],
      departments: ['Field Ops', 'Operations'],
      companyNames: ['North Holdings', 'North LLC'],
    });

    const memberships: EntraGroupMembershipFacts = {
      'grp-north-1': { status: 'known', memberObjectIds: new Set(['u-1']) },
      'grp-north-2': { status: 'known', memberObjectIds: new Set(['u-2', 'u-missing-dept', 'u-blank-company', 'u-partial-dept']) },
    };

    const combinatorCases: Array<{
      label: string;
      user: EntraOwnershipDirectoryUser;
      expectedOutcome: EntraOwnershipDecision['outcome'];
      expectedMatched?: {
        groupIds: string[];
        mailDomains: string[];
        departments: string[];
        companyNames: string[];
      };
    }> = [
      {
        label: 'matches when every populated field is satisfied via first OR alternative',
        user: buildUser({
          entraObjectId: 'u-1',
          email: 'pat@north.example',
          department: '  field ops ',
          companyName: ' NORTH HOLDINGS ',
        }),
        expectedOutcome: 'owned',
        expectedMatched: {
          groupIds: ['grp-north-1'],
          mailDomains: ['north.example'],
          departments: ['field ops'],
          companyNames: ['north holdings'],
        },
      },
      {
        label: 'matches when every populated field is satisfied via second OR alternative',
        user: buildUser({
          entraObjectId: 'u-2',
          email: 'sam@north-subsidiary.example',
          department: 'OPERATIONS',
          companyName: 'north llc',
        }),
        expectedOutcome: 'owned',
        expectedMatched: {
          groupIds: ['grp-north-2'],
          mailDomains: ['north-subsidiary.example'],
          departments: ['operations'],
          companyNames: ['north llc'],
        },
      },
      {
        label: 'fails when department is null',
        user: buildUser({
          entraObjectId: 'u-missing-dept',
          email: 'sam@north.example',
          department: null,
          companyName: 'North LLC',
        }),
        expectedOutcome: 'unassigned',
      },
      {
        label: 'fails when companyName is whitespace-only',
        user: buildUser({
          entraObjectId: 'u-blank-company',
          email: 'sam@north.example',
          department: 'Operations',
          companyName: '   ',
        }),
        expectedOutcome: 'unassigned',
      },
      {
        label: 'fails on non-exact department substring lookalike',
        user: buildUser({
          entraObjectId: 'u-partial-dept',
          email: 'sam@north.example',
          department: 'Operations EMEA',
          companyName: 'North LLC',
        }),
        expectedOutcome: 'unassigned',
      },
      {
        label: 'fails when attributes match but user is not in any configured group',
        user: buildUser({
          entraObjectId: 'u-no-group',
          email: 'sam@north.example',
          department: 'Operations',
          companyName: 'North LLC',
        }),
        expectedOutcome: 'unassigned',
      },
    ];

    it.each(combinatorCases)('$label', ({ user, expectedOutcome, expectedMatched }) => {
      const decision = resolveDirectoryIdentityOwnership({
        user,
        mappings: [combinedRule],
        groupMemberships: memberships,
      });

      expect(decision.outcome).toBe(expectedOutcome);
      if (expectedMatched && decision.outcome === 'owned') {
        expect(decision.owner.matchedCriteria).toEqual({
          legacyUnrestricted: false,
          upnSuffixes: [],
          ...expectedMatched,
        });
      }
    });
  });

  describe('F014 & F015: unique owner, unassigned, legacy single-row, multi-row safety, overlap, and order independence', () => {
    it('supports legacy single-row mapping with null, undefined, or empty partitionCriteria', () => {
      const user = buildUser({ entraObjectId: 'u-legacy' });

      for (const criteria of [
        null,
        undefined,
        { version: 1 } as EntraPartitionCriteria,
        { version: 1, groupIds: ['  '], mailDomains: [''], departments: [] } as EntraPartitionCriteria,
      ]) {
        const decision = resolveDirectoryIdentityOwnership({
          user,
          mappings: [buildMapping('client-legacy', 'map-legacy', criteria)],
        });

        expect(decision).toEqual({
          outcome: 'owned',
          identity: { entraTenantId: ENTRA_TENANT_ID, entraObjectId: 'u-legacy' },
          owner: {
            clientId: 'client-legacy',
            mappingId: 'map-legacy',
            matchedCriteria: {
              legacyUnrestricted: true,
              groupIds: [],
              mailDomains: [],
              upnSuffixes: [],
              departments: [],
              companyNames: [],
            },
          },
        });
      }
    });

    it('never allows an empty-criteria sibling to act as a catch-all when 2+ mappings exist', () => {
      const mappings: EntraSiblingMappingRule[] = [
        buildMapping('client-acme', 'map-acme', { version: 1, mailDomains: ['acme.com'] }),
        buildMapping('client-empty', 'map-empty', null),
      ];

      // Matching Acme gets owned cleanly without conflicting with the empty sibling.
      const acmeDecision = resolveDirectoryIdentityOwnership({
        user: buildUser({ entraObjectId: 'u-acme', email: 'a@acme.com' }),
        mappings,
      });
      expect(acmeDecision.outcome).toBe('owned');
      if (acmeDecision.outcome === 'owned') {
        expect(acmeDecision.owner.clientId).toBe('client-acme');
      }

      // Non-matching user gets unassigned rather than falling into the empty sibling.
      const unmatchedDecision = resolveDirectoryIdentityOwnership({
        user: buildUser({ entraObjectId: 'u-other', email: 'b@other.com', userPrincipalName: 'b@other.com' }),
        mappings,
      });
      expect(unmatchedDecision).toEqual({
        outcome: 'unassigned',
        identity: { entraTenantId: ENTRA_TENANT_ID, entraObjectId: 'u-other' },
        reason: 'no_matching_rule',
      });
    });

    it('returns unassigned (no_matching_rule) when no mappings are provided', () => {
      const decision = resolveDirectoryIdentityOwnership({
        user: buildUser({ entraObjectId: 'u-none' }),
        mappings: [],
      });

      expect(decision).toEqual({
        outcome: 'unassigned',
        identity: { entraTenantId: ENTRA_TENANT_ID, entraObjectId: 'u-none' },
        reason: 'no_matching_rule',
      });
    });

    it('F015: returns all competing owners in deterministic canonical order with no winner on overlap', () => {
      const user = buildUser({
        entraObjectId: 'u-overlap',
        email: 'shared@alpha.example',
        userPrincipalName: 'shared@holding.onmicrosoft.com',
        department: 'Finance',
      });

      const memberships: EntraGroupMembershipFacts = {
        'grp-c': { status: 'known', memberObjectIds: new Set(['u-overlap']) },
        'grp-a': { status: 'known', memberObjectIds: new Set(['u-overlap']) },
      };

      const ruleC = buildMapping('client-charlie', 'map-3', {
        version: 1,
        groupIds: ['grp-c'],
      });
      const ruleA = buildMapping('client-alpha', 'map-1', {
        version: 1,
        mailDomains: ['alpha.example'],
        groupIds: ['grp-a'],
      });
      const ruleB = buildMapping('client-bravo', 'map-2', {
        version: 1,
        upnSuffixes: ['holding.onmicrosoft.com'],
        departments: ['finance'],
      });

      const decision = resolveDirectoryIdentityOwnership({
        user,
        mappings: [ruleC, ruleB, ruleA],
        groupMemberships: memberships,
      });

      expect(decision).toEqual({
        outcome: 'conflict',
        identity: { entraTenantId: ENTRA_TENANT_ID, entraObjectId: 'u-overlap' },
        competingOwners: [
          {
            clientId: 'client-alpha',
            mappingId: 'map-1',
            matchedCriteria: {
              legacyUnrestricted: false,
              groupIds: ['grp-a'],
              mailDomains: ['alpha.example'],
              upnSuffixes: [],
              departments: [],
              companyNames: [],
            },
          },
          {
            clientId: 'client-bravo',
            mappingId: 'map-2',
            matchedCriteria: {
              legacyUnrestricted: false,
              groupIds: [],
              mailDomains: [],
              upnSuffixes: ['holding.onmicrosoft.com'],
              departments: ['finance'],
              companyNames: [],
            },
          },
          {
            clientId: 'client-charlie',
            mappingId: 'map-3',
            matchedCriteria: {
              legacyUnrestricted: false,
              groupIds: ['grp-c'],
              mailDomains: [],
              upnSuffixes: [],
              departments: [],
              companyNames: [],
            },
          },
        ],
      });
    });

    it('produces deeply identical decisions when sibling rows and selector arrays are shuffled', () => {
      const memberships: EntraGroupMembershipFacts = {
        'grp-1': { status: 'known', memberObjectIds: new Set(['u-owned', 'u-conflict']) },
        'grp-2': { status: 'known', memberObjectIds: new Set(['u-owned', 'u-conflict']) },
        'grp-3': { status: 'known', memberObjectIds: new Set(['u-conflict']) },
        'grp-unknown': { status: 'unknown', reason: 'graph_500' },
      };

      const users: EntraOwnershipDirectoryUser[] = [
        buildUser({
          entraObjectId: 'u-owned',
          email: 'owner@alpha.example',
          userPrincipalName: 'owner@alpha.example',
          companyName: 'Alpha Co',
        }),
        buildUser({
          entraObjectId: 'u-conflict',
          email: 'overlap@alpha.example',
          userPrincipalName: 'overlap@beta.example',
          companyName: 'Alpha Co',
        }),
        buildUser({
          entraObjectId: 'u-unassigned',
          email: 'nobody@unmapped.example',
          userPrincipalName: 'nobody@unmapped.example',
          companyName: 'Other Co',
        }),
        buildUser({
          entraObjectId: 'u-incomplete',
          email: 'wait@delta.example',
          userPrincipalName: 'wait@delta.example',
        }),
      ];

      const forwardMappings: EntraSiblingMappingRule[] = [
        buildMapping('client-alpha', 'map-a', {
          version: 1,
          groupIds: ['grp-1', 'grp-2'],
          mailDomains: ['alpha.example', 'alpha-alt.example'],
          companyNames: ['Alpha Co', 'Alpha Inc'],
        }),
        buildMapping('client-beta', 'map-b', {
          version: 1,
          groupIds: ['grp-3', 'grp-2'],
          upnSuffixes: ['beta.example', 'beta-alt.example'],
        }),
        buildMapping('client-gamma', 'map-c', {
          version: 1,
          mailDomains: ['gamma.example'],
        }),
        buildMapping('client-delta', 'map-d', {
          version: 1,
          mailDomains: ['delta.example'],
          groupIds: ['grp-unknown'],
        }),
      ];

      const shuffledMappings: EntraSiblingMappingRule[] = [
        buildMapping('client-delta', 'map-d', {
          version: 1,
          mailDomains: ['DELTA.EXAMPLE'],
          groupIds: ['GRP-UNKNOWN'],
        }),
        buildMapping('client-beta', 'map-b', {
          version: 1,
          groupIds: ['GRP-2', 'grp-3'],
          upnSuffixes: ['BETA-ALT.EXAMPLE', 'beta.example'],
        }),
        buildMapping('client-gamma', 'map-c', {
          version: 1,
          mailDomains: ['gamma.example'],
        }),
        buildMapping('client-alpha', 'map-a', {
          version: 1,
          groupIds: ['grp-2', 'GRP-1', 'grp-1'],
          mailDomains: ['alpha-alt.example', 'ALPHA.EXAMPLE'],
          companyNames: ['alpha inc', 'ALPHA CO'],
        }),
      ];

      const forward = resolveDirectoryOwnership({
        users,
        mappings: forwardMappings,
        groupMemberships: memberships,
      });
      const shuffled = resolveDirectoryOwnership({
        users,
        mappings: shuffledMappings,
        groupMemberships: memberships,
      });

      expect(shuffled).toEqual(forward);
      expect(forward.decisions.map((d) => d.outcome)).toEqual([
        'owned',
        'conflict',
        'unassigned',
        'deferred',
      ]);
    });
  });

  describe('F017: confirmed disabled and confirmed deleted outcomes', () => {
    const mappings: EntraSiblingMappingRule[] = [
      buildMapping('client-acme', 'map-acme', {
        version: 1,
        groupIds: ['grp-acme'],
        mailDomains: ['acme.com'],
      }),
      buildMapping('client-beta', 'map-beta', {
        version: 1,
        groupIds: ['grp-unknown'],
      }),
    ];

    const memberships: EntraGroupMembershipFacts = {
      'grp-acme': { status: 'known', memberObjectIds: new Set(['u-disabled-in-group', 'u-deleted-in-group']) },
      'grp-unknown': { status: 'unknown', reason: 'graph_error' },
    };

    const departureCases: Array<{
      label: string;
      user: EntraOwnershipDirectoryUser;
      filterOptions?: EntraUserFilterOptions;
      expectedReason: 'disabled' | 'deleted';
    }> = [
      {
        label: 'confirmed disabled user still matching partition group and domain returns departed/disabled',
        user: buildUser({
          entraObjectId: 'u-disabled-in-group',
          accountEnabled: false,
          email: 'leaver@acme.com',
        }),
        expectedReason: 'disabled',
      },
      {
        label: 'confirmed disabled user outside all partition groups returns departed/disabled even when a sibling group is unknown',
        user: buildUser({
          entraObjectId: 'u-disabled-outside',
          accountEnabled: false,
          email: 'leaver@other.example',
          userPrincipalName: 'leaver@other.example',
        }),
        expectedReason: 'disabled',
      },
      {
        label: 'confirmed deleted user still active and matching partition group returns departed/deleted',
        user: buildUser({
          entraObjectId: 'u-deleted-in-group',
          accountEnabled: true,
          directoryStatus: 'deleted',
          email: 'gone@acme.com',
        }),
        expectedReason: 'deleted',
      },
      {
        label: 'confirmed deleted takes precedence over accountEnabled=false',
        user: buildUser({
          entraObjectId: 'u-deleted-and-disabled',
          accountEnabled: false,
          directoryStatus: 'deleted',
        }),
        expectedReason: 'deleted',
      },
      {
        label: 'confirmed deleted takes precedence over shared-mailbox protection',
        user: buildUser({
          entraObjectId: 'u-deleted-shared',
          accountEnabled: false,
          mailboxKind: 'shared',
          directoryStatus: 'deleted',
        }),
        filterOptions: { importSharedMailboxes: true },
        expectedReason: 'deleted',
      },
    ];

    it.each(departureCases)('$label', ({ user, filterOptions, expectedReason }) => {
      const decision = resolveDirectoryIdentityOwnership({
        user,
        mappings,
        groupMemberships: memberships,
        filterOptions,
      });

      expect(decision).toEqual({
        outcome: 'departed',
        identity: {
          entraTenantId: ENTRA_TENANT_ID,
          entraObjectId: user.entraObjectId,
        },
        reason: expectedReason,
      });
    });
  });

  describe('Batch parity, input immutability, and fail-fast criteria validation', () => {
    it('matches single-identity and batch evaluation element-for-element', () => {
      const mappings: EntraSiblingMappingRule[] = [
        buildMapping('client-a', 'map-a', { version: 1, mailDomains: ['a.example'] }),
        buildMapping('client-b', 'map-b', { version: 1, groupIds: ['grp-b'] }),
      ];
      const memberships: EntraGroupMembershipFacts = {
        'grp-b': { status: 'known', memberObjectIds: new Set(['u-conflict', 'u-b']) },
      };
      const users = [
        buildUser({ entraObjectId: 'u-a', email: 'u@a.example' }),
        buildUser({ entraObjectId: 'u-b', email: 'u@other.example' }),
        buildUser({ entraObjectId: 'u-conflict', email: 'u@a.example' }),
        buildUser({ entraObjectId: 'u-none', email: 'u@none.example', userPrincipalName: 'u@none.example' }),
        buildUser({ entraObjectId: 'u-guest', email: 'g@a.example', userType: 'Guest' }),
        buildUser({ entraObjectId: 'u-disabled', email: 'd@a.example', accountEnabled: false }),
        buildUser({ entraObjectId: 'u-deleted', email: 'x@a.example', directoryStatus: 'deleted' }),
      ];
      const filterOptions: EntraUserFilterOptions = { memberUsersOnly: true };

      const batch = resolveDirectoryOwnership({
        users,
        mappings,
        groupMemberships: memberships,
        filterOptions,
      });

      const singles = users.map((user) =>
        resolveDirectoryIdentityOwnership({
          user,
          mappings,
          groupMemberships: memberships,
          filterOptions,
        })
      );

      expect(batch.decisions).toEqual(singles);
    });

    it('never mutates caller-provided users (including sharedMailboxIds classification), mappings, or sets', () => {
      const sharedUser = Object.freeze(
        buildUser({
          entraObjectId: 'u-frozen-shared',
          mailboxKind: undefined,
          accountEnabled: false,
          email: 'desk@acme.com',
          userPrincipalName: 'desk@acme.com',
          businessPhones: Object.freeze(['+15551234567']) as unknown as string[],
        })
      );
      const mappings = Object.freeze([
        Object.freeze(
          buildMapping(
            'client-b',
            'map-b',
            Object.freeze({
              version: 1 as const,
              mailDomains: Object.freeze(['BETA.COM']),
            })
          )
        ),
        Object.freeze(
          buildMapping(
            'client-a',
            'map-a',
            Object.freeze({
              version: 1 as const,
              mailDomains: Object.freeze(['ACME.COM']),
            })
          )
        ),
      ]);
      const sharedMailboxIds = new Set(['u-frozen-shared']);
      const includeMemberIds = new Set(['u-frozen-shared']);
      const filterOptions: EntraUserFilterOptions = Object.freeze({
        importSharedMailboxes: true,
        sharedMailboxIds,
        includeGroupIds: Object.freeze(['dir-allow']) as unknown as string[],
        includeMemberIds,
      });

      const result = resolveDirectoryOwnership({
        users: [sharedUser],
        mappings,
        filterOptions,
      });

      expect(result.decisions[0]?.outcome).toBe('owned');
      expect(sharedUser.mailboxKind).toBeUndefined();
      expect(mappings.map((m) => m.clientId)).toEqual(['client-b', 'client-a']);
      expect([...sharedMailboxIds]).toEqual(['u-frozen-shared']);
      expect([...includeMemberIds]).toEqual(['u-frozen-shared']);
    });

    it('throws on unsupported partition criteria version and detects empty criteria accurately', () => {
      expect(() =>
        normalizePartitionCriteria({ version: 2 } as unknown as EntraPartitionCriteria)
      ).toThrow(/Unsupported Entra partition criteria version: 2/);

      expect(isPartitionCriteriaEmpty(normalizePartitionCriteria(null))).toBe(true);
      expect(
        isPartitionCriteriaEmpty(
          normalizePartitionCriteria({ version: 1, mailDomains: ['acme.com'] })
        )
      ).toBe(false);
    });
  });

  describe('S3 / F016: deferred outcome on incomplete facts, unavailable attributes, and eligibility groups', () => {
    it('defers when a user is marked freshReadRequired even if accountEnabled is false or filter exclusions might apply', () => {
      const decision = resolveDirectoryIdentityOwnership({
        user: buildUser({
          entraObjectId: 'u-fresh',
          accountEnabled: false,
          userType: 'Guest',
          completeness: {
            status: 'incomplete',
            reasons: ['incomplete_delta', 'missing_prior_facts'],
            freshReadRequired: true,
            unavailableFields: ['accountEnabled', 'department'],
          },
        }),
        mappings: [
          buildMapping('client-acme', 'map-acme', { version: 1, mailDomains: ['acme.com'] }),
        ],
        filterOptions: { memberUsersOnly: true },
      });

      expect(decision.outcome).toBe('deferred');
      if (decision.outcome === 'deferred') {
        expect(decision.reason).toBe('incomplete_delta');
        expect(decision.freshReadRequired).toBe(true);
        expect(decision.missingFacts).toContain('fresh_read_required');
        expect(decision.missingFacts).toContain('attribute:accountEnabled');
      }
    });

    it('distinguishes absent attribute on complete user (no_match) from unavailable attribute on incomplete user (deferred)', () => {
      const mappings = [
        buildMapping('client-eng', 'map-eng', {
          version: 1,
          mailDomains: ['acme.com'],
          departments: ['Engineering'],
        }),
        buildMapping('client-beta', 'map-beta', {
          version: 1,
          mailDomains: ['beta.com'],
          departments: ['Finance'],
        }),
      ];

      // Complete user with department: null -> confirmed non-match (unassigned)
      const completeAbsent = resolveDirectoryIdentityOwnership({
        user: buildUser({
          entraObjectId: 'u-complete-null-dept',
          email: 'alice@acme.com',
          department: null,
          completeness: { status: 'complete' },
        }),
        mappings,
      });
      expect(completeAbsent.outcome).toBe('unassigned');

      // User with unavailable department -> deferred for client-eng, while client-beta short-circuits false on mailDomains
      const unavailableDept = resolveDirectoryIdentityOwnership({
        user: buildUser({
          entraObjectId: 'u-unavail-dept',
          email: 'alice@acme.com',
          department: null,
          completeness: {
            status: 'incomplete',
            reasons: ['missing_prior_facts'],
            freshReadRequired: false,
            unavailableFields: ['department'],
          },
        }),
        mappings,
      });
      expect(unavailableDept).toEqual({
        outcome: 'deferred',
        identity: { entraTenantId: ENTRA_TENANT_ID, entraObjectId: 'u-unavail-dept' },
        reason: 'unavailable_attribute',
        reasons: ['unavailable_attribute'],
        matchedOwners: [],
        indeterminateMappings: [
          {
            clientId: 'client-eng',
            mappingId: 'map-eng',
            unknownGroups: [],
            unavailableAttributes: ['department'],
          },
        ],
        freshReadRequired: true,
        missingFacts: ['attribute:department'],
      });

      // Short-circuit: when email domain does not match client-eng either, unavailable department does not block deterministic unassigned
      const shortCircuited = resolveDirectoryIdentityOwnership({
        user: buildUser({
          entraObjectId: 'u-other-domain',
          email: 'alice@other.example',
          department: null,
          completeness: {
            status: 'incomplete',
            reasons: ['missing_prior_facts'],
            freshReadRequired: false,
            unavailableFields: ['department'],
          },
        }),
        mappings,
      });
      expect(shortCircuited.outcome).toBe('unassigned');
    });

    it('defers when directory-level includeGroupIds or excludeGroupIds has unknown membership status', () => {
      const mapping = buildMapping('client-acme', 'map-acme', {
        version: 1,
        mailDomains: ['acme.com'],
      });
      const user = buildUser({ entraObjectId: 'u-elig', email: 'alice@acme.com' });

      // Unknown includeGroupIds -> deferred (never silently not_in_included_group)
      const unknownInclude = resolveDirectoryIdentityOwnership({
        user,
        mappings: [mapping],
        filterOptions: { includeGroupIds: ['dir-allow'] },
        groupMemberships: {
          'dir-allow': { status: 'unknown', reason: 'group_read_failed' },
        },
      });
      expect(unknownInclude.outcome).toBe('deferred');
      if (unknownInclude.outcome === 'deferred') {
        expect(unknownInclude.reason).toBe('unknown_eligibility_group');
        expect(unknownInclude.freshReadRequired).toBe(true);
        expect(unknownInclude.missingFacts).toContain('eligibility_include_group:dir-allow');
      }

      // Unknown excludeGroupIds -> deferred (never admitted past unreadable deny group)
      const unknownExclude = resolveDirectoryIdentityOwnership({
        user,
        mappings: [mapping],
        filterOptions: { excludeGroupIds: ['dir-deny'] },
        groupMemberships: {
          'dir-deny': { status: 'unknown', reason: 'missing_page' },
        },
      });
      expect(unknownExclude.outcome).toBe('deferred');
      if (unknownExclude.outcome === 'deferred') {
        expect(unknownExclude.reason).toBe('unknown_eligibility_group');
        expect(unknownExclude.missingFacts).toContain('eligibility_exclude_group:dir-deny');
      }

      // Confirmed membership in one alternative includeGroup satisfies Kleene OR even if another includeGroup is unknown
      const kleeneIncludePass = resolveDirectoryIdentityOwnership({
        user,
        mappings: [mapping],
        filterOptions: { includeGroupIds: ['dir-allow-1', 'dir-allow-2'] },
        groupMemberships: {
          'dir-allow-1': { status: 'known', memberObjectIds: ['u-elig'] },
          'dir-allow-2': { status: 'unknown', reason: 'timeout' },
        },
      });
      expect(kleeneIncludePass.outcome).toBe('owned');

      // Confirmed membership in one excludeGroup excludes even if another excludeGroup is unknown
      const kleeneExcludeHit = resolveDirectoryIdentityOwnership({
        user,
        mappings: [mapping],
        filterOptions: { excludeGroupIds: ['dir-deny-1', 'dir-deny-2'] },
        groupMemberships: {
          'dir-deny-1': { status: 'known', memberObjectIds: ['u-elig'] },
          'dir-deny-2': { status: 'unknown', reason: 'timeout' },
        },
      });
      expect(kleeneExcludeHit).toEqual({
        outcome: 'unassigned',
        identity: { entraTenantId: ENTRA_TENANT_ID, entraObjectId: 'u-elig' },
        reason: 'excluded',
        exclusionReason: 'excluded_group',
      });

      // Confirmed disabled user still resolves to departed even when eligibility group is unknown
      const disabledWithUnknownElig = resolveDirectoryIdentityOwnership({
        user: buildUser({ entraObjectId: 'u-disabled-elig', accountEnabled: false }),
        mappings: [mapping],
        filterOptions: { includeGroupIds: ['dir-allow'] },
        groupMemberships: {
          'dir-allow': { status: 'unknown', reason: 'group_read_failed' },
        },
      });
      expect(disabledWithUnknownElig).toEqual({
        outcome: 'departed',
        identity: { entraTenantId: ENTRA_TENANT_ID, entraObjectId: 'u-disabled-elig' },
        reason: 'disabled',
      });
    });

    it('resolveDirectorySnapshotOwnership merges snapshot shared mailboxes without mutating inputs and defers absent known identities on incomplete reads', () => {
      const snapshot: EntraDirectorySnapshot = {
        snapshotId: 'snap-1',
        revision: 'snap_v1_abc',
        collectedAt: '2026-12-20T00:00:00.000Z',
        entraTenantId: ENTRA_TENANT_ID,
        managedTenantId: 'managed-1',
        connectionType: 'cipp',
        readMode: 'full',
        membershipMode: 'transitive',
        deltaLink: null,
        priorSnapshotRevision: null,
        requestedGroupIds: [],
        users: {
          status: 'incomplete',
          pages: 1,
          reasons: ['missing_page'],
          items: [
            {
              ...buildUser({
                entraObjectId: 'u-shared',
                accountEnabled: false,
                email: 'shared@acme.com',
                userPrincipalName: 'shared@acme.com',
              }),
              department: 'Support',
              companyName: 'Acme Corp',
              assignedLicenseSkuIds: [],
              directoryStatus: 'active',
              completeness: { status: 'complete' },
            },
          ],
        },
        groups: { status: 'known', groups: [], pages: 1 },
        groupMemberships: {},
        sharedMailboxes: { status: 'known', mailboxObjectIds: ['u-shared'] },
        complete: false,
        incompleteReasons: ['missing_page'],
        freshReadIdentityIds: [],
      };

      const filterOptions: EntraUserFilterOptions = Object.freeze({
        importSharedMailboxes: true,
      });

      const result = resolveDirectorySnapshotOwnership({
        snapshot,
        mappings: [buildMapping('client-acme', 'map-acme', { version: 1, mailDomains: ['acme.com'] })],
        filterOptions,
        knownIdentityIds: ['u-shared', 'u-missing-page-2'],
      });

      expect(result.snapshotComplete).toBe(false);
      expect(result.absentKnownIdentityIds).toEqual(['u-missing-page-2']);
      expect(result.decisions.filter((d) => d.outcome === 'departed')).toHaveLength(0);

      const sharedDecision = result.decisions.find((d) => d.identity.entraObjectId === 'u-shared');
      expect(sharedDecision?.outcome).toBe('owned');

      const absentDecision = result.decisions.find(
        (d) => d.identity.entraObjectId === 'u-missing-page-2'
      );
      expect(absentDecision?.outcome).toBe('deferred');
      if (absentDecision?.outcome === 'deferred') {
        expect(absentDecision.reason).toBe('incomplete_directory_read');
        expect(absentDecision.freshReadRequired).toBe(true);
      }
    });

    it('defers when unavailableFields marks userType or assignedLicenses unavailable under memberUsersOnly / licensedUsersOnly, while preserving shared-mailbox, departure, and S2 fail-open semantics', () => {
      const mapping = buildMapping('client-acme', 'map-acme', {
        version: 1,
        mailDomains: ['acme.com'],
      });

      // 1. unavailableFields: ['userType'] with memberUsersOnly: true -> deferred (does NOT fail open into owned)
      const unavailUserType = resolveDirectoryOwnership({
        users: [
          buildUser({
            entraObjectId: 'u-unavail-type',
            userType: null,
            completeness: {
              status: 'incomplete',
              reasons: ['missing_prior_facts'],
              freshReadRequired: false,
              unavailableFields: ['userType'],
            },
          }),
        ],
        mappings: [mapping],
        filterOptions: { memberUsersOnly: true },
      });
      expect(unavailUserType.decisions[0]).toEqual({
        outcome: 'deferred',
        identity: { entraTenantId: ENTRA_TENANT_ID, entraObjectId: 'u-unavail-type' },
        reason: 'unavailable_attribute',
        reasons: ['fresh_read_required', 'incomplete_user_facts', 'unavailable_attribute'],
        matchedOwners: [],
        indeterminateMappings: [],
        freshReadRequired: true,
        missingFacts: ['attribute:userType'],
      });
      expect(unavailUserType.unknownFieldCounts).toEqual({
        userType: 0,
        assignedLicenseCount: 0,
      });

      // 2. unavailableFields: ['assignedLicenses'] with licensedUsersOnly: true -> deferred (does NOT fail open into owned)
      const unavailLicenses = resolveDirectoryOwnership({
        users: [
          buildUser({
            entraObjectId: 'u-unavail-lic',
            assignedLicenseCount: null,
            assignedLicenseSkuIds: null,
            completeness: {
              status: 'incomplete',
              reasons: ['missing_prior_facts'],
              freshReadRequired: false,
              unavailableFields: ['assignedLicenses'],
            },
          }),
        ],
        mappings: [mapping],
        filterOptions: { licensedUsersOnly: true },
      });
      expect(unavailLicenses.decisions[0]).toEqual({
        outcome: 'deferred',
        identity: { entraTenantId: ENTRA_TENANT_ID, entraObjectId: 'u-unavail-lic' },
        reason: 'unavailable_attribute',
        reasons: ['fresh_read_required', 'incomplete_user_facts', 'unavailable_attribute'],
        matchedOwners: [],
        indeterminateMappings: [],
        freshReadRequired: true,
        missingFacts: ['attribute:assignedLicenses'],
      });

      // 3. Protected shared mailbox with importSharedMailboxes=true bypasses memberUsersOnly/licensedUsersOnly cleanly
      const sharedBypass = resolveDirectoryIdentityOwnership({
        user: buildUser({
          entraObjectId: 'u-shared-bypass',
          mailboxKind: 'shared',
          accountEnabled: false,
          userType: null,
          assignedLicenseCount: null,
          completeness: {
            status: 'incomplete',
            reasons: ['missing_prior_facts'],
            freshReadRequired: false,
            unavailableFields: ['userType', 'assignedLicenses'],
          },
        }),
        mappings: [mapping],
        filterOptions: {
          importSharedMailboxes: true,
          memberUsersOnly: true,
          licensedUsersOnly: true,
        },
      });
      expect(sharedBypass.outcome).toBe('owned');

      // 4. Confirmed disabled user with unavailable userType/assignedLicenses still resolves to departed/disabled
      const disabledWithUnavailElig = resolveDirectoryIdentityOwnership({
        user: buildUser({
          entraObjectId: 'u-disabled-unavail-elig',
          accountEnabled: false,
          userType: null,
          assignedLicenseCount: null,
          completeness: {
            status: 'incomplete',
            reasons: ['missing_prior_facts'],
            freshReadRequired: false,
            unavailableFields: ['userType', 'assignedLicenses'],
          },
        }),
        mappings: [mapping],
        filterOptions: { memberUsersOnly: true, licensedUsersOnly: true },
      });
      expect(disabledWithUnavailElig).toEqual({
        outcome: 'departed',
        identity: { entraTenantId: ENTRA_TENANT_ID, entraObjectId: 'u-disabled-unavail-elig' },
        reason: 'disabled',
      });

      // 5. Complete user with null userType/assignedLicenseCount still uses S2 fail-open + unknownFieldCounts
      const completeFailOpen = resolveDirectoryOwnership({
        users: [
          buildUser({
            entraObjectId: 'u-complete-nulls',
            userType: null,
            assignedLicenseCount: null,
            completeness: { status: 'complete' },
          }),
        ],
        mappings: [mapping],
        filterOptions: { memberUsersOnly: true, licensedUsersOnly: true },
      });
      expect(completeFailOpen.decisions[0]?.outcome).toBe('owned');
      expect(completeFailOpen.unknownFieldCounts).toEqual({
        userType: 1,
        assignedLicenseCount: 1,
      });
    });

    it('applies directoryReadContext.freshReadIdentityIds before filter exclusions and account_disabled (after authoritative deleted only)', () => {
      const mapping = buildMapping('client-acme', 'map-acme', {
        version: 1,
        mailDomains: ['acme.com'],
      });

      const result = resolveDirectoryOwnership({
        users: [
          buildUser({
            entraObjectId: 'u-fresh-disabled',
            accountEnabled: false,
            completeness: { status: 'complete' },
          }),
          buildUser({
            entraObjectId: 'u-fresh-guest',
            userType: 'Guest',
            completeness: { status: 'complete' },
          }),
          buildUser({
            entraObjectId: 'u-fresh-svc',
            userPrincipalName: 'svc-sync@acme.com',
            email: 'svc-sync@acme.com',
            completeness: { status: 'complete' },
          }),
          buildUser({
            entraObjectId: 'u-fresh-deleted',
            directoryStatus: 'deleted',
            accountEnabled: false,
            completeness: { status: 'complete' },
          }),
        ],
        mappings: [mapping],
        filterOptions: { memberUsersOnly: true },
        directoryReadContext: {
          entraTenantId: ENTRA_TENANT_ID,
          readMode: 'delta',
          usersComplete: false,
          freshReadIdentityIds: [
            'u-fresh-disabled',
            'u-fresh-guest',
            'u-fresh-svc',
            'u-fresh-deleted',
          ],
        },
      });

      for (const id of ['u-fresh-disabled', 'u-fresh-guest', 'u-fresh-svc']) {
        const decision = result.decisions.find((d) => d.identity.entraObjectId === id);
        expect(decision?.outcome).toBe('deferred');
        if (decision?.outcome === 'deferred') {
          expect(decision.reason).toBe('incomplete_delta');
          expect(decision.freshReadRequired).toBe(true);
          expect(decision.missingFacts).toContain('fresh_read_required');
        }
      }

      // Authoritative deleted still takes precedence over freshReadIdentityIds
      const deletedDecision = result.decisions.find(
        (d) => d.identity.entraObjectId === 'u-fresh-deleted'
      );
      expect(deletedDecision).toEqual({
        outcome: 'departed',
        identity: { entraTenantId: ENTRA_TENANT_ID, entraObjectId: 'u-fresh-deleted' },
        reason: 'deleted',
      });
    });
  });
});
