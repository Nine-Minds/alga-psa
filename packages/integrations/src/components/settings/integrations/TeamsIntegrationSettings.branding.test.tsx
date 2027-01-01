/**
 * @vitest-environment jsdom
 */
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import '@testing-library/jest-dom';

const actions = vi.hoisted(() => ({
  getMicrosoftIntegrationStatus: vi.fn(),
  getTeamsIntegrationStatus: vi.fn(),
  getTeamsAppPackageStatus: vi.fn(),
  saveTeamsIntegrationSettings: vi.fn(),
  runTeamsDiagnostics: vi.fn(),
  sendTeamsTestMessage: vi.fn(),
  listTeamsDeliveries: vi.fn(),
  listTeamsAuditEvents: vi.fn(),
  getTeamsBrandingSettings: vi.fn(),
  previewTeamsBrandingIcon: vi.fn(),
  saveTeamsBrandingSettings: vi.fn(),
}));

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn() }),
  useSearchParams: () => new URLSearchParams(window.location.search),
}));

vi.mock('../../../actions', () => actions);

import { TeamsIntegrationSettings } from './TeamsIntegrationSettings';

const BASE_URL = 'https://psa.example.com';
const TENANT_LOGO = 'data:image/png;base64,dGVuYW50';
const SAVED_ICON = 'data:image/png;base64,c2F2ZWQ=';
const UPLOADED = 'data:image/png;base64,dXBsb2Fk';
const outlineOf = (icon: string) => `${icon}#outline`;

const tenantBranding = {
  appName: 'Contoso',
  accentColor: '#8A4DEA',
  iconOrigin: 'tenant_logo',
  iconPreview: TENANT_LOGO,
  outlinePreview: outlineOf(TENANT_LOGO),
  outlineFallback: false,
};
const saved = {
  appName: 'Contoso IT Desk',
  accentColor: '#123ABC',
  iconOrigin: 'upload',
  iconPreview: SAVED_ICON,
  outlinePreview: outlineOf(SAVED_ICON),
  outlineFallback: false,
};

function settings(overrides: Record<string, unknown> = {}) {
  return {
    success: true,
    settings: {
      configured: true,
      enabled: false,
      revision: 0,
      saved: null,
      iconUnavailable: false,
      tenantBranding,
      ...overrides,
    },
  };
}

function teamsPackage(brandingRevision: number) {
  return {
    installStatus: 'active',
    selectedProfileId: 'profile-1',
    appId: 'client-1',
    botId: 'client-1',
    manifestVersion: '1.25',
    packageVersion: `1.2.${brandingRevision}`,
    brandingRevision,
    fileName: 'alga-psa-teams-t1.zip',
    baseUrl: BASE_URL,
    validDomains: ['psa.example.com'],
    webApplicationInfo: { id: 'client-1', resource: 'api://psa.example.com/teams/client-1' },
    deepLinks: { myWork: 'w', ticketTemplate: 't', projectTaskTemplate: 'p', approvalTemplate: 'a', timeEntryTemplate: 'e', contactTemplate: 'c' },
    manifest: { manifestVersion: '1.25' },
  };
}

function mockIntegration(packageMetadata: Record<string, unknown> | null) {
  actions.getTeamsIntegrationStatus.mockResolvedValue({
    success: true,
    integration: {
      selectedProfileId: 'profile-1',
      installStatus: 'active',
      enabledCapabilities: ['personal_tab'],
      notificationCategories: [],
      notificationChannels: {},
      allowedActions: [],
      appId: 'client-1',
      botId: 'client-1',
      packageMetadata,
      lastError: null,
      sendMeetingInvites: true,
      botConnectorConfigured: true,
    },
  });
}

const packageMetadata = (brandingRevision?: number) => ({
  baseUrl: BASE_URL,
  webApplicationInfo: { id: 'client-1' },
  ...(brandingRevision === undefined ? {} : { brandingRevision }),
});

const byId = <T extends HTMLElement = HTMLElement>(id: string) => document.querySelector<T>(`#${id}`);
const nameInput = () => byId<HTMLInputElement>('teams-branding-app-name')!;
const saveButton = () => screen.getByRole('button', { name: 'Save branding' });
const previewIcon = () => screen.getByRole('img', { name: 'App icon' });
const previewOutline = () => screen.getByRole('img', { name: 'Small app icon' });
const lastSave = () => actions.saveTeamsBrandingSettings.mock.calls.at(-1)![0] as FormData;

async function open() {
  const user = userEvent.setup();
  render(<TeamsIntegrationSettings />);
  // The first test pays for the cold render, which can pass waitFor's 1s default on CI.
  await waitFor(() => expect(byId('teams-branding-enabled')).toBeInTheDocument(), { timeout: 10_000 });
  return user;
}

