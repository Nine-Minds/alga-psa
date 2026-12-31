import { ImapFlow } from 'imapflow';
import { simpleParser } from 'mailparser';
import { INBOUND_MIME_PARSE_OPTIONS } from '@alga-psa/shared/services/email/inboundMimeParseOptions';
import { repairUtf8Mojibake } from '@alga-psa/shared/services/email/inboundEmailMimeHelpers';
import { v4 as uuidv4 } from 'uuid';
import { createHash } from 'crypto';
import logger from '@alga-psa/core/logger';
import { getAdminConnection } from '@alga-psa/db/admin';
import { tenantDb } from '@alga-psa/db';
import { getSecretProviderInstance } from '@alga-psa/core/secrets';
import axios from 'axios';
import type {
  EmailMessageDetails,
  EmailIngressSkipReason,
} from '@alga-psa/shared/interfaces/inbound-email.interfaces';
import { stageReadyInboundSource } from '@alga-psa/shared/services/email/inboundEmailProducer';
import { buildImapMailboxOriginEvidence } from '@alga-psa/shared/lib/email/mailboxOrigin';
import {
  recordInboundSourceAccessSuccess,
  recordInboundSourceAuthFailure,
} from '@alga-psa/shared/services/email/inboundEmailAuthOutcomeRecorder';
import { resolveImapSyncStartUid } from '@alga-psa/shared/services/email/imapSyncCursor';
import { classifyInboundAuthFailure } from '@alga-psa/shared/services/email/InboundEmailAuthFailurePolicy';
import { refreshImapAccessToken } from '@alga-psa/shared/services/email/imapOauthToken';
import {
  assertImapOauthCredentialIssuerBound,
} from '@alga-psa/shared/services/email/imapOutboundTarget';
import {
  recordImapListenerError,
  recordImapWebhookDispatchRetry,
  type MetricImapListenerErrorReason,
} from '@alga-psa/shared/services/email/inboundEmailMetrics';
import {
  validateOutboundHost,
  createPinnedImapTransportOptions,
} from '@alga-psa/shared/services/net/outboundAddressPolicy';
import { getImapCredentialSecret } from '@alga-psa/shared/services/email/imapCredentialSecrets';

const DEFAULT_REFRESH_MS = 60_000;
const DEFAULT_RECONNECT_BASE_MS = 2_000;
const DEFAULT_RECONNECT_MAX_MS = 60_000;
const DEFAULT_IDLE_POLL_MS = 30_000;
const DEFAULT_POLL_INTERVAL_MS = 30_000;
const DEFAULT_LEASE_TTL_MS = 120_000;
const DEFAULT_MAX_CONNECTIONS_PER_TENANT = 5;
const DEFAULT_CONNECTION_TIMEOUT_MS = 10_000;
const DEFAULT_MAX_EMAILS_PER_SYNC = 5;
const DEFAULT_WEBHOOK_TIMEOUT_MS = 10_000;
const DEFAULT_WEBHOOK_MAX_ATTEMPTS = 3;
const DEFAULT_WEBHOOK_RETRY_BASE_MS = 500;
const DEFAULT_TIMER_JITTER_PCT = 0.1;
const DEFAULT_STARTUP_STAGGER_MS = 2_000;
const DEFAULT_MAX_ATTACHMENT_BYTES = 10 * 1024 * 1024;
const DEFAULT_MAX_TOTAL_ATTACHMENT_BYTES = 25 * 1024 * 1024;
const DEFAULT_MAX_ATTACHMENT_COUNT = 25;
const DEFAULT_MAX_RAW_MIME_BYTES = 25 * 1024 * 1024;
const IMAP_PROVIDER_DISCOVERY = 'imap-provider-discovery';

interface IngressCapConfig {
  maxAttachmentBytes: number;
  maxTotalAttachmentBytes: number;
  maxAttachmentCount: number;
  maxRawMimeBytes: number;
}

export interface ImapIngressCapResult {
  attachments: Array<{
    id: string;
    name: string;
    contentType: string;
    size: number;
    contentId?: string;
    isInline: boolean;
    content?: string;
  }>;
  rawMimeBase64?: string;
  ingressSkipReasons: EmailIngressSkipReason[];
}

function clampNumber(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

function getPositiveEnvNumber(envName: string, fallback: number): number {
  const raw = process.env[envName];
  if (!raw) return fallback;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    return fallback;
  }
  return Math.floor(parsed);
}

function getIngressCapConfig(): IngressCapConfig {
  const maxAttachmentBytes = getPositiveEnvNumber('IMAP_MAX_ATTACHMENT_BYTES', DEFAULT_MAX_ATTACHMENT_BYTES);
  const maxTotalAttachmentBytes = getPositiveEnvNumber(
    'IMAP_MAX_TOTAL_ATTACHMENT_BYTES',
    DEFAULT_MAX_TOTAL_ATTACHMENT_BYTES
  );
  const maxAttachmentCount = getPositiveEnvNumber('IMAP_MAX_ATTACHMENT_COUNT', DEFAULT_MAX_ATTACHMENT_COUNT);
  const maxRawMimeBytes = getPositiveEnvNumber('IMAP_MAX_RAW_MIME_BYTES', DEFAULT_MAX_RAW_MIME_BYTES);

  return {
    maxAttachmentBytes,
    maxTotalAttachmentBytes: Math.max(maxTotalAttachmentBytes, maxAttachmentBytes),
    maxAttachmentCount,
    maxRawMimeBytes,
  };
}

export function applyImapIngressCaps(params: {
  parsedAttachments?: any[] | null;
  rawMimeBuffer: Buffer;
  caps?: Partial<IngressCapConfig>;
}): ImapIngressCapResult {
  const resolvedCaps = {
    ...getIngressCapConfig(),
    ...(params.caps || {}),
  };
  const caps: IngressCapConfig = {
    maxAttachmentBytes: Math.max(1, Math.floor(resolvedCaps.maxAttachmentBytes)),
    maxTotalAttachmentBytes: Math.max(1, Math.floor(resolvedCaps.maxTotalAttachmentBytes)),
    maxAttachmentCount: Math.max(1, Math.floor(resolvedCaps.maxAttachmentCount)),
    maxRawMimeBytes: Math.max(1, Math.floor(resolvedCaps.maxRawMimeBytes)),
  };

  let includedAttachmentBytes = 0;
  const parsedAttachments = Array.isArray(params.parsedAttachments) ? params.parsedAttachments : [];
  const ingressSkipReasons: EmailIngressSkipReason[] = [];
  const attachments: ImapIngressCapResult['attachments'] = [];

  for (const att of parsedAttachments) {
    const content = Buffer.isBuffer(att?.content)
      ? att.content
      : typeof att?.content === 'string'
        ? Buffer.from(att.content)
        : null;
    const size = Number(att?.size || content?.length || 0);
    const attachmentId = String(att?.contentId || att?.checksum || uuidv4());
    const attachmentName = String(att?.filename || 'attachment');

    if (!Number.isFinite(size) || size <= 0) {
      continue;
    }

    if (attachments.length >= caps.maxAttachmentCount) {
      ingressSkipReasons.push({
        type: 'attachment',
        reason: 'attachment_count_exceeded',
        attachmentId,
        attachmentName,
        size,
        cap: caps.maxAttachmentCount,
      });
      continue;
    }

    if (size > caps.maxAttachmentBytes) {
      ingressSkipReasons.push({
        type: 'attachment',
        reason: 'attachment_over_max_bytes',
        attachmentId,
        attachmentName,
        size,
        cap: caps.maxAttachmentBytes,
      });
      continue;
    }

    if (includedAttachmentBytes + size > caps.maxTotalAttachmentBytes) {
      ingressSkipReasons.push({
        type: 'attachment',
        reason: 'attachment_total_bytes_exceeded',
        attachmentId,
        attachmentName,
        size,
        cap: caps.maxTotalAttachmentBytes,
      });
      continue;
    }

    includedAttachmentBytes += size;

    const contentDisposition = String(att?.contentDisposition || '').toLowerCase();
    const isInline = contentDisposition.includes('inline') || Boolean(att?.contentId) || Boolean(att?.related);
    attachments.push({
      id: attachmentId,
      name: attachmentName,
      contentType: String(att?.contentType || 'application/octet-stream'),
      size,
      contentId: att?.contentId,
      isInline,
      content: content ? content.toString('base64') : undefined,
    });
  }

  const rawMimeBytes = params.rawMimeBuffer.length;
  const rawMimeBase64 = rawMimeBytes <= caps.maxRawMimeBytes
    ? params.rawMimeBuffer.toString('base64')
    : undefined;

  if (!rawMimeBase64) {
    ingressSkipReasons.push({
      type: 'raw_mime',
      reason: 'raw_mime_over_max_bytes',
      size: rawMimeBytes,
      cap: caps.maxRawMimeBytes,
    });
  }

  return {
    attachments,
    rawMimeBase64,
    ingressSkipReasons,
  };
}

