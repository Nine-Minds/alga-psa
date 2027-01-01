// @vitest-environment jsdom
import React from 'react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor, fireEvent } from '@testing-library/react';

const GUID = '11111111-2222-3333-4444-555555555555';

const mocks = vi.hoisted(() => ({
  runConnection: vi.fn(),
  runClients: vi.fn(),
  getMappings: vi.fn(),
}));

vi.mock('@alga-psa/integrations/actions', () => ({
  runEntraConnectionDiagnostics: mocks.runConnection,
  runEntraClientAccessDiagnostics: mocks.runClients,
  getEntraConfirmedMappings: mocks.getMappings,
}));

vi.mock('@alga-psa/ui/lib/i18n/client', async () => {
  const { createLocaleTranslationMock } = await import('../utils/localeTranslationMock');
  return createLocaleTranslationMock('msp/admin');
});

import { EntraDiagnosticsDialog } from '@ee/components/settings/integrations/entra/EntraDiagnosticsDialog';

const connectionReport = {
  createdAt: '2026-09-16T00:00:00.000Z',
  scope: 'connection' as const,
  summary: {
    connectionType: 'direct' as const,
    connectionStatus: 'connected',
    profileName: 'Partner App',
    partnerTenantId: GUID,
    authenticatedUpn: 'admin@partner.example',
    tokenExpiresAt: '2026-09-16T01:00:00.000Z',
    managedTenantCount: 2,
    mappedClientCount: 1,
    overallStatus: 'warn' as const,
  },
  steps: [
    {
      id: 'connection_row',
      title: 'Active Entra connection',
      status: 'pass' as const,
      startedAt: '2026-09-16T00:00:00.000Z',
      durationMs: 3,
      data: { status: 'connected' },
    },
    {
      id: 'token_refresh',
      title: 'Refresh the partner access token',
      status: 'fail' as const,
      startedAt: '2026-09-16T00:00:00.000Z',
      durationMs: 5,
      error: { message: 'grant expired', requestId: 'rid-1' },
    },
  ],
  clients: [],
  recommendations: [
    {
      code: 'refresh_token_invalid',
      severity: 'fail' as const,
      text: 'Reconnect Microsoft Entra to issue a new refresh token.',
      action: { kind: 'copy' as const, payload: 'reconnect' },
    },
  ],
  supportBundle: {
    createdAt: '2026-09-16T00:00:00.000Z',
    scope: 'connection',
    secrets: '<redacted>',
  },
};

