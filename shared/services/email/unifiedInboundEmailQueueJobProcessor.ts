import { buildSenderAuthEvidenceFromParsedMime } from '../../lib/email/senderAuthVerification';
import { withContactDkimEvidence } from '../../lib/email/contactDkimEvidence';
import { buildImapMailboxOriginEvidence } from '../../lib/email/mailboxOrigin';
import type { DKIMVerifyOptions } from 'mailauth';
import { normalizeTrustedAuthservIds } from '../../lib/email/trustedAuthservIds';
import { isInboundRetryLaterError } from './inboundRetryLaterError';
import { nextTicketWaitMs } from './ownerReplyTicketWait';
import { nextConversationFileWaitMs } from './conversationFileWait';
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
import { deriveReplyIdentity } from './inboundEmailMimeHelpers';
import { GmailAdapter } from '@alga-psa/shared/services/email/providers/GmailAdapter';
import { getSecretProviderInstance } from '@alga-psa/core/secrets';
import { resolveInboundHeaders } from '@alga-psa/shared/lib/email/inboundHeaderBag';
import { extractRelevantInboundHeaders } from '@alga-psa/shared/lib/email/automatedMessage';
import { classifyInboundAuthFailure } from '@alga-psa/shared/services/email/InboundEmailAuthFailurePolicy';
import { classifyGraphFailure } from '@alga-psa/shared/services/diagnostics/graphFailure';
import { EmailProviderLifecycleService } from '@alga-psa/shared/services/email/EmailProviderLifecycleService';
import { refreshImapAccessToken } from '@alga-psa/shared/services/email/imapOauthToken';
import { assertImapOauthCredentialIssuerBound } from '@alga-psa/shared/services/email/imapOutboundTarget';
import { normalizeInboundMessageIdentity } from '@alga-psa/shared/services/email/inboundEmailIdentity';
import { resolveInboundAuthTrust } from '@alga-psa/shared/services/email/inboundAuthTrust';
import { validateOutboundHost, createPinnedImapTransportOptions } from '../net/outboundAddressPolicy';
import { getImapCredentialSecret } from './imapCredentialSecrets';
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
  /** `deferred`: nothing failed; run the same job again after `retryAfterMs`. */
  outcome: 'processed' | 'skipped' | 'deferred';
  processedCount: number;
  dedupedCount: number;
  skippedCount: number;
  reason?: string;
  retryAfterMs?: number;
  /** What a `deferred` job waits for. Absent means a ticket. */
  waits?: Array<'ticketWaits' | 'fileWaits'>;
  /**
   * Gmail only, when files are waiting: every message of this job still waiting for anything. The
   * history cursor has passed them, so the deferred job must name them to fetch them again.
   */
  retryMessageIds?: string[];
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
    webhook_notification_url: (row as any).webhook_notification_url || '',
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

