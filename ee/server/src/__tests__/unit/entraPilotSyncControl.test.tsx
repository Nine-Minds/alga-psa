// @vitest-environment jsdom
import React from 'react';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { PilotSyncControl } from '@ee/components/settings/integrations/entra/PilotSyncControl';
import { DEFAULT_ENTRA_FIELD_SYNC_CONFIG } from '@ee/components/settings/integrations/entra/fieldSyncModel';

const {
  getEntraConfirmedMappingsMock,
  runEntraPreflightMock,
  startEntraSyncMock,
  updateEntraFieldSyncConfigMock,
} = vi.hoisted(() => ({
  getEntraConfirmedMappingsMock: vi.fn(),
  runEntraPreflightMock: vi.fn(),
  startEntraSyncMock: vi.fn(),
  updateEntraFieldSyncConfigMock: vi.fn(),
}));

vi.mock('@alga-psa/ui/lib/i18n/client', async () => {
  const { createLocaleTranslationMock } = await import('../utils/localeTranslationMock');
  return createLocaleTranslationMock('msp/integrations');
});

vi.mock('@alga-psa/integrations/actions', () => ({
  getEntraConfirmedMappings: getEntraConfirmedMappingsMock,
  runEntraPreflight: runEntraPreflightMock,
  startEntraSync: startEntraSyncMock,
  updateEntraFieldSyncConfig: updateEntraFieldSyncConfigMock,
  getEntraUserFilterDefaults: vi.fn(async () => ({ success: true })),
}));

vi.mock('@alga-psa/ui/components/Button', () => ({
  Button: ({ children, ...props }: React.ButtonHTMLAttributes<HTMLButtonElement>) => (
    <button {...props}>{children}</button>
  ),
}));

vi.mock('@alga-psa/ui/components/CustomSelect', () => {
  // CustomSelect is a default export.
  const CustomSelect = ({
    id,
    value,
    onValueChange,
    options,
  }: {
    id: string;
    value: string;
    onValueChange: (value: string) => void;
    options: Array<{ value: string; label: string }>;
  }) => (
    <select id={id} value={value} onChange={(event) => onValueChange(event.target.value)}>
      {options.map((option) => (
        <option key={option.value} value={option.value}>
          {option.label}
        </option>
      ))}
    </select>
  );

  return { __esModule: true, default: CustomSelect, CustomSelect };
});

function mapping(overrides: Record<string, unknown> = {}) {
  return {
    managedTenantId: 'managed-1',
    entraTenantId: 'entra-1',
    clientId: 'client-1',
    clientName: 'Contoso',
    displayName: 'Contoso Ltd',
    primaryDomain: 'contoso.com',
    sourceUserCount: 12,
    userCount: 12,
    userCountSource: 'discovery',
    userCountObservedAt: null,
    lastSyncedAt: null,
    lastRunStatus: null,
    ...overrides,
  };
}

const syncRemainingButton = () =>
  document.getElementById('entra-pilot-sync-remaining') as HTMLButtonElement;

