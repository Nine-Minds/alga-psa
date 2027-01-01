// @vitest-environment jsdom
import React from 'react';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { EntraTenantMappingTable } from '@ee/components/settings/integrations/EntraTenantMappingTable';
import { EntraClientsTab } from '@ee/components/settings/integrations/entra/EntraClientsTab';
import { EntraSharedDirectoryEditorDialog } from '@ee/components/settings/integrations/entra/EntraSharedDirectoryEditorDialog';
import { isEntraSharedDirectoryWritesEnabled } from '@ee/lib/integrations/entra/mapping/sharedDirectoryCapability';
import type { EntraConfirmedMapping } from '@alga-psa/integrations/actions';

const {
  getEntraMappingPreviewMock,
  confirmEntraMappingsMock,
  listEntraMappingGroupsMock,
  listEntraClientPortalRolesMock,
  runEntraPreflightMock,
  inspectEntraMappingAffectedLinksMock,
  unmapEntraTenantMock,
  remapEntraTenantMock,
  startEntraSyncMock,
  getEntraSyncRunDetailMock,
  getEntraSyncWorkerAvailabilityMock,
  getEntraManagedTenantUserFilterMock,
  updateEntraManagedTenantUserFilterMock,
  searchClientsMock,
} = vi.hoisted(() => ({
  getEntraMappingPreviewMock: vi.fn(),
  confirmEntraMappingsMock: vi.fn(),
  listEntraMappingGroupsMock: vi.fn(),
  listEntraClientPortalRolesMock: vi.fn(),
  runEntraPreflightMock: vi.fn(),
  inspectEntraMappingAffectedLinksMock: vi.fn(),
  unmapEntraTenantMock: vi.fn(),
  remapEntraTenantMock: vi.fn(),
  startEntraSyncMock: vi.fn(),
  getEntraSyncRunDetailMock: vi.fn(),
  getEntraSyncWorkerAvailabilityMock: vi.fn(),
  getEntraManagedTenantUserFilterMock: vi.fn(),
  updateEntraManagedTenantUserFilterMock: vi.fn(),
  searchClientsMock: vi.fn(),
}));

vi.mock('@alga-psa/ui/lib/i18n/client', async () => {
  const { createLocaleTranslationMock } = await import('../utils/localeTranslationMock');
  return createLocaleTranslationMock('msp/integrations');
});

vi.mock('@alga-psa/integrations/actions', () => ({
  getEntraMappingPreview: getEntraMappingPreviewMock,
  confirmEntraMappings: confirmEntraMappingsMock,
  listEntraMappingGroups: listEntraMappingGroupsMock,
  listEntraClientPortalRoles: listEntraClientPortalRolesMock,
  runEntraPreflight: runEntraPreflightMock,
  inspectEntraMappingAffectedLinks: inspectEntraMappingAffectedLinksMock,
  unmapEntraTenant: unmapEntraTenantMock,
  remapEntraTenant: remapEntraTenantMock,
  startEntraSync: startEntraSyncMock,
  getEntraSyncRunDetail: getEntraSyncRunDetailMock,
  getEntraSyncWorkerAvailability: getEntraSyncWorkerAvailabilityMock,
  getEntraManagedTenantUserFilter: getEntraManagedTenantUserFilterMock,
  updateEntraManagedTenantUserFilter: updateEntraManagedTenantUserFilterMock,
}));

vi.mock('@alga-psa/clients/actions/clientPickerActions', () => ({
  searchClientsForPicker: searchClientsMock,
}));

vi.mock('@alga-psa/ui/components/Dialog', () => ({
  Dialog: ({
    open,
    isOpen,
    id,
    title,
    footer,
    children,
  }: {
    open?: boolean;
    isOpen?: boolean;
    id?: string;
    title?: React.ReactNode;
    footer?: React.ReactNode;
    children?: React.ReactNode;
  }) =>
    open || isOpen ? (
      <div id={id} role="dialog" data-testid={id}>
        {title ? <h2>{title}</h2> : null}
        <div>{children}</div>
        {footer ? <div data-testid={`${id}-footer`}>{footer}</div> : null}
      </div>
    ) : null,
  DialogContent: ({ children }: { children?: React.ReactNode }) => <div>{children}</div>,
  DialogDescription: ({ children }: { children?: React.ReactNode }) => <p>{children}</p>,
  DialogFooter: ({ children }: { children?: React.ReactNode }) => <div>{children}</div>,
}));

vi.mock('@alga-psa/ui/components/CustomSelect', () => ({
  __esModule: true,
  default: ({
    id,
    options = [],
    value,
    onValueChange,
    placeholder,
    disabled,
  }: {
    id?: string;
    options?: Array<{ value: string; label: string }>;
    value?: string;
    onValueChange?: (value: string) => void;
    placeholder?: string;
    disabled?: boolean;
  }) => (
    <select
      id={id}
      data-testid={id}
      value={value || ''}
      disabled={disabled}
      onChange={(event) => onValueChange?.(event.target.value)}
    >
      {placeholder ? <option value="">{placeholder}</option> : null}
      {options.map((opt) => (
        <option key={opt.value} value={opt.value}>
          {opt.label}
        </option>
      ))}
    </select>
  ),
}));

let fixtureClients: Array<{ client_id: string; client_name: string }> = [];

vi.mock('@alga-psa/ui/components/ClientPicker', () => ({
  __esModule: true,
  ClientPicker: ({
    id,
    selectedClientId,
    onSelect,
    disabled,
    disabledClientIds,
    placeholder,
  }: {
    id: string;
    selectedClientId?: string | null;
    onSelect: (value: string | null) => void;
    disabled?: boolean;
    disabledClientIds?: Set<string>;
    placeholder?: string;
  }) => (
    <select
      id={id}
      data-testid={id}
      value={selectedClientId || ''}
      disabled={disabled}
      onChange={(event) => onSelect(event.target.value || null)}
    >
      <option value="">{placeholder ?? 'Select client...'}</option>
      {fixtureClients.map((client) => (
        <option
          key={client.client_id}
          value={client.client_id}
          disabled={disabledClientIds?.has(client.client_id)}
        >
          {client.client_name}
        </option>
      ))}
    </select>
  ),
}));

const UUID_MT_SHARED = '11111111-1111-4111-8111-111111111111';
const UUID_ENTRA_SHARED = '22222222-2222-4222-8222-222222222222';
const UUID_CLIENT_A = '33333333-3333-4333-8333-333333333331';
const UUID_CLIENT_B = '33333333-3333-4333-8333-333333333332';
const UUID_CLIENT_C = '33333333-3333-4333-8333-333333333333';
const UUID_CLIENT_D = '33333333-3333-4333-8333-333333333334';
const UUID_CLIENT_E = '33333333-3333-4333-8333-333333333335';
const UUID_MAP_A = '44444444-4444-4444-8444-444444444441';
const UUID_MAP_B = '44444444-4444-4444-8444-444444444442';
const UUID_MAP_C = '44444444-4444-4444-8444-444444444443';
const UUID_MAP_D = '44444444-4444-4444-8444-444444444444';
const UUID_GRP_SEC_ALPHA = '55555555-5555-4555-8555-555555555551';
const UUID_GRP_M365_GAMMA = '55555555-5555-4555-8555-555555555552';
const UUID_GRP_PORTAL_ALPHA = '55555555-5555-4555-8555-555555555553';

