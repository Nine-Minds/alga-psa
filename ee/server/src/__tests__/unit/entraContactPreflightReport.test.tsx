// @vitest-environment jsdom
import React from 'react';
import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { ContactPreflightReport } from '@ee/components/settings/integrations/entra/ContactPreflightReport';
import type { EntraPreflightResponse } from '@alga-psa/integrations/actions';

vi.mock('@alga-psa/ui/lib/i18n/client', async () => {
  const { createLocaleTranslationMock } = await import('../utils/localeTranslationMock');
  return createLocaleTranslationMock('msp/integrations');
});
vi.mock('@ee/components/settings/integrations/entra/RelativeTime', () => ({ RelativeTime: () => null }));

const UUID_PATTERN = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;

function report(
  reasons: Array<'excluded_by_filter' | 'disabled_account'>,
  warnings: string[] = [],
  unknownFieldCounts = { userType: 0, assignedLicenseCount: 0 }
): EntraPreflightResponse {
  return {
    totalIdentities: reasons.length,
    checkedAt: new Date().toISOString(),
    warnings,
    unknownFieldCounts,
    excludedByReason: {},
    buckets: [
      {
        bucket: 'mark_inactive',
        count: reasons.length,
        samples: reasons.map((reason, index) => ({
          entraObjectId: `entra-${index}`,
          displayName: `User ${index}`,
          reason,
        })),
      },
    ],
  } as EntraPreflightResponse;
}

function expandInactiveBucket() {
  fireEvent.click(document.getElementById('entra-preflight-expand-mark_inactive') as HTMLButtonElement);
}

