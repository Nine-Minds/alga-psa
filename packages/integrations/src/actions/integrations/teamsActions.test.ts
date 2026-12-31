import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const hoisted = vi.hoisted(() => {
  type MicrosoftProfileRecord = {
    tenant: string;
    profile_id: string;
    client_id: string;
    tenant_id: string;
    client_secret_ref: string;
    is_archived: boolean;
  };

  type TeamsIntegrationRecord = {
    tenant: string;
    selected_profile_id: string | null;
    install_status: 'not_configured' | 'install_pending' | 'active' | 'error';
    enabled_capabilities: string[];
    notification_categories: string[];
    allowed_actions: string[];
    app_id?: string | null;
    bot_id?: string | null;
	    package_metadata?: Record<string, unknown> | null;
	    last_error: string | null;
	    default_meeting_organizer_upn?: string | null;
	    default_meeting_organizer_object_id?: string | null;
	    send_meeting_invites?: boolean | null;
	    download_recordings?: boolean | null;
	    expose_recordings_in_portal?: boolean | null;
	    created_by: string | null;
    updated_by: string | null;
    created_at: string | Date;
    updated_at: string | Date;
  };

  type MicrosoftConsumerBindingRecord = {
    tenant: string;
    consumer_type: 'msp_sso' | 'email' | 'calendar' | 'teams';
    profile_id: string;
    created_by: string | null;
    updated_by: string | null;
    created_at: string | Date;
    updated_at: string | Date;
  };

  const state = {
    mockUser: { user_id: 'user-1', user_type: 'internal' } as any,
    mockCtx: { tenant: 'tenant-1' } as any,
    tenantSecrets: new Map<string, string>(),
    secretReads: 0,
    microsoftProfiles: [] as MicrosoftProfileRecord[],
    teamsIntegrations: [] as TeamsIntegrationRecord[],
    microsoftConsumerBindings: [] as MicrosoftConsumerBindingRecord[],
  };

  const clone = <T,>(value: T): T => JSON.parse(JSON.stringify(value));
  const matchesWhere = (row: Record<string, unknown>, conditions: Record<string, unknown>): boolean =>
    Object.entries(conditions).every(([key, value]) => row[key] === value);

  const createQuery = (table: string) => {
    const filters: Record<string, unknown>[] = [];

    const getRows = () => {
      if (table === 'microsoft_profiles') {
        return state.microsoftProfiles;
      }
      if (table === 'teams_integrations') {
        return state.teamsIntegrations;
      }
      if (table === 'microsoft_profile_consumer_bindings') {
        return state.microsoftConsumerBindings;
      }
      return [] as Array<Record<string, unknown>>;
    };

    const filteredRows = () => getRows().filter((row) => filters.every((filter) => matchesWhere(row, filter)));

    return {
      where(conditions: Record<string, unknown>) {
        filters.push(conditions);
        return this;
      },
      andWhere(callback: (builder: any) => void) {
        callback({
          whereNull: () => ({ orWhere: () => undefined }),
        });
        return this;
      },
      async first() {
        const row = filteredRows()[0];
        return row ? clone(row) : undefined;
      },
      async insert(values: Record<string, unknown> | Array<Record<string, unknown>>) {
        const rows = Array.isArray(values) ? values : [values];
        if (table === 'teams_integrations') {
          rows.forEach((row) => state.teamsIntegrations.push(clone(row) as TeamsIntegrationRecord));
        }
        if (table === 'microsoft_profile_consumer_bindings') {
          rows.forEach((row) => state.microsoftConsumerBindings.push(clone(row) as MicrosoftConsumerBindingRecord));
        }
        return rows.length;
      },
      async update(values: Record<string, unknown>) {
        const rows = filteredRows();
        rows.forEach((row) => Object.assign(row, values));
        return rows.length;
      },
      async select(..._args: unknown[]) {
        return filteredRows().map((row) => clone(row));
      },
    };
  };

  const knexMock: any = ((table: string) => createQuery(table)) as any;
  knexMock.fn = {
    now: vi.fn(() => 'now()'),
  };

	  return {
	    state,
	    hasPermissionMock: vi.fn(async (..._args: unknown[]) => true),
	    fetchMock: vi.fn(),
	    knexMock,
	  };
	});

const { microsoftProfiles, teamsIntegrations, microsoftConsumerBindings, tenantSecrets } = hoisted.state;
const { hasPermissionMock, fetchMock, knexMock } = hoisted;

const DEFAULT_MEETING_SETTINGS = {
  defaultMeetingOrganizerUpn: null,
  defaultMeetingOrganizerObjectId: null,
  sendMeetingInvites: true,
  downloadRecordings: false,
  exposeRecordingsInPortal: false,
  notificationChannels: {},
};

vi.mock('@alga-psa/auth/withAuth', () => ({
  withAuth:
    (action: (...args: any[]) => Promise<unknown>) =>
    (...args: any[]) =>
      action(hoisted.state.mockUser, hoisted.state.mockCtx, ...args),
}));

