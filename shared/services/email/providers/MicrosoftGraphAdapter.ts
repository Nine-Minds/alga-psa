import { buildProviderHeaderBag } from '../../../lib/email/inboundHeaderBag';
import { buildSenderAuthEvidence } from '../../../lib/email/senderAuthVerification';
import { microsoftReceiverAuthservIds } from '../../../lib/email/trustedAuthservIds';
import { resolveMicrosoftOAuthAuthority } from '../microsoftAuthority';
import axios, { AxiosInstance, AxiosResponse } from 'axios';
import { randomBytes, randomUUID } from 'crypto';
import { BaseEmailAdapter, type AdapterConnectionTestResult } from './base/BaseEmailAdapter';
import { EmailMessageDetails, EmailProviderConfig } from '../../../interfaces/inbound-email.interfaces';
import type {
  Microsoft365DiagnosticsOptions,
  Microsoft365DiagnosticsReport,
} from '../../../interfaces/microsoft365-diagnostics.interfaces';
import type { DiagnosticsHttpMeta } from '@alga-psa/types';
import {
  assembleDiagnosticsReport,
  runDiagnosticsSteps,
  type DiagnosticsStepDefinition,
} from '../../diagnostics/runner';
import {
  classifyGraphFailure as classifyGraphFailureShared,
  extractGraphBodyCorrelationIds,
  extractGraphIds as extractGraphIdsShared,
  toDiagnosticsErrorMeta,
  type GraphFailure,
} from '../../diagnostics/graphFailure';
import {
  MICROSOFT_OAUTH_FAILURE_ERROR_CODES,
  classifySafeMicrosoftOAuthFailure,
  formatMicrosoftOAuthFailureForMailboxFlow,
  toSafeMicrosoftOAuthFailure,
} from '../microsoftOAuthErrors';
import { deriveReplyIdentity } from '../inboundEmailMimeHelpers';
import { mapInboundRecommendations } from '../microsoftGraphDiagnostics';
import { repairUtf8Mojibake } from '../inboundEmailMimeHelpers';
import { getSecretProviderInstance } from '../../../core/secretProvider';
import { resolveDeploymentCapabilities } from '../../../core/deploymentProfile';
import { getAdminConnection } from '../../../db/admin';
import { tenantDb } from '@alga-psa/db';
import { getEmailWebhookBaseUrl } from '../webhookBaseUrl';
import {
  getMicrosoftGraphBaseUrl,
  getMicrosoftTokenUrl,
} from '../microsoftGraphEndpoints';

export type MicrosoftSubscriptionErrorKind = 'validation' | 'authentication' | 'other';

function getAccessTokenTenantId(accessToken: string | undefined): string | undefined {
  try {
    const payload = accessToken?.split('.')[1];
    if (!payload) return undefined;
    const claims = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    return typeof claims?.tid === 'string' && claims.tid.trim()
      ? claims.tid.trim()
      : undefined;
  } catch {
    return undefined;
  }
}

const MICROSOFT_WELL_KNOWN_FOLDERS: Record<string, string> = {
  inbox: 'inbox', archive: 'archive', drafts: 'drafts', deleteditems: 'deleteditems',
  junkemail: 'junkemail', sentitems: 'sentitems', outbox: 'outbox',
  conversationhistory: 'conversationhistory', clutter: 'clutter', conflicts: 'conflicts',
  localfailures: 'localfailures', serverfailures: 'serverfailures', syncissues: 'syncissues',
};

/** Label returned when folder resolution gives up and watches Inbox instead. */
const MICROSOFT_INBOX_FALLBACK_LABEL = 'Inbox (well-known)';

/** Outlook rules write nested folders as `Inbox\Sub`; the UI suggests `Inbox/Sub`. */
const MICROSOFT_FOLDER_PATH_SEPARATOR = /[\\/]+/;

function splitFolderPathSegments(folder: string): string[] {
  return folder
    .split(MICROSOFT_FOLDER_PATH_SEPARATOR)
    .map((segment) => segment.trim())
    .filter((segment) => segment.length > 0);
}

export class MicrosoftFolderRootAccessError extends Error {
  constructor(folder: string) {
    super(`Custom folder '${folder}' cannot be resolved without root mailbox access. Choose Inbox or grant Full Access.`);
    this.name = 'MicrosoftFolderRootAccessError';
  }
}

export class MicrosoftSubscriptionError extends Error {
  constructor(
    message: string,
    public readonly kind: MicrosoftSubscriptionErrorKind,
    public readonly status?: number,
    public readonly code?: string,
    options?: { cause?: unknown }
  ) {
    super(message, options);
    this.name = 'MicrosoftSubscriptionError';
  }
}

/**
 * Receives a record of Graph subscription mutations performed by the adapter.
 * The OAuth callback wires this into a compensation ledger so that a failed
 * webhook setup can delete subscriptions it created and can avoid resurrecting
 * a subscription id that no longer exists in Graph.
 */
export interface MicrosoftGraphWebhookLifecycleObserver {
  onSubscriptionDeleted(subscriptionId: string): void;
  onSubscriptionCreated(subscriptionId: string): void;
}

export interface MicrosoftWebhookInitializationResult {
  success: boolean;
  subscriptionId?: string;
  error?: string;
  errorKind?: MicrosoftSubscriptionErrorKind;
}

export interface MicrosoftGraphSendMailResult {
  requestId?: string;
  clientRequestId?: string;
}

// Graph caps Outlook message subscriptions at 4,230 minutes; keep a safe 60-hour window.
const MICROSOFT_MESSAGE_SUBSCRIPTION_EXPIRATION_MS = 60 * 60 * 60 * 1000;
const ORPHAN_EXPIRATION_GRACE_MS = 5 * 60 * 1000;

export interface MicrosoftGraphAdapterOptions {
  /** Keep refreshed credentials in memory without writing them to provider storage. */
  persistRefreshedCredentials?: boolean;
}

export type MicrosoftGraphSendMailPayload =
  | { kind: 'json'; message: Record<string, unknown>; fromAddress?: string }
  | { kind: 'mime'; content: string; fromAddress?: string };

/** Marks a request config that already spent its one refresh-and-replay. */
const TOKEN_RECOVERY_ATTEMPTED = '__algaTokenRecoveryAttempted';

const SUBSCRIPTION_VALIDATION_MESSAGE_PATTERNS = [
  'could not be resolved',
  'name resolution',
  'no such host',
  'dns',
  'unable to connect',
  'connection refused',
  'connection attempt failed',
  'connection was closed',
  'ssl',
  'tls',
  'certificate',
  'trust relationship',
  'not reachable',
  'unreachable',
  'timed out',
  'timeout',
  'must use https',
  'scheme',
  'private ip',
  'loopback',
  'localhost',
] as const;

export function classifySubscriptionError(error: any): MicrosoftSubscriptionErrorKind {
  const httpStatus = error?.response?.status;
  const status = httpStatus ?? error?.status;
  const code = String(error?.response?.data?.error?.code ?? error?.code ?? '');
  const message = String(
    error?.response?.data?.error?.message ?? error?.message ?? error ?? ''
  ).toLowerCase();

  if (status === 401 || status === 403 || code === 'ErrorAccessDenied') {
    return 'authentication';
  }

  if ((typeof status === 'number' && status >= 500) || code === 'ErrorInvalidParameter') {
    return 'other';
  }

  if (
    code === 'ValidationError' ||
    code === 'ECONNABORTED' ||
    (httpStatus === 400 && code === 'InvalidRequest') ||
    message.includes('validation') ||
    message.includes('notification url') ||
    message.includes('notificationurl') ||
    message.includes('validation token') ||
    (message.includes('endpoint') && message.includes('respond')) ||
    SUBSCRIPTION_VALIDATION_MESSAGE_PATTERNS.some((pattern) => message.includes(pattern))
  ) {
    return 'validation';
  }

  return 'other';
}

/**
 * Microsoft Graph API adapter for email processing
 * Handles OAuth authentication, webhook subscriptions, and message retrieval
 */
export class MicrosoftGraphAdapter extends BaseEmailAdapter {
  private httpClient: AxiosInstance;
  private baseUrl = getMicrosoftGraphBaseUrl();
  private authenticatedUserEmail: string | undefined; // Email of the user who authorized the app
  private webhookLifecycle: MicrosoftGraphWebhookLifecycleObserver | undefined;
  private readonly persistRefreshedCredentials: boolean;

  constructor(config: EmailProviderConfig, options: MicrosoftGraphAdapterOptions = {}) {
    super(config);
    this.persistRefreshedCredentials = options.persistRefreshedCredentials !== false;

    // Create axios instance with default headers
    this.httpClient = axios.create({
      baseURL: this.baseUrl,
      headers: {
        'Content-Type': 'application/json',
      },
      timeout: 30000,
    });

    // Add request interceptor to include auth token
    this.httpClient.interceptors.request.use(async (config) => {
      await this.ensureValidToken();
      if (this.accessToken) {
        config.headers.Authorization = `Bearer ${this.accessToken}`;
      }
      return config;
    });

    // Graph can reject a bearer the stored expiry still calls live: the token
    // was revoked, or another process refreshed first and rotated it. One
    // refresh and one replay per request recovers that on every call the
    // adapter makes, connect's /me probe included, instead of only on sendMail.
    this.httpClient.interceptors.response.use(undefined, async (error: any) => {
      const request = error?.config;
      if (error?.response?.status !== 401 || !request || request[TOKEN_RECOVERY_ATTEMPTED]) throw error;
      request[TOKEN_RECOVERY_ATTEMPTED] = true;
      await this.refreshAccessTokenOnce();
      return this.httpClient.request(request);
    });
  }

  private tokenRefresh: Promise<void> | null = null;

  /**
   * Parallel requests that all find the token dead share one refresh. The
   * token endpoint rotates refresh tokens, so a second concurrent refresh
   * would replay a refresh token that the first one already consumed.
   */
  private refreshAccessTokenOnce(): Promise<void> {
    this.tokenRefresh ??= this.refreshAccessToken().finally(() => {
      this.tokenRefresh = null;
    });
    return this.tokenRefresh;
  }

  protected async ensureValidToken(): Promise<void> {
    if (!this.accessToken) await this.loadCredentials();
    if (this.isTokenExpired()) await this.refreshAccessTokenOnce();
  }