describe('PilotSyncControl', () => {
  beforeEach(() => {
    getEntraConfirmedMappingsMock.mockReset();
    runEntraPreflightMock.mockReset();
    startEntraSyncMock.mockReset();
    startEntraSyncMock.mockResolvedValue({ success: true, data: { accepted: true, runId: 'run-1' } });
  });

  it('keeps sync errors separate from the preview diagnostics action', async () => {
    getEntraConfirmedMappingsMock.mockResolvedValue({
      success: true,
      data: { mappings: [mapping()] },
    });
    startEntraSyncMock.mockResolvedValue({ success: false, error: 'Sync is unavailable.' });

    render(<PilotSyncControl onRunDiagnostics={vi.fn()} />);
    await screen.findByText('Contoso');
    fireEvent.click(document.getElementById('entra-pilot-sync')!);
    await screen.findByText('Sync is unavailable.');
    expect(document.getElementById('entra-pilot-preflight-run-diagnostics')).toBeNull();
  });

  it.each([
    ['action error', 'Microsoft Graph denied access. Verify admin consent.'],
    ['thrown exception', 'The preview could not be completed. Run diagnostics to check your Entra connection.'],
  ])('clears the prior report after a same-client recheck with an %s', async (failure, message) => {
    getEntraConfirmedMappingsMock.mockResolvedValue({
      success: true,
      data: { mappings: [mapping()] },
    });
    const preview = (created: number) => ({
      success: true,
      data: {
        runId: `preflight-${created}`,
        managedTenantId: 'managed-1',
        clientId: 'client-1',
        checkedAt: '2026-07-25T12:00:00.000Z',
        totalIdentities: created,
        counters: { created, linked: 0, updated: 0, ambiguous: 0, inactivated: 0 },
        buckets: [{ bucket: 'create', count: created, samples: [] }],
      },
    });
    runEntraPreflightMock.mockResolvedValueOnce(preview(2));
    if (failure === 'action error') {
      runEntraPreflightMock.mockResolvedValueOnce({ success: false, error: message });
    } else {
      runEntraPreflightMock.mockRejectedValueOnce(new Error('Private request error'));
    }
    runEntraPreflightMock.mockResolvedValueOnce(preview(3));

    const openDiagnostics = vi.fn();
    function PilotWithRules() {
      const [config, setConfig] = React.useState(DEFAULT_ENTRA_FIELD_SYNC_CONFIG);
      return <PilotSyncControl fieldSyncConfig={config} onFieldSyncConfigChange={setConfig} onRunDiagnostics={openDiagnostics} />;
    }

    const createCount = () =>
      document.querySelector('#entra-preflight-bucket-create [data-bucket-count]')?.textContent;

    render(<PilotWithRules />);
    await waitFor(() => expect((document.getElementById('entra-pilot-preflight') as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(document.getElementById('entra-pilot-preflight')!);
    await waitFor(() => expect(createCount()).toBe('2'));
    expect(runEntraPreflightMock).toHaveBeenNthCalledWith(1, {
      managedTenantId: 'managed-1',
      fieldSyncConfig: DEFAULT_ENTRA_FIELD_SYNC_CONFIG,
    });

    fireEvent.click(document.getElementById('entra-field-sync-email')!);
    fireEvent.click(document.getElementById('entra-preflight-recheck')!);
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain(message);
    expect(alert.textContent).not.toContain('Private request error');
    expect(document.getElementById('entra-preflight-report')).toBeNull();
    fireEvent.click(document.getElementById('entra-pilot-preflight-run-diagnostics')!);
    expect(openDiagnostics).toHaveBeenCalledOnce();

    fireEvent.click(document.getElementById('entra-pilot-preflight')!);
    await waitFor(() => expect(createCount()).toBe('3'));
    expect(screen.queryByRole('alert')).toBeNull();
    for (const attempt of [2, 3]) {
      expect(runEntraPreflightMock).toHaveBeenNthCalledWith(attempt, {
        managedTenantId: 'managed-1',
        fieldSyncConfig: { ...DEFAULT_ENTRA_FIELD_SYNC_CONFIG, email: true },
      });
    }
  });

  it('keeps "sync the remaining" locked until a pilot run has completed', async () => {
    getEntraConfirmedMappingsMock.mockResolvedValue({
      success: true,
      data: { mappings: [mapping(), mapping({ managedTenantId: 'managed-2', clientId: 'client-2', clientName: 'Fabrikam' })] },
    });

    render(<PilotSyncControl />);
    await screen.findByText('Contoso');

    expect(syncRemainingButton().disabled).toBe(true);
    expect(document.getElementById('entra-pilot-gate-note')).not.toBeNull();

    // Starting the pilot is not enough — a started run is a promise, not evidence.
    fireEvent.click(document.getElementById('entra-pilot-sync') as HTMLButtonElement);
    await waitFor(() => expect(startEntraSyncMock).toHaveBeenCalledTimes(1));
    expect(startEntraSyncMock).toHaveBeenCalledWith({
      scope: 'single-client',
      clientId: 'client-1',
      managedTenantId: 'managed-1',
    });
    expect(syncRemainingButton().disabled).toBe(true);
  });

  it('unlocks the rest once a run for one client has completed', async () => {
    getEntraConfirmedMappingsMock.mockResolvedValue({
      success: true,
      data: {
        mappings: [
          mapping({ lastRunStatus: 'completed', lastSyncedAt: '2026-07-25T10:00:00.000Z' }),
          mapping({ managedTenantId: 'managed-2', clientId: 'client-2', clientName: 'Fabrikam' }),
        ],
      },
    });

    render(<PilotSyncControl />);
    await screen.findByText('Contoso');

    expect(syncRemainingButton().disabled).toBe(false);
    expect(document.getElementById('entra-pilot-gate-note')).toBeNull();

    fireEvent.click(syncRemainingButton());
    await waitFor(() => expect(startEntraSyncMock).toHaveBeenCalledWith({ scope: 'all-tenants' }));
  });

  it('shows the preflight buckets with expandable names, and syncs nothing to get them', async () => {
    getEntraConfirmedMappingsMock.mockResolvedValue({
      success: true,
      data: { mappings: [mapping()] },
    });
    runEntraPreflightMock.mockResolvedValue({
      success: true,
      data: {
        runId: 'preflight-1',
        managedTenantId: 'managed-1',
        clientId: 'client-1',
        checkedAt: '2026-07-25T12:00:00.000Z',
        totalIdentities: 3,
        counters: { created: 2, linked: 1, updated: 0, ambiguous: 0, inactivated: 0 },
        buckets: [
          {
            bucket: 'create',
            count: 2,
            samples: [
              { bucket: 'create', entraObjectId: 'o1', displayName: 'Ada Lovelace', email: 'ada@contoso.com', userPrincipalName: 'ada@contoso.com' },
              { bucket: 'create', entraObjectId: 'o2', displayName: 'Alan Turing', email: 'alan@contoso.com', userPrincipalName: 'alan@contoso.com' },
            ],
          },
          { bucket: 'link', count: 1, samples: [] },
          { bucket: 'needs_decision', count: 0, samples: [] },
          { bucket: 'no_change', count: 0, samples: [] },
          { bucket: 'mark_inactive', count: 0, samples: [] },
        ],
      },
    });

    render(<PilotSyncControl />);
    await screen.findByText('Contoso');

    fireEvent.click(document.getElementById('entra-pilot-preflight') as HTMLButtonElement);
    await waitFor(() => expect(document.getElementById('entra-preflight-report')).not.toBeNull());

    expect(runEntraPreflightMock).toHaveBeenCalledWith({ managedTenantId: 'managed-1' });
    expect(startEntraSyncMock).not.toHaveBeenCalled();
    expect(
      document.querySelector('#entra-preflight-bucket-create [data-bucket-count]')?.textContent
    ).toBe('2');

    fireEvent.click(document.getElementById('entra-preflight-expand-create') as HTMLButtonElement);
    expect(document.getElementById('entra-preflight-samples-create')?.textContent).toContain(
      'Ada Lovelace'
    );
  });

  it('does not claim a sync started when the worker never took it', async () => {
    getEntraConfirmedMappingsMock.mockResolvedValue({
      success: true,
      data: { mappings: [mapping()] },
    });
    // The request succeeded; the workflow was never accepted, so no run exists.
    startEntraSyncMock.mockResolvedValue({
      success: true,
      data: { accepted: false, runId: null, error: 'Temporal client not available' },
    });

    render(<PilotSyncControl />);
    await screen.findByText('Contoso');

    fireEvent.click(document.getElementById('entra-pilot-sync') as HTMLButtonElement);

    await waitFor(() => expect(document.getElementById('entra-pilot-error')).not.toBeNull());
    expect(document.getElementById('entra-pilot-error')?.textContent).toContain('did not start');
    expect(document.getElementById('entra-pilot-message')).toBeNull();
  });

  it('says so plainly when nothing is mapped yet', async () => {
    getEntraConfirmedMappingsMock.mockResolvedValue({ success: true, data: { mappings: [] } });

    render(<PilotSyncControl />);

    await waitFor(() => expect(document.getElementById('entra-pilot-empty')).not.toBeNull());
    expect(document.getElementById('entra-pilot-control')).toBeNull();
  });

  it('T146: explicitly syncs approved create-new decisions when no client exists yet', async () => {
    getEntraConfirmedMappingsMock.mockResolvedValue({ success: true, data: { mappings: [] } });

    render(<PilotSyncControl approvedMappingCount={1} />);

    await waitFor(() => expect(document.getElementById('entra-pilot-pending-create')).not.toBeNull());
    fireEvent.click(document.getElementById('entra-pilot-create-and-sync') as HTMLButtonElement);
    await waitFor(() => expect(startEntraSyncMock).toHaveBeenCalledWith({ scope: 'all-tenants' }));
  });

  it('supports multiple sibling client mappings sharing one managed directory without select collisions', async () => {
    getEntraConfirmedMappingsMock.mockResolvedValue({
      success: true,
      data: {
        mappings: [
          mapping({
            mappingId: 'map-alpha',
            managedTenantId: 'managed-shared',
            entraTenantId: '11111111-1111-4111-8111-111111111111',
            clientId: 'client-alpha',
            clientName: 'Alpha Co',
            displayName: 'Shared Holding Corp',
            primaryDomain: 'holding.test',
          }),
          mapping({
            mappingId: 'map-beta',
            managedTenantId: 'managed-shared',
            entraTenantId: '11111111-1111-4111-8111-111111111111',
            clientId: 'client-beta',
            clientName: 'Beta LLC',
            displayName: 'Shared Holding Corp',
            primaryDomain: 'holding.test',
          }),
        ],
      },
    });
    runEntraPreflightMock.mockResolvedValue({
      success: true,
      data: {
        runId: 'preflight-shared',
        managedTenantId: 'managed-shared',
        clientId: 'client-beta',
        checkedAt: '2026-12-24T00:00:00.000Z',
        totalIdentities: 1,
        excludedByReason: {},
        unknownFieldCounts: { userType: 0, assignedLicenseCount: 0 },
        warnings: [],
        counters: { created: 1, linked: 0, updated: 0, ambiguous: 0, inactivated: 0 },
        buckets: [{ bucket: 'create', count: 1, samples: [] }],
      },
    });

    const { container } = render(<PilotSyncControl />);
    await screen.findByText('Alpha Co');
    await screen.findByText('Beta LLC');

    const select = document.getElementById('entra-pilot-client') as HTMLSelectElement;
    const optionValues = Array.from(select.options).map((option) => option.value);
    expect(new Set(optionValues).size).toBe(2);

    // Select the second sibling sharing the same managedTenantId
    fireEvent.change(select, { target: { value: 'map-beta' } });
    expect(document.getElementById('entra-pilot-selected-context')?.textContent).toContain('holding.test');
    expect(container.textContent).not.toContain('11111111-1111-4111-8111-111111111111');

    fireEvent.click(document.getElementById('entra-pilot-preflight') as HTMLButtonElement);
    await waitFor(() => expect(runEntraPreflightMock).toHaveBeenCalledTimes(1));
    expect(runEntraPreflightMock).toHaveBeenCalledWith({
      managedTenantId: 'managed-shared',
      clientId: 'client-beta',
    });

    fireEvent.click(document.getElementById('entra-pilot-sync') as HTMLButtonElement);
    await waitFor(() => expect(startEntraSyncMock).toHaveBeenCalledTimes(1));
    expect(startEntraSyncMock).toHaveBeenCalledWith({
      scope: 'single-client',
      clientId: 'client-beta',
      managedTenantId: 'managed-shared',
      mappingId: 'map-beta',
    });
  });
});
