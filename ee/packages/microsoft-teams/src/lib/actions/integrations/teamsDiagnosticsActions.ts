'use server';

import crypto from 'node:crypto';

import { hasPermission } from '@alga-psa/auth/rbac';
import { withAuth } from '@alga-psa/auth/withAuth';
import { createTenantKnex, tenantDb } from '@alga-psa/db';
import {
  runDiagnosticsSteps,
  type DiagnosticsStep,
  type DiagnosticsStepDefinition,
  type DiagnosticsStepStatus,
} from '@alga-psa/shared/services/diagnostics';
import type { ChatTicketCardPayload } from '@alga-psa/shared/lib/notifications/chatChannelProvider';

import {
  resolveTeamsRecipientLink,
} from '../../notifications/teamsNotificationDelivery';
import {
  writeTeamsDeliveryRow,
  type TeamsDeliveryErrorCode,
} from '../../notifications/teamsDeliveryRecorder';
import {
  getLatestTeamsConversationReferenceImpl,
} from '../../teams/bot/teamsConversationReferences';
import { sendBotActivity } from '../../teams/bot/teamsBotConnector';
import {
  resolveBotCredentials,
  teamsBotCredentialGuidance,
  type BotCredentialSource,
} from '../../teams/bot/teamsBotCredentials';
import type { TeamsBotResponseActivity } from '../../teams/bot/teamsBotHandler';
import { getTeamsAvailability } from '../../teams/teamsAvailability';
import {
  discoverTeamsChannels,
  normalizeTeamsDisplayLabel,
  type DiscoverTeamsChannelsResult,
  type TeamsChannelDiscoveryRemediation,
  type TeamsDiscoveredChannel,
} from '../../teams/teamsChannelDiscovery';
import { resolveTeamsRecordingsWebhookUrl } from '../../meetings/artifactSubscriptions';
import {
  RECORDING_CAPTURE_HEALTH_WINDOW_MS,
  summarizeRecordingCaptureHealth,
  type RecordingCaptureHealth,
  type RecordingCaptureProblem,
  type RecordingCaptureRow,
} from '../../meetings/recordingCaptureHealth';

type TeamsTestMessageSkipReason =
  | 'integration_inactive'
  | 'capability_disabled'
  | 'bot_not_configured'
  | 'missing_user_linkage'
  | 'missing_conversation_reference'
  | 'bot_activity_skipped';

export type TeamsTestMessageResult =
  | {
      status: 'sent';
      detail: string;
      deliveryId: string | null;
    }
  | {
      status: 'skipped';
      reason: TeamsTestMessageSkipReason;
      detail: string;
      deliveryId: string | null;
    }
  | {
      status: 'failed';
      errorMessage: string;
      detail: string;
      deliveryId: string | null;
    };

export interface SendTeamsTestChannelCardInput {
  channelId: string;
  containerId?: string | null;
  displayName?: string | null;
}

export type TeamsTestChannelCardResult =
  | {
      status: 'sent';
      detail: string;
      providerMessageId: string | null;
    }
  | {
      status: 'skipped';
      reason: string;
      detail: string;
      providerMessageId: null;
    }
  | {
      status: 'failed';
      detail: string;
      providerMessageId: null;
      errorCode: string;
      errorMessage: string;
      retryable: boolean;
    };

interface TeamsIntegrationRow {
  tenant: string;
  selected_profile_id?: string | null;
  install_status: string | null;
  enabled_capabilities: unknown;
  app_id?: string | null;
  bot_id?: string | null;
  package_metadata?: unknown;
  default_meeting_organizer_upn?: string | null;
  default_meeting_organizer_object_id?: string | null;
  recordings_subscription_id?: string | null;
  recordings_subscription_expires_at?: Date | string | null;
  transcripts_subscription_id?: string | null;
  transcripts_subscription_expires_at?: Date | string | null;
}

interface MicrosoftProfileRow {
  tenant: string;
  profile_id: string;
  client_id: string | null;
  tenant_id: string | null;
  client_secret_ref: string | null;
  is_archived: boolean | null;
}

const TEST_MESSAGE_TEXT = 'AlgaPSA Teams test message';
const MISSING_CONVERSATION_REFERENCE_DETAIL =
  'Open the AlgaPSA bot in Teams and send it any message first, then retry.';
const LINK_MICROSOFT_ACCOUNT_RECOMMENDATION = 'Link your Microsoft account in your profile settings.';
const MESSAGE_BOT_RECOMMENDATION = 'Open the AlgaPSA bot in Teams and send it any message first, then retry.';
const ACTIVATE_INTEGRATION_RECOMMENDATION = 'Activate the Teams integration in settings.';
const BOT_PROFILE_MANIFEST_RECOMMENDATION =
  'Regenerate the Teams app package so its bot id matches the Microsoft profile selected for Teams.';

