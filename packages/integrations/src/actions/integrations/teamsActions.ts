'use server';

import { hasPermission } from '@alga-psa/auth/rbac';
import { withAuth } from '@alga-psa/auth/withAuth';
import { getSecretProviderInstance } from '@alga-psa/core/secrets';
import { createTenantKnex, tenantDb } from '@alga-psa/db';
import { getTeamsAvailability } from '../../lib/teamsAvailability';
import {
  resolveTeamsBotConnectorStatus,
  type TeamsBotConnectorStatus,
} from '../../lib/teamsBotConnector';
import { DEFAULT_MICROSOFT_GRAPH_BASE_URL, DEFAULT_MICROSOFT_LOGIN_BASE_URL,
  getMicrosoftGraphBaseUrl, getMicrosoftTokenUrl } from '@alga-psa/shared/services/email/microsoftGraphEndpoints';
import { getMicrosoftProfileReadiness } from './providerReadiness';
import {
  TEAMS_ALLOWED_ACTIONS,
  TEAMS_CAPABILITIES,
  TEAMS_INSTALL_STATUSES,
  TEAMS_NOTIFICATION_CATEGORIES,
  type TeamsAllowedAction,
  type TeamsCapability,
  type TeamsInstallStatus,
  type TeamsNotificationCategory,
} from './teamsShared';
import type {
  TeamsIntegrationExecutionState,
  TeamsIntegrationSettingsInput,
  TeamsIntegrationStatusResponse,
  TeamsNotificationChannelMode,
  TeamsNotificationChannels,
} from './teamsContracts';

type EeTeamsDiagnosticsActions = typeof import('@alga-psa/ee-microsoft-teams/actions');
export type TeamsDiagnosticsReport = Awaited<ReturnType<EeTeamsDiagnosticsActions['runTeamsDiagnosticsImpl']>>;
export type TeamsTestMessageResult =
  | Awaited<ReturnType<EeTeamsDiagnosticsActions['sendTeamsTestMessageImpl']>>
  | {
      status: 'skipped';
      reason: 'ee_unavailable';
      detail: string;
      deliveryId: null;
    };
export type SendTeamsTestChannelCardInput = Parameters<EeTeamsDiagnosticsActions['sendTeamsTestChannelCardImpl']>[2];
export type TeamsTestChannelCardResult =
  | Awaited<ReturnType<EeTeamsDiagnosticsActions['sendTeamsTestChannelCardImpl']>>
  | {
      status: 'skipped';
      reason: 'ee_unavailable';
      detail: string;
      providerMessageId: null;
    };

// F054-F056 live-validation results (typed via the EE impls through the /actions facade).
export type TeamsGraphCredentialValidationResult = Awaited<ReturnType<EeTeamsDiagnosticsActions['validateTeamsGraphCredentialsImpl']>>;
export type TeamsGraphPermissionsProbeResult = Awaited<ReturnType<EeTeamsDiagnosticsActions['probeTeamsGraphPermissionsImpl']>>;
export type TeamsBotConnectorValidationResult = Awaited<ReturnType<EeTeamsDiagnosticsActions['validateTeamsBotConnectorImpl']>>;
export type TeamsChannelBotReadinessResult = Awaited<ReturnType<EeTeamsDiagnosticsActions['validateTeamsChannelBotReadinessImpl']>>;
export type TeamsDiagnosticChannelsResult = Awaited<ReturnType<EeTeamsDiagnosticsActions['listTeamsDiagnosticChannelsImpl']>>;
export type TeamsDiagnosticChannel = TeamsDiagnosticChannelsResult['channels'][number];

// F060/F061 observability read pages.
export type TeamsDeliveriesPage = Awaited<ReturnType<EeTeamsDiagnosticsActions['listTeamsDeliveriesImpl']>>;
export type TeamsAuditEventsPage = Awaited<ReturnType<EeTeamsDiagnosticsActions['listTeamsAuditEventsImpl']>>;
export type TeamsDeliveryLogRow = TeamsDeliveriesPage['rows'][number];
export type TeamsAuditLogRow = TeamsAuditEventsPage['rows'][number];
export type ListTeamsDeliveriesParams = Parameters<EeTeamsDiagnosticsActions['listTeamsDeliveriesImpl']>[2];
export type ListTeamsAuditEventsParams = Parameters<EeTeamsDiagnosticsActions['listTeamsAuditEventsImpl']>[2];