vi.mock('@alga-psa/auth/rbac', () => ({
  hasPermission: hoisted.hasPermissionMock,
}));

vi.mock('@alga-psa/db', () => ({
  createTenantKnex: async () => ({ knex: hoisted.knexMock }),
  tenantDb: (conn: any, tenant: string) => ({
    table: (table: string) => conn(table).where({ tenant }),
    unscoped: (table: string) => conn(table),
  }),
}));

vi.mock('@alga-psa/core/secrets', () => ({
  getSecretProviderInstance: async () => ({
    getTenantSecret: async (tenant: string, secretRef: string) => {
      hoisted.state.secretReads += 1;
      return tenantSecrets.get(`${tenant}:${secretRef}`) || null;
    },
  }),
}));

vi.mock('./providerReadiness', () => ({
  getMicrosoftProfileReadiness: vi.fn(async (tenant: string, config: any) => {
    const secret = tenantSecrets.get(`${tenant}:${config.clientSecretRef}`) || null;
    const ready = Boolean(config.clientId && config.tenantId && secret && !config.isArchived);
    return {
      ready,
      clientIdConfigured: Boolean(config.clientId),
      clientSecretConfigured: Boolean(secret),
      tenantIdConfigured: Boolean(config.tenantId),
      active: !config.isArchived,
    };
  }),
}));

import {
  getTeamsIntegrationExecutionState,
  getTeamsIntegrationStatus,
  listTeamsDiagnosticChannels,
  runTeamsDiagnostics,
  saveTeamsIntegrationSettings,
  sendTeamsTestChannelCardAction,
  sendTeamsTestMessage,
  validateTeamsChannelBotReadiness,
} from './teamsActions';

function addMicrosoftProfile({
  tenant,
  profileId,
  clientId,
  tenantId,
  secretRef,
  archived = false,
}: {
  tenant: string;
  profileId: string;
  clientId: string;
  tenantId: string;
  secretRef: string;
  archived?: boolean;
}) {
  microsoftProfiles.push({
    tenant,
    profile_id: profileId,
    client_id: clientId,
    tenant_id: tenantId,
    client_secret_ref: secretRef,
    is_archived: archived,
  });
}