const ALL_RAW_UUIDS = [
  UUID_MT_SHARED,
  UUID_ENTRA_SHARED,
  UUID_CLIENT_A,
  UUID_CLIENT_B,
  UUID_CLIENT_C,
  UUID_CLIENT_D,
  UUID_CLIENT_E,
  UUID_MAP_A,
  UUID_MAP_B,
  UUID_MAP_C,
  UUID_MAP_D,
  UUID_GRP_SEC_ALPHA,
  UUID_GRP_M365_GAMMA,
  UUID_GRP_PORTAL_ALPHA,
];

function assertNoRawUuidsVisible(container: HTMLElement) {
  const visibleText = container.textContent || '';
  for (const uuid of ALL_RAW_UUIDS) {
    expect(visibleText).not.toContain(uuid);
  }
}

describe('S16 Shared Entra Directory Multi-Client Editor & Lifecycle UI (F040, F043, T008)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    fixtureClients = [
      { client_id: UUID_CLIENT_A, client_name: 'Alpha Corp' },
      { client_id: UUID_CLIENT_B, client_name: 'Beta LLC' },
      { client_id: UUID_CLIENT_C, client_name: 'Gamma Inc' },
      { client_id: UUID_CLIENT_D, client_name: 'Delta Co' },
      { client_id: UUID_CLIENT_E, client_name: 'Epsilon Holdings' },
    ];
    searchClientsMock.mockResolvedValue({ clients: fixtureClients, total: fixtureClients.length });
    listEntraMappingGroupsMock.mockImplementation(async ({ scope }: { scope?: string }) => {
      if (scope === 'partition') {
        return {
          success: true,
          data: {
            groups: [
              { id: UUID_GRP_SEC_ALPHA, displayName: 'Alpha Staff Security', kind: 'security' },
              { id: UUID_GRP_M365_GAMMA, displayName: 'Gamma M365 Team', kind: 'microsoft365' },
            ],
          },
        };
      }
      return {
        success: true,
        data: {
          groups: [
            { id: UUID_GRP_PORTAL_ALPHA, displayName: 'Alpha Portal Access', kind: 'security' },
          ],
        },
      };
    });
    listEntraClientPortalRolesMock.mockResolvedValue({
      success: true,
      data: {
        roles: [
          { roleId: 'r-1', roleName: 'User' },
          { roleId: 'r-2', roleName: 'Approver' },
        ],
      },
    });
    getEntraManagedTenantUserFilterMock.mockResolvedValue({
      success: true,
      data: {
        defaults: {
          version: 1,
          memberUsersOnly: false,
          licensedUsersOnly: false,
          includeGroupIds: [],
          excludeGroupIds: [],
          exclusionPatterns: [],
          deactivateExcludedContacts: false,
        },
        override: null,
        effective: {
          version: 1,
          memberUsersOnly: false,
          licensedUsersOnly: false,
          includeGroupIds: [],
          excludeGroupIds: [],
          exclusionPatterns: [],
          deactivateExcludedContacts: false,
        },
      },
    });
    startEntraSyncMock.mockResolvedValue({
      success: true,
      data: { accepted: true, runId: 'run-1', workflowId: 'wf-1' },
    });
    getEntraSyncRunDetailMock.mockResolvedValue({
      success: true,
      data: { run: { status: 'completed' }, tenantResults: [] },
    });
    getEntraSyncWorkerAvailabilityMock.mockResolvedValue({
      success: true,
      data: { workerEvidence: 'available', taskQueue: 'tenant-workflows' },
    });
  });

  it('dark posture: renders zero shared-directory controls when sharedDirectoryWrites is false, and renders zero raw UUIDs', async () => {
    getEntraMappingPreviewMock.mockResolvedValue({
      success: true,
      data: {
        autoMatched: [
          {
            managedTenantId: UUID_MT_SHARED,
            entraTenantId: UUID_ENTRA_SHARED,
            displayName: 'Contoso Shared Directory',
            primaryDomain: 'shared.contoso.test',
            sourceUserCount: 40,
            mappingState: 'mapped',
            mappedClientId: UUID_CLIENT_A,
            existingMapping: {
              mappingId: UUID_MAP_A,
              clientId: UUID_CLIENT_A,
              clientName: 'Alpha Corp',
              mappingState: 'mapped',
              clientPortalEntraProvisioningMode: 'built_in',
              clientPortalEntitlementGroupId: UUID_GRP_PORTAL_ALPHA,
            },
            match: {
              clientId: UUID_CLIENT_A,
              clientName: 'Alpha Corp',
              confidenceScore: 1,
              reason: 'exact_domain',
            },
          },
        ],
        fuzzyCandidates: [],
        unmatched: [],
      },
    });

    const { container } = render(<EntraTenantMappingTable sharedDirectoryWrites={false} />);
    await screen.findByText('Contoso Shared Directory');

    expect(document.getElementById(`entra-manage-clients-${UUID_MT_SHARED}`)).toBeNull();
    expect(document.getElementById('entra-shared-directory-editor-dialog')).toBeNull();
    assertNoRawUuidsVisible(container);
  });

  it('T008: maps four clients under one shared directory with groups, domains, UPNs, narrowing, explicit false exclusion, and distinct portal policies; previews, corrects overlap, saves via S13, reloads, and shows zero raw UUIDs', async () => {
    const initialPreview = {
      success: true,
      data: {
        autoMatched: [],
        fuzzyCandidates: [],
        unmatched: [
          {
            managedTenantId: UUID_MT_SHARED,
            entraTenantId: UUID_ENTRA_SHARED,
            displayName: 'Contoso Shared Directory',
            primaryDomain: 'shared.contoso.test',
            sourceUserCount: 42,
            existingMappings: [],
          },
        ],
      },
    };
    const reloadedPreview = {
      success: true,
      data: {
        autoMatched: [],
        fuzzyCandidates: [],
        unmatched: [
          {
            managedTenantId: UUID_MT_SHARED,
            entraTenantId: UUID_ENTRA_SHARED,
            displayName: 'Contoso Shared Directory',
            primaryDomain: 'shared.contoso.test',
            sourceUserCount: 42,
            mappingState: 'mapped',
            mappedClientId: UUID_CLIENT_A,
            existingMappings: [
              {
                mappingId: UUID_MAP_A,
                clientId: UUID_CLIENT_A,
                clientName: 'Alpha Corp',
                mappingState: 'mapped',
                revision: 1,
                partitionCriteria: {
                  version: 1,
                  groupIds: [UUID_GRP_SEC_ALPHA],
                  emailDomains: ['alpha.example'],
                  upnSuffixes: [],
                  departments: [],
                  companyNames: [],
                },
                deactivateExcludedContacts: false,
                clientPortalEntraProvisioningMode: 'built_in',
                clientPortalEntitlementGroupId: UUID_GRP_PORTAL_ALPHA,
                clientPortalEntitlementMembershipMode: 'direct',
                clientPortalDefaultRoleName: 'Approver',
              },
              {
                mappingId: UUID_MAP_B,
                clientId: UUID_CLIENT_B,
                clientName: 'Beta LLC',
                mappingState: 'mapped',
                revision: 1,
                partitionCriteria: {
                  version: 1,
                  groupIds: [],
                  emailDomains: [],
                  upnSuffixes: ['beta.upn.example'],
                  departments: [],
                  companyNames: [],
                },
                deactivateExcludedContacts: true,
                clientPortalEntraProvisioningMode: 'disabled',
              },
              {
                mappingId: UUID_MAP_C,
                clientId: UUID_CLIENT_C,
                clientName: 'Gamma Inc',
                mappingState: 'mapped',
                revision: 1,
                partitionCriteria: {
                  version: 1,
                  groupIds: [UUID_GRP_M365_GAMMA],
                  emailDomains: [],
                  upnSuffixes: [],
                  departments: [],
                  companyNames: [],
                },
                deactivateExcludedContacts: null,
                clientPortalEntraProvisioningMode: 'workflow_managed',
                clientPortalWorkflowTarget: 'wf-gamma-portal',
              },
              {
                mappingId: UUID_MAP_D,
                clientId: UUID_CLIENT_D,
                clientName: 'Delta Co',
                mappingState: 'mapped',
                revision: 1,
                partitionCriteria: {
                  version: 1,
                  groupIds: [],
                  emailDomains: ['delta.example'],
                  upnSuffixes: [],
                  departments: ['Finance'],
                  companyNames: ['Delta Division'],
                },
                deactivateExcludedContacts: null,
                clientPortalEntraProvisioningMode: 'inherit',
              },
            ],
          },
        ],
      },
    };

    getEntraMappingPreviewMock
      .mockResolvedValueOnce(initialPreview)
      .mockResolvedValueOnce(reloadedPreview);

    runEntraPreflightMock
      .mockResolvedValueOnce({
        success: true,
        data: {
          runId: 'preflight-1',
          managedTenantId: UUID_MT_SHARED,
          clientId: UUID_CLIENT_A,
          checkedAt: '2026-12-25T12:00:00.000Z',
          totalIdentities: 10,
          counters: { created: 8, linked: 0, updated: 0, ambiguous: 2, inactivated: 0 },
          buckets: [
            {
              bucket: 'needs_decision',
              count: 2,
              samples: [
                {
                  displayName: 'Overlap User',
                  email: 'overlap@alpha.example',
                  userPrincipalName: 'overlap@alpha.example',
                  reason: 'Matches multiple client rules',
                },
              ],
            },
          ],
        },
      })
      .mockResolvedValueOnce({
        success: true,
        data: {
          runId: 'preflight-2',
          managedTenantId: UUID_MT_SHARED,
          clientId: UUID_CLIENT_A,
          checkedAt: '2026-12-25T12:01:00.000Z',
          totalIdentities: 10,
          counters: { created: 10, linked: 0, updated: 0, ambiguous: 0, inactivated: 0 },
          buckets: [{ bucket: 'create', count: 10, samples: [] }],
        },
      });

    confirmEntraMappingsMock.mockResolvedValue({
      success: true,
      data: { confirmedMappings: 4 },
    });

    const onPersistedMappingChange = vi.fn();
    const { container } = render(
      <EntraTenantMappingTable
        sharedDirectoryWrites={true}
        onPersistedMappingChange={onPersistedMappingChange}
      />
    );

    await screen.findByText('Contoso Shared Directory');

    // Open shared directory editor
    fireEvent.click(document.getElementById(`entra-manage-clients-${UUID_MT_SHARED}`)!);
    await screen.findByTestId('entra-shared-directory-editor-dialog');

    // Wait for groups and roles metadata to finish loading
    await waitFor(() => {
      expect(listEntraMappingGroupsMock).toHaveBeenCalledWith({
        managedTenantId: UUID_MT_SHARED,
        scope: 'partition',
      });
      expect(listEntraMappingGroupsMock).toHaveBeenCalledWith({
        managedTenantId: UUID_MT_SHARED,
        scope: 'entitlement',
      });
      expect(listEntraClientPortalRolesMock).toHaveBeenCalled();
    });

    // Add 3 more rows so we have 4 client rows total
    const addClientBtn = document.getElementById('entra-shared-editor-add-client')!;
    fireEvent.click(addClientBtn);
    fireEvent.click(addClientBtn);
    fireEvent.click(addClientBtn);

    const rowCards = Array.from(
      document.querySelectorAll('[id^="entra-shared-row-card-"]')
    ) as HTMLElement[];
    expect(rowCards).toHaveLength(4);
    const rowKeys = rowCards.map((card) => card.id.replace('entra-shared-row-card-', ''));

    // Row 1: Alpha Corp — security group + email domain + explicit false exclusion + built_in portal policy
    fireEvent.change(document.getElementById(`entra-shared-row-client-${rowKeys[0]}`)!, {
      target: { value: UUID_CLIENT_A },
    });
    fireEvent.change(document.getElementById(`entra-shared-row-add-group-${rowKeys[0]}`)!, {
      target: { value: UUID_GRP_SEC_ALPHA },
    });
    // Verify group displays readable displayName, NOT raw UUID
    expect(screen.getByText('Alpha Staff Security')).toBeTruthy();
    fireEvent.change(
      document.getElementById(`entra-shared-row-email-domain-${rowKeys[0]}-input`)!,
      { target: { value: 'alpha.example' } }
    );
    fireEvent.click(document.getElementById(`entra-shared-row-email-domain-${rowKeys[0]}-add`)!);
    fireEvent.change(
      document.getElementById(`entra-shared-row-deactivate-excluded-${rowKeys[0]}`)!,
      { target: { value: 'keep_active' } }
    );
    fireEvent.change(document.getElementById(`entra-shared-row-portal-mode-${rowKeys[0]}`)!, {
      target: { value: 'built_in' },
    });
    fireEvent.change(document.getElementById(`entra-shared-row-portal-group-${rowKeys[0]}`)!, {
      target: { value: UUID_GRP_PORTAL_ALPHA },
    });
    fireEvent.change(
      document.getElementById(`entra-shared-row-portal-membership-${rowKeys[0]}`)!,
      { target: { value: 'direct' } }
    );
    fireEvent.change(document.getElementById(`entra-shared-row-portal-role-${rowKeys[0]}`)!, {
      target: { value: 'Approver' },
    });

    // Row 2: Beta LLC — UPN suffix + deactivate excluded + portal disabled
    fireEvent.change(document.getElementById(`entra-shared-row-client-${rowKeys[1]}`)!, {
      target: { value: UUID_CLIENT_B },
    });
    fireEvent.change(
      document.getElementById(`entra-shared-row-upn-suffix-${rowKeys[1]}-input`)!,
      { target: { value: 'beta.upn.example' } }
    );
    fireEvent.click(document.getElementById(`entra-shared-row-upn-suffix-${rowKeys[1]}-add`)!);
    fireEvent.change(
      document.getElementById(`entra-shared-row-deactivate-excluded-${rowKeys[1]}`)!,
      { target: { value: 'deactivate' } }
    );
    fireEvent.change(document.getElementById(`entra-shared-row-portal-mode-${rowKeys[1]}`)!, {
      target: { value: 'disabled' },
    });

    // Row 3: Gamma Inc — M365 group + workflow_managed portal policy
    fireEvent.change(document.getElementById(`entra-shared-row-client-${rowKeys[2]}`)!, {
      target: { value: UUID_CLIENT_C },
    });
    fireEvent.change(document.getElementById(`entra-shared-row-add-group-${rowKeys[2]}`)!, {
      target: { value: UUID_GRP_M365_GAMMA },
    });
    expect(screen.getByText('Gamma M365 Team')).toBeTruthy();
    fireEvent.change(document.getElementById(`entra-shared-row-portal-mode-${rowKeys[2]}`)!, {
      target: { value: 'workflow_managed' },
    });
    fireEvent.change(
      document.getElementById(`entra-shared-row-portal-workflow-${rowKeys[2]}`)!,
      { target: { value: 'wf-gamma-portal' } }
    );

    // Row 4: Delta Co — email domain (initially overlapping alpha.example too!) + company & department narrowing
    fireEvent.change(document.getElementById(`entra-shared-row-client-${rowKeys[3]}`)!, {
      target: { value: UUID_CLIENT_D },
    });
    fireEvent.change(
      document.getElementById(`entra-shared-row-email-domain-${rowKeys[3]}-input`)!,
      { target: { value: 'alpha.example' } }
    );
    fireEvent.click(document.getElementById(`entra-shared-row-email-domain-${rowKeys[3]}-add`)!);
    fireEvent.change(
      document.getElementById(`entra-shared-row-email-domain-${rowKeys[3]}-input`)!,
      { target: { value: 'delta.example' } }
    );
    fireEvent.click(document.getElementById(`entra-shared-row-email-domain-${rowKeys[3]}-add`)!);
    fireEvent.change(
      document.getElementById(`entra-shared-row-company-${rowKeys[3]}-input`)!,
      { target: { value: 'Delta Division' } }
    );
    fireEvent.click(document.getElementById(`entra-shared-row-company-${rowKeys[3]}-add`)!);
    fireEvent.change(
      document.getElementById(`entra-shared-row-department-${rowKeys[3]}-input`)!,
      { target: { value: 'Finance' } }
    );
    fireEvent.click(document.getElementById(`entra-shared-row-department-${rowKeys[3]}-add`)!);

    // Preview #1 — sees overlap in preflight report
    fireEvent.click(document.getElementById('entra-shared-editor-preview')!);
    await waitFor(() => expect(runEntraPreflightMock).toHaveBeenCalledTimes(1));
    expect(runEntraPreflightMock.mock.calls[0][0].proposedMappings).toHaveLength(4);
    await waitFor(() =>
      expect(document.getElementById('entra-preflight-report')).not.toBeNull()
    );

    // Correct overlap on Row 4 by removing 'alpha.example'
    fireEvent.click(
      document.getElementById(`entra-shared-row-email-domain-${rowKeys[3]}-remove-0`)!
    );
    expect(document.getElementById('entra-shared-editor-preview-stale')).not.toBeNull();

    // Preview #2 — clean
    fireEvent.click(document.getElementById('entra-shared-editor-preview')!);
    await waitFor(() => expect(runEntraPreflightMock).toHaveBeenCalledTimes(2));

    // Verify ZERO raw UUIDs in the open editor!
    assertNoRawUuidsVisible(container);

    // Save directory mappings via S13 confirmEntraMappings
    fireEvent.click(document.getElementById('entra-shared-editor-save')!);
    await waitFor(() => expect(confirmEntraMappingsMock).toHaveBeenCalledTimes(1));

    const savePayload = confirmEntraMappingsMock.mock.calls[0][0];
    expect(savePayload.mappings).toHaveLength(4);
    expect(savePayload.mappings[0]).toMatchObject({
      managedTenantId: UUID_MT_SHARED,
      clientId: UUID_CLIENT_A,
      mappingState: 'mapped',
      deactivateExcludedContacts: false,
      partitionCriteria: {
        version: 1,
        groupIds: [UUID_GRP_SEC_ALPHA],
        emailDomains: ['alpha.example'],
      },
      clientPortalEntraProvisioningMode: 'built_in',
      clientPortalEntitlementGroupId: UUID_GRP_PORTAL_ALPHA,
      clientPortalEntitlementMembershipMode: 'direct',
      clientPortalDefaultRoleName: 'Approver',
    });
    expect(savePayload.mappings[3]).toMatchObject({
      clientId: UUID_CLIENT_D,
      partitionCriteria: {
        version: 1,
        emailDomains: ['delta.example'],
        companyNames: ['Delta Division'],
        departments: ['Finance'],
      },
    });

    // Reloaded table displays all 4 readable client badges and zero raw UUIDs
    await waitFor(() => {
      const summary = document.getElementById(`entra-shared-clients-summary-${UUID_MT_SHARED}`);
      expect(summary?.textContent).toContain('Alpha Corp');
      expect(summary?.textContent).toContain('Beta LLC');
      expect(summary?.textContent).toContain('Gamma Inc');
      expect(summary?.textContent).toContain('Delta Co');
    });
    expect(onPersistedMappingChange).toHaveBeenCalled();
    assertNoRawUuidsVisible(container);
  });

  it('EntraClientsTab: isolates sibling rows sharing one managedTenantId and drives S14 unmap & remap confirmation dialogs', async () => {
    const sharedRows: EntraConfirmedMapping[] = [
      {
        mappingId: UUID_MAP_A,
        managedTenantId: UUID_MT_SHARED,
        entraTenantId: UUID_ENTRA_SHARED,
        clientId: UUID_CLIENT_A,
        clientName: 'Alpha Corp',
        displayName: 'Contoso Shared Directory',
        primaryDomain: 'shared.contoso.test',
        revision: 3,
        partitionCriteria: {
          version: 1,
          groupIds: [UUID_GRP_SEC_ALPHA],
          emailDomains: ['alpha.example'],
          upnSuffixes: [],
          departments: [],
          companyNames: [],
        },
        sourceUserCount: 20,
        userCount: 12,
        userCountSource: 'sync',
        userCountObservedAt: '2026-12-25T10:00:00.000Z',
        lastSyncedAt: '2026-12-25T10:00:00.000Z',
        lastRunStatus: 'completed',
      },
      {
        mappingId: UUID_MAP_B,
        managedTenantId: UUID_MT_SHARED,
        entraTenantId: UUID_ENTRA_SHARED,
        clientId: UUID_CLIENT_B,
        clientName: 'Beta LLC',
        displayName: 'Contoso Shared Directory',
        primaryDomain: 'shared.contoso.test',
        revision: 2,
        partitionCriteria: {
          version: 1,
          groupIds: [],
          emailDomains: [],
          upnSuffixes: ['beta.upn.example'],
          departments: ['Ops'],
          companyNames: [],
        },
        sourceUserCount: 20,
        userCount: 8,
        userCountSource: 'sync',
        userCountObservedAt: '2026-12-25T10:00:00.000Z',
        lastSyncedAt: '2026-12-25T10:00:00.000Z',
        lastRunStatus: 'completed',
      },
    ];

    runEntraPreflightMock.mockResolvedValue({
      success: true,
      data: {
        runId: 'pf-sibling-a',
        managedTenantId: UUID_MT_SHARED,
        clientId: UUID_CLIENT_A,
        checkedAt: '2026-12-25T12:00:00.000Z',
        totalIdentities: 12,
        counters: { created: 1, linked: 11, updated: 0, ambiguous: 0, inactivated: 0 },
        buckets: [{ bucket: 'create', count: 1, samples: [] }],
      },
    });
    inspectEntraMappingAffectedLinksMock.mockResolvedValue({
      success: true,
      data: {
        mappingId: UUID_MAP_A,
        managedTenantId: UUID_MT_SHARED,
        clientId: UUID_CLIENT_A,
        entraTenantId: UUID_ENTRA_SHARED,
        affectedLinkCount: 1,
        affectedLinks: [
          {
            linkId: 'link-1',
            contactNameId: 'contact-1',
            clientId: UUID_CLIENT_A,
            entraTenantId: UUID_ENTRA_SHARED,
            entraObjectId: 'obj-1',
            fullName: 'Alice Alpha',
            email: 'alice@alpha.example',
            linkStatus: 'active',
          },
        ],
      },
    });
    unmapEntraTenantMock.mockResolvedValue({ success: true, data: { status: 'unmapped' } });
    remapEntraTenantMock.mockResolvedValueOnce({
      success: false,
      error: 'Ambiguous transfer destination.',
      code: 'REMAP_TRANSFER_AMBIGUOUS_DESTINATION',
      data: {
        ambiguousLinks: [
          {
            linkId: 'link-1',
            contactNameId: 'contact-1',
            entraObjectId: 'obj-1',
            fullName: 'Alice Alpha',
            email: 'alice@alpha.example',
            candidates: [
              {
                contactNameId: 'cand-1',
                fullName: 'Alice Duplicate',
                email: 'alice@alpha.example',
                isInactive: false,
              },
            ],
          },
        ],
      },
    });

    const onChanged = vi.fn();
    const { container } = render(
      <EntraClientsTab
        mappings={sharedRows}
        loading={false}
        sharedDirectoryWrites={true}
        onChanged={onChanged}
      />
    );

    const keyA = `${UUID_MT_SHARED}-${UUID_MAP_A}`;
    const keyB = `${UUID_MT_SHARED}-${UUID_MAP_B}`;
    expect(document.getElementById(`entra-client-preview-${keyA}`)).not.toBeNull();
    expect(document.getElementById(`entra-client-preview-${keyB}`)).not.toBeNull();
    expect(document.getElementById(`entra-client-remap-${keyA}`)).not.toBeNull();
    expect(document.getElementById(`entra-client-remap-${keyB}`)).not.toBeNull();
    assertNoRawUuidsVisible(container);

    // Preview Row A passes scoped clientId
    fireEvent.click(document.getElementById(`entra-client-preview-${keyA}`)!);
    await waitFor(() =>
      expect(runEntraPreflightMock).toHaveBeenCalledWith({
        managedTenantId: UUID_MT_SHARED,
        clientId: UUID_CLIENT_A,
      })
    );

    // Sync Row B passes mappingId + clientId
    fireEvent.click(document.getElementById(`entra-client-sync-${keyB}`)!);
    await waitFor(() =>
      expect(startEntraSyncMock).toHaveBeenCalledWith({
        scope: 'single-client',
        clientId: UUID_CLIENT_B,
        managedTenantId: UUID_MT_SHARED,
        mappingId: UUID_MAP_B,
      })
    );

    // S14 Unmap dialog requires explicit reconciliation when affectedLinkCount > 0
    fireEvent.click(document.getElementById(`entra-client-unlink-${keyA}`)!);
    await screen.findByText('Alice Alpha');
    const confirmUnmapBtn = document.getElementById(
      'entra-unmap-dialog-confirm'
    ) as HTMLButtonElement;
    expect(confirmUnmapBtn.disabled).toBe(true);
    fireEvent.click(
      document.getElementById('entra-unmap-strategy-deactivate_links_and_contacts')!
    );
    expect(confirmUnmapBtn.disabled).toBe(false);
    fireEvent.click(confirmUnmapBtn);
    await waitFor(() =>
      expect(unmapEntraTenantMock).toHaveBeenCalledWith({
        mappingId: UUID_MAP_A,
        managedTenantId: UUID_MT_SHARED,
        expectedRevision: 3,
        linkReconciliation: 'deactivate_links_and_contacts',
      })
    );

    // S14 Remap dialog inspects affected links, blocks sibling client, and displays ambiguous transfer conflict cleanly
    fireEvent.click(document.getElementById(`entra-client-remap-${keyA}`)!);
    await screen.findByTestId('entra-mapping-remap-dialog');
    const targetPicker = document.getElementById(
      'entra-remap-target-client-picker'
    ) as HTMLSelectElement;
    // Sibling Beta LLC and current Alpha Corp are disabled in picker
    expect(
      (targetPicker.querySelector(`option[value="${UUID_CLIENT_A}"]`) as HTMLOptionElement)
        .disabled
    ).toBe(true);
    expect(
      (targetPicker.querySelector(`option[value="${UUID_CLIENT_B}"]`) as HTMLOptionElement)
        .disabled
    ).toBe(true);
    fireEvent.change(targetPicker, { target: { value: UUID_CLIENT_E } });
    fireEvent.click(document.getElementById('entra-remap-strategy-transfer_to_target')!);
    fireEvent.click(document.getElementById('entra-remap-dialog-confirm')!);

    await waitFor(() =>
      expect(document.getElementById('entra-remap-ambiguous-conflicts')?.textContent).toContain(
        'Alice Duplicate'
      )
    );
    assertNoRawUuidsVisible(container);
  });

  it('stale-revision reload refreshes editor rows without closing the editor or flashing saved feedback', async () => {
    const stalePreview = {
      success: true,
      data: {
        autoMatched: [],
        fuzzyCandidates: [],
        unmatched: [
          {
            managedTenantId: UUID_MT_SHARED,
            entraTenantId: UUID_ENTRA_SHARED,
            displayName: 'Contoso Shared Directory',
            primaryDomain: 'shared.contoso.test',
            sourceUserCount: 20,
            mappingState: 'mapped',
            mappedClientId: UUID_CLIENT_A,
            existingMappings: [
              {
                mappingId: UUID_MAP_A,
                clientId: UUID_CLIENT_A,
                clientName: 'Alpha Corp',
                mappingState: 'mapped',
                revision: 1,
                partitionCriteria: {
                  version: 1,
                  groupIds: [],
                  emailDomains: ['alpha.example'],
                  upnSuffixes: [],
                  departments: [],
                  companyNames: [],
                },
                clientPortalEntraProvisioningMode: 'inherit',
              },
              {
                mappingId: UUID_MAP_B,
                clientId: UUID_CLIENT_B,
                clientName: 'Beta LLC',
                mappingState: 'mapped',
                revision: 1,
                partitionCriteria: {
                  version: 1,
                  groupIds: [],
                  emailDomains: ['beta.example'],
                  upnSuffixes: [],
                  departments: [],
                  companyNames: [],
                },
                clientPortalEntraProvisioningMode: 'inherit',
              },
            ],
          },
        ],
      },
    };

    const refreshedPreview = {
      success: true,
      data: {
        autoMatched: [],
        fuzzyCandidates: [],
        unmatched: [
          {
            managedTenantId: UUID_MT_SHARED,
            entraTenantId: UUID_ENTRA_SHARED,
            displayName: 'Contoso Shared Directory',
            primaryDomain: 'shared.contoso.test',
            sourceUserCount: 20,
            mappingState: 'mapped',
            mappedClientId: UUID_CLIENT_A,
            existingMappings: [
              {
                mappingId: UUID_MAP_A,
                clientId: UUID_CLIENT_A,
                clientName: 'Alpha Corp',
                mappingState: 'mapped',
                revision: 2,
                partitionCriteria: {
                  version: 1,
                  groupIds: [],
                  emailDomains: ['alpha-latest.example'],
                  upnSuffixes: [],
                  departments: [],
                  companyNames: [],
                },
                clientPortalEntraProvisioningMode: 'inherit',
              },
              {
                mappingId: UUID_MAP_B,
                clientId: UUID_CLIENT_B,
                clientName: 'Beta LLC',
                mappingState: 'mapped',
                revision: 2,
                partitionCriteria: {
                  version: 1,
                  groupIds: [],
                  emailDomains: ['beta.example'],
                  upnSuffixes: [],
                  departments: [],
                  companyNames: [],
                },
                clientPortalEntraProvisioningMode: 'inherit',
              },
            ],
          },
        ],
      },
    };

    getEntraMappingPreviewMock
      .mockResolvedValueOnce(stalePreview)
      .mockResolvedValueOnce(refreshedPreview);

    runEntraPreflightMock.mockResolvedValueOnce({
      success: true,
      data: {
        runId: 'pf-stale',
        managedTenantId: UUID_MT_SHARED,
        clientId: UUID_CLIENT_A,
        checkedAt: '2026-12-25T12:00:00.000Z',
        totalIdentities: 2,
        counters: { created: 2, linked: 0, updated: 0, ambiguous: 0, inactivated: 0 },
        buckets: [{ bucket: 'create', count: 2, samples: [] }],
      },
    });

    confirmEntraMappingsMock.mockResolvedValueOnce({
      error: 'Mappings were updated by another administrator.',
      code: 'STALE_REVISION',
    });

    const onPersistedMappingChange = vi.fn();
    const { container } = render(
      <EntraTenantMappingTable
        sharedDirectoryWrites={true}
        onPersistedMappingChange={onPersistedMappingChange}
      />
    );

    await screen.findByText('Contoso Shared Directory');
    fireEvent.click(document.getElementById(`entra-manage-clients-${UUID_MT_SHARED}`)!);
    await screen.findByTestId('entra-shared-directory-editor-dialog');

    // Run a preview first so we verify Reload latest clears stale preview state too
    fireEvent.click(document.getElementById('entra-shared-editor-preview')!);
    await waitFor(() =>
      expect(document.getElementById('entra-shared-editor-preview-report')).not.toBeNull()
    );

    // Attempt save -> STALE_REVISION conflict
    fireEvent.click(document.getElementById('entra-shared-editor-save')!);
    await waitFor(() =>
      expect(document.getElementById('entra-shared-editor-reload')).not.toBeNull()
    );
    expect(document.getElementById('entra-shared-editor-error')?.textContent).toContain(
      'another administrator'
    );

    // Click Reload latest -> refreshes rows in-place, stays open, clears error & preview, does NOT claim saved
    fireEvent.click(document.getElementById('entra-shared-editor-reload')!);

    await waitFor(() => {
      expect(getEntraMappingPreviewMock).toHaveBeenCalledTimes(2);
      expect(screen.getByText('alpha-latest.example')).toBeTruthy();
    });
    expect(document.getElementById('entra-shared-directory-editor-dialog')).not.toBeNull();
    expect(document.getElementById('entra-shared-editor-error')).toBeNull();
    expect(document.getElementById('entra-shared-editor-reload')).toBeNull();
    expect(document.getElementById('entra-shared-editor-preview-report')).toBeNull();
    expect(container.textContent).not.toContain('Shared directory client mappings saved.');
    expect(onPersistedMappingChange).not.toHaveBeenCalled();
  });

  it('unmapping a persisted row from inside EntraSharedDirectoryEditorDialog nests the unmap dialog and refreshes rows cleanly without saved feedback', async () => {
    const initialTwoRows = {
      success: true,
      data: {
        autoMatched: [],
        fuzzyCandidates: [],
        unmatched: [
          {
            managedTenantId: UUID_MT_SHARED,
            entraTenantId: UUID_ENTRA_SHARED,
            displayName: 'Contoso Shared Directory',
            primaryDomain: 'shared.contoso.test',
            sourceUserCount: 20,
            mappingState: 'mapped',
            mappedClientId: UUID_CLIENT_A,
            existingMappings: [
              {
                mappingId: UUID_MAP_A,
                clientId: UUID_CLIENT_A,
                clientName: 'Alpha Corp',
                mappingState: 'mapped',
                revision: 3,
                partitionCriteria: {
                  version: 1,
                  groupIds: [],
                  emailDomains: ['alpha.example'],
                  upnSuffixes: [],
                  departments: [],
                  companyNames: [],
                },
                clientPortalEntraProvisioningMode: 'inherit',
              },
              {
                mappingId: UUID_MAP_B,
                clientId: UUID_CLIENT_B,
                clientName: 'Beta LLC',
                mappingState: 'mapped',
                revision: 3,
                partitionCriteria: {
                  version: 1,
                  groupIds: [],
                  emailDomains: ['beta.example'],
                  upnSuffixes: [],
                  departments: [],
                  companyNames: [],
                },
                clientPortalEntraProvisioningMode: 'inherit',
              },
            ],
          },
        ],
      },
    };
    const afterUnmapOneRow = {
      success: true,
      data: {
        autoMatched: [],
        fuzzyCandidates: [],
        unmatched: [
          {
            managedTenantId: UUID_MT_SHARED,
            entraTenantId: UUID_ENTRA_SHARED,
            displayName: 'Contoso Shared Directory',
            primaryDomain: 'shared.contoso.test',
            sourceUserCount: 20,
            mappingState: 'mapped',
            mappedClientId: UUID_CLIENT_B,
            existingMappings: [
              {
                mappingId: UUID_MAP_B,
                clientId: UUID_CLIENT_B,
                clientName: 'Beta LLC',
                mappingState: 'mapped',
                revision: 3,
                partitionCriteria: {
                  version: 1,
                  groupIds: [],
                  emailDomains: ['beta.example'],
                  upnSuffixes: [],
                  departments: [],
                  companyNames: [],
                },
                clientPortalEntraProvisioningMode: 'inherit',
              },
            ],
          },
        ],
      },
    };

    getEntraMappingPreviewMock
      .mockResolvedValueOnce(initialTwoRows)
      .mockResolvedValueOnce(afterUnmapOneRow);

    inspectEntraMappingAffectedLinksMock.mockResolvedValueOnce({
      success: true,
      data: {
        mappingId: UUID_MAP_A,
        managedTenantId: UUID_MT_SHARED,
        clientId: UUID_CLIENT_A,
        entraTenantId: UUID_ENTRA_SHARED,
        revision: 3,
        affectedLinkCount: 1,
        affectedLinks: [
          {
            linkId: 'link-nested-1',
            contactNameId: 'contact-nested-1',
            clientId: UUID_CLIENT_A,
            entraTenantId: UUID_ENTRA_SHARED,
            entraObjectId: 'obj-nested-1',
            fullName: 'Nora Nested',
            email: 'nora@alpha.example',
            linkStatus: 'active',
          },
        ],
      },
    });
    unmapEntraTenantMock.mockResolvedValueOnce({ success: true, data: { status: 'unmapped' } });

    const onPersistedMappingChange = vi.fn();
    const { container } = render(
      <EntraTenantMappingTable
        sharedDirectoryWrites={true}
        onPersistedMappingChange={onPersistedMappingChange}
      />
    );

    await screen.findByText('Contoso Shared Directory');
    fireEvent.click(document.getElementById(`entra-manage-clients-${UUID_MT_SHARED}`)!);
    const editorDialog = await screen.findByTestId('entra-shared-directory-editor-dialog');

    fireEvent.click(document.getElementById(`entra-shared-row-remove-mapping-${UUID_MAP_A}`)!);
    const unmapDialog = await screen.findByTestId('entra-mapping-unmap-dialog');
    // Unmap dialog is nested inside the editor dialog so Dialog.tsx uses nested modal handling
    expect(editorDialog.contains(unmapDialog)).toBe(true);
    await screen.findByText('Nora Nested');

    fireEvent.click(
      document.getElementById('entra-unmap-strategy-retain_contacts_release_links')!
    );
    fireEvent.click(document.getElementById('entra-unmap-dialog-confirm')!);

    await waitFor(() => {
      expect(unmapEntraTenantMock).toHaveBeenCalledWith({
        mappingId: UUID_MAP_A,
        managedTenantId: UUID_MT_SHARED,
        expectedRevision: 3,
        linkReconciliation: 'retain_contacts_release_links',
      });
      expect(document.getElementById('entra-mapping-unmap-dialog')).toBeNull();
      expect(
        document.querySelectorAll('[id^="entra-shared-row-card-"]')
      ).toHaveLength(1);
    });

    expect(document.getElementById('entra-shared-directory-editor-dialog')).not.toBeNull();
    expect(container.textContent).toContain('Client mapping unmapped.');
    expect(container.textContent).not.toContain('Shared directory client mappings saved.');
    expect(onPersistedMappingChange).toHaveBeenCalledTimes(1);
    assertNoRawUuidsVisible(container);
  });

  it('does not carry over stale clientName when changing a draft row to a client outside knownClients, resolves remote names, and falls back without raw UUIDs', async () => {
    searchClientsMock.mockImplementation(async (params?: { ids?: string[] }) => {
      const requestedIds = params?.ids ?? [];
      if (requestedIds.includes(UUID_CLIENT_E)) {
        return {
          clients: [{ client_id: UUID_CLIENT_E, client_name: 'Epsilon Holdings' }],
          total: 1,
        };
      }
      return { clients: [], total: 0 };
    });

    const directory = {
      managedTenantId: UUID_MT_SHARED,
      displayName: 'Contoso Shared Directory',
      primaryDomain: 'shared.contoso.test',
      initialRows: [
        {
          rowKey: 'draft-1',
          mappingId: null,
          revision: null,
          clientId: UUID_CLIENT_A,
          clientName: 'Alpha Corp',
          groupIds: [],
          emailDomains: [],
          upnSuffixes: [],
          companyNames: [],
          departments: [],
          deactivateExcludedContacts: null,
          clientPortalEntraProvisioningMode: 'inherit' as const,
          clientPortalEntitlementGroupId: null,
          clientPortalEntitlementMembershipMode: 'transitive' as const,
          clientPortalDefaultRoleName: null,
          clientPortalWorkflowTarget: null,
          clientPortalWorkflowConfig: null,
        },
        {
          rowKey: `mapping-${UUID_MAP_B}`,
          mappingId: UUID_MAP_B,
          revision: 1,
          clientId: UUID_CLIENT_B,
          clientName: 'Beta LLC',
          groupIds: [],
          emailDomains: ['beta.example'],
          upnSuffixes: [],
          companyNames: [],
          departments: [],
          deactivateExcludedContacts: null,
          clientPortalEntraProvisioningMode: 'inherit' as const,
          clientPortalEntitlementGroupId: null,
          clientPortalEntitlementMembershipMode: 'transitive' as const,
          clientPortalDefaultRoleName: null,
          clientPortalWorkflowTarget: null,
          clientPortalWorkflowConfig: null,
        },
      ],
    };

    const knownClients = [
      { client_id: UUID_CLIENT_A, client_name: 'Alpha Corp' },
      { client_id: UUID_CLIENT_B, client_name: 'Beta LLC' },
    ];

    const { container, rerender } = render(
      <EntraSharedDirectoryEditorDialog
        isOpen={false}
        onClose={vi.fn()}
        directory={directory}
        knownClients={[]}
        onSaved={vi.fn()}
        onReload={vi.fn()}
      />
    );
    // Closed dialog must never trigger client name lookups
    expect(searchClientsMock).not.toHaveBeenCalled();

    rerender(
      <EntraSharedDirectoryEditorDialog
        isOpen={true}
        onClose={vi.fn()}
        directory={directory}
        knownClients={knownClients}
        onSaved={vi.fn()}
        onReload={vi.fn()}
      />
    );

    await screen.findByTestId('entra-shared-directory-editor-dialog');
    const row1Card = document.getElementById('entra-shared-row-card-draft-1') as HTMLElement;
    expect(within(row1Card).getByRole('heading').textContent).toBe('Alpha Corp');
    expect(searchClientsMock).not.toHaveBeenCalled();

    // 1. Change draft row from Alpha Corp -> UUID_CLIENT_D (not in knownClients, remote lookup returns empty)
    fireEvent.change(document.getElementById('entra-shared-row-client-draft-1')!, {
      target: { value: UUID_CLIENT_D },
    });

    // Heading must drop Alpha Corp immediately and fall back to readable Client 1
    expect(within(row1Card).getByRole('heading').textContent).toBe('Client 1');
    expect(within(row1Card).getByRole('heading').textContent).not.toContain('Alpha Corp');

    await waitFor(() => {
      expect(searchClientsMock).toHaveBeenCalledWith({ ids: [UUID_CLIENT_D] });
    });
    expect(within(row1Card).getByRole('heading').textContent).toBe('Client 1');

    // Missing positive selector error must use Unknown client fallback, never stale Alpha Corp
    fireEvent.click(document.getElementById('entra-shared-editor-preview')!);
    const missingSelectorError = document.getElementById('entra-shared-editor-error')?.textContent || '';
    expect(missingSelectorError).toContain('Unknown client');
    expect(missingSelectorError).not.toContain('Alpha Corp');
    expect(runEntraPreflightMock).not.toHaveBeenCalled();
    assertNoRawUuidsVisible(container);

    // Duplicate client error for unresolved UUID_CLIENT_D must also use Unknown client, never Alpha Corp
    fireEvent.change(document.getElementById('entra-shared-row-email-domain-draft-1-input')!, {
      target: { value: 'delta.example' },
    });
    fireEvent.click(document.getElementById('entra-shared-row-email-domain-draft-1-add')!);
    fireEvent.click(document.getElementById('entra-shared-editor-add-client')!);
    const allCards = Array.from(
      document.querySelectorAll('[id^="entra-shared-row-card-"]')
    ) as HTMLElement[];
    expect(allCards).toHaveLength(3);
    const thirdRowKey = allCards[2].id.replace('entra-shared-row-card-', '');
    fireEvent.change(document.getElementById(`entra-shared-row-client-${thirdRowKey}`)!, {
      target: { value: UUID_CLIENT_D },
    });
    fireEvent.click(document.getElementById('entra-shared-editor-preview')!);
    const duplicateError = document.getElementById('entra-shared-editor-error')?.textContent || '';
    expect(duplicateError).toContain('Unknown client');
    expect(duplicateError).not.toContain('Alpha Corp');
    assertNoRawUuidsVisible(container);

    // 2. Clean up row 3 + domain on row 1, then change row 1 to UUID_CLIENT_E (remotely resolved)
    fireEvent.click(document.getElementById(`entra-shared-row-remove-${thirdRowKey}`)!);
    fireEvent.click(document.getElementById('entra-shared-row-email-domain-draft-1-remove-0')!);
    fireEvent.change(document.getElementById('entra-shared-row-client-draft-1')!, {
      target: { value: UUID_CLIENT_E },
    });

    // While lookup is pending, fallback is Client 1 (never stale Alpha Corp)
    expect(within(row1Card).getByRole('heading').textContent).toBe('Client 1');
    expect(within(row1Card).getByRole('heading').textContent).not.toContain('Alpha Corp');

    // Once useClientNames resolves UUID_CLIENT_E, heading and validation use Epsilon Holdings
    await waitFor(() => {
      expect(searchClientsMock).toHaveBeenCalledWith({ ids: [UUID_CLIENT_E] });
      expect(within(row1Card).getByRole('heading').textContent).toBe('Epsilon Holdings');
    });
    expect(within(row1Card).getByRole('heading').textContent).not.toContain('Alpha Corp');

    fireEvent.click(document.getElementById('entra-shared-editor-preview')!);
    const resolvedError = document.getElementById('entra-shared-editor-error')?.textContent || '';
    expect(resolvedError).toContain('Epsilon Holdings');
    expect(resolvedError).not.toContain('Alpha Corp');
    expect(runEntraPreflightMock).not.toHaveBeenCalled();
    assertNoRawUuidsVisible(container);
  });

  it('renders each client row with SettingsSection heading isolated from status badges and remove actions', async () => {
    const directory = {
      managedTenantId: UUID_MT_SHARED,
      displayName: 'Contoso Ltd',
      primaryDomain: 'contoso.onmicrosoft.com',
      initialRows: [
        {
          rowKey: 'saved-a',
          mappingId: UUID_MAP_A,
          revision: 1,
          clientId: UUID_CLIENT_A,
          clientName: 'Alpha Corp',
          groupIds: [UUID_GRP_SEC_ALPHA],
          emailDomains: [],
          upnSuffixes: [],
          companyNames: [],
          departments: [],
          deactivateExcludedContacts: null,
          clientPortalEntraProvisioningMode: 'inherit' as const,
          clientPortalEntitlementGroupId: null,
          clientPortalEntitlementMembershipMode: 'transitive' as const,
          clientPortalDefaultRoleName: null,
          clientPortalWorkflowTarget: null,
          clientPortalWorkflowConfig: null,
        },
        {
          rowKey: 'draft-b',
          mappingId: null,
          revision: null,
          clientId: UUID_CLIENT_B,
          clientName: 'Beta LLC',
          groupIds: [],
          emailDomains: [],
          upnSuffixes: [],
          companyNames: [],
          departments: [],
          deactivateExcludedContacts: null,
          clientPortalEntraProvisioningMode: 'inherit' as const,
          clientPortalEntitlementGroupId: null,
          clientPortalEntitlementMembershipMode: 'transitive' as const,
          clientPortalDefaultRoleName: null,
          clientPortalWorkflowTarget: null,
          clientPortalWorkflowConfig: null,
        },
      ],
    };

    render(
      <EntraSharedDirectoryEditorDialog
        isOpen={true}
        onClose={vi.fn()}
        directory={directory}
        knownClients={[
          { client_id: UUID_CLIENT_A, client_name: 'Alpha Corp' },
          { client_id: UUID_CLIENT_B, client_name: 'Beta LLC' },
        ]}
        onSaved={vi.fn()}
        onReload={vi.fn()}
      />
    );

    await screen.findByTestId('entra-shared-directory-editor-dialog');

    const savedCard = document.getElementById('entra-shared-row-card-saved-a') as HTMLElement;
    expect(within(savedCard).getByRole('heading').textContent).toBe('Alpha Corp');
    expect(within(savedCard).getByText('Saved')).toBeTruthy();
    expect(within(savedCard).queryByText('Positive selector required')).toBeNull();
    expect(document.getElementById('entra-shared-row-remove-saved-a')?.textContent).toContain(
      'Unmap'
    );

    const draftCard = document.getElementById('entra-shared-row-card-draft-b') as HTMLElement;
    expect(within(draftCard).getByRole('heading').textContent).toBe('Beta LLC');
    expect(within(draftCard).getByText('Draft')).toBeTruthy();
    expect(within(draftCard).getByText('Positive selector required')).toBeTruthy();
    expect(document.getElementById('entra-shared-row-remove-draft-b')?.textContent).toContain(
      'Remove'
    );

    fireEvent.click(document.getElementById('entra-shared-row-remove-draft-b')!);
    expect(document.getElementById('entra-shared-row-card-draft-b')).toBeNull();
  });

  it('T018 live default: exposes multi-row editor controls when driven by the live sharedDirectoryWrites capability and renders zero raw UUIDs', async () => {
    const liveCapability = isEntraSharedDirectoryWritesEnabled();
    expect(liveCapability).toBe(true);

    getEntraMappingPreviewMock.mockResolvedValue({
      success: true,
      data: {
        autoMatched: [
          {
            managedTenantId: UUID_MT_SHARED,
            entraTenantId: UUID_ENTRA_SHARED,
            displayName: 'Contoso Live Shared Directory',
            primaryDomain: 'live-shared.contoso.test',
            sourceUserCount: 40,
            mappingState: 'mapped',
            mappedClientId: UUID_CLIENT_A,
            existingMapping: {
              mappingId: UUID_MAP_A,
              clientId: UUID_CLIENT_A,
              clientName: 'Alpha Corp',
              mappingState: 'mapped',
              clientPortalEntraProvisioningMode: 'built_in',
              clientPortalEntitlementGroupId: UUID_GRP_PORTAL_ALPHA,
            },
            match: {
              clientId: UUID_CLIENT_A,
              clientName: 'Alpha Corp',
              confidenceScore: 1,
              reason: 'exact_domain',
            },
          },
        ],
        fuzzyCandidates: [],
        unmatched: [],
      },
    });

    const { container } = render(
      <EntraTenantMappingTable sharedDirectoryWrites={liveCapability} />
    );
    await screen.findByText('Contoso Live Shared Directory');

    expect(document.getElementById(`entra-manage-clients-${UUID_MT_SHARED}`)).not.toBeNull();
    assertNoRawUuidsVisible(container);
  });
});
