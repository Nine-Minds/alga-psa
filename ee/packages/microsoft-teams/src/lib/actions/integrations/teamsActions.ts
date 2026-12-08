import { hasPermission } from '@alga-psa/auth/rbac';
import logger from '@alga-psa/core/logger';
import { getSecretProviderInstance } from '@alga-psa/core/secrets';
import { createTenantKnex, tenantDb } from '@alga-psa/db';
import { getMicrosoftProfileReadiness } from './providerReadiness';
import { fetchMicrosoftGraphAppToken } from '../../graphAuth';
import { getMicrosoftGraphBaseUrl } from '../../teams/microsoftEndpoints';
import {
  TEAMS_NOTIFICATION_CHANNEL_MODES,
  type TeamsNotificationChannelMode,
} from '../../notifications/teamsNotificationDelivery';
import {
  evictProfileBotCredentials,
  resolveTeamsBotConnectorStatus,
  type TeamsBotConnectorStatus,
} from '../../teams/bot/teamsBotCredentials';
import { getTeamsAvailability } from '../../teams/teamsAvailability';
import {
  TEAMS_ALLOWED_ACTIONS,
  TEAMS_CAPABILITIES,
  TEAMS_INSTALL_STATUSES,
  TEAMS_NOTIFICATION_CATEGORIES,
  type TeamsAllowedAction,
  type TeamsCapability,
  type TeamsInstallStatus,
  type TeamsNotificationCategory,
} from '../../teams/teamsShared';
import type {
  TeamsIntegrationExecutionState,
  TeamsIntegrationSettingsInput,
  TeamsIntegrationStatusResponse,
} from '../../teams/teamsContracts';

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

// The EE contract types are shared with the CE mirror; extend them locally with
// the per-category notification channel preference and bot-connector state.
type TeamsNotificationChannels = Partial<Record<TeamsNotificationCategory, TeamsNotificationChannelMode>>;

type TeamsIntegrationPayload = NonNullable<TeamsIntegrationStatusResponse['integration']> & {
  notificationChannels: TeamsNotificationChannels;
  botConnectorConfigured: boolean;
  botCredentialSource: TeamsBotConnectorStatus['credentialSource'];
};

type TeamsIntegrationStatusResponseWithChannels = Omit<TeamsIntegrationStatusResponse, 'integration'> & {
  integration?: TeamsIntegrationPayload;
};

type TeamsIntegrationExecutionStateWithChannels = TeamsIntegrationExecutionState & {
  notificationChannels: TeamsNotificationChannels;
};

type TeamsIntegrationSettingsInputWithChannels = TeamsIntegrationSettingsInput & {
  notificationChannels?: TeamsNotificationChannels | Record<string, string> | null;
};

const DEFAULT_EXECUTION_STATE: TeamsIntegrationExecutionStateWithChannels = {
  selectedProfileId: null,
  installStatus: 'not_configured',
  enabledCapabilities: ['personal_tab', 'personal_bot', 'message_extension', 'activity_notifications'],
  allowedActions: ['assign_ticket', 'add_note', 'reply_to_contact', 'log_time', 'approval_response'],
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

  const requested = new Set(normalizedValues.filter((value): value is T => typeof value === 'string' && supported.includes(value as T)));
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

// Capabilities that default to disabled for new tenants. `group_chat_bot`
// is opt-in because bot responses in group chats are visible to every
// member of the chat regardless of their PSA permissions — admins must
// consciously enable it. `guest_ticket_submission` opens the bot to
// non-MSP senders (client contacts submitting tickets), so it too requires
// a conscious admin decision.
const TEAMS_CAPABILITIES_OPT_IN: readonly TeamsCapability[] = ['group_chat_bot', 'channel_bot', 'guest_ticket_submission'];

// Notification categories that default to disabled for new tenants. `new_ticket`
// remains opt-in until its settings toggle is exposed and admins consciously
// choose to receive personal Teams alerts for every newly created ticket.
const TEAMS_NOTIFICATION_CATEGORIES_OPT_IN: readonly TeamsNotificationCategory[] = ['new_ticket'];

/**
 * For callers that do not surface the bot-connector fields at all. Never
 * returned to a settings surface — `getTeamsIntegrationStatusImpl` and the save
 * path resolve the real status.
 */
const UNRESOLVED_BOT_CONNECTOR_STATUS: TeamsBotConnectorStatus = {
  configured: false,
  credentialSource: 'env',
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
    botCredentialSource: botConnector.credentialSource,
  };
}