beforeEach(() => {
  actions.getMicrosoftIntegrationStatus.mockResolvedValue({
    success: true,
    baseUrl: BASE_URL,
    redirectUris: {},
    scopes: { teams: [] },
    profiles: [{ profileId: 'profile-1', displayName: 'Primary', clientId: 'client-1', isArchived: false, readiness: { ready: true } }],
  });
  mockIntegration(null);
  actions.getTeamsBrandingSettings.mockResolvedValue(settings());
  actions.listTeamsDeliveries.mockResolvedValue({ rows: [], nextCursor: null });
  actions.listTeamsAuditEvents.mockResolvedValue({ rows: [], nextCursor: null });
});

afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});

describe('Teams app branding settings', () => {
  it('is off by default and shows no fields', async () => {
    await open();

    expect(byId('teams-branding-enabled')).not.toBeChecked();
    expect(nameInput()).not.toBeInTheDocument();
    expect(saveButton()).toBeDisabled();
  });

  it('cannot be turned on before Teams is set up', async () => {
    actions.getTeamsBrandingSettings.mockResolvedValue(settings({ configured: false }));
    await open();

    expect(byId('teams-branding-enabled')).toBeDisabled();
  });

  it('prefills from the tenant branding the first time and saves it', async () => {
    const user = await open();
    await user.click(byId('teams-branding-enabled')!);

    expect(nameInput()).toHaveValue('Contoso');
    expect(screen.getByRole('button', { name: '#8A4DEA' })).toBeInTheDocument();
    expect(previewIcon()).toHaveAttribute('src', TENANT_LOGO);
    expect(previewOutline()).toHaveAttribute('src', outlineOf(TENANT_LOGO));
    expect(byId('teams-branding-preview')).toHaveTextContent('Contoso');
    expect(screen.getByTestId('teams-branding-preview-color')).toHaveStyle({ backgroundColor: '#8A4DEA' });

    actions.saveTeamsBrandingSettings.mockResolvedValue(settings({ enabled: true, revision: 1, saved }));
    await user.click(saveButton());

    await waitFor(() => expect(byId('teams-branding-saved')).toBeInTheDocument());
    expect(Object.fromEntries(lastSave())).toEqual({
      enabled: 'true',
      appName: 'Contoso',
      accentColor: '#8A4DEA',
      iconSource: 'tenant_logo',
    });
    expect(nameInput()).toHaveValue('Contoso IT Desk');
  });

  it('brings the saved values back instead of prefilling again', async () => {
    actions.getTeamsBrandingSettings.mockResolvedValue(settings({ revision: 2, saved }));
    const user = await open();
    await user.click(byId('teams-branding-enabled')!);

    expect(nameInput()).toHaveValue('Contoso IT Desk');
    expect(previewIcon()).toHaveAttribute('src', SAVED_ICON);

    actions.saveTeamsBrandingSettings.mockResolvedValue(settings({ enabled: true, revision: 3, saved }));
    await user.click(saveButton());
    await waitFor(() => expect(actions.saveTeamsBrandingSettings).toHaveBeenCalled());
    expect(lastSave().get('iconSource')).toBe('keep');
  });

  it('sends only the switch when branding is turned off', async () => {
    actions.getTeamsBrandingSettings.mockResolvedValue(settings({ enabled: true, revision: 1, saved }));
    const user = await open();
    await user.click(byId('teams-branding-enabled')!);

    actions.saveTeamsBrandingSettings.mockResolvedValue(settings({ revision: 2, saved }));
    await user.click(saveButton());
    await waitFor(() => expect(actions.saveTeamsBrandingSettings).toHaveBeenCalled());
    expect(Object.fromEntries(lastSave())).toEqual({ enabled: 'false' });
  });

  it('shows a long tenant name in full with an error and does not save it', async () => {
    const appName = 'Northwind Managed Information Services';
    actions.getTeamsBrandingSettings.mockResolvedValue(settings({ tenantBranding: { ...tenantBranding, appName } }));
    const user = await open();
    await user.click(byId('teams-branding-enabled')!);

    expect(nameInput()).toHaveValue(appName);
    expect(screen.getByText(/Shorten the name/)).toBeInTheDocument();
    expect(saveButton()).toBeDisabled();

    fireEvent.change(nameInput(), { target: { value: 'x'.repeat(30) } });
    expect(screen.queryByText(/Shorten the name/)).not.toBeInTheDocument();
    expect(saveButton()).toBeEnabled();

    fireEvent.change(nameInput(), { target: { value: '  ' } });
    expect(saveButton()).toBeDisabled();
  });

  it('refills the form from the current tenant branding on reset, without saving', async () => {
    actions.getTeamsBrandingSettings.mockResolvedValueOnce(settings({ enabled: true, revision: 1, saved }));
    const user = await open();
    actions.getTeamsBrandingSettings.mockResolvedValue(
      settings({ enabled: true, revision: 1, saved, tenantBranding: { ...tenantBranding, appName: 'Contoso Group' } })
    );
    await user.click(screen.getByRole('button', { name: 'Reset to tenant branding' }));

    await waitFor(() => expect(nameInput()).toHaveValue('Contoso Group'));
    expect(previewIcon()).toHaveAttribute('src', TENANT_LOGO);
    expect(actions.saveTeamsBrandingSettings).not.toHaveBeenCalled();
    expect(saveButton()).toBeEnabled();
  });

  it('previews an uploaded icon, says when the small icon is the neutral one, and sends the file', async () => {
    actions.getTeamsBrandingSettings.mockResolvedValue(settings({ enabled: true, revision: 1, saved }));
    const user = await open();
    const file = new File(['image'], 'logo.png', { type: 'image/png' });

    actions.previewTeamsBrandingIcon.mockResolvedValueOnce({ success: false, iconError: 'unsupported' });
    await user.upload(byId<HTMLInputElement>('teams-branding-icon-file')!, file);
    await waitFor(() => expect(byId('teams-branding-icon-error')).toHaveTextContent(/cannot be used/));
    expect(previewIcon()).toHaveAttribute('src', SAVED_ICON);

    actions.previewTeamsBrandingIcon.mockResolvedValueOnce({ success: true, iconPreview: UPLOADED, outlinePreview: outlineOf(UPLOADED), outlineFallback: true });
    await user.upload(byId<HTMLInputElement>('teams-branding-icon-file')!, file);
    await waitFor(() => expect(previewIcon()).toHaveAttribute('src', UPLOADED));
    expect(previewOutline()).toHaveAttribute('src', outlineOf(UPLOADED));
    expect(byId('teams-branding-icon-error')).not.toBeInTheDocument();
    expect(byId('teams-branding-outline-notice')).toBeInTheDocument();

    actions.saveTeamsBrandingSettings.mockResolvedValue({ success: false, fieldErrors: { icon: 'too_large' } });
    await user.click(saveButton());
    await waitFor(() => expect(byId('teams-branding-icon-error')).toHaveTextContent(/too large/));
    expect(lastSave().get('iconSource')).toBe('upload');
    expect((lastSave().get('icon') as File).name).toBe('logo.png');
  });

  it('asks for a new upload when the saved icon cannot be read', async () => {
    actions.getTeamsBrandingSettings.mockResolvedValue(
      settings({ enabled: true, revision: 1, iconUnavailable: true, saved: { ...saved, iconPreview: null, outlinePreview: null } })
    );
    await open();

    expect(byId('teams-branding-icon-unavailable')).toBeInTheDocument();
  });
});