interface TeamsIntegrationRow {
  tenant: string;
  selected_profile_id: string | null;
  install_status: TeamsInstallStatus;
  enabled_capabilities: unknown;
  notification_categories: unknown;
  notification_channels?: unknown;
  allowed_actions: unknown;
  app_id?: string | null;
  bot_id?: string | null;
  package_metadata?: unknown;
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
}

interface MicrosoftProfileRow {
  tenant: string;
  profile_id: string;
  client_id: string;
  tenant_id: string;
  client_secret_ref: string;
  is_archived: boolean;
}

const TEAMS_NOTIFICATION_CHANNEL_MODES: readonly TeamsNotificationChannelMode[] = ['activity_feed', 'bot_dm', 'both'];

const DEFAULT_EXECUTION_STATE: TeamsIntegrationExecutionState = {
  selectedProfileId: null,
  installStatus: 'not_configured',
  enabledCapabilities: ['personal_tab', 'personal_bot', 'message_extension', 'activity_notifications'],
  allowedActions: [...TEAMS_ALLOWED_ACTIONS],
  appId: null,
  packageMetadata: null,
  defaultMeetingOrganizerUpn: null,
  defaultMeetingOrganizerObjectId: null,
  sendMeetingInvites: true,
  downloadRecordings: false,
  exposeRecordingsInPortal: false,
  notificationChannels: {},
};

function isClientPortalUser(user: any): boolean {
  return user?.user_type === 'client';
}

function teamsActionErrorMessage(error: unknown, fallback: string): string {
  const message = error instanceof Error ? error.message : '';
  if (message === 'Forbidden' || message.includes('Permission denied')) {
    return 'Forbidden';
  }

  // The caller only ever sees the generic fallback, so without this the real
  // cause (a Graph HTTP status, a constraint violation) is lost entirely.
  console.error(`[TeamsActions] ${fallback}`, error);
  return fallback;
}

async function canManageTeamsSettings(user: any): Promise<boolean> {
  return hasPermission(user as any, 'system_settings', 'update');
}

function isTeamsInstallStatus(value: string): value is TeamsInstallStatus {
  return (TEAMS_INSTALL_STATUSES as readonly string[]).includes(value);
}

function normalizeEnumArray<T extends string>(values: unknown, supported: readonly T[]): T[] {
  let normalizedValues = values;
  if (typeof normalizedValues === 'string') {
    try {
      normalizedValues = JSON.parse(normalizedValues);
    } catch {
      return [];
    }
  }

  if (!Array.isArray(normalizedValues)) {
    return [];
  }

  const requested = new Set(
    normalizedValues.filter((value): value is T => typeof value === 'string' && supported.includes(value as T))
  );
  return supported.filter((value) => requested.has(value));
}

function normalizeNotificationChannels(value: unknown): TeamsNotificationChannels {
  let parsed = value;
  if (typeof parsed === 'string') {
    try {
      parsed = JSON.parse(parsed);
    } catch {
      return {};
    }
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return {};
  }

  const channels: TeamsNotificationChannels = {};
  for (const category of TEAMS_NOTIFICATION_CATEGORIES) {
    const mode = (parsed as Record<string, unknown>)[category];
    if (typeof mode === 'string' && (TEAMS_NOTIFICATION_CHANNEL_MODES as readonly string[]).includes(mode)) {
      channels[category] = mode as TeamsNotificationChannelMode;
    }
  }
  return channels;
}

function toJsonbValue<T>(value: T): string {
  return JSON.stringify(value);
}

