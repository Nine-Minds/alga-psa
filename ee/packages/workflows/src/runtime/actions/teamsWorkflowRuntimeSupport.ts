import { getSecretProviderInstance } from '@alga-psa/core/secrets';
import { resolveDeploymentCapabilities } from '@alga-psa/shared/core/deploymentProfile';

// Self-contained Teams support for workflow actions. The workflows package
// cannot depend on @alga-psa/ee-microsoft-teams (that package depends on
// @alga-psa/workflows — circular — and its exports map to TS source, which
// the workflows dist cannot load at runtime), so the Graph and Bot Framework
// calls are replicated here following the same conventions.

export type TeamsActivityType =
  | 'assignmentCreated'
  | 'customerReplyReceived'
  | 'approvalRequested'
  | 'workEscalated'
  | 'slaRiskDetected';

export type TeamsIntegrationContext = {
  appId: string;
  baseUrl: string;
  profile: {
    clientId: string;
    tenantAuthority: string;
    clientSecretRef: string;
  };
};

const TEAMS_PERSONAL_TAB_ENTITY_ID = 'alga-psa-personal-tab';

// Bot Framework service URLs use known Microsoft-operated hosts; never send a
// bot token to broad cloud-hosting suffixes that non-Microsoft tenants can own.
const TRUSTED_SERVICE_URL_HOSTS = new Set(['smba.trafficmanager.net']);
const TRUSTED_SERVICE_URL_SUFFIXES = ['.botframework.com', '.botplatform.cloudes.microsoft.com'];
const TOKEN_EXPIRY_BUFFER_MS = 60_000;

// Keyed by app id + directory id: credentials may come from the workflow
// tenant's Microsoft profile, so one worker process holds more than one bot
// identity and two identities must never share a token.
const botTokenCache = new Map<string, { accessToken: string; expiresAt: number }>();

const normalizeString = (value: unknown): string => (typeof value === 'string' ? value.trim() : '');

export function isTrustedServiceUrl(serviceUrl: string): boolean {
  try {
    const url = new URL(serviceUrl);
    if (url.protocol !== 'https:') return false;
    const host = url.hostname.toLowerCase();
    return (
      TRUSTED_SERVICE_URL_HOSTS.has(host) ||
      TRUSTED_SERVICE_URL_SUFFIXES.some((suffix) => host.endsWith(suffix))
    );
  } catch {
    return false;
  }
}

export interface BotCredentials {
  appId: string;
  tenantId: string;
  password: string;
  source: 'env' | 'profile';
}

export function readBotCredentialsFromEnv(): BotCredentials | null {
  const appId = process.env.TEAMS_BOT_APP_ID?.trim();
  const tenantId = process.env.TEAMS_BOT_APP_TENANT_ID?.trim();
  const password = process.env.TEAMS_BOT_APP_PASSWORD?.trim();
  if (!appId || !tenantId || !password) return null;
  return { appId, tenantId, password, source: 'env' };
}

/**
 * Same precedence the Teams package applies: the three `TEAMS_BOT_APP_*`
 * variables win whenever all are set, and only a deployment whose capability
 * allows it falls back to the Microsoft profile the tenant selected for Teams.
 * The caller already loaded that profile to reach Graph, so the fallback costs
 * one secret read and no extra query.
 */
export async function resolveBotCredentials(
  context: TeamsIntegrationContext,
  tenantId: string
): Promise<BotCredentials | null> {
  const envCredentials = readBotCredentialsFromEnv();
  if (envCredentials) return envCredentials;

  if (resolveDeploymentCapabilities().teamsBot.credentialSource === 'env') return null;

  const appId = normalizeString(context.profile.clientId);
  const directoryId = normalizeString(context.profile.tenantAuthority);
  const secretRef = normalizeString(context.profile.clientSecretRef);
  if (!appId || !directoryId || !secretRef) return null;

  const secretProvider = await getSecretProviderInstance();
  const password = normalizeString(await secretProvider.getTenantSecret(tenantId, secretRef));
  if (!password) return null;

  return { appId, tenantId: directoryId, password, source: 'profile' };
}