function getTimerJitterPct(): number {
  const raw = process.env.IMAP_TIMER_JITTER_PCT;
  if (!raw) return DEFAULT_TIMER_JITTER_PCT;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed)) return DEFAULT_TIMER_JITTER_PCT;
  return clampNumber(parsed, 0, 0.5);
}

function jitterMs(baseMs: number, jitterPct: number): number {
  if (!Number.isFinite(baseMs) || baseMs <= 0) return 0;
  if (!Number.isFinite(jitterPct) || jitterPct <= 0) return Math.floor(baseMs);
  const delta = baseMs * jitterPct;
  const offset = (Math.random() * 2 - 1) * delta;
  return Math.max(50, Math.floor(baseMs + offset));
}

async function sleep(ms: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

function stateLog(event: string, fields: Record<string, unknown> = {}) {
  try {
    const payload = {
      ts: new Date().toISOString(),
      event,
      ...(process.env.EVIDENCE_RUN_ID ? { evidenceRunId: process.env.EVIDENCE_RUN_ID } : {}),
      ...fields,
    };
    // Simple console logging requested; keep a stable prefix for grepping.
    console.log('[IMAP_SM]', JSON.stringify(payload));
  } catch {
    // Never let logging break the service.
  }
}

export async function dispatchImapInboundWebhookWithRetry(input: {
  url: string;
  timeoutMs: number;
  maxAttempts: number;
  payload: unknown;
  headers: Record<string, string>;
  providerId: string;
  tenant: string;
  folder: string;
  listenerId: string;
  retryBaseMs?: number;
  jitterPct?: number;
  sleepFn?: (ms: number) => Promise<void>;
}): Promise<void> {
  let lastError: Error | null = null;

  for (let attempt = 1; attempt <= input.maxAttempts; attempt += 1) {
    try {
      const response = await axios.post(input.url, input.payload, {
        timeout: input.timeoutMs,
        headers: input.headers,
        validateStatus: () => true,
      });

      if (response.status >= 200 && response.status < 300) {
        return;
      }

      let bodySummary = '';
      if (typeof response.data === 'string') {
        bodySummary = response.data.slice(0, 300);
      } else if (response.data) {
        try {
          bodySummary = JSON.stringify(response.data).slice(0, 300);
        } catch {
          bodySummary = '[unserializable response body]';
        }
      }

      lastError = new Error(
        `IMAP webhook returned HTTP ${response.status}${bodySummary ? ` (${bodySummary})` : ''}`
      );
    } catch (error: any) {
      lastError = error instanceof Error ? error : new Error(String(error));
    }

    recordImapWebhookDispatchRetry();
    stateLog('webhook_retry', {
      providerId: input.providerId,
      tenant: input.tenant,
      folder: input.folder,
      listenerId: input.listenerId,
      attempt,
      maxAttempts: input.maxAttempts,
      message: lastError?.message || 'unknown webhook dispatch error',
    });

    if (attempt < input.maxAttempts) {
      const retryBase = Math.min(
        (input.retryBaseMs ?? DEFAULT_WEBHOOK_RETRY_BASE_MS) * 2 ** (attempt - 1),
        5_000
      );
      const delayMs = jitterMs(retryBase, input.jitterPct ?? getTimerJitterPct());
      await (input.sleepFn ?? sleep)(delayMs);
    }
  }

  throw lastError || new Error('Failed to dispatch IMAP webhook');
}

function normalizeImapError(error: any): {
  message: string;
  responseStatus?: string;
  responseText?: string;
  serverResponseCode?: string;
  executedCommand?: string;
  authenticationFailed?: boolean;
  oauthError?: string;
} {
  const oauthError = error?.oauthError;
  let oauthErrorText: string | undefined;
  if (oauthError !== undefined) {
    if (typeof oauthError === 'string') {
      oauthErrorText = oauthError;
    } else {
      try {
        oauthErrorText = JSON.stringify(oauthError);
      } catch {
        oauthErrorText = String(oauthError);
      }
    }
  }

  return {
    message: error?.message || String(error),
    responseStatus: error?.responseStatus,
    responseText: error?.responseText,
    serverResponseCode: error?.serverResponseCode,
    executedCommand: error?.executedCommand,
    authenticationFailed: error?.authenticationFailed,
    oauthError: oauthErrorText,
  };
}

/**
 * Bounded metric reason for an IMAP listener error. Derived from structured
 * error metadata only (classifier + errno-style `code`), never message text.
 */
function classifyImapListenerErrorReason(error: any): MetricImapListenerErrorReason {
  if (error?.authenticationFailed === true) return 'auth';
  if (classifyInboundAuthFailure({ providerType: 'imap', error }).kind === 'unrecoverable_auth') {
    return 'auth';
  }
  const code = String(error?.code || '').toUpperCase();
  if (code === 'ETIMEDOUT' || code === 'ESOCKETTIMEDOUT' || code === 'TIMEOUT') return 'timeout';
  if (
    ['ECONNREFUSED', 'ECONNRESET', 'ENOTFOUND', 'EAI_AGAIN', 'EPIPE', 'EHOSTUNREACH', 'ENETUNREACH', 'NOCONNECTION'].includes(code)
  ) {
    return 'connection';
  }
  return 'other';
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
        if (cleaned.length > 2) {
          normalized.add(cleaned);
        }
      }
      continue;
    }

    if (trimmed.length > 2 && trimmed !== '<' && trimmed !== '>') {
      normalized.add(trimmed);
    }
  }

  return Array.from(normalized);
}