function normalizeNullableString(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

// Match the EE Teams gate without adding a dependency from this package to EE.
// Email endpoint overrides alone must not redirect Teams profile credentials.
function shouldUseTeamsEmulatorEndpoints(): boolean {
  return process.env.NODE_ENV !== 'production'
    && ['true', '1'].includes(process.env.TEAMS_EMULATOR_MODE?.trim().toLowerCase() ?? '');
}

async function fetchMicrosoftGraphAppToken(params: {
  tenantAuthority: string;
  clientId: string;
  clientSecret: string;
}): Promise<string> {
  const tokenUrl = shouldUseTeamsEmulatorEndpoints() ? getMicrosoftTokenUrl(params.tenantAuthority)
    : `${DEFAULT_MICROSOFT_LOGIN_BASE_URL}/${encodeURIComponent(params.tenantAuthority)}/oauth2/v2.0/token`;
  const response = await fetch(tokenUrl, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
    },
    body: new URLSearchParams({
      client_id: params.clientId,
      client_secret: params.clientSecret,
      scope: 'https://graph.microsoft.com/.default',
      grant_type: 'client_credentials',
    }),
  });

  if (!response.ok) {
    throw new Error(`Microsoft Graph token request returned HTTP ${response.status}`);
  }

  const payload = await response.json() as { access_token?: unknown };
  const accessToken = normalizeNullableString(payload.access_token);
  if (!accessToken) {
    throw new Error('Microsoft Graph token response did not include an access token');
  }
  return accessToken;
}

// Capabilities that default to disabled for new tenants. `group_chat_bot`
// and `channel_bot` are opt-in because bot responses in group chats and team
// channels are visible to every member regardless of their PSA permissions —
// admins must consciously enable them. `guest_ticket_submission` opens the bot
// to non-MSP senders (client contacts submitting tickets), so it too requires
// a conscious admin decision. Mirrors the EE teamsActions list.
const TEAMS_CAPABILITIES_OPT_IN: readonly TeamsCapability[] = ['group_chat_bot', 'channel_bot', 'guest_ticket_submission'];

// Notification categories that default to disabled for new tenants. `new_ticket`
// remains opt-in until its settings toggle is exposed and admins consciously
// choose to receive personal Teams alerts for every newly created ticket.
// Mirrors the EE teamsActions list.
const TEAMS_NOTIFICATION_CATEGORIES_OPT_IN: readonly TeamsNotificationCategory[] = ['new_ticket'];

/**
 * For callers that do not surface the bot-connector fields at all. Mirrors the
 * EE twin: never returned to a settings surface, where the status action and
 * the save path resolve the real status.
 */
const UNRESOLVED_BOT_CONNECTOR_STATUS: TeamsBotConnectorStatus = {
  configured: false,
  source: 'env',
};

function defaultTeamsIntegrationState(botConnector: TeamsBotConnectorStatus) {
  return {
    selectedProfileId: null,
    installStatus: 'not_configured' as TeamsInstallStatus,
    enabledCapabilities: TEAMS_CAPABILITIES.filter(
      (capability) => !TEAMS_CAPABILITIES_OPT_IN.includes(capability)
    ) as TeamsCapability[],
    notificationCategories: TEAMS_NOTIFICATION_CATEGORIES.filter(
      (category) => !TEAMS_NOTIFICATION_CATEGORIES_OPT_IN.includes(category)
    ) as TeamsNotificationCategory[],
    notificationChannels: {} as TeamsNotificationChannels,
    allowedActions: [...TEAMS_ALLOWED_ACTIONS] as TeamsAllowedAction[],
    appId: null as string | null,
    botId: null as string | null,
    packageMetadata: null as Record<string, unknown> | null,
    lastError: null as string | null,
    defaultMeetingOrganizerUpn: null as string | null,
    defaultMeetingOrganizerObjectId: null as string | null,
    sendMeetingInvites: true,
    downloadRecordings: false,
    exposeRecordingsInPortal: false,
    botConnectorConfigured: botConnector.configured,
    botCredentialSource: botConnector.source,
  };
}

