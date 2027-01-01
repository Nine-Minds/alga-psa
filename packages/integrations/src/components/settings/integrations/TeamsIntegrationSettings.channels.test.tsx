/**
 * @vitest-environment jsdom
 */
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import '@testing-library/jest-dom';

const getMicrosoftIntegrationStatusMock = vi.hoisted(() => vi.fn());
const getTeamsIntegrationStatusMock = vi.hoisted(() => vi.fn());
const getTeamsAppPackageStatusMock = vi.hoisted(() => vi.fn());
const saveTeamsIntegrationSettingsMock = vi.hoisted(() => vi.fn());
const runTeamsDiagnosticsMock = vi.hoisted(() => vi.fn());
const sendTeamsTestMessageMock = vi.hoisted(() => vi.fn());
const validateTeamsGraphCredentialsMock = vi.hoisted(() => vi.fn());
const probeTeamsGraphPermissionsMock = vi.hoisted(() => vi.fn());
const validateTeamsBotConnectorMock = vi.hoisted(() => vi.fn());
const validateTeamsChannelBotReadinessMock = vi.hoisted(() => vi.fn());
const listTeamsDiagnosticChannelsMock = vi.hoisted(() => vi.fn());
const sendTeamsTestChannelCardActionMock = vi.hoisted(() => vi.fn());
const listTeamsDeliveriesMock = vi.hoisted(() => vi.fn());
const listTeamsAuditEventsMock = vi.hoisted(() => vi.fn());

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn() }),
  useSearchParams: () => new URLSearchParams(window.location.search),
}));

vi.mock('../../../actions', () => ({
  getMicrosoftIntegrationStatus: (...args: unknown[]) => getMicrosoftIntegrationStatusMock(...args),
  getTeamsIntegrationStatus: (...args: unknown[]) => getTeamsIntegrationStatusMock(...args),
  getTeamsAppPackageStatus: (...args: unknown[]) => getTeamsAppPackageStatusMock(...args),
  saveTeamsIntegrationSettings: (...args: unknown[]) => saveTeamsIntegrationSettingsMock(...args),
  runTeamsDiagnostics: (...args: unknown[]) => runTeamsDiagnosticsMock(...args),
  sendTeamsTestMessage: (...args: unknown[]) => sendTeamsTestMessageMock(...args),
  validateTeamsGraphCredentials: (...args: unknown[]) => validateTeamsGraphCredentialsMock(...args),
  probeTeamsGraphPermissions: (...args: unknown[]) => probeTeamsGraphPermissionsMock(...args),
  validateTeamsBotConnector: (...args: unknown[]) => validateTeamsBotConnectorMock(...args),
  validateTeamsChannelBotReadiness: (...args: unknown[]) => validateTeamsChannelBotReadinessMock(...args),
  listTeamsDiagnosticChannels: (...args: unknown[]) => listTeamsDiagnosticChannelsMock(...args),
  sendTeamsTestChannelCardAction: (...args: unknown[]) => sendTeamsTestChannelCardActionMock(...args),
  listTeamsDeliveries: (...args: unknown[]) => listTeamsDeliveriesMock(...args),
  listTeamsAuditEvents: (...args: unknown[]) => listTeamsAuditEventsMock(...args),
}));

import { TeamsIntegrationSettings } from './TeamsIntegrationSettings';

function microsoftStatus() {
  return {
    success: true,
    baseUrl: 'https://psa.example.com',
    redirectUris: {
      teamsTab: 'https://psa.example.com/api/teams/auth/callback/tab',
      teamsBot: 'https://psa.example.com/api/teams/auth/callback/bot',
      teamsMessageExtension: 'https://psa.example.com/api/teams/auth/callback/message-extension',
    },
    scopes: { teams: ['openid', 'profile', 'offline_access'] },
    profiles: [
      {
        profileId: 'profile-1',
        displayName: 'Primary Profile',
        clientId: 'client-1',
        isArchived: false,
        readiness: {
          ready: true,
          clientIdConfigured: true,
          clientSecretConfigured: true,
          tenantIdConfigured: true,
          active: true,
        },
      },
    ],
  };
}