interface ImapProviderRow {
  id: string;
  tenant: string;
  provider_name: string;
  mailbox: string;
  is_active: boolean;
  status: string;
  error_message?: string | null;
  last_sync_at?: string | null;
  host: string;
  port: number;
  secure: boolean;
  allow_starttls: boolean;
  auth_type: 'password' | 'oauth2';
  username: string;
  credential_generation?: string | null;
  auto_process_emails: boolean;
  max_emails_per_sync: number;
  folder_filters: string[];
  oauth_authorize_url?: string | null;
  oauth_token_url?: string | null;
  oauth_credentials_token_url?: string | null;
  oauth_credentials_secret_version?: number | null;
  oauth_client_id?: string | null;
  oauth_client_secret?: string | null;
  oauth_scopes?: string | null;
  access_token?: string | null;
  refresh_token?: string | null;
  token_expires_at?: string | null;
  uid_validity?: string | null;
  last_uid?: string | null;
  last_seen_at?: string | null;
  last_sync_at_cfg?: string | null;
  last_error?: string | null;
  folder_state?: Record<string, { uid_validity?: string; last_uid?: string; last_seen_at?: string }> | null;
  last_processed_message_id?: string | null;
  server_capabilities?: string | null;
  lease_owner?: string | null;
  lease_expires_at?: string | null;
  connection_timeout_ms?: number | null;
  socket_keepalive?: boolean | null;
}

interface FolderState {
  uid_validity?: string;
  last_uid?: string;
  last_seen_at?: string;
}

class ImapFolderListener {
  private running = false;
  private reconnectDelay = DEFAULT_RECONNECT_BASE_MS;
  private client: ImapFlow | null = null;
  private folderState: FolderState = {};
  private idleFailures = 0;
  private connected = false;
  private listenerId = uuidv4();
  private jitterPct = getTimerJitterPct();

  constructor(
    private provider: ImapProviderRow,
    private folder: string,
    private workerId: string
  ) {
    this.folderState = this.loadFolderState();
  }

  private loadFolderState(): FolderState {
    const folderState = this.provider.folder_state || {};
    return folderState[this.folder] || {
      uid_validity: this.provider.uid_validity || undefined,
      last_uid: this.provider.last_uid || undefined,
      last_seen_at: this.provider.last_seen_at || undefined,
    };
  }

  /** True between a successful connect and the next error/stop (metrics gauge). */
  isConnected(): boolean {
    return this.connected;
  }

  updateOAuthCredentials(nextProvider: ImapProviderRow) {
    this.provider.access_token = nextProvider.access_token;
    this.provider.refresh_token = nextProvider.refresh_token;
    this.provider.token_expires_at = nextProvider.token_expires_at;
  }

  private async persistFolderState(update: Partial<FolderState>): Promise<void> {
    const db = await getAdminConnection();
    const currentState = this.provider.folder_state || {};
    const nextState = {
      ...currentState,
      [this.folder]: {
        ...currentState[this.folder],
        ...update,
      }
    };

    await tenantDb(db, this.provider.tenant).table('imap_email_provider_config')
      .where({ email_provider_id: this.provider.id })
      .update({
        folder_state: nextState,
        uid_validity: update.uid_validity || this.provider.uid_validity,
        last_uid: update.last_uid || this.provider.last_uid,
        last_seen_at: update.last_seen_at || this.provider.last_seen_at,
        updated_at: db.fn.now(),
      });

    this.provider.folder_state = nextState;
    this.folderState = nextState[this.folder];
  }

  private async updateProviderStatus(status: 'connected' | 'disconnected' | 'error', errorMessage?: string | null) {
    const prevStatus = this.provider.status;
    const prevError = this.provider.error_message;
    const db = await getAdminConnection();
    const scopedDb = tenantDb(db, this.provider.tenant);
    if (status === 'error') {
      // The failure may have just triggered the atomic auth-failure auto-pause,
      // which wrote the curated reconnect-required message. Overwriting it with
      // the raw connection error would bury the actionable instruction.
      const current = await scopedDb.table('email_providers')
        .where({ id: this.provider.id })
        .first('inbound_paused_at', 'inbound_pause_reason') as
        | { inbound_paused_at: string | null; inbound_pause_reason: string | null }
        | undefined;
      if (current?.inbound_paused_at && current.inbound_pause_reason === 'auth_failure') {
        stateLog('provider_status_skip_auth_paused', {
          providerId: this.provider.id,
          tenant: this.provider.tenant,
          folder: this.folder,
          listenerId: this.listenerId,
        });
        return;
      }
    }
    await scopedDb.table('email_providers')
      .where({ id: this.provider.id })
      .update({
        status,
        error_message: errorMessage || null,
        updated_at: db.fn.now(),
      });
    await scopedDb.table('imap_email_provider_config')
      .where({ email_provider_id: this.provider.id })
      .update({
        last_error: errorMessage || null,
        updated_at: db.fn.now(),
      });

    this.provider.status = status;
    this.provider.error_message = errorMessage || null;

    if (prevStatus !== status || prevError !== (errorMessage || null)) {
      stateLog('provider_status', {
        providerId: this.provider.id,
        tenant: this.provider.tenant,
        folder: this.folder,
        listenerId: this.listenerId,
        prevStatus,
        nextStatus: status,
        errorMessage: errorMessage || null,
      });
    }
  }

  private async updateLastSyncAt() {
    const db = await getAdminConnection();
    await tenantDb(db, this.provider.tenant).table('email_providers')
      .where({ id: this.provider.id })
      .update({
        last_sync_at: db.fn.now(),
        updated_at: db.fn.now(),
      });
  }

  /**
   * Whether the provider is currently ingestion-paused (any pause reason, any
   * triggering runtime). The listener checks this after connection failures so
   * it never fights the pause with its own reconnect loop; the periodic
   * provider refresh removes the worker entirely within one cycle.
   */
  private async isInboundPaused(): Promise<boolean> {
    try {
      const db = await getAdminConnection();
      const row = await tenantDb(db, this.provider.tenant).table('email_providers')
        .where({ id: this.provider.id })
        .first('inbound_paused_at') as { inbound_paused_at: string | null } | undefined;
      return Boolean(row?.inbound_paused_at);
    } catch {
      return false;
    }
  }

  private resolveWebhookUrl(): string {
    const explicitUrl = (process.env.IMAP_WEBHOOK_URL || '').trim();
    if (explicitUrl) {
      return explicitUrl;
    }

    const baseUrl = (process.env.IMAP_WEBHOOK_BASE_URL || '').trim();
    if (baseUrl) {
      return `${baseUrl.replace(/\/$/, '')}/api/email/webhooks/imap`;
    }

    return 'http://server:3000/api/email/webhooks/imap';
  }