function mapTeamsIntegrationRow(
  row: TeamsIntegrationRow | null | undefined,
  botConnector: TeamsBotConnectorStatus
): NonNullable<TeamsIntegrationStatusResponse['integration']> {
  if (!row) {
    return defaultTeamsIntegrationState(botConnector);
  }

  return {
    selectedProfileId: row.selected_profile_id || null,
    installStatus: isTeamsInstallStatus(row.install_status) ? row.install_status : 'not_configured',
    enabledCapabilities: normalizeEnumArray(row.enabled_capabilities, TEAMS_CAPABILITIES),
    notificationCategories: normalizeEnumArray(
      row.notification_categories,
      TEAMS_NOTIFICATION_CATEGORIES
    ),
    notificationChannels: normalizeNotificationChannels(row.notification_channels),
    allowedActions: normalizeEnumArray(row.allowed_actions, TEAMS_ALLOWED_ACTIONS),
    appId: row.app_id || null,
    botId: row.bot_id || null,
    packageMetadata:
      row.package_metadata && typeof row.package_metadata === 'object'
        ? (row.package_metadata as Record<string, unknown>)
        : null,
    lastError: row.last_error || null,
    defaultMeetingOrganizerUpn: normalizeNullableString(row.default_meeting_organizer_upn),
    defaultMeetingOrganizerObjectId: normalizeNullableString(row.default_meeting_organizer_object_id),
    sendMeetingInvites: row.send_meeting_invites !== false,
    downloadRecordings: Boolean(row.download_recordings),
    exposeRecordingsInPortal: Boolean(row.expose_recordings_in_portal),
    botConnectorConfigured: botConnector.configured,
    botCredentialSource: botConnector.source,
  };
}

async function getTeamsIntegrationRow(knex: any, tenant: string): Promise<TeamsIntegrationRow | undefined> {
  const row = await tenantDb(knex, tenant).table<TeamsIntegrationRow>('teams_integrations').first();
  return row || undefined;
}

async function getMicrosoftProfileRow(
  knex: any,
  tenant: string,
  profileId: string
): Promise<MicrosoftProfileRow | undefined> {
  const row = await tenantDb(knex, tenant).table<MicrosoftProfileRow>('microsoft_profiles').where({ profile_id: profileId }).first();
  return row || undefined;
}

async function resolveOrganizerObjectId(
  tenant: string,
  profile: MicrosoftProfileRow,
  organizerUpn: string
): Promise<{ objectId?: string; error?: string }> {
  const secretProvider = await getSecretProviderInstance();
  const clientSecret = profile.client_secret_ref
    ? await secretProvider.getTenantSecret(tenant, profile.client_secret_ref)
    : null;

  if (!profile.client_id || !profile.tenant_id || !clientSecret) {
    return { error: 'Selected Microsoft profile is not ready for Teams organizer lookup' };
  }

  const accessToken = await fetchMicrosoftGraphAppToken({
    tenantAuthority: profile.tenant_id,
    clientId: profile.client_id,
    clientSecret,
  });

  const graphBaseUrl = shouldUseTeamsEmulatorEndpoints() ? getMicrosoftGraphBaseUrl() : DEFAULT_MICROSOFT_GRAPH_BASE_URL;
  const response = await fetch(`${graphBaseUrl}/users/${encodeURIComponent(organizerUpn)}`, {
    headers: {
      Authorization: `Bearer ${accessToken}`,
    },
  });

  if (!response.ok) {
    return {
      error: response.status === 404
        ? 'Microsoft could not find the configured meeting organizer'
        : 'Microsoft Graph could not resolve the configured meeting organizer',
    };
  }

  const payload = await response.json() as { id?: unknown };
  const objectId = normalizeNullableString(payload.id);
  return objectId
    ? { objectId }
    : { error: 'Microsoft Graph returned no object id for the configured meeting organizer' };
}

async function validateSelectedProfile(
  knex: any,
  tenant: string,
  profileId: string | null,
  requireReady: boolean
): Promise<{ profile?: MicrosoftProfileRow; error?: string }> {
  if (!profileId) {
    return requireReady
      ? { error: 'A Microsoft profile must be selected before Teams can be activated' }
      : {};
  }

  const profile = await getMicrosoftProfileRow(knex, tenant, profileId);
  if (!profile) {
    return { error: 'Selected Microsoft profile was not found' };
  }
  if (profile.is_archived) {
    return { error: 'Archived Microsoft profiles cannot be selected for Teams' };
  }

  if (requireReady) {
    const readiness = await getMicrosoftProfileReadiness(tenant, {
      clientId: profile.client_id,
      tenantId: profile.tenant_id,
      clientSecretRef: profile.client_secret_ref,
      isArchived: profile.is_archived,
    });

    if (!readiness.ready) {
      return { error: 'Selected Microsoft profile is not ready for Teams setup' };
    }
  }

  return { profile };
}