// Plain words for what Microsoft refuses. The settings page translates both
// strings, by `data.reason` and by the exact recommendation text.
const RECORDING_CAPTURE_PROBLEMS: Record<RecordingCaptureProblem, { detail: string; recommendation: string }> = {
  transcript_access_disabled: {
    detail: 'Microsoft refuses meeting transcripts because "Microsoft Graph access" is turned off in the Teams admin center. Recordings are still saved.',
    recommendation: 'In the Teams admin center, open Meetings > Meeting settings > Transcript API access and turn on "Microsoft Graph access".',
  },
  speaker_attribution_disabled: {
    detail: 'Meeting transcripts are saved without speaker names because "Include speaker attribution" is turned off in the Teams admin center.',
    recommendation: 'In the Teams admin center, open Meetings > Meeting settings > Transcript API access, select Configure and turn on "Include speaker attribution".',
  },
  transcript_permission_denied: {
    detail: 'Microsoft denies AlgaPSA access to meeting transcripts.',
    recommendation: 'Grant admin consent for OnlineMeetingTranscript.Read.All in Microsoft Entra and check the Teams application access policy for the meeting organizer.',
  },
  recording_permission_denied: {
    detail: 'Microsoft denies AlgaPSA access to meeting recordings.',
    recommendation: 'Grant admin consent for OnlineMeetingRecording.Read.All in Microsoft Entra and check the Teams application access policy for the meeting organizer.',
  },
};

async function getRecordingCaptureHealth(knex: any, tenant: string): Promise<RecordingCaptureHealth | null> {
  const now = new Date();
  const rows: RecordingCaptureRow[] = await tenantDb(knex, tenant).table('online_meetings')
    .where({ provider: 'teams' })
    // Cancelled and failed rows carry creation/cleanup codes, not a fetch result.
    .whereIn('status', ['recording_pending', 'recording_ready', 'no_recording'])
    .andWhere('last_fetch_at', '>=', new Date(now.getTime() - RECORDING_CAPTURE_HEALTH_WINDOW_MS))
    .orderBy('last_fetch_at', 'desc')
    .limit(200)
    .select('error_code', 'last_fetch_at');
  return summarizeRecordingCaptureHealth(rows, now);
}

function credentialSourceLabel(source: BotCredentialSource): string {
  return source === 'profile' ? 'Microsoft profile' : 'environment';
}

export type TeamsDiagnosticsStatus = DiagnosticsStepStatus;

/**
 * Teams' public step shape. The shared kernel owns id/title/durationMs/data;
 * Teams additionally projects a required string `detail` and a string `error`,
 * and omits `startedAt`/`http` to keep its existing report contract.
 */
export interface TeamsDiagnosticsStep
  extends Pick<DiagnosticsStep<Record<string, unknown>>, 'id' | 'title' | 'durationMs' | 'data'> {
  status: DiagnosticsStepStatus;
  detail: string;
  error?: string;
}

export interface TeamsDiagnosticsReport {
  createdAt: string;
  overallStatus: Exclude<TeamsDiagnosticsStatus, 'skip'>;
  steps: TeamsDiagnosticsStep[];
  recommendations: string[];
}

interface StepOutcome {
  status: TeamsDiagnosticsStatus;
  detail: string;
  data?: Record<string, unknown>;
  error?: string;
  recommendations?: string[];
}

function isClientPortalUser(user: any): boolean {
  return user?.user_type === 'client';
}

async function assertCanManageTeamsSettings(user: any): Promise<void> {
  if (isClientPortalUser(user) || !(await hasPermission(user as any, 'system_settings', 'update'))) {
    throw new Error('Forbidden');
  }
}

