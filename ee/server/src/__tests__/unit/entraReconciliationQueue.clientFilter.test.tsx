// @vitest-environment jsdom
import React from 'react';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import EntraReconciliationQueue from '@ee/components/settings/integrations/EntraReconciliationQueue';

const {
  getEntraReconciliationQueueMock,
  resolveEntraQueueToExistingMock,
  resolveEntraQueueToNewMock,
  dismissEntraQueueItemMock,
  getAllContactsMock,
} = vi.hoisted(() => ({
  getEntraReconciliationQueueMock: vi.fn(),
  resolveEntraQueueToExistingMock: vi.fn(),
  resolveEntraQueueToNewMock: vi.fn(),
  dismissEntraQueueItemMock: vi.fn(),
  getAllContactsMock: vi.fn(),
}));

vi.mock('@alga-psa/ui/lib/i18n/client', async () => {
  const { createLocaleTranslationMock } = await import('../utils/localeTranslationMock');
  return createLocaleTranslationMock('msp/integrations');
});

vi.mock('@alga-psa/integrations/actions', () => ({
  getEntraReconciliationQueue: getEntraReconciliationQueueMock,
  resolveEntraQueueToExisting: resolveEntraQueueToExistingMock,
  resolveEntraQueueToNew: resolveEntraQueueToNewMock,
  dismissEntraQueueItem: dismissEntraQueueItemMock,
}));

vi.mock('@alga-psa/clients/actions', () => ({
  getAllContacts: getAllContactsMock,
}));

// QuickAddContact drags next-auth into the module graph; the queue tests never open it.
vi.mock('@alga-psa/clients/components', () => ({
  QuickAddContact: () => null,
}));

vi.mock('@alga-psa/ui/components/Button', () => ({
  Button: ({ children, ...props }: React.ButtonHTMLAttributes<HTMLButtonElement>) => (
    <button {...props}>{children}</button>
  ),
}));

vi.mock('@alga-psa/ui/components/ContactPicker', () => ({
  ContactPicker: ({
    id,
    contacts,
    value,
    onValueChange,
    placeholder,
  }: {
    id: string;
    contacts: Array<{ contact_name_id: string; full_name: string }>;
    value: string;
    onValueChange: (value: string) => void;
    placeholder?: string;
  }) => (
    <select
      id={id}
      data-testid={`contact-picker-${id}`}
      value={value}
      onChange={(event) => onValueChange(event.target.value)}
    >
      <option value="">{placeholder || 'Select existing contact...'}</option>
      {contacts.map((contact) => (
        <option key={contact.contact_name_id} value={contact.contact_name_id}>
          {contact.full_name}
        </option>
      ))}
    </select>
  ),
}));

const UUID_PATTERN = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;

