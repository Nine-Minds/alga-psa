import { allowsContactSenderAttribution, buildSenderAuthEvidence } from '../../lib/email/senderAuthVerification';
import { verifyContactDkim } from '../../lib/email/contactDkimEvidence';
import type { DKIMVerifyOptions } from 'mailauth';
import {
  MICROSOFT_TRUSTED_AUTHSERV_IDS,
  normalizeTrustedAuthservIds,
  MICROSOFT_TRUSTS_OMITTED_AUTHSERV_ID,
} from '../../lib/email/trustedAuthservIds';
import { isInboundRetryLaterError } from './inboundRetryLaterError';
import { ImapFlow } from 'imapflow';
import { simpleParser } from 'mailparser';
import { INBOUND_MIME_PARSE_OPTIONS } from './inboundMimeParseOptions';
import { repairUtf8Mojibake } from './inboundEmailMimeHelpers';
import { tenantDb } from '@alga-psa/db';
import { getAdminConnection } from '@alga-psa/db/admin';
import type {
  EmailMessageDetails,
  EmailProviderConfig,
  UnifiedInboundEmailQueueJob,
} from '@alga-psa/shared/interfaces/inbound-email.interfaces';
import { MicrosoftGraphAdapter } from '@alga-psa/shared/services/email/providers/MicrosoftGraphAdapter';
import { buildMicrosoftEmailProviderConfig } from '@alga-psa/shared/services/email/microsoftEmailProviderConfig';
import {
  processInboundEmailInApp,
  type ProcessInboundEmailInAppDiagnostics,
} from '@alga-psa/shared/services/email/processInboundEmailInApp';
import {
  recordImapOauthAuthRetry,
  recordMessageOutcome,
} from './inboundEmailMetrics';
import { GmailAdapter } from '@alga-psa/shared/services/email/providers/GmailAdapter';
import { getSecretProviderInstance } from '@alga-psa/core/secrets';
import { resolveListRewriteSender } from '@alga-psa/shared/lib/email/listRewriteSender';
import { extractRelevantInboundHeaders } from '@alga-psa/shared/lib/email/automatedMessage';
import { classifyInboundAuthFailure } from '@alga-psa/shared/services/email/InboundEmailAuthFailurePolicy';
import { classifyGraphFailure } from '@alga-psa/shared/services/diagnostics/graphFailure';
import { EmailProviderLifecycleService } from '@alga-psa/shared/services/email/EmailProviderLifecycleService';
import { getEmailWebhookBaseUrl } from './webhookBaseUrl';
import { refreshImapAccessToken } from '@alga-psa/shared/services/email/imapOauthToken';
import { assertImapOauthCredentialIssuerBound, assertSafeImapHost } from '@alga-psa/shared/services/email/imapOutboundTarget';
import { normalizeInboundMessageIdentity } from '@alga-psa/shared/services/email/inboundEmailIdentity';
import { createHash } from 'node:crypto';

export class SourceMessageUnavailableError extends Error {
  public readonly reason: string;

  constructor(reason: string) {
    super(reason);
    this.reason = reason;
    this.name = 'SourceMessageUnavailableError';
  }
}

export interface UnifiedInboundEmailQueueProcessResult {
  outcome: 'processed' | 'skipped';
  processedCount: number;
  dedupedCount: number;
  skippedCount: number;
  reason?: string;
}

const DEFAULT_IMAP_CONNECTION_TIMEOUT_MS = 10_000;
const DEFAULT_IMAP_SOCKET_TIMEOUT_MS = 30_000;
const DEFAULT_IMAP_FETCH_TIMEOUT_MS = 45_000;
const DEFAULT_IMAP_PARSE_TIMEOUT_MS = 30_000;
const DEFAULT_MESSAGE_SOURCE_FETCH_TIMEOUT_MS = 45_000;
const DEFAULT_MIME_PARSE_TIMEOUT_MS = 30_000;
const OAUTH_TOKEN_REFRESH_SKEW_MS = 5 * 60 * 1000;

function asNonEmptyString(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function parsePositiveInteger(value: string | undefined, fallback: number): number {
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    return fallback;
  }
  return Math.floor(parsed);
}