export function mapParsedMimeToEmailMessageDetails(params: {
  provider: 'microsoft' | 'imap';
  providerId: string;
  tenant: string;
  rawMimeBuffer: Buffer;
  parsed: any;
  fallbackMessageId: string;
  /** IMAP only: authserv-ids the mailbox configuration vouches for. Empty = trust nothing. */
  imapTrustedAuthservIds?: ReadonlyArray<string>;
  /** IMAP only: X-GM-LABELS as fetched; absent on servers without the Gmail extension. */
  gmailLabels?: Iterable<string> | null;
}): EmailMessageDetails {
  const to = params.parsed.to?.value || [];
  const cc = params.parsed.cc?.value || [];
  const messageId = asNonEmptyString(params.parsed.messageId) || params.fallbackMessageId;
  // Deliberately do not feed the RFC Message-ID into this derivation: it is
  // display/threading data and may be supplied by an attacker.
  const providerIdentity = normalizeInboundMessageIdentity({
    providerType: params.provider,
    providerMessageId: params.fallbackMessageId,
  })?.normalized;
  const replyIdentity = deriveReplyIdentity({
    headers: { references: params.parsed?.references, 'in-reply-to': params.parsed?.inReplyTo },
  });

  const resolved = resolveInboundHeaders(params.parsed);
  // The only sender-auth input downstream is this ingestion-stamped evidence; the raw
  // headers in `resolved.headers` are diagnostics and are never parsed for trust.
  const senderAuth = buildSenderAuthEvidenceFromParsedMime({
    provider: params.provider,
    parsed: params.parsed,
    fromEmail: resolved.from.email,
    imapTrustedAuthservIds: params.imapTrustedAuthservIds,
  });
  if (resolved.listRewrite) {
    console.info('[UnifiedInboundEmailQueueJobProcessor] Recovered original sender from list rewrite', {
      tenant: params.tenant,
      providerId: params.providerId,
      listAddress: resolved.listRewrite.listAddress,
      originalSender: resolved.listRewrite.sender.email,
      via: resolved.listRewrite.via,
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
    from: resolved.from,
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
      ...(params.parsed.headers?.get('content-type')?.value === 'text/html' ? { textDerivedFromHtml: true } : {}),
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
    ...replyIdentity,
    rawMimeBase64: params.rawMimeBuffer.toString('base64'),
    senderAuth,
    mailboxOrigin: params.provider === 'imap'
      ? buildImapMailboxOriginEvidence({ parsed: params.parsed, gmailLabels: params.gmailLabels })
      : undefined,
    // Diagnostics only: trust decisions use `senderAuth`, never these raw values.
    headers: resolved.headers,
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
  return withContactDkimEvidence(details, params.rawMimeBuffer, { resolver: dkimResolver, timeoutMs: dkimTimeoutMs });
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
      'ic.credential_generation',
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

  const imapDestination = await validateOutboundHost(provider.host, Number(provider.port));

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


  if (provider.auth_type === 'oauth2') {
    assertImapOauthCredentialIssuerBound(provider);
  }

  const password =
    provider.auth_type === 'oauth2'
      ? null
      : await getImapCredentialSecret(
          await getSecretProviderInstance(),
          provider.tenant,
          provider.id,
          'password',
          provider.credential_generation
        );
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

    const client = new ImapFlow(createPinnedImapTransportOptions({
      host: provider.host,
      port: Number(provider.port),
      secure,
      auth,
      disableAutoIdle: true,
      logger: false,
      connectionTimeout: connectionTimeoutMs,
      greetingTimeout: connectionTimeoutMs,
      socketTimeout: socketTimeoutMs,
      tls: secure || provider.allow_starttls ? { rejectUnauthorized } : undefined,
    }, imapDestination));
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
              { uid: true, source: true, labels: true },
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
          gmailLabels: fetched.labels,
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

export async function fetchEmailPayloadsForJob(
  job: UnifiedInboundEmailQueueJob,
  sourceReaders?: Map<EmailMessageDetails, () => Promise<string>>,
): Promise<EmailMessageDetails[]> {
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
      const details = await adapter.getMessageDetails(messageId);
      detailsList.push(details);
      sourceReaders?.set(details, async () => createHash('sha256')
        .update(await adapter.downloadMessageSource(messageId)).digest('hex'));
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

/** The record of an accepted reply that this job will look at again for its files. */
const WAITING_FOR_FILES = 'waiting:conversation_files';

/**
 * A message put aside for its ticket keeps its record as the skip it ends as if no ticket comes, so
 * losing the job loses nothing. True when that record is this job's own: look at the message again.
 */
async function hasOwnWaitingRecord(params: { job: UnifiedInboundEmailQueueJob; externalIdentity: string }): Promise<boolean> {
  const waitingAs = [
    ...(params.job.ticketWaits ? ['skipped:self_notification'] : []),
    ...(params.job.fileWaits ? [WAITING_FOR_FILES] : []),
  ];
  if (!waitingAs.length) return false;
  const db = await getAdminConnection();
  const row = await tenantDb(db, params.job.tenantId).table('email_processed_messages')
    .where({
      message_id: params.externalIdentity,
      provider_id: params.job.providerId,
      processing_status: 'partial',
    })
    .whereRaw("metadata->>'queueJobId' = ?", [params.job.jobId])
    .first('message_id', 'error_message');
  return Boolean(row) && waitingAs.includes(row!.error_message);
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
          ...(params.emailData.mailboxOrigin ? { mailboxOrigin: params.emailData.mailboxOrigin } : {}),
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
  const sourceReaders = new Map<EmailMessageDetails, () => Promise<string>>();
  try {
    payloads = await fetchEmailPayloadsForJob(job, sourceReaders);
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
  let retryAfterMs: number | null = null;
  const waits = new Set<'ticketWaits' | 'fileWaits'>();
  const waitingMessageIds: string[] = [];
  for (const emailData of payloads) {
    // The provider identity + MIME digest are the database idempotency key.
    // RFC Message-ID is retained solely as a legacy fallback when a provider
    // does not expose a usable native identity.
    const externalIdentity = emailData.providerIdentity || normalizeExternalMessageIdentity({
      provider: job.provider,
      messageId: asNonEmptyString(emailData.id) || `${job.jobId}:${processedCount}`,
    });
    const inserted = (await hasOwnWaitingRecord({ job, externalIdentity })) || (await insertProcessingRecord({
      job,
      externalIdentity,
      emailData,
      metadata: buildProcessingMetadata({ job, emailData }),
    }));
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
      // Verified from the raw MIME carried on emailData; a no-op unless the inbox opted in.
      const inboundAuthTrust = await resolveInboundAuthTrust({
        tenantId: job.tenantId,
        providerId: job.providerId,
        rawMimeBase64: emailData.rawMimeBase64,
      });
      const fileWaitMs = nextConversationFileWaitMs(job.fileWaits ?? 0);
      const result = await processInboundEmailInApp({
        tenantId: job.tenantId,
        providerId: job.providerId,
        emailData,
        inboundAuthTrust,
      }, {
        collectDiagnostics: true,
        loadSourceSha256: sourceReaders.get(emailData),
        mayRetryConversationFiles: fileWaitMs !== null,
      });
      const filesPending = result.outcome === 'conversation_accepted' && result.filesPending === true;
      // Rule-driven skips are intentional outcomes, not partial failures.
      const status = filesPending ? 'partial' :
        result.outcome === 'skipped'
          ? result.reason === 'rule_skip'
            ? 'skipped'
            : 'partial'
          : 'success';
      const conversationOutcome = result.outcome === 'conversation_accepted'
        || (result.outcome === 'quarantined' && result.reason.startsWith('conversation_reply_'));
      await updateProcessingRecord({
        job,
        externalIdentity,
        status,
        emailData: conversationOutcome ? undefined : emailData,
        ticketId: result.outcome === 'created' || result.outcome === 'replied' ? result.ticketId : null,
        errorMessage: filesPending ? WAITING_FOR_FILES
          : result.outcome === 'skipped' ? `skipped:${result.reason}` : null,
        metadata: conversationOutcome
          ? { ...buildProcessingMetadata({ job }), outcome: {
            kind: result.outcome, ...('reason' in result ? { reason: result.reason } : {}),
          } }
          : buildProcessingMetadata({ job, emailData, diagnostics: result.diagnostics }),
      });
      processedCount += 1;
      const ticketWaitMs = result.outcome === 'skipped' && result.ticketMayFollow
        ? nextTicketWaitMs(job.ticketWaits ?? 0)
        : null;
      if (ticketWaitMs !== null || filesPending) {
        // The longer wait serves both, so neither is looked at early.
        retryAfterMs = Math.max(retryAfterMs ?? 0, ticketWaitMs ?? fileWaitMs!);
        waits.add(ticketWaitMs !== null ? 'ticketWaits' : 'fileWaits');
        waitingMessageIds.push(emailData.id);
        continue; // counted once, when the outcome is final
      }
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

  if (retryAfterMs !== null) {
    return {
      outcome: 'deferred', retryAfterMs, waits: [...waits], processedCount, dedupedCount, skippedCount: 0,
      ...(job.provider === 'google' && waits.has('fileWaits') ? { retryMessageIds: waitingMessageIds } : {}),
      reason: waits.has('ticketWaits') ? 'waiting_for_ticket' : 'waiting_for_conversation_files',
    };
  }

  return {
    outcome: processedCount > 0 ? 'processed' : 'skipped',
    processedCount,
    dedupedCount,
    skippedCount: processedCount > 0 ? 0 : payloads.length,
  };
}