async function getTeamsIntegrationStatusImpl(
  user: unknown,
  { tenant }: { tenant: string }
): Promise<TeamsIntegrationStatusResponse> {
  try {
    if (isClientPortalUser(user)) return { success: false, error: 'Forbidden' };
    if (!(await canManageTeamsSettings(user))) return { success: false, error: 'Forbidden' };

    const availability = await getTeamsAvailability({
      tenantId: tenant,
      userId: (user as any)?.user_id,
    });

    if (availability.enabled === false) {
      return { success: false, error: availability.message };
    }

    const { knex } = await createTenantKnex();
    const row = await getTeamsIntegrationRow(knex, tenant);
    return {
      success: true,
      integration: mapTeamsIntegrationRow(row, await resolveTeamsBotConnectorStatus({ knex, tenant })),
    };
  } catch (err: any) {
    return { success: false, error: teamsActionErrorMessage(err, 'Failed to load Teams integration settings') };
  }
}

async function getTeamsIntegrationExecutionStateImpl(
  tenant: string
): Promise<TeamsIntegrationExecutionState> {
  const availability = await getTeamsAvailability({ tenantId: tenant });
  if (availability.enabled === false) {
    return DEFAULT_EXECUTION_STATE;
  }

  const { knex } = await createTenantKnex();
  const row = await getTeamsIntegrationRow(knex, tenant);
  // The execution state carries none of the bot-connector fields, and this runs
  // on every inbound activity, so the bot status is deliberately not resolved
  // here: in profile mode (appliance) that would be a profile row plus a
  // tenant-secret read per activity for a value nobody reads. Senders resolve
  // their own credentials and fail closed on their own. Mirrors the EE twin.
  const integration = mapTeamsIntegrationRow(row, UNRESOLVED_BOT_CONNECTOR_STATUS);

  return {
    selectedProfileId: integration.selectedProfileId,
    installStatus: integration.installStatus,
    enabledCapabilities: integration.enabledCapabilities,
    allowedActions: integration.allowedActions,
    appId: integration.appId,
    packageMetadata: integration.packageMetadata,
    defaultMeetingOrganizerUpn: integration.defaultMeetingOrganizerUpn,
    defaultMeetingOrganizerObjectId: integration.defaultMeetingOrganizerObjectId,
    sendMeetingInvites: integration.sendMeetingInvites,
    downloadRecordings: integration.downloadRecordings,
    exposeRecordingsInPortal: integration.exposeRecordingsInPortal,
    notificationChannels: integration.notificationChannels,
  };
}