async function getBotAccessToken(credentials: BotCredentials): Promise<string> {
  const cacheKey = `${credentials.appId} ${credentials.tenantId}`;
  const cached = botTokenCache.get(cacheKey);
  if (cached && cached.expiresAt > Date.now()) {
    return cached.accessToken;
  }

  const response = await fetch(
    `https://login.microsoftonline.com/${encodeURIComponent(credentials.tenantId)}/oauth2/v2.0/token`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'client_credentials',
        client_id: credentials.appId,
        client_secret: credentials.password,
        scope: 'https://api.botframework.com/.default'
      })
    }
  );
  if (!response.ok) {
    const detail = await response.text().catch(() => '');
    throw new Error(`Failed to acquire Bot Framework token (${response.status}): ${detail.slice(0, 200)}`);
  }
  const payload = (await response.json()) as { access_token?: string; expires_in?: number };
  if (!payload.access_token) {
    throw new Error('Bot Framework token response did not include access_token.');
  }
  botTokenCache.set(cacheKey, {
    accessToken: payload.access_token,
    expiresAt: Date.now() + (payload.expires_in ?? 3600) * 1000 - TOKEN_EXPIRY_BUFFER_MS
  });
  return payload.access_token;
}

export async function fetchGraphAppToken(context: TeamsIntegrationContext, tenantId: string): Promise<string> {
  const secretProvider = await getSecretProviderInstance();
  const clientSecret = await secretProvider.getTenantSecret(tenantId, context.profile.clientSecretRef);
  if (!clientSecret) {
    throw new Error('Selected Teams Microsoft profile is missing the client secret required for Graph delivery.');
  }

  const response = await fetch(
    `https://login.microsoftonline.com/${encodeURIComponent(context.profile.tenantAuthority)}/oauth2/v2.0/token`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        client_id: context.profile.clientId,
        client_secret: clientSecret,
        scope: 'https://graph.microsoft.com/.default',
        grant_type: 'client_credentials'
      })
    }
  );
  if (!response.ok) {
    const errorBody = await response.text().catch(() => '');
    throw new Error(`Failed to acquire Teams Graph token (${response.status}): ${errorBody || response.statusText}`);
  }
  const payload = (await response.json()) as { access_token?: string };
  const accessToken = normalizeString(payload.access_token);
  if (!accessToken) {
    throw new Error('Microsoft token response did not include an access token.');
  }
  return accessToken;
}

// Same entity deep-link shape the Teams package builds for notifications;
// Graph requires topic.webUrl to be a Teams deep link when source is 'text'.
export function buildGenericTeamsDeepLink(baseUrl: string, appId: string, psaUrl?: string | null): string {
  const webUrl = normalizeString(psaUrl) || `${baseUrl.replace(/\/+$/, '')}/msp/dashboard`;
  const params = new URLSearchParams({
    webUrl,
    context: JSON.stringify({ page: 'my_work', source: 'notification' })
  });
  return `https://teams.microsoft.com/l/entity/${encodeURIComponent(appId)}/${encodeURIComponent(
    TEAMS_PERSONAL_TAB_ENTITY_ID
  )}?${params.toString()}`;
}

export class TeamsGraphApiError extends Error {
  readonly status?: number;

  constructor(message: string, status?: number) {
    super(message);
    this.name = 'TeamsGraphApiError';
    this.status = status;
  }
}