  /**
   * Register an observer for Graph subscription mutations so the OAuth
   * callback can compensate (delete) any subscription created by a setup that
   * subsequently fails.
   */
  attachWebhookLifecycle(observer: MicrosoftGraphWebhookLifecycleObserver): void {
    this.webhookLifecycle = observer;
  }

  /**
   * Returns true only when the authenticated user's email has been loaded from
   * /me and differs case-insensitively from the configured mailbox.
   */
  isSharedOrDelegatedMailbox(): boolean {
    const configuredMailbox = (this.config.mailbox || '').trim().toLowerCase();
    const authenticatedEmail = (this.authenticatedUserEmail || '').trim().toLowerCase();
    return Boolean(configuredMailbox && authenticatedEmail && configuredMailbox !== authenticatedEmail);
  }

  /**
   * Build Microsoft Graph base path for the configured mailbox.
   * Auto-detects whether to use /me or /users/{mailbox} based on:
   * - If configured mailbox matches the authenticated user → use /me (personal account, no admin consent needed)
   * - If configured mailbox differs → use /users/{mailbox} (shared/delegated mailbox)
   */
  private getMailboxBasePath(): string {
    const configuredMailbox = (this.config.mailbox || '').trim();

    // If no mailbox configured, use current user (/me)
    if (!configuredMailbox) {
      return '/me';
    }

    // If we have the authenticated user's email, compare it with the configured mailbox
    if (this.authenticatedUserEmail) {
      // Normalize emails for comparison (case-insensitive)
      const normalizedConfigured = configuredMailbox.toLowerCase();
      const normalizedAuthenticated = this.authenticatedUserEmail.trim().toLowerCase();

      // If they match, this is the authenticated user's personal mailbox → use /me
      if (normalizedConfigured === normalizedAuthenticated) {
        this.log('info', 'Using /me path for personal mailbox', {
          authenticatedUser: normalizedAuthenticated,
          configuredMailbox: normalizedConfigured
        });
        return '/me';
      }

      // Otherwise, it's a shared or delegated mailbox → use /users/{mailbox}
      this.log('info', 'Using /users/{mailbox} path for shared/delegated mailbox', {
        authenticatedUser: normalizedAuthenticated,
        configuredMailbox: normalizedConfigured
      });
      return `/users/${encodeURIComponent(configuredMailbox)}`;
    }

    // Fallback: if we haven't fetched authenticated user email yet, assume /users/{mailbox}
    // This will be corrected once loadAuthenticatedUserEmail() is called
    this.log('warn', 'Authenticated user email not yet loaded; using /users/{mailbox} path');
    return `/users/${encodeURIComponent(configuredMailbox)}`;
  }

  /**
   * Resolve a folder resource path for subscriptions and message retrieval.
   */
  private async buildFolderResourcePath(desiredFolder: string): Promise<{ resource: string; resolvedFolder: string }> {
    const mailboxBase = this.getMailboxBasePath();
    const fallbackResult = {
      resource: `${mailboxBase}/mailFolders/inbox/messages`,
      resolvedFolder: MICROSOFT_INBOX_FALLBACK_LABEL,
    };

    const requested = (desiredFolder || 'Inbox').trim();
    if (!requested) {
      return fallbackResult;
    }

    // Prefer Graph "well-known folder names" (path segment) over display names.
    // This avoids issues where default folders are localized or not resolved by display name.
    const normalizedKey = requested.toLowerCase().replace(/\s+/g, '');
    if (MICROSOFT_WELL_KNOWN_FOLDERS[normalizedKey]) {
      return {
        resource: `${mailboxBase}/mailFolders/${MICROSOFT_WELL_KNOWN_FOLDERS[normalizedKey]}/messages`,
        resolvedFolder: `${requested} (well-known)`,
      };
    }

    try {
      const resolved = await this.resolveFolderPath(requested);
      if (resolved) {
        return {
          resource: `${mailboxBase}/mailFolders/${encodeURIComponent(resolved.id)}/messages`,
          resolvedFolder: resolved.resolvedFolder,
        };
      }
      this.log('warn', `Folder '${requested}' not found; defaulting subscription to Inbox`);
    } catch (error: any) {
      if (error instanceof MicrosoftFolderRootAccessError) throw error;
      this.log('warn', `Failed to resolve folder '${requested}'; defaulting to Inbox`, error?.message || error);
    }

    return fallbackResult;
  }

  /**
   * Resolve a folder filter — a single folder or a nested path such as
   * `Inbox\AlgaInbox` (how Outlook rules write it) or `Inbox/AlgaInbox` — to a
   * concrete Graph folder id.
   *
   * Graph treats an encoded separator as a URL segment break, so a nested
   * filter can never be fetched as one `/mailFolders/{name}` lookup: the first
   * segment resolves as a well-known name, an id, or a top-level display name,
   * and every later segment is matched by display name under `/childFolders`.
   * Returns null (with a warn) when a segment has no match.
   */
  private async resolveFolderPath(folder: string): Promise<{ id: string; resolvedFolder: string } | null> {
    const mailboxBase = this.getMailboxBasePath();
    const segments = splitFolderPathSegments(folder);
    if (!segments.length) return null;

    const [first, ...children] = segments;
    const resolvedNames: string[] = [];
    let parentId: string;

    const wellKnown = MICROSOFT_WELL_KNOWN_FOLDERS[first.toLowerCase().replace(/\s+/g, '')];
    if (wellKnown) {
      // Well-known names are valid id segments in Graph, so children can be
      // walked without the root enumeration a display-name lookup requires.
      parentId = wellKnown;
      resolvedNames.push(first);
    } else {
      const root = await this.resolveTopLevelFolder(mailboxBase, first);
      if (!root) {
        this.log('warn', `Folder '${first}' not found in the mailbox root while resolving '${folder}'`);
        return null;
      }
      parentId = root.id;
      resolvedNames.push(root.displayName);
    }

    for (const segment of children) {
      const child = await this.findChildFolder(mailboxBase, parentId, segment);
      if (!child) {
        this.log('warn', `Nested folder '${segment}' not found under '${resolvedNames.join('/')}' while resolving '${folder}'`);
        return null;
      }
      parentId = child.id;
      resolvedNames.push(child.displayName);
    }

    return { id: parentId, resolvedFolder: resolvedNames.join('/') };
  }

  /** Resolve a top-level folder by id or display name. */
  private async resolveTopLevelFolder(
    mailboxBase: string,
    requested: string,
  ): Promise<{ id: string; displayName: string } | null> {
    // Resolve exact ids or path names before attempting enumeration, which
    // requires broader mailbox rights than reading the delegated folder.
    try {
      const direct = await this.httpClient.get(`${mailboxBase}/mailFolders/${encodeURIComponent(requested)}`, {
        params: { $select: 'id,displayName' },
      });
      if (direct.data?.id) {
        return { id: String(direct.data.id), displayName: direct.data.displayName || requested };
      }
    } catch (error: any) {
      // Fall through to root enumeration for display names.
      if (!this.isFolderIdProbeMiss(error)) throw error;
    }

    let list;
    try {
      list = await this.httpClient.get(`${mailboxBase}/mailFolders`, { params: { $select: 'id,displayName' } });
    } catch (error: any) {
      const failure = this.classifyGraphFailure(error);
      if (failure.status === 403 || failure.status === 404) {
        throw new MicrosoftFolderRootAccessError(requested);
      }
      throw error;
    }
    const match = (list.data?.value || []).find(
      (f: any) =>
        String(f.id) === requested || String(f.displayName || '').toLowerCase() === requested.toLowerCase(),
    );
    return match?.id ? { id: String(match.id), displayName: match.displayName || requested } : null;
  }

  /**
   * Decide whether a failed direct `/mailFolders/{name}` GET was just a missed
   * id probe. Graph parses that segment as an id, so every user-typed display
   * name fails: 400 `ErrorInvalidIdMalformed` for a bare name like
   * `AlgaInbox`, 400 "Resource not found for the segment" when a separator
   * survives encoding, 404 for an id-shaped miss. Those are misses to resolve
   * past. 401/429/5xx are real failures resolution cannot fix, so they surface;
   * 403 still falls through so root enumeration can raise the curated
   * MicrosoftFolderRootAccessError.
   */
  private isFolderIdProbeMiss(error: any): boolean {
    const status = this.classifyGraphFailure(error).status;
    if (typeof status !== 'number') return true;
    return status !== 401 && status !== 429 && status < 500;
  }

  /** Find a child folder of `parentId` by display name (or id), paging Graph. */
  private async findChildFolder(
    mailboxBase: string,
    parentId: string,
    segment: string,
  ): Promise<{ id: string; displayName: string } | null> {
    let url: string | null = `${mailboxBase}/mailFolders/${encodeURIComponent(parentId)}/childFolders`;
    let params: Record<string, string | number> | undefined = { $select: 'id,displayName', $top: 100 };

    while (url) {
      const response: AxiosResponse<{
        value?: Array<{ id?: string; displayName?: string }>;
        '@odata.nextLink'?: string;
      }> = await this.httpClient.get(url, { params });
      params = undefined;
      const match = (response.data?.value || []).find(
        (folder) =>
          String(folder.id) === segment ||
          String(folder.displayName || '').toLowerCase() === segment.toLowerCase(),
      );
      if (match?.id) return { id: String(match.id), displayName: match.displayName || segment };
      url = response.data?.['@odata.nextLink'] || null;
    }
    return null;
  }

  /**
   * Load stored credentials from the secret provider
   */
  protected async loadCredentials(): Promise<void> {
    try {
      const vendorConfig = this.config.provider_config || {};

      // Preferred: load from DB-backed provider_config (parity with Gmail)
      if (vendorConfig.access_token && vendorConfig.refresh_token) {
        this.accessToken = vendorConfig.access_token;
        this.refreshToken = vendorConfig.refresh_token;
        this.tokenExpiresAt = vendorConfig.token_expires_at
          ? new Date(vendorConfig.token_expires_at)
          : undefined;
        this.log('info', 'Loaded Microsoft OAuth credentials from provider configuration');
        return;
      }

      // Temporary fallback: read from tenant secret storage (read-only)
      try {
        const secretProvider = await getSecretProviderInstance();
        const secret = await secretProvider.getTenantSecret(
          this.config.tenant,
          'email_provider_credentials'
        );
        if (secret) {
          const allCredentials = JSON.parse(secret);
          const credentials = allCredentials[this.config.id];
          if (credentials && credentials.provider === 'microsoft') {
            this.accessToken = credentials.accessToken;
            this.refreshToken = credentials.refreshToken;
            this.tokenExpiresAt = credentials.accessTokenExpiresAt
              ? new Date(credentials.accessTokenExpiresAt)
              : undefined;
            this.log('info', 'Loaded Microsoft OAuth credentials from secrets (fallback)');
            return;
          }
        }
      } catch (e) {
        this.log('warn', 'Failed to read credentials from secrets provider (fallback).');
      }

      throw new Error('Microsoft OAuth tokens not found. Please complete authorization.');
    } catch (error) {
      throw this.handleError(error, 'loadCredentials');
    }
  }