async function saveTeamsIntegrationSettingsImpl(
  user: unknown,
  { tenant }: { tenant: string },
  input: TeamsIntegrationSettingsInput
): Promise<TeamsIntegrationStatusResponse> {
  try {
    if (isClientPortalUser(user)) return { success: false, error: 'Forbidden' };
    if (!(await canManageTeamsSettings(user))) return { success: false, error: 'Forbidden' };

    const availability = await getTeamsAvailability({
      tenantId: tenant,
      userId: (user as any)?.user_id,
    });
    if (availability.enabled === false) {
      return { success: false, error: availability.message };
    }

    const { knex } = await createTenantKnex();
    const db = tenantDb(knex, tenant);

    const existing = await getTeamsIntegrationRow(knex, tenant);
    const botConnector = await resolveTeamsBotConnectorStatus({ knex, tenant });
    const next = {
      ...defaultTeamsIntegrationState(botConnector),
      ...mapTeamsIntegrationRow(existing, botConnector),
    };

    const selectedProfileId =
      input.selectedProfileId === undefined ? next.selectedProfileId : input.selectedProfileId;
    const requestedInstallStatus = input.installStatus ?? next.installStatus;

    if (!isTeamsInstallStatus(requestedInstallStatus)) {
      return { success: false, error: 'Unsupported Teams install status' };
    }

    const profileValidation = await validateSelectedProfile(
      knex,
      tenant,
      selectedProfileId ?? null,
      requestedInstallStatus === 'active'
    );
    if (profileValidation.error) {
      return { success: false, error: profileValidation.error };
    }

    const selectedProfileChanged =
      Boolean(existing?.selected_profile_id) &&
      existing?.selected_profile_id !== (selectedProfileId ?? null);
    const installStatus =
      selectedProfileChanged && requestedInstallStatus !== 'not_configured'
        ? 'install_pending'
        : requestedInstallStatus;

    const enabledCapabilities = input.enabledCapabilities
      ? normalizeEnumArray(input.enabledCapabilities, TEAMS_CAPABILITIES)
      : next.enabledCapabilities;
    const notificationCategories = input.notificationCategories
      ? normalizeEnumArray(input.notificationCategories, TEAMS_NOTIFICATION_CATEGORIES)
      : next.notificationCategories;
    const notificationChannels = input.notificationChannels === undefined
      ? next.notificationChannels
      : normalizeNotificationChannels(input.notificationChannels);
    const allowedActions = input.allowedActions
      ? normalizeEnumArray(input.allowedActions, TEAMS_ALLOWED_ACTIONS)
      : next.allowedActions;
    const lastError = selectedProfileChanged
      ? null
      : input.lastError === undefined
        ? next.lastError
        : input.lastError;
    const defaultMeetingOrganizerUpn = input.defaultMeetingOrganizerUpn === undefined
      ? next.defaultMeetingOrganizerUpn
      : normalizeNullableString(input.defaultMeetingOrganizerUpn);
    let defaultMeetingOrganizerObjectId = defaultMeetingOrganizerUpn
      ? next.defaultMeetingOrganizerObjectId
      : null;

    // Resolve the organizer against Graph only when the admin actually changed
    // the UPN. The settings form posts every field on every save, so re-resolving
    // an unchanged organizer made an unrelated toggle (a capability checkbox, a
    // notification route) depend on a live Microsoft round-trip: an expired
    // secret, revoked consent, or a Graph blip failed the whole save and the
    // admin could not persist anything. An unchanged UPN keeps its stored object id.
    const organizerUpnChanged = defaultMeetingOrganizerUpn !== next.defaultMeetingOrganizerUpn;

    if (organizerUpnChanged && defaultMeetingOrganizerUpn) {
      if (!profileValidation.profile) {
        return { success: false, error: 'A Microsoft profile must be selected before saving a Teams meeting organizer' };
      }

      const organizerLookup = await resolveOrganizerObjectId(tenant, profileValidation.profile, defaultMeetingOrganizerUpn);
      if (organizerLookup.error) {
        return { success: false, error: organizerLookup.error };
      }
      defaultMeetingOrganizerObjectId = organizerLookup.objectId || null;
    }

    const sendMeetingInvites = input.sendMeetingInvites === undefined
      ? next.sendMeetingInvites
      : Boolean(input.sendMeetingInvites);
    const downloadRecordings = input.downloadRecordings === undefined
      ? next.downloadRecordings
      : Boolean(input.downloadRecordings);
    const exposeRecordingsInPortal = input.exposeRecordingsInPortal === undefined
      ? next.exposeRecordingsInPortal
      : Boolean(input.exposeRecordingsInPortal);
    const now = new Date();

    const row: TeamsIntegrationRow = {
      tenant,
      selected_profile_id: selectedProfileId ?? null,
      install_status: installStatus,
      enabled_capabilities: toJsonbValue(enabledCapabilities),
      notification_categories: toJsonbValue(notificationCategories),
      notification_channels: toJsonbValue(notificationChannels),
      allowed_actions: toJsonbValue(allowedActions),
      app_id: selectedProfileChanged ? null : next.appId,
      bot_id: selectedProfileChanged ? null : next.botId,
      package_metadata:
        selectedProfileChanged || !next.packageMetadata ? null : toJsonbValue(next.packageMetadata),
      last_error: lastError || null,
      default_meeting_organizer_upn: defaultMeetingOrganizerUpn,
      default_meeting_organizer_object_id: defaultMeetingOrganizerObjectId,
      send_meeting_invites: sendMeetingInvites,
      download_recordings: downloadRecordings,
      expose_recordings_in_portal: exposeRecordingsInPortal,
      created_by: existing?.created_by || (user as any)?.user_id || null,
      updated_by: (user as any)?.user_id || null,
      created_at: existing?.created_at || now,
      updated_at: now,
    };

    if (existing) {
      // Citus distributes teams_integrations by `tenant`; the distribution column
      // must never appear in an UPDATE SET clause, even when the value is unchanged.
      const { tenant: _tenant, created_at: _createdAt, created_by: _createdBy, ...updatePayload } = row;
      await db.table('teams_integrations').update(updatePayload);
    } else {
      await db.table('teams_integrations').insert(row);
    }

    return {
      success: true,
      // Re-resolved: the save may have changed which profile supplies the
      // credentials, so the banner must reflect the row just written.
      integration: mapTeamsIntegrationRow(row, await resolveTeamsBotConnectorStatus({ knex, tenant })),
    };
  } catch (err: any) {
    return { success: false, error: teamsActionErrorMessage(err, 'Failed to save Teams integration settings') };
  }
}