describe('Teams package warning after a branding change', () => {
  const warning = () => byId('teams-stale-manifest-warning');

  it('does not appear for a package from before branding existed', async () => {
    mockIntegration(packageMetadata());
    await open();
    expect(warning()).not.toBeInTheDocument();
  });

  it('appears after saving, clears after regenerating and appears again after turning branding off', async () => {
    mockIntegration(packageMetadata(1));
    actions.getTeamsBrandingSettings.mockResolvedValue(settings({ enabled: true, revision: 1, saved }));
    const user = await open();
    expect(warning()).not.toBeInTheDocument();

    fireEvent.change(nameInput(), { target: { value: 'Contoso Desk' } });
    actions.saveTeamsBrandingSettings.mockResolvedValue(
      settings({ enabled: true, revision: 2, saved: { ...saved, appName: 'Contoso Desk' } })
    );
    await user.click(saveButton());
    await waitFor(() => expect(warning()).toHaveTextContent(/upload it to Teams again/));

    actions.getTeamsAppPackageStatus.mockResolvedValue({ success: true, package: teamsPackage(2) });
    await user.click(screen.getByRole('button', { name: 'Regenerate package' }));
    await waitFor(() => expect(warning()).not.toBeInTheDocument());

    await user.click(byId('teams-branding-enabled')!);
    actions.saveTeamsBrandingSettings.mockResolvedValue(settings({ revision: 3, saved }));
    await user.click(saveButton());
    await waitFor(() => expect(warning()).toHaveTextContent(/upload it to Teams again/));
  });

  it('keeps the old text when the package is stale for another reason', async () => {
    mockIntegration({ ...packageMetadata(0), baseUrl: 'https://old.example.com' });
    actions.getTeamsBrandingSettings.mockResolvedValue(settings({ enabled: true, revision: 1, saved }));
    await open();
    await waitFor(() => expect(warning()).toHaveTextContent(/regenerate and re-upload/));
  });
});