  private async dispatchInboundWebhook(input: {
    emailData: EmailMessageDetails;
    messageUid?: number;
    uidValidity?: string;
  }): Promise<void> {
    const url = this.resolveWebhookUrl();
    const timeoutMs = Number(process.env.IMAP_WEBHOOK_TIMEOUT_MS || DEFAULT_WEBHOOK_TIMEOUT_MS);
    const maxAttempts = clampNumber(
      Number(process.env.IMAP_WEBHOOK_MAX_ATTEMPTS || DEFAULT_WEBHOOK_MAX_ATTEMPTS),
      1,
      10
    );

    const headers: Record<string, string> = {};
    const webhookSecret = (process.env.IMAP_WEBHOOK_SECRET || '').trim();
    if (!webhookSecret) {
      throw new Error('IMAP_WEBHOOK_SECRET is not configured');
    }
    headers['x-imap-webhook-secret'] = webhookSecret;

    const pointerUid =
      typeof input.messageUid === 'number' && Number.isFinite(input.messageUid)
        ? String(Math.floor(input.messageUid))
        : '';

    if (pointerUid.length === 0) {
      throw new Error('IMAP pointer queue dispatch requires message UID');
    }

    const payload = {
      providerId: this.provider.id,
      tenant: this.provider.tenant,
      tenantId: this.provider.tenant,
      pointer: {
        mailbox: this.folder || 'INBOX',
        uid: pointerUid,
        uidValidity: input.uidValidity,
        messageId: input.emailData.id,
      },
    };
    await dispatchImapInboundWebhookWithRetry({
      url,
      timeoutMs,
      maxAttempts,
      payload,
      headers,
      providerId: this.provider.id,
      tenant: this.provider.tenant,
      folder: this.folder,
      listenerId: this.listenerId,
      jitterPct: this.jitterPct,
      retryBaseMs: DEFAULT_WEBHOOK_RETRY_BASE_MS,
      sleepFn: sleep,
    });
  }

  private async getPasswordSecret(): Promise<string | null> {
    const secretProvider = await getSecretProviderInstance();
    return (await getImapCredentialSecret(secretProvider, this.provider.tenant, this.provider.id, 'password', this.provider.credential_generation)) ?? null;
  }

  private async refreshAccessToken(): Promise<void> {
    const db = await getAdminConnection();
    try {
      await refreshImapAccessToken({ provider: this.provider, db });
    } catch (error: any) {
      const message = 'OAuth token refresh failed';
      if (!/stale|missing|not allowed/i.test(error?.message || '')) {
        await this.updateProviderStatus('error', message);
      }
      throw new Error(message);
    }

    logger.info('[IMAP] Refreshed OAuth access token', {
      providerId: this.provider.id,
      tenant: this.provider.tenant,
      folder: this.folder,
    });
    stateLog('oauth_refresh', {
      providerId: this.provider.id,
      tenant: this.provider.tenant,
      folder: this.folder,
      listenerId: this.listenerId,
      expiresAt: this.provider.token_expires_at,
    });
  }

  private isTokenExpired(): boolean {
    if (!this.provider.token_expires_at) return true;
    const expiresAt = new Date(this.provider.token_expires_at).getTime();
    return expiresAt - Date.now() < 5 * 60 * 1000;
  }

  private async buildClient(): Promise<ImapFlow> {
    const imapDestination = await validateOutboundHost(this.provider.host, Number(this.provider.port));
    if (this.provider.auth_type === 'oauth2') {
      assertImapOauthCredentialIssuerBound(this.provider);
      if (this.isTokenExpired()) {
        await this.refreshAccessToken();
      }
    }

    const auth: any = {
      user: this.provider.username,
    };

    const oauthMechanism = process.env.IMAP_OAUTH_AUTH_MECHANISM === 'OAUTHBEARER' ? 'OAUTHBEARER' : 'XOAUTH2';

    if (this.provider.auth_type === 'oauth2') {
      auth.accessToken = this.provider.access_token;
      auth.method = oauthMechanism;
    } else {
      auth.pass = await this.getPasswordSecret();
    }

    if (!auth.pass && !auth.accessToken) {
      throw new Error('IMAP credentials missing');
    }

    const secure = Boolean(this.provider.secure);

    const rejectUnauthorized = (process.env.IMAP_TLS_REJECT_UNAUTHORIZED || 'true') !== 'false';
    const tlsOptions = (secure || this.provider.allow_starttls)
      ? { rejectUnauthorized }
      : undefined;
    const client = new ImapFlow(createPinnedImapTransportOptions({
      host: this.provider.host,
      port: Number(this.provider.port),
      secure,
      auth,
      disableAutoIdle: true,
      logger: false,
      tls: tlsOptions,
    }, imapDestination));

    applyOauthMechanismOverride(client, oauthMechanism);

    return client;
  }

  private async connectWithTimeout(client: ImapFlow) {
    const timeoutMs = Number(
      process.env.IMAP_CONNECTION_TIMEOUT_MS ||
      this.provider.connection_timeout_ms ||
      DEFAULT_CONNECTION_TIMEOUT_MS
    );
    await Promise.race([
      client.connect(),
      new Promise((_, reject) =>
        setTimeout(
          () => reject(Object.assign(new Error('IMAP connection timeout'), { code: 'ETIMEDOUT' })),
          timeoutMs
        )
      ),
    ]);
  }

  private async resolveFolderName(client: ImapFlow): Promise<string> {
    try {
      const mailboxes = await client.list();
      const match = mailboxes.find((mbx: any) => mbx.path?.toLowerCase() === this.folder.toLowerCase());
      return match?.path || this.folder;
    } catch {
      return this.folder;
    }
  }

  private async syncNewMessages(client: ImapFlow) {
    const lock = await client.getMailboxLock(this.folder);
    try {
      const mailbox: any = (client as any).mailbox;
      const uidValidity: string | undefined = mailbox?.uidValidity?.toString();
      if (uidValidity && this.folderState.uid_validity && uidValidity !== this.folderState.uid_validity) {
        logger.warn('[IMAP] UIDVALIDITY changed; resetting last UID', {
          providerId: this.provider.id,
          tenant: this.provider.tenant,
          folder: this.folder,
          previous: this.folderState.uid_validity,
          next: uidValidity,
        });
        stateLog('uidvalidity_changed', {
          providerId: this.provider.id,
          tenant: this.provider.tenant,
          folder: this.folder,
          listenerId: this.listenerId,
          previous: this.folderState.uid_validity,
          next: uidValidity,
        });
        this.folderState.last_uid = undefined;
      }

      const maxEmailsPerSync = Number(
        process.env.IMAP_MAX_EMAILS_PER_SYNC ||
        this.provider.max_emails_per_sync ||
        DEFAULT_MAX_EMAILS_PER_SYNC
      );

      // When we have no cursor (initial connect or after manual resync), start from the most recent window
      // instead of replaying the entire mailbox from UID 1. A '0' cursor (auth-pause recovery
      // resync) deliberately scans from UID 1 so the whole paused interval is covered.
      const startUid = resolveImapSyncStartUid(this.folderState.last_uid, mailbox?.uidNext, maxEmailsPerSync);

      const range = `${startUid}:*`;

      let processed = 0;
      let maxUid = this.folderState.last_uid ? Number(this.folderState.last_uid) : 0;

      let uids: number[] | string = range;
      try {
        // Always use UID mode. Default search/fetch behavior in imapflow is sequence-number based,
        // and mixing sequence numbers with UID cursors causes new-message detection gaps.
        const searchResult = await client.search({ uid: range }, { uid: true });
        if (Array.isArray(searchResult) && searchResult.length > 0) {
          const filtered = searchResult.filter((uid) => uid >= startUid);
          if (filtered.length > 0) {
            uids = filtered;
          } else {
            await this.updateLastSyncAt();
            return;
          }
        } else if (Array.isArray(searchResult) && searchResult.length === 0) {
          await this.updateLastSyncAt();
          return;
        }
      } catch {
        // fallback to fetch range
      }

      for await (const message of client.fetch(uids, { uid: true, source: true, labels: true }, { uid: true })) {
        if (!message?.source) continue;
        if (message.uid && message.uid < startUid) continue;
        if (message.uid && message.uid > maxUid) {
          maxUid = message.uid;
        }
        const rawMimeBuffer = Buffer.isBuffer(message.source)
          ? message.source
          : Buffer.from(message.source);
        const parsed = await simpleParser(rawMimeBuffer, INBOUND_MIME_PARSE_OPTIONS);

        const emailData = this.mapParsedMessage(parsed, rawMimeBuffer, message.uid);
        if (!emailData.from?.email) {
          continue;
        }
        const isDuplicate = await this.isDuplicate(emailData.id);
        if (isDuplicate) {
          continue;
        }

        // Durable path: stage the already-fetched raw MIME to object storage and
        // register the inbox row BEFORE the webhook dispatch or any cursor
        // advancement. A staging failure aborts the sync so last_uid never moves
        // past a message whose source is not durable.
        await stageReadyInboundSource({
          tenant: this.provider.tenant,
          providerId: this.provider.id,
          providerType: 'imap',
          pointer: {
            providerType: 'imap',
            mailbox: this.folder,
            uidValidity,
            uid: message.uid,
            providerMessageId: emailData.id,
            extra: { mailboxOrigin: buildImapMailboxOriginEvidence({ parsed, gmailLabels: message.labels }) },
          },
          rawMime: rawMimeBuffer,
        });

        await this.dispatchInboundWebhook({
          emailData,
          messageUid: message.uid,
          uidValidity,
        });

        await this.recordLastProcessedMessageId(emailData.id);

        processed += 1;

        if (processed >= maxEmailsPerSync) {
          break;
        }

        const fetchDelay = Number(process.env.IMAP_FETCH_DELAY_MS || 0);
        if (fetchDelay > 0) {
          await new Promise((resolve) => setTimeout(resolve, fetchDelay));
        }
      }

      if (maxUid > 0) {
        await this.persistFolderState({
          uid_validity: uidValidity || this.folderState.uid_validity,
          last_uid: String(maxUid),
          last_seen_at: new Date().toISOString(),
        });
      }

      await this.updateLastSyncAt();
      if (processed > 0) {
        logger.info('[IMAP] Sync complete', {
          providerId: this.provider.id,
          tenant: this.provider.tenant,
          folder: this.folder,
          processed,
        });
        stateLog('sync_complete', {
          providerId: this.provider.id,
          tenant: this.provider.tenant,
          folder: this.folder,
          listenerId: this.listenerId,
          processed,
          lastUid: maxUid > 0 ? String(maxUid) : null,
        });
      }
    } finally {
      lock.release();
    }
  }

