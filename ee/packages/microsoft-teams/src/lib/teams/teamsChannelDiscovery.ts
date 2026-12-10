import logger from '@alga-psa/core/logger';
import { resolveTeamsMicrosoftProviderConfigImpl } from '../auth/teamsMicrosoftProviderResolution';
import { fetchMicrosoftGraphAppToken } from '../graphAuth';
import { isTrustedServiceUrl } from './bot/teamsBotConnector';
import {
  TEAMS_CHANNEL_BOT_USER_ID,
  listTeamsChannelConversationReferences,
  type TeamsConversationReferenceRecord,
} from './bot/teamsConversationReferences';
import { getMicrosoftGraphBaseUrl } from './microsoftEndpoints';

export const TEAMS_CHANNEL_DISCOVERY_GRAPH_PERMISSIONS = [
  'Team.ReadBasic.All',
  'Channel.ReadBasic.All',
] as const;

export type TeamsChannelDiscoveryGraphPermission =
  (typeof TEAMS_CHANNEL_DISCOVERY_GRAPH_PERMISSIONS)[number];

export type TeamsDiscoveredChannelSource = 'graph_and_bot' | 'graph' | 'bot_reference';

export interface TeamsDiscoveredChannel {
  channelId: string;
  teamId: string | null;
  teamName: string | null;
  channelName: string | null;
  displayName: string;
  membershipType: string | null;
  botInstalled: boolean;
  source: TeamsDiscoveredChannelSource;
}

export interface TeamsChannelDiscoveryRemediation {
  code: 'graph_channel_permissions_missing';
  missingPermissions: string[];
  message: string;
  settingsPath: '/msp/settings/integrations';
}

export type TeamsChannelDiscoveryStatus =
  | 'ok'
  | 'missing_permissions'
  | 'profile_not_ready'
  | 'graph_error';

export interface DiscoverTeamsChannelsParams {
  tenantId: string;
  maxPages?: number;
  teamConcurrency?: number;
  requestTimeoutMs?: number;
}

export interface DiscoverTeamsChannelsResult {
  status: TeamsChannelDiscoveryStatus;
  channels: TeamsDiscoveredChannel[];
  remediation: TeamsChannelDiscoveryRemediation | null;
  errorMessage?: string | null;
}

const TEAMS_INTEGRATION_SETTINGS_PATH = '/msp/settings/integrations' as const;
const DEFAULT_MAX_PAGES = 20;
const DEFAULT_TEAM_CONCURRENCY = 5;
const DEFAULT_REQUEST_TIMEOUT_MS = 10_000;

interface GraphTeamRecord {
  id?: unknown;
  displayName?: unknown;
}

interface GraphChannelRecord {
  id?: unknown;
  displayName?: unknown;
  membershipType?: unknown;
}

interface GraphPageResponse<T> {
  value?: T[];
  '@odata.nextLink'?: unknown;
}

interface GraphDiscoveredChannelEntry {
  channelId: string;
  teamId: string;
  teamName: string | null;
  channelName: string | null;
  membershipType: string | null;
}

class GraphDiscoveryForbiddenError extends Error {
  readonly status = 403;
  readonly endpoint: 'teams' | 'channels';

  constructor(endpoint: 'teams' | 'channels', message: string) {
    super(message);
    this.name = 'GraphDiscoveryForbiddenError';
    this.endpoint = endpoint;
  }
}

class GraphDiscoveryRequestError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.name = 'GraphDiscoveryRequestError';
    this.status = status;
  }
}

function normalizeOptionalString(value: unknown): string | null {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : null;
}

