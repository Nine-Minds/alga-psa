// @vitest-environment jsdom
import React from 'react';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EntraConsole } from '@ee/components/settings/integrations/entra/EntraConsole';
import type { EntraStatusResponse } from '@alga-psa/integrations/actions';

const {
  discoverEntraManagedTenantsMock,
  getEntraConfirmedMappingsMock,
  getEntraReconciliationQueueMock,
  getEntraSyncRunDetailMock,
  getEntraSyncRunHistoryMock,
  getEntraSyncScheduleMock,
  saveEntraSyncScheduleMock,
  startEntraSyncMock,
  validateEntraCippConnectionMock,
} = vi.hoisted(() => ({
  discoverEntraManagedTenantsMock: vi.fn(),
  getEntraConfirmedMappingsMock: vi.fn(),
  getEntraReconciliationQueueMock: vi.fn(),
  getEntraSyncRunDetailMock: vi.fn(),
  getEntraSyncRunHistoryMock: vi.fn(),
  getEntraSyncScheduleMock: vi.fn(),
  saveEntraSyncScheduleMock: vi.fn(),
  startEntraSyncMock: vi.fn(),
  validateEntraCippConnectionMock: vi.fn(),
}));

vi.mock('@alga-psa/ui/lib/i18n/client', async () => {
  const { createLocaleTranslationMock } = await import('../utils/localeTranslationMock');
  return createLocaleTranslationMock('msp/integrations');
});

vi.mock('@alga-psa/integrations/actions', () => ({
  disconnectEntraIntegration: vi.fn(),
  discoverEntraManagedTenants: discoverEntraManagedTenantsMock,
  getEntraConfirmedMappings: getEntraConfirmedMappingsMock,
  getEntraReconciliationQueue: getEntraReconciliationQueueMock,
  getEntraSyncRunDetail: getEntraSyncRunDetailMock,
  getEntraSyncRunHistory: getEntraSyncRunHistoryMock,
  getEntraSyncSchedule: getEntraSyncScheduleMock,
  initiateEntraDirectOAuth: vi.fn(),
  runEntraPreflight: vi.fn(),
  saveEntraSyncSchedule: saveEntraSyncScheduleMock,
  startEntraSync: startEntraSyncMock,
  unmapEntraTenant: vi.fn(),
  updateEntraFieldSyncConfig: vi.fn(),
  validateEntraCippConnection: validateEntraCippConnectionMock,
  validateEntraDirectConnection: vi.fn(),
}));

vi.mock('@alga-psa/clients/actions/clientPickerActions', () => ({
  searchClientsForPicker: vi.fn().mockResolvedValue({ clients: [], total: 0 }),
}));

// The tabs behind the overview have their own suites; the console only needs to
// prove it mounts them.
vi.mock('@ee/components/settings/integrations/EntraTenantMappingTable', () => ({
  EntraTenantMappingTable: () => <div id="entra-mapping-table-stub" />,
}));
vi.mock('@ee/components/settings/integrations/EntraReconciliationQueue', () => ({
  default: () => <div id="entra-review-queue-stub" />,
}));
vi.mock('@ee/components/settings/integrations/EntraCippConnectDialog', () => ({
  EntraCippConnectDialog: ({ open, reconnect }: { open: boolean; reconnect?: unknown }) =>
    open ? (
      <div id="entra-cipp-connect-dialog-stub" data-reconnect={JSON.stringify(reconnect ?? null)} />
    ) : null,
}));
vi.mock('@alga-psa/ui/components/ConfirmationDialog', () => ({
  ConfirmationDialog: ({ isOpen, id }: { isOpen: boolean; id?: string }) =>
    isOpen ? <div id={id} /> : null,
}));

function statusOf(overrides: Partial<EntraStatusResponse> = {}): EntraStatusResponse {
  return {
    status: 'connected',
    connectionType: 'direct',
    lastDiscoveryAt: '2026-07-25T09:00:00.000Z',
    mappedTenantCount: 2,
    nextSyncIntervalMinutes: 1440,
    hasCompletedFirstSync: true,
    availableConnectionTypes: ['direct', 'cipp'],
    lastValidatedAt: '2026-07-25T09:30:00.000Z',
    lastValidationError: null,
    fieldSyncConfig: {
      displayName: false,
      email: false,
      phone: true,
      role: false,
      upn: false,
      markInactiveWhenDisabled: true,
    },
    ...overrides,
  };
}