  private mapParsedMessage(parsed: any, rawMimeBuffer: Buffer, uid?: number): EmailMessageDetails {
    const from = parsed.from?.value?.[0];
    const to = parsed.to?.value || [];
    const cc = parsed.cc?.value || [];
    const baseId = parsed.messageId || this.computeFallbackMessageId(parsed, uid);
    const ingressResult = applyImapIngressCaps({
      parsedAttachments: parsed.attachments,
      rawMimeBuffer,
    });
    const { attachments, rawMimeBase64, ingressSkipReasons } = ingressResult;
    const references = extractMessageIds(parsed.references);
    const inReplyTo = extractMessageIds(parsed.inReplyTo)[0];
    const threadId = references[0] || inReplyTo;

    if (ingressSkipReasons.length > 0) {
      stateLog('imap_ingress_artifacts_skipped', {
        providerId: this.provider.id,
        tenant: this.provider.tenant,
        folder: this.folder,
        listenerId: this.listenerId,
        messageId: baseId,
        skipCount: ingressSkipReasons.length,
        reasons: ingressSkipReasons,
      });
    }

    return {
      id: baseId,
      provider: 'imap',
      providerId: this.provider.id,
      tenant: this.provider.tenant,
      receivedAt: parsed.date ? new Date(parsed.date).toISOString() : new Date().toISOString(),
      from: {
        email: from?.address || '',
        name: from?.name,
      },
      to: to.map((entry: any) => ({
        email: entry.address || '',
        name: entry.name,
      })),
      cc: cc.length ? cc.map((entry: any) => ({
        email: entry.address || '',
        name: entry.name,
      })) : undefined,
      subject: repairUtf8Mojibake(parsed.subject || ''),
      body: {
        text: parsed.text || '',
        html: parsed.html || undefined,
      },
      attachments,
      threadId: threadId || undefined,
      references: references.length ? references : undefined,
      inReplyTo: inReplyTo || undefined,
      headers: parsed.headers ? Object.fromEntries(parsed.headers) : undefined,
      rawMimeBase64,
      // Optional diagnostics for ingress cap decisions.
      ...(ingressSkipReasons.length > 0 ? { ingressSkipReasons } : {}),
    } as EmailMessageDetails;
  }

  private computeFallbackMessageId(parsed: any, uid?: number): string {
    const source = `${parsed.subject || ''}|${parsed.from?.text || ''}|${parsed.date || ''}|${parsed.text || ''}`;
    const hash = createHash('sha256').update(source).digest('hex');
    return `imap-hash-${hash}-${uid || uuidv4()}`;
  }

  private async recordLastProcessedMessageId(messageId: string) {
    const db = await getAdminConnection();
    await tenantDb(db, this.provider.tenant).table('imap_email_provider_config')
      .where({ email_provider_id: this.provider.id })
      .update({
        last_processed_message_id: messageId,
        updated_at: db.fn.now(),
      });
  }

  private async isDuplicate(messageId: string): Promise<boolean> {
    const db = await getAdminConnection();
    const tableExists = await db.schema.hasTable('email_processed_messages');
    if (!tableExists) return false;
    const existing = await tenantDb(db, this.provider.tenant).table('email_processed_messages')
      .where({ message_id: messageId, provider_id: this.provider.id })
      .first();
    return !!existing;
  }

  private async idleLoop(client: ImapFlow) {
    const idlePollMs = Number(process.env.IMAP_IDLE_POLL_MS || DEFAULT_IDLE_POLL_MS);
    while (this.running) {
      try {
        const idlePromise = client
          .idle()
          .then(() => ({ kind: 'idle' as const }))
          .catch((error) => ({ kind: 'error' as const, error }));

        const wakePromise = sleep(jitterMs(idlePollMs, this.jitterPct)).then(() => ({ kind: 'timer' as const }));
        const wake: { kind: 'idle' | 'timer' | 'error'; error?: any } = await Promise.race([idlePromise, wakePromise]);

        if (wake.kind === 'error') {
          throw wake.error;
        }

        if (!this.running) return;
        await this.syncNewMessages(client);
        this.idleFailures = 0;
      } catch (error: any) {
        logger.warn('[IMAP] IDLE loop error', {
          providerId: this.provider.id,
          tenant: this.provider.tenant,
          folder: this.folder,
          message: error?.message || error,
        });
        stateLog('idle_error', {
          providerId: this.provider.id,
          tenant: this.provider.tenant,
          folder: this.folder,
          listenerId: this.listenerId,
          message: error?.message || String(error),
          idleFailures: this.idleFailures + 1,
        });
        this.idleFailures += 1;
        if (this.idleFailures >= 3) {
          stateLog('idle_fallback_to_poll', {
            providerId: this.provider.id,
            tenant: this.provider.tenant,
            folder: this.folder,
            listenerId: this.listenerId,
            pollIntervalMs: Number(process.env.IMAP_POLL_INTERVAL_MS || DEFAULT_POLL_INTERVAL_MS),
          });
          await this.pollLoop(client);
          this.idleFailures = 0;
        } else {
          throw error;
        }
      }
    }
  }