function mapTeamsIntegrationRow(
  row: TeamsIntegrationRow | null | undefined,
  botConnector: TeamsBotConnectorStatus
): TeamsIntegrationPayload {
  if (!row) {
    return defaultTeamsIntegrationState(botConnector);
  }

  return {
    selectedProfileId: row.selected_profile_id || null,
    installStatus: isTeamsInstallStatus(row.install_status) ? row.install_status : 'not_configured',
    enabledCapabilities: normalizeEnumArray(row.enabled_capabilities, TEAMS_CAPABILITIES),
    notificationCategories: normalizeEnumArray(row.notification_categories, TEAMS_NOTIFICATION_CATEGORIES),
    notificationChannels: normalizeNotificationChannels(row.notification_channels),
    allowedActions: normalizeEnumArray(row.allowed_actions, TEAMS_ALLOWED_ACTIONS),
    appId: row.app_id || null,
    botId: row.bot_id || null,
    packageMetadata: row.package_metadata && typeof row.package_metadata === 'object'
      ? row.package_metadata as Record<string, unknown>
      : null,
    lastError: row.last_error || null,
    defaultMeetingOrganizerUpn: normalizeNullableString(row.default_meeting_organizer_upn),
    defaultMeetingOrganizerObjectId: normalizeNullableString(row.default_meeting_organizer_object_id),
    sendMeetingInvites: row.send_meeting_invites !== false,
    downloadRecordings: Boolean(row.download_recordings),
    exposeRecordingsInPortal: Boolean(row.expose_recordings_in_portal),
    botConnectorConfigured: botConnector.configured,
    botCredentialSource: botConnector.credentialSource,
  };
}

async function getTeamsIntegrationRow(knex: any, tenant: string): Promise<TeamsIntegrationRow | undefined> {
  const row = await tenantDb(knex, tenant).table<TeamsIntegrationRow>('teams_integrations').first();
  return row || undefined;
}