export async function sendActivityNotification(input: {
  graphToken: string;
  recipientAadId: string;
  activityType: TeamsActivityType;
  topicText: string;
  webUrl: string;
  previewText: string;
  itemName: string;
}): Promise<void> {
  const response = await fetch(
    `https://graph.microsoft.com/v1.0/users/${encodeURIComponent(input.recipientAadId)}/teamwork/sendActivityNotification`,
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${input.graphToken}`
      },
      body: JSON.stringify({
        topic: { source: 'text', value: input.topicText, webUrl: input.webUrl },
        activityType: input.activityType,
        previewText: { content: input.previewText },
        recipient: {
          '@odata.type': 'microsoft.graph.aadUserNotificationRecipient',
          userId: input.recipientAadId
        },
        templateParameters: [{ name: 'item', value: input.itemName }]
      })
    }
  );
  if (!response.ok) {
    const errorBody = await response.text().catch(() => '');
    throw new TeamsGraphApiError(
      `Teams activity notification delivery failed (${response.status}): ${errorBody || response.statusText}`,
      response.status
    );
  }
}

export class TeamsBotApiError extends Error {
  readonly status?: number;

  constructor(message: string, status?: number) {
    super(message);
    this.name = 'TeamsBotApiError';
    this.status = status;
  }
}

const botRequest = async (
  url: string,
  body: unknown,
  credentials: BotCredentials
): Promise<unknown> => {
  const token = await getBotAccessToken(credentials);
  const response = await fetch(url, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify(body)
  });
  if (response.status === 401) {
    botTokenCache.delete(`${credentials.appId} ${credentials.tenantId}`);
  }
  if (!response.ok) {
    const detail = await response.text().catch(() => '');
    throw new TeamsBotApiError(
      `Bot Framework request failed (${response.status} ${response.statusText}): ${detail.slice(0, 200)}`,
      response.status
    );
  }
  const text = await response.text();
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
};

const BOT_NOT_CONFIGURED_MESSAGE =
  'Teams bot credentials are not configured. Set TEAMS_BOT_APP_ID / TEAMS_BOT_APP_TENANT_ID / TEAMS_BOT_APP_PASSWORD, or select a Microsoft profile with a client secret for Teams on a deployment that reads them from the profile.';

async function requireBotCredentials(
  context: TeamsIntegrationContext,
  tenantId: string
): Promise<BotCredentials> {
  const credentials = await resolveBotCredentials(context, tenantId);
  if (!credentials) {
    throw new Error(BOT_NOT_CONFIGURED_MESSAGE);
  }
  return credentials;
}

export async function sendConversationMessage(input: {
  tenantId: string;
  context: TeamsIntegrationContext;
  serviceUrl: string;
  conversationId: string;
  text: string;
}): Promise<{ activityId: string | null }> {
  if (!isTrustedServiceUrl(input.serviceUrl)) {
    throw new TeamsBotApiError(`Untrusted Teams service URL: ${input.serviceUrl}`);
  }
  const credentials = await requireBotCredentials(input.context, input.tenantId);
  const base = input.serviceUrl.replace(/\/+$/, '');
  const data = (await botRequest(
    `${base}/v3/conversations/${encodeURIComponent(input.conversationId)}/activities`,
    { type: 'message', text: input.text },
    credentials
  )) as { id?: string } | null;
  return { activityId: data?.id ? String(data.id) : null };
}

export async function createChannelConversation(input: {
  tenantId: string;
  context: TeamsIntegrationContext;
  serviceUrl: string;
  channelId: string;
  text: string;
}): Promise<{ conversationId: string | null; activityId: string | null }> {
  if (!isTrustedServiceUrl(input.serviceUrl)) {
    throw new TeamsBotApiError(`Untrusted Teams service URL: ${input.serviceUrl}`);
  }
  const credentials = await requireBotCredentials(input.context, input.tenantId);
  const base = input.serviceUrl.replace(/\/+$/, '');
  const data = (await botRequest(
    `${base}/v3/conversations`,
    {
      isGroup: true,
      channelData: { channel: { id: input.channelId } },
      // Teams requires the posting bot's id on a channel conversation create.
      bot: { id: `28:${credentials.appId}` },
      activity: { type: 'message', text: input.text }
    },
    credentials
  )) as { id?: string; activityId?: string } | null;
  return {
    conversationId: data?.id ? String(data.id) : null,
    activityId: data?.activityId ? String(data.activityId) : null
  };
}