  private async pollLoop(client: ImapFlow) {
    const intervalMs = Number(process.env.IMAP_POLL_INTERVAL_MS || DEFAULT_POLL_INTERVAL_MS);
    while (this.running) {
      await this.syncNewMessages(client);
      await sleep(jitterMs(intervalMs, this.jitterPct));
    }
  }

  async start() {
    this.running = true;
    const startupStaggerMs = Number(process.env.IMAP_STARTUP_STAGGER_MS || DEFAULT_STARTUP_STAGGER_MS);
    if (startupStaggerMs > 0) {
      const delay = Math.floor(Math.random() * startupStaggerMs);
      stateLog('listener_start_stagger', {
        providerId: this.provider.id,
        tenant: this.provider.tenant,
        folder: this.folder,
        listenerId: this.listenerId,
        delayMs: delay,
      });
      await sleep(delay);
    }
    stateLog('folder_listener_start', {
      providerId: this.provider.id,
      tenant: this.provider.tenant,
      folder: this.folder,
      listenerId: this.listenerId,
      workerId: this.workerId,
      credentialGeneration: this.provider.credential_generation,
      host: this.provider.host,
      port: this.provider.port,
      authType: this.provider.auth_type,
      secure: this.provider.secure,
      allowStartTls: this.provider.allow_starttls,
    });
    while (this.running) {
      try {
        this.client = await this.buildClient();
        await this.connectWithTimeout(this.client);
        logger.info('[IMAP] Connected', { providerId: this.provider.id, tenant: this.provider.tenant, folder: this.folder });
        stateLog('connected', {
          providerId: this.provider.id,
          tenant: this.provider.tenant,
          folder: this.folder,
          listenerId: this.listenerId,
        });
        this.connected = true;
        this.client.on('expunge', (seq) => {
          logger.info('[IMAP] Expunge received', { providerId: this.provider.id, tenant: this.provider.tenant, folder: this.folder, seq });
        });
        (this.client as any).on('bye', (message: any) => {
          logger.warn('[IMAP] Server BYE received', { providerId: this.provider.id, tenant: this.provider.tenant, folder: this.folder, message });
          stateLog('server_bye', {
            providerId: this.provider.id,
            tenant: this.provider.tenant,
            folder: this.folder,
            listenerId: this.listenerId,
            message,
          });
        });
        const resolvedFolder = await this.resolveFolderName(this.client);
        if (resolvedFolder !== this.folder) {
          stateLog('folder_resolved', {
            providerId: this.provider.id,
            tenant: this.provider.tenant,
            listenerId: this.listenerId,
            previousFolder: this.folder,
            resolvedFolder,
          });
          this.folder = resolvedFolder;
        }
        const keepaliveEnabled = (process.env.IMAP_SOCKET_KEEPALIVE || 'true') !== 'false';
        if (keepaliveEnabled) {
          const socket = (this.client as any).socket;
          if (socket?.setKeepAlive) {
            socket.setKeepAlive(true, 30000);
          }
        }
        if ((this.client as any).capabilities) {
          await this.persistServerCapabilities((this.client as any).capabilities);
        }
        await this.updateProviderStatus('connected', null);
        // A successful mailbox login is a successful provider source access:
        // reset the consecutive auth-failure counter (same semantics as the
        // queue processor's source-fetch boundary). Best-effort, logged.
        await recordInboundSourceAccessSuccess({
          tenant: this.provider.tenant,
          providerId: this.provider.id,
          source: 'imap-email-service',
        });
        await this.client.mailboxOpen(this.folder, { readOnly: true });
        await this.syncNewMessages(this.client);
        await this.idleLoop(this.client);
      } catch (error: any) {
        this.connected = false;
        recordImapListenerError({ reason: classifyImapListenerErrorReason(error) });
        const errorDetails = normalizeImapError(error);
        logger.error('[IMAP] Folder listener error', {
          providerId: this.provider.id,
          tenant: this.provider.tenant,
          folder: this.folder,
          ...errorDetails,
        });
        stateLog('folder_listener_error', {
          providerId: this.provider.id,
          tenant: this.provider.tenant,
          folder: this.folder,
          listenerId: this.listenerId,
          ...errorDetails,
        });
        await this.updateProviderStatus('error', errorDetails.message || 'IMAP connection error');
        // Source-access auth accounting with the same semantics as the queue
        // processor boundary: only strictly classified terminal credential
        // failures (IMAP protocol auth rejection or OAuth token-endpoint
        // invalid_client/invalid_grant) advance the counter; transient
        // connection errors never count. The raw error is classified — it
        // carries the structured flags/body the classifier reads.
        await recordInboundSourceAuthFailure({
          tenant: this.provider.tenant,
          providerId: this.provider.id,
          providerType: 'imap',
          error,
          source: 'imap-email-service',
        });
        // Honour the pause: once the provider is paused (by this loop crossing
        // the threshold or by any other runtime), stop reconnecting instead of
        // fighting the pause. The periodic provider refresh removes the worker.
        if (await this.isInboundPaused()) {
          stateLog('listener_stop_inbound_paused', {
            providerId: this.provider.id,
            tenant: this.provider.tenant,
            folder: this.folder,
            listenerId: this.listenerId,
          });
          this.running = false;
          break;
        }
        await this.persistFolderState({ last_seen_at: new Date().toISOString() });
        await this.delayWithBackoff();
      } finally {
        this.connected = false;
        if (this.client) {
          try {
            await this.client.logout();
          } catch {
            // ignore
          }
        }
      }
    }
  }

  async stop() {
    this.running = false;
    this.connected = false;
    stateLog('folder_listener_stop', {
      providerId: this.provider.id,
      tenant: this.provider.tenant,
      folder: this.folder,
      listenerId: this.listenerId,
    });
    if (this.client) {
      try {
        await this.client.logout();
      } catch {
        // ignore
      }
    }
    // Do not force provider status to disconnected here.
    // Listeners stop during routine worker restarts and lease handoffs; writing
    // disconnected in those paths causes false UI states.
  }

  private async delayWithBackoff() {
    const baseDelay = Math.min(this.reconnectDelay, DEFAULT_RECONNECT_MAX_MS);
    const backoffJitterPct = clampNumber(
      Number(process.env.IMAP_RECONNECT_JITTER_PCT || 0.5),
      0,
      1
    );
    const minDelay = Math.floor(baseDelay * (1 - backoffJitterPct));
    const delay =
      minDelay >= baseDelay
        ? baseDelay
        : minDelay + Math.floor(Math.random() * Math.max(1, baseDelay - minDelay + 1));
    await sleep(delay);
    this.reconnectDelay = Math.min(this.reconnectDelay * 2, DEFAULT_RECONNECT_MAX_MS);
  }

  private async persistServerCapabilities(capabilities: string[]) {
    const db = await getAdminConnection();
    await tenantDb(db, this.provider.tenant).table('imap_email_provider_config')
      .where({ email_provider_id: this.provider.id })
      .update({
        server_capabilities: capabilities,
        updated_at: db.fn.now(),
      });
  }
}

class ImapProviderWorker {
  private listeners: ImapFolderListener[] = [];
  private running = false;
  private configSignature = '';
  private workerId = uuidv4();

  constructor(private provider: ImapProviderRow) {}