async function getMicrosoftProfileRow(knex: any, tenant: string, profileId: string): Promise<MicrosoftProfileRow | undefined> {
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

  const response = await fetch(`${getMicrosoftGraphBaseUrl()}/users/${encodeURIComponent(organizerUpn)}`, {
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
    return requireReady ? { error: 'A Microsoft profile must be selected before Teams can be activated' } : {};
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

export async function getTeamsIntegrationStatusImpl(
  user: unknown,
  { tenant }: { tenant: string }
): Promise<TeamsIntegrationStatusResponseWithChannels> {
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
      // Read fresh: the admin may have just supplied the profile's client
      // secret, and editing a Microsoft profile evicts nothing, so a cached
      // "not configured" would keep the cannot-reply banner up for a minute.
      integration: mapTeamsIntegrationRow(
        row,
        await resolveTeamsBotConnectorStatus(tenant, { fresh: true })
      ),
    };
  } catch (err: any) {
    return { success: false, error: err?.message || 'Failed to load Teams integration settings' };
  }
}

export async function getTeamsIntegrationExecutionStateImpl(
  tenant: string
): Promise<TeamsIntegrationExecutionStateWithChannels> {
  const availability = await getTeamsAvailability({ tenantId: tenant });
  if (availability.enabled === false) {
    return DEFAULT_EXECUTION_STATE;
  }

  const { knex } = await createTenantKnex();
  const row = await getTeamsIntegrationRow(knex, tenant);
  // The execution state carries none of the bot-connector fields, and this runs
  // on every inbound activity, so the credential resolver is deliberately not
  // consulted here: in profile mode that would be a profile row plus a
  // tenant-secret read per activity for a value nobody reads. Senders resolve
  // their own credentials and fail closed on their own.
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

// The "Online Meeting" interaction type is the surface MSP users pick to schedule Teams
// meetings. Rather than backfilling it into every tenant, we provision it lazily into a
// tenant's own interaction_types the first time they activate Teams. Idempotent and linked
// to the system type so the QuickAdd toggle and detail views resolve it reliably.
async function ensureOnlineMeetingInteractionType(
  knex: any,
  tenant: string,
  userId: string | null
): Promise<void> {
  try {
    const db = tenantDb(knex, tenant);
    const systemType = await db.table('system_interaction_types')
      .where({ type_name: 'Online Meeting' })
      .first('type_id', 'icon');
    if (!systemType) {
      return;
    }

    const existing = await db.table('interaction_types')
      .andWhere((builder: any) => {
        builder.where({ system_type_id: systemType.type_id }).orWhere({ type_name: 'Online Meeting' });
      })
      .first('type_id');
    if (existing) {
      return;
    }

    const maxRow = await db.table('interaction_types').max('display_order as max').first();
    const nextOrder = (typeof maxRow?.max === 'number' ? maxRow.max : -1) + 1;

    await db.table('interaction_types').insert({
      tenant,
      type_name: 'Online Meeting',
      icon: systemType.icon || 'video',
      system_type_id: systemType.type_id,
      display_order: nextOrder,
      created_by: userId,
    });
  } catch (error: any) {
    // Non-fatal: the integration save must still succeed; an admin can add the type manually.
    logger.warn('[TeamsIntegration] Failed to ensure Online Meeting interaction type', {
      tenant,
      error: error?.message || String(error),
    });
  }
}

export async function saveTeamsIntegrationSettingsImpl(
  user: unknown,
  { tenant }: { tenant: string },
  input: TeamsIntegrationSettingsInputWithChannels
): Promise<TeamsIntegrationStatusResponseWithChannels> {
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
    const botConnector = await resolveTeamsBotConnectorStatus(tenant);
    const next = {
      ...defaultTeamsIntegrationState(botConnector),
      ...mapTeamsIntegrationRow(existing, botConnector),
    };

    const selectedProfileId = input.selectedProfileId === undefined ? next.selectedProfileId : input.selectedProfileId;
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

    const selectedProfileChanged = Boolean(existing?.selected_profile_id) && existing?.selected_profile_id !== (selectedProfileId ?? null);
    const installStatus = selectedProfileChanged && requestedInstallStatus !== 'not_configured'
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

    // Only a changed UPN warrants a live Graph lookup; see the shared copy in
    // packages/integrations for why re-resolving on every save broke unrelated
    // toggles. Kept aligned so the two copies cannot drift apart again.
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
      package_metadata: selectedProfileChanged || !next.packageMetadata
        ? null
        : toJsonbValue(next.packageMetadata),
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

    // The selected profile may have changed, so any credentials cached from the
    // previous one are stale.
    evictProfileBotCredentials(tenant);

    // Provision the Online Meeting interaction type once the tenant activates Teams.
    if (installStatus === 'active') {
      await ensureOnlineMeetingInteractionType(knex, tenant, (user as any)?.user_id ?? null);
    }

    return {
      success: true,
      // Re-resolved: saving may have changed which profile supplies the
      // credentials, so the banner must reflect the row just written.
      integration: mapTeamsIntegrationRow(
        row,
        await resolveTeamsBotConnectorStatus(tenant, { fresh: true })
      ),
    };
  } catch (err: any) {
    return { success: false, error: err?.message || 'Failed to save Teams integration settings' };
  }
}