  /**
   * Fetch the authenticated user's email address from /me endpoint
   * This is used to auto-detect whether the configured mailbox is a personal account
   * or a shared/delegated mailbox
   */
  private async loadAuthenticatedUserEmail(): Promise<void> {
    try {
      // Query /me endpoint to get the authenticated user's principal email
      const response = await this.httpClient.get('/me', {
        params: {
          $select: 'userPrincipalName,mail'
        }
      });

      // Prefer userPrincipalName (common format), fallback to mail field
      this.authenticatedUserEmail = response.data.userPrincipalName || response.data.mail;

      if (this.authenticatedUserEmail) {
        this.log('info', 'Loaded authenticated user email for mailbox detection', {
          email: this.authenticatedUserEmail
        });
      } else {
        this.log('warn', 'Could not determine authenticated user email from /me endpoint');
      }
    } catch (error: any) {
      // Non-fatal error: log but don't throw
      // The adapter will still work, it will just default to /users/{mailbox} path
      const failure = this.classifyGraphFailure(error);
      this.log('warn', 'Failed to load authenticated user email', {
        status: failure.status,
        code: failure.code,
        requestId: failure.requestId,
      });
    }
  }

  /**
   * Refresh the access token using Microsoft OAuth
   */
  protected async refreshAccessToken(): Promise<void> {
    try {
      if (!this.refreshToken) {
        throw new Error('No refresh token available');
      }

      const vendorConfig = this.config.provider_config || {};

      // Runtime config builders resolve the Email-bound profile and enforce the
      // issuing-client pin before constructing the adapter. Keep the legacy
      // fallbacks for callers that have not yet migrated to the builder.
      let clientId = vendorConfig.resolved_client_id || vendorConfig.client_id || process.env.MICROSOFT_CLIENT_ID;
      let clientSecret = vendorConfig.resolved_client_secret || vendorConfig.client_secret || process.env.MICROSOFT_CLIENT_SECRET;

      if (!clientId || !clientSecret) {
        const secretProvider = await getSecretProviderInstance();
        clientId = clientId || (await secretProvider.getTenantSecret(this.config.tenant, 'microsoft_client_id'));
        clientSecret = clientSecret || (await secretProvider.getTenantSecret(this.config.tenant, 'microsoft_client_secret'));
      }

      if (!clientId || !clientSecret) {
        throw new Error('Microsoft OAuth credentials not configured');
      }

      const vendorTenantId = vendorConfig.resolved_tenant_id || vendorConfig.tenant_id || vendorConfig.tenantId;

      // The authority must match the one the refresh token was issued under, so
      // the issuer kind decides (see microsoftAuthority.ts): platform-managed ->
      // common; tenant-owned -> the profile's directory ID. Config built by
      // buildMicrosoftEmailProviderConfig carries `resolved_issuer_kind`;
      // callers that have not migrated fall back to the deployment capability.
      const issuerKind =
        vendorConfig.resolved_issuer_kind ??
        (resolveDeploymentCapabilities().microsoftOAuth.sharedApp ? 'platform-managed' : 'tenant-owned');
      let profileTenantId: string | undefined;
      if (issuerKind === 'tenant-owned') {
        // Only values that belong to this mailbox's own app. The deployment-wide
        // MICROSOFT_TENANT_ID (env or app secret) is the hosting tenant, never a
        // tenant-owned app's directory, so it is deliberately not consulted.
        profileTenantId = vendorTenantId || getAccessTokenTenantId(this.accessToken) || undefined;
        if (!profileTenantId) {
          try {
            const secretProvider = await getSecretProviderInstance();
            profileTenantId = (await secretProvider.getTenantSecret(this.config.tenant, 'microsoft_tenant_id')) || undefined;
          } catch {
            profileTenantId = undefined;
          }
        }
      }
      const tenantAuthority = resolveMicrosoftOAuthAuthority({ issuerKind, profileTenantId });

      const tokenUrl = getMicrosoftTokenUrl(tenantAuthority);
      const params = new URLSearchParams({
        client_id: clientId,
        client_secret: clientSecret,
        refresh_token: this.refreshToken,
        grant_type: 'refresh_token',
      });

      const response = await axios.post(tokenUrl, params.toString(), {
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      });

      const { access_token, refresh_token, expires_in } = response.data;

      this.accessToken = access_token;
      if (refresh_token) {
        this.refreshToken = refresh_token;
      }

      // Calculate expiry with 5-minute buffer
      const expiryTime = new Date(Date.now() + (Number(expires_in || 3600) - 300) * 1000);
      this.tokenExpiresAt = expiryTime;

      if (!this.persistRefreshedCredentials) return;

      // Update stored credentials (DB + in-memory config)
      await this.updateStoredCredentials();

      this.log('info', 'Access token refreshed successfully');
    } catch (error) {
      // Microsoft's token endpoint answers with an OAuth body (error /
      // error_codes / error_description), not a Graph error, so classify that
      // first. Only safe fields are carried; never the axios config/body.
      const safeFailure = toSafeMicrosoftOAuthFailure(error);
      const failureKind = classifySafeMicrosoftOAuthFailure(safeFailure);
      if (failureKind) {
        const wrapped = new Error(formatMicrosoftOAuthFailureForMailboxFlow(failureKind));
        Object.assign(wrapped, {
          status: safeFailure.status,
          code: MICROSOFT_OAUTH_FAILURE_ERROR_CODES[failureKind],
          microsoftOAuthFailureKind: failureKind,
          microsoftOAuthFailure: safeFailure,
        });
        throw wrapped;
      }
      throw this.toSanitizedGraphError(error, 'refreshAccessToken');
    }
  }

  /**
   * Update stored credentials with new tokens
   */
  private async updateStoredCredentials(): Promise<void> {
    try {
      // Update in-memory provider_config
      if (!this.config.provider_config) this.config.provider_config = {};
      this.config.provider_config.access_token = this.accessToken;
      this.config.provider_config.refresh_token = this.refreshToken;
      this.config.provider_config.token_expires_at = this.tokenExpiresAt?.toISOString();

      // Persist to DB (parity with Gmail)
      try {
        const knex = await getAdminConnection();
        await tenantDb(knex, this.config.tenant).table('microsoft_email_provider_config')
          .where('email_provider_id', this.config.id)
          .update({
            access_token: this.accessToken,
            refresh_token: this.refreshToken,
            token_expires_at: this.tokenExpiresAt?.toISOString(),
            updated_at: new Date().toISOString(),
          });
        this.log('info', 'Persisted refreshed Microsoft OAuth tokens to database');
      } catch (dbErr: any) {
        this.log('error', `Failed to persist Microsoft credentials to DB: ${dbErr?.message}`);
      }
    } catch (error) {
      this.log('warn', 'Failed to update stored credentials', error);
      throw error;
    }
  }

  /**
   * Connect to Microsoft Graph API
   */
  async connect(): Promise<void> {
    try {
      await this.loadCredentials();
      // Load authenticated user email for mailbox path auto-detection
      await this.loadAuthenticatedUserEmail();
      const connection = await this.testConnection();
      if (!connection.success) {
        // Preserve structured failure metadata (status, code, responseBody)
        // so callers can classify terminal OAuth errors instead of parsing
        // the human-readable message.
        const failure = new Error(connection.error || 'Microsoft Graph connection test failed');
        Object.assign(failure, {
          status: (connection as any).status,
          code: (connection as any).code,
          responseBody: (connection as any).responseBody,
        });
        throw failure;
      }
      this.log('info', 'Connected to Microsoft Graph API successfully');
    } catch (error) {
      throw this.handleError(error, 'connect');
    }
  }

  /** Proactively load and refresh credentials when they are near expiry. */
  async ensureTokenHealthy(bufferMinutes = 30): Promise<void> {
    if (!this.accessToken) await this.loadCredentials();
    if (this.isTokenExpired(bufferMinutes)) await this.refreshAccessTokenOnce();
  }

  /**
   * Send an already-mapped Graph message as the configured mailbox. The
   * adapter owns token refresh/persistence, so outbound email uses the same
   * OAuth lifecycle as inbound polling and webhook processing.
   */
  async sendMail(payload: MicrosoftGraphSendMailPayload, options?: { singleAttempt: boolean }): Promise<MicrosoftGraphSendMailResult> {
    const mailbox = (this.config.mailbox || '').trim();
    if (!mailbox) {
      throw new Error('Microsoft sending mailbox is not configured');
    }

    const requestedFrom = payload.fromAddress?.trim();
    const endpointBase = requestedFrom && requestedFrom.toLowerCase() !== mailbox.toLowerCase()
      ? `/users/${encodeURIComponent(requestedFrom)}`
      : this.getMailboxBasePath();
    const endpoint = `${endpointBase}/sendMail`;
    const requestOptions = options?.singleAttempt
      ? { maxRedirects: 0, [TOKEN_RECOVERY_ATTEMPTED]: true }
      : undefined;
    const send = () => payload.kind === 'mime'
      ? this.httpClient.post(endpoint, payload.content, {
          headers: { 'Content-Type': 'text/plain' },
          ...requestOptions,
        })
      : this.httpClient.post(endpoint, {
          message: payload.message,
          saveToSentItems: true,
        }, ...(requestOptions ? [requestOptions] : []));

    try {
      // The response interceptor handles bearer replay according to the request options.
      const response = await send();
      return this.extractGraphIds(response.headers);
    } catch (error: any) {
      throw this.toSanitizedGraphError(error, 'sendMail');
    }
  }