  async start() {
    if (this.running) return;
    this.running = true;
    this.configSignature = JSON.stringify({
      host: this.provider.host,
      port: this.provider.port,
      secure: this.provider.secure,
      allow_starttls: this.provider.allow_starttls,
      auth_type: this.provider.auth_type,
      username: this.provider.username,
      credential_generation: this.provider.credential_generation,
      folder_filters: this.provider.folder_filters,
      max_emails_per_sync: this.provider.max_emails_per_sync,
      oauth_token_url: this.provider.oauth_token_url,
      oauth_credentials_token_url: this.provider.oauth_credentials_token_url,
      oauth_credentials_secret_version: this.provider.oauth_credentials_secret_version,
      oauth_client_id: this.provider.oauth_client_id,
      oauth_client_secret: this.provider.oauth_client_secret,
      refresh_token: this.provider.refresh_token,
      oauth_scopes: this.provider.oauth_scopes,
    });

    const folders = this.provider.folder_filters?.length
      ? this.provider.folder_filters
      : ['INBOX'];

    stateLog('worker_start', {
      providerId: this.provider.id,
      tenant: this.provider.tenant,
      workerId: this.workerId,
      folders,
      host: this.provider.host,
      port: this.provider.port,
      authType: this.provider.auth_type,
      credentialGeneration: this.provider.credential_generation,
    });

    this.listeners = folders.map(folder => new ImapFolderListener(this.provider, folder, this.workerId));
    for (const listener of this.listeners) {
      listener.start();
    }
  }

  async stop() {
    this.running = false;
    stateLog('worker_stop', {
      providerId: this.provider.id,
      tenant: this.provider.tenant,
      workerId: this.workerId,
    });
    for (const listener of this.listeners) {
      await listener.stop();
    }
    this.listeners = [];
  }

  connectedListenerCount(): number {
    return this.listeners.filter((listener) => listener.isConnected()).length;
  }

  needsRestart(nextProvider: ImapProviderRow): boolean {
    const nextSignature = JSON.stringify({
      host: nextProvider.host,
      port: nextProvider.port,
      secure: nextProvider.secure,
      allow_starttls: nextProvider.allow_starttls,
      auth_type: nextProvider.auth_type,
      username: nextProvider.username,
      credential_generation: nextProvider.credential_generation,
      folder_filters: nextProvider.folder_filters,
      max_emails_per_sync: nextProvider.max_emails_per_sync,
      oauth_token_url: nextProvider.oauth_token_url,
      oauth_credentials_token_url: nextProvider.oauth_credentials_token_url,
      oauth_credentials_secret_version: nextProvider.oauth_credentials_secret_version,
      oauth_client_id: nextProvider.oauth_client_id,
      oauth_client_secret: nextProvider.oauth_client_secret,
      refresh_token: nextProvider.refresh_token,
      oauth_scopes: nextProvider.oauth_scopes,
    });
    return nextSignature !== this.configSignature;
  }

  updateProvider(nextProvider: ImapProviderRow) {
    if (this.running || this.listeners.length > 0) {
      throw new Error('Cannot replace an IMAP worker provider while listeners are running');
    }
    this.provider = nextProvider;
  }

  refreshProviderSnapshot(nextProvider: ImapProviderRow) {
    if (this.needsRestart(nextProvider)) {
      throw new Error('Cannot refresh an IMAP worker snapshot across a runtime scope change');
    }
    this.provider.access_token = nextProvider.access_token;
    this.provider.refresh_token = nextProvider.refresh_token;
    this.provider.token_expires_at = nextProvider.token_expires_at;
    for (const listener of this.listeners) {
      listener.updateOAuthCredentials(nextProvider);
    }
  }
}

export class EmailService {
  private workers = new Map<string, ImapProviderWorker>();
  private refreshTimer: NodeJS.Timeout | null = null;
  private heartbeatTimer: NodeJS.Timeout | null = null;
  private instanceId = uuidv4();
  private shuttingDown = false;
  private jitterPct = getTimerJitterPct();

  /** In-process listener stats for the metrics gauges (no I/O). */
  getListenerStats(): { providersLeased: number; activeListeners: number } {
    let activeListeners = 0;
    for (const worker of this.workers.values()) {
      activeListeners += worker.connectedListenerCount();
    }
    return { providersLeased: this.workers.size, activeListeners };
  }

  async start() {
    this.shuttingDown = false;
    stateLog('service_start', {
      instanceId: this.instanceId,
      refreshMs: Number(process.env.IMAP_PROVIDER_REFRESH_MS || DEFAULT_REFRESH_MS),
      leaseTtlMs: Number(process.env.IMAP_LEASE_TTL_MS || DEFAULT_LEASE_TTL_MS),
      maxConnectionsPerTenant: Number(process.env.IMAP_MAX_CONNECTIONS_PER_TENANT || DEFAULT_MAX_CONNECTIONS_PER_TENANT),
      timerJitterPct: this.jitterPct,
    });
    await this.refreshProviders();
    const refreshMs = Number(process.env.IMAP_PROVIDER_REFRESH_MS || DEFAULT_REFRESH_MS);

    const scheduleRefresh = async () => {
      if (this.shuttingDown) return;
      try {
        await this.refreshProviders();
      } catch (error: any) {
        logger.error('[IMAP] Failed to refresh providers', error);
        stateLog('refresh_error', { instanceId: this.instanceId, message: error?.message || String(error) });
      } finally {
        if (this.shuttingDown) return;
        this.refreshTimer = setTimeout(scheduleRefresh, jitterMs(refreshMs, this.jitterPct));
      }
    };

    const scheduleHeartbeat = async () => {
      if (this.shuttingDown) return;
      logger.info('[IMAP] Heartbeat', { activeProviders: this.workers.size });
      stateLog('heartbeat', { instanceId: this.instanceId, activeProviders: this.workers.size });
      if (this.shuttingDown) return;
      this.heartbeatTimer = setTimeout(scheduleHeartbeat, jitterMs(60_000, this.jitterPct));
    };

    this.refreshTimer = setTimeout(scheduleRefresh, jitterMs(refreshMs, this.jitterPct));
    this.heartbeatTimer = setTimeout(scheduleHeartbeat, jitterMs(60_000, this.jitterPct));
  }