describe('EntraReconciliationQueue', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resolveEntraQueueToExistingMock.mockResolvedValue({ success: true, data: {} });
    resolveEntraQueueToNewMock.mockResolvedValue({ success: true, data: {} });
    dismissEntraQueueItemMock.mockResolvedValue({ success: true, data: {} });
  });

  it('T133: existing-contact picker options are scoped to queue item client', async () => {
    getEntraReconciliationQueueMock.mockResolvedValue({
      success: true,
      data: {
        items: [
          {
            queueItemId: 'queue-item-133-a',
            managedTenantId: 'managed-a',
            clientId: 'client-a',
            clientName: 'Client Alpha',
            entraTenantId: 'entra-a',
            entraObjectId: 'entra-obj-a',
            userPrincipalName: 'a@example.com',
            displayName: 'Queue User A',
            email: 'a@example.com',
            candidateContacts: [],
            status: 'open',
            createdAt: new Date().toISOString(),
          },
          {
            queueItemId: 'queue-item-133-b',
            managedTenantId: 'managed-b',
            clientId: 'client-b',
            clientName: 'Client Beta',
            entraTenantId: 'entra-b',
            entraObjectId: 'entra-obj-b',
            userPrincipalName: 'b@example.com',
            displayName: 'Queue User B',
            email: 'b@example.com',
            candidateContacts: [],
            status: 'open',
            createdAt: new Date().toISOString(),
          },
        ],
      },
    });
    getAllContactsMock.mockResolvedValue([
      {
        contact_name_id: 'contact-a1',
        client_id: 'client-a',
        full_name: 'Client A Contact',
      },
      {
        contact_name_id: 'contact-b1',
        client_id: 'client-b',
        full_name: 'Client B Contact',
      },
    ]);

    render(<EntraReconciliationQueue />);

    await screen.findByText('Queue User A');
    await screen.findByText('Queue User B');

    const clientASelect = screen.getByTestId(
      'contact-picker-entra-queue-existing-contact-queue-item-133-a'
    );
    const clientBSelect = screen.getByTestId(
      'contact-picker-entra-queue-existing-contact-queue-item-133-b'
    );

    expect(clientASelect.textContent).toContain('Client A Contact');
    expect(clientASelect.textContent).not.toContain('Client B Contact');
    expect(clientBSelect.textContent).toContain('Client B Contact');
    expect(clientBSelect.textContent).not.toContain('Client A Contact');
  });

  it('T134: queue items without a client allow selecting from all active contacts', async () => {
    getEntraReconciliationQueueMock.mockResolvedValue({
      success: true,
      data: {
        items: [
          {
            queueItemId: 'queue-item-134',
            managedTenantId: null,
            clientId: null,
            entraTenantId: 'entra-134',
            entraObjectId: 'entra-obj-134',
            userPrincipalName: 'u134@example.com',
            displayName: 'Queue User 134',
            email: 'u134@example.com',
            candidateContacts: [],
            status: 'open',
            createdAt: new Date().toISOString(),
          },
        ],
      },
    });
    getAllContactsMock.mockResolvedValue([
      {
        contact_name_id: 'contact-134-a',
        client_id: 'client-a',
        full_name: 'Contact A',
      },
      {
        contact_name_id: 'contact-134-b',
        client_id: 'client-b',
        full_name: 'Contact B',
      },
    ]);

    render(<EntraReconciliationQueue />);

    await screen.findByText('Queue User 134');
    const select = screen.getByTestId('contact-picker-entra-queue-existing-contact-queue-item-134');
    expect(select.textContent).toContain('Contact A');
    expect(select.textContent).toContain('Contact B');
  });

  it('F042: renders ownership conflicts, unresolved access items, and incomplete reconciliations with readable names, actionable corrections, and zero raw UUIDs', async () => {
    const conflictQueueId = '11111111-1111-4111-8111-111111111111';
    const portalQueueId = '22222222-2222-4222-8222-222222222222';
    const retainedQueueId = '33333333-3333-4333-8333-333333333333';
    const matchQueueId = '44444444-4444-4444-8444-444444444444';
    const clientAId = '55555555-5555-4555-8555-555555555555';
    const clientBId = '66666666-6666-4666-8666-666666666666';
    const groupId = '77777777-7777-4777-8777-777777777777';
    const contactAId = '88888888-8888-4888-8888-888888888888';

    getEntraReconciliationQueueMock.mockResolvedValue({
      success: true,
      data: {
        items: [
          {
            queueItemId: conflictQueueId,
            managedTenantId: '99999999-9999-4999-8999-999999999999',
            clientId: null,
            directoryDisplayName: 'Shared Holding Corp',
            directoryPrimaryDomain: 'holding.test',
            entraTenantId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
            entraObjectId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
            userPrincipalName: 'alice@holding.test',
            displayName: 'Alice Overlap',
            email: 'alice@holding.test',
            candidateContacts: [],
            reason: 'ownership_conflict',
            payload: { reason: 'ownership_conflict' },
            priorOwner: {
              linkId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
              clientId: clientAId,
              clientName: 'Alpha Co',
              contactNameId: contactAId,
              isActive: true,
            },
            competingOwners: [
              {
                mappingId: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
                clientId: clientAId,
                clientName: 'Alpha Co',
                matchedCriteria: {
                  legacyUnrestricted: false,
                  groups: [{ id: groupId, displayName: 'Alpha Staff' }],
                  mailDomains: ['holding.test'],
                  upnSuffixes: [],
                  departments: ['Engineering'],
                  companyNames: [],
                },
              },
              {
                mappingId: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee',
                clientId: clientBId,
                clientName: 'Beta LLC',
                matchedCriteria: {
                  legacyUnrestricted: false,
                  groups: [],
                  mailDomains: [],
                  upnSuffixes: ['holding.test'],
                  departments: [],
                  companyNames: ['Beta Corp'],
                },
              },
            ],
            status: 'open',
            createdAt: '2026-12-24T00:00:00.000Z',
          },
          {
            queueItemId: portalQueueId,
            managedTenantId: '99999999-9999-4999-8999-999999999999',
            clientId: clientBId,
            clientName: 'Beta LLC',
            entraTenantId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
            entraObjectId: 'ffffffff-ffff-4fff-8fff-ffffffffffff',
            userPrincipalName: 'pat@beta.test',
            displayName: 'Pat Portal',
            email: 'pat@beta.test',
            candidateContacts: [],
            reason: 'portal_identity_conflict',
            payload: {
              reason: 'portal_identity_conflict',
              conflictType: 'oauth_link_conflict',
              source: 'microsoft_sign_in',
            },
            status: 'open',
            createdAt: '2026-12-24T00:00:00.000Z',
          },
          {
            queueItemId: retainedQueueId,
            managedTenantId: '99999999-9999-4999-8999-999999999999',
            clientId: clientAId,
            clientName: 'Alpha Co',
            entraTenantId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
            entraObjectId: '12345678-1234-4123-8123-1234567890ab',
            userPrincipalName: 'riley@alpha.test',
            displayName: 'Riley Retained',
            email: 'riley@alpha.test',
            candidateContacts: [],
            reason: 'excluded_contact_retained',
            payload: {
              reason: 'excluded_contact_retained',
              exclusionReason: 'no_matching_rule',
            },
            status: 'open',
            createdAt: '2026-12-24T00:00:00.000Z',
          },
          {
            queueItemId: matchQueueId,
            managedTenantId: '99999999-9999-4999-8999-999999999999',
            clientId: clientAId,
            clientName: 'Alpha Co',
            entraTenantId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
            entraObjectId: '23456789-2345-4234-8234-2345678901bc',
            userPrincipalName: 'sam@alpha.test',
            displayName: 'Sam Duplicate',
            email: 'sam@alpha.test',
            candidateContacts: [
              { contactNameId: contactAId, fullName: 'Sam Existing', email: 'sam@alpha.test' },
            ],
            reason: 'multiple_email_matches',
            payload: { reason: 'multiple_email_matches' },
            status: 'open',
            createdAt: '2026-12-24T00:00:00.000Z',
          },
        ],
        incompleteReconciliations: [
          {
            effectId: 'legacy_co_managed_seat_manual_review:rev-1',
            transitionId: null,
            transitionKind: 'transfer',
            linkId: null,
            linkStatus: 'active',
            linkIsActive: true,
            managedTenantId: '99999999-9999-4999-8999-999999999999',
            entraTenantId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
            entraObjectId: '34567890-3456-4345-8345-3456789012cd',
            personDisplayName: 'Taylor Tech',
            personEmail: 'taylor@holding.test',
            phase: 'block',
            effectType: 'legacy_co_managed_seat_manual_review',
            status: 'pending',
            attemptCount: 0,
            maxAttempts: 0,
            lastError: null,
            lastErrorCode: null,
            sourceClientId: clientAId,
            sourceClientName: 'Alpha Co',
            destinationClientId: clientBId,
            destinationClientName: 'Beta LLC',
            sourceContactNameId: null,
            destinationContactNameId: null,
            snapshotId: null,
            snapshotRevision: null,
            syncRunId: null,
            payload: {
              assignmentState: 'active',
              matchedEmail: 'taylor@holding.test',
              clientName: 'Alpha Co',
            },
            blockedByIncompleteBlockPhase: false,
            exhausted: false,
            manualReviewRequired: true,
            nextAttemptAt: null,
            lastAttemptedAt: null,
            createdAt: '2026-12-24T00:00:00.000Z',
            updatedAt: '2026-12-24T00:00:00.000Z',
          },
          {
            effectId: '45678901-4567-4456-8456-4567890123de',
            transitionId: '56789012-5678-4567-8567-5678901234ef',
            transitionKind: 'transfer',
            linkId: null,
            linkStatus: 'pending_reconciliation',
            linkIsActive: false,
            managedTenantId: '99999999-9999-4999-8999-999999999999',
            entraTenantId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
            entraObjectId: '67890123-6789-4678-8678-6789012345f0',
            personDisplayName: 'Casey Stuck',
            personEmail: 'casey@holding.test',
            phase: 'enable',
            effectType: 'client_portal_access_reconciliation',
            status: 'failed',
            attemptCount: 5,
            maxAttempts: 5,
            lastError: 'Destination portal role lookup failed',
            lastErrorCode: 'ROLE_NOT_FOUND',
            sourceClientId: clientAId,
            sourceClientName: 'Alpha Co',
            destinationClientId: clientBId,
            destinationClientName: 'Beta LLC',
            sourceContactNameId: contactAId,
            destinationContactNameId: null,
            snapshotId: null,
            snapshotRevision: null,
            syncRunId: null,
            payload: {},
            blockedByIncompleteBlockPhase: true,
            exhausted: true,
            manualReviewRequired: true,
            nextAttemptAt: null,
            lastAttemptedAt: null,
            createdAt: '2026-12-24T00:00:00.000Z',
            updatedAt: '2026-12-24T00:00:00.000Z',
          },
        ],
      },
    });
    getAllContactsMock.mockResolvedValue([
      { contact_name_id: contactAId, client_id: clientAId, full_name: 'Sam Existing' },
    ]);

    const { container } = render(<EntraReconciliationQueue />);
    await screen.findByText('Alice Overlap');

    // 1. Ownership conflict: competing clients, matched criteria, prior owner, correction, NO contact picker/buttons
    const conflictSection = document.getElementById('entra-queue-section-ownership-conflicts');
    expect(conflictSection?.textContent).toContain('Alpha Co');
    expect(conflictSection?.textContent).toContain('Beta LLC');
    expect(conflictSection?.textContent).toContain('Group: Alpha Staff');
    expect(conflictSection?.textContent).toContain('Email domain: holding.test');
    expect(conflictSection?.textContent).toContain('UPN suffix: holding.test');
    expect(conflictSection?.textContent).toContain('Department: Engineering');
    expect(conflictSection?.textContent).toContain('Company: Beta Corp');
    expect(conflictSection?.textContent).toContain('Existing ownership held unchanged for Alpha Co.');
    expect(conflictSection?.textContent).toContain('Adjust the overlapping client partition rules');
    expect(document.getElementById(`entra-queue-existing-contact-${conflictQueueId}`)).toBeNull();
    expect(document.getElementById(`entra-queue-resolve-existing-${conflictQueueId}`)).toBeNull();
    expect(document.getElementById(`entra-queue-resolve-new-${conflictQueueId}`)).toBeNull();

    // 2. Unresolved access: legacy seat review, portal identity conflict, retained exclusion
    const accessSection = document.getElementById('entra-queue-section-unresolved-access');
    expect(accessSection?.textContent).toContain('Taylor Tech');
    expect(accessSection?.textContent).toContain('Active seat');
    expect(accessSection?.textContent).toContain('never revokes seats by email');
    expect(accessSection?.textContent).toContain('co-managed IT settings');
    expect(accessSection?.textContent).toContain('Pat Portal');
    expect(accessSection?.textContent).toContain('Microsoft sign-in');
    expect(accessSection?.textContent).toContain('already linked to another account');
    expect(accessSection?.textContent).toContain('Riley Retained');
    expect(accessSection?.textContent).toContain('Excluded contact kept active');
    expect(document.getElementById(`entra-queue-resolve-existing-${portalQueueId}`)).toBeNull();
    expect(document.getElementById(`entra-queue-resolve-existing-${retainedQueueId}`)).toBeNull();
    expect(document.getElementById(`entra-queue-dismiss-${retainedQueueId}`)).not.toBeNull();

    // 3. Incomplete reconciliations: exhausted / manual review badge, block barrier, error
    const incompleteSection = document.getElementById('entra-queue-section-incomplete-reconciliations');
    expect(incompleteSection?.textContent).toContain('Casey Stuck');
    expect(incompleteSection?.textContent).toContain('Manual review required');
    expect(incompleteSection?.textContent).toContain('Client portal access reconciliation');
    expect(incompleteSection?.textContent).toContain('Waiting for source access revocation');
    expect(incompleteSection?.textContent).toContain('Destination portal role lookup failed');

    // 4. Ambiguous contact match still resolves cleanly without showing raw UUIDs in success banner
    fireEvent.change(
      screen.getByTestId(`contact-picker-entra-queue-existing-contact-${matchQueueId}`),
      { target: { value: contactAId } }
    );
    fireEvent.click(
      document.getElementById(`entra-queue-resolve-existing-${matchQueueId}`) as HTMLButtonElement
    );
    await waitFor(() => expect(resolveEntraQueueToExistingMock).toHaveBeenCalledTimes(1));
    expect(container.textContent).toContain('Linked Sam Duplicate to Sam Existing.');

    // Zero raw UUIDs anywhere in visible text
    expect(container.textContent).not.toMatch(UUID_PATTERN);
  });

  it('resets the category filter to all when dismissing the last item in a filtered category reveals the remaining open items', async () => {
    const conflictQueueId = '11111111-1111-4111-8111-111111111111';
    const matchQueueId = '44444444-4444-4444-8444-444444444444';
    const clientAId = '55555555-5555-4555-8555-555555555555';
    const clientBId = '66666666-6666-4666-8666-666666666666';

    const conflictItem = {
      queueItemId: conflictQueueId,
      managedTenantId: '99999999-9999-4999-8999-999999999999',
      clientId: null,
      clientName: null,
      directoryDisplayName: 'Shared Holding Directory',
      directoryPrimaryDomain: 'holding.test',
      entraTenantId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      entraObjectId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
      userPrincipalName: 'alice@holding.test',
      displayName: 'Alice Overlap',
      email: 'alice@holding.test',
      reason: 'ownership_conflict',
      competingOwners: [
        {
          mappingId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
          clientId: clientAId,
          clientName: 'Alpha Co',
          matchedCriteria: {
            legacyUnrestricted: false,
            groups: [{ id: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd', displayName: 'Alpha Staff' }],
            mailDomains: [],
            upnSuffixes: [],
            departments: [],
            companyNames: [],
          },
        },
        {
          mappingId: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee',
          clientId: clientBId,
          clientName: 'Beta LLC',
          matchedCriteria: {
            legacyUnrestricted: false,
            groups: [{ id: 'ffffffff-ffff-4fff-8fff-ffffffffffff', displayName: 'Beta Staff' }],
            mailDomains: [],
            upnSuffixes: [],
            departments: [],
            companyNames: [],
          },
        },
      ],
      candidateContacts: [],
      status: 'open',
      createdAt: '2026-12-24T00:00:00.000Z',
    };

    const matchItem = {
      queueItemId: matchQueueId,
      managedTenantId: '99999999-9999-4999-8999-999999999999',
      clientId: clientAId,
      clientName: 'Alpha Co',
      entraTenantId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      entraObjectId: '12345678-1234-4123-8123-1234567890ab',
      userPrincipalName: 'sam@alpha.test',
      displayName: 'Sam Duplicate',
      email: 'sam@alpha.test',
      reason: 'multiple_email_matches',
      candidateContacts: [],
      status: 'open',
      createdAt: '2026-12-24T00:00:00.000Z',
    };

    getEntraReconciliationQueueMock
      .mockResolvedValueOnce({
        success: true,
        data: { items: [conflictItem, matchItem], incompleteReconciliations: [] },
      })
      .mockResolvedValueOnce({
        success: true,
        data: { items: [conflictItem], incompleteReconciliations: [] },
      });
    dismissEntraQueueItemMock.mockResolvedValue({ success: true });
    getAllContactsMock.mockResolvedValue([]);

    render(<EntraReconciliationQueue />);
    await screen.findByText('Alice Overlap');

    // Filter to the single ambiguous contact match (2 active categories -> filter bar visible).
    fireEvent.click(document.getElementById('entra-queue-filter-matches') as HTMLButtonElement);
    expect(document.getElementById('entra-queue-section-ownership-conflicts')).toBeNull();
    expect(document.getElementById('entra-queue-section-ambiguous-matches')).not.toBeNull();

    // Dismissing the last match drops activeCategoryCount to 1 (filter bar disappears)
    // and must immediately reveal the remaining ownership conflict instead of a blank queue.
    fireEvent.click(
      document.getElementById(`entra-queue-dismiss-${matchQueueId}`) as HTMLButtonElement
    );

    await waitFor(() => expect(dismissEntraQueueItemMock).toHaveBeenCalledTimes(1));
    await waitFor(() => {
      expect(document.getElementById('entra-queue-section-ownership-conflicts')).not.toBeNull();
    });
    expect(screen.getByText('Alice Overlap')).toBeTruthy();
    expect(document.getElementById('entra-reconciliation-queue-filters')).toBeNull();
  });
});