  /** List messages received since the supplied cursor, oldest first and capped. */
  async listMessagesReceivedSince(since: Date, maxCount: number): Promise<Array<{ id: string; receivedDateTime?: string }>> {
    const desiredFolder = (this.config.folder_to_monitor || 'Inbox').trim();
    const { resource } = await this.buildFolderResourcePath(desiredFolder);
    const messages: Array<{ id: string; receivedDateTime?: string }> = [];
    let url: string | null = resource;
    let params: Record<string, string | number> | undefined = {
      $filter: `receivedDateTime ge ${since.toISOString()}`,
      $select: 'id,receivedDateTime',
      $orderby: 'receivedDateTime asc',
      $top: Math.min(Math.max(maxCount, 1), 100),
    };

    while (url && messages.length < maxCount) {
      const response: AxiosResponse<{
        value?: Array<{ id?: string; receivedDateTime?: string }>;
        '@odata.nextLink'?: string;
      }> = await this.httpClient.get(url, { params });
      params = undefined;
      for (const message of response.data?.value || []) {
        if (message?.id) messages.push({ id: String(message.id), receivedDateTime: message.receivedDateTime });
        if (messages.length >= maxCount) break;
      }
      url = response.data?.['@odata.nextLink'] || null;
    }

    return messages;
  }