function normalizeString(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

function normalizeStringArray(values: unknown): string[] {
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

  return normalizedValues
    .filter((value): value is string => typeof value === 'string')
    .map((value) => value.trim())
    .filter(Boolean);
}

async function getTeamsIntegrationRow(knex: any, tenant: string): Promise<TeamsIntegrationRow | null> {
  const row = await tenantDb(knex, tenant).table<TeamsIntegrationRow>('teams_integrations').first();
  return row || null;
}

async function getMicrosoftProfileRow(
  knex: any,
  tenant: string,
  profileId: string
): Promise<MicrosoftProfileRow | null> {
  const row = await tenantDb(knex, tenant).table<MicrosoftProfileRow>('microsoft_profiles').where({ profile_id: profileId }).first();
  return row || null;
}

function getPackageBaseUrl(metadata: unknown): string {
  if (!metadata || typeof metadata !== 'object') {
    return '';
  }
  return normalizeString((metadata as { baseUrl?: unknown }).baseUrl);
}

function getPackageWebApplicationInfoId(metadata: unknown): string {
  let parsed = metadata;
  if (typeof parsed === 'string') {
    try {
      parsed = JSON.parse(parsed);
    } catch {
      return '';
    }
  }
  if (!parsed || typeof parsed !== 'object') {
    return '';
  }
  const webApplicationInfo = (parsed as { webApplicationInfo?: unknown }).webApplicationInfo;
  if (!webApplicationInfo || typeof webApplicationInfo !== 'object') {
    return '';
  }
  return normalizeString((webApplicationInfo as { id?: unknown }).id);
}

function isResolvableBaseUrl(value: string): boolean {
  if (!value) {
    return false;
  }
  try {
    const url = new URL(value);
    return url.protocol === 'https:' || url.protocol === 'http:';
  } catch {
    return false;
  }
}

function serializeDate(value: unknown): string | null {
  if (value instanceof Date) {
    return value.toISOString();
  }
  return normalizeString(value) || null;
}

function mapDeliveryRow(row: Record<string, unknown> | null | undefined): Record<string, unknown> | null {
  if (!row) {
    return null;
  }
  return {
    deliveryId: row.delivery_id ?? null,
    status: row.status ?? null,
    category: row.category ?? null,
    destinationType: row.destination_type ?? null,
    destinationId: row.destination_id ?? null,
    errorCode: row.error_code ?? null,
    errorMessage: row.error_message ?? null,
    createdAt: serializeDate(row.created_at),
    sentAt: serializeDate(row.sent_at),
    deliveredAt: serializeDate(row.delivered_at),
  };
}

async function getLatestDelivery(knex: any, tenant: string, statuses?: string[]): Promise<Record<string, unknown> | null> {
  const query = tenantDb(knex, tenant).table('teams_notification_deliveries')
    .modify((builder: any) => {
      if (statuses && statuses.length > 0) {
        builder.whereIn('status', statuses);
      }
    })
    .orderBy('created_at', 'desc')
    .orderBy('delivery_id', 'desc');

  const row = await query.first([
    'delivery_id',
    'status',
    'category',
    'destination_type',
    'destination_id',
    'error_code',
    'error_message',
    'created_at',
    'sent_at',
    'delivered_at',
  ]);
  return row || null;
}

function mapSkipReasonToErrorCode(reason: TeamsTestMessageSkipReason): TeamsDeliveryErrorCode {
  switch (reason) {
    case 'integration_inactive':
      return 'integration_inactive';
    case 'missing_user_linkage':
    case 'missing_conversation_reference':
      return 'user_not_mapped';
    case 'capability_disabled':
    case 'bot_not_configured':
    case 'bot_activity_skipped':
      return 'package_misconfigured';
    default: {
      const exhaustive: never = reason;
      return exhaustive;
    }
  }
}

async function recordTeamsTestDelivery(params: {
  tenant: string;
  userId: string;
  microsoftUserId?: string | null;
  status: 'skipped' | 'sent' | 'failed';
  reason?: TeamsTestMessageSkipReason | null;
  errorMessage?: string | null;
  retryable?: boolean | null;
  sentAt?: string | null;
}) {
  return writeTeamsDeliveryRow({
    tenant: params.tenant,
    internalNotificationId: null,
    category: 'test',
    destinationType: 'bot_test',
    destinationId: normalizeString(params.microsoftUserId) || normalizeString(params.userId) || 'unknown',
    attemptNumber: 1,
    idempotencyNonce: crypto.randomUUID(),
    status: params.status,
    errorCode: params.reason ? mapSkipReasonToErrorCode(params.reason) : params.status === 'failed' ? 'transient' : null,
    errorMessage: params.errorMessage || params.reason || null,
    retryable: typeof params.retryable === 'boolean' ? params.retryable : params.status === 'failed',
    sentAt: params.sentAt ?? null,
  });
}

function buildTeamsTestActivity(params: {
  tenant: string;
  userId: string;
}): TeamsBotResponseActivity {
  return {
    type: 'message',
    text: TEST_MESSAGE_TEXT,
    inputHint: 'acceptingInput',
    attachments: [
      {
        contentType: 'application/vnd.microsoft.card.hero',
        content: {
          title: TEST_MESSAGE_TEXT,
          text: 'Teams proactive messaging is configured for this admin account.',
        },
      },
    ],
    metadata: {
      tenantId: params.tenant,
      userId: params.userId,
      commandId: 'teams_test_message',
      conversationType: 'personal',
    },
  };
}

function skippedResult(
  reason: TeamsTestMessageSkipReason,
  detail: string,
  deliveryId: string | null
): TeamsTestMessageResult {
  return {
    status: 'skipped',
    reason,
    detail,
    deliveryId,
  };
}

/**
 * Project a kernel step back to the Teams report shape: string errors, a
 * required detail line, and no startedAt (historically omitted).
 */
function projectTeamsStep(step: DiagnosticsStep<Record<string, unknown>>): TeamsDiagnosticsStep {
  return {
    id: step.id,
    title: step.title,
    status: step.status,
    detail: step.detail ?? step.error?.message ?? '',
    durationMs: step.durationMs,
    ...(step.data ? { data: step.data } : {}),
    ...(step.error ? { error: step.error.message } : {}),
  };
}

export async function sendTeamsTestMessageImpl(
  user: unknown,
  { tenant }: { tenant: string },
  _input: Record<string, never> = {}
): Promise<TeamsTestMessageResult> {
  await assertCanManageTeamsSettings(user as any);

  const userId = normalizeString((user as any)?.user_id);

  const { knex } = await createTenantKnex(tenant);
  const integration = await getTeamsIntegrationRow(knex, tenant);
  if (!integration || normalizeString(integration.install_status) !== 'active') {
    const delivery = await recordTeamsTestDelivery({
      tenant,
      userId,
      status: 'skipped',
      reason: 'integration_inactive',
      retryable: false,
    });
    return skippedResult('integration_inactive', 'Activate the Teams integration before sending a test message.', delivery.deliveryId);
  }

  const capabilities = normalizeStringArray(integration.enabled_capabilities);
  if (!capabilities.includes('personal_bot')) {
    const delivery = await recordTeamsTestDelivery({
      tenant,
      userId,
      status: 'skipped',
      reason: 'capability_disabled',
      retryable: false,
    });
    return skippedResult('capability_disabled', 'Enable the Teams personal bot capability before sending a test message.', delivery.deliveryId);
  }

  // Fresh, like every admin-facing read: a profile edit evicts nothing, so a
  // cached "nothing resolved" would skip a send the tenant can now make.
  if (!(await resolveBotCredentials(tenant, { fresh: true }))) {
    const delivery = await recordTeamsTestDelivery({
      tenant,
      userId,
      status: 'skipped',
      reason: 'bot_not_configured',
      retryable: false,
    });
    return skippedResult('bot_not_configured', teamsBotCredentialGuidance(), delivery.deliveryId);
  }

  const recipientLink = await resolveTeamsRecipientLink(tenant, userId);
  if (!recipientLink) {
    const delivery = await recordTeamsTestDelivery({
      tenant,
      userId,
      status: 'skipped',
      reason: 'missing_user_linkage',
      retryable: false,
    });
    return skippedResult('missing_user_linkage', 'Link your Microsoft account before sending a Teams test message.', delivery.deliveryId);
  }

  const conversationReference = await getLatestTeamsConversationReferenceImpl({
    tenant,
    microsoftUserId: recipientLink.providerAccountId,
  });
  if (!conversationReference) {
    const delivery = await recordTeamsTestDelivery({
      tenant,
      userId,
      microsoftUserId: recipientLink.providerAccountId,
      status: 'skipped',
      reason: 'missing_conversation_reference',
      retryable: false,
    });
    return skippedResult('missing_conversation_reference', MISSING_CONVERSATION_REFERENCE_DETAIL, delivery.deliveryId);
  }

  const sentAt = new Date().toISOString();
  try {
    const result = await sendBotActivity({
      tenant,
      serviceUrl: conversationReference.serviceUrl,
      conversationId: conversationReference.conversationId,
      activity: buildTeamsTestActivity({ tenant, userId }),
    });

    if (result.status === 'skipped') {
      const delivery = await recordTeamsTestDelivery({
        tenant,
        userId,
        microsoftUserId: recipientLink.providerAccountId,
        status: 'skipped',
        reason: 'bot_activity_skipped',
        errorMessage: result.reason || 'Bot Framework send skipped.',
        retryable: false,
      });
      return skippedResult('bot_activity_skipped', result.reason || 'Bot Framework send skipped.', delivery.deliveryId);
    }

    const delivery = await recordTeamsTestDelivery({
      tenant,
      userId,
      microsoftUserId: recipientLink.providerAccountId,
      status: 'sent',
      retryable: false,
      sentAt,
    });
    return {
      status: 'sent',
      detail: 'Teams test message sent.',
      deliveryId: delivery.deliveryId,
    };
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : String(error || 'Unknown error');
    const delivery = await recordTeamsTestDelivery({
      tenant,
      userId,
      microsoftUserId: recipientLink.providerAccountId,
      status: 'failed',
      errorMessage,
      retryable: true,
      sentAt,
    });

    return {
      status: 'failed',
      errorMessage,
      detail: 'Teams test message failed.',
      deliveryId: delivery.deliveryId,
    };
  }
}

export async function runTeamsDiagnosticsImpl(
  user: unknown,
  { tenant }: { tenant: string },
  _input: Record<string, never> = {}
): Promise<TeamsDiagnosticsReport> {
  await assertCanManageTeamsSettings(user as any);

  const userId = normalizeString((user as any)?.user_id);
  const stepDefinitions: Array<DiagnosticsStepDefinition<null, Record<string, unknown>>> = [];
  let integration: TeamsIntegrationRow | null = null;
  let microsoftUserId: string | null = null;
  let conversationReferenceFound = false;
  const { knex } = await createTenantKnex(tenant);

  const defineStep = (id: string, title: string, fn: () => Promise<StepOutcome>): void => {
    stepDefinitions.push({
      id,
      title,
      run: async () => {
        const outcome = await fn();
        return {
          status: outcome.status,
          detail: outcome.detail,
          data: outcome.data,
          error: outcome.error ? { message: outcome.error } : undefined,
          recommendations: outcome.recommendations,
        };
      },
    });
  };

  defineStep('integration_status', 'Teams integration status', async () => {
    integration = await getTeamsIntegrationRow(knex, tenant);
    if (!integration) {
      return {
        status: 'fail',
        detail: 'Teams integration settings have not been saved.',
        recommendations: [ACTIVATE_INTEGRATION_RECOMMENDATION],
      };
    }
    if (normalizeString(integration.install_status) !== 'active') {
      return {
        status: 'warn',
        detail: `Teams integration is ${normalizeString(integration.install_status) || 'not_configured'}.`,
        data: { installStatus: integration.install_status },
        recommendations: [ACTIVATE_INTEGRATION_RECOMMENDATION],
      };
    }
    return {
      status: 'pass',
      detail: 'Teams integration is active.',
      data: { installStatus: integration.install_status },
    };
  });

  defineStep('capabilities', 'Teams capabilities', async () => {
    if (!integration) {
      return { status: 'skip', detail: 'Teams integration settings are required before capabilities can be checked.' };
    }
    const capabilities = normalizeStringArray(integration.enabled_capabilities);
    const missing = ['personal_bot', 'activity_notifications'].filter((capability) => !capabilities.includes(capability));
    if (missing.length > 0) {
      return {
        status: 'warn',
        detail: `Missing required capabilities: ${missing.join(', ')}.`,
        data: { enabledCapabilities: capabilities, missingCapabilities: missing },
        recommendations: ['Enable personal bot and activity notifications for Teams.'],
      };
    }
    return {
      status: 'pass',
      detail: 'Personal bot and activity notifications are enabled.',
      data: { enabledCapabilities: capabilities },
    };
  });

  defineStep('microsoft_profile', 'Microsoft profile readiness', async () => {
    if (!integration) {
      return { status: 'skip', detail: 'Teams integration settings are required before profile readiness can be checked.' };
    }
    const selectedProfileId = normalizeString(integration.selected_profile_id);
    if (!selectedProfileId) {
      return {
        status: 'fail',
        detail: 'No Microsoft profile is selected for Teams.',
        recommendations: ['Select a ready Microsoft profile for Teams.'],
      };
    }
    const profile = await getMicrosoftProfileRow(knex, tenant, selectedProfileId);
    if (!profile) {
      return {
        status: 'fail',
        detail: 'Selected Microsoft profile was not found.',
        data: { selectedProfileId },
        recommendations: ['Select a ready Microsoft profile for Teams.'],
      };
    }
    if (profile.is_archived) {
      return {
        status: 'fail',
        detail: 'Selected Microsoft profile is archived.',
        data: { selectedProfileId },
        recommendations: ['Select an active Microsoft profile for Teams.'],
      };
    }
    if (!normalizeString(profile.client_secret_ref)) {
      return {
        status: 'fail',
        detail: 'Selected Microsoft profile is missing a client secret reference.',
        data: { selectedProfileId },
        recommendations: ['Complete Microsoft profile credentials before activating Teams.'],
      };
    }
    return {
      status: 'pass',
      detail: 'Selected Microsoft profile is ready.',
      data: { selectedProfileId },
    };
  });

  defineStep('recording_permissions', 'Teams recording and transcript permissions', async () => {
    if (!integration) {
      return { status: 'skip', detail: 'Teams integration settings are required before recording permissions can be checked.' };
    }

    const organizerUpn = normalizeString(integration.default_meeting_organizer_upn);
    const organizerObjectId = normalizeString(integration.default_meeting_organizer_object_id);
    if (!organizerUpn) {
      return {
        status: 'warn',
        detail: 'No Teams meeting organizer is configured, so recording and transcript capture cannot run.',
        data: { recordingsAvailable: false, reason: 'no_organizer' },
        recommendations: ['Configure the default Teams meeting organizer in Teams settings.'],
      };
    }

    if (!organizerObjectId) {
      return {
        status: 'warn',
        detail: 'The Teams meeting organizer object id is missing. Save the organizer in Teams settings so recording and transcript capture can address Graph by object id.',
        data: { recordingsAvailable: false, reason: 'missing_organizer_object_id', organizerUpn },
        recommendations: ['Save the default Teams meeting organizer again so AlgaPSA can resolve its Microsoft Entra object id.'],
      };
    }

    const captureHealth = await getRecordingCaptureHealth(knex, tenant);
    if (captureHealth) {
      const problem = RECORDING_CAPTURE_PROBLEMS[captureHealth.reason];
      return {
        status: 'warn',
        detail: `${problem.detail} Meetings affected in the last 7 days: ${captureHealth.affectedMeetings}.`,
        data: { recordingsAvailable: true, organizerUpn, organizerObjectId, ...captureHealth },
        recommendations: [problem.recommendation],
      };
    }

    return {
      status: 'pass',
      detail: 'Recording capture prerequisites are configured in AlgaPSA. Confirm Microsoft Graph recording/transcript admin consent and Exchange mailbox scoping in Microsoft 365.',
      data: {
        recordingsAvailable: true,
        organizerUpn,
        organizerObjectId,
        requiredGraphApplicationPermissions: [
          'Calendars.ReadWrite',
          'OnlineMeetingRecording.Read.All',
          'OnlineMeetingTranscript.Read.All',
        ],
        exchangeMailboxScopingRequired: true,
      },
    };
  });

  defineStep('package_metadata', 'Teams package metadata', async () => {
    if (!integration) {
      return { status: 'skip', detail: 'Teams integration settings are required before package metadata can be checked.' };
    }
    const appId = normalizeString(integration.app_id);
    const baseUrl = getPackageBaseUrl(integration.package_metadata);
    if (!appId || !integration.package_metadata) {
      return {
        status: 'fail',
        detail: 'Teams app package has not been generated.',
        data: { appId: appId || null, baseUrl: baseUrl || null },
        recommendations: ['Generate the Teams app package before running end-to-end validation.'],
      };
    }
    if (!isResolvableBaseUrl(baseUrl)) {
      return {
        status: 'warn',
        detail: 'Teams package base URL is missing or invalid.',
        data: { appId, baseUrl: baseUrl || null },
        recommendations: ['Regenerate the Teams package with a reachable base URL.'],
      };
    }
    return {
      status: 'pass',
      detail: 'Teams package metadata is present.',
      data: { appId, baseUrl },
    };
  });

  defineStep('bot_connector', 'Bot connector credentials', async () => {
    // Diagnostics exist to report the current state, so they never read the
    // resolver's cache — nothing evicts it when the profile is edited.
    const credentials = await resolveBotCredentials(tenant, { fresh: true });
    if (!credentials) {
      return {
        status: 'fail',
        detail: 'Teams bot connector credentials are not configured.',
        recommendations: [teamsBotCredentialGuidance()],
      };
    }
    return {
      status: 'pass',
      detail: `Teams bot connector credentials are configured (source: ${credentialSourceLabel(credentials.source)}).`,
      data: { credentialSource: credentials.source },
    };
  });

  defineStep('bot_id_consistency', 'Manifest bot id matches runtime credentials', async () => {
    if (!integration || !integration.package_metadata) {
      return {
        status: 'skip',
        detail: 'Generate the Teams app package before the manifest bot id can be checked.',
      };
    }

    const manifestBotId =
      getPackageWebApplicationInfoId(integration.package_metadata) || normalizeString(integration.bot_id);
    if (!manifestBotId) {
      return {
        status: 'warn',
        detail: 'The generated Teams package metadata does not record a bot id. Regenerate the Teams app package.',
        recommendations: ['Regenerate the Teams app package so its bot id can be validated.'],
      };
    }

    const credentials = await resolveBotCredentials(tenant, { fresh: true });
    if (!credentials) {
      return {
        status: 'skip',
        detail: 'Bot connector credentials are required before the manifest bot id can be compared.',
        recommendations: [teamsBotCredentialGuidance()],
      };
    }

    // In profile mode both ids originate from the selected profile, but they are
    // captured at different moments: the manifest records the client id that was
    // current when the package was generated, and the profile's client id can be
    // edited (or the profile repointed) afterwards without regenerating it. The
    // comparison is this step's whole purpose, so it runs in both modes.
    if (manifestBotId.toLowerCase() !== credentials.appId.toLowerCase()) {
      if (credentials.source === 'profile') {
        return {
          status: 'fail',
          detail:
            `The generated manifest registers bot id ${manifestBotId}, but the Microsoft profile selected for Teams authenticates as ${credentials.appId}. ` +
            'Teams addresses activities to the manifest bot id, and inbound verification only accepts tokens whose audience is a selected profile client id, so the bot will never reply. ' +
            'Regenerate the Teams app package from the selected profile, or point the profile back at the app registration the package was generated for.',
          data: { manifestBotId, runtimeBotAppId: credentials.appId, credentialSource: credentials.source },
          recommendations: [BOT_PROFILE_MANIFEST_RECOMMENDATION],
        };
      }
      return {
        status: 'fail',
        detail:
          `The generated manifest registers bot id ${manifestBotId}, but the runtime authenticates as TEAMS_BOT_APP_ID ${credentials.appId}. ` +
          'Teams will address activities to the manifest bot id, and inbound verification only accepts tokens for the runtime app id, so the bot will never reply. ' +
          'Create an Azure Bot registration whose Microsoft App ID matches the manifest bot id and set TEAMS_BOT_APP_* to that app, or regenerate the package from the profile that matches the runtime credentials.',
        data: { manifestBotId, runtimeBotAppId: credentials.appId },
        recommendations: [
          'Align the Bot Framework registration, TEAMS_BOT_APP_ID, and the generated manifest bot id (see the Teams setup runbook).',
        ],
      };
    }

    return {
      status: 'pass',
      detail:
        credentials.source === 'profile'
          ? 'The generated manifest bot id matches the Microsoft profile selected for Teams.'
          : 'The generated manifest bot id matches the runtime bot credentials.',
      data: { manifestBotId, runtimeBotAppId: credentials.appId, credentialSource: credentials.source },
    };
  });

  defineStep('artifact_subscriptions', 'Meeting artifact subscriptions', async () => {
    if (!integration || normalizeString(integration.install_status) !== 'active') {
      return {
        status: 'skip',
        detail: 'An active Teams integration is required before meeting artifact subscriptions can be checked.',
      };
    }

    const recordingsSubscriptionId = normalizeString(integration.recordings_subscription_id);
    const transcriptsSubscriptionId = normalizeString(integration.transcripts_subscription_id);
    if (!recordingsSubscriptionId || !transcriptsSubscriptionId) {
      return {
        status: 'fail',
        detail: 'Recording/transcript change-notification subscriptions have not been created.',
        data: {
          recordingsSubscriptionPresent: Boolean(recordingsSubscriptionId),
          transcriptsSubscriptionPresent: Boolean(transcriptsSubscriptionId),
        },
        recommendations: [
          'Create a Teams meeting or wait for the renew-teams-meeting-artifact-subscriptions job to create the recording/transcript subscriptions.',
        ],
      };
    }

    const recordingsExpiresAt = serializeDate(integration.recordings_subscription_expires_at);
    const transcriptsExpiresAt = serializeDate(integration.transcripts_subscription_expires_at);
    const expiryHorizonMs = 3 * 60 * 60 * 1000;
    const now = Date.now();
    const problems: string[] = [];
    for (const { kind, expiresAt } of [
      { kind: 'recordings', expiresAt: recordingsExpiresAt },
      { kind: 'transcripts', expiresAt: transcriptsExpiresAt },
    ]) {
      const expiryTime = expiresAt ? new Date(expiresAt).getTime() : NaN;
      if (Number.isNaN(expiryTime)) {
        problems.push(`The ${kind} subscription has no recorded expiry.`);
      } else if (expiryTime <= now) {
        problems.push(`The ${kind} subscription expired at ${new Date(expiryTime).toISOString()}.`);
      } else if (expiryTime <= now + expiryHorizonMs) {
        problems.push(`The ${kind} subscription is expiring at ${new Date(expiryTime).toISOString()}.`);
      }
    }

    if (problems.length > 0) {
      return {
        status: 'warn',
        detail: problems.join(' '),
        data: { recordingsExpiresAt, transcriptsExpiresAt },
        recommendations: ['Verify the renew-teams-meeting-artifact-subscriptions job is running.'],
      };
    }

    return {
      status: 'pass',
      detail: 'Recording and transcript change-notification subscriptions are active.',
      data: { recordingsExpiresAt, transcriptsExpiresAt },
    };
  });

  defineStep('webhook_reachability', 'Recording webhook base URL', async () => {
    let webhookUrl: string;
    try {
      webhookUrl = resolveTeamsRecordingsWebhookUrl();
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : String(error || 'Unknown error');
      return {
        status: 'fail',
        detail: errorMessage,
        error: errorMessage,
        recommendations: ['Set TEAMS_RECORDINGS_WEBHOOK_URL to a publicly reachable HTTPS URL.'],
      };
    }

    try {
      const response = await fetch(webhookUrl, { method: 'GET', signal: AbortSignal.timeout(5000) });
      return {
        status: 'pass',
        detail: 'The recording webhook base URL responded to an HTTPS probe.',
        data: { webhookUrl, status: response.status },
      };
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : String(error || 'Unknown error');
      return {
        status: 'warn',
        detail: 'The webhook base URL did not respond, so Microsoft Graph subscription validation may not reach it.',
        data: { webhookUrl },
        error: errorMessage,
        recommendations: [
          'Confirm the recording webhook base URL is publicly reachable (DNS, TLS, and firewall) so Microsoft Graph can validate subscriptions.',
        ],
      };
    }
  });

  defineStep('user_linkage', 'Admin Microsoft account linkage', async () => {
    const recipientLink = await resolveTeamsRecipientLink(tenant, userId);
    if (!recipientLink) {
      return {
        status: 'warn',
        detail: 'The current admin is not linked to a Microsoft account.',
        recommendations: [LINK_MICROSOFT_ACCOUNT_RECOMMENDATION],
      };
    }
    microsoftUserId = recipientLink.providerAccountId;
    return {
      status: 'pass',
      detail: 'The current admin is linked to a Microsoft account.',
      data: { microsoftUserId },
    };
  });

  defineStep('conversation_reference', 'Admin Teams conversation reference', async () => {
    if (!microsoftUserId) {
      return {
        status: 'warn',
        detail: 'A Microsoft account link is required before a conversation reference can be checked.',
        recommendations: [LINK_MICROSOFT_ACCOUNT_RECOMMENDATION],
      };
    }
    const reference = await getLatestTeamsConversationReferenceImpl({
      tenant,
      microsoftUserId,
    });
    if (!reference) {
      return {
        status: 'warn',
        detail: MISSING_CONVERSATION_REFERENCE_DETAIL,
        recommendations: [MESSAGE_BOT_RECOMMENDATION],
      };
    }
    conversationReferenceFound = true;
    return {
      status: 'pass',
      detail: 'A personal Teams conversation reference exists for the current admin.',
      data: {
        conversationId: reference.conversationId,
        lastActivityAt: reference.lastActivityAt,
      },
    };
  });

  defineStep('recent_delivery_health', 'Recent Teams delivery health', async () => {
    const [lastSuccess, lastFailure, lastAttempt] = await Promise.all([
      getLatestDelivery(knex, tenant, ['sent', 'delivered']),
      getLatestDelivery(knex, tenant, ['failed']),
      getLatestDelivery(knex, tenant),
    ]);
    const data = {
      lastSuccess: mapDeliveryRow(lastSuccess),
      lastFailure: mapDeliveryRow(lastFailure),
      lastAttempt: mapDeliveryRow(lastAttempt),
    };
    if (lastAttempt?.status === 'failed') {
      return {
        status: 'warn',
        detail: `Most recent Teams delivery failed: ${normalizeString(lastAttempt.error_message) || normalizeString(lastAttempt.error_code) || 'unknown error'}.`,
        data,
        recommendations: ['Review the most recent Teams delivery failure and retry after correcting the cause.'],
      };
    }
    if (!lastAttempt) {
      return {
        status: conversationReferenceFound ? 'pass' : 'skip',
        detail: 'No Teams delivery attempts have been recorded yet.',
        data,
      };
    }
    return {
      status: 'pass',
      detail: 'Most recent Teams delivery did not fail.',
      data,
    };
  });

  const outcome = await runDiagnosticsSteps<null, Record<string, unknown>>({
    context: null,
    steps: stepDefinitions,
    onError: (error) => ({
      error: { message: error instanceof Error ? error.message : String(error || 'Unknown error') },
    }),
  });

  return {
    // Teams historically stamps completion time, not start time.
    createdAt: new Date().toISOString(),
    overallStatus: outcome.overallStatus as TeamsDiagnosticsReport['overallStatus'],
    steps: outcome.steps.map(projectTeamsStep),
    recommendations: outcome.recommendations,
  };
}

const TEST_CHANNEL_CARD_NIL_TICKET_ID = '00000000-0000-0000-0000-000000000000';

function mapTestChannelCardSkipDetail(reason: string): string {
  switch (reason) {
    case 'integration_inactive':
      return 'Activate the Microsoft Teams integration before sending a test ticket card.';
    case 'capability_disabled':
      return 'Enable the Channel Bot capability in Microsoft Teams integration settings before sending a test ticket card.';
    case 'missing_channel_id':
      return 'Select a Microsoft Teams channel before sending a test ticket card.';
    case 'duplicate_delivery':
      return 'The test ticket card was skipped as a duplicate delivery.';
    default:
      return `Teams test ticket card skipped (${reason}).`;
  }
}

export async function sendTeamsTestChannelCardImpl(
  user: unknown,
  { tenant }: { tenant: string },
  input: SendTeamsTestChannelCardInput
): Promise<TeamsTestChannelCardResult> {
  await assertCanManageTeamsSettings(user as any);

  const availability = await getTeamsAvailability({
    tenantId: tenant,
    userId: normalizeString((user as any)?.user_id),
  });
  if (availability.enabled === false) {
    return {
      status: 'skipped',
      reason: availability.reason,
      detail: availability.message,
      providerMessageId: null,
    };
  }

  const channelId = normalizeString(input?.channelId);
  if (!channelId) {
    return {
      status: 'failed',
      detail: 'Select a Microsoft Teams channel before sending a test ticket card.',
      providerMessageId: null,
      errorCode: 'invalid_channel_id',
      errorMessage: 'A target Microsoft Teams channel ID is required.',
      retryable: false,
    };
  }

  const containerId = normalizeString(input?.containerId) || null;
  const displayName = normalizeTeamsDisplayLabel(input?.displayName);

  const {
    MICROSOFT_TEAMS_CHAT_CHANNEL_PROVIDER_ID,
    microsoftTeamsChatChannelProvider,
  } = await import('../../notifications/teamsChatChannelProvider');

  const payload: ChatTicketCardPayload = {
    eventKind: 'ticket_created',
    tenantId: tenant,
    ticket: {
      ticketId: TEST_CHANNEL_CARD_NIL_TICKET_ID,
      ticketNumber: 'TEST-0001',
      title: 'AlgaPSA Teams channel test card',
      statusName: 'New',
      priorityName: 'Normal',
      clientName: 'Diagnostic Test',
      assignedTo: null,
    },
    destination: {
      provider: MICROSOFT_TEAMS_CHAT_CHANNEL_PROVIDER_ID,
      channelId,
      containerId,
      displayName,
    },
    dedupeKey: `teams-test-channel-card:${crypto.randomUUID()}`,
  };

  const delivery = await microsoftTeamsChatChannelProvider.sendTicketCard(payload);
  if (delivery.status === 'delivered') {
    return {
      status: 'sent',
      detail: displayName
        ? `Teams test ticket card sent to ${displayName}.`
        : 'Teams test ticket card sent.',
      providerMessageId: delivery.providerMessageId ?? null,
    };
  }

  if (delivery.status === 'skipped') {
    return {
      status: 'skipped',
      reason: delivery.reason,
      detail: mapTestChannelCardSkipDetail(delivery.reason),
      providerMessageId: null,
    };
  }

  return {
    status: 'failed',
    detail: delivery.errorMessage || 'Teams test ticket card failed.',
    providerMessageId: null,
    errorCode: delivery.errorCode,
    errorMessage: delivery.errorMessage,
    retryable: delivery.retryable,
  };
}

export type {
  DiscoverTeamsChannelsResult,
  TeamsChannelDiscoveryRemediation,
  TeamsDiscoveredChannel,
};

export async function listTeamsDiagnosticChannelsImpl(
  user: unknown,
  { tenant }: { tenant: string },
  _input: Record<string, never> = {}
): Promise<DiscoverTeamsChannelsResult> {
  await assertCanManageTeamsSettings(user as any);

  const availability = await getTeamsAvailability({
    tenantId: tenant,
    userId: normalizeString((user as any)?.user_id),
  });
  if (availability.enabled === false) {
    return {
      status: 'profile_not_ready',
      channels: [],
      remediation: null,
      errorMessage: availability.message,
    };
  }

  return discoverTeamsChannels({ tenantId: tenant });
}

export const listTeamsDiagnosticChannels = withAuth(listTeamsDiagnosticChannelsImpl);
export const sendTeamsTestMessage = withAuth(sendTeamsTestMessageImpl);
export const sendTeamsTestChannelCardAction = withAuth(sendTeamsTestChannelCardImpl);
export const runTeamsDiagnostics = withAuth(runTeamsDiagnosticsImpl);