const CONTOSO = {
  managedTenantId: 'managed-1',
  entraTenantId: 'entra-1',
  clientId: 'client-1',
  clientName: 'Contoso Ltd',
  displayName: 'Contoso',
  primaryDomain: 'contoso.com',
  sourceUserCount: 153,
  userCount: 153,
  userCountSource: 'sync',
  userCountObservedAt: '2026-07-25T03:04:00.000Z',
  lastSyncedAt: '2026-07-25T03:04:00.000Z',
  lastRunStatus: 'completed',
};

const FABRIKAM = {
  ...CONTOSO,
  managedTenantId: 'managed-2',
  entraTenantId: 'entra-2',
  clientId: 'client-2',
  clientName: 'Fabrikam Inc',
  displayName: 'Fabrikam',
  primaryDomain: 'fabrikam.com',
  sourceUserCount: 76,
  userCount: 76,
  lastRunStatus: 'failed',
};

describe('EntraConsole overview', () => {
  beforeEach(() => {
    discoverEntraManagedTenantsMock.mockReset();
    getEntraConfirmedMappingsMock.mockReset();
    getEntraReconciliationQueueMock.mockReset();
    getEntraSyncRunDetailMock.mockReset();
    getEntraSyncRunHistoryMock.mockReset();
    getEntraSyncScheduleMock.mockReset();
    saveEntraSyncScheduleMock.mockReset();
    startEntraSyncMock.mockReset();

    getEntraConfirmedMappingsMock.mockResolvedValue({
      success: true,
      data: { mappings: [CONTOSO, FABRIKAM] },
    });
    getEntraSyncRunHistoryMock.mockResolvedValue({
      success: true,
      data: {
        runs: [
          {
            runId: 'preview-1',
            status: 'completed',
            runType: 'preflight',
            startedAt: '2026-07-25T04:00:00.000Z',
            completedAt: '2026-07-25T04:00:10.000Z',
            totalTenants: 1,
            processedTenants: 1,
            succeededTenants: 1,
            failedTenants: 0,
            isDryRun: true,
          },
          {
            runId: 'run-1',
            status: 'partial',
            runType: 'all-tenants',
            startedAt: '2026-07-25T03:04:00.000Z',
            completedAt: '2026-07-25T03:05:00.000Z',
            totalTenants: 2,
            processedTenants: 2,
            succeededTenants: 1,
            failedTenants: 1,
            isDryRun: false,
          },
        ],
      },
    });
    getEntraSyncRunDetailMock.mockResolvedValue({
      success: true,
      data: {
        run: null,
        tenantResults: [
          {
            managedTenantId: 'managed-1',
            clientId: 'client-1',
            status: 'completed',
            created: 2,
            linked: 153,
            updated: 1,
            ambiguous: 0,
            inactivated: 1,
            errorMessage: null,
            startedAt: '2026-07-25T03:04:00.000Z',
            completedAt: '2026-07-25T03:04:30.000Z',
          },
          {
            managedTenantId: 'managed-2',
            clientId: 'client-2',
            status: 'failed',
            created: 0,
            linked: 0,
            updated: 0,
            ambiguous: 0,
            inactivated: 0,
            errorMessage: 'CIPP returned 401',
            startedAt: '2026-07-25T03:05:00.000Z',
            completedAt: null,
          },
        ],
      },
    });
    getEntraSyncScheduleMock.mockResolvedValue({
      success: true,
      data: { syncEnabled: true, syncIntervalMinutes: 1440, updatedAt: null },
    });
    getEntraReconciliationQueueMock.mockResolvedValue({
      success: true,
      data: { items: [{ queueItemId: 'q1' }, { queueItemId: 'q2' }] },
    });
    saveEntraSyncScheduleMock.mockResolvedValue({
      success: true,
      data: { syncEnabled: false, syncIntervalMinutes: 1440, updatedAt: null, scheduleApplied: true },
    });

    // The console deep-links from ?tab=, so each test starts on a clean URL.
    window.history.replaceState({}, '', '/msp/settings/integrations/entra');
  });

  const renderConsole = (status = statusOf()) =>
    render(<EntraConsole status={status} cippAvailable onStatusChanged={vi.fn()} />);

  it('leads with what the last run did to the contact list, per client and in total', async () => {
    renderConsole();

    await waitFor(() =>
      expect(document.getElementById('entra-console-last-run-stats')).not.toBeNull()
    );

    // The dry run is a preview, so the numbers come from the last real run.
    expect(getEntraSyncRunDetailMock).toHaveBeenCalledWith('run-1');

    const stats = document.getElementById('entra-console-last-run-stats');
    expect(stats?.querySelector('#entra-console-stat-linked')?.textContent).toContain('153');
    expect(stats?.querySelector('#entra-console-stat-created')?.textContent).toContain('2');
    expect(stats?.querySelector('#entra-console-stat-inactivated')?.textContent).toContain('1');
    expect(stats?.querySelector('#entra-console-stat-failed')?.textContent).toContain('1');

    // Clients are named the way the MSP names them, not by tenant GUID.
    const table = document.getElementById('entra-console-last-run-clients');
    expect(table?.textContent).toContain('Contoso Ltd');
    expect(table?.textContent).toContain('Fabrikam Inc');
    expect(table?.textContent).not.toContain('managed-1');
  });

  it('names the contacts that failed and why under their client, not just a count', async () => {
    getEntraSyncRunDetailMock.mockResolvedValue({
      success: true,
      data: {
        run: null,
        tenantResults: [
          {
            managedTenantId: 'managed-1',
            clientId: 'client-1',
            status: 'completed',
            created: 5,
            linked: 1,
            updated: 1,
            ambiguous: 0,
            inactivated: 0,
            failed: 2,
            userIssues: [
              {
                severity: 'failure',
                stage: 'create',
                entraObjectId: 'user-dana',
                userPrincipalName: 'dana@contoso.com',
                displayName: 'Dana Whitfield',
                contactNameId: null,
                message: 'EMAIL_EXISTS: A contact with this email address already exists in the system',
              },
              {
                severity: 'notice',
                stage: 'create',
                entraObjectId: 'user-rosa',
                userPrincipalName: 'rosa@contoso.com',
                displayName: 'Rosa Alvarez',
                contactNameId: 'contact-rosa',
                field: 'phone_numbers',
                message: 'Extension "123456789012" was dropped: extensions are 1-10 digits.',
              },
            ],
            errorMessage: null,
            startedAt: '2026-07-25T03:04:00.000Z',
            completedAt: '2026-07-25T03:04:30.000Z',
          },
        ],
      },
    });
    renderConsole();

    await waitFor(() =>
      expect(document.getElementById('entra-console-last-run-issues-managed-1-failures')).not.toBeNull()
    );

    const failures = document.getElementById('entra-console-last-run-issues-managed-1-failures');
    expect(failures?.textContent).toContain('Dana Whitfield');
    expect(failures?.textContent).toContain('EMAIL_EXISTS');
    // The persisted list held one of the two failures; the other is counted, not dropped.
    // (The count line is a plural key; this suite's locale mock does not resolve plurals.)
    const table = document.getElementById('entra-console-last-run-clients');
    expect(table?.textContent).toContain('and 1 more');
    // Field notes are listed separately from failures.
    const notices = document.getElementById('entra-console-last-run-issues-managed-1-notices');
    expect(notices?.textContent).toContain('Rosa Alvarez');
    expect(failures?.textContent).not.toContain('Rosa Alvarez');
  });

  it('says what the run did in words, not by printing its database status', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-07-25T12:00:00Z'));
    renderConsole();

    await waitFor(() =>
      expect(document.getElementById('entra-console-last-run')).not.toBeNull()
    );

    // It used to interpolate the raw enum into "{{status}} at {{time}}" and
    // render "partial at 7/25/2026, 3:05:00 AM" in all ten locales.
    const summary = document.getElementById('entra-console-last-run')?.textContent || '';
    expect(summary).toContain('with failures');
    expect(summary).not.toContain('partial');
    expect(summary).not.toMatch(/\d{4}/);
  });

  it('reports a run still in flight as running, not as a run that did nothing', async () => {
    getEntraSyncRunHistoryMock.mockResolvedValue({
      success: true,
      data: {
        runs: [
          {
            runId: 'run-live',
            status: 'running',
            runType: 'all-tenants',
            startedAt: '2026-07-25T03:04:00.000Z',
            completedAt: null,
            totalTenants: 2,
            processedTenants: 1,
            succeededTenants: 1,
            failedTenants: 0,
            isDryRun: false,
          },
        ],
      },
    });
    getEntraSyncRunDetailMock.mockResolvedValue({
      success: true,
      data: { run: null, tenantResults: [] },
    });

    renderConsole();

    // The per-client results are not written until the run ends, so the stat
    // strip read 0 linked / 0 created — "the sync did nothing" rather than
    // "the sync is not finished".
    await waitFor(() =>
      expect(document.getElementById('entra-console-last-run-progress')?.textContent).toContain(
        '1 of 2 clients'
      )
    );
    expect(document.getElementById('entra-console-last-run')?.textContent).toContain(
      'still running'
    );
    expect(document.getElementById('entra-console-last-run-stats')).toBeNull();
  });

  it('states what needs attention, why, and offers the action for it', async () => {
    renderConsole();

    await waitFor(() =>
      expect(document.getElementById('entra-console-attention-list')).not.toBeNull()
    );

    const list = document.getElementById('entra-console-attention-list');
    // One failing client, named — not a bare count.
    expect(list?.textContent).toContain('Fabrikam Inc');
    expect(list?.textContent).toContain('waiting for a decision');
    expect(document.getElementById('entra-console-attention-failed-clients')?.textContent)
      .toContain('View clients');
    expect(document.getElementById('entra-console-attention-review-queue')?.textContent)
      .toContain('Review');

    // Severity used to be carried by an aria-hidden icon and a text colour, so
    // a blocking failure and an informational note were the same thing to a
    // screen reader.
    expect(list?.textContent).toContain('Blocking:');
    expect(list?.textContent).toContain('Warning:');
    expect(list?.getAttribute('aria-label')).toBe('Needs attention');
  });

  it('shows the health of the whole integration in the header', async () => {
    renderConsole();

    await waitFor(() =>
      // One is one: the count reads as English, not as a template.
      expect(document.getElementById('entra-console-health')?.textContent).toContain(
        '1 client failing'
      )
    );
    expect(document.getElementById('entra-console-lead')?.textContent).toContain(
      '2 clients mapped'
    );
  });

  it('says healthy only when every client is', async () => {
    getEntraConfirmedMappingsMock.mockResolvedValue({
      success: true,
      data: { mappings: [CONTOSO] },
    });

    renderConsole();

    await waitFor(() =>
      expect(document.getElementById('entra-console-health')?.textContent).toBe('Healthy')
    );
  });

  it('does not answer the operator before it has asked the server', async () => {
    // Every reader resolves on a promise the test controls, so the assertions
    // below run against the first paint.
    let release: (() => void) | null = null;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    getEntraConfirmedMappingsMock.mockImplementation(async () => {
      await held;
      return { success: true, data: { mappings: [CONTOSO, FABRIKAM] } };
    });

    renderConsole();

    // The screen used to open with "Healthy" and "Nothing needs attention",
    // both computed from empty arrays it had not filled yet.
    expect(document.getElementById('entra-console-health')?.textContent).toBe('Checking…');
    expect(document.getElementById('entra-console-attention-loading')).not.toBeNull();
    expect(document.getElementById('entra-console-attention-empty')).toBeNull();
    expect(document.getElementById('entra-console-last-run-empty')).toBeNull();

    release?.();
    await waitFor(() =>
      expect(document.getElementById('entra-console-health')?.textContent).toContain(
        '1 client failing'
      )
    );
  });

  it('says a read failed instead of rendering the failure as an empty tenant', async () => {
    getEntraConfirmedMappingsMock.mockResolvedValue({
      error: 'Forbidden: insufficient permissions to view Entra integration',
    });

    renderConsole();

    // Every reader used to be an `if` with no `else`, so a Forbidden envelope
    // left mappings at [] and the screen reported a healthy, empty tenant.
    await waitFor(() =>
      expect(document.getElementById('entra-console-load-error')?.textContent).toContain(
        'Forbidden'
      )
    );
    expect(document.getElementById('entra-console-attention-empty')).toBeNull();
    expect(document.getElementById('entra-console-health')?.textContent).toBe('Status unknown');

    // And it offers the way out rather than leaving the operator to guess.
    getEntraConfirmedMappingsMock.mockResolvedValue({
      success: true,
      data: { mappings: [CONTOSO] },
    });
    fireEvent.click(document.getElementById('entra-console-load-retry') as HTMLButtonElement);
    await waitFor(() =>
      expect(document.getElementById('entra-console-health')?.textContent).toBe('Healthy')
    );
  });

  it('says so when a reader never answers at all', async () => {
    getEntraSyncRunHistoryMock.mockRejectedValue(new Error('Failed to fetch'));

    renderConsole();

    // A rejected action skipped the envelope checks entirely and left the
    // state empty, which read as "no sync has run yet".
    await waitFor(() =>
      expect(document.getElementById('entra-console-load-error')?.textContent).toContain(
        'Failed to fetch'
      )
    );
    expect(document.getElementById('entra-console-last-run-empty')).toBeNull();
  });

  it('does not call a tenant healthy because its clients only partly failed', async () => {
    getEntraConfirmedMappingsMock.mockResolvedValue({
      success: true,
      data: { mappings: [{ ...CONTOSO, lastRunStatus: 'partial' }] },
    });

    renderConsole();

    // The header used to test lastRunStatus === 'failed' and nothing else, so a
    // partly failed client read "Healthy" here and "Failing" on the Clients tab.
    await waitFor(() =>
      expect(document.getElementById('entra-console-health')?.textContent).toContain(
        '1 client failing'
      )
    );
    expect(document.getElementById('entra-console-attention-failed-clients')).not.toBeNull();
  });

  it('says why Sync now is unavailable rather than just greying it out', async () => {
    getEntraConfirmedMappingsMock.mockResolvedValue({
      success: true,
      data: { mappings: [] },
    });

    renderConsole();

    await waitFor(() =>
      expect((document.getElementById('entra-console-sync-now') as HTMLButtonElement).disabled).toBe(
        true
      )
    );
    // The reason lives on the wrapper, which is what carries the tooltip: a
    // disabled button swallows the pointer events Radix listens for.
    expect(
      document.getElementById('entra-console-sync-now')?.closest('span')?.getAttribute(
        'data-sync-blocked'
      )
    ).toBe('Map at least one client before syncing.');
  });

  it('pauses automatic sync from the header without leaving the overview', async () => {
    renderConsole();

    await waitFor(() => expect(document.getElementById('entra-console-pause')).not.toBeNull());
    expect(document.getElementById('entra-console-pause')?.textContent).toBe('Pause sync');

    fireEvent.click(document.getElementById('entra-console-pause') as HTMLButtonElement);

    await waitFor(() =>
      expect(saveEntraSyncScheduleMock).toHaveBeenCalledWith({
        syncEnabled: false,
        syncIntervalMinutes: 1440,
      })
    );
    expect(await screen.findByText('Automatic sync paused.')).toBeInTheDocument();
    // The button now offers the opposite, rather than repeating what just happened.
    await waitFor(() =>
      expect(document.getElementById('entra-console-pause')?.textContent).toBe('Resume sync')
    );
  });

  it('offers a way back in when the connection has been removed', async () => {
    // Disconnecting keeps the contacts and the mappings, so the console has to
    // keep a way to reconnect — otherwise the integration is unrecoverable from
    // the only screen that still knows about it.
    // Deep-link straight to the tab the attention item sends the operator to.
    window.history.replaceState({}, '', '/msp/settings/integrations/entra?tab=connection');
    renderConsole(statusOf({ status: 'not_connected', connectionType: null }));

    await waitFor(() =>
      expect(document.getElementById('entra-console-reconnect')).not.toBeNull()
    );
    expect(document.getElementById('entra-connection-method-chooser')).not.toBeNull();
    // The controls that need an existing connection stay out of the way.
    expect((document.getElementById('entra-console-rotate') as HTMLButtonElement)?.disabled).toBe(true);
  });

  it('discovers tenants onboarded after setup, from the console', async () => {
    // Discovery only ever existed on the setup wizard, which the console
    // replaces once setup is done — so a client onboarded later could never be
    // found again without hand-patching the build.
    window.history.replaceState({}, '', '/msp/settings/integrations/entra?tab=connection');
    discoverEntraManagedTenantsMock.mockResolvedValue({
      success: true,
      data: { discoveredTenantCount: 1, discoveredTenants: [{ managedTenantId: 'managed-3' }] },
    });

    renderConsole();

    await waitFor(() =>
      expect(document.getElementById('entra-console-run-discovery')).not.toBeNull()
    );
    const loadsBefore = getEntraConfirmedMappingsMock.mock.calls.length;

    fireEvent.click(document.getElementById('entra-console-run-discovery') as HTMLButtonElement);

    await waitFor(() => expect(discoverEntraManagedTenantsMock).toHaveBeenCalled());
    await waitFor(() =>
      expect(document.getElementById('entra-console-message')?.textContent).toBe(
        'Discovery completed. 1 tenant discovered.'
      )
    );
    // The newly discovered tenant is only useful once the console has re-read
    // what it can map.
    expect(getEntraConfirmedMappingsMock.mock.calls.length).toBeGreaterThan(loadsBefore);
  });

  it('says why a discovery failed rather than reporting nothing found', async () => {
    window.history.replaceState({}, '', '/msp/settings/integrations/entra?tab=connection');
    discoverEntraManagedTenantsMock.mockResolvedValue({
      error: 'CIPP returned 401',
    });

    renderConsole();

    await waitFor(() =>
      expect(document.getElementById('entra-console-run-discovery')).not.toBeNull()
    );
    fireEvent.click(document.getElementById('entra-console-run-discovery') as HTMLButtonElement);

    await waitFor(() =>
      expect(document.getElementById('entra-console-error')?.textContent).toBe('CIPP returned 401')
    );
    expect(document.getElementById('entra-console-message')).toBeNull();
  });

  it('summarises the overwrite rules that are actually in force', async () => {
    renderConsole();

    await waitFor(() =>
      expect(document.getElementById('entra-console-rail-overwrites')).not.toBeNull()
    );

    // Naming the rules that are on, rather than five rows of "Off".
    const summary = document.getElementById('entra-console-overwrites-summary');
    expect(summary?.textContent).toBe('Phone');

    // The card listed three of the five overwrite rules and never mentioned
    // inactivation — the only rule that defaults on, and the one that produces
    // the "Made inactive" number two cards to the left.
    expect(document.getElementById('entra-console-overwrites-inactivate')?.textContent).toContain(
      'marked inactive'
    );
  });

  it('names every overwrite rule that is on, including the two it used to omit', async () => {
    renderConsole(
      statusOf({
        fieldSyncConfig: {
          displayName: false,
          email: true,
          phone: false,
          role: false,
          upn: true,
          markInactiveWhenDisabled: false,
        },
      })
    );

    await waitFor(() =>
      expect(document.getElementById('entra-console-overwrites-summary')?.textContent).toBe(
        'Email, UPN'
      )
    );
    expect(document.getElementById('entra-console-overwrites-inactivate')?.textContent).toContain(
      'left alone'
    );
  });

  describe('CIPP connection details', () => {
    const cippStatus = (details: Record<string, unknown>) =>
      statusOf({
        connectionType: 'cipp',
        connectionDetails: {
          cippBaseUrl: 'https://cipp-api.example.net',
          directTenantId: null,
          directCredentialSource: null,
          directProfileId: null,
          directProfileName: null,
          directProfileMissing: false,
          ...details,
        } as EntraStatusResponse['connectionDetails'],
      });

    it('shows API-client identity on the connection tab and never a secret', async () => {
      window.history.replaceState({}, '', '/msp/settings/integrations/entra?tab=connection');
      renderConsole(
        cippStatus({ cippAuthType: 'api_client', cippClientId: 'client-id-1', cippDirectoryId: 'tenant-id-1' })
      );

      await waitFor(() =>
        expect(document.getElementById('entra-console-cipp-details')).not.toBeNull()
      );
      const details = document.getElementById('entra-console-cipp-details');
      expect(details?.textContent).toContain('API client');
      expect(details?.textContent).toContain('client-id-1');
      expect(details?.textContent).toContain('tenant-id-1');
      expect(document.getElementById('entra-console-cipp-legacy-badge')).toBeNull();
      expect(document.getElementById('entra-console-cipp-reconnect')).toBeNull();
      expect(document.body.innerHTML.toLowerCase()).not.toContain('clientsecret');
      expect(document.body.innerHTML.toLowerCase()).not.toContain('apitoken');
    });

    it('labels a legacy connection and Reconnect opens the dialog in reconnect mode', async () => {
      window.history.replaceState({}, '', '/msp/settings/integrations/entra?tab=connection');
      renderConsole(cippStatus({ cippAuthType: 'legacy_api_token' }));

      await waitFor(() =>
        expect(document.getElementById('entra-console-cipp-legacy-badge')).not.toBeNull()
      );
      expect(document.getElementById('entra-console-cipp-legacy-badge')?.textContent).toContain(
        'Legacy API key'
      );
      expect(document.getElementById('entra-console-cipp-legacy-notice')?.textContent).toContain(
        'keeps syncing unchanged'
      );
      expect(document.getElementById('entra-cipp-connect-dialog-stub')).toBeNull();

      fireEvent.click(document.getElementById('entra-console-cipp-reconnect') as HTMLButtonElement);

      const dialog = document.getElementById('entra-cipp-connect-dialog-stub');
      expect(dialog).not.toBeNull();
      expect(JSON.parse(dialog?.getAttribute('data-reconnect') ?? 'null')).toMatchObject({
        authType: 'legacy_api_token',
        apiUrl: 'https://cipp-api.example.net/api',
      });
    });

    it('shows the API URL the way CIPP and the connect dialog do, in one row', async () => {
      window.history.replaceState({}, '', '/msp/settings/integrations/entra?tab=connection');
      renderConsole(
        cippStatus({ cippAuthType: 'api_client', cippClientId: 'client-id-1', cippDirectoryId: 'tenant-id-1' })
      );

      await waitFor(() =>
        expect(document.getElementById('entra-console-cipp-api-url')).not.toBeNull()
      );
      const row = document.getElementById('entra-console-cipp-api-url');
      expect(row?.textContent).toContain('API URL');
      expect(row?.textContent).toContain('https://cipp-api.example.net/api');
      expect(document.body.textContent).not.toContain('CIPP server');
    });

    it('drops "Healthy" from the header as soon as Test connection fails', async () => {
      window.history.replaceState({}, '', '/msp/settings/integrations/entra?tab=connection');
      validateEntraCippConnectionMock.mockResolvedValue({ success: false, error: 'CIPP refused listusers.' });
      const onStatusChanged = vi.fn(async () => undefined);
      render(
        <EntraConsole
          status={cippStatus({ cippAuthType: 'api_client', cippClientId: 'c', cippDirectoryId: 't' })}
          cippAvailable
          onStatusChanged={onStatusChanged}
        />
      );

      await waitFor(() => expect(document.getElementById('entra-console-validate')).not.toBeNull());
      fireEvent.click(document.getElementById('entra-console-validate') as HTMLButtonElement);

      // The server records validation_failed; the console must re-read status
      // rather than keep the badge it had before the test.
      await waitFor(() => expect(onStatusChanged).toHaveBeenCalled());
      expect(validateEntraCippConnectionMock).toHaveBeenCalledTimes(1);
    });

    it('shows the legacy badge in the overview rail too', async () => {
      renderConsole(cippStatus({ cippAuthType: 'legacy_api_token' }));
      await waitFor(() =>
        expect(document.getElementById('entra-console-rail-cipp-legacy-badge')).not.toBeNull()
      );
    });
  });
});

afterEach(() => vi.useRealTimers());