export const getTeamsIntegrationStatus = withAuth(async (
  user,
  { tenant }
): Promise<TeamsIntegrationStatusResponse> => {
  const availability = await getTeamsAvailability({ tenantId: tenant, userId: (user as any)?.user_id });
  if (availability.enabled === false) {
    return { success: false, error: availability.message };
  }

  return getTeamsIntegrationStatusImpl(user, { tenant });
});

export async function getTeamsIntegrationExecutionState(
  tenant: string
): Promise<TeamsIntegrationExecutionState> {
  return getTeamsIntegrationExecutionStateImpl(tenant);
}

export const saveTeamsIntegrationSettings = withAuth(async (
  user,
  { tenant },
  input: TeamsIntegrationSettingsInput
): Promise<TeamsIntegrationStatusResponse> => {
  const availability = await getTeamsAvailability({ tenantId: tenant, userId: (user as any)?.user_id });
  if (availability.enabled === false) {
    return { success: false, error: availability.message };
  }

  return saveTeamsIntegrationSettingsImpl(user, { tenant }, input);
});

async function loadEeTeamsActions(): Promise<EeTeamsDiagnosticsActions> {
  return import('@alga-psa/ee-microsoft-teams/actions');
}

export const runTeamsDiagnostics = withAuth(async (
  user,
  { tenant },
  input: Record<string, never> = {}
): Promise<TeamsDiagnosticsReport> => {
  const availability = await getTeamsAvailability({ tenantId: tenant, userId: (user as any)?.user_id });
  if (availability.enabled === false) {
    return {
      createdAt: new Date().toISOString(),
      overallStatus: 'fail',
      steps: [
        {
          id: 'availability',
          title: 'Teams availability',
          status: 'fail',
          detail: availability.message,
          durationMs: 0,
          error: availability.message,
        },
      ],
      recommendations: [availability.message],
    } as TeamsDiagnosticsReport;
  }

  const actions = await loadEeTeamsActions();
  return actions.runTeamsDiagnosticsImpl(user, { tenant }, input);
});

export const sendTeamsTestMessage = withAuth(async (
  user,
  { tenant },
  input: Record<string, never> = {}
): Promise<TeamsTestMessageResult> => {
  const availability = await getTeamsAvailability({ tenantId: tenant, userId: (user as any)?.user_id });
  if (availability.enabled === false) {
    return {
      status: 'skipped',
      reason: 'ee_unavailable',
      detail: availability.message,
      deliveryId: null,
    };
  }

  const actions = await loadEeTeamsActions();
  return actions.sendTeamsTestMessageImpl(user, { tenant }, input);
});

export const listTeamsDiagnosticChannels = withAuth(async (
  user,
  { tenant },
  input: Record<string, never> = {}
): Promise<TeamsDiagnosticChannelsResult> => {
  const availability = await getTeamsAvailability({ tenantId: tenant, userId: (user as any)?.user_id });
  if (availability.enabled === false) {
    return {
      status: 'profile_not_ready',
      channels: [],
      remediation: null,
      errorMessage: availability.message,
    };
  }

  const actions = await loadEeTeamsActions();
  return actions.listTeamsDiagnosticChannelsImpl(user, { tenant }, input);
});

export const sendTeamsTestChannelCardAction = withAuth(async (
  user,
  { tenant },
  input: SendTeamsTestChannelCardInput
): Promise<TeamsTestChannelCardResult> => {
  const availability = await getTeamsAvailability({ tenantId: tenant, userId: (user as any)?.user_id });
  if (availability.enabled === false) {
    return {
      status: 'skipped',
      reason: 'ee_unavailable',
      detail: availability.message,
      providerMessageId: null,
    };
  }

  const actions = await loadEeTeamsActions();
  return actions.sendTeamsTestChannelCardImpl(user, { tenant }, input);
});