function buildIntegration(overrides: Record<string, unknown> = {}) {
  return {
    selectedProfileId: 'profile-1',
    installStatus: 'active',
    enabledCapabilities: ['personal_tab', 'personal_bot', 'message_extension', 'activity_notifications'],
    notificationCategories: ['assignment', 'customer_reply', 'approval_request', 'escalation', 'sla_risk'],
    notificationChannels: {},
    allowedActions: ['assign_ticket', 'add_note', 'reply_to_contact', 'log_time', 'approval_response'],
    appId: 'client-1',
    botId: 'client-1',
    packageMetadata: { baseUrl: 'https://psa.example.com' },
    lastError: null,
    defaultMeetingOrganizerUpn: null,
    defaultMeetingOrganizerObjectId: null,
    sendMeetingInvites: true,
    downloadRecordings: false,
    exposeRecordingsInPortal: false,
    botConnectorConfigured: true,
    botCredentialSource: 'env',
    ...overrides,
  };
}

function teamsStatus(overrides: Record<string, unknown> = {}) {
  return {
    success: true,
    integration: buildIntegration(overrides),
  };
}

describe('T019: TeamsIntegrationSettings channel capabilities, diagnostics readiness & test ticket card', () => {
  const originalScrollIntoView = Element.prototype.scrollIntoView;
  const originalHasPointerCapture = Element.prototype.hasPointerCapture;
  const originalReleasePointerCapture = Element.prototype.releasePointerCapture;

  beforeEach(() => {
    Element.prototype.scrollIntoView = vi.fn();
    Element.prototype.hasPointerCapture = vi.fn(() => false);
    Element.prototype.releasePointerCapture = vi.fn();

    getMicrosoftIntegrationStatusMock.mockResolvedValue(microsoftStatus());
    getTeamsIntegrationStatusMock.mockResolvedValue(teamsStatus());
    getTeamsAppPackageStatusMock.mockResolvedValue({ success: true, package: null });
    saveTeamsIntegrationSettingsMock.mockImplementation(async (input: any) => ({
      success: true,
      integration: buildIntegration({
        enabledCapabilities: input.enabledCapabilities,
        notificationCategories: input.notificationCategories,
        notificationChannels: input.notificationChannels ?? {},
        allowedActions: input.allowedActions,
      }),
    }));
    runTeamsDiagnosticsMock.mockResolvedValue({
      createdAt: '2026-12-09T12:00:00.000Z',
      overallStatus: 'pass',
      steps: [],
      recommendations: [],
    });
    sendTeamsTestMessageMock.mockResolvedValue({ status: 'sent', detail: 'Sent', deliveryId: 'd-1' });
    validateTeamsGraphCredentialsMock.mockResolvedValue({ status: 'ok' });
    probeTeamsGraphPermissionsMock.mockResolvedValue({
      status: 'ok',
      permissions: [{ permission: 'Calendars.ReadWrite', granted: true }],
      channelDiscoveryPermissions: [
        { permission: 'Team.ReadBasic.All', granted: true },
        { permission: 'Channel.ReadBasic.All', granted: false },
      ],
      missingChannelDiscoveryPermissions: ['Channel.ReadBasic.All'],
    });
    validateTeamsBotConnectorMock.mockResolvedValue({ status: 'ok', appId: 'client-1' });
    validateTeamsChannelBotReadinessMock.mockResolvedValue({
      status: 'setup_required',
      reason: 'missing_permissions',
      message: 'Grant admin consent for Channel.ReadBasic.All in the Azure app registration to enable Teams channel discovery.',
      checks: {
        integrationActive: true,
        channelBotEnabled: true,
        botConnectorConfigured: true,
        graphChannelDiscoveryGranted: false,
        hasInstalledChannels: true,
      },
      permissions: [
        { permission: 'Team.ReadBasic.All', granted: true },
        { permission: 'Channel.ReadBasic.All', granted: false },
      ],
      missingPermissions: ['Channel.ReadBasic.All'],
      installedChannelCount: 2,
      remediationMessages: [
        'Grant admin consent for Channel.ReadBasic.All in the Azure app registration to enable Teams channel discovery.',
      ],
    });
    listTeamsDiagnosticChannelsMock.mockResolvedValue({
      status: 'ok',
      channels: [
        {
          channelId: '19:triage-channel-secret@thread.tacv2',
          teamId: '11111111-2222-3333-4444-555555555555',
          teamName: 'Service Desk',
          channelName: 'Customer Triage',
          displayName: 'Service Desk / Customer Triage',
          membershipType: 'standard',
          botInstalled: true,
          source: 'graph_and_bot',
        },
        {
          channelId: '19:escalations-channel-secret@thread.tacv2',
          teamId: '11111111-2222-3333-4444-666666666666',
          teamName: 'Service Desk',
          channelName: 'Escalations',
          displayName: 'Service Desk / Escalations',
          membershipType: 'standard',
          botInstalled: false,
          source: 'graph',
        },
      ],
      remediation: null,
      errorMessage: null,
    });
    sendTeamsTestChannelCardActionMock.mockResolvedValue({
      status: 'sent',
      detail: 'Teams test ticket card sent to Service Desk / Customer Triage.',
      providerMessageId: 'activity-123',
    });
    listTeamsDeliveriesMock.mockResolvedValue({ rows: [], nextCursor: null });
    listTeamsAuditEventsMock.mockResolvedValue({ rows: [], nextCursor: null });
  });

  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
    Element.prototype.scrollIntoView = originalScrollIntoView;
    Element.prototype.hasPointerCapture = originalHasPointerCapture;
    Element.prototype.releasePointerCapture = originalReleasePointerCapture;
  });

  it('toggles and saves channel_bot, new_ticket (with delivery channel select), and change_status, with updated channel_bot copy', async () => {
    const user = userEvent.setup();
    render(<TeamsIntegrationSettings />);

    await screen.findByText('Channel bot');
    expect(
      screen.getByText(/proactive interactive ticket cards in team channels/i)
    ).toBeInTheDocument();
    expect(
      screen.getByText(/visible to every channel member/i)
    ).toBeInTheDocument();

    const channelBotCheckbox = document.querySelector('#teams-capability-channel_bot') as HTMLInputElement;
    const newTicketCheckbox = document.querySelector('#teams-notification-new_ticket') as HTMLInputElement;
    const changeStatusCheckbox = document.querySelector('#teams-action-change_status') as HTMLInputElement;

    expect(channelBotCheckbox).not.toBeChecked();
    expect(newTicketCheckbox).not.toBeChecked();
    expect(changeStatusCheckbox).not.toBeChecked();
    expect(document.querySelector('#notification-channel-select-new-ticket')).not.toBeInTheDocument();

    await user.click(channelBotCheckbox);
    await user.click(newTicketCheckbox);
    await user.click(changeStatusCheckbox);

    expect(channelBotCheckbox).toBeChecked();
    expect(newTicketCheckbox).toBeChecked();
    expect(changeStatusCheckbox).toBeChecked();
    expect(document.querySelector('#notification-channel-select-new-ticket')).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'common:actions.saveChanges' }));

    await waitFor(() => {
      expect(saveTeamsIntegrationSettingsMock).toHaveBeenCalledWith(
        expect.objectContaining({
          enabledCapabilities: expect.arrayContaining(['channel_bot']),
          notificationCategories: expect.arrayContaining(['new_ticket']),
          allowedActions: expect.arrayContaining(['change_status']),
        })
      );
    });
  });

  it('preserves backend opt-in defaults when integration is null', async () => {
    getTeamsIntegrationStatusMock.mockResolvedValueOnce({
      success: true,
      integration: null,
    });

    render(<TeamsIntegrationSettings />);

    await screen.findByText('Channel bot');
    expect(document.querySelector('#teams-capability-personal_bot')).toBeChecked();
    expect(document.querySelector('#teams-capability-channel_bot')).not.toBeChecked();
    expect(document.querySelector('#teams-capability-group_chat_bot')).not.toBeChecked();
    expect(document.querySelector('#teams-capability-guest_ticket_submission')).not.toBeChecked();
    expect(document.querySelector('#teams-notification-assignment')).toBeChecked();
    expect(document.querySelector('#teams-notification-new_ticket')).not.toBeChecked();
    expect(document.querySelector('#teams-action-change_status')).toBeChecked();
  });

  it('renders Graph channel-discovery permission readiness badges, summary, and remediation in Diagnostics', async () => {
    const user = userEvent.setup();
    render(<TeamsIntegrationSettings />);

    await screen.findByText('Channel readiness & test ticket card');
    await user.click(screen.getByRole('button', { name: /Check channel readiness/i }));

    const readinessContainer = await waitFor(() => {
      const el = document.querySelector('#teams-channel-readiness-result');
      expect(el).toBeInTheDocument();
      return el as HTMLElement;
    });

    expect(validateTeamsChannelBotReadinessMock).toHaveBeenCalledTimes(1);
    expect(within(readinessContainer).getByText('Channel bot enabled')).toBeInTheDocument();
    expect(within(readinessContainer).getByText('2 installed channels')).toBeInTheDocument();

    const teamPerm = document.querySelector('#teams-channel-permission-team-readbasic-all') as HTMLElement;
    const channelPerm = document.querySelector('#teams-channel-permission-channel-readbasic-all') as HTMLElement;
    expect(teamPerm).toBeInTheDocument();
    expect(channelPerm).toBeInTheDocument();
    expect(within(teamPerm).getByText('Team.ReadBasic.All')).toBeInTheDocument();
    expect(within(teamPerm).getByText('Granted')).toBeInTheDocument();
    expect(within(channelPerm).getByText('Channel.ReadBasic.All')).toBeInTheDocument();
    expect(within(channelPerm).getByText('Missing')).toBeInTheDocument();

    const remediation = document.querySelector('#teams-channel-readiness-remediation') as HTMLElement;
    expect(remediation).toBeInTheDocument();
    expect(within(remediation).getByText(/Grant admin consent for Channel\.ReadBasic\.All/i)).toBeInTheDocument();
  });

  it('renders channelDiscoveryPermissions in the wizard graph-permissions probe output when present', async () => {
    getTeamsIntegrationStatusMock.mockResolvedValue(teamsStatus({ installStatus: 'install_pending' }));
    const user = userEvent.setup();
    render(<TeamsIntegrationSettings />);

    await screen.findByRole('button', { name: /Probe Graph permissions/i });
    await user.click(screen.getByRole('button', { name: /Probe Graph permissions/i }));

    const section = await waitFor(() => {
      const el = document.querySelector('#teams-wizard-channel-discovery-permissions');
      expect(el).toBeInTheDocument();
      return el as HTMLElement;
    });
    expect(within(section).getByText(/Channel discovery permissions/i)).toBeInTheDocument();
    expect(within(section).getByText('Team.ReadBasic.All')).toBeInTheDocument();
    expect(within(section).getByText('Channel.ReadBasic.All')).toBeInTheDocument();
  });

  it('loads channels with human-readable labels only (never raw thread IDs), shows app-not-installed hint, and sends a test ticket card with sent/skipped/failed feedback', async () => {
    const user = userEvent.setup();
    render(<TeamsIntegrationSettings />);

    await screen.findByRole('button', { name: /Load channels/i });
    await user.click(screen.getByRole('button', { name: /Load channels/i }));

    await waitFor(() => {
      expect(listTeamsDiagnosticChannelsMock).toHaveBeenCalledTimes(1);
    });

    // Human-readable "Team / Channel" label is displayed, and NO raw 19:...@thread.tacv2 ID or UUID appears in visible text.
    const channelSection = document.querySelector('#teams-test-channel-card-section') as HTMLElement;
    expect(within(channelSection).getByText('Service Desk / Customer Triage')).toBeInTheDocument();
    expect(within(channelSection).getByText('Bot installed')).toBeInTheDocument();
    expect(channelSection.textContent).not.toContain('19:triage-channel-secret@thread.tacv2');
    expect(channelSection.textContent).not.toContain('19:escalations-channel-secret@thread.tacv2');
    expect(channelSection.textContent).not.toContain('11111111-2222-3333-4444-555555555555');

    // Send test ticket card -> sent
    await user.click(screen.getByRole('button', { name: /Send test ticket card/i }));
    await waitFor(() => {
      expect(sendTeamsTestChannelCardActionMock).toHaveBeenCalledWith({
        channelId: '19:triage-channel-secret@thread.tacv2',
        containerId: '11111111-2222-3333-4444-555555555555',
        displayName: 'Service Desk / Customer Triage',
      });
    });
    expect(await screen.findByText('Teams test ticket card sent to Service Desk / Customer Triage.')).toBeInTheDocument();

    // Switch to channel without bot installed -> indicator & hint shown, skipped & failed feedback handled
    const trigger = document.querySelector('#teams-test-channel-select') as HTMLElement;
    await user.click(trigger);
    const secondOption = await screen.findByRole('option', { name: /Service Desk \/ Escalations/i });
    expect(secondOption.textContent).not.toContain('19:escalations-channel-secret@thread.tacv2');
    await user.click(secondOption);

    const notInstalledBanner = await waitFor(() => {
      const el = document.querySelector('#teams-test-channel-bot-not-installed');
      expect(el).toBeInTheDocument();
      return el as HTMLElement;
    });
    expect(within(notInstalledBanner).getByText('App not installed')).toBeInTheDocument();
    expect(within(notInstalledBanner).getByText(/Install the AlgaPSA Teams app in this team/i)).toBeInTheDocument();

    // Skipped feedback
    sendTeamsTestChannelCardActionMock.mockResolvedValueOnce({
      status: 'skipped',
      reason: 'capability_disabled',
      detail: 'Enable channel_bot',
      providerMessageId: null,
    });
    await user.click(screen.getByRole('button', { name: /Send test ticket card/i }));
    expect(
      await screen.findByText('Enable the Channel bot capability before sending a test ticket card.')
    ).toBeInTheDocument();

    // Failed feedback
    sendTeamsTestChannelCardActionMock.mockResolvedValueOnce({
      status: 'failed',
      detail: 'The AlgaPSA Teams app is not installed in the target team.',
      providerMessageId: null,
      errorCode: 'bot_not_installed_in_team',
      errorMessage: 'The AlgaPSA Teams app is not installed in the target team.',
      retryable: false,
    });
    await user.click(screen.getByRole('button', { name: /Send test ticket card/i }));
    expect(
      await screen.findByText('The AlgaPSA Teams app is not installed in the target team.')
    ).toBeInTheDocument();
  });

  it('surfaces structured missing_permissions remediation when channel discovery returns 403 and disables channel controls when inactive', async () => {
    listTeamsDiagnosticChannelsMock.mockResolvedValueOnce({
      status: 'missing_permissions',
      channels: [],
      remediation: {
        code: 'graph_channel_permissions_missing',
        missingPermissions: ['Team.ReadBasic.All', 'Channel.ReadBasic.All'],
        message: 'Microsoft Graph denied Teams channel discovery (403). Grant admin consent for Team.ReadBasic.All and Channel.ReadBasic.All.',
        settingsPath: '/msp/settings/integrations',
      },
      errorMessage: 'Microsoft Graph denied Teams channel discovery (403).',
    });

    const user = userEvent.setup();
    render(<TeamsIntegrationSettings />);

    await screen.findByRole('button', { name: /Load channels/i });
    await user.click(screen.getByRole('button', { name: /Load channels/i }));

    const remediationAlert = await waitFor(() => {
      const el = document.querySelector('#teams-channel-discovery-remediation');
      expect(el).toBeInTheDocument();
      return el as HTMLElement;
    });
    expect(within(remediationAlert).getByText('Team.ReadBasic.All')).toBeInTheDocument();
    expect(within(remediationAlert).getByText('Channel.ReadBasic.All')).toBeInTheDocument();
    expect(document.querySelector('#teams-test-channel-empty')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Send test ticket card/i })).toBeDisabled();

    // Inactive integration disables all channel diagnostic controls
    cleanup();
    getTeamsIntegrationStatusMock.mockResolvedValue(teamsStatus({ installStatus: 'install_pending' }));
    render(<TeamsIntegrationSettings />);
    await screen.findByText('Channel readiness & test ticket card');
    expect(screen.getByRole('button', { name: /Check channel readiness/i })).toBeDisabled();
    expect(screen.getByRole('button', { name: /Load channels/i })).toBeDisabled();
    expect(screen.getByRole('button', { name: /Send test ticket card/i })).toBeDisabled();
  });
});