  async stop() {
    this.shuttingDown = true;
    if (this.refreshTimer) {
      clearTimeout(this.refreshTimer);
      this.refreshTimer = null;
    }
    if (this.heartbeatTimer) {
      clearTimeout(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    for (const worker of this.workers.values()) {
      await worker.stop();
    }
    this.workers.clear();
    await this.releaseLeases();
  }

  private async refreshProviders() {
    stateLog('refresh_start', { instanceId: this.instanceId, currentWorkers: this.workers.size });
    const db = await getAdminConnection();
    const facade = tenantDb(db, IMAP_PROVIDER_DISCOVERY);
    const providerRoot = facade.unscoped(
      'email_providers as ep',
      'cross-tenant IMAP provider refresh discovery'
    );
    facade.tenantJoin(providerRoot, 'imap_email_provider_config as ic', 'ep.id', 'ic.email_provider_id', {
      rootTenantColumn: 'ep.tenant',
    });

    const rows = await providerRoot
      .where('ep.provider_type', 'imap')
      .andWhere('ep.is_active', true)
      // Ingestion-paused providers (e.g. the automatic auth-failure pause) must
      // not be polled or connected to: IMAP has no Graph/Gmail subscription to
      // tear down, so this discovery gate IS the pause enforcement for IMAP.
      // Existing workers are stopped within one refresh cycle via the
      // active-id set below, and the auth-pause recovery path re-arms the
      // cursors before the pause clears so the fresh worker rescans the
      // paused interval.
      .whereNull('ep.inbound_paused_at')
      .select(
        'ep.id',
        'ep.tenant',
        'ep.provider_name',
        'ep.mailbox',
        'ep.is_active',
        'ep.status',
        'ep.error_message',
        'ep.last_sync_at',
        'ic.host',
        'ic.port',
        'ic.secure',
        'ic.allow_starttls',
        'ic.auth_type',
        'ic.username',
        'ic.credential_generation',
        'ic.auto_process_emails',
        'ic.max_emails_per_sync',
        'ic.folder_filters',
        'ic.oauth_authorize_url',
        'ic.oauth_token_url',
        'ic.oauth_credentials_token_url',
        'ic.oauth_credentials_secret_version',
        'ic.oauth_client_id',
        'ic.oauth_client_secret',
        'ic.oauth_scopes',
        'ic.access_token',
        'ic.refresh_token',
        'ic.token_expires_at',
        'ic.uid_validity',
        'ic.last_uid',
        'ic.last_seen_at',
        'ic.last_sync_at as last_sync_at_cfg',
        'ic.last_error',
        'ic.folder_state',
        'ic.last_processed_message_id',
        'ic.server_capabilities',
        'ic.lease_owner',
        'ic.lease_expires_at',
        'ic.connection_timeout_ms',
        'ic.socket_keepalive'
      );

    stateLog('refresh_loaded', {
      instanceId: this.instanceId,
      candidates: rows.length,
      tenants: Array.from(new Set((rows as any[]).map((r) => r.tenant))).length,
    });

    const activeIds = new Set(rows.map((row: any) => row.id));
    const tenantCounts = new Map<string, number>();

    for (const [providerId, worker] of this.workers.entries()) {
      if (!activeIds.has(providerId)) {
        stateLog('worker_remove_inactive', { instanceId: this.instanceId, providerId });
        await worker.stop();
        this.workers.delete(providerId);
      }
    }

    for (const [providerId] of this.workers.entries()) {
      const row = (rows as any[]).find((entry) => entry.id === providerId);
      if (row) {
        tenantCounts.set(row.tenant, (tenantCounts.get(row.tenant) || 0) + 1);
      }
    }

    for (const row of rows as unknown as ImapProviderRow[]) {
      if (typeof row.folder_filters === 'string') {
        try {
          row.folder_filters = JSON.parse(row.folder_filters as any) || [];
        } catch {
          row.folder_filters = [];
        }
      } else {
        row.folder_filters = row.folder_filters || [];
      }
      if (typeof row.folder_state === 'string') {
        try {
          row.folder_state = JSON.parse(row.folder_state as any);
        } catch {
          row.folder_state = {};
        }
      }

      const maxConnectionsPerTenant = Number(process.env.IMAP_MAX_CONNECTIONS_PER_TENANT || DEFAULT_MAX_CONNECTIONS_PER_TENANT);
      const currentCount = tenantCounts.get(row.tenant) || 0;
      if (currentCount >= maxConnectionsPerTenant) {
        stateLog('provider_skipped_tenant_cap', {
          instanceId: this.instanceId,
          providerId: row.id,
          tenant: row.tenant,
          currentCount,
          maxConnectionsPerTenant,
        });
        continue;
      }

      const existing = this.workers.get(row.id);
      if (!existing) {
        const leaseAcquired = await this.acquireLease(row.id, row.tenant);
        if (!leaseAcquired) {
          stateLog('provider_skipped_lease', {
            instanceId: this.instanceId,
            providerId: row.id,
            tenant: row.tenant,
          });
          continue;
        }
        const worker = new ImapProviderWorker(row);
        this.workers.set(row.id, worker);
        tenantCounts.set(row.tenant, currentCount + 1);
        stateLog('worker_created', {
          instanceId: this.instanceId,
          providerId: row.id,
          tenant: row.tenant,
        });
        await worker.start();
      } else if (existing.needsRestart(row)) {
        stateLog('worker_restart', { instanceId: this.instanceId, providerId: row.id, tenant: row.tenant });
        await existing.stop();
        existing.updateProvider(row);
        const renewed = await this.renewLease(row.id, row.tenant);
        if (!renewed) {
          stateLog('lease_lost_on_restart', { instanceId: this.instanceId, providerId: row.id, tenant: row.tenant });
          this.workers.delete(row.id);
          continue;
        }
        await existing.start();
      } else {
        const renewed = await this.renewLease(row.id, row.tenant);
        if (!renewed) {
          stateLog('lease_lost', { instanceId: this.instanceId, providerId: row.id, tenant: row.tenant });
          await existing.stop();
          this.workers.delete(row.id);
          continue;
        }
        // Tokens may be replaced by OAuth reconnect without changing the
        // destination generation. Keep the polling cycle alive while updating
        // the worker and every listener's snapshot for its next client.
        existing.refreshProviderSnapshot(row);
      }
    }

    stateLog('refresh_end', { instanceId: this.instanceId, activeWorkers: this.workers.size });
  }

  private async acquireLease(providerId: string, tenant: string): Promise<boolean> {
    const db = await getAdminConnection();
    const now = new Date();
    const expiresAt = new Date(now.getTime() + Number(process.env.IMAP_LEASE_TTL_MS || DEFAULT_LEASE_TTL_MS));
    const updated = await tenantDb(db, tenant).table('imap_email_provider_config')
      .where({ email_provider_id: providerId })
      .andWhere(function (this: any) {
        this.whereNull('lease_expires_at').orWhere('lease_expires_at', '<', now.toISOString());
      })
      .update({
        lease_owner: this.instanceId,
        lease_expires_at: expiresAt.toISOString(),
        updated_at: db.fn.now(),
      });
    stateLog('lease_acquire', {
      instanceId: this.instanceId,
      providerId,
      tenant,
      acquired: updated > 0,
      expiresAt: expiresAt.toISOString(),
    });
    return updated > 0;
  }

  private async renewLease(providerId: string, tenant: string): Promise<boolean> {
    const db = await getAdminConnection();
    const expiresAt = new Date(Date.now() + Number(process.env.IMAP_LEASE_TTL_MS || DEFAULT_LEASE_TTL_MS));
    const updated = await tenantDb(db, tenant).table('imap_email_provider_config')
      .where({ email_provider_id: providerId, lease_owner: this.instanceId })
      .update({
        lease_expires_at: expiresAt.toISOString(),
        updated_at: db.fn.now(),
      });
    if (updated === 0) {
      stateLog('lease_renew_failed', { instanceId: this.instanceId, providerId, tenant });
      return false;
    }
    return true;
  }

  private async releaseLeases() {
    const db = await getAdminConnection();
    const updated = await tenantDb(db, IMAP_PROVIDER_DISCOVERY).unscoped(
      'imap_email_provider_config',
      'cross-tenant IMAP lease release for worker instance shutdown'
    )
      .where({ lease_owner: this.instanceId })
      .update({
        lease_owner: null,
        lease_expires_at: null,
        updated_at: db.fn.now(),
      });
    stateLog('lease_release_all', { instanceId: this.instanceId, released: updated });
  }
}
