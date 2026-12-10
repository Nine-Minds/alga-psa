import logger from '@alga-psa/core/logger';
import { createTenantKnex, tenantDb } from '@alga-psa/db';
import {
  getChatChannelProvider,
  registerChatChannelProvider,
  type ChatChannelDeliveryResult,
  type ChatChannelEventKind,
  type ChatChannelOption,
  type ChatChannelProvider,
  type ChatChannelProviderListResult,
  type ChatTicketCardPayload,
} from '@alga-psa/shared/lib/notifications/chatChannelProvider';
import {
  TEAMS_ALLOWED_ACTIONS,
  type TeamsAllowedAction,
} from '../teams/teamsShared';
import { buildTeamsFullPsaUrl } from '../teams/buildTeamsFullPsaUrl';
import {
  loadChatTicketCardContext,
  type ChatTicketCardContext,
} from '../teams/teamsPsaData';
import { buildProactiveTicketChannelCard } from '../teams/bot/teamsAdaptiveCards';
import {
  BotConnectorRequestError,
  createBotChannelConversation,
  isTrustedServiceUrl,
} from '../teams/bot/teamsBotConnector';
import {
  isBotConnectorConfigured,
  teamsBotCredentialGuidance,
} from '../teams/bot/teamsBotCredentials';
import {
  TEAMS_CHANNEL_BOT_USER_ID,
  findTeamsConversationReferenceByConversationId,
  listTeamsChannelConversationReferences,
  type TeamsConversationReferenceRecord,
} from '../teams/bot/teamsConversationReferences';
import {
  computeTeamsDeliveryIdempotencyKey,
  writeTeamsDeliveryRow,
  type TeamsDeliveryErrorCode,
} from './teamsDeliveryRecorder';

export const MICROSOFT_TEAMS_CHAT_CHANNEL_PROVIDER_ID = 'microsoft_teams';
export const MICROSOFT_TEAMS_CHAT_CHANNEL_DISPLAY_NAME = 'Microsoft Teams';

const TEAMS_INTEGRATION_SETTINGS_PATH = '/msp/settings/integrations';

interface TeamsIntegrationChannelRow {
  tenant?: string;
  install_status?: string | null;
  enabled_capabilities?: unknown;
  allowed_actions?: unknown;
  package_metadata?: unknown;
  app_id?: string | null;
}

function normalizeOptionalString(value: unknown): string | null {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : null;
}

function stripTeamsChannelMessageId(conversationId: string | null): string | null {
  if (!conversationId) {
    return null;
  }
  const stripped = conversationId.replace(/;messageid=[^;]+/gi, '').trim();
  return stripped.length > 0 ? stripped : null;
}

function parseJsonStringArray(value: unknown): string[] {
  let parsed: unknown = value;
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed) {
      return [];
    }
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      return [];
    }
  }

  if (!Array.isArray(parsed)) {
    return [];
  }

  return parsed
    .filter((entry): entry is string => typeof entry === 'string')
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
}

function parseJsonObject(value: unknown): Record<string, unknown> | null {
  let parsed: unknown = value;
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed) {
      return null;
    }
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      return null;
    }
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return null;
  }

  return parsed as Record<string, unknown>;
}

function parseAllowedActions(value: unknown): TeamsAllowedAction[] {
  const allowedSet = new Set<string>(TEAMS_ALLOWED_ACTIONS);
  const result: TeamsAllowedAction[] = [];
  const seen = new Set<string>();

  for (const entry of parseJsonStringArray(value)) {
    if (allowedSet.has(entry) && !seen.has(entry)) {
      seen.add(entry);
      result.push(entry as TeamsAllowedAction);
    }
  }

  return result;
}

function resolveHttpUrl(candidate: string | null | undefined): string | null {
  const normalized = normalizeOptionalString(candidate);
  if (!normalized) {
    return null;
  }
  try {
    const parsed = new URL(normalized);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return null;
    }
    return parsed.toString();
  } catch {
    return null;
  }
}

function resolveTicketOpenUrl(params: {
  payload: ChatTicketCardPayload;
  packageMetadata: unknown;
}): string | null {
  const directUrl = resolveHttpUrl(params.payload.ticket.url);
  if (directUrl) {
    return directUrl;
  }

  const metadata = parseJsonObject(params.packageMetadata);
  const baseUrl = resolveHttpUrl(normalizeOptionalString(metadata?.baseUrl));
  if (!baseUrl) {
    return null;
  }

  const payloadPath = normalizeOptionalString(params.payload.ticket.url);
  const relativePath =
    payloadPath && payloadPath.startsWith('/')
      ? payloadPath
      : buildTeamsFullPsaUrl({ type: 'ticket', ticketId: params.payload.ticket.ticketId });

  if (!relativePath) {
    return null;
  }

  const normalizedBase = baseUrl.replace(/\/+$/, '');
  const normalizedPath = relativePath.startsWith('/') ? relativePath : `/${relativePath}`;
  return resolveHttpUrl(`${normalizedBase}${normalizedPath}`);
}