describe('EntraDiagnosticsDialog', () => {
  beforeEach(() => {
    mocks.runConnection.mockReset();
    mocks.runClients.mockReset();
    mocks.getMappings.mockReset();
    mocks.getMappings.mockResolvedValue({ success: true, data: { mappings: [] } });
  });

  it('passes a navigation recommendation to the console callback', async () => {
    const onNavigate = vi.fn();
    mocks.runConnection.mockResolvedValue({
      success: true,
      data: {
        ...connectionReport,
        recommendations: [{
          code: 'review',
          severity: 'warn',
          text: 'Review ambiguous matches.',
          action: { kind: 'navigate', payload: 'review-queue' },
        }],
      },
    });
    render(<EntraDiagnosticsDialog isOpen onClose={vi.fn()} onNavigate={onNavigate} />);
    await screen.findByText('Review ambiguous matches.');
    fireEvent.click(document.getElementById('entra-diag-rec-review')!);
    expect(onNavigate).toHaveBeenCalledWith('review-queue');
  });

  it('renders API-client remedies from rec.text and keeps the legacy key text', async () => {
    const allowlist = "CIPP refused the tenant list (listtenants) with HTTP 403. This usually means our egress IP is not in the API client's allowlist: add our egress IPs under Allowed IP Ranges.";
    const html = 'CIPP answered with a web page instead of API data: the API URL is missing /api or points at the wrong host.';
    mocks.runConnection.mockResolvedValue({
      success: true,
      data: {
        ...connectionReport,
        recommendations: [
          { code: 'cipp_auth_rejected', severity: 'fail', text: allowlist },
          { code: 'cipp_html_response', severity: 'fail', text: html },
          {
            code: 'cipp_auth_rejected',
            severity: 'fail',
            text: 'legacy fallback text that the locale must override',
            messageKey: 'cippAuthRejected',
          },
        ],
      },
    });
    render(<EntraDiagnosticsDialog isOpen onClose={() => {}} />);
    await waitFor(() => {
      expect(screen.getByText(/egress IP is not in the API client's allowlist/)).toBeTruthy();
    });
    expect(screen.getByText(/missing \/api or points at the wrong host/)).toBeTruthy();
    // Legacy key path still renders the locale string.
    expect(screen.getByText(/CIPP rejected the legacy API key\. Reconnect with a CIPP API client/)).toBeTruthy();
    // The allowlist remedy is not replaced by the legacy-key text.
    expect(screen.getAllByText(/CIPP rejected the legacy API key/)).toHaveLength(1);
    // The stale "Settings > CIPP > API access" guidance is gone.
    expect(document.body.textContent).not.toContain('API access');
  });

  it('renders the token-mint failure with the classified message and its step title', async () => {
    const mint = 'Microsoft rejected the client secret for this API client (AADSTS7000215). Create a new secret in CIPP > Integrations > CIPP-API.';
    const scope = 'Microsoft would not issue a token for the CIPP API scope. Check the CIPP-API client configuration.';
    mocks.runConnection.mockResolvedValue({
      success: true,
      data: {
        ...connectionReport,
        steps: [
          ...connectionReport.steps,
          { id: 'cipp_token_mint', title: 'CIPP API token mint', status: 'fail' },
        ],
        recommendations: [
          { code: 'cipp_token_mint_failed', severity: 'fail', text: mint, messageKey: 'cippTokenMintFailed' },
          { code: 'cipp_token_scope_rejected', severity: 'fail', text: scope, messageKey: 'cippTokenScopeRejected' },
        ],
      },
    });
    render(<EntraDiagnosticsDialog isOpen onClose={() => {}} />);
    // The specific classified text (AADSTS code, remedy) survives; no generic locale copy replaces it.
    await waitFor(() => expect(screen.getByText(mint)).toBeTruthy());
    expect(screen.getByText(scope)).toBeTruthy();
    expect(screen.getAllByText('CIPP API token mint').length).toBeGreaterThan(0);
  });

  it('renders the overall badge, steps, and recommendations from a fixture', async () => {
    mocks.runConnection.mockResolvedValue({ success: true, data: connectionReport });
    render(<EntraDiagnosticsDialog isOpen onClose={() => {}} />);

    await waitFor(() => {
      expect(screen.getByText('Active Entra connection')).toBeTruthy();
    });
    expect(screen.getByText('Refresh the partner access token')).toBeTruthy();
    expect(screen.getByText(/Reconnect Microsoft Entra to issue a new refresh token/)).toBeTruthy();
  });

  it('shows the stored connection status and severity codes through their labels', async () => {
    mocks.runConnection.mockResolvedValue({
      success: true,
      data: {
        ...connectionReport,
        recommendations: [{ ...connectionReport.recommendations[0], severity: 'info' }],
      },
    });
    render(<EntraDiagnosticsDialog isOpen onClose={() => {}} />);

    await waitFor(() => expect(screen.getByText('Connected')).toBeTruthy());
    expect(screen.getByText('Info')).toBeTruthy();
  });

  it('shows client display names rather than GUIDs in the client table', async () => {
    mocks.runConnection.mockResolvedValue({ success: true, data: connectionReport });
    mocks.getMappings.mockResolvedValue({
      success: true,
      data: {
        mappings: [
          {
            managedTenantId: 'managed-1',
            entraTenantId: GUID,
            clientId: 'client-1',
            clientName: 'Acme Corp',
            displayName: 'Acme Tenant',
            primaryDomain: 'acme.example',
            sourceUserCount: 3,
            userCount: 3,
            userCountSource: 'discovery',
            userCountObservedAt: null,
            lastSyncedAt: null,
            lastRunStatus: null,
          },
        ],
      },
    });
    mocks.runClients.mockResolvedValue({
      success: true,
      data: {
        jobId: '',
        scope: 'clients',
        total: 1,
        completed: 1,
        isDone: true,
        expiresAt: '2026-09-16T00:10:00.000Z',
        clients: [
          {
            clientId: 'client-1',
            clientName: 'Acme Corp',
            entraTenantId: GUID,
            entraTenantDisplayName: 'Acme Tenant',
            overallStatus: 'pass',
            category: 'ok',
            remedy: null,
            steps: [],
            isComplete: true,
          },
        ],
        aggregate: { ok: 1, need_consent: 0, conditional_access: 0, missing_role: 0, other: 0 },
        overallStatus: 'pass',
        steps: [],
        recommendations: [],
      },
    });

    render(<EntraDiagnosticsDialog isOpen onClose={() => {}} />);

    await waitFor(() => {
      expect(document.getElementById('entra-diag-run-clients')).toBeTruthy();
    });
    fireEvent.click(document.getElementById('entra-diag-run-clients') as HTMLElement);

    await waitFor(() => {
      expect(screen.getByText('Acme Corp')).toBeTruthy();
    });
    expect(screen.getByText('Acme Tenant')).toBeTruthy();
    // The GUID belongs in expanded details, not the visible row.
    expect(screen.queryByText(GUID)).toBeNull();
  });

  it('copies the redacted support bundle', async () => {
    const writeText = vi.fn(async () => {});
    Object.assign(navigator, { clipboard: { writeText } });
    mocks.runConnection.mockResolvedValue({ success: true, data: connectionReport });
    render(<EntraDiagnosticsDialog isOpen onClose={() => {}} />);

    await waitFor(() => {
      expect(document.getElementById('entra-diag-copy-bundle')).toBeTruthy();
    });
    fireEvent.click(document.getElementById('entra-diag-copy-bundle') as HTMLElement);

    await waitFor(() => {
      expect(writeText).toHaveBeenCalled();
    });
    const copied = writeText.mock.calls[0][0] as string;
    // Default export redacts identifiers; correlation ids survive.
    expect(copied).not.toContain(GUID);
    expect(copied).toContain('"generatedAt"');

    // The explicit include-identifiers control retains them.
    writeText.mockClear();
    fireEvent.click(document.getElementById('entra-diag-export-identifiers') as HTMLElement);
    fireEvent.click(document.getElementById('entra-diag-copy-bundle') as HTMLElement);
    await waitFor(() => {
      expect(writeText).toHaveBeenCalled();
    });
    expect(writeText.mock.calls[0][0]).toContain(GUID);
  });

  it('defaults the picker to all mappings and disables the run button when cleared', async () => {
    mocks.runConnection.mockResolvedValue({ success: true, data: connectionReport });
    mocks.getMappings.mockResolvedValue({
      success: true,
      data: {
        mappings: [
          mappingFixture('c1', 'Client One'),
          mappingFixture('c2', 'Client Two'),
        ],
      },
    });
    render(<EntraDiagnosticsDialog isOpen onClose={() => {}} />);

    await waitFor(() => {
      expect(document.getElementById('entra-diag-client-c1')).toBeTruthy();
    });
    expect((document.getElementById('entra-diag-client-c1') as HTMLInputElement).checked).toBe(true);
    expect((document.getElementById('entra-diag-client-c2') as HTMLInputElement).checked).toBe(true);

    fireEvent.click(document.getElementById('entra-diag-clear') as HTMLElement);
    await waitFor(() => {
      expect((document.getElementById('entra-diag-run-clients') as HTMLButtonElement).disabled).toBe(true);
    });
  });

  it('requires confirmation above 20 selected clients', async () => {
    mocks.runConnection.mockResolvedValue({ success: true, data: connectionReport });
    mocks.getMappings.mockResolvedValue({
      success: true,
      data: {
        mappings: Array.from({ length: 21 }, (_, i) => mappingFixture(`c${i}`, `Client ${i}`)),
      },
    });
    render(<EntraDiagnosticsDialog isOpen onClose={() => {}} />);

    await waitFor(() => {
      expect(document.getElementById('entra-diag-run-clients')).toBeTruthy();
    });
    fireEvent.click(document.getElementById('entra-diag-run-clients') as HTMLElement);

    await waitFor(() => {
      expect(screen.getByText('Run diagnostics for many clients?')).toBeTruthy();
    });
    expect(mocks.runClients).not.toHaveBeenCalled();
  });

  it('folds multiple continuation batches and marks an incomplete client partial', async () => {
    mocks.runConnection.mockResolvedValue({ success: true, data: connectionReport });
    mocks.getMappings.mockResolvedValue({
      success: true,
      data: { mappings: [mappingFixture('c1', 'Client One'), mappingFixture('c2', 'Client Two')] },
    });
    mocks.runClients
      .mockResolvedValueOnce({
        success: true,
        data: {
          jobId: 'job-1',
          scope: 'clients',
          total: 2,
          completed: 1,
          isDone: false,
          expiresAt: '2026-09-16T00:10:00.000Z',
          clients: [clientFixture('c1', 'Client One', true)],
          aggregate: { ok: 1, need_consent: 0, conditional_access: 0, missing_role: 0, other: 0 },
          overallStatus: 'pass',
          steps: [],
          recommendations: [],
          startedAt: '2026-09-16T00:00:00.000Z',
          completedAt: null,
        },
      })
      .mockResolvedValueOnce({
        success: true,
        data: {
          jobId: '',
          scope: 'clients',
          total: 2,
          completed: 2,
          isDone: true,
          expiresAt: '2026-09-16T00:10:00.000Z',
          clients: [clientFixture('c2', 'Client Two', false)],
          aggregate: { ok: 1, need_consent: 0, conditional_access: 0, missing_role: 0, other: 1 },
          overallStatus: 'warn',
          steps: [],
          recommendations: [],
          startedAt: '2026-09-16T00:00:00.000Z',
          completedAt: '2026-09-16T00:01:00.000Z',
        },
      });

    render(<EntraDiagnosticsDialog isOpen onClose={() => {}} />);
    await waitFor(() => {
      expect(document.getElementById('entra-diag-run-clients')).toBeTruthy();
    });
    fireEvent.click(document.getElementById('entra-diag-run-clients') as HTMLElement);

    await waitFor(() => {
      expect(screen.getByText('Client One')).toBeTruthy();
      expect(screen.getByText('Client Two')).toBeTruthy();
    });
    expect(mocks.runClients).toHaveBeenCalledTimes(2);
    // The incomplete client is labelled partial, not green.
    expect(screen.getByText('Partial')).toBeTruthy();
  });

  it('clears prior client results when the dialog is reopened', async () => {
    mocks.runConnection.mockResolvedValue({ success: true, data: connectionReport });
    mocks.getMappings.mockResolvedValue({
      success: true,
      data: { mappings: [mappingFixture('c1', 'Client One')] },
    });
    mocks.runClients.mockResolvedValue({
      success: true,
      data: {
        jobId: '',
        scope: 'clients',
        total: 1,
        completed: 1,
        isDone: true,
        expiresAt: '2026-09-16T00:10:00.000Z',
        clients: [clientFixture('c1', 'Client One', true)],
        aggregate: { ok: 1, need_consent: 0, conditional_access: 0, missing_role: 0, other: 0 },
        overallStatus: 'pass',
        steps: [],
        recommendations: [],
        startedAt: '2026-09-16T00:00:00.000Z',
        completedAt: '2026-09-16T00:01:00.000Z',
      },
    });

    const view = render(<EntraDiagnosticsDialog isOpen onClose={() => {}} />);
    await waitFor(() => {
      expect(document.getElementById('entra-diag-run-clients')).toBeTruthy();
    });
    fireEvent.click(document.getElementById('entra-diag-run-clients') as HTMLElement);
    await waitFor(() => {
      expect(screen.getByText('Client One')).toBeTruthy();
    });

    view.rerender(<EntraDiagnosticsDialog isOpen={false} onClose={() => {}} />);
    await waitFor(() => {
      expect(screen.queryByText('Client One')).toBeNull();
    });
    view.rerender(<EntraDiagnosticsDialog isOpen onClose={() => {}} />);
    await waitFor(() => expect(mocks.runConnection).toHaveBeenCalledTimes(2));
    expect(screen.queryByText('Client One Tenant')).toBeNull();
    expect(mocks.runClients).toHaveBeenCalledTimes(1);
  });

  it('retains newly completed clients when a continuation limit returns a partial error', async () => {
    const writeText = vi.fn(async (_text: string) => {});
    Object.assign(navigator, { clipboard: { writeText } });
    mocks.runConnection.mockResolvedValue({ success: true, data: connectionReport });
    mocks.getMappings.mockResolvedValue({ success: true,
      data: { mappings: [mappingFixture('c1', 'Client One'), mappingFixture('c2', 'Client Two')] } });
    mocks.runClients.mockResolvedValue({ success: true, data: {
      total: 2, completed: 1, isDone: false, jobId: '',
      clients: [clientFixture('c1', 'Client One', true)],
      aggregate: { ok: 1, need_consent: 0, conditional_access: 0, missing_role: 0, other: 0 },
      error: 'The continuation exceeds its size limit. Select fewer clients.',
      recommendations: [],
    } });
    render(<EntraDiagnosticsDialog isOpen onClose={() => {}} />);
    await waitFor(() => expect(document.getElementById('entra-diag-run-clients')).toBeTruthy());
    fireEvent.click(document.getElementById('entra-diag-run-clients')!);
    await waitFor(() => expect(screen.getByText('Client One')).toBeTruthy());
    expect(screen.getByText(/continuation exceeds/)).toBeTruthy();
    fireEvent.click(document.getElementById('entra-diag-copy-bundle')!);
    await waitFor(() => expect(writeText).toHaveBeenCalled());
    expect(writeText.mock.calls[0][0]).toContain('Client One');
    expect(writeText.mock.calls[0][0]).toContain('"isComplete": false');
  });
});

function mappingFixture(clientId: string, clientName: string) {
  return {
    managedTenantId: `managed-${clientId}`,
    entraTenantId: `entra-${clientId}`,
    clientId,
    clientName,
    displayName: `${clientName} Tenant`,
    primaryDomain: `${clientId}.example`,
    sourceUserCount: 1,
    userCount: 1,
    userCountSource: 'discovery',
    userCountObservedAt: null,
    lastSyncedAt: null,
    lastRunStatus: null,
  };
}

function clientFixture(clientId: string, clientName: string, isComplete: boolean) {
  return {
    clientId,
    clientName,
    entraTenantId: `entra-${clientId}`,
    entraTenantDisplayName: `${clientName} Tenant`,
    overallStatus: 'pass',
    category: 'ok',
    remedy: null,
    steps: [],
    isComplete,
  };
}