describe('ContactPreflightReport', () => {
  it('uses filter exclusion copy without the disabled-account description', () => {
    render(<ContactPreflightReport report={report(['excluded_by_filter'])} />);
    expandInactiveBucket();
    expect(screen.getByText(/Excluded by the import filter/)).toBeTruthy();
    expect(screen.queryByText(/Microsoft account is disabled/)).toBeNull();
  });

  it('shows distinct descriptions for disabled and filter-excluded identities in a mixed bucket', () => {
    render(<ContactPreflightReport report={report(['excluded_by_filter', 'disabled_account'])} />);
    expandInactiveBucket();
    expect(screen.getByText(/Excluded by the import filter/)).toBeTruthy();
    expect(screen.getByText(/Microsoft account is disabled/)).toBeTruthy();
  });

  it('renders the unknown filter-field notice once when service warnings describe the same fields', () => {
    render(
      <ContactPreflightReport
        report={report(
          [],
          [
            'User type data unavailable for 2 users; unknown users were kept.',
            'License data unavailable for 3 users; unknown users were kept.',
          ],
          { userType: 2, assignedLicenseCount: 3 }
        )}
      />
    );
    expect(document.querySelectorAll('#entra-preflight-unknown-filter-fields')).toHaveLength(1);
    expect(screen.queryByText('User type data unavailable for 2 users; unknown users were kept.')).toBeNull();
    expect(screen.queryByText('License data unavailable for 3 users; unknown users were kept.')).toBeNull();
  });

  it('groups shared-directory outcomes by client, shows both sides of transfers with access consequences, and renders zero raw UUIDs', () => {
    const clientAId = '11111111-1111-4111-8111-111111111111';
    const clientBId = '22222222-2222-4222-8222-222222222222';
    const mappingAId = '33333333-3333-4333-8333-333333333333';
    const mappingBId = '44444444-4444-4444-8444-444444444444';
    const groupAId = '55555555-5555-4555-8555-555555555555';
    const groupBId = '66666666-6666-4666-8666-666666666666';
    const moverObjId = '77777777-7777-4777-8777-777777777777';
    const conflictObjId = '88888888-8888-4888-8888-888888888888';
    const joinObjId = '99999999-9999-4999-8999-999999999999';
    const unnamedObjId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';

    const sharedReport: EntraPreflightResponse = {
      runId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
      managedTenantId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
      clientId: clientAId,
      checkedAt: '2026-12-24T00:00:00.000Z',
      totalIdentities: 7,
      excludedByReason: { no_matching_rule: 1 },
      unknownFieldCounts: { userType: 0, assignedLicenseCount: 0 },
      warnings: [],
      counters: { created: 1, linked: 1, updated: 1, ambiguous: 1, conflict: 0, inactivated: 2 },
      buckets: [],
      directoryPreview: {
        managedTenantId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
        directoryDisplayName: 'Shared Holding Corp',
        primaryDomain: 'holding.test',
        isSharedDirectory: true,
        selectedClientId: clientAId,
        snapshotComplete: true,
        snapshotIncompleteReasons: [],
        clients: [
          {
            clientId: clientAId,
            clientName: 'Alpha Co',
            mappingId: mappingAId,
            directoryDisplayName: 'Shared Holding Corp',
            primaryDomain: 'holding.test',
            deactivateExcludedContacts: true,
            totalIdentities: 6,
            joins: {
              count: 2,
              createdCount: 1,
              linkedCount: 0,
              returnedCount: 1,
              samples: [
                {
                  entraObjectId: joinObjId,
                  displayName: 'Grace Hopper',
                  email: 'grace@alpha.test',
                  userPrincipalName: 'grace@alpha.test',
                  action: 'create',
                },
                {
                  entraObjectId: unnamedObjId,
                  displayName: null,
                  email: null,
                  userPrincipalName: null,
                  action: 'return',
                },
              ],
            },
            updates: {
              count: 1,
              samples: [
                {
                  entraObjectId: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
                  displayName: 'Updated Sam',
                  email: 'sam@alpha.test',
                  userPrincipalName: 'sam@alpha.test',
                },
              ],
            },
            transfers: {
              count: 1,
              incomingCount: 0,
              outgoingCount: 1,
              samples: [
                {
                  entraObjectId: moverObjId,
                  displayName: 'Morgan Mover',
                  email: 'morgan@holding.test',
                  userPrincipalName: 'morgan@holding.test',
                  direction: 'outgoing',
                  fromClientId: clientAId,
                  fromClientName: 'Alpha Co',
                  toClientId: clientBId,
                  toClientName: 'Beta LLC',
                  sourceOutcome: 'deactivate',
                  destinationOutcome: 'create',
                  portalConsequence: {
                    sourceAccessRevoked: true,
                    sourcePendingInvitationsRevoked: 1,
                    destinationPolicyMode: 'built_in',
                    destinationOutcome: 'enable',
                    destinationDefaultRoleName: 'Portal User',
                  },
                  coManagedSeatConsequences: ['withdraw_invitation', 'revoke_seat'],
                  legacyCoManagedSeatReviewCount: 1,
                },
              ],
            },
            exclusions: {
              count: 1,
              deactivatedCount: 0,
              retainedCount: 1,
              samples: [
                {
                  entraObjectId: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee',
                  displayName: 'Retained Riley',
                  email: 'riley@alpha.test',
                  userPrincipalName: 'riley@alpha.test',
                  outcome: 'retain',
                  exclusionReason: 'no_matching_rule',
                },
              ],
            },
            departures: {
              count: 1,
              disabledCount: 1,
              deletedCount: 0,
              samples: [
                {
                  entraObjectId: 'ffffffff-ffff-4fff-8fff-ffffffffffff',
                  displayName: 'Departed Dana',
                  email: 'dana@alpha.test',
                  userPrincipalName: 'dana@alpha.test',
                  departureReason: 'disabled',
                  portalConsequence: {
                    sourceAccessRevoked: true,
                    sourcePendingInvitationsRevoked: 0,
                  },
                },
              ],
            },
            unchanged: {
              count: 0,
              samples: [],
            },
            ambiguous: {
              count: 1,
              localMatchCount: 0,
              ownershipConflictCount: 1,
              emailConflictCount: 0,
              samples: [
                {
                  entraObjectId: conflictObjId,
                  displayName: 'Alice Overlap',
                  email: 'alice@holding.test',
                  userPrincipalName: 'alice@holding.test',
                  kind: 'ownership_conflict',
                  priorOwnerClientId: clientAId,
                  priorOwnerClientName: 'Alpha Co',
                  competingOwners: [
                    {
                      clientId: clientAId,
                      clientName: 'Alpha Co',
                      mappingId: mappingAId,
                      matchedCriteria: {
                        legacyUnrestricted: false,
                        groups: [{ id: groupAId, displayName: 'Alpha Employees' }],
                        mailDomains: ['holding.test'],
                        upnSuffixes: [],
                        departments: ['Finance'],
                        companyNames: [],
                      },
                    },
                    {
                      clientId: clientBId,
                      clientName: 'Beta LLC',
                      mappingId: mappingBId,
                      matchedCriteria: {
                        legacyUnrestricted: false,
                        groups: [{ id: groupBId, displayName: 'Beta Operations' }],
                        mailDomains: [],
                        upnSuffixes: ['holding.test'],
                        departments: [],
                        companyNames: ['Beta Corp'],
                      },
                    },
                  ],
                },
              ],
            },
          },
          {
            clientId: clientBId,
            clientName: 'Beta LLC',
            mappingId: mappingBId,
            directoryDisplayName: 'Shared Holding Corp',
            primaryDomain: 'holding.test',
            deactivateExcludedContacts: false,
            totalIdentities: 1,
            joins: { count: 0, createdCount: 0, linkedCount: 0, returnedCount: 0, samples: [] },
            updates: { count: 0, samples: [] },
            transfers: {
              count: 1,
              incomingCount: 1,
              outgoingCount: 0,
              samples: [
                {
                  entraObjectId: moverObjId,
                  displayName: 'Morgan Mover',
                  email: 'morgan@holding.test',
                  userPrincipalName: 'morgan@holding.test',
                  direction: 'incoming',
                  fromClientId: clientAId,
                  fromClientName: 'Alpha Co',
                  toClientId: clientBId,
                  toClientName: 'Beta LLC',
                  sourceOutcome: 'deactivate',
                  destinationOutcome: 'create',
                },
              ],
            },
            exclusions: { count: 0, deactivatedCount: 0, retainedCount: 0, samples: [] },
            departures: { count: 0, disabledCount: 0, deletedCount: 0, samples: [] },
            unchanged: { count: 0, samples: [] },
            ambiguous: { count: 0, localMatchCount: 0, ownershipConflictCount: 0, emailConflictCount: 0, samples: [] },
          },
        ],
        transfers: { count: 1, samples: [] },
        unassigned: {
          count: 1,
          byReason: { no_matching_rule: 1 },
          samples: [
            {
              entraObjectId: '12345678-1234-4123-8123-1234567890ab',
              displayName: 'Unmatched Uma',
              email: 'uma@other.test',
              userPrincipalName: 'uma@other.test',
              unassignedReason: 'no_matching_rule',
              exclusionReason: 'no_matching_rule',
            },
          ],
        },
        ownershipConflicts: {
          count: 1,
          samples: [
            {
              entraObjectId: conflictObjId,
              displayName: 'Alice Overlap',
              email: 'alice@holding.test',
              userPrincipalName: 'alice@holding.test',
              kind: 'ownership_conflict',
              priorOwnerClientId: clientAId,
              priorOwnerClientName: 'Alpha Co',
              competingOwners: [
                {
                  clientId: clientAId,
                  clientName: 'Alpha Co',
                  mappingId: mappingAId,
                  matchedCriteria: {
                    legacyUnrestricted: false,
                    groups: [{ id: groupAId, displayName: 'Alpha Employees' }],
                    mailDomains: ['holding.test'],
                    upnSuffixes: [],
                    departments: ['Finance'],
                    companyNames: [],
                  },
                },
                {
                  clientId: clientBId,
                  clientName: 'Beta LLC',
                  mappingId: mappingBId,
                  matchedCriteria: {
                    legacyUnrestricted: false,
                    groups: [{ id: groupBId, displayName: 'Beta Operations' }],
                    mailDomains: [],
                    upnSuffixes: ['holding.test'],
                    departments: [],
                    companyNames: ['Beta Corp'],
                  },
                },
              ],
            },
          ],
        },
        deferred: { count: 0, samples: [] },
        coManagedSeatConsequences: {
          withdrawInvitationCount: 1,
          revokeSeatCount: 1,
          total: 2,
          items: [
            {
              action: 'withdraw_invitation',
              assignmentId: '11111111-2222-4333-8444-555555555555',
              arrangementId: '22222222-3333-4444-8555-666666666666',
              clientId: clientAId,
              clientName: 'Alpha Co',
              contactNameId: '33333333-4444-4555-8666-777777777777',
              currentState: 'invited',
              transitionKind: 'transfer',
              reason: 'transferred_out',
              entraObjectId: moverObjId,
              displayName: 'Morgan Mover',
              email: 'morgan@holding.test',
              userPrincipalName: 'morgan@holding.test',
            },
          ],
        },
        legacyCoManagedSeatReviews: {
          count: 1,
          items: [
            {
              action: 'manual_review_legacy_seat',
              assignmentId: '44444444-5555-4666-8777-888888888888',
              arrangementId: '55555555-6666-4777-8888-999999999999',
              clientId: clientAId,
              clientName: 'Alpha Co',
              currentState: 'active',
              triggerKind: 'transfer',
              matchedEmail: 'morgan@holding.test',
              matchedSignal: 'user_email',
              entraObjectId: moverObjId,
              displayName: 'Morgan Mover',
              email: 'morgan@holding.test',
              userPrincipalName: 'morgan@holding.test',
            },
          ],
        },
      },
    };

    const { container } = render(<ContactPreflightReport report={sharedReport} />);

    // Both client groups render with readable client names
    expect(document.getElementById(`entra-preflight-client-${clientAId}`)?.textContent).toContain('Alpha Co');
    expect(document.getElementById(`entra-preflight-client-${clientBId}`)?.textContent).toContain('Beta LLC');

    // Expand joins (verifies human fallback for unnamed user too)
    fireEvent.click(document.getElementById(`entra-preflight-expand-${clientAId}-joins`) as HTMLButtonElement);
    expect(screen.getByText(/Grace Hopper/)).toBeTruthy();
    expect(screen.getByText('Directory user')).toBeTruthy();
    expect(screen.getByText('Returning contact')).toBeTruthy();

    // Expand transfers — verifies both sides + portal, invitation, co-managed seat, and legacy review notices
    fireEvent.click(document.getElementById(`entra-preflight-expand-${clientAId}-transfers`) as HTMLButtonElement);
    const transferSamples = document.getElementById(`entra-preflight-samples-${clientAId}-transfers`);
    expect(transferSamples?.textContent).toContain('Morgan Mover');
    expect(transferSamples?.textContent).toContain('Source (Alpha Co): contact will be marked inactive.');
    expect(transferSamples?.textContent).toContain('Destination (Beta LLC): new contact will be created.');
    expect(transferSamples?.textContent).toContain('Source portal access revoked');
    expect(transferSamples?.textContent).toContain('1 pending portal invitation revoked');
    expect(transferSamples?.textContent).toContain('Destination portal access enabled (Portal User)');
    expect(transferSamples?.textContent).toContain('Pending co-managed invitation withdrawn');
    expect(transferSamples?.textContent).toContain('Active co-managed seat revoked');
    expect(transferSamples?.textContent).toContain('1 unlinked legacy co-managed seat flagged for manual review');

    // Expand exclusions & departures
    fireEvent.click(document.getElementById(`entra-preflight-expand-${clientAId}-exclusions`) as HTMLButtonElement);
    expect(screen.getByText(/Retained Riley/)).toBeTruthy();
    expect(screen.getByText('Kept active for review')).toBeTruthy();

    fireEvent.click(document.getElementById(`entra-preflight-expand-${clientAId}-departures`) as HTMLButtonElement);
    expect(screen.getByText(/Departed Dana/)).toBeTruthy();
    expect(screen.getByText('Disabled in Entra')).toBeTruthy();

    // Expand directory ownership conflicts & unassigned
    fireEvent.click(document.getElementById('entra-preflight-expand-ownership-conflicts') as HTMLButtonElement);
    const conflictList = document.getElementById('entra-preflight-ownership-conflicts-list');
    expect(conflictList?.textContent).toContain('Alice Overlap');
    expect(conflictList?.textContent).toContain('Group: Alpha Employees');
    expect(conflictList?.textContent).toContain('Group: Beta Operations');
    expect(conflictList?.textContent).toContain('Email domain: holding.test');
    expect(conflictList?.textContent).toContain('UPN suffix: holding.test');
    expect(conflictList?.textContent).toContain('Department: Finance');
    expect(conflictList?.textContent).toContain('Company: Beta Corp');
    expect(conflictList?.textContent).toContain('Current ownership held unchanged for Alpha Co.');

    fireEvent.click(document.getElementById('entra-preflight-expand-unassigned') as HTMLButtonElement);
    expect(document.getElementById('entra-preflight-unassigned-list')?.textContent).toContain('Unmatched Uma');

    // Access consequences summary card present
    expect(document.getElementById('entra-preflight-access-consequences')).not.toBeNull();

    // Zero raw UUIDs rendered anywhere in visible text
    expect(container.textContent).not.toMatch(UUID_PATTERN);
  });

  it('omits empty transfer, conflict, deferred, and access-consequence sections for clean single-client directories', () => {
    const clientId = '11111111-1111-4111-8111-111111111111';
    const singleReport: EntraPreflightResponse = {
      runId: 'run-single',
      managedTenantId: 'managed-single',
      clientId,
      checkedAt: '2026-12-24T00:00:00.000Z',
      totalIdentities: 2,
      excludedByReason: {},
      unknownFieldCounts: { userType: 0, assignedLicenseCount: 0 },
      warnings: [],
      counters: { created: 1, linked: 1, updated: 0, ambiguous: 0, conflict: 0, inactivated: 0 },
      buckets: [],
      directoryPreview: {
        managedTenantId: 'managed-single',
        directoryDisplayName: 'Contoso',
        primaryDomain: 'contoso.com',
        isSharedDirectory: false,
        selectedClientId: clientId,
        snapshotComplete: true,
        snapshotIncompleteReasons: [],
        clients: [
          {
            clientId,
            clientName: 'Contoso Ltd',
            mappingId: 'map-single',
            directoryDisplayName: 'Contoso',
            primaryDomain: 'contoso.com',
            deactivateExcludedContacts: true,
            totalIdentities: 2,
            joins: {
              count: 1,
              createdCount: 1,
              linkedCount: 0,
              returnedCount: 0,
              samples: [
                {
                  entraObjectId: 'obj-1',
                  displayName: 'Ada Lovelace',
                  email: 'ada@contoso.com',
                  userPrincipalName: 'ada@contoso.com',
                  action: 'create',
                },
              ],
            },
            updates: { count: 0, samples: [] },
            transfers: { count: 0, incomingCount: 0, outgoingCount: 0, samples: [] },
            exclusions: { count: 0, deactivatedCount: 0, retainedCount: 0, samples: [] },
            departures: { count: 0, disabledCount: 0, deletedCount: 0, samples: [] },
            unchanged: {
              count: 1,
              samples: [
                {
                  entraObjectId: 'obj-2',
                  displayName: 'Alan Turing',
                  email: 'alan@contoso.com',
                  userPrincipalName: 'alan@contoso.com',
                },
              ],
            },
            ambiguous: { count: 0, localMatchCount: 0, ownershipConflictCount: 0, emailConflictCount: 0, samples: [] },
          },
        ],
        transfers: { count: 0, samples: [] },
        unassigned: { count: 0, byReason: {}, samples: [] },
        ownershipConflicts: { count: 0, samples: [] },
        deferred: { count: 0, samples: [] },
        coManagedSeatConsequences: { withdrawInvitationCount: 0, revokeSeatCount: 0, total: 0, items: [] },
        legacyCoManagedSeatReviews: { count: 0, items: [] },
      },
    };

    render(<ContactPreflightReport report={singleReport} />);
    expect(document.getElementById('entra-preflight-shared-directory')).toBeNull();
    expect(document.getElementById(`entra-preflight-client-${clientId}-transfers`)).toBeNull();
    expect(document.getElementById(`entra-preflight-client-${clientId}-ambiguous`)).toBeNull();
    expect(document.getElementById(`entra-preflight-client-${clientId}-dismissed`)).toBeNull();
    expect(document.getElementById('entra-preflight-ownership-conflicts')).toBeNull();
    expect(document.getElementById('entra-preflight-unassigned')).toBeNull();
    expect(document.getElementById('entra-preflight-deferred')).toBeNull();
    expect(document.getElementById('entra-preflight-access-consequences')).toBeNull();
  });

  it('lists an identity whose email conflict was already dismissed under its own row, not under Email at another client', () => {
    const clientId = '22222222-2222-4222-8222-222222222222';
    const empty = { count: 0, samples: [] };
    const dismissedReport: EntraPreflightResponse = {
      runId: 'run-dismissed',
      managedTenantId: 'managed-dismissed',
      clientId,
      checkedAt: '2026-12-24T00:00:00.000Z',
      totalIdentities: 2,
      excludedByReason: {},
      unknownFieldCounts: { userType: 0, assignedLicenseCount: 0 },
      warnings: [],
      counters: { created: 0, linked: 0, updated: 0, ambiguous: 0, conflict: 1, inactivated: 0 },
      buckets: [],
      directoryPreview: {
        managedTenantId: 'managed-dismissed',
        directoryDisplayName: 'Contoso',
        primaryDomain: 'contoso.com',
        isSharedDirectory: false,
        selectedClientId: clientId,
        snapshotComplete: true,
        snapshotIncompleteReasons: [],
        clients: [
          {
            clientId,
            clientName: 'Contoso Ltd',
            mappingId: 'map-dismissed',
            directoryDisplayName: 'Contoso',
            primaryDomain: 'contoso.com',
            deactivateExcludedContacts: true,
            totalIdentities: 2,
            joins: { count: 0, createdCount: 0, linkedCount: 0, returnedCount: 0, samples: [] },
            updates: empty,
            transfers: { count: 0, incomingCount: 0, outgoingCount: 0, samples: [] },
            exclusions: { count: 0, deactivatedCount: 0, retainedCount: 0, samples: [] },
            departures: { count: 0, disabledCount: 0, deletedCount: 0, samples: [] },
            unchanged: empty,
            dismissed: {
              count: 1,
              samples: [{ entraObjectId: 'obj-lena', displayName: 'Lena Fischer', email: 'lena@contoso.com', userPrincipalName: 'lena@contoso.com' }],
            },
            ambiguous: {
              count: 1,
              localMatchCount: 0,
              ownershipConflictCount: 0,
              emailConflictCount: 1,
              samples: [
                {
                  entraObjectId: 'obj-ben',
                  displayName: 'Ben Dixon',
                  email: 'ben@contoso.com',
                  userPrincipalName: 'ben@contoso.com',
                  kind: 'email_owned_by_other_client',
                },
              ],
            },
          },
        ],
        transfers: empty,
        unassigned: { count: 0, byReason: {}, samples: [] },
        ownershipConflicts: empty,
        deferred: empty,
        coManagedSeatConsequences: { withdrawInvitationCount: 0, revokeSeatCount: 0, total: 0, items: [] },
        legacyCoManagedSeatReviews: { count: 0, items: [] },
      },
    };

    render(<ContactPreflightReport report={dismissedReport} />);
    fireEvent.click(document.getElementById(`entra-preflight-expand-${clientId}-dismissed`) as HTMLButtonElement);
    fireEvent.click(document.getElementById(`entra-preflight-expand-${clientId}-ambiguous`) as HTMLButtonElement);

    const dismissedRow = document.getElementById(`entra-preflight-client-${clientId}-dismissed`) as HTMLElement;
    expect(dismissedRow.textContent).toContain('Dismissed earlier');
    expect(document.getElementById(`entra-preflight-samples-${clientId}-dismissed`)?.textContent).toContain('Lena Fischer');
    const conflictList = document.getElementById(`entra-preflight-samples-${clientId}-ambiguous`) as HTMLElement;
    expect(conflictList.textContent).toContain('Ben Dixon');
    expect(conflictList.textContent).toContain('Email at another client');
    expect(conflictList.textContent).not.toContain('Lena');
  });

  it('does not double-count transfers or multi-client ownership conflicts in totalChecked and localizes deferred reason badges', () => {
    const buildSharedReport = (includeTotalDirectoryIdentities: boolean): EntraPreflightResponse => ({
      runId: 'run-dedup',
      managedTenantId: 'managed-shared',
      clientId: 'client-a',
      checkedAt: '2026-12-24T00:00:00.000Z',
      totalIdentities: 2,
      excludedByReason: {},
      unknownFieldCounts: { userType: 0, assignedLicenseCount: 0 },
      warnings: [],
      excludedContactsOutOfScope: 0,
      counters: { created: 0, linked: 0, updated: 0, ambiguous: 1, conflict: 0, inactivated: 1 },
      buckets: [],
      directoryPreview: {
        managedTenantId: 'managed-shared',
        directoryDisplayName: 'Holding Corp',
        primaryDomain: 'holding.test',
        isSharedDirectory: true,
        selectedClientId: 'client-a',
        ...(includeTotalDirectoryIdentities ? { totalDirectoryIdentities: 4 } : {}),
        snapshotComplete: false,
        snapshotIncompleteReasons: ['group_membership_unknown'],
        clients: [
          {
            clientId: 'client-a',
            clientName: 'Alpha Co',
            mappingId: 'map-a',
            directoryDisplayName: 'Holding Corp',
            primaryDomain: 'holding.test',
            deactivateExcludedContacts: true,
            totalIdentities: 3, // 1 join + 1 outgoing transfer + 1 3-way conflict
            joins: { count: 1, createdCount: 1, linkedCount: 0, returnedCount: 0, samples: [] },
            updates: { count: 0, samples: [] },
            transfers: { count: 1, incomingCount: 0, outgoingCount: 1, samples: [] },
            exclusions: { count: 0, deactivatedCount: 0, retainedCount: 0, samples: [] },
            departures: { count: 0, disabledCount: 0, deletedCount: 0, samples: [] },
            unchanged: { count: 0, samples: [] },
            ambiguous: { count: 1, localMatchCount: 0, ownershipConflictCount: 1, emailConflictCount: 0, samples: [] },
          },
          {
            clientId: 'client-b',
            clientName: 'Beta LLC',
            mappingId: 'map-b',
            directoryDisplayName: 'Holding Corp',
            primaryDomain: 'holding.test',
            deactivateExcludedContacts: true,
            totalIdentities: 2, // 1 incoming transfer + 1 3-way conflict
            joins: { count: 0, createdCount: 0, linkedCount: 0, returnedCount: 0, samples: [] },
            updates: { count: 0, samples: [] },
            transfers: { count: 1, incomingCount: 1, outgoingCount: 0, samples: [] },
            exclusions: { count: 0, deactivatedCount: 0, retainedCount: 0, samples: [] },
            departures: { count: 0, disabledCount: 0, deletedCount: 0, samples: [] },
            unchanged: { count: 0, samples: [] },
            ambiguous: { count: 1, localMatchCount: 0, ownershipConflictCount: 1, emailConflictCount: 0, samples: [] },
          },
          {
            clientId: 'client-c',
            clientName: 'Gamma Inc',
            mappingId: 'map-c',
            directoryDisplayName: 'Holding Corp',
            primaryDomain: 'holding.test',
            deactivateExcludedContacts: true,
            totalIdentities: 1, // 1 3-way conflict
            joins: { count: 0, createdCount: 0, linkedCount: 0, returnedCount: 0, samples: [] },
            updates: { count: 0, samples: [] },
            transfers: { count: 0, incomingCount: 0, outgoingCount: 0, samples: [] },
            exclusions: { count: 0, deactivatedCount: 0, retainedCount: 0, samples: [] },
            departures: { count: 0, disabledCount: 0, deletedCount: 0, samples: [] },
            unchanged: { count: 0, samples: [] },
            ambiguous: { count: 1, localMatchCount: 0, ownershipConflictCount: 1, emailConflictCount: 0, samples: [] },
          },
        ],
        // Distinct identities: 1 join + 1 transfer + 1 3-way conflict + 1 deferred = 4 (naive sum would be 7)
        transfers: { count: 1, samples: [] },
        unassigned: { count: 0, byReason: {}, samples: [] },
        ownershipConflicts: { count: 1, samples: [] },
        deferred: {
          count: 1,
          samples: [
            {
              entraObjectId: 'obj-deferred-1',
              displayName: 'Devon Deferred',
              email: 'devon@holding.test',
              userPrincipalName: 'devon@holding.test',
              reason: 'unknown_group_membership',
              reasons: ['unknown_group_membership'],
              missingFacts: ['group:grp-1'],
              affectedClientNames: ['Alpha Co'],
            },
          ],
        },
        coManagedSeatConsequences: { withdrawInvitationCount: 0, revokeSeatCount: 0, total: 0, items: [] },
        legacyCoManagedSeatReviews: { count: 0, items: [] },
      },
    });

    // 1. With explicit totalDirectoryIdentities = 4
    const { rerender } = render(<ContactPreflightReport report={buildSharedReport(true)} />);
    expect(screen.getByText(/4 identities checked\./)).toBeInTheDocument();
    expect(screen.queryByText(/7 identities checked\./)).toBeNull();

    // Expand deferred section and verify localized deferred reason is rendered (no raw snake_case / spaced token)
    fireEvent.click(document.getElementById('entra-preflight-expand-deferred')!);
    expect(screen.getByText('Group membership unavailable')).toBeInTheDocument();
    expect(screen.queryByText('unknown group membership')).toBeNull();

    // 2. Without totalDirectoryIdentities (deduplicated fallback must also produce 4, not 7)
    rerender(<ContactPreflightReport report={buildSharedReport(false)} />);
    expect(screen.getByText(/4 identities checked\./)).toBeInTheDocument();
    expect(screen.queryByText(/7 identities checked\./)).toBeNull();
  });
});