describe('Teams integration actions', () => {
  const originalEdition = process.env.NEXT_PUBLIC_EDITION;

  beforeEach(() => {
    hoisted.state.mockUser = { user_id: 'user-1', user_type: 'internal' };
    hoisted.state.mockCtx = { tenant: 'tenant-1' };
    process.env.NEXT_PUBLIC_EDITION = 'enterprise';
    delete process.env.TEAMS_BOT_APP_ID;
    delete process.env.TEAMS_BOT_APP_TENANT_ID;
    delete process.env.TEAMS_BOT_APP_PASSWORD;
    microsoftProfiles.length = 0;
    teamsIntegrations.length = 0;
    microsoftConsumerBindings.length = 0;
    tenantSecrets.clear();
    hoisted.state.secretReads = 0;
    hasPermissionMock.mockClear();
    hasPermissionMock.mockResolvedValue(true);
    fetchMock.mockReset();
    fetchMock.mockResolvedValue(new Response(JSON.stringify({ access_token: 'graph-token' }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    }));
    Object.defineProperty(globalThis, 'fetch', {
      configurable: true,
      writable: true,
      value: fetchMock,
    });
  });

  afterEach(() => {
    if (originalEdition === undefined) {
      delete process.env.NEXT_PUBLIC_EDITION;
    } else {
      process.env.NEXT_PUBLIC_EDITION = originalEdition;
    }
  });

  it('T031/T035/T223/T224/T433: returns an EE-unavailable result before permissions or database access in CE mode', async () => {
    process.env.NEXT_PUBLIC_EDITION = 'community';

    const result = await getTeamsIntegrationStatus();

    expect(result).toEqual({
      success: false,
      error: 'Microsoft Teams integration is only available in Enterprise Edition.',
    });
    expect(hasPermissionMock).not.toHaveBeenCalled();
  });

  it('diagnostics actions return unavailable results instead of throwing in CE mode', async () => {
    process.env.NEXT_PUBLIC_EDITION = 'community';

    const diagnostics = await runTeamsDiagnostics();
    const testMessage = await sendTeamsTestMessage();

    expect(diagnostics.overallStatus).toBe('fail');
    expect(diagnostics.steps).toEqual([
      expect.objectContaining({
        id: 'availability',
        status: 'fail',
        detail: 'Microsoft Teams integration is only available in Enterprise Edition.',
      }),
    ]);
    expect(testMessage).toEqual({
      status: 'skipped',
      reason: 'ee_unavailable',
      detail: 'Microsoft Teams integration is only available in Enterprise Edition.',
      deliveryId: null,
    });

    const channelCard = await sendTeamsTestChannelCardAction({
      channelId: '19:chan-ce@thread.tacv2',
    });
    const channelReadiness = await validateTeamsChannelBotReadiness();
    const diagnosticChannels = await listTeamsDiagnosticChannels();
    expect(channelCard).toEqual({
      status: 'skipped',
      reason: 'ee_unavailable',
      detail: 'Microsoft Teams integration is only available in Enterprise Edition.',
      providerMessageId: null,
    });
    expect(channelReadiness).toMatchObject({
      status: 'failed',
      reason: 'feature_disabled',
      message: 'Microsoft Teams integration is only available in Enterprise Edition.',
      installedChannelCount: 0,
    });
    expect(diagnosticChannels).toEqual({
      status: 'profile_not_ready',
      channels: [],
      remediation: null,
      errorMessage: 'Microsoft Teams integration is only available in Enterprise Edition.',
    });
    expect(hasPermissionMock).not.toHaveBeenCalled();
  });

  it('T083/T084: keeps the Teams integration record tenant-scoped and returns defaults when missing', async () => {
    addMicrosoftProfile({
      tenant: 'tenant-2',
      profileId: 'profile-tenant-2',
      clientId: 'tenant-two-client',
      tenantId: 'tenant-two-guid',
      secretRef: 'tenant-two-secret-ref',
    });
    tenantSecrets.set('tenant-2:tenant-two-secret-ref', 'tenant-two-secret');

    hoisted.state.mockCtx = { tenant: 'tenant-2' };
    await saveTeamsIntegrationSettings({
      selectedProfileId: 'profile-tenant-2',
      installStatus: 'install_pending',
    });

    hoisted.state.mockCtx = { tenant: 'tenant-1' };
    const tenantOneStatus = await getTeamsIntegrationStatus();
    expect(tenantOneStatus).toEqual({
      success: true,
      integration: {
        selectedProfileId: null,
        installStatus: 'not_configured',
        enabledCapabilities: ['personal_tab', 'personal_bot', 'message_extension', 'activity_notifications'],
        notificationCategories: ['assignment', 'customer_reply', 'approval_request', 'escalation', 'sla_risk'],
        allowedActions: ['assign_ticket', 'add_note', 'reply_to_contact', 'log_time', 'approval_response', 'change_status'],
        appId: null,
	        botId: null,
	        packageMetadata: null,
	        lastError: null,
	        ...DEFAULT_MEETING_SETTINGS,
	        botConnectorConfigured: false,
	        botCredentialSource: 'env',
	      },
	    });

    expect(teamsIntegrations.filter((row) => row.tenant === 'tenant-1')).toHaveLength(0);
    expect(teamsIntegrations.filter((row) => row.tenant === 'tenant-2')).toHaveLength(1);
  });

  it('T085/T087/T089/T091/T093/T227/T228/T253/T255: stores selected profile, install status, capabilities, notification categories, and allowed actions', async () => {
    addMicrosoftProfile({
      tenant: 'tenant-1',
      profileId: 'profile-1',
      clientId: 'tenant-one-client',
      tenantId: 'tenant-one-guid',
      secretRef: 'tenant-one-secret-ref',
    });
    tenantSecrets.set('tenant-1:tenant-one-secret-ref', 'tenant-one-secret');

    const saved = await saveTeamsIntegrationSettings({
      selectedProfileId: 'profile-1',
      installStatus: 'active',
      enabledCapabilities: ['personal_tab', 'message_extension'],
      notificationCategories: ['assignment', 'approval_request'],
      allowedActions: ['assign_ticket', 'log_time'],
    });

    expect(saved).toEqual({
      success: true,
      integration: {
        selectedProfileId: 'profile-1',
        installStatus: 'active',
        enabledCapabilities: ['personal_tab', 'message_extension'],
        notificationCategories: ['assignment', 'approval_request'],
        allowedActions: ['assign_ticket', 'log_time'],
        appId: null,
	        botId: null,
	        packageMetadata: null,
	        lastError: null,
	        ...DEFAULT_MEETING_SETTINGS,
	        botConnectorConfigured: false,
	        botCredentialSource: 'env',
	      },
	    });

    const reloaded = await getTeamsIntegrationStatus();
    expect(reloaded).toEqual(saved);
  });

  it('T006: excludes opt-in new_ticket category from defaults while preserving it when explicitly saved', async () => {
    addMicrosoftProfile({
      tenant: 'tenant-1',
      profileId: 'profile-1',
      clientId: 'tenant-one-client',
      tenantId: 'tenant-one-guid',
      secretRef: 'tenant-one-secret-ref',
    });
    tenantSecrets.set('tenant-1:tenant-one-secret-ref', 'tenant-one-secret');

    const initialStatus = await getTeamsIntegrationStatus();
    expect(initialStatus.success).toBe(true);
    expect(initialStatus.integration?.notificationCategories).not.toContain('new_ticket');

    const saved = await saveTeamsIntegrationSettings({
      selectedProfileId: 'profile-1',
      installStatus: 'active',
      notificationCategories: ['assignment', 'customer_reply', 'new_ticket'],
    });
    expect(saved.success).toBe(true);
    expect(saved.integration?.notificationCategories).toEqual(['assignment', 'customer_reply', 'new_ticket']);

    const reloaded = await getTeamsIntegrationStatus();
    expect(reloaded.success).toBe(true);
    expect(reloaded.integration?.notificationCategories).toEqual(['assignment', 'customer_reply', 'new_ticket']);
  });

  it.each([
    ['production', 'true'], ['development', undefined], ['development', 'false'], ['staging', 'staging'],
  ])('workspace keeps live Microsoft defaults in %s with emulator gate %s', async (nodeEnv, gate) => {
    try {
      vi.stubEnv('NODE_ENV', nodeEnv);
      vi.stubEnv('TEAMS_EMULATOR_MODE', gate);
      vi.stubEnv('MICROSOFT_GRAPH_BASE_URL', 'http://untrusted.invalid/v1.0');
      vi.stubEnv('MICROSOFT_LOGIN_BASE_URL', 'http://untrusted.invalid');
      addMicrosoftProfile({ tenant: 'tenant-1', profileId: 'profile-1', clientId: 'organizer-client',
        tenantId: 'organizer-tenant', secretRef: 'organizer-secret-ref' });
      tenantSecrets.set('tenant-1:organizer-secret-ref', 'organizer-secret');
      fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ access_token: 'graph-token' }), { status: 200 }))
        .mockResolvedValueOnce(new Response(JSON.stringify({ id: 'organizer-object' }), { status: 200 }));
      expect(await saveTeamsIntegrationSettings({ selectedProfileId: 'profile-1', installStatus: 'install_pending',
        defaultMeetingOrganizerUpn: 'scheduler@acme.com' })).toMatchObject({ success: true });
      expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([
        'https://login.microsoftonline.com/organizer-tenant/oauth2/v2.0/token',
        'https://graph.microsoft.com/v1.0/users/scheduler%40acme.com',
      ]);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('T072/T073: resolves the meeting organizer object id and stores recording toggles', async () => {
    addMicrosoftProfile({
      tenant: 'tenant-1',
      profileId: 'profile-1',
      clientId: 'tenant-one-client',
      tenantId: 'tenant-one-guid',
      secretRef: 'tenant-one-secret-ref',
    });
    tenantSecrets.set('tenant-1:tenant-one-secret-ref', 'tenant-one-secret');
    fetchMock
      .mockResolvedValueOnce(new Response(JSON.stringify({ access_token: 'graph-token' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ id: 'organizer-object-1' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }));

    const saved = await saveTeamsIntegrationSettings({
      selectedProfileId: 'profile-1',
      installStatus: 'install_pending',
      defaultMeetingOrganizerUpn: 'scheduler@acme.com',
      sendMeetingInvites: false,
      downloadRecordings: true,
      exposeRecordingsInPortal: true,
    });

    expect(saved).toEqual({
      success: true,
      integration: expect.objectContaining({
        defaultMeetingOrganizerUpn: 'scheduler@acme.com',
        defaultMeetingOrganizerObjectId: 'organizer-object-1',
        sendMeetingInvites: false,
        downloadRecordings: true,
        exposeRecordingsInPortal: true,
      }),
    });
    expect(fetchMock).toHaveBeenNthCalledWith(
      2,
      'https://graph.microsoft.com/v1.0/users/scheduler%40acme.com',
      expect.objectContaining({
        headers: {
          Authorization: 'Bearer graph-token',
        },
      })
    );
    expect(teamsIntegrations[0]).toMatchObject({
      default_meeting_organizer_upn: 'scheduler@acme.com',
      default_meeting_organizer_object_id: 'organizer-object-1',
      send_meeting_invites: false,
      download_recordings: true,
      expose_recordings_in_portal: true,
    });
  });

  it('saves unrelated settings without re-resolving an unchanged meeting organizer', async () => {
    addMicrosoftProfile({
      tenant: 'tenant-1',
      profileId: 'profile-1',
      clientId: 'tenant-one-client',
      tenantId: 'tenant-one-guid',
      secretRef: 'tenant-one-secret-ref',
    });
    tenantSecrets.set('tenant-1:tenant-one-secret-ref', 'tenant-one-secret');
    fetchMock
      .mockResolvedValueOnce(new Response(JSON.stringify({ access_token: 'graph-token' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ id: 'organizer-object-1' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }));

    await saveTeamsIntegrationSettings({
      selectedProfileId: 'profile-1',
      installStatus: 'install_pending',
      enabledCapabilities: ['personal_tab', 'channel_bot'],
      defaultMeetingOrganizerUpn: 'scheduler@acme.com',
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);

    // Graph is now unreachable (expired secret, revoked consent, outage). The
    // settings form still posts every field, so an unchanged organizer must not
    // drag a live Microsoft round-trip into an unrelated capability edit.
    fetchMock.mockRejectedValue(new Error('graph is unreachable'));

    const saved = await saveTeamsIntegrationSettings({
      selectedProfileId: 'profile-1',
      installStatus: 'install_pending',
      enabledCapabilities: ['personal_tab'],
      defaultMeetingOrganizerUpn: 'scheduler@acme.com',
    });

    expect(saved).toEqual({
      success: true,
      integration: expect.objectContaining({
        enabledCapabilities: ['personal_tab'],
        defaultMeetingOrganizerUpn: 'scheduler@acme.com',
        defaultMeetingOrganizerObjectId: 'organizer-object-1',
      }),
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(teamsIntegrations[0]).toMatchObject({
      enabled_capabilities: JSON.stringify(['personal_tab']),
      default_meeting_organizer_upn: 'scheduler@acme.com',
      default_meeting_organizer_object_id: 'organizer-object-1',
    });
  });

  it('defaults sendMeetingInvites to true for rows created before the column existed and keeps the stored value when the input omits it', async () => {
    addMicrosoftProfile({
      tenant: 'tenant-1',
      profileId: 'profile-1',
      clientId: 'tenant-one-client',
      tenantId: 'tenant-one-guid',
      secretRef: 'tenant-one-secret-ref',
    });
    tenantSecrets.set('tenant-1:tenant-one-secret-ref', 'tenant-one-secret');

    teamsIntegrations.push({
      tenant: 'tenant-1',
      selected_profile_id: 'profile-1',
      install_status: 'active',
      enabled_capabilities: ['personal_tab'],
      notification_categories: ['assignment'],
      allowed_actions: ['assign_ticket'],
      app_id: null,
      bot_id: null,
      package_metadata: null,
      last_error: null,
      created_by: 'user-1',
      updated_by: 'user-1',
      created_at: '2026-03-08T00:00:00.000Z',
      updated_at: '2026-03-08T00:00:00.000Z',
    });

    await expect(getTeamsIntegrationStatus()).resolves.toEqual({
      success: true,
      integration: expect.objectContaining({ sendMeetingInvites: true }),
    });

    const disabled = await saveTeamsIntegrationSettings({ sendMeetingInvites: false });
    expect(disabled).toEqual({
      success: true,
      integration: expect.objectContaining({ sendMeetingInvites: false }),
    });
    expect(teamsIntegrations[0]).toMatchObject({ send_meeting_invites: false });

    const resaved = await saveTeamsIntegrationSettings({});
    expect(resaved).toEqual({
      success: true,
      integration: expect.objectContaining({ sendMeetingInvites: false }),
    });
    expect(teamsIntegrations[0]).toMatchObject({ send_meeting_invites: false });
  });

  it('T086/T088/T090/T092/T094/T228/T254/T256: rejects missing, archived, or unready profiles and unsupported install states', async () => {
    const missingProfile = await saveTeamsIntegrationSettings({
      selectedProfileId: 'missing-profile',
      installStatus: 'install_pending',
    });
    expect(missingProfile).toEqual({
      success: false,
      error: 'Selected Microsoft profile was not found',
    });

    addMicrosoftProfile({
      tenant: 'tenant-1',
      profileId: 'archived-profile',
      clientId: 'archived-client',
      tenantId: 'archived-guid',
      secretRef: 'archived-secret-ref',
      archived: true,
    });

    const archivedProfile = await saveTeamsIntegrationSettings({
      selectedProfileId: 'archived-profile',
      installStatus: 'install_pending',
    });
    expect(archivedProfile).toEqual({
      success: false,
      error: 'Archived Microsoft profiles cannot be selected for Teams',
    });

    addMicrosoftProfile({
      tenant: 'tenant-1',
      profileId: 'unready-profile',
      clientId: 'unready-client',
      tenantId: 'unready-guid',
      secretRef: 'unready-secret-ref',
    });

    const unreadyActivation = await saveTeamsIntegrationSettings({
      selectedProfileId: 'unready-profile',
      installStatus: 'active',
    });
    expect(unreadyActivation).toEqual({
      success: false,
      error: 'Selected Microsoft profile is not ready for Teams setup',
    });

    const unsupportedStatus = await saveTeamsIntegrationSettings({
      installStatus: 'unsupported' as any,
    });
    expect(unsupportedStatus).toEqual({
      success: false,
      error: 'Unsupported Teams install status',
    });
  });

  it('T143/T144: changing the selected Teams profile invalidates stale package metadata and resets active install state to install-pending', async () => {
    addMicrosoftProfile({
      tenant: 'tenant-1',
      profileId: 'profile-1',
      clientId: 'tenant-one-client',
      tenantId: 'tenant-one-guid',
      secretRef: 'tenant-one-secret-ref',
    });
    addMicrosoftProfile({
      tenant: 'tenant-1',
      profileId: 'profile-2',
      clientId: 'tenant-two-client',
      tenantId: 'tenant-two-guid',
      secretRef: 'tenant-two-secret-ref',
    });
    tenantSecrets.set('tenant-1:tenant-one-secret-ref', 'tenant-one-secret');
    tenantSecrets.set('tenant-1:tenant-two-secret-ref', 'tenant-two-secret');

    teamsIntegrations.push({
      tenant: 'tenant-1',
      selected_profile_id: 'profile-1',
      install_status: 'active',
      enabled_capabilities: ['personal_tab'],
      notification_categories: ['assignment'],
      allowed_actions: ['assign_ticket'],
      app_id: 'tenant-one-client',
      bot_id: 'tenant-one-client',
      package_metadata: {
        fileName: 'alga-psa-teams-tenant-1.zip',
      },
      last_error: 'previous package error',
      created_by: 'user-1',
      updated_by: 'user-1',
      created_at: new Date('2026-03-07T10:00:00.000Z'),
      updated_at: new Date('2026-03-07T10:00:00.000Z'),
    });

    const saved = await saveTeamsIntegrationSettings({
      selectedProfileId: 'profile-2',
      installStatus: 'active',
    });

    expect(saved).toEqual({
      success: true,
      integration: {
        selectedProfileId: 'profile-2',
        installStatus: 'install_pending',
        enabledCapabilities: ['personal_tab'],
        notificationCategories: ['assignment'],
        allowedActions: ['assign_ticket'],
        appId: null,
	        botId: null,
	        packageMetadata: null,
	        lastError: null,
	        ...DEFAULT_MEETING_SETTINGS,
	        botConnectorConfigured: false,
	        botCredentialSource: 'env',
	      },
	    });
  });

  it('T191/T192/T255/T256: delegates execution-state reads into the EE implementation while preserving the existing shared result shape', async () => {
    teamsIntegrations.push({
      tenant: 'tenant-1',
      selected_profile_id: 'profile-1',
      install_status: 'active',
      enabled_capabilities: ['personal_tab', 'message_extension'],
      notification_categories: ['assignment'],
      allowed_actions: ['assign_ticket', 'log_time'],
      app_id: 'teams-app-1',
      bot_id: 'teams-bot-1',
      package_metadata: { baseUrl: 'https://tenant.example.com' },
      last_error: null,
      created_by: 'user-1',
      updated_by: 'user-1',
      created_at: '2026-03-08T00:00:00.000Z',
      updated_at: '2026-03-08T00:00:00.000Z',
    });

    await expect(getTeamsIntegrationExecutionState('tenant-1')).resolves.toEqual({
      selectedProfileId: 'profile-1',
      installStatus: 'active',
      enabledCapabilities: ['personal_tab', 'message_extension'],
      allowedActions: ['assign_ticket', 'log_time'],
      appId: 'teams-app-1',
      packageMetadata: { baseUrl: 'https://tenant.example.com' },
      ...DEFAULT_MEETING_SETTINGS,
    });
  });

  it('T022: the execution state never resolves bot credentials, so profile mode costs no secret read per activity', async () => {
    addMicrosoftProfile({
      tenant: 'tenant-1',
      profileId: 'profile-1',
      clientId: 'tenant-one-client',
      tenantId: 'tenant-one-guid',
      secretRef: 'tenant-one-secret-ref',
    });
    tenantSecrets.set('tenant-1:tenant-one-secret-ref', 'tenant-one-secret');
    teamsIntegrations.push({
      tenant: 'tenant-1',
      selected_profile_id: 'profile-1',
      install_status: 'active',
      enabled_capabilities: ['personal_bot'],
      notification_categories: ['assignment'],
      allowed_actions: ['assign_ticket'],
      last_error: null,
      created_by: 'user-1',
      updated_by: 'user-1',
      created_at: '2026-03-08T00:00:00.000Z',
      updated_at: '2026-03-08T00:00:00.000Z',
    });
    process.env.DEPLOYMENT_PROFILE = 'appliance';

    try {
      await getTeamsIntegrationExecutionState('tenant-1');
      expect(hoisted.state.secretReads).toBe(0);

      // The settings surface does surface the bot status, so it still reads.
      await getTeamsIntegrationStatus();
      expect(hoisted.state.secretReads).toBeGreaterThan(0);
    } finally {
      delete process.env.DEPLOYMENT_PROFILE;
    }
  });

  it('T088/T461/T462/T253/T254/T383/T384: only tenant admins can load or save Teams setup state', async () => {
    hasPermissionMock.mockResolvedValue(false);

    await expect(getTeamsIntegrationStatus()).resolves.toEqual({
      success: false,
      error: 'Forbidden',
    });
    await expect(
      saveTeamsIntegrationSettings({
        installStatus: 'install_pending',
      })
    ).resolves.toEqual({
      success: false,
      error: 'Forbidden',
    });

    hoisted.state.mockUser = { user_id: 'client-1', user_type: 'client' };

    await expect(getTeamsIntegrationStatus()).resolves.toEqual({
      success: false,
      error: 'Forbidden',
    });
    await expect(
      saveTeamsIntegrationSettings({
        installStatus: 'install_pending',
      })
    ).resolves.toEqual({
      success: false,
      error: 'Forbidden',
    });
  });

  it('T473/T474/T479/T480: rebinding Teams invalidates stale install state without changing unrelated Microsoft consumer bindings', async () => {
    addMicrosoftProfile({
      tenant: 'tenant-1',
      profileId: 'profile-1',
      clientId: 'tenant-one-client',
      tenantId: 'tenant-one-guid',
      secretRef: 'tenant-one-secret-ref',
    });
    addMicrosoftProfile({
      tenant: 'tenant-1',
      profileId: 'profile-2',
      clientId: 'tenant-two-client',
      tenantId: 'tenant-two-guid',
      secretRef: 'tenant-two-secret-ref',
    });
    tenantSecrets.set('tenant-1:tenant-one-secret-ref', 'tenant-one-secret');
    tenantSecrets.set('tenant-1:tenant-two-secret-ref', 'tenant-two-secret');

    microsoftConsumerBindings.push(
      {
        tenant: 'tenant-1',
        consumer_type: 'email',
        profile_id: 'profile-1',
        created_by: 'user-1',
        updated_by: 'user-1',
        created_at: new Date('2026-03-07T10:00:00.000Z'),
        updated_at: new Date('2026-03-07T10:00:00.000Z'),
      },
      {
        tenant: 'tenant-1',
        consumer_type: 'calendar',
        profile_id: 'profile-1',
        created_by: 'user-1',
        updated_by: 'user-1',
        created_at: new Date('2026-03-07T10:00:00.000Z'),
        updated_at: new Date('2026-03-07T10:00:00.000Z'),
      },
      {
        tenant: 'tenant-1',
        consumer_type: 'msp_sso',
        profile_id: 'profile-1',
        created_by: 'user-1',
        updated_by: 'user-1',
        created_at: new Date('2026-03-07T10:00:00.000Z'),
        updated_at: new Date('2026-03-07T10:00:00.000Z'),
      }
    );
    teamsIntegrations.push({
      tenant: 'tenant-1',
      selected_profile_id: 'profile-1',
      install_status: 'active',
      enabled_capabilities: ['personal_tab'],
      notification_categories: ['assignment'],
      allowed_actions: ['assign_ticket'],
      app_id: 'tenant-one-client',
      bot_id: 'tenant-one-client',
      package_metadata: {
        fileName: 'alga-psa-teams-tenant-1.zip',
      },
      last_error: null,
      created_by: 'user-1',
      updated_by: 'user-1',
      created_at: new Date('2026-03-07T10:00:00.000Z'),
      updated_at: new Date('2026-03-07T10:00:00.000Z'),
    });

    const saved = await saveTeamsIntegrationSettings({
      selectedProfileId: 'profile-2',
      installStatus: 'active',
    });

    expect(saved).toEqual({
      success: true,
      integration: {
        selectedProfileId: 'profile-2',
        installStatus: 'install_pending',
        enabledCapabilities: ['personal_tab'],
        notificationCategories: ['assignment'],
        allowedActions: ['assign_ticket'],
        appId: null,
	        botId: null,
	        packageMetadata: null,
	        lastError: null,
	        ...DEFAULT_MEETING_SETTINGS,
	        botConnectorConfigured: false,
	        botCredentialSource: 'env',
	      },
	    });
    expect(microsoftConsumerBindings).toEqual([
      expect.objectContaining({ consumer_type: 'email', profile_id: 'profile-1' }),
      expect.objectContaining({ consumer_type: 'calendar', profile_id: 'profile-1' }),
      expect.objectContaining({ consumer_type: 'msp_sso', profile_id: 'profile-1' }),
    ]);
  });

  it('F045: round-trips per-category notification channels, dropping unknown categories and invalid modes', async () => {
    addMicrosoftProfile({
      tenant: 'tenant-1',
      profileId: 'profile-1',
      clientId: 'tenant-one-client',
      tenantId: 'tenant-one-guid',
      secretRef: 'tenant-one-secret-ref',
    });
    tenantSecrets.set('tenant-1:tenant-one-secret-ref', 'tenant-one-secret');

    const saved = await saveTeamsIntegrationSettings({
      selectedProfileId: 'profile-1',
      installStatus: 'install_pending',
      notificationChannels: {
        assignment: 'bot_dm',
        customer_reply: 'both',
        escalation: 'not_a_mode',
        made_up_category: 'bot_dm',
      } as any,
    });

    expect(saved).toEqual({
      success: true,
      integration: expect.objectContaining({
        notificationChannels: {
          assignment: 'bot_dm',
          customer_reply: 'both',
        },
      }),
    });
    expect(teamsIntegrations[0]).toMatchObject({
      notification_channels: JSON.stringify({ assignment: 'bot_dm', customer_reply: 'both' }),
    });

    const reloaded = await getTeamsIntegrationStatus();
    expect(reloaded).toEqual(saved);

    // Omitting notificationChannels on a subsequent save preserves the stored value.
    const resaved = await saveTeamsIntegrationSettings({});
    expect(resaved).toEqual({
      success: true,
      integration: expect.objectContaining({
        notificationChannels: {
          assignment: 'bot_dm',
          customer_reply: 'both',
        },
      }),
    });

    await expect(getTeamsIntegrationExecutionState('tenant-1')).resolves.toEqual(
      expect.objectContaining({
        notificationChannels: {
          assignment: 'bot_dm',
          customer_reply: 'both',
        },
      })
    );
  });

  it('F045: rows without notification_channels default every category to the activity feed (empty map)', async () => {
    teamsIntegrations.push({
      tenant: 'tenant-1',
      selected_profile_id: 'profile-1',
      install_status: 'active',
      enabled_capabilities: ['personal_tab'],
      notification_categories: ['assignment'],
      allowed_actions: ['assign_ticket'],
      app_id: null,
      bot_id: null,
      package_metadata: null,
      last_error: null,
      created_by: 'user-1',
      updated_by: 'user-1',
      created_at: '2026-03-08T00:00:00.000Z',
      updated_at: '2026-03-08T00:00:00.000Z',
    });

    await expect(getTeamsIntegrationStatus()).resolves.toEqual({
      success: true,
      integration: expect.objectContaining({ notificationChannels: {} }),
    });
    await expect(getTeamsIntegrationExecutionState('tenant-1')).resolves.toEqual(
      expect.objectContaining({ notificationChannels: {} })
    );
  });

  it('T081: botConnectorConfigured reflects the presence of the bot connector environment credentials', async () => {
    await expect(getTeamsIntegrationStatus()).resolves.toEqual({
      success: true,
      integration: expect.objectContaining({ botConnectorConfigured: false }),
    });

    process.env.TEAMS_BOT_APP_ID = 'bot-app-id';
    process.env.TEAMS_BOT_APP_TENANT_ID = 'bot-tenant-id';
    process.env.TEAMS_BOT_APP_PASSWORD = 'bot-password';
    try {
      await expect(getTeamsIntegrationStatus()).resolves.toEqual({
        success: true,
        integration: expect.objectContaining({ botConnectorConfigured: true }),
      });
    } finally {
      delete process.env.TEAMS_BOT_APP_ID;
      delete process.env.TEAMS_BOT_APP_TENANT_ID;
      delete process.env.TEAMS_BOT_APP_PASSWORD;
    }
  });

  it('T042: exports Teams diagnostics actions through the integrations action boundary', () => {
    // Resolve the repo root from this file's location so the test is independent
    // of the working directory the suite runs from.
    const testDir = path.dirname(fileURLToPath(import.meta.url));
    const repoRoot = path.resolve(testDir, '../../../../..');
    const integrationsIndex = fs.readFileSync(
      path.resolve(repoRoot, 'packages/integrations/src/actions/integrations/index.ts'),
      'utf8'
    );
    const rootActionsIndex = fs.readFileSync(
      path.resolve(repoRoot, 'packages/integrations/src/actions/index.ts'),
      'utf8'
    );
    const eeActionsIndex = fs.readFileSync(
      path.resolve(repoRoot, 'ee/packages/microsoft-teams/src/actions/index.ts'),
      'utf8'
    );

    expect(typeof runTeamsDiagnostics).toBe('function');
    expect(typeof sendTeamsTestMessage).toBe('function');
    expect(typeof sendTeamsTestChannelCardAction).toBe('function');
    expect(typeof validateTeamsChannelBotReadiness).toBe('function');
    expect(integrationsIndex).toContain('runTeamsDiagnostics');
    expect(integrationsIndex).toContain('sendTeamsTestMessage');
    expect(integrationsIndex).toContain('sendTeamsTestChannelCardAction');
    expect(integrationsIndex).toContain('validateTeamsChannelBotReadiness');
    expect(rootActionsIndex).toContain('runTeamsDiagnostics');
    expect(rootActionsIndex).toContain('sendTeamsTestMessage');
    expect(rootActionsIndex).toContain('sendTeamsTestChannelCardAction');
    expect(rootActionsIndex).toContain('validateTeamsChannelBotReadiness');
    expect(eeActionsIndex).toContain('teamsDiagnosticsActions');
  });
});