function withTimeout<T>(promise: Promise<T>, timeoutMs: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeoutPromise = new Promise<T>((_, reject) => {
    timer = setTimeout(() => {
      reject(new Error(`timeout:${label}:${timeoutMs}`));
    }, timeoutMs);
  });
  return Promise.race([promise, timeoutPromise]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

function extractMessageIds(value: unknown): string[] {
  const entries: string[] = Array.isArray(value)
    ? value.filter((entry): entry is string => typeof entry === 'string')
    : typeof value === 'string'
      ? [value]
      : [];

  const normalized = new Set<string>();
  for (const entry of entries) {
    const trimmed = entry.trim();
    if (!trimmed) continue;
    const matches = trimmed.match(/<[^<>]+>/g);
    if (matches?.length) {
      for (const match of matches) {
        const cleaned = match.trim();
        if (cleaned.length > 2) normalized.add(cleaned);
      }
      continue;
    }
    if (trimmed.length > 2) normalized.add(trimmed);
  }
  return Array.from(normalized);
}

function normalizeExternalMessageIdentity(params: {
  provider: UnifiedInboundEmailQueueJob['provider'];
  messageId: string;
}): string {
  return `${params.provider}:${params.messageId}`;
}

function isLikelyMailboxEmailAddress(value: string): boolean {
  // Treat plain email-shaped values as mailbox address misconfigurations, not IMAP folders.
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value.trim());
}

function resolveImapFolderFromFilters(value: unknown): string | null {
  let filters: unknown = value;
  if (typeof filters === 'string') {
    try {
      filters = JSON.parse(filters);
    } catch {
      filters = [filters];
    }
  }

  if (!Array.isArray(filters)) {
    return null;
  }

  for (const entry of filters) {
    if (typeof entry !== 'string') continue;
    const trimmed = entry.trim();
    if (trimmed.length > 0) {
      return trimmed;
    }
  }

  return null;
}

function applyOauthMechanismOverride(client: ImapFlow, mechanism: 'XOAUTH2' | 'OAUTHBEARER'): void {
  if (mechanism !== 'XOAUTH2') return;

  const anyClient = client as any;
  const commands: Map<string, any> | undefined = anyClient.commands;
  if (!commands?.get) return;

  const originalAuthenticate = commands.get('AUTHENTICATE');
  if (typeof originalAuthenticate !== 'function') return;

  const patchedCommands = new Map(commands);
  patchedCommands.set('AUTHENTICATE', async (connection: any, username: string, authOpts: any) => {
    if (authOpts?.accessToken) {
      const caps = connection?.capabilities;
      const hadOauthBearer = Boolean(caps?.has?.('AUTH=OAUTHBEARER'));
      const hasXoauth = Boolean(caps?.has?.('AUTH=XOAUTH') || caps?.has?.('AUTH=XOAUTH2'));

      if (hadOauthBearer && hasXoauth && caps?.delete && caps?.set) {
        caps.delete('AUTH=OAUTHBEARER');
        try {
          return await originalAuthenticate(connection, username, authOpts);
        } finally {
          caps.set('AUTH=OAUTHBEARER', true);
        }
      }
    }

    return await originalAuthenticate(connection, username, authOpts);
  });

  anyClient.commands = patchedCommands;
}

function isTokenExpired(tokenExpiresAt: unknown): boolean {
  if (typeof tokenExpiresAt !== 'string' || !tokenExpiresAt.trim()) return true;
  const expiresAtMs = new Date(tokenExpiresAt).getTime();
  if (!Number.isFinite(expiresAtMs)) return true;
  return expiresAtMs - Date.now() < OAUTH_TOKEN_REFRESH_SKEW_MS;
}

function isImapAuthenticationError(error: any): boolean {
  if (!error) return false;
  if (error.authenticationFailed === true) return true;

  const serverCode = String(error.serverResponseCode || '').toUpperCase();
  if (serverCode.includes('AUTHENTICATIONFAILED')) return true;

  const responseStatus = String(error.responseStatus || '').toUpperCase();
  if (responseStatus === 'NO' && /invalid credentials/i.test(String(error.responseText || ''))) {
    return true;
  }

  return false;
}

export async function fetchMicrosoftProviderConfig(job: UnifiedInboundEmailQueueJob): Promise<EmailProviderConfig> {
  const db = await getAdminConnection();
  const tenantScopedDb = tenantDb(db, job.tenantId);
  const query = tenantScopedDb.table('microsoft_email_provider_config as mc');
  tenantScopedDb.tenantJoin(query, 'email_providers as ep', 'mc.email_provider_id', 'ep.id');
  const row = (await query
    .where('ep.id', job.providerId)
    .andWhere('ep.provider_type', 'microsoft')
    .andWhere('ep.is_active', true)
    .whereNull('ep.inbound_paused_at')
    .first(
      'ep.*',
      db.raw('mc.client_id as mc_client_id'),
      db.raw('mc.client_secret as mc_client_secret'),
      db.raw('mc.tenant_id as mc_tenant_id'),
      db.raw('mc.access_token as mc_access_token'),
      db.raw('mc.refresh_token as mc_refresh_token'),
      db.raw('mc.token_expires_at as mc_token_expires_at'),
      db.raw('mc.webhook_subscription_id as mc_webhook_subscription_id'),
      db.raw('mc.webhook_expires_at as mc_webhook_expires_at'),
      db.raw('mc.folder_filters as mc_folder_filters'),
      db.raw('mc.microsoft_profile_id as mc_microsoft_profile_id'),
      db.raw('mc.client_secret_ref as mc_client_secret_ref')
    )) as any;

  if (!row) {
    throw new SourceMessageUnavailableError('microsoft_provider_not_found');
  }

  const baseUrl = getEmailWebhookBaseUrl();
  const derivedWebhookUrl = `${baseUrl}/api/email/webhooks/microsoft`;
  const ff = (row as any).mc_folder_filters;
  const folderToMonitor = Array.isArray(ff)
    ? ff[0] || 'Inbox'
    : (() => {
        try {
          const parsed = JSON.parse(ff || '[]');
          return parsed[0] || 'Inbox';
        } catch {
          return 'Inbox';
        }
      })();

  return buildMicrosoftEmailProviderConfig({
    id: row.id,
    tenant: row.tenant,
    name: row.provider_name || row.mailbox,
    provider_type: 'microsoft',
    mailbox: row.mailbox,
    folder_to_monitor: folderToMonitor,
    active: row.is_active,
    webhook_notification_url: (row as any).webhook_notification_url || derivedWebhookUrl,
    webhook_subscription_id: row.mc_webhook_subscription_id,
    webhook_expires_at: row.mc_webhook_expires_at,
    connection_status: (row as any).connection_status || row.status || 'connected',
    created_at: row.created_at,
    updated_at: row.updated_at,
    provider_config: {
      client_id: (row as any).mc_client_id,
      client_secret: (row as any).mc_client_secret,
      tenant_id: (row as any).mc_tenant_id,
      access_token: (row as any).mc_access_token,
      refresh_token: (row as any).mc_refresh_token,
      token_expires_at: (row as any).mc_token_expires_at,
      folder_filters: (row as any).mc_folder_filters,
      // The persisted profile pin is authoritative for which app issued the
      // refresh token. Propagate it so buildMicrosoftEmailProviderConfig
      // resolves ONLY through the pinned profile and fails closed when the
      // pin is unresolvable — never silently falls back to the Email binding.
      microsoft_profile_id: (row as any).mc_microsoft_profile_id ?? null,
      client_secret_ref: (row as any).mc_client_secret_ref ?? null,
    },
  } as any);
}

export async function fetchGoogleProviderConfig(job: UnifiedInboundEmailQueueJob): Promise<{
  provider: any;
  googleConfig: any;
  config: EmailProviderConfig;
}> {
  const db = await getAdminConnection();
  const tenantScopedDb = tenantDb(db, job.tenantId);
  const provider = await tenantScopedDb.table('email_providers')
    .where({ id: job.providerId, provider_type: 'google' })
    .andWhere('is_active', true)
    .whereNull('inbound_paused_at')
    .first();
  if (!provider) {
    throw new SourceMessageUnavailableError('google_provider_not_found');
  }

  const googleConfig = await tenantScopedDb.table('google_email_provider_config')
    .where({ email_provider_id: provider.id })
    .first();
  if (!googleConfig) {
    throw new SourceMessageUnavailableError('google_provider_config_not_found');
  }

  const config: EmailProviderConfig = {
    id: provider.id,
    tenant: provider.tenant,
    name: provider.provider_name || provider.mailbox,
    provider_type: 'google',
    mailbox: provider.mailbox,
    folder_to_monitor: 'Inbox',
    active: provider.is_active,
    webhook_notification_url: provider.webhook_notification_url,
    connection_status: provider.connection_status || 'connected',
    created_at: provider.created_at,
    updated_at: provider.updated_at,
    provider_config: {
      project_id: googleConfig.project_id,
      pubsub_topic_name: googleConfig.pubsub_topic_name,
      pubsub_subscription_name: googleConfig.pubsub_subscription_name,
      client_id: googleConfig.client_id,
      client_secret: googleConfig.client_secret,
      access_token: googleConfig.access_token,
      refresh_token: googleConfig.refresh_token,
      token_expires_at: googleConfig.token_expires_at,
      history_id: googleConfig.history_id,
      watch_expiration: googleConfig.watch_expiration,
      label_filters: googleConfig.label_filters,
    },
  } as any;

  return { provider, googleConfig, config };
}

/**
 * Every Authentication-Results value in wire order (index 0 = topmost). mailparser's
 * `headerLines` preserves wire order and duplicates; the `headers` Map is the fallback
 * (duplicates arrive as an array in encounter order).
 */
function extractAuthenticationResultsInWireOrder(parsed: any): string[] {
  const lines = parsed?.headerLines;
  if (Array.isArray(lines) && lines.length) {
    return lines
      .filter((line: any) => String(line?.key || '').toLowerCase() === 'authentication-results')
      .map((line: any) => String(line?.line ?? '').replace(/^[^:]*:\s*/, ''));
  }
  const value = parsed?.headers?.get?.('authentication-results');
  if (typeof value === 'string') return [value];
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : [];
}

export function mapParsedMimeToEmailMessageDetails(params: {
  provider: 'microsoft' | 'imap';
  providerId: string;
  tenant: string;
  rawMimeBuffer: Buffer;
  parsed: any;
  fallbackMessageId: string;
  /** IMAP only: authserv-ids the mailbox configuration vouches for. Empty = trust nothing. */
  imapTrustedAuthservIds?: ReadonlyArray<string>;
}): EmailMessageDetails {
  const from = params.parsed.from?.value?.[0];
  const to = params.parsed.to?.value || [];
  const cc = params.parsed.cc?.value || [];
  const messageId = asNonEmptyString(params.parsed.messageId) || params.fallbackMessageId;
  // Deliberately do not feed the RFC Message-ID into this derivation: it is
  // display/threading data and may be supplied by an attacker.
  const providerIdentity = normalizeInboundMessageIdentity({
    providerType: params.provider,
    providerMessageId: params.fallbackMessageId,
  })?.normalized;
  const references = extractMessageIds(params.parsed.references);
  const inReplyTo = extractMessageIds(params.parsed.inReplyTo)[0];
  const threadId = references[0] || inReplyTo;

  // Mailing-list / Google-Group DMARC rewrites replace the visible From with the
  // list address (e.g. "'Jane Doe' via support <support@lists.example.com>").
  // Recover the verified original author so downstream contact/watcher/notify
  // logic uses the real sender. Returns null for ordinary direct mail.
  const listRewrite = resolveListRewriteSender(params.parsed);
  const fromEmail = listRewrite ? listRewrite.sender.email : (from?.address || '');
  const fromName = listRewrite ? (listRewrite.sender.name || from?.name || undefined) : (from?.name || undefined);
  const resolvedHeaders: Record<string, string> = {};
  // Raw headers are kept for diagnostics only; sender auth is stamped into `senderAuth`.
  const parsedHeaders = params.parsed.headers;
  if (parsedHeaders?.forEach) {
    parsedHeaders.forEach((value: unknown, key: string) => {
      const headerName = key.toLowerCase();
      // These names are processor metadata, never wire data. Only the verified
      // listRewrite branch below may add them to the downstream header bag.
      if (headerName.startsWith('x-resolved-') || headerName.startsWith('x-list-')) {
        return;
      }
      if (typeof value === 'string') {
        resolvedHeaders[headerName] = value;
      } else if (Array.isArray(value)) {
        // Header order is wire order: the first Authentication-Results block is
        // our receiving MTA's topmost result. Preserve each block for the gate.
        resolvedHeaders[headerName] = value.filter((item): item is string => typeof item === 'string').join('\n');
      }
    });
  }
  const senderAuth = buildSenderAuthEvidence({
    provider: params.provider,
    authenticationResults: extractAuthenticationResultsInWireOrder(params.parsed),
    fromEmail,
    ...(params.provider === 'microsoft'
      ? {
          trustedAuthservIds: MICROSOFT_TRUSTED_AUTHSERV_IDS,
          trustOmittedAuthservId: MICROSOFT_TRUSTS_OMITTED_AUTHSERV_ID,
        }
      : { trustedAuthservIds: params.imapTrustedAuthservIds ?? [] }),
  });
  if (listRewrite) {
    resolvedHeaders['x-list-address'] = listRewrite.listAddress;
    resolvedHeaders['x-resolved-original-sender'] = listRewrite.sender.email;
    resolvedHeaders['x-resolved-original-sender-via'] = listRewrite.via;
    console.info('[UnifiedInboundEmailQueueJobProcessor] Recovered original sender from list rewrite', {
      tenant: params.tenant,
      providerId: params.providerId,
      listAddress: listRewrite.listAddress,
      originalSender: listRewrite.sender.email,
      via: listRewrite.via,
    });
  }

  return {
    id: messageId,
    providerIdentity,
    sourceSha256: createHash('sha256').update(params.rawMimeBuffer).digest('hex'),
    provider: params.provider,
    providerId: params.providerId,
    tenant: params.tenant,
    receivedAt: params.parsed.date ? new Date(params.parsed.date).toISOString() : new Date().toISOString(),
    from: {
      email: fromEmail,
      name: fromName,
    },
    to: to.map((item: any) => ({
      email: item?.address || '',
      name: item?.name || undefined,
    })),
    cc: cc.length
      ? cc.map((item: any) => ({
          email: item?.address || '',
          name: item?.name || undefined,
        }))
      : undefined,
    subject: repairUtf8Mojibake(params.parsed.subject || ''),
    body: {
      text: params.parsed.text || '',
      html: params.parsed.html ? String(params.parsed.html) : undefined,
    },
    attachments: Array.isArray(params.parsed.attachments)
      ? params.parsed.attachments.map((attachment: any, index: number) => {
          const contentBuffer = Buffer.isBuffer(attachment?.content)
            ? attachment.content
            : Buffer.from(attachment?.content || '');
          return {
            id: String(attachment?.contentId || attachment?.checksum || `${messageId}-att-${index}`),
            name: String(attachment?.filename || `attachment-${index + 1}`),
            contentType: String(attachment?.contentType || 'application/octet-stream'),
            size: Number(attachment?.size || contentBuffer.length || 0),
            contentId: asNonEmptyString(attachment?.contentId) || undefined,
            isInline: Boolean(attachment?.contentDisposition === 'inline'),
            content: contentBuffer.toString('base64'),
          };
        })
      : [],
    threadId: threadId || undefined,
    references: references.length ? references : undefined,
    inReplyTo: inReplyTo || undefined,
    rawMimeBase64: params.rawMimeBuffer.toString('base64'),
    senderAuth,
    // Diagnostics only: trust decisions use `senderAuth`, never these raw values.
    headers: Object.keys(resolvedHeaders).length ? resolvedHeaders : undefined,
  };
}

/**
 * Marker on provider error messages written by this consumer. It keeps the
 * single status writer's ownership clear: a later successful connect clears
 * only our own red card and never a message curated by the subscription or
 * auth-pause paths.
 */
const CONSUMER_CONNECT_ERROR_PREFIX = 'Inbound message fetch failed: ';

/**
 * IMAP ingestion: map the parsed MIME, then add independent DKIM evidence over the raw bytes.
 *
 * Coverage decision: IMAP ONLY. IMAP is the one provider whose Authentication-Results is
 * untrusted until an admin configures `trusted_authserv_ids`, so without this fallback every
 * existing mailbox silently stops crediting routine contact replies. Gmail and Microsoft
 * already have vetted provider-written results, so running DKIM there would add a DNS-bound
 * cost to every message for no behavioural gain (and would change their behaviour, which is
 * out of scope). The result is contact-only evidence (`senderAuth.contactDkim`); it never
 * feeds internal-user attribution.
 *
 * DKIM runs only when the provider's own results do not already credit the contact, so a
 * mailbox with trusted ids configured pays nothing. Any DNS failure or timeout means "not
 * verified" and the message is processed normally.
 */
export async function mapImapMessageWithContactDkim(
  params: Parameters<typeof mapParsedMimeToEmailMessageDetails>[0] & {
    dkimResolver?: DKIMVerifyOptions['resolver'];
    dkimTimeoutMs?: number;
  }
): Promise<EmailMessageDetails> {
  const { dkimResolver, dkimTimeoutMs, ...mapParams } = params;
  const details = mapParsedMimeToEmailMessageDetails(mapParams);
  const evidence = details.senderAuth;
  if (!evidence || allowsContactSenderAttribution(evidence.results)) return details;
  const contactDkim = await verifyContactDkim({
    rawMime: params.rawMimeBuffer,
    fromEmail: details.from?.email,
    resolver: dkimResolver,
    timeoutMs: dkimTimeoutMs,
  });
  return { ...details, senderAuth: { ...evidence, contactDkim } };
}

function isTransientGraphConnectFailure(failure: { status?: number; code?: string; message?: string }): boolean {
  const status = Number(failure.status);
  if (status === 429 || (status >= 500 && status <= 599)) return true;
  const code = String(failure.code || '').toUpperCase();
  if (['ECONNRESET', 'ECONNABORTED', 'ETIMEDOUT', 'EAI_AGAIN', 'ENOTFOUND', 'EPIPE', 'ERR_NETWORK'].includes(code)) {
    return true;
  }
  return /timeout|socket hang up|network error/i.test(String(failure.message || ''));
}

async function writeConsumerConnectFailure(providerId: string, tenant: string, message: string): Promise<void> {
  try {
    // Lazy import: the maintenance service owns the status writers and pulls in
    // the producer/queue modules, which the consumer must not depend on.
    const { EmailWebhookMaintenanceService } = await import(
      '@alga-psa/shared/services/email/EmailWebhookMaintenanceService'
    );
    const maintenance = new EmailWebhookMaintenanceService();
    await maintenance.updateProviderConnectionStatus(providerId, tenant, 'error', message);
    await maintenance.updateHealthStatus(providerId, tenant, {
      subscription_status: 'error',
      last_renewal_result: 'consumer_connect_failed',
      failure_reason: message,
      is_healthy: false,
    });
  } catch (writeError) {
    console.warn('[UnifiedInboundEmailQueueJobProcessor] failed to record provider connect failure', {
      event: 'inbound_email_provider_connect_status_write_failed',
      tenantId: tenant,
      providerId,
      error: writeError instanceof Error ? writeError.message : String(writeError),
    });
  }
}

async function clearConsumerConnectFailure(providerId: string, tenant: string): Promise<void> {
  try {
    const db = await getAdminConnection();
    const row = (await tenantDb(db, tenant)
      .table('email_providers')
      .where({ id: providerId })
      .first('status', 'error_message')) as { status?: string; error_message?: string } | undefined;
    if (row?.status !== 'error' || !String(row?.error_message || '').startsWith(CONSUMER_CONNECT_ERROR_PREFIX)) {
      return;
    }
    const { EmailWebhookMaintenanceService } = await import(
      '@alga-psa/shared/services/email/EmailWebhookMaintenanceService'
    );
    await new EmailWebhookMaintenanceService().updateProviderConnectionStatus(providerId, tenant, 'connected', null);
  } catch (clearError) {
    console.warn('[UnifiedInboundEmailQueueJobProcessor] failed to clear provider connect failure', {
      event: 'inbound_email_provider_connect_status_clear_failed',
      tenantId: tenant,
      providerId,
      error: clearError instanceof Error ? clearError.message : String(clearError),
    });
  }
}

/**
 * Connect the Graph adapter for a pointer fetch and keep the provider card
 * honest. A non-transient connect failure here (for example a folder filter
 * Graph cannot resolve) is invisible to the subscription path, which swallows
 * folder-resolution failures and falls back to Inbox.
 */
export async function connectMicrosoftAdapterForFetch(
  adapter: Pick<MicrosoftGraphAdapter, 'connect'>,
  config: Pick<EmailProviderConfig, 'id' | 'tenant'> & Partial<Pick<EmailProviderConfig, 'connection_status'>>,
): Promise<void> {
  try {
    await adapter.connect();
  } catch (error: any) {
    const failure = classifyGraphFailure(error);
    if (!isTransientGraphConnectFailure(failure)) {
      await writeConsumerConnectFailure(
        config.id,
        config.tenant,
        `${CONSUMER_CONNECT_ERROR_PREFIX}${failure.message || 'Microsoft Graph connection failed'}`,
      );
    }
    // The queue retry policy stays authoritative for the attempt itself.
    throw error;
  }
  // Only a card already showing red can need clearing, so the healthy path —
  // every message of a working mailbox — skips the lookup. A card turned red
  // after this job read its config clears on the next message instead.
  if (config.connection_status === undefined || config.connection_status === 'error') {
    await clearConsumerConnectFailure(config.id, config.tenant);
  }
}

export async function fetchMicrosoftMessageForPointer(job: UnifiedInboundEmailQueueJob): Promise<EmailMessageDetails> {
  if (job.provider !== 'microsoft') {
    throw new Error('invalid provider for microsoft fetch');
  }

  const sourceFetchTimeoutMs = parsePositiveInteger(
    process.env.INBOUND_EMAIL_SOURCE_FETCH_TIMEOUT_MS,
    DEFAULT_MESSAGE_SOURCE_FETCH_TIMEOUT_MS
  );
  const parseTimeoutMs = parsePositiveInteger(
    process.env.INBOUND_EMAIL_MIME_PARSE_TIMEOUT_MS,
    DEFAULT_MIME_PARSE_TIMEOUT_MS
  );

  const config = await fetchMicrosoftProviderConfig(job);
  const adapter = new MicrosoftGraphAdapter(config);
  await connectMicrosoftAdapterForFetch(adapter, config);

  let rawMimeBuffer: Buffer;
  try {
    rawMimeBuffer = await withTimeout(
      adapter.downloadMessageSource(job.pointer.messageId),
      sourceFetchTimeoutMs,
      'microsoft_message_source'
    );
  } catch (error: any) {
    if (Number(error?.status) === 404) {
      throw new SourceMessageUnavailableError('microsoft_message_not_found');
    }
    throw error;
  }

  await assertMicrosoftMessageInMonitoredFolders(adapter, job.pointer.messageId, config.provider_config?.folder_filters);

  const parsed: any = await withTimeout(
    simpleParser(rawMimeBuffer, INBOUND_MIME_PARSE_OPTIONS),
    parseTimeoutMs,
    'microsoft_mime_parse'
  );

  return mapParsedMimeToEmailMessageDetails({
    provider: 'microsoft',
    providerId: config.id,
    tenant: config.tenant,
    rawMimeBuffer,
    parsed,
    fallbackMessageId: job.pointer.messageId,
  });
}

export async function assertMicrosoftMessageInMonitoredFolders(
  adapter: Pick<MicrosoftGraphAdapter, 'getMessageParentFolderId' | 'resolveFolderIds'>,
  messageId: string,
  folderFilters: unknown,
): Promise<void> {
  const parentFolderId = await adapter.getMessageParentFolderId(messageId);
  const monitoredFolderIds = await adapter.resolveFolderIds(folderFilters);
  if (!parentFolderId || !monitoredFolderIds.has(parentFolderId)) {
    throw new SourceMessageUnavailableError('microsoft_message_outside_monitored_folder');
  }
}

export async function fetchImapMessageForPointer(job: UnifiedInboundEmailQueueJob): Promise<EmailMessageDetails> {
  if (job.provider !== 'imap') {
    throw new Error('invalid provider for imap fetch');
  }
  const pointerUid = Number(job.pointer.uid);
  if (!Number.isFinite(pointerUid) || pointerUid <= 0) {
    throw new SourceMessageUnavailableError('imap_pointer_uid_invalid');
  }

  const db = await getAdminConnection();
  const tenantScopedDb = tenantDb(db, job.tenantId);
  const query = tenantScopedDb.table('imap_email_provider_config as ic');
  tenantScopedDb.tenantJoin(query, 'email_providers as ep', 'ic.email_provider_id', 'ep.id');
  const provider = (await query
    .where('ep.id', job.providerId)
    .andWhere('ep.provider_type', 'imap')
    .andWhere('ep.is_active', true)
    .whereNull('ep.inbound_paused_at')
    .first(
      'ep.id',
      'ep.tenant',
      'ep.mailbox',
      'ic.folder_filters',
      'ic.trusted_authserv_ids',
      'ic.host',
      'ic.port',
      'ic.secure',
      'ic.allow_starttls',
      'ic.auth_type',
      'ic.username',
      'ic.access_token',
      'ic.oauth_token_url',
      'ic.oauth_credentials_token_url',
      'ic.oauth_credentials_secret_version',
      'ic.oauth_client_id',
      'ic.oauth_client_secret',
      'ic.refresh_token',
      'ic.token_expires_at'
    )) as any;
  if (!provider) {
    throw new SourceMessageUnavailableError('imap_provider_not_found');
  }

  const connectionTimeoutMs = parsePositiveInteger(
    process.env.IMAP_CONNECTION_TIMEOUT_MS,
    DEFAULT_IMAP_CONNECTION_TIMEOUT_MS
  );
  const socketTimeoutMs = parsePositiveInteger(
    process.env.IMAP_SOCKET_TIMEOUT_MS,
    Math.max(connectionTimeoutMs * 3, DEFAULT_IMAP_SOCKET_TIMEOUT_MS)
  );
  const fetchTimeoutMs = parsePositiveInteger(
    process.env.IMAP_FETCH_TIMEOUT_MS,
    Math.max(socketTimeoutMs, DEFAULT_IMAP_FETCH_TIMEOUT_MS)
  );
  const parseTimeoutMs = parsePositiveInteger(
    process.env.IMAP_PARSE_TIMEOUT_MS,
    Math.max(connectionTimeoutMs * 2, DEFAULT_IMAP_PARSE_TIMEOUT_MS)
  );

  const secure = Boolean(provider.secure);
  const rejectUnauthorized = (process.env.IMAP_TLS_REJECT_UNAUTHORIZED || 'true') !== 'false';
  const oauthMechanism: 'XOAUTH2' | 'OAUTHBEARER' =
    process.env.IMAP_OAUTH_AUTH_MECHANISM === 'OAUTHBEARER' ? 'OAUTHBEARER' : 'XOAUTH2';

  const imapTarget = await assertSafeImapHost(provider.host, Number(provider.port));
  if (provider.auth_type === 'oauth2') {
    assertImapOauthCredentialIssuerBound(provider);
  }

  const password =
    provider.auth_type === 'oauth2'
      ? null
      : await (await getSecretProviderInstance()).getTenantSecret(provider.tenant, `imap_password_${provider.id}`);
  let accessToken = asNonEmptyString(provider.access_token);

  if (provider.auth_type === 'oauth2' && (!accessToken || isTokenExpired(provider.token_expires_at))) {
    accessToken = await refreshImapAccessToken({
      provider,
      db,
    });
  }

  for (let authAttempt = 0; authAttempt < 2; authAttempt += 1) {
    const auth: any = {
      user: provider.username,
    };
    if (provider.auth_type === 'oauth2') {
      auth.accessToken = accessToken;
      auth.method = oauthMechanism;
    } else {
      auth.pass = password;
    }

    if (!auth.pass && !auth.accessToken) {
      throw new SourceMessageUnavailableError('imap_credentials_missing');
    }

    const client = new ImapFlow({
      host: provider.host,
      port: Number(provider.port),
      secure,
      auth,
      disableAutoIdle: true,
      logger: false,
      connectionTimeout: connectionTimeoutMs,
      greetingTimeout: connectionTimeoutMs,
      socketTimeout: socketTimeoutMs,
      tls: {
        lookup: imapTarget.lookup as any,
        ...(secure || provider.allow_starttls ? { rejectUnauthorized } : {}),
      },
    });
    applyOauthMechanismOverride(client, oauthMechanism);
    client.on('error', (error: any) => {
      console.error('[UnifiedInboundEmailQueueJobProcessor] IMAP pointer fetch error', {
        event: 'imap_pointer_fetch_error',
        tenantId: job.tenantId,
        providerId: job.providerId,
        uid: job.pointer.uid,
        mailbox: job.pointer.mailbox,
        message: error?.message || String(error),
        code: error?.code || null,
      });
    });

    try {
      await withTimeout(client.connect(), connectionTimeoutMs + 5_000, 'imap_connect');
      const pointerMailbox = asNonEmptyString(job.pointer.mailbox);
      const providerFolder = resolveImapFolderFromFilters((provider as any).folder_filters);
      const mailbox =
        pointerMailbox && !isLikelyMailboxEmailAddress(pointerMailbox)
          ? pointerMailbox
          : providerFolder || 'INBOX';
      const lock = await withTimeout(client.getMailboxLock(mailbox), fetchTimeoutMs, 'imap_mailbox_lock');
      try {
        const fetched = await withTimeout(
          (async () => {
            let matched: any | null = null;
            for await (const msg of client.fetch(
              `${pointerUid}:${pointerUid}`,
              { uid: true, source: true },
              { uid: true }
            )) {
              if (Number(msg?.uid) === pointerUid && msg?.source) {
                matched = msg;
                break;
              }
            }
            return matched;
          })(),
          fetchTimeoutMs,
          'imap_message_fetch'
        );

        if (!fetched?.source) {
          throw new SourceMessageUnavailableError('imap_message_not_found');
        }

        const rawMimeBuffer = Buffer.isBuffer(fetched.source)
          ? fetched.source
          : Buffer.from(fetched.source);
        const parsed: any = await withTimeout(
          simpleParser(rawMimeBuffer, INBOUND_MIME_PARSE_OPTIONS),
          parseTimeoutMs,
          'imap_mime_parse'
        );
        return await mapImapMessageWithContactDkim({
          provider: 'imap',
          providerId: provider.id,
          tenant: provider.tenant,
          rawMimeBuffer,
          parsed,
          fallbackMessageId: `imap-uid-${pointerUid}`,
          imapTrustedAuthservIds: normalizeTrustedAuthservIds(provider.trusted_authserv_ids),
        });
      } finally {
        lock.release();
      }
    } catch (error: any) {
      if (
        provider.auth_type === 'oauth2' &&
        authAttempt === 0 &&
        isImapAuthenticationError(error)
      ) {
        console.warn('[UnifiedInboundEmailQueueJobProcessor] IMAP auth failed, refreshing token and retrying once', {
          event: 'imap_oauth_auth_retry',
          tenantId: job.tenantId,
          providerId: job.providerId,
          uid: job.pointer.uid,
          mailbox: job.pointer.mailbox,
          message: error?.message || String(error),
          code: error?.code || null,
        });
        recordImapOauthAuthRetry();
        accessToken = await refreshImapAccessToken({
          provider,
          db,
        });
        continue;
      }
      throw error;
    } finally {
      try {
        await client.logout();
      } catch {
        try {
          client.close();
        } catch {
          // best effort
        }
      }
    }
  }

  throw new Error('imap_auth_retry_exhausted');
}

export async function fetchEmailPayloadsForJob(job: UnifiedInboundEmailQueueJob): Promise<EmailMessageDetails[]> {
  if (job.provider === 'microsoft') {
    return [await fetchMicrosoftMessageForPointer(job)];
  }

  if (job.provider === 'google') {
    const db = await getAdminConnection();
    const { provider, googleConfig, config } = await fetchGoogleProviderConfig(job);
    const adapter = new GmailAdapter(config);
    await adapter.connect();
    const explicitMessageIds = Array.isArray(job.pointer.discoveredMessageIds)
      ? job.pointer.discoveredMessageIds.filter((value): value is string => typeof value === 'string')
      : [];
    const startHistoryId = String(
      googleConfig.history_id || Math.max((Number(job.pointer.historyId) || 1) - 1, 1)
    );
    const messageIds =
      explicitMessageIds.length > 0 ? explicitMessageIds : await adapter.listMessagesSince(startHistoryId);
    if (!messageIds.length) {
      return [];
    }
    const detailsList: EmailMessageDetails[] = [];
    for (const messageId of messageIds) {
      detailsList.push(await adapter.getMessageDetails(messageId));
    }
    return detailsList;
  }

  return [await fetchImapMessageForPointer(job)];
}

async function persistGoogleHistoryCursor(job: UnifiedInboundEmailQueueJob): Promise<void> {
  if (job.provider !== 'google') return;
  const historyId = asNonEmptyString(job.pointer.historyId);
  if (!historyId) return;

  const db = await getAdminConnection();
  // Monotonic AT THE DATABASE WRITE ITSELF (compare-and-set): the predicate
  // compares against the CURRENT row, so a slower job holding an older
  // pointer historyId can never overwrite a newer cursor another worker
  // already persisted — there is no application-level read-compare-write
  // window. history_id is a varchar column of Gmail numeric historyId
  // strings, so both sides cast to bigint; a NULL baseline always accepts,
  // and a non-numeric legacy value is left untouched.
  await tenantDb(db, job.tenantId).table('google_email_provider_config')
    .where({ email_provider_id: job.providerId })
    .whereRaw(
      '(history_id IS NULL OR (history_id ~ ? AND history_id::bigint < ?::bigint))',
      ['^[0-9]+$', historyId]
    )
    .update({
      history_id: historyId,
      updated_at: db.fn.now(),
    });
}

async function recordSuccessfulProviderSync(job: UnifiedInboundEmailQueueJob): Promise<void> {
  const db = await getAdminConnection();
  await tenantDb(db, job.tenantId).table('email_providers')
    .where({ id: job.providerId })
    .update({
      last_sync_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    });
}

async function insertProcessingRecord(params: {
  job: UnifiedInboundEmailQueueJob;
  externalIdentity: string;
  emailData?: EmailMessageDetails;
  metadata?: Record<string, unknown>;
}): Promise<boolean> {
  const db = await getAdminConnection();
  try {
    await tenantDb(db, params.job.tenantId).table('email_processed_messages').insert({
      message_id: params.externalIdentity,
      provider_message_id: params.emailData?.providerIdentity || null,
      source_sha256: params.emailData?.sourceSha256 || null,
      provider_id: params.job.providerId,
      tenant: params.job.tenantId,
      processed_at: new Date(),
      processing_status: 'processing',
      from_email: params.emailData?.from?.email || null,
      subject: params.emailData?.subject || null,
      received_at: params.emailData?.receivedAt ? new Date(params.emailData.receivedAt) : null,
      attachment_count: params.emailData?.attachments?.length || 0,
      metadata: JSON.stringify(
        params.metadata ?? {
          queueJobId: params.job.jobId,
          queueProvider: params.job.provider,
          pointer: params.job.pointer,
        }
      ),
    });
    return true;
  } catch (error: any) {
    if (error?.code === '23505') {
      return false;
    }
    throw error;
  }
}

async function releaseProcessingRecord(params: { job: UnifiedInboundEmailQueueJob; externalIdentity: string }): Promise<void> {
  const db = await getAdminConnection();
  await tenantDb(db, params.job.tenantId).table('email_processed_messages')
    .where({ message_id: params.externalIdentity, provider_id: params.job.providerId, processing_status: 'processing' })
    .delete();
}

async function updateProcessingRecord(params: {
  job: UnifiedInboundEmailQueueJob;
  externalIdentity: string;
  status: 'success' | 'partial' | 'failed' | 'skipped';
  emailData?: EmailMessageDetails;
  ticketId?: string | null;
  errorMessage?: string | null;
  metadata?: Record<string, unknown>;
}): Promise<void> {
  const db = await getAdminConnection();
  await tenantDb(db, params.job.tenantId).table('email_processed_messages')
    .where({
      message_id: params.externalIdentity,
      provider_id: params.job.providerId,
    })
    .update({
      processing_status: params.status,
      ticket_id: params.ticketId ?? null,
      from_email: params.emailData?.from?.email || null,
      subject: params.emailData?.subject || null,
      received_at: params.emailData?.receivedAt ? new Date(params.emailData.receivedAt) : null,
      attachment_count: params.emailData?.attachments?.length || 0,
      error_message: params.errorMessage || null,
      metadata: JSON.stringify(
        params.metadata ?? {
          queueJobId: params.job.jobId,
          queueProvider: params.job.provider,
          pointer: params.job.pointer,
        }
      ),
    });
}

function buildProcessingMetadata(params: {
  job: UnifiedInboundEmailQueueJob;
  emailData?: EmailMessageDetails;
  diagnostics?: ProcessInboundEmailInAppDiagnostics | Record<string, unknown>;
}): Record<string, unknown> {
  return {
    queueJobId: params.job.jobId,
    queueProvider: params.job.provider,
    pointer: params.job.pointer,
    ...(params.emailData
      ? {
          headersSnapshot: {
            messageId: params.emailData.id,
            threadId: params.emailData.threadId ?? null,
            inReplyTo: params.emailData.inReplyTo ?? null,
            references: params.emailData.references ?? [],
            from: params.emailData.from?.email ?? null,
            to: (params.emailData.to ?? []).map((recipient) => recipient.email),
            subject: params.emailData.subject ?? null,
            relevantHeaders: extractRelevantInboundHeaders(params.emailData),
          },
        }
      : {}),
    ...(params.diagnostics ?? {}),
  };
}

async function getInboundProviderGateReason(
  job: UnifiedInboundEmailQueueJob
): Promise<'inactive' | 'paused' | null> {
  const db = await getAdminConnection();
  const provider = await tenantDb(db, job.tenantId)
    .table('email_providers')
    .where({ id: job.providerId, provider_type: job.provider })
    .first('is_active', 'inbound_paused_at');

  if (!provider) return null;
  if (!provider.is_active) return 'inactive';
  if (provider.inbound_paused_at) return 'paused';
  return null;
}

export async function processUnifiedInboundEmailQueueJob(
  job: UnifiedInboundEmailQueueJob
): Promise<UnifiedInboundEmailQueueProcessResult> {
  const gateReason = await getInboundProviderGateReason(job);
  if (gateReason) {
    console.info('[UnifiedInboundEmailQueueJobProcessor] skipped gated provider job', {
      event: 'inbound_email_provider_gated',
      tenantId: job.tenantId,
      providerId: job.providerId,
      provider: job.provider,
      reason: gateReason,
    });
    recordMessageOutcome({
      providerType: job.provider,
      outcome: 'skipped',
      reason: `provider_${gateReason}`,
    });
    return {
      outcome: 'skipped',
      processedCount: 0,
      dedupedCount: 0,
      skippedCount: 1,
      reason: `provider_${gateReason}`,
    };
  }

  let payloads: EmailMessageDetails[];
  try {
    payloads = await fetchEmailPayloadsForJob(job);
  } catch (error) {
    if (error instanceof SourceMessageUnavailableError) {
      const fallbackId =
        job.provider === 'microsoft'
          ? job.pointer.messageId
          : job.provider === 'google'
            ? job.pointer.historyId
            : job.pointer.messageId || `uid:${job.pointer.uid}`;
      const externalIdentity = normalizeExternalMessageIdentity({
        provider: job.provider,
        messageId: fallbackId,
      });
      const inserted = await insertProcessingRecord({
        job,
        externalIdentity,
        metadata: buildProcessingMetadata({
          job,
          diagnostics: {
            outcome: {
              kind: 'skipped',
              reason: `source_unavailable:${error.reason}`,
            },
          },
        }),
      });
      if (inserted) {
        await updateProcessingRecord({
          job,
          externalIdentity,
          status: 'partial',
          errorMessage: `source_unavailable:${error.reason}`,
          metadata: buildProcessingMetadata({
            job,
            diagnostics: {
              outcome: {
                kind: 'skipped',
                reason: `source_unavailable:${error.reason}`,
              },
            },
          }),
        });
      }
      recordMessageOutcome({
        providerType: job.provider,
        outcome: 'skipped',
        reason: `source_unavailable:${error.reason}`,
      });
      return {
        outcome: 'skipped',
        processedCount: 0,
        dedupedCount: inserted ? 0 : 1,
        skippedCount: 1,
        reason: `source_unavailable:${error.reason}`,
      };
    }

    // Only strictly classified terminal credential failures advance the
    // consecutive auth-failure counter; everything else (throttling, server
    // errors, timeouts, transport failures, downstream processing) does not.
    // The original error still propagates: the existing queue retry policy
    // stays authoritative, and once the threshold trips, the pause gate above
    // stops the next attempt.
    const classification = classifyInboundAuthFailure({
      providerType: job.provider,
      error,
    });
    if (classification.kind === 'unrecoverable_auth') {
      try {
        const outcome = await new EmailProviderLifecycleService().recordUnrecoverableAuthFailure(
          job.providerId,
          job.tenantId,
          classification.code
        );
        if (outcome.autoPaused) {
          console.info('[UnifiedInboundEmailQueueJobProcessor] provider auto-paused after repeated auth failures', {
            event: 'inbound_email_provider_auto_paused',
            tenantId: job.tenantId,
            providerId: job.providerId,
            provider: job.provider,
            authFailureCode: classification.code,
            count: outcome.count,
          });
        }
      } catch (recordError) {
        console.warn('[UnifiedInboundEmailQueueJobProcessor] failed to record auth failure', {
          event: 'inbound_email_auth_failure_record_failed',
          tenantId: job.tenantId,
          providerId: job.providerId,
          authFailureCode: classification.code,
          error: recordError instanceof Error ? recordError.message : String(recordError),
        });
      }
    }
    throw error;
  }

  // Any successful source access — including an empty fetch — resets the
  // consecutive auth-failure counter before downstream ticket processing,
  // so application failures never inflate the credential-failure count.
  try {
    await new EmailProviderLifecycleService().recordSourceAccessSuccess(job.providerId, job.tenantId);
  } catch (resetError) {
    console.warn('[UnifiedInboundEmailQueueJobProcessor] failed to reset auth-failure counter', {
      event: 'inbound_email_auth_failure_reset_failed',
      tenantId: job.tenantId,
      providerId: job.providerId,
      error: resetError instanceof Error ? resetError.message : String(resetError),
    });
  }

  if (payloads.length === 0) {
    recordMessageOutcome({
      providerType: job.provider,
      outcome: 'skipped',
      reason: 'no_messages_from_pointer',
    });
    return {
      outcome: 'skipped',
      processedCount: 0,
      dedupedCount: 0,
      skippedCount: 1,
      reason: 'no_messages_from_pointer',
    };
  }

  let processedCount = 0;
  let dedupedCount = 0;
  for (const emailData of payloads) {
    // The provider identity + MIME digest are the database idempotency key.
    // RFC Message-ID is retained solely as a legacy fallback when a provider
    // does not expose a usable native identity.
    const externalIdentity = emailData.providerIdentity || normalizeExternalMessageIdentity({
      provider: job.provider,
      messageId: asNonEmptyString(emailData.id) || `${job.jobId}:${processedCount}`,
    });
    const inserted = await insertProcessingRecord({
      job,
      externalIdentity,
      emailData,
      metadata: buildProcessingMetadata({ job, emailData }),
    });
    if (!inserted) {
      dedupedCount += 1;
      recordMessageOutcome({
        providerType: job.provider,
        outcome: 'deduped',
        reason: 'processing_record_exists',
      });
      continue;
    }

    try {
      const result = await processInboundEmailInApp({
        tenantId: job.tenantId,
        providerId: job.providerId,
        emailData,
      }, {
        collectDiagnostics: true,
      });
      // Rule-driven skips are intentional outcomes, not partial failures.
      const status =
        result.outcome === 'skipped'
          ? result.reason === 'rule_skip'
            ? 'skipped'
            : 'partial'
          : 'success';
      await updateProcessingRecord({
        job,
        externalIdentity,
        status,
        emailData,
        ticketId: result.outcome === 'created' || result.outcome === 'replied' ? result.ticketId : null,
        errorMessage: result.outcome === 'skipped' ? `skipped:${result.reason}` : null,
        metadata: buildProcessingMetadata({
          job,
          emailData,
          diagnostics: result.diagnostics,
        }),
      });
      processedCount += 1;
      // LEVERAGE: pattern inbound-message-outcome-metric — same shape in inboundEmailCoreProcessor.ts
      recordMessageOutcome({
        providerType: job.provider,
        outcome: result.outcome,
        reason: 'reason' in result ? result.reason : undefined,
      });
    } catch (error: any) {
      recordMessageOutcome({ providerType: job.provider, outcome: 'failed', reason: 'error' });
      if (isInboundRetryLaterError(error)) {
        // Not a verdict on the message: drop its processing record so the queue retry re-runs it
        // instead of being deduped against a 'failed' row.
        await releaseProcessingRecord({ job, externalIdentity });
        throw error;
      }
      await updateProcessingRecord({
        job,
        externalIdentity,
        status: 'failed',
        emailData,
        errorMessage: error?.message || String(error),
        metadata: buildProcessingMetadata({
          job,
          emailData,
          diagnostics: {
            outcome: {
              kind: 'failed',
              error: error?.message || String(error),
            },
          },
        }),
      });
      throw error;
    }
  }

  if (payloads.length > 0) {
    await persistGoogleHistoryCursor(job);
    await recordSuccessfulProviderSync(job);
  }

  return {
    outcome: processedCount > 0 ? 'processed' : 'skipped',
    processedCount,
    dedupedCount,
    skippedCount: processedCount > 0 ? 0 : payloads.length,
  };
}