function mapEventKindToCategory(eventKind: ChatChannelEventKind): string {
  switch (eventKind) {
    case 'ticket_created':
      return 'new_ticket';
    case 'status_entered':
      return 'status_entered';
    case 'customer_reply':
      return 'customer_reply';
    case 'unassigned_escalation':
      return 'escalation';
  }
}

function resolveNormalizedChannelId(ref: TeamsConversationReferenceRecord): string | null {
  return (
    stripTeamsChannelMessageId(normalizeOptionalString(ref.channelId)) ||
    stripTeamsChannelMessageId(normalizeOptionalString(ref.conversationId))
  );
}

function parseTimestampMs(value: string | null): number {
  if (!value) {
    return 0;
  }
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : 0;
}

function isPreferredChannelReference(
  candidate: TeamsConversationReferenceRecord,
  existing: TeamsConversationReferenceRecord
): boolean {
  const candidateCanonical = candidate.microsoftUserId === TEAMS_CHANNEL_BOT_USER_ID;
  const existingCanonical = existing.microsoftUserId === TEAMS_CHANNEL_BOT_USER_ID;
  if (candidateCanonical !== existingCanonical) {
    return candidateCanonical;
  }
  return parseTimestampMs(candidate.lastActivityAt) > parseTimestampMs(existing.lastActivityAt);
}

function mergeChannelReferenceDisplayMetadata(
  primary: TeamsConversationReferenceRecord,
  secondary: TeamsConversationReferenceRecord
): TeamsConversationReferenceRecord {
  return {
    ...primary,
    teamId: primary.teamId ?? secondary.teamId,
    teamAadGroupId: primary.teamAadGroupId ?? secondary.teamAadGroupId,
    teamName: primary.teamName ?? secondary.teamName,
    channelId: primary.channelId ?? secondary.channelId,
    channelName: primary.channelName ?? secondary.channelName,
    tenantIdAad: primary.tenantIdAad ?? secondary.tenantIdAad,
  };
}

function deduplicateTrustedChannelReferences(
  references: TeamsConversationReferenceRecord[]
): Array<{ channelId: string; reference: TeamsConversationReferenceRecord }> {
  const byChannelId = new Map<string, TeamsConversationReferenceRecord>();

  for (const ref of references) {
    if (ref.conversationType !== 'channel') {
      continue;
    }
    if (!ref.serviceUrl || !isTrustedServiceUrl(ref.serviceUrl)) {
      continue;
    }
    const channelId = resolveNormalizedChannelId(ref);
    if (!channelId) {
      continue;
    }

    const existing = byChannelId.get(channelId);
    if (!existing) {
      byChannelId.set(channelId, ref);
      continue;
    }

    if (isPreferredChannelReference(ref, existing)) {
      byChannelId.set(channelId, mergeChannelReferenceDisplayMetadata(ref, existing));
    } else {
      byChannelId.set(channelId, mergeChannelReferenceDisplayMetadata(existing, ref));
    }
  }

  return Array.from(byChannelId.entries()).map(([channelId, reference]) => ({
    channelId,
    reference,
  }));
}

function formatChannelDisplayName(ref: TeamsConversationReferenceRecord): string {
  const teamName = normalizeOptionalString(ref.teamName);
  const channelName = normalizeOptionalString(ref.channelName);
  if (teamName && channelName) {
    return `${teamName} / ${channelName}`;
  }
  return channelName || teamName || 'Teams channel';
}

async function resolveChannelReferenceForSend(
  tenantId: string,
  channelId: string
): Promise<TeamsConversationReferenceRecord | null> {
  const direct = await findTeamsConversationReferenceByConversationId({
    tenantId,
    conversationId: channelId,
  });
  if (
    direct &&
    direct.conversationType === 'channel' &&
    direct.serviceUrl &&
    isTrustedServiceUrl(direct.serviceUrl)
  ) {
    return direct;
  }

  const allChannelRefs = await listTeamsChannelConversationReferences({ tenantId });
  const deduped = deduplicateTrustedChannelReferences(allChannelRefs);
  const matched = deduped.find(
    (entry) =>
      entry.channelId === channelId ||
      entry.reference.conversationId === channelId ||
      entry.reference.channelId === channelId
  );

  return matched?.reference ?? null;
}