// Thin CE-safe delegators to the EE live-validation actions. The availability
// guard prevents loading the EE implementation when the release feature is off.
export const validateTeamsGraphCredentials = withAuth(async (
  user,
  { tenant },
  input: Record<string, never> = {}
): Promise<TeamsGraphCredentialValidationResult> => {
  const availability = await getTeamsAvailability({ tenantId: tenant, userId: (user as any)?.user_id });
  if (availability.enabled === false) {
    return { status: 'failed', reason: 'feature_disabled', message: availability.message };
  }

  const actions = await loadEeTeamsActions();
  return actions.validateTeamsGraphCredentialsImpl(user, { tenant }, input);
});

export const probeTeamsGraphPermissions = withAuth(async (
  user,
  { tenant },
  input: Record<string, never> = {}
): Promise<TeamsGraphPermissionsProbeResult> => {
  const availability = await getTeamsAvailability({ tenantId: tenant, userId: (user as any)?.user_id });
  if (availability.enabled === false) {
    return { status: 'failed', reason: 'feature_disabled', message: availability.message };
  }

  const actions = await loadEeTeamsActions();
  return actions.probeTeamsGraphPermissionsImpl(user, { tenant }, input);
});

export const validateTeamsBotConnector = withAuth(async (
  user,
  { tenant },
  input: Record<string, never> = {}
): Promise<TeamsBotConnectorValidationResult> => {
  const availability = await getTeamsAvailability({ tenantId: tenant, userId: (user as any)?.user_id });
  if (availability.enabled === false) {
    return { status: 'failed', reason: 'feature_disabled', message: availability.message };
  }

  const actions = await loadEeTeamsActions();
  return actions.validateTeamsBotConnectorImpl(user, { tenant }, input);
});

export const validateTeamsChannelBotReadiness = withAuth(async (
  user,
  { tenant },
  input: Record<string, never> = {}
): Promise<TeamsChannelBotReadinessResult> => {
  const availability = await getTeamsAvailability({ tenantId: tenant, userId: (user as any)?.user_id });
  if (availability.enabled === false) {
    return {
      status: 'failed',
      reason: 'feature_disabled',
      message: availability.message,
      checks: {
        integrationActive: false,
        channelBotEnabled: false,
        botConnectorConfigured: false,
        graphChannelDiscoveryGranted: false,
        hasInstalledChannels: false,
      },
      permissions: [
        { permission: 'Team.ReadBasic.All', granted: false },
        { permission: 'Channel.ReadBasic.All', granted: false },
      ],
      missingPermissions: ['Team.ReadBasic.All', 'Channel.ReadBasic.All'],
      installedChannelCount: 0,
      remediationMessages: [availability.message],
    };
  }

  const actions = await loadEeTeamsActions();
  return actions.validateTeamsChannelBotReadinessImpl(user, { tenant }, input);
});

// F060/F061: delivery + audit log read delegators. Permission gating lives in the EE
// impl (throws 'Forbidden'); the CE edition guard returns an empty page.
export const listTeamsDeliveries = withAuth(async (
  user,
  { tenant },
  params: ListTeamsDeliveriesParams = {}
): Promise<TeamsDeliveriesPage> => {
  const availability = await getTeamsAvailability({ tenantId: tenant, userId: (user as any)?.user_id });
  if (availability.enabled === false) {
    return { rows: [], nextCursor: null };
  }

  const actions = await loadEeTeamsActions();
  return actions.listTeamsDeliveriesImpl(user, { tenant }, params);
});

export const listTeamsAuditEvents = withAuth(async (
  user,
  { tenant },
  params: ListTeamsAuditEventsParams = {}
): Promise<TeamsAuditEventsPage> => {
  const availability = await getTeamsAvailability({ tenantId: tenant, userId: (user as any)?.user_id });
  if (availability.enabled === false) {
    return { rows: [], nextCursor: null };
  }

  const actions = await loadEeTeamsActions();
  return actions.listTeamsAuditEventsImpl(user, { tenant }, params);
});