  /** Remove untracked subscriptions for this mailbox and folder. */
  async cleanupOrphanedSubscriptions(): Promise<number> {
    const webhookUrl = this.config.webhook_notification_url;
    if (!webhookUrl) return 0;
    const { resource } = await this.buildFolderResourcePath(this.config.folder_to_monitor || 'Inbox');
    const response = await this.httpClient.get('/subscriptions');
    const currentId = this.config.webhook_subscription_id;
    const candidates = (response.data?.value || []).filter(
      (subscription: any) =>
        typeof subscription?.id === 'string' &&
        subscription.id !== currentId &&
        subscription.notificationUrl === webhookUrl &&
        subscription.changeType === 'created' &&
        typeof subscription.resource === 'string' &&
        subscription.resource.replace(/^\//, '') === resource.replace(/^\//, '')
    );
    if (candidates.length === 0) return 0;

    // Untracked does not mean obsolete: a live subscription can be untracked after
    // local ID loss or while a registration has not yet saved its ID. Only rows
    // with a parseable expirationDateTime already past (plus a grace margin) are
    // provably stale; everything else is kept.
    const staleBefore = Date.now() - ORPHAN_EXPIRATION_GRACE_MS;
    const staleCandidates = candidates.filter((subscription: any) => {
      const expiresAt =
        typeof subscription.expirationDateTime === 'string' ? Date.parse(subscription.expirationDateTime) : NaN;
      if (Number.isFinite(expiresAt) && expiresAt < staleBefore) return true;
      this.log('info', 'Keeping Microsoft subscription because staleness is unproven', {
        subscriptionId: subscription.id,
      });
      return false;
    });
    if (staleCandidates.length === 0) return 0;

    // An OAuth application and callback can be shared across mailbox providers.
    const knex = await getAdminConnection();
    const trackedIds = await tenantDb(knex, this.config.tenant)
      .unscoped('microsoft_email_provider_config', 'protect subscription IDs tracked by any mailbox provider')
      .whereIn('webhook_subscription_id', staleCandidates.map((subscription: { id: string }) => subscription.id))
      .pluck('webhook_subscription_id');

    let deleted = 0;
    for (const orphan of staleCandidates) {
      if (trackedIds.includes(orphan.id)) continue;
      try {
        await this.httpClient.delete(`/subscriptions/${encodeURIComponent(String(orphan.id))}`);
        deleted += 1;
      } catch (error) {
        this.log('warn', 'Failed to delete orphaned Microsoft subscription', {
          subscriptionId: orphan.id,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
    return deleted;
  }

  private async deletePreviousSubscription(): Promise<void> {
    const oldSubscriptionId = this.config.webhook_subscription_id;
    if (!oldSubscriptionId) return;
    try {
      await this.httpClient.delete(`/subscriptions/${encodeURIComponent(oldSubscriptionId)}`);
      this.webhookLifecycle?.onSubscriptionDeleted(oldSubscriptionId);
    } catch (error: any) {
      if (error?.response?.status === 404) {
        // The previous subscription no longer exists in Graph; record that so
        // compensation never restores a phantom id.
        this.webhookLifecycle?.onSubscriptionDeleted(oldSubscriptionId);
        return;
      }
      this.log('warn', 'Failed to delete previous Microsoft subscription before replacement', {
        subscriptionId: oldSubscriptionId,
        error: error?.message || String(error),
      });
    }
  }

  /**
   * Register webhook subscription for incoming messages
   */
  async registerWebhookSubscription(): Promise<void> {
    let isLocalPersistenceFailure = false;
    try {
      const webhookUrl = this.config.webhook_notification_url;
      if (!webhookUrl) {
        throw new Error('Webhook notification URL not configured');
      }
      let verificationToken: string;
      try {
        verificationToken = await this.ensurePersistedWebhookVerificationToken();
      } catch (dbErr) {
        isLocalPersistenceFailure = true;
        throw dbErr;
      }

      const desiredFolder = (this.config.folder_to_monitor || 'Inbox').trim();
      const { resource, resolvedFolder } = await this.buildFolderResourcePath(desiredFolder);
      const mailboxBase = this.getMailboxBasePath();

      const subscription = {
        changeType: 'created',
        notificationUrl: webhookUrl,
        resource,
        expirationDateTime: new Date(
          Date.now() + MICROSOFT_MESSAGE_SUBSCRIPTION_EXPIRATION_MS
        ).toISOString(),
        clientState: verificationToken,
      };

      // Log payload with masked clientState for diagnostics
      const maskedState = subscription.clientState
        ? `${String(subscription.clientState).slice(0, 4)}...(${String(subscription.clientState).length})`
        : 'none';
      this.log('info', 'Creating Microsoft subscription', {
        notificationUrl: subscription.notificationUrl,
        resource: subscription.resource,
        expirationDateTime: subscription.expirationDateTime,
        clientState: maskedState,
        mailboxBase,
        folder: resolvedFolder,
      });

      await this.deletePreviousSubscription();
      const response = await this.httpClient.post('/subscriptions', subscription);

      // Update config with subscription ID
      this.config.webhook_subscription_id = response.data.id;
      this.config.webhook_expires_at = response.data.expirationDateTime;
      this.webhookLifecycle?.onSubscriptionCreated(response.data.id);

      // Persist webhook details in the microsoft vendor config. A failure here
      // MUST propagate: the Graph subscription has already been created and the
      // previous one already deleted, so a swallowed write would leave the
      // config row pointing at a subscription that no longer exists in Graph.
      // The OAuth callback's compensation ledger then deletes the orphaned
      // subscription and restores the prior connected/polling state.
      try {
        const knex = await getAdminConnection();
        await tenantDb(knex, this.config.tenant).table('microsoft_email_provider_config')
          .where('email_provider_id', this.config.id)
          .update({
            webhook_subscription_id: response.data.id,
            webhook_expires_at: response.data.expirationDateTime,
            webhook_verification_token: verificationToken,
            delivery_mode: 'webhook',
            webhook_silent_runs: 0,
            next_subscription_probe_at: null,
            updated_at: new Date().toISOString(),
          });
      } catch (dbErr: any) {
        isLocalPersistenceFailure = true;
        this.log('error', 'Failed to persist Microsoft webhook subscription state; propagating so compensation can delete the orphaned Graph subscription', {
          subscriptionId: response.data.id,
          error: dbErr?.message || String(dbErr),
        });
        throw dbErr;
      }

      this.log('info', `Webhook subscription created: ${response.data.id}`);
    } catch (error) {
      // Enrich/log details (status, request-id, body) before throwing
      const enriched = this.handleError(error, 'registerWebhookSubscription');
      this.log('error', 'Subscription creation failed', {
        message: enriched.message,
        context: 'registerWebhookSubscription',
        status: (enriched as any).status,
        code: (enriched as any).code,
        requestId: (enriched as any).requestId,
        responseBody: (enriched as any).responseBody,
      });
      throw new MicrosoftSubscriptionError(
        enriched.message,
        isLocalPersistenceFailure ? 'other' : classifySubscriptionError(error),
        (enriched as any).status,
        String((enriched as any).code || ''),
        { cause: error }
      );
    }
  }

  private async ensurePersistedWebhookVerificationToken(): Promise<string> {
    const current = this.config.webhook_verification_token;
    const token = !current || current === 'email-webhook-verification' || current === this.config.tenant
      ? randomBytes(32).toString('hex')
      : current;
    try {
      const knex = await getAdminConnection();
      const updated = await tenantDb(knex, this.config.tenant)
        .table('microsoft_email_provider_config')
        .where('email_provider_id', this.config.id)
        .update({ webhook_verification_token: token, updated_at: new Date().toISOString() });
      if (!updated) {
        throw new Error(`Microsoft provider config ${this.config.id} was not found while persisting webhook verification token`);
      }
    } catch (error: any) {
      // Preserve the DB error as the subscription error's direct cause so the
      // caller can compensate any preceding external side effects accurately.
      throw error;
    }
    this.config.webhook_verification_token = token;
    return token;
  }

  /**
   * Renew webhook subscription before expiration
   */
  async renewWebhookSubscription(): Promise<void> {
    try {
      if (!this.config.webhook_subscription_id) {
        throw new Error('No webhook subscription to renew');
      }

      const newExpiry = new Date(
        Date.now() + MICROSOFT_MESSAGE_SUBSCRIPTION_EXPIRATION_MS
      ).toISOString();
      const hasPublicWebhookOverride = Boolean(process.env.PUBLIC_WEBHOOK_BASE_URL?.trim());
      const webhookUrl = hasPublicWebhookOverride
        ? `${getEmailWebhookBaseUrl()}/api/email/webhooks/microsoft`
        : undefined;

      await this.httpClient.patch(`/subscriptions/${this.config.webhook_subscription_id}`, {
        expirationDateTime: newExpiry,
        ...(webhookUrl ? { notificationUrl: webhookUrl } : {}),
      });

      if (webhookUrl) {
        this.config.webhook_notification_url = webhookUrl;
      }
      this.config.webhook_expires_at = newExpiry;
      this.config.last_subscription_renewal = new Date().toISOString();

      // Persist renewal
      try {
        const knex = await getAdminConnection();
        await tenantDb(knex, this.config.tenant).table('microsoft_email_provider_config')
          .where('email_provider_id', this.config.id)
          .update({
            webhook_expires_at: newExpiry,
            last_subscription_renewal: this.config.last_subscription_renewal,
            updated_at: new Date().toISOString()
          });
      } catch (dbErr: any) {
        this.log('warn', `Failed to persist webhook renewal: ${dbErr?.message}`);
      }

      this.log('info', `Webhook subscription renewed until ${newExpiry}`);
    } catch (error) {
      const enriched = this.handleError(error, 'renewWebhookSubscription');
      this.log('error', 'Subscription renewal failed', {
        message: enriched.message,
        context: 'renewWebhookSubscription',
        subscriptionId: this.config.webhook_subscription_id,
        status: (enriched as any).status,
        code: (enriched as any).code,
        requestId: (enriched as any).requestId,
        responseBody: (enriched as any).responseBody,
      });
      throw enriched;
    }
  }

  /**
   * Mark a message as read (READ-ONLY MODE: No-op)
   * Note: This system now operates in read-only mode and does not modify emails.
   * Email processing status is tracked in the database instead.
   */
  async markMessageProcessed(messageId: string): Promise<void> {
    this.log('info', `Email ${messageId} processed (read-only mode - not marking as read in mailbox)`);
    // No API call made - operating in read-only mode
  }

  /**
   * Get detailed message information
   */
  async getMessageDetails(messageId: string): Promise<EmailMessageDetails> {
    try {
      const mailboxBase = this.getMailboxBasePath();
      const response = await this.httpClient.get(`${mailboxBase}/messages/${messageId}`, {
        params: {
          $expand: 'attachments',
          $select:
            'internetMessageHeaders,receivedDateTime,subject,body,bodyPreview,from,toRecipients,ccRecipients,conversationId',
        },
        headers: {
          Prefer: 'outlook.body-content-type="html"',
        },
      });

      const message = response.data;
      const bodyContentType = String(message.body?.contentType || '').toLowerCase();
      const htmlBody = bodyContentType === 'html' ? message.body?.content : undefined;
      const textBody = bodyContentType === 'text'
        ? message.body?.content || ''
        : message.bodyPreview || '';

      return {
        id: message.id,
        provider: 'microsoft',
        providerId: this.config.id,
        receivedAt: message.receivedDateTime,
        from: {
          email: message.from?.emailAddress?.address || '',
          name: message.from?.emailAddress?.name,
        },
        to: message.toRecipients?.map((recipient: any) => ({
          email: recipient.emailAddress?.address || '',
          name: recipient.emailAddress?.name,
        })) || [],
        cc: message.ccRecipients?.map((recipient: any) => ({
          email: recipient.emailAddress?.address || '',
          name: recipient.emailAddress?.name,
        })),
        subject: repairUtf8Mojibake(message.subject || ''),
        body: {
          text: textBody,
          html: htmlBody,
        },
        attachments: message.attachments?.map((attachment: any) => ({
          id: attachment.id,
          name: attachment.name,
          contentType: attachment.contentType,
          size: attachment.size,
          contentId: attachment.contentId,
          isInline: attachment.isInline,
        })),
        ...deriveReplyIdentity({
          headers: message.internetMessageHeaders,
          conversationId: message.conversationId,
        }),
        tenant: this.config.tenant,
        senderAuth: buildSenderAuthEvidence({
          provider: 'microsoft',
          authenticationResults: (message.internetMessageHeaders ?? [])
            .filter((header: { name?: string }) => header.name?.toLowerCase() === 'authentication-results')
            .map((header: { value?: string }) => header.value ?? ''),
          fromEmail: message.from?.emailAddress?.address,
          trustedAuthservIds: microsoftReceiverAuthservIds(this.config.id),
        }),
        headers: buildProviderHeaderBag(message.internetMessageHeaders ?? []),
        messageSize: message.bodyPreview?.length,
        importance: message.importance,
        sensitivity: message.sensitivity,
      };
    } catch (error) {
      throw this.handleError(error, 'getMessageDetails');
    }
  }

  /**
   * Download a file attachment's bytes.
   *
   * Notes:
   * - Graph's attachment payload commonly includes base64 `contentBytes` for fileAttachment.
   * - We intentionally skip item/reference attachments here; callers can treat them as unsupported.
   */
  async downloadAttachmentBytes(messageId: string, attachmentId: string): Promise<{
    fileName: string;
    contentType: string;
    size: number;
    contentId?: string;
    isInline?: boolean;
    buffer: Buffer;
  }> {
    try {
      const mailboxBase = this.getMailboxBasePath();
      const response = await this.httpClient.get(
        `${mailboxBase}/messages/${messageId}/attachments/${attachmentId}`
      );

      const att = response.data;
      const odataType: string | undefined = att?.['@odata.type'];
      const isFileAttachment = !odataType || String(odataType).toLowerCase().includes('fileattachment');
      if (!isFileAttachment) {
        throw new Error(`Unsupported attachment type: ${odataType || 'unknown'}`);
      }

      const contentBytes: string | undefined = att?.contentBytes;
      if (!contentBytes) {
        throw new Error('Attachment contentBytes missing');
      }

      const buffer = Buffer.from(contentBytes, 'base64');
      return {
        fileName: att?.name || attachmentId,
        contentType: att?.contentType || 'application/octet-stream',
        size: typeof att?.size === 'number' ? att.size : buffer.length,
        contentId: att?.contentId || undefined,
        isInline: typeof att?.isInline === 'boolean' ? att.isInline : undefined,
        buffer,
      };
    } catch (error) {
      throw this.handleError(error, 'downloadAttachmentBytes');
    }
  }

  /**
   * Download full RFC822 source bytes for a message.
   */
  async downloadMessageSource(messageId: string): Promise<Buffer> {
    try {
      const mailboxBase = this.getMailboxBasePath();
      const response = await this.httpClient.get(`${mailboxBase}/messages/${messageId}/$value`, {
        responseType: 'arraybuffer',
        headers: {
          Accept: 'message/rfc822',
        },
      });

      return Buffer.from(response.data);
    } catch (error) {
      throw this.handleError(error, 'downloadMessageSource');
    }
  }

  /** Resolve the Graph parent folder for a fetched message. */
  async getMessageParentFolderId(messageId: string): Promise<string | null> {
    try {
      const response = await this.httpClient.get(`${this.getMailboxBasePath()}/messages/${messageId}`, {
        params: { $select: 'parentFolderId' },
      });
      return typeof response.data?.parentFolderId === 'string' && response.data.parentFolderId
        ? response.data.parentFolderId
        : null;
    } catch (error) {
      throw this.handleError(error, 'getMessageParentFolderId');
    }
  }

  /** Resolve configured folder IDs (well-known names, display names, or IDs). */
  async resolveFolderIds(folderFilters: unknown): Promise<Set<string>> {
    const rawFilters = Array.isArray(folderFilters)
      ? folderFilters
      : typeof folderFilters === 'string'
        ? (() => { try { return JSON.parse(folderFilters); } catch { return [folderFilters]; } })()
        : [];
    const filters = (Array.isArray(rawFilters) ? rawFilters : [])
      .filter((value): value is string => typeof value === 'string' && value.trim().length > 0)
      .map((value) => value.trim());
    const requested = filters.length ? filters : ['Inbox'];
    const mailboxBase = this.getMailboxBasePath();
    const resolved = new Set<string>();
    for (const filter of requested) {
      if (MICROSOFT_FOLDER_PATH_SEPARATOR.test(filter)) {
        // Nested filters (`Inbox\AlgaInbox`) resolve through the folder chain;
        // a single encoded lookup would make Graph split on the separator.
        const resolvedPath = await this.resolveFolderPath(filter);
        if (resolvedPath) resolved.add(resolvedPath.id);
        continue;
      }
      const normalized = filter.toLowerCase().replace(/\s+/g, '');
      const wellKnown = normalized === 'inbox' ? 'inbox' : undefined;
      if (wellKnown) {
        const response = await this.httpClient.get(`${mailboxBase}/mailFolders/${wellKnown}`, {
          params: { $select: 'id' },
        });
        if (response.data?.id) resolved.add(String(response.data.id));
        continue;
      }
      try {
        const direct = await this.httpClient.get(`${mailboxBase}/mailFolders/${encodeURIComponent(filter)}`, { params: { $select: 'id' } });
        if (direct.data?.id) { resolved.add(String(direct.data.id)); continue; }
      } catch (error: any) {
        // Display names require root enumeration as a last resort.
        if (!this.isFolderIdProbeMiss(error)) throw error;
      }
      let folders;
      try {
        folders = await this.httpClient.get(`${mailboxBase}/mailFolders`, { params: { $select: 'id,displayName' } });
      } catch (error: any) {
        const failure = this.classifyGraphFailure(error);
        if (failure.status === 403 || failure.status === 404) {
          throw new MicrosoftFolderRootAccessError(filter);
        }
        throw error;
      }
      const match = (folders.data?.value || []).find((folder: any) =>
        String(folder.id) === filter || String(folder.displayName || '').toLowerCase() === filter.toLowerCase(),
      );
      if (match?.id) resolved.add(String(match.id));
    }
    return resolved;
  }

  /**
   * Test the connection to Microsoft Graph
   */
  async testConnection(): Promise<AdapterConnectionTestResult> {
    try {
      const mailboxBase = this.getMailboxBasePath();
      // Test mail-data access rather than reading the mailbox's user object:
      // for shared mailboxes GET /users/{mailbox} requires directory
      // permissions (User.Read.All) that the email OAuth scopes do not
      // include, so it returns 403 even when mail access is fully authorized.
      const configuredFolder = (this.config.folder_to_monitor || 'Inbox').trim() || 'Inbox';
      const key = configuredFolder.toLowerCase().replace(/\s+/g, '');
      const resolveAndProbe = async (): Promise<AdapterConnectionTestResult> => {
        const resolved = await this.buildFolderResourcePath(configuredFolder);
        if (!MICROSOFT_WELL_KNOWN_FOLDERS[key] && resolved.resolvedFolder === MICROSOFT_INBOX_FALLBACK_LABEL) {
          // Resolution gave up and fell back to Inbox: reporting success here is
          // what kept a provider card green while every message for the
          // configured folder was rejected downstream.
          return {
            success: false,
            error: `Folder '${configuredFolder}' was not found in this mailbox. Use the exact folder name as it appears in Outlook, and write nested folders as Inbox/Subfolder.`,
          };
        }
        await this.httpClient.get(resolved.resource.replace(/\/messages$/, ''), { params: { $top: 1, $select: 'id' } });
        return { success: true };
      };

      // Graph splits an encoded separator into URL segments, so the direct GET
      // for a nested filter always fails with 400 "Resource not found for the
      // segment" — resolve the folder chain instead of probing it.
      if (splitFolderPathSegments(configuredFolder).length > 1) {
        return await resolveAndProbe();
      }

      const folderPath = MICROSOFT_WELL_KNOWN_FOLDERS[key]
        ? `${mailboxBase}/mailFolders/${MICROSOFT_WELL_KNOWN_FOLDERS[key]}`
        : `${mailboxBase}/mailFolders/${encodeURIComponent(configuredFolder)}`;
      try {
        await this.httpClient.get(folderPath, { params: { $top: 1, $select: 'id' } });
      } catch (error: any) {
        if (MICROSOFT_WELL_KNOWN_FOLDERS[key]) throw error;
        const directFailure = this.classifyGraphFailure(error);
        // Graph reads the segment after /mailFolders/ as an id, so any
        // user-typed name can only fail: 400 ErrorInvalidIdMalformed for a bare
        // name like `AlgaInbox`, 400 "Resource not found for the segment" when
        // a separator survives encoding, 404 for an id-shaped miss. All three
        // mean "not an id" — resolve by display name instead. Auth, throttle
        // and server failures (401/403/429/5xx) still surface as before.
        if (directFailure.status !== 404 && directFailure.status !== 400) throw error;
        return await resolveAndProbe();
      }
      return { success: true };
    } catch (error: any) {
      const failure = this.classifyGraphFailure(error);
      const detail = [
        failure.status,
        failure.code !== String(failure.status) ? failure.code : undefined,
        failure.requestId && `request-id=${failure.requestId}`,
      ]
        .filter(Boolean)
        .join(' ');
      return {
        success: false,
        error: (error as any)?.microsoftOAuthFailureKind
          ? failure.message
          : detail
          ? `${failure.message} (${detail})`
          : failure.message || 'Connection test failed',
        status: failure.status,
        code: failure.code,
        responseBody: failure.responseBody,
      };
    }
  }

  private buildTokenFingerprint(token?: string): string | undefined {
    if (!token) return undefined;
    return `${token.slice(0, 4)}...(${token.length})`;
  }

  private extractGraphIds(headers: any): { requestId?: string; clientRequestId?: string } {
    return extractGraphIdsShared(headers);
  }

  private classifyGraphFailure(error: any): GraphFailure {
    return classifyGraphFailureShared(error, { signedInUser: this.authenticatedUserEmail, mailbox: this.config.mailbox, requestPath: error?.config?.url || error?.response?.config?.url });
  }

  private decodeJwtPayload(token: string): Record<string, any> | null {
    try {
      const parts = token.split('.');
      if (parts.length < 2) return null;
      const payload = parts[1];
      const padded = payload.replace(/-/g, '+').replace(/_/g, '/').padEnd(Math.ceil(payload.length / 4) * 4, '=');
      const json = Buffer.from(padded, 'base64').toString('utf8');
      return JSON.parse(json);
    } catch {
      return null;
    }
  }

  /**
   * Load stored credentials and report only presence/fingerprints. Used by
   * outbound diagnostics without exposing token values.
   */
  async inspectStoredCredentials(): Promise<{
    accessTokenPresent: boolean;
    refreshTokenPresent: boolean;
    accessTokenFingerprint?: string;
    refreshTokenFingerprint?: string;
    tokenExpiresAt?: string;
  }> {
    await this.loadCredentials();
    return {
      accessTokenPresent: Boolean(this.accessToken),
      refreshTokenPresent: Boolean(this.refreshToken),
      accessTokenFingerprint: this.buildTokenFingerprint(this.accessToken),
      refreshTokenFingerprint: this.buildTokenFingerprint(this.refreshToken),
      tokenExpiresAt: this.tokenExpiresAt?.toISOString(),
    };
  }

  /**
   * Refresh if needed and decode the access token actually used.
   *
   * Returns a distinct scopes-unavailable outcome when the token is not a
   * decodable JWT or carries no usable `scp` claim. A decoded JWT with no scopes
   * is NOT evidence that delegated scopes are present, so callers must never
   * treat `decoded: true, scopesAvailable: false` as a scope match.
   */
  async decodeCurrentAccessTokenClaims(): Promise<{
    decoded: boolean;
    scopesAvailable: boolean;
    scopes: string[];
    claims: Record<string, unknown> | null;
  }> {
    await this.ensureTokenHealthy();
    if (!this.accessToken) {
      return { decoded: false, scopesAvailable: false, scopes: [], claims: null };
    }
    const payload = this.decodeJwtPayload(this.accessToken);
    if (!payload) {
      return { decoded: false, scopesAvailable: false, scopes: [], claims: null };
    }
    const scp = typeof payload.scp === 'string' ? payload.scp.trim() : '';
    return {
      decoded: true,
      scopesAvailable: scp.length > 0,
      scopes: scp ? scp.split(/\s+/).filter(Boolean) : [],
      claims: payload,
    };
  }

  /**
   * Fetch the authenticated user's identity (GET /me). Throws on failure so the
   * caller can classify it with shared Graph helpers.
   */
  async fetchAuthenticatedIdentity(): Promise<{
    email?: string;
    data: Record<string, unknown>;
    http: DiagnosticsHttpMeta;
  }> {
    const clientRequestId = randomUUID();
    const res = await this.httpClient.get('/me', {
      params: { $select: 'id,userPrincipalName,mail' },
      headers: { 'client-request-id': clientRequestId, 'return-client-request-id': 'true' },
    });
    const ids = this.extractGraphIds(res.headers);
    this.authenticatedUserEmail = res.data?.userPrincipalName || res.data?.mail;
    return {
      email: this.authenticatedUserEmail,
      data: {
        id: res.data?.id,
        userPrincipalName: res.data?.userPrincipalName,
        mail: res.data?.mail,
      },
      http: {
        method: 'GET',
        path: '/me?$select=id,userPrincipalName,mail',
        status: res.status,
        requestId: ids.requestId,
        clientRequestId: ids.clientRequestId || clientRequestId,
      },
    };
  }

  /**
   * The routing decision (which is not proof of delegated mailbox access).
   *
   * `relation` is tri-state: `self` only when the configured mailbox is known to
   * match the authenticated user (or no mailbox is configured, so /me is used);
   * `shared` only when both identities are known and differ; `unknown` when the
   * authenticated identity could not be confirmed. Callers must not assume
   * self-send from `unknown`.
   */
  getMailboxRoute(): {
    basePath: string;
    configuredMailbox: string;
    authenticatedUserEmail?: string;
    relation: 'self' | 'shared' | 'unknown';
    isSharedOrDelegated: boolean;
    rationale: string;
  } {
    const configuredMailbox = (this.config.mailbox || '').trim();
    const authenticatedUserEmail = (this.authenticatedUserEmail || '').trim() || undefined;
    const basePath = this.getMailboxBasePath();

    let relation: 'self' | 'shared' | 'unknown';
    let rationale: string;
    if (!configuredMailbox) {
      relation = 'self';
      rationale = 'No mailbox configured; defaulting to /me';
    } else if (!authenticatedUserEmail) {
      relation = 'unknown';
      rationale =
        'Configured mailbox is set but the authenticated user could not be confirmed; routing uses /users/{mailbox} and self-send cannot be assumed';
    } else if (configuredMailbox.toLowerCase() === authenticatedUserEmail.toLowerCase()) {
      relation = 'self';
      rationale = 'Configured mailbox matches authenticated user; using /me';
    } else {
      relation = 'shared';
      rationale = 'Configured mailbox differs from authenticated user; using /users/{mailbox}';
    }

    return {
      basePath,
      configuredMailbox,
      authenticatedUserEmail,
      relation,
      isSharedOrDelegated: relation === 'shared',
      rationale,
    };
  }

  /**
   * Read-only Sent Items folder lookup for diagnostics. Success only proves the
   * folder is addressable, never writability.
   */
  async fetchSentItemsFolder(): Promise<{
    status: number;
    displayName?: string;
    totalItemCount?: number;
    http: DiagnosticsHttpMeta;
  }> {
    const basePath = this.getMailboxBasePath();
    const clientRequestId = randomUUID();
    const path = `${basePath}/mailFolders/sentitems`;
    const res = await this.httpClient.get(path, {
      params: { $select: 'id,displayName,totalItemCount' },
      headers: { 'client-request-id': clientRequestId, 'return-client-request-id': 'true' },
    });
    const ids = this.extractGraphIds(res.headers);
    return {
      status: res.status,
      displayName: res.data?.displayName,
      totalItemCount: res.data?.totalItemCount,
      http: {
        method: 'GET',
        path: `${path}?$select=id,displayName,totalItemCount`,
        status: res.status,
        requestId: ids.requestId,
        clientRequestId: ids.clientRequestId || clientRequestId,
      },
    };
  }

  private toSanitizedGraphError(error: unknown, context: string): Error {
    const failure = this.classifyGraphFailure(error);
    // Header ids win (classifyGraphFailure already read them); fall back to the
    // body's error.innerError for a body-only failure so correlation survives the
    // sanitization boundary. Only the two safe id fields are copied, never the
    // raw body.
    const bodyIds = extractGraphBodyCorrelationIds(
      (error as any)?.response?.data ?? (error as any)?.responseBody,
    );
    const requestId = failure.requestId ?? bodyIds.requestId;
    const clientRequestId = failure.clientRequestId ?? bodyIds.clientRequestId;
    const details = failure.code || failure.requestId
      ? ` (${[
          failure.code ? `code: ${failure.code}` : undefined,
          failure.requestId ? `request-id: ${failure.requestId}` : undefined,
        ].filter(Boolean).join(', ')})`
      : '';
    const wrapped = new Error(`Error in ${context}: ${failure.message}${details}`);
    Object.assign(wrapped, {
      status: failure.status,
      code: failure.code,
      requestId,
      clientRequestId,
      responseBody: failure.responseBody,
      // Keep only the retry header across the sanitization boundary, never the
      // Axios request/config (which can contain the mailbox access token).
      retryAfter: (error as any)?.response?.headers?.['retry-after'] ?? (error as any)?.retryAfter,
    });
    return wrapped;
  }

  /**
   * Run a structured Microsoft 365 diagnostics checklist for this provider.
   *
   * NOTE: This is intended for admin self-serve troubleshooting. It always redacts secrets,
   * and (optionally) performs a live create+delete subscription test.
   */
  async runMicrosoft365Diagnostics(options: Microsoft365DiagnosticsOptions = {}): Promise<Microsoft365DiagnosticsReport> {
    const requiredScopes = options.requiredScopes?.length
      ? options.requiredScopes
      : ['Mail.Read', 'Mail.Read.Shared'];

    const folderListTop = Math.max(1, Math.min(options.folderListTop ?? 100, 250));

    const state: {
      decodedScopes: string[];
      folders: Array<{ id: string; displayName?: string }>;
      targetResource?: string;
      mailboxBase?: string;
    } = {
      decodedScopes: [],
      folders: [],
      targetResource: undefined,
      mailboxBase: undefined,
    };

    const steps: Array<DiagnosticsStepDefinition<this, Record<string, unknown>>> = [
      {
        id: 'tokens_present',
        title: 'Load stored OAuth tokens',
        run: async () => {
          try {
            // Reuse the shared credential primitive instead of re-loading and
            // fingerprinting here; project back to the inbound report fields.
            const credentials = await this.inspectStoredCredentials();
            return {
              status: 'pass' as const,
              data: {
                accessToken: credentials.accessTokenFingerprint,
                refreshToken: credentials.refreshTokenFingerprint,
                tokenExpiresAt: credentials.tokenExpiresAt,
              },
            };
          } catch (e: any) {
            const msg = e?.message || 'Microsoft OAuth tokens not found. Please complete authorization.';
            return {
              status: 'fail' as const,
              error: { message: msg },
              recommendations: [
                'No Microsoft OAuth tokens are available for this provider. Re-authorize the Microsoft provider to generate tokens.',
              ],
            };
          }
        },
      },
      {
        id: 'token_claims',
        title: 'Decode access token claims and scopes',
        run: async () => {
          const payload = this.decodeJwtPayload(this.accessToken!);
          const scp = typeof payload?.scp === 'string' ? payload!.scp : '';
          state.decodedScopes = scp ? scp.split(' ').filter(Boolean) : [];

          const missing = requiredScopes.filter((s) => !state.decodedScopes.includes(s));
          return {
            status: missing.length ? ('warn' as const) : ('pass' as const),
            data: {
              tid: payload?.tid,
              aud: payload?.aud,
              iss: payload?.iss,
              appid: payload?.appid,
              upn: payload?.upn,
              preferred_username: payload?.preferred_username,
              scp: state.decodedScopes,
            },
            recommendations: mapInboundRecommendations({
              status: undefined,
              code: undefined,
              message: '',
              missingScopes: missing,
            }),
          };
        },
      },
      {
        id: 'graph_me',
        title: 'Microsoft Graph /me baseline check',
        run: async () => {
          const clientRequestId = randomUUID();
          const res = await this.httpClient.get('/me', {
            params: { $select: 'id,userPrincipalName,mail' },
            headers: { 'client-request-id': clientRequestId, 'return-client-request-id': 'true' },
          });
          const ids = this.extractGraphIds(res.headers);
          this.authenticatedUserEmail = res.data?.userPrincipalName || res.data?.mail;
          return {
            status: 'pass' as const,
            http: {
              method: 'GET' as const,
              path: '/me?$select=id,userPrincipalName,mail',
              status: res.status,
              requestId: ids.requestId,
              clientRequestId: ids.clientRequestId || clientRequestId,
            },
            data: {
              id: res.data?.id,
              userPrincipalName: res.data?.userPrincipalName,
              mail: res.data?.mail,
            },
          };
        },
      },
      {
        id: 'mailbox_base_path',
        title: 'Compute mailbox base path decision',
        run: async () => {
          const configured = (this.config.mailbox || '').trim();
          const authenticated = (this.authenticatedUserEmail || '').trim();
          const decision = this.getMailboxBasePath();
          state.mailboxBase = decision;
          const rationale =
            !configured
              ? 'No mailbox configured; defaulting to /me'
              : authenticated && configured.toLowerCase() === authenticated.toLowerCase()
                ? 'Configured mailbox matches authenticated user; using /me'
                : 'Configured mailbox differs from authenticated user; using /users/{mailbox}';

          return {
            status: 'pass' as const,
            data: {
              configuredMailbox: configured,
              authenticatedUserEmail: authenticated || undefined,
              mailboxBasePath: decision,
              rationale,
            },
          };
        },
      },
      {
        id: 'mailbox_directory',
        title: 'Validate mailbox directory object (only for shared/delegated)',
        run: async () => {
          const mailboxBase = state.mailboxBase ?? this.getMailboxBasePath();
          if (mailboxBase === '/me') {
            return { status: 'skip' as const, data: { reason: 'Using /me; no /users lookup required.' } };
          }

          const clientRequestId = randomUUID();
          const path = `${mailboxBase}?$select=id,userPrincipalName,mail`;
          try {
            const res = await this.httpClient.get(mailboxBase, {
              params: { $select: 'id,userPrincipalName,mail' },
              headers: { 'client-request-id': clientRequestId, 'return-client-request-id': 'true' },
            });
            const ids = this.extractGraphIds(res.headers);
            return {
              status: 'pass' as const,
              http: {
                method: 'GET' as const,
                path,
                status: res.status,
                requestId: ids.requestId,
                clientRequestId: ids.clientRequestId || clientRequestId,
              },
              data: {
                id: res.data?.id,
                userPrincipalName: res.data?.userPrincipalName,
                mail: res.data?.mail,
              },
            };
          } catch (error: any) {
            const failure = this.classifyGraphFailure(error);
            if (failure.status !== 403 && failure.status !== 404) throw error;
            return {
              status: 'warn' as const,
              http: {
                method: 'GET' as const,
                path,
                status: failure.status,
                requestId: failure.requestId,
                clientRequestId: failure.clientRequestId || clientRequestId,
              },
              error: { message: 'The mailbox directory object is not readable. Folder-level mail access is checked separately and can still work without this permission.' },
            };
          }
        },
      },
      {
        id: 'inbox_well_known',
        title: 'Validate well-known Inbox folder exists',
        run: async () => {
          const mailboxBase = state.mailboxBase ?? this.getMailboxBasePath();
          const clientRequestId = randomUUID();
          const path = `${mailboxBase}/mailFolders/inbox`;
          const res = await this.httpClient.get(path, {
            params: { $select: 'id,displayName' },
            headers: { 'client-request-id': clientRequestId, 'return-client-request-id': 'true' },
          });
          const ids = this.extractGraphIds(res.headers);
          return {
            status: 'pass' as const,
            http: {
              method: 'GET' as const,
              path: `${path}?$select=id,displayName`,
              status: res.status,
              requestId: ids.requestId,
              clientRequestId: ids.clientRequestId || clientRequestId,
            },
            data: {
              id: res.data?.id,
              displayName: res.data?.displayName,
            },
          };
        },
      },
      {
        id: 'folder_list',
        title: 'List top-level mail folders',
        run: async () => {
          const mailboxBase = state.mailboxBase ?? this.getMailboxBasePath();
          const clientRequestId = randomUUID();
          const path = `${mailboxBase}/mailFolders`;
          const diagnosticPath = `${path}?$select=id,displayName&$top=${folderListTop}`;
          try {
            const res = await this.httpClient.get(path, {
              params: { $select: 'id,displayName', $top: folderListTop },
              headers: { 'client-request-id': clientRequestId, 'return-client-request-id': 'true' },
            });
            const ids = this.extractGraphIds(res.headers);
            state.folders = (res.data?.value || []).map((f: any) => ({ id: String(f.id), displayName: f.displayName }));
            return {
              status: 'pass' as const,
              http: {
                method: 'GET' as const,
                path: diagnosticPath,
                status: res.status,
                requestId: ids.requestId,
                clientRequestId: ids.clientRequestId || clientRequestId,
              },
              data: {
                count: state.folders.length,
                truncated: state.folders.length >= folderListTop,
                sample: state.folders.slice(0, 25),
              },
            };
          } catch (error: any) {
            const failure = this.classifyGraphFailure(error);
            if (failure.status !== 403 && failure.status !== 404) throw error;
            return {
              status: 'warn' as const,
              http: {
                method: 'GET' as const,
                path: diagnosticPath,
                status: failure.status,
                requestId: failure.requestId,
                clientRequestId: failure.clientRequestId || clientRequestId,
              },
              error: { message: 'Root folder listing is unavailable. Inbox and directly accessible folders remain usable; custom display-name resolution may require Full Access.' },
            };
          }
        },
      },
      {
        id: 'folder_resolve',
        title: 'Resolve configured folder to a Graph resource',
        run: async () => {
          const configuredFolder = (this.config.folder_to_monitor || 'Inbox').trim() || 'Inbox';
          const { resource, resolvedFolder } = await this.buildFolderResourcePath(configuredFolder);
          state.targetResource = resource;

          // If the configured folder is not Inbox and we couldn't find it in the folder list, warn.
          const normalized = configuredFolder.toLowerCase();
          const hasMatch =
            normalized === 'inbox' ||
            state.folders.some((f) => (f.displayName || '').toLowerCase() === normalized);

          return {
            status: 'pass' as const,
            data: {
              configuredFolder,
              resolvedFolder,
              targetResource: resource,
            },
            recommendations: !hasMatch && normalized !== 'inbox'
              ? [`Configured folder '${configuredFolder}' was not found in the top-level folder list. Consider choosing a valid folder name.`]
              : undefined,
          };
        },
      },
      {
        id: 'messages_preflight',
        title: 'Preflight message read for target resource',
        run: async () => {
          if (!state.targetResource) {
            return { status: 'fail' as const, error: { message: 'Target resource was not resolved' } };
          }
          const clientRequestId = randomUUID();
          const res = await this.httpClient.get(`${state.targetResource}`, {
            params: { $top: 1, $select: 'id,receivedDateTime,subject' },
            headers: { 'client-request-id': clientRequestId, 'return-client-request-id': 'true' },
          });
          const ids = this.extractGraphIds(res.headers);
          return {
            status: 'pass' as const,
            http: {
              method: 'GET' as const,
              path: `${state.targetResource}?$top=1&$select=id,receivedDateTime,subject`,
              status: res.status,
              requestId: ids.requestId,
              clientRequestId: ids.clientRequestId || clientRequestId,
              resource: state.targetResource,
            },
            data: {
              messagesReadable: true,
              sampleCount: Array.isArray(res.data?.value) ? res.data.value.length : undefined,
            },
          };
        },
      },
      {
        id: 'subscription_live_test',
        title: 'Live subscription create+delete test',
        run: async () => {
          if (!options.liveSubscriptionTest) {
            return { status: 'skip' as const, data: { reason: 'Disabled by options' } };
          }

          const webhookUrl = this.config.webhook_notification_url;
          if (!webhookUrl) {
            return {
              status: 'fail' as const,
              error: { message: 'Webhook notification URL not configured' },
              recommendations: [
                'Webhook notification URL is not configured. Save provider settings and ensure a public base URL is configured.',
              ],
            };
          }
          const targetResource = state.targetResource;
          if (!targetResource) {
            return { status: 'fail' as const, error: { message: 'Target resource was not resolved' } };
          }

          const createClientRequestId = randomUUID();
          const subscriptionClientState = `diag-${randomUUID()}`;
          const createPayload = {
            changeType: 'created',
            notificationUrl: webhookUrl,
            resource: targetResource,
            expirationDateTime: new Date(Date.now() + 30 * 60 * 1000).toISOString(),
            clientState: subscriptionClientState,
            latestSupportedTlsVersion: 'v1_2',
          };

          let subscriptionId: string | undefined;
          try {
            const createRes = await this.httpClient.post('/subscriptions', createPayload, {
              headers: { 'client-request-id': createClientRequestId, 'return-client-request-id': 'true' },
            });
            const ids = this.extractGraphIds(createRes.headers);
            subscriptionId = createRes.data?.id;

            // Best-effort delete to avoid leaving residual subscriptions
            const deleteClientRequestId = randomUUID();
            try {
              const delRes = await this.httpClient.delete(`/subscriptions/${encodeURIComponent(String(subscriptionId))}`, {
                headers: { 'client-request-id': deleteClientRequestId, 'return-client-request-id': 'true' },
              });
              const delIds = this.extractGraphIds(delRes.headers);
              return {
                status: 'pass' as const,
                http: {
                  method: 'POST' as const,
                  path: '/subscriptions',
                  status: createRes.status,
                  requestId: ids.requestId,
                  clientRequestId: ids.clientRequestId || createClientRequestId,
                  resource: targetResource,
                },
                data: {
                  createdSubscriptionId: subscriptionId,
                  deletedSubscriptionId: subscriptionId,
                  deleteRequestId: delIds.requestId,
                  deleteClientRequestId: delIds.clientRequestId || deleteClientRequestId,
                },
              };
            } catch (deleteErr: any) {
              const classified = this.classifyGraphFailure(deleteErr);
              return {
                status: 'warn' as const,
                http: {
                  method: 'POST' as const,
                  path: '/subscriptions',
                  status: createRes.status,
                  requestId: ids.requestId,
                  clientRequestId: ids.clientRequestId || createClientRequestId,
                  resource: targetResource,
                },
                data: {
                  createdSubscriptionId: subscriptionId,
                  deleteFailed: true,
                },
                error: toDiagnosticsErrorMeta(classified),
                recommendations: [
                  `Subscription created (${subscriptionId}) but deletion failed. You may need to manually clean up the subscription in Microsoft 365; Graph request-id: ${classified.requestId || 'unknown'}.`,
                ],
              };
            }
          } catch (createErr: any) {
            const classified = this.classifyGraphFailure(createErr);
            return {
              status: 'fail' as const,
              http: {
                method: 'POST' as const,
                path: '/subscriptions',
                clientRequestId: createClientRequestId,
                resource: targetResource,
              },
              error: {
                ...toDiagnosticsErrorMeta(classified),
                clientRequestId: classified.clientRequestId || createClientRequestId,
              },
              recommendations: mapInboundRecommendations({ ...classified, missingScopes: undefined }),
            };
          }
        },
      },
    ];

    const run = await runDiagnosticsSteps<this, Record<string, unknown>>({
      context: this,
      steps,
      onError: (error) => {
        const classified = this.classifyGraphFailure(error);
        return {
          error: toDiagnosticsErrorMeta(classified),
          recommendations: mapInboundRecommendations({ ...classified, missingScopes: undefined }),
        };
      },
      shouldStop: (step) => step.id === 'tokens_present' && !this.accessToken,
    });

    const configuredFolder = (this.config.folder_to_monitor || 'Inbox').trim() || 'Inbox';

    const report = assembleDiagnosticsReport<this, Record<string, unknown>, Microsoft365DiagnosticsReport['summary']>({
      run,
      context: this,
      buildSummary: ({ run: outcome }) => {
        if (!this.accessToken) {
          return {
            providerId: this.config.id,
            tenantId: this.config.tenant,
            providerType: 'microsoft' as const,
            mailbox: this.config.mailbox,
            folder: configuredFolder,
            mailboxBasePath: this.getMailboxBasePath(),
            notificationUrl: this.config.webhook_notification_url,
            targetResource: undefined,
            authenticatedUserEmail: undefined,
            tokenExpiresAt: this.tokenExpiresAt?.toISOString(),
            overallStatus: outcome.overallStatus,
          };
        }
        return {
          providerId: this.config.id,
          tenantId: this.config.tenant,
          providerType: 'microsoft' as const,
          mailbox: options.includeIdentifiers ? this.config.mailbox : 'redacted',
          folder: configuredFolder,
          mailboxBasePath: state.mailboxBase ?? this.getMailboxBasePath(),
          notificationUrl: options.includeIdentifiers ? this.config.webhook_notification_url : undefined,
          targetResource: options.includeIdentifiers ? state.targetResource : undefined,
          authenticatedUserEmail: options.includeIdentifiers ? this.authenticatedUserEmail : undefined,
          tokenExpiresAt: this.tokenExpiresAt?.toISOString(),
          overallStatus: outcome.overallStatus,
        };
      },
      buildSupportBundle: ({ run: outcome }) => {
        if (!this.accessToken) {
          return {
            createdAt: outcome.createdAt,
            providerId: this.config.id,
            tenantId: this.config.tenant,
            providerType: 'microsoft',
            tokens: {
              accessToken: this.buildTokenFingerprint(this.accessToken),
              refreshToken: this.buildTokenFingerprint(this.refreshToken),
            },
            steps: outcome.steps,
            recommendations: outcome.recommendations,
          };
        }
        return {
          createdAt: outcome.createdAt,
          providerId: this.config.id,
          tenantId: this.config.tenant,
          mailbox: options.includeIdentifiers ? this.config.mailbox : 'redacted',
          folder: configuredFolder,
          mailboxBasePath: state.mailboxBase ?? this.getMailboxBasePath(),
          notificationUrl: options.includeIdentifiers ? this.config.webhook_notification_url : undefined,
          targetResource: options.includeIdentifiers ? state.targetResource : undefined,
          authenticatedUserEmail: options.includeIdentifiers ? this.authenticatedUserEmail : undefined,
          token: {
            accessToken: this.buildTokenFingerprint(this.accessToken),
            refreshToken: this.buildTokenFingerprint(this.refreshToken),
            tokenExpiresAt: this.tokenExpiresAt?.toISOString(),
            decodedScopes: state.decodedScopes,
          },
          steps: outcome.steps,
          recommendations: outcome.recommendations,
        };
      },
    });

    return report as Microsoft365DiagnosticsReport;
  }

  /**
   * Disconnect and cleanup resources
   */
  async disconnect(): Promise<void> {
    try {
      // Delete webhook subscription if it exists
      if (this.config.webhook_subscription_id) {
        try {
          await this.httpClient.delete(`/subscriptions/${this.config.webhook_subscription_id}`);
          this.log('info', 'Webhook subscription deleted');
        } catch (error) {
          this.log('warn', 'Failed to delete webhook subscription', error);
        }
      }

      // Clear tokens
      this.accessToken = undefined;
      this.refreshToken = undefined;
      this.tokenExpiresAt = undefined;

      this.log('info', 'Disconnected from Microsoft Graph API');
    } catch (error) {
      throw this.handleError(error, 'disconnect');
    }
  }

  async deleteWebhookSubscription(): Promise<void> {
    await this.deleteSubscription();
  }

  /**
   * Delete a Graph subscription by id. Defaults to the subscription stored on
   * this provider and treats an already-expired subscription as success.
   */
  async deleteSubscription(subscriptionId = this.config.webhook_subscription_id): Promise<void> {
    if (!subscriptionId) return;

    try {
      await this.httpClient.delete(`/subscriptions/${encodeURIComponent(subscriptionId)}`);
      this.webhookLifecycle?.onSubscriptionDeleted(subscriptionId);
    } catch (error: any) {
      if (error?.response?.status !== 404) {
        throw this.handleError(error, 'deleteWebhookSubscription');
      }
      this.webhookLifecycle?.onSubscriptionDeleted(subscriptionId);
    }
  }

  /**
   * Initialize webhook subscription for email notifications
   */
  async initializeWebhook(webhookUrl: string): Promise<MicrosoftWebhookInitializationResult> {
    try {
      this.log('info', `Initializing webhook subscription to ${webhookUrl}`);
      this.config.webhook_notification_url = webhookUrl;
      await this.registerWebhookSubscription();
      return { success: true, subscriptionId: this.config.webhook_subscription_id };
    } catch (error) {
      // Enrich/log details (status, request-id, body) before throwing
      const enriched = error instanceof MicrosoftSubscriptionError
        ? error
        : this.handleError(error, 'initializeWebhook');
      this.log('error', 'Subscription creation failed (initializeWebhook)', {
        message: enriched.message,
        context: 'initializeWebhook',
        status: (enriched as any).status,
        code: (enriched as any).code,
        requestId: (enriched as any).requestId,
        responseBody: (enriched as any).responseBody,
      });
      // Return error info instead of throwing to satisfy return type
      return {
        success: false,
        error: enriched.message,
        errorKind: error instanceof MicrosoftSubscriptionError ? error.kind : 'other',
      };
    }
  }

  /**
   * Process webhook notification from Microsoft Graph
   */
  async processWebhookNotification(payload: any): Promise<string[]> {
    try {
      const messageIds: string[] = [];

      if (payload.value && Array.isArray(payload.value)) {
        for (const notification of payload.value) {
          if (notification.changeType === 'created' && notification.resourceData) {
            messageIds.push(notification.resourceData.id);
          }
        }
      }

      this.log('info', `Processed webhook notification with ${messageIds.length} messages`);
      return messageIds;
    } catch (error) {
      throw this.handleError(error, 'processWebhookNotification');
    }
  }
}