function mapBotConnectorError(error: unknown): {
  dbErrorCode: TeamsDeliveryErrorCode;
  resultErrorCode: string;
  errorMessage: string;
  retryable: boolean;
} {
  if (error instanceof BotConnectorRequestError) {
    if (error.status === 403 || error.status === 404) {
      return {
        dbErrorCode: error.status === 404 ? 'graph_not_found' : 'graph_unauthorized',
        resultErrorCode: 'bot_not_installed_in_team',
        errorMessage:
          'Microsoft Teams rejected the channel post because the AlgaPSA app is not installed in the target team or the channel is unavailable. Install the AlgaPSA app in that team and retry.',
        retryable: false,
      };
    }

    if (error.status === 429) {
      return {
        dbErrorCode: 'graph_throttled',
        resultErrorCode: 'graph_throttled',
        errorMessage: error.message || 'Microsoft Teams throttled the channel post request.',
        retryable: true,
      };
    }

    if (error.status >= 500) {
      return {
        dbErrorCode: 'graph_server_error',
        resultErrorCode: 'graph_server_error',
        errorMessage: error.message || 'Microsoft Teams returned a server error while posting to the channel.',
        retryable: true,
      };
    }

    return {
      dbErrorCode: 'unknown',
      resultErrorCode: 'bot_request_rejected',
      errorMessage: error.message || `Microsoft Teams rejected the channel post (${error.status}).`,
      retryable: false,
    };
  }

  const message =
    error instanceof Error && error.message.trim().length > 0
      ? error.message.trim()
      : String(error || 'Unexpected error while posting Microsoft Teams channel card.');

  return {
    dbErrorCode: 'transient',
    resultErrorCode: 'transient',
    errorMessage: message,
    retryable: true,
  };
}

export class MicrosoftTeamsChatChannelProvider implements ChatChannelProvider {
  readonly id = MICROSOFT_TEAMS_CHAT_CHANNEL_PROVIDER_ID;
  readonly displayName = MICROSOFT_TEAMS_CHAT_CHANNEL_DISPLAY_NAME;

  async listChannels(tenantId: string): Promise<ChatChannelProviderListResult> {
    const normalizedTenantId = normalizeOptionalString(tenantId);
    if (!normalizedTenantId) {
      return {
        provider: this.id,
        displayName: this.displayName,
        configured: false,
        available: false,
        channels: [],
        remediationHint: {
          code: 'integration_inactive',
          message:
            'Connect and activate the Microsoft Teams integration before routing board notifications to Teams channels.',
          settingsPath: TEAMS_INTEGRATION_SETTINGS_PATH,
        },
      };
    }

    const { knex, tenant } = await createTenantKnex(normalizedTenantId);
    const scopedTenant = tenant || normalizedTenantId;
    const integration = (await tenantDb(knex, scopedTenant)
      .table<TeamsIntegrationChannelRow>('teams_integrations')
      .first(['install_status', 'enabled_capabilities'])) as TeamsIntegrationChannelRow | undefined;

    if (!integration || integration.install_status !== 'active') {
      return {
        provider: this.id,
        displayName: this.displayName,
        configured: false,
        available: false,
        channels: [],
        remediationHint: {
          code: 'integration_inactive',
          message:
            'Connect and activate the Microsoft Teams integration before routing board notifications to Teams channels.',
          settingsPath: TEAMS_INTEGRATION_SETTINGS_PATH,
        },
      };
    }

    const enabledCapabilities = parseJsonStringArray(integration.enabled_capabilities);
    if (!enabledCapabilities.includes('channel_bot')) {
      return {
        provider: this.id,
        displayName: this.displayName,
        configured: true,
        available: false,
        channels: [],
        remediationHint: {
          code: 'channel_bot_disabled',
          message:
            'Enable the Channel Bot capability in Microsoft Teams integration settings to post ticket cards to channels.',
          settingsPath: TEAMS_INTEGRATION_SETTINGS_PATH,
        },
      };
    }

    if (!(await isBotConnectorConfigured(scopedTenant))) {
      return {
        provider: this.id,
        displayName: this.displayName,
        configured: true,
        available: false,
        channels: [],
        remediationHint: {
          code: 'bot_not_configured',
          message: teamsBotCredentialGuidance(),
          settingsPath: TEAMS_INTEGRATION_SETTINGS_PATH,
        },
      };
    }

    const references = await listTeamsChannelConversationReferences({ tenantId: scopedTenant });
    const deduped = deduplicateTrustedChannelReferences(references);
    const channels: ChatChannelOption[] = deduped
      .map(({ channelId, reference }) => ({
        provider: this.id,
        channelId,
        containerId: reference.teamId ?? reference.teamAadGroupId ?? null,
        containerName: reference.teamName ?? null,
        channelName: reference.channelName ?? null,
        displayName: formatChannelDisplayName(reference),
        ready: true,
        readinessStatus: 'ready' as const,
      }))
      .sort((a, b) => a.displayName.localeCompare(b.displayName, undefined, { sensitivity: 'base' }));

    if (channels.length === 0) {
      return {
        provider: this.id,
        displayName: this.displayName,
        configured: true,
        available: true,
        channels: [],
        remediationHint: {
          code: 'bot_not_installed_in_team',
          message:
            'Install the AlgaPSA app in at least one Microsoft Teams team so channels become available for board notifications.',
          settingsPath: TEAMS_INTEGRATION_SETTINGS_PATH,
        },
      };
    }

    return {
      provider: this.id,
      displayName: this.displayName,
      configured: true,
      available: true,
      channels,
      remediationHint: null,
    };
  }