export function stripTeamsChannelMessageId(conversationId: string | null): string | null {
  if (!conversationId) {
    return null;
  }
  const stripped = conversationId.replace(/;messageid=[^;]+/gi, '').trim();
  return stripped.length > 0 ? stripped : null;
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

const RAW_TEAMS_THREAD_ID_PATTERN = /(?:^|[\s/])19:[^/\s]+@thread\.(tacv2|skype)(?:;[^\s/]*)?(?:$|[\s/])/i;

export function normalizeTeamsDisplayLabel(value: string | null | undefined): string | null {
  const normalized = normalizeOptionalString(value);
  if (!normalized || RAW_TEAMS_THREAD_ID_PATTERN.test(normalized)) {
    return null;
  }
  return normalized;
}

function mergeChannelReferenceDisplayMetadata(
  primary: TeamsConversationReferenceRecord,
  secondary: TeamsConversationReferenceRecord
): TeamsConversationReferenceRecord {
  return {
    ...primary,
    teamId: normalizeOptionalString(primary.teamId) ?? normalizeOptionalString(secondary.teamId),
    teamAadGroupId:
      normalizeOptionalString(primary.teamAadGroupId) ??
      normalizeOptionalString(secondary.teamAadGroupId),
    teamName:
      normalizeTeamsDisplayLabel(primary.teamName) ?? normalizeTeamsDisplayLabel(secondary.teamName),
    channelId:
      normalizeOptionalString(primary.channelId) ?? normalizeOptionalString(secondary.channelId),
    channelName:
      normalizeTeamsDisplayLabel(primary.channelName) ??
      normalizeTeamsDisplayLabel(secondary.channelName),
    tenantIdAad:
      normalizeOptionalString(primary.tenantIdAad) ??
      normalizeOptionalString(secondary.tenantIdAad),
  };
}

export function deduplicateTrustedChannelReferences(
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

export function formatTeamsChannelDisplayName(
  teamName: string | null | undefined,
  channelName: string | null | undefined
): string {
  const normalizedTeam = normalizeTeamsDisplayLabel(teamName);
  const normalizedChannel = normalizeTeamsDisplayLabel(channelName);
  if (normalizedTeam && normalizedChannel) {
    return `${normalizedTeam} / ${normalizedChannel}`;
  }
  return normalizedChannel || normalizedTeam || 'Teams channel';
}

function decodeJwtRoles(accessToken: string): string[] | null {
  const segments = accessToken.split('.');
  if (segments.length < 2 || !segments[1]) {
    return null;
  }
  try {
    const payload = JSON.parse(Buffer.from(segments[1], 'base64url').toString('utf8')) as {
      roles?: unknown;
    };
    if (!Array.isArray(payload.roles)) {
      return [];
    }
    return payload.roles.filter((role): role is string => typeof role === 'string');
  } catch {
    return null;
  }
}

function buildConsentRemediation(accessToken: string | null): TeamsChannelDiscoveryRemediation {
  const allPermissions: string[] = [...TEAMS_CHANNEL_DISCOVERY_GRAPH_PERMISSIONS];
  let missingPermissions = allPermissions;

  if (accessToken) {
    const roles = decodeJwtRoles(accessToken);
    if (roles !== null) {
      const granted = new Set(roles);
      const missingFromToken = allPermissions.filter((permission) => !granted.has(permission));
      if (missingFromToken.length > 0) {
        missingPermissions = missingFromToken;
      }
    }
  }

  const missingSuffix =
    missingPermissions.length < allPermissions.length
      ? ` (missing: ${missingPermissions.join(', ')})`
      : '';

  return {
    code: 'graph_channel_permissions_missing',
    missingPermissions,
    message:
      `Microsoft Graph denied Teams channel discovery (403). Grant admin consent for ${TEAMS_CHANNEL_DISCOVERY_GRAPH_PERMISSIONS.join(' and ')}${missingSuffix} in your Microsoft Entra app registration.`,
    settingsPath: TEAMS_INTEGRATION_SETTINGS_PATH,
  };
}

function sortDiscoveredChannels(channels: TeamsDiscoveredChannel[]): TeamsDiscoveredChannel[] {
  return [...channels].sort((a, b) => {
    const byDisplayName = a.displayName.localeCompare(b.displayName, undefined, {
      sensitivity: 'base',
    });
    if (byDisplayName !== 0) {
      return byDisplayName;
    }
    return a.channelId.localeCompare(b.channelId);
  });
}

function buildBotFallbackChannels(
  botRefs: Array<{ channelId: string; reference: TeamsConversationReferenceRecord }>
): TeamsDiscoveredChannel[] {
  return sortDiscoveredChannels(
    botRefs.map(({ channelId, reference }) => {
      const teamName = normalizeTeamsDisplayLabel(reference.teamName);
      const channelName = normalizeTeamsDisplayLabel(reference.channelName);
      return {
        channelId,
        teamId: normalizeOptionalString(reference.teamId) ?? normalizeOptionalString(reference.teamAadGroupId),
        teamName,
        channelName,
        displayName: formatTeamsChannelDisplayName(teamName, channelName),
        membershipType: null,
        botInstalled: true,
        source: 'bot_reference' as const,
      };
    })
  );
}

function mergeDiscoveredAndBotChannels(
  graphChannels: GraphDiscoveredChannelEntry[],
  botRefs: Array<{ channelId: string; reference: TeamsConversationReferenceRecord }>
): TeamsDiscoveredChannel[] {
  const botByChannelId = new Map<string, TeamsConversationReferenceRecord>();
  for (const { channelId, reference } of botRefs) {
    botByChannelId.set(channelId, reference);
  }

  const mergedByChannelId = new Map<string, TeamsDiscoveredChannel>();

  for (const entry of graphChannels) {
    if (mergedByChannelId.has(entry.channelId)) {
      continue;
    }
    const botRef = botByChannelId.get(entry.channelId) ?? null;
    const teamName = normalizeTeamsDisplayLabel(entry.teamName) ?? normalizeTeamsDisplayLabel(botRef?.teamName);
    const channelName =
      normalizeTeamsDisplayLabel(entry.channelName) ?? normalizeTeamsDisplayLabel(botRef?.channelName);
    const teamId =
      normalizeOptionalString(entry.teamId) ??
      normalizeOptionalString(botRef?.teamId) ??
      normalizeOptionalString(botRef?.teamAadGroupId);

    mergedByChannelId.set(entry.channelId, {
      channelId: entry.channelId,
      teamId,
      teamName,
      channelName,
      displayName: formatTeamsChannelDisplayName(teamName, channelName),
      membershipType: entry.membershipType,
      botInstalled: Boolean(botRef),
      source: botRef ? 'graph_and_bot' : 'graph',
    });
  }

  for (const { channelId, reference } of botRefs) {
    if (mergedByChannelId.has(channelId)) {
      continue;
    }
    const teamName = normalizeTeamsDisplayLabel(reference.teamName);
    const channelName = normalizeTeamsDisplayLabel(reference.channelName);
    mergedByChannelId.set(channelId, {
      channelId,
      teamId: normalizeOptionalString(reference.teamId) ?? normalizeOptionalString(reference.teamAadGroupId),
      teamName,
      channelName,
      displayName: formatTeamsChannelDisplayName(teamName, channelName),
      membershipType: null,
      botInstalled: true,
      source: 'bot_reference',
    });
  }

  return sortDiscoveredChannels(Array.from(mergedByChannelId.values()));
}

function resolveTrustedNextLink(nextLink: unknown, expectedOrigin: string): string | null {
  const candidate = normalizeOptionalString(nextLink);
  if (!candidate) {
    return null;
  }
  try {
    const parsed = new URL(candidate);
    if (
      (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') ||
      parsed.origin !== expectedOrigin ||
      parsed.username ||
      parsed.password
    ) {
      logger.warn('[TeamsChannelDiscovery] Ignoring Microsoft Graph @odata.nextLink with untrusted origin', {
        expectedOrigin,
        receivedOrigin: parsed.origin,
      });
      return null;
    }
    return parsed.toString();
  } catch {
    logger.warn('[TeamsChannelDiscovery] Ignoring malformed Microsoft Graph @odata.nextLink', {
      expectedOrigin,
    });
    return null;
  }
}

async function fetchGraphPaginated<T>(params: {
  initialUrl: string;
  accessToken: string;
  endpoint: 'teams' | 'channels';
  expectedOrigin: string;
  maxPages: number;
  requestTimeoutMs: number;
  allowNotFound?: boolean;
}): Promise<T[]> {
  const items: T[] = [];
  const seenUrls = new Set<string>();
  let nextUrl: string | null = params.initialUrl;
  let pagesFetched = 0;

  while (nextUrl && pagesFetched < params.maxPages) {
    if (seenUrls.has(nextUrl)) {
      break;
    }
    seenUrls.add(nextUrl);
    pagesFetched += 1;

    const response = await fetch(nextUrl, {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${params.accessToken}`,
        Accept: 'application/json',
      },
      signal: AbortSignal.timeout(params.requestTimeoutMs),
    });

    if (response.status === 403) {
      const errorText = await response.text().catch(() => '');
      throw new GraphDiscoveryForbiddenError(
        params.endpoint,
        errorText || `Microsoft Graph returned 403 for ${params.endpoint}`
      );
    }

    if (params.allowNotFound && response.status === 404) {
      return [];
    }

    if (!response.ok) {
      const errorText = await response.text().catch(() => '');
      throw new GraphDiscoveryRequestError(
        response.status,
        `Microsoft Graph ${params.endpoint} discovery returned HTTP ${response.status}: ${errorText || response.statusText}`
      );
    }

    const payload = (await response.json()) as GraphPageResponse<T>;
    if (Array.isArray(payload.value)) {
      items.push(...payload.value);
    }

    nextUrl = resolveTrustedNextLink(payload['@odata.nextLink'], params.expectedOrigin);
  }

  return items;
}

async function mapWithBoundedConcurrency<T, R>(
  items: T[],
  concurrency: number,
  worker: (item: T) => Promise<R>
): Promise<R[]> {
  if (items.length === 0) {
    return [];
  }

  const limit = Math.max(1, Math.min(concurrency, items.length));
  const results: R[] = new Array(items.length);
  let cursor = 0;
  let firstError: unknown = null;
  let hasForbiddenError = false;

  const runWorker = async (): Promise<void> => {
    while (firstError === null) {
      const index = cursor;
      cursor += 1;
      if (index >= items.length) {
        return;
      }
      try {
        results[index] = await worker(items[index]);
      } catch (error) {
        const isForbidden = error instanceof GraphDiscoveryForbiddenError;
        if (firstError === null || (isForbidden && !hasForbiddenError)) {
          firstError = error;
          hasForbiddenError = isForbidden;
        }
        return;
      }
    }
  };

  await Promise.all(Array.from({ length: limit }, () => runWorker()));

  if (firstError !== null) {
    throw firstError;
  }

  return results;
}

export async function discoverTeamsChannels(
  params: DiscoverTeamsChannelsParams
): Promise<DiscoverTeamsChannelsResult> {
  const tenantId = normalizeOptionalString(params.tenantId);
  if (!tenantId) {
    return {
      status: 'profile_not_ready',
      channels: [],
      remediation: null,
      errorMessage: 'Tenant ID is required for Microsoft Teams channel discovery.',
    };
  }

  const maxPages = Math.max(1, params.maxPages ?? DEFAULT_MAX_PAGES);
  const teamConcurrency = Math.max(1, params.teamConcurrency ?? DEFAULT_TEAM_CONCURRENCY);
  const requestTimeoutMs = Math.max(100, params.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS);

  const rawReferences = await listTeamsChannelConversationReferences({ tenantId });
  const botRefs = deduplicateTrustedChannelReferences(rawReferences);
  const botFallbackChannels = buildBotFallbackChannels(botRefs);

  let accessToken: string | null = null;
  try {
    const resolution = await resolveTeamsMicrosoftProviderConfigImpl(tenantId);
    const clientId = normalizeOptionalString(resolution.clientId);
    const clientSecret = normalizeOptionalString(resolution.clientSecret);
    const microsoftTenantId = normalizeOptionalString(resolution.microsoftTenantId);

    if (resolution.status !== 'ready' || !clientId || !clientSecret || !microsoftTenantId) {
      const message = resolution.message || 'Selected Microsoft profile is not ready for Teams channel discovery.';
      logger.warn('[TeamsChannelDiscovery] Microsoft profile is not ready; returning bot-installed fallback channels', {
        tenant: tenantId,
        resolutionStatus: resolution.status,
        fallbackChannelCount: botFallbackChannels.length,
      });
      return {
        status: 'profile_not_ready',
        channels: botFallbackChannels,
        remediation: null,
        errorMessage: message,
      };
    }

    accessToken = await fetchMicrosoftGraphAppToken({
      tenantAuthority: microsoftTenantId,
      clientId,
      clientSecret,
    });

    const graphBaseUrl = getMicrosoftGraphBaseUrl().replace(/\/+$/, '');
    const expectedOrigin = new URL(graphBaseUrl).origin;

    const teamsUrl = `${graphBaseUrl}/groups?$filter=resourceProvisioningOptions/Any(x:x eq 'Team')&$select=id,displayName`;
    const rawTeams = await fetchGraphPaginated<GraphTeamRecord>({
      initialUrl: teamsUrl,
      accessToken,
      endpoint: 'teams',
      expectedOrigin,
      maxPages,
      requestTimeoutMs,
    });

    const teams: Array<{ id: string; displayName: string | null }> = [];
    const seenTeamIds = new Set<string>();
    for (const rawTeam of rawTeams) {
      const teamId = normalizeOptionalString(rawTeam.id);
      if (!teamId || seenTeamIds.has(teamId)) {
        continue;
      }
      seenTeamIds.add(teamId);
      teams.push({
        id: teamId,
        displayName: normalizeOptionalString(rawTeam.displayName),
      });
    }

    const channelsByTeam = await mapWithBoundedConcurrency(
      teams,
      teamConcurrency,
      async (team): Promise<GraphDiscoveredChannelEntry[]> => {
        const channelsUrl = `${graphBaseUrl}/teams/${encodeURIComponent(team.id)}/channels?$select=id,displayName,membershipType`;
        const rawChannels = await fetchGraphPaginated<GraphChannelRecord>({
          initialUrl: channelsUrl,
          accessToken: accessToken!,
          endpoint: 'channels',
          expectedOrigin,
          maxPages,
          requestTimeoutMs,
          allowNotFound: true,
        });

        const entries: GraphDiscoveredChannelEntry[] = [];
        for (const rawChannel of rawChannels) {
          const channelId = stripTeamsChannelMessageId(normalizeOptionalString(rawChannel.id));
          if (!channelId) {
            continue;
          }
          entries.push({
            channelId,
            teamId: team.id,
            teamName: team.displayName,
            channelName: normalizeOptionalString(rawChannel.displayName),
            membershipType: normalizeOptionalString(rawChannel.membershipType),
          });
        }
        return entries;
      }
    );

    const graphChannels = channelsByTeam.flat();
    return {
      status: 'ok',
      channels: mergeDiscoveredAndBotChannels(graphChannels, botRefs),
      remediation: null,
      errorMessage: null,
    };
  } catch (error) {
    if (error instanceof GraphDiscoveryForbiddenError) {
      const remediation = buildConsentRemediation(accessToken);
      logger.warn('[TeamsChannelDiscovery] Graph channel discovery denied with 403; returning bot-installed fallback channels', {
        tenant: tenantId,
        endpoint: error.endpoint,
        missingPermissions: remediation.missingPermissions,
        fallbackChannelCount: botFallbackChannels.length,
      });
      return {
        status: 'missing_permissions',
        channels: botFallbackChannels,
        remediation,
        errorMessage: remediation.message,
      };
    }

    const errorMessage =
      error instanceof Error && error.message.trim().length > 0
        ? error.message.trim()
        : String(error || 'Unexpected error during Microsoft Teams channel discovery.');
    logger.warn('[TeamsChannelDiscovery] Graph channel discovery failed; returning bot-installed fallback channels', {
      tenant: tenantId,
      error: errorMessage,
      fallbackChannelCount: botFallbackChannels.length,
    });
    return {
      status: 'graph_error',
      channels: botFallbackChannels,
      remediation: null,
      errorMessage,
    };
  }
}