  async sendTicketCard(payload: ChatTicketCardPayload): Promise<ChatChannelDeliveryResult> {
    const category = mapEventKindToCategory(payload.eventKind);
    const tenantId = normalizeOptionalString(payload.tenantId);
    const channelId = normalizeOptionalString(payload.destination?.channelId);

    if (!tenantId) {
      return {
        status: 'skipped',
        reason: 'missing_tenant_id',
      };
    }

    if (!channelId) {
      await writeTeamsDeliveryRow({
        tenant: tenantId,
        category,
        destinationType: 'channel',
        destinationId: 'missing_channel_id',
        idempotencyNonce: payload.dedupeKey,
        status: 'skipped',
        errorCode: 'package_misconfigured',
        errorMessage: 'Target Microsoft Teams channel ID is missing.',
        retryable: false,
      });
      return {
        status: 'skipped',
        reason: 'missing_channel_id',
      };
    }

    try {
      const { knex, tenant } = await createTenantKnex(tenantId);
      const scopedTenant = tenant || tenantId;

      const integration = (await tenantDb(knex, scopedTenant)
        .table<TeamsIntegrationChannelRow>('teams_integrations')
        .first([
          'install_status',
          'enabled_capabilities',
          'allowed_actions',
          'package_metadata',
          'app_id',
        ])) as TeamsIntegrationChannelRow | undefined;

      if (!integration || integration.install_status !== 'active') {
        await writeTeamsDeliveryRow({
          tenant: scopedTenant,
          category,
          destinationType: 'channel',
          destinationId: channelId,
          idempotencyNonce: payload.dedupeKey,
          status: 'skipped',
          errorCode: 'integration_inactive',
          errorMessage: 'Microsoft Teams integration is not active for this tenant.',
          retryable: false,
        });
        return {
          status: 'skipped',
          reason: 'integration_inactive',
        };
      }

      const enabledCapabilities = parseJsonStringArray(integration.enabled_capabilities);
      if (!enabledCapabilities.includes('channel_bot')) {
        await writeTeamsDeliveryRow({
          tenant: scopedTenant,
          category,
          destinationType: 'channel',
          destinationId: channelId,
          idempotencyNonce: payload.dedupeKey,
          status: 'skipped',
          errorCode: 'feature_disabled',
          errorMessage: 'Microsoft Teams channel_bot capability is disabled.',
          retryable: false,
        });
        return {
          status: 'skipped',
          reason: 'capability_disabled',
        };
      }

      const idempotencyKey = computeTeamsDeliveryIdempotencyKey({
        tenant: scopedTenant,
        destinationType: 'channel',
        destinationId: channelId,
        attemptNumber: 1,
        idempotencyNonce: payload.dedupeKey,
      });

      const existingDelivery = (await tenantDb(knex, scopedTenant)
        .table('teams_notification_deliveries')
        .where({ idempotency_key: idempotencyKey })
        .first(['status'])) as { status?: string | null } | undefined;

      if (existingDelivery && (existingDelivery.status === 'delivered' || existingDelivery.status === 'sent')) {
        return {
          status: 'skipped',
          reason: 'duplicate_delivery',
        };
      }

      const channelRef = await resolveChannelReferenceForSend(scopedTenant, channelId);
      if (!channelRef) {
        const errorMessage =
          'The AlgaPSA Teams app is not installed in the target team. Add the AlgaPSA app to that team in Microsoft Teams so channel notifications can be delivered.';
        await writeTeamsDeliveryRow({
          tenant: scopedTenant,
          category,
          destinationType: 'channel',
          destinationId: channelId,
          idempotencyNonce: payload.dedupeKey,
          status: 'failed',
          errorCode: 'package_misconfigured',
          errorMessage,
          retryable: false,
        });
        return {
          status: 'failed',
          errorCode: 'bot_not_installed_in_team',
          errorMessage,
          retryable: false,
        };
      }

      let cardContext: ChatTicketCardContext | null = null;
      try {
        cardContext = await loadChatTicketCardContext({
          tenantId: scopedTenant,
          ticketId: payload.ticket.ticketId,
          knex,
        });
      } catch (error) {
        logger.warn(
          '[TeamsChatChannelProvider] Failed to load live ticket card context; falling back to payload summary',
          {
            tenant: scopedTenant,
            ticketId: payload.ticket.ticketId,
            error: error instanceof Error ? error.message : String(error),
          }
        );
      }

      const allowedActions = parseAllowedActions(integration.allowed_actions);
      const openUrl = resolveTicketOpenUrl({
        payload,
        packageMetadata: integration.package_metadata,
      });
      const card = buildProactiveTicketChannelCard({
        payload,
        context: cardContext,
        allowedActions,
        openUrl,
        idempotencyKey: payload.dedupeKey,
      });

      const summaryTicketNumber =
        normalizeOptionalString(cardContext?.ticket.ticketNumber) ??
        normalizeOptionalString(payload.ticket.ticketNumber) ??
        'Ticket';
      const summaryTicketTitle =
        normalizeOptionalString(cardContext?.ticket.title) ??
        normalizeOptionalString(payload.ticket.title) ??
        'Ticket update';

      const sentAt = new Date();
      const postResult = await createBotChannelConversation({
        tenant: scopedTenant,
        serviceUrl: channelRef.serviceUrl,
        channelId,
        tenantIdAad: channelRef.tenantIdAad,
        activity: {
          type: 'message',
          summary: `${summaryTicketNumber} — ${summaryTicketTitle}`,
          attachments: [card],
        },
      });

      if (postResult.status === 'skipped') {
        const errorMessage =
          postResult.reason === 'teams_bot_credentials_not_configured'
            ? teamsBotCredentialGuidance()
            : `Unable to post to Microsoft Teams channel (${postResult.reason}).`;
        await writeTeamsDeliveryRow({
          tenant: scopedTenant,
          category,
          destinationType: 'channel',
          destinationId: channelId,
          idempotencyNonce: payload.dedupeKey,
          status: 'failed',
          errorCode: 'package_misconfigured',
          errorMessage,
          retryable: false,
        });
        return {
          status: 'failed',
          errorCode: postResult.reason || 'bot_not_configured',
          errorMessage,
          retryable: false,
        };
      }

      const deliveredAt = new Date();
      const providerMessageId = postResult.activityId ?? postResult.conversationId;
      await writeTeamsDeliveryRow({
        tenant: scopedTenant,
        category,
        destinationType: 'channel',
        destinationId: channelId,
        idempotencyNonce: payload.dedupeKey,
        status: 'delivered',
        providerMessageId,
        providerRequestId: postResult.providerRequestId,
        sentAt,
        deliveredAt,
      });

      return {
        status: 'delivered',
        providerMessageId,
      };
    } catch (error) {
      const mapped = mapBotConnectorError(error);
      logger.warn('[TeamsChatChannelProvider] Failed to deliver proactive Teams channel ticket card', {
        tenant: tenantId,
        channelId,
        ticketId: payload.ticket.ticketId,
        errorCode: mapped.resultErrorCode,
        error: mapped.errorMessage,
      });

      await writeTeamsDeliveryRow({
        tenant: tenantId,
        category,
        destinationType: 'channel',
        destinationId: channelId,
        idempotencyNonce: payload.dedupeKey,
        status: 'failed',
        errorCode: mapped.dbErrorCode,
        errorMessage: mapped.errorMessage,
        retryable: mapped.retryable,
      });

      return {
        status: 'failed',
        errorCode: mapped.resultErrorCode,
        errorMessage: mapped.errorMessage,
        retryable: mapped.retryable,
      };
    }
  }
}

export const microsoftTeamsChatChannelProvider = new MicrosoftTeamsChatChannelProvider();

export function registerMicrosoftTeamsChatChannelProvider(): void {
  if (!getChatChannelProvider(MICROSOFT_TEAMS_CHAT_CHANNEL_PROVIDER_ID)) {
    registerChatChannelProvider(microsoftTeamsChatChannelProvider);
  }
}
