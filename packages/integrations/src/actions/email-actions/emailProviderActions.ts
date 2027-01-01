'use server'

import { auditLog, createTenantKnex, tenantDb } from '@alga-psa/db';
import { withAuth } from '@alga-psa/auth';
import type { IUserWithRoles } from '@alga-psa/types';
import type {
  EmailProvider,
  GoogleEmailProviderConfig,
  ImapEmailProviderConfig,
  MicrosoftEmailProviderConfig,
  PublicEmailProvider,
} from '../../components/email/types';
import { toPublicProvider } from './toPublicProvider';
import { requireOutboundEmailAdmin, requireOutboundEmailReader } from './mspOutboundEmailAccess';
import {
  validateOutboundHost,
  assertSafeOutboundUrl,
  createPinnedImapTransportOptions,
  normalizeOutboundHostname,
  UnsafeOutboundAddressError,
  UnsafeOutboundUrlError,
} from '../../lib/outboundUrlPolicy';
import { getSecretProviderInstance } from '@alga-psa/core/secrets';
import { randomUUID } from 'node:crypto';
import {
  getImapCredentialSecret,
  imapCredentialSecretKey,
} from '@alga-psa/shared/services/email/imapCredentialSecrets';
import { postImapOAuthToken, getImapOauthAuthorizationCredentials } from '@alga-psa/shared/services/email/imapOauthToken';
import { setupPubSub } from './setupPubSub';
import { ImapFlow } from 'imapflow';
import { EmailProviderService } from '../../services/email/EmailProviderService';
import { configureGmailProvider, type ConfigureGmailProviderResult } from './configureGmailProvider';
import { EmailWebhookMaintenanceService } from '@alga-psa/shared/services/email/EmailWebhookMaintenanceService';
import { getWebhookBaseUrl } from '../../utils/email/webhookHelpers';
import { gmailSubscriptionName, gmailTopicName } from '../../utils/email/gmailPubSub';
import { runGmailDeliveryDiagnostics } from '../../services/email/GmailDiagnosticsService';
import type { GmailDiagnosticsReport } from '@alga-psa/shared/interfaces/gmail-diagnostics.interfaces';
import {
  actionError,
  type ActionMessageError,
} from '@alga-psa/ui/lib/errorHandling';
import { MicrosoftGraphAdapter } from '@alga-psa/shared/services/email/providers/MicrosoftGraphAdapter';
import type { Microsoft365DiagnosticsReport } from '@alga-psa/shared/interfaces/microsoft365-diagnostics.interfaces';
import { kindFromMicrosoftOAuthErrorCode } from '@alga-psa/shared/services/email/microsoftOAuthErrors';
import { buildMicrosoftEmailProviderConfig } from '@alga-psa/shared/services/email/microsoftEmailProviderConfig';
import { resolveMicrosoft365DiagnosticsReport } from '../../lib/microsoft365DiagnosticsResult';
import {
  MicrosoftEmailIssuerError,
  MICROSOFT_EMAIL_ISSUER_ERRORS,
  isSameMicrosoftClientId,
  resolveMicrosoftEmailIssuerChoice,
  type MicrosoftEmailIssuerChoice,
} from '../../lib/microsoftEmailIssuerSelection';
import { getMicrosoftSenderDeleteBlockMessage } from './microsoftSenderDeleteGuard';
import { getMicrosoftEmailSetupMetadataInternal } from '../integrations/microsoftActions';
import {
  assertImapOauthCredentialIssuerBound,
  getImapOauthSecretNames,
  isImapOauthCredentialIssuerBound,
} from '@alga-psa/shared/services/email/imapOutboundTarget';
import { parseTrustedAuthservIdsForWrite } from '@alga-psa/shared/lib/email/trustedAuthservIds';

type EmailProviderActionError = ActionMessageError;
/** Server-internal setup result; sanitized by toPublicProvider() before returning. */
type InternalSetupResult = Omit<EmailProviderSetupResult, 'provider'> & { provider: EmailProvider };
type MicrosoftEmailProviderConfigInput = Omit<
  MicrosoftEmailProviderConfig,
  'email_provider_id' | 'tenant' | 'created_at' | 'updated_at' | 'redirect_uri'
> & {
  /** Explicit issuing-app selection carried through create/reconnect saves. */
  issuer?: MicrosoftEmailIssuerChoice;
};
type EmailProviderSetupActionResult = EmailProviderSetupResult | EmailProviderActionError;
type EmailProviderOperationErrorCode =
  | 'not_found'
  | 'missing_config'
  | 'missing_credentials'
  | 'oauth_refresh_failed'
  | 'connection_failed'
  | 'permission_denied'
  | 'unexpected';
type EmailProviderOperationResult = {
  success: boolean;
  error?: string;
  errorCode?: EmailProviderOperationErrorCode;
};

class ExpectedEmailProviderActionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ExpectedEmailProviderActionError';
  }
}

function throwExpectedEmailProviderError(message: string): never {
  throw new ExpectedEmailProviderActionError(message);
}

function emailProviderActionError(
  message: string,
  errorCode?: string
): EmailProviderActionError {
  return {
    actionError: message,
    ...(errorCode ? { errorCode } : {}),
  } as EmailProviderActionError;
}

function emailProviderOperationError(
  error: string,
  errorCode: EmailProviderOperationErrorCode
): EmailProviderOperationResult {
  return { success: false, error, errorCode };
}

function mapImapConnectionFailure(error: unknown): EmailProviderOperationResult {
  const message = error instanceof Error ? error.message.toLowerCase() : String(error).toLowerCase();
  if (
    message.includes('auth') ||
    message.includes('credential') ||
    message.includes('login') ||
    message.includes('invalid_grant') ||
    message.includes('unauthorized')
  ) {
    return emailProviderOperationError(
      'IMAP authentication failed. Check the mailbox credentials or reconnect OAuth, then try again.',
      'connection_failed'
    );
  }

  return emailProviderOperationError(
    'Could not connect to the IMAP mailbox. Check the server settings and try again.',
    'connection_failed'
  );
}

function microsoft365ActionErrorMessage(error: unknown, fallback: string): string {
  const message = error instanceof Error ? error.message : String(error);
  const lowerMessage = message.toLowerCase();

  if (message === 'Provider not found') {
    return message;
  }

  if (
    lowerMessage.includes('auth') ||
    lowerMessage.includes('credential') ||
    lowerMessage.includes('invalid_grant') ||
    lowerMessage.includes('refresh token') ||
    lowerMessage.includes('unauthorized') ||
    lowerMessage.includes('401')
  ) {
    return 'Microsoft 365 authentication failed. Reconnect the mailbox and try again.';
  }

  if (
    lowerMessage.includes('permission') ||
    lowerMessage.includes('scope') ||
    lowerMessage.includes('consent') ||
    lowerMessage.includes('forbidden') ||
    lowerMessage.includes('403')
  ) {
    return 'Microsoft 365 permissions are insufficient. Reconnect with the required permissions and try again.';
  }

  if (
    lowerMessage.includes('webhook') ||
    lowerMessage.includes('subscription') ||
    lowerMessage.includes('notification url')
  ) {
    return 'Microsoft webhook setup failed. Check the webhook URL and Microsoft 365 permissions, then try again.';
  }

  return fallback;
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

export interface EmailProviderSetupResult {
  /** Secret-free projection; internal EmailProvider rows never leave the server. */
  provider: PublicEmailProvider;
  setupError?: string;
  setupWarnings?: string[];
  /**
   * Set when the saved IMAP OAuth issuer (token/authorize URL or client
   * credentials) changed: stored tokens were discarded and the mailbox must be
   * reconnected before it can sync again.
   */
  reconnectRequired?: boolean;
}

const PERMISSION_DENIED_KEY = 'errors.permissionDenied';


/**
 * Shared column list for provider queries
 */
const PROVIDER_COLUMNS = [
  'id',
  'tenant',
  'provider_type as providerType',
  'provider_name as providerName',
  'sender_display_name as senderDisplayName',
  'mailbox',
  'is_active as isActive',
  'inbound_paused_at as inboundPausedAt',
  'inbound_pause_reason as inboundPauseReason',
  'inbound_auth_trust as inboundAuthTrust',
  'status',
  'last_sync_at as lastSyncAt',
  'error_message as errorMessage',
  'inbound_ticket_defaults_id as inboundTicketDefaultsId',
  'created_at as createdAt',
  'updated_at as updatedAt'
];


type ProviderRow = EmailProvider;


/**
 * Create or update a provider record
 */
async function getOrCreateProvider(
  trx: any,
  tenant: string,
  data: {
    providerType: string;
    providerName: string;
    senderDisplayName?: string | null;
    mailbox: string;
    isActive: boolean;
    inboundTicketDefaultsId?: string;
  },
  providerId?: string
): Promise<EmailProvider> {
  const senderDisplayName = normalizeSenderDisplayName(data.senderDisplayName);
  const providerTable = () => tenantDb(trx, tenant).table('email_providers');

  if (providerId) {
    // Update existing provider by ID
    const providerRows = await providerTable()
      .where({ id: providerId })
      .update({
        provider_type: data.providerType,
        provider_name: data.providerName,
        sender_display_name: senderDisplayName,
        mailbox: data.mailbox,
        is_active: data.isActive,
        inbound_ticket_defaults_id: data.inboundTicketDefaultsId || null,
        updated_at: trx.fn.now()
      })
      .returning(PROVIDER_COLUMNS) as unknown as ProviderRow[];
    const [provider] = providerRows;

    if (!provider) {
      throwExpectedEmailProviderError('Email provider not found');
    }
    return provider;
  } else {
    // Check if provider already exists by mailbox
    const existingProvider = await providerTable()
      .where({ mailbox: data.mailbox })
      .first();

    if (existingProvider) {
      // Update existing provider
      const providerRows = await providerTable()
        .where({ mailbox: data.mailbox })
        .update({
          provider_type: data.providerType,
          provider_name: data.providerName,
          sender_display_name: senderDisplayName,
          is_active: data.isActive,
          inbound_ticket_defaults_id: data.inboundTicketDefaultsId || null,
          updated_at: trx.fn.now()
        })
        .returning(PROVIDER_COLUMNS) as unknown as ProviderRow[];
      const [provider] = providerRows;
      return provider;
    } else {
      // Create new provider
      const providerId = trx.raw('gen_random_uuid()');
      const providerRows = await providerTable()
        .insert({
          id: providerId,
          tenant,
          provider_type: data.providerType,
          provider_name: data.providerName,
          sender_display_name: senderDisplayName,
          mailbox: data.mailbox,
          is_active: data.isActive,
          status: 'configuring',
          inbound_ticket_defaults_id: data.inboundTicketDefaultsId || null,
          created_at: trx.fn.now(),
          updated_at: trx.fn.now()
        })
        .returning(PROVIDER_COLUMNS) as unknown as ProviderRow[];
      const [provider] = providerRows;
      return provider;
    }
  }
}

// Reject control chars, double-quote, and angle brackets — these can break the
// `"Name" <email>` formatting downstream and enable header injection if the
// value reaches an outbound mail header. Server-side guard mirrors the form
// schema; clients with a stale schema or a non-form caller still get rejected.
const SENDER_DISPLAY_NAME_FORBIDDEN = /[\x00-\x1F\x7F"<>]/;

function normalizeSenderDisplayName(value?: string | null): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (trimmed.length === 0) return null;
  if (trimmed.length > 255) {
    throwExpectedEmailProviderError('Sender display name cannot exceed 255 characters');
  }
  if (SENDER_DISPLAY_NAME_FORBIDDEN.test(trimmed)) {
    throwExpectedEmailProviderError('Sender display name cannot contain quotes, angle brackets, or line breaks');
  }
  return trimmed;
}

/**
 * Persist Microsoft email provider configuration.
 *
 * The provider row's issuing app is authoritative. When a settings save carries
 * no new token, the app that issued the stored refresh token is preserved;
 * switching to a *different* client ID without a reauthorization is rejected
 * with a stable reconnect-required error. Same-client secret rotation flows
 * through the selected profile's secret reference.
 */
async function persistMicrosoftConfig(
  trx: any,
  tenant: string,
  providerId: string,
  config?: MicrosoftEmailProviderConfigInput,
  issuer?: MicrosoftEmailIssuerChoice
): Promise<MicrosoftEmailProviderConfig | undefined> {
  if (!config) return undefined;
  if (!tenant) throwExpectedEmailProviderError('Tenant context is required to save Microsoft email configuration');

  // An explicit issuer selection is mandatory on create/save. The server never
  // silently falls back to the tenant Email binding for a new write: the
  // binding may only inform the UI's default pre-selection and the documented
  // legacy runtime backfill for pre-existing providers. A request without an
  // explicit selection fails loudly instead of guessing the app.
  if (!issuer) {
    throw new MicrosoftEmailIssuerError(
      MICROSOFT_EMAIL_ISSUER_ERRORS.ISSUER_REQUIRED,
      'Choose which Microsoft application authorizes this mailbox before saving'
    );
  }

  // Resolve the intended issuing app from the explicit selection. This is the
  // authoritative gate: ownership, active status, Email capability, readiness,
  // and consent are all revalidated server-side.
  const resolution = await resolveMicrosoftEmailIssuerChoice(tenant, issuer);
  let effectiveClientId = resolution.clientId;
  let effectiveClientSecret = resolution.clientSecret;
  let effectiveTenantId = resolution.microsoftTenantId || 'common';
  let effectiveProfileId = resolution.profileId || null;
  let effectiveClientSecretRef = resolution.clientSecretRef || null;

  const effectiveRedirectUri = (await getMicrosoftEmailSetupMetadataInternal()).mailboxRedirectUri;

  // Ensure required fields are not undefined
  if (!effectiveTenantId) {
    throwExpectedEmailProviderError('Tenant ID is required for Microsoft configuration');
  }
  const now = new Date();
  const existingConfig = await tenantDb(trx, tenant)
    .table('microsoft_email_provider_config')
    .where({ email_provider_id: providerId })
    .first();
  const preserveIssuingApp = Boolean(existingConfig?.refresh_token && !config.refresh_token);

  // A plain settings save must keep the app that issued the stored refresh
  // token. When an explicit issuer is selected, a different client ID without a
  // fresh token is a client-ID change that requires an explicit reconnect.
  if (
    preserveIssuingApp &&
    issuer &&
    existingConfig?.client_id &&
    !isSameMicrosoftClientId(existingConfig.client_id, effectiveClientId)
  ) {
    throw new MicrosoftEmailIssuerError(
      MICROSOFT_EMAIL_ISSUER_ERRORS.CLIENT_MISMATCH_RECONNECT_REQUIRED,
      'Reconnect the mailbox to switch Microsoft applications before saving'
    );
  }

  let pinnedClientId = preserveIssuingApp ? existingConfig.client_id : effectiveClientId;
  let pinnedClientSecret = preserveIssuingApp ? existingConfig.client_secret : effectiveClientSecret;
  let pinnedProfileId = preserveIssuingApp ? existingConfig.microsoft_profile_id : effectiveProfileId;
  let pinnedClientSecretRef = preserveIssuingApp ? existingConfig.client_secret_ref : effectiveClientSecretRef;
  let pinnedTenantId = preserveIssuingApp ? existingConfig.tenant_id : effectiveTenantId;

  if (preserveIssuingApp && issuer) {
    // Same app, explicit choice: let the selected profile's (possibly rotated)
    // secret and secret reference flow through so rotation needs no reconnect.
    if (effectiveClientSecretRef) pinnedClientSecretRef = effectiveClientSecretRef;
    if (effectiveProfileId) pinnedProfileId = effectiveProfileId;
    if (effectiveClientSecret) pinnedClientSecret = effectiveClientSecret;
  }

  // Upsert config while preserving existing sensitive/webhook fields when incoming values are NULL
  const msConfigRows = await tenantDb(trx, tenant)
    .table('microsoft_email_provider_config')
    .insert({
      email_provider_id: providerId,
      tenant,
      client_id: pinnedClientId,
      client_secret: pinnedClientSecret,
      microsoft_profile_id: pinnedProfileId,
      client_secret_ref: pinnedClientSecretRef,
      tenant_id: pinnedTenantId,
      redirect_uri: effectiveRedirectUri,
      auto_process_emails: config.auto_process_emails,
      max_emails_per_sync: config.max_emails_per_sync,
      folder_filters: JSON.stringify(config.folder_filters || []),
      access_token: config.access_token || null,
      refresh_token: config.refresh_token || null,
      token_expires_at: config.token_expires_at || null,
      webhook_subscription_id: null,
      webhook_expires_at: null,
      webhook_verification_token: null,
      delivery_mode: 'polling',
      webhook_silent_runs: 0,
      next_subscription_probe_at: null,
      created_at: now,
      updated_at: now,
    })
    .onConflict(['email_provider_id', 'tenant'])
    .merge({
      // A settings save commonly has no new token. In that case retain the
      // credentials that issued the stored refresh token; switching the pin to
      // a newly-bound profile would make that token irredeemable.
      client_id: pinnedClientId,
      client_secret: pinnedClientSecret,
      microsoft_profile_id: pinnedProfileId,
      client_secret_ref: pinnedClientSecretRef,
      tenant_id: pinnedTenantId,
      redirect_uri: effectiveRedirectUri,
      auto_process_emails: config.auto_process_emails,
      max_emails_per_sync: config.max_emails_per_sync,
      folder_filters: JSON.stringify(config.folder_filters || []),
      access_token: trx.raw('COALESCE(EXCLUDED.access_token, microsoft_email_provider_config.access_token)'),
      refresh_token: trx.raw('COALESCE(EXCLUDED.refresh_token, microsoft_email_provider_config.refresh_token)'),
      token_expires_at: trx.raw('COALESCE(EXCLUDED.token_expires_at, microsoft_email_provider_config.token_expires_at)'),
      webhook_subscription_id: trx.raw(
        'COALESCE(EXCLUDED.webhook_subscription_id, microsoft_email_provider_config.webhook_subscription_id)'
      ),
      webhook_expires_at: trx.raw('COALESCE(EXCLUDED.webhook_expires_at, microsoft_email_provider_config.webhook_expires_at)'),
      webhook_verification_token: trx.raw(
        'COALESCE(EXCLUDED.webhook_verification_token, microsoft_email_provider_config.webhook_verification_token)'
      ),
      updated_at: now,
    })
    .returning('*') as unknown as MicrosoftEmailProviderConfig[];
  const [msConfig] = msConfigRows;
  
  if (msConfig) {
    // For jsonb columns, PostgreSQL automatically parses the JSON, so no need to JSON.parse
    msConfig.folder_filters = msConfig.folder_filters || [];
  }
  
  return msConfig;
}

/**
 * Persist Google email provider configuration
 */
async function persistGoogleConfig(
  trx: any,
  tenant: string,
  providerId: string,
  config?: Omit<GoogleEmailProviderConfig, 'email_provider_id' | 'tenant' | 'created_at' | 'updated_at'>
): Promise<GoogleEmailProviderConfig | undefined> {
  if (!config) return undefined;
  if (!tenant) throwExpectedEmailProviderError('Tenant context is required to save Google email configuration');

  // Google is always tenant-owned (CE and EE): credentials must come from tenant secrets.
  // We will not store OAuth client credentials in the DB.
  const secretProvider = await getSecretProviderInstance();

  // Allow a transitional path where config includes creds, but immediately persist them into tenant secrets.
  const tenantClientId = await secretProvider.getTenantSecret(tenant, 'google_client_id');
  const tenantClientSecret = await secretProvider.getTenantSecret(tenant, 'google_client_secret');

  const effectiveClientId = tenantClientId || config.client_id || null;
  const effectiveClientSecret = tenantClientSecret || config.client_secret || null;

  if (config.client_id && !tenantClientId) {
    await secretProvider.setTenantSecret(tenant, 'google_client_id', String(config.client_id).trim());
  }
  if (config.client_secret && !tenantClientSecret) {
    await secretProvider.setTenantSecret(tenant, 'google_client_secret', String(config.client_secret).trim());
  }

  const tenantProjectId = await secretProvider.getTenantSecret(tenant, 'google_project_id');
  const effectiveProjectId = tenantProjectId || config.project_id || null;
  if (config.project_id && !tenantProjectId) {
    await secretProvider.setTenantSecret(tenant, 'google_project_id', String(config.project_id).trim());
  }

  if (!effectiveClientId || !effectiveClientSecret) {
    throwExpectedEmailProviderError('Google OAuth is not configured for this tenant. Configure Google settings first.');
  }
  if (!effectiveProjectId) {
    throwExpectedEmailProviderError('Google Cloud project ID is not configured for this tenant. Configure Google settings first.');
  }

  // LEVERAGE: pattern base-url-resolution — fourth site deriving a public base
  // URL from env-or-app-secret; the Gmail Pub/Sub path now owns one in
  // utils/email/gmailPubSub, but OAuth redirect URIs still hand-roll it.
  const baseUrl =
    process.env.NEXT_PUBLIC_BASE_URL ||
    (await secretProvider.getAppSecret('NEXT_PUBLIC_BASE_URL')) ||
    process.env.NEXTAUTH_URL ||
    (await secretProvider.getAppSecret('NEXTAUTH_URL')) ||
    'http://localhost:3000';
  const effectiveRedirectUri = `${baseUrl}/api/auth/google/callback`;

  // Topic and subscription names only depend on the tenant. Resolving the push
  // base URL is left to configureGmailProvider, which is the step that has to
  // fail loudly when the instance is not publicly reachable.
  const pubsubNames = {
    topicName: gmailTopicName(tenant),
    subscriptionName: gmailSubscriptionName(tenant),
  };

  // Prepare config payload
  const labelFiltersArray = config.label_filters || [];
  const configPayload = {
    email_provider_id: providerId,
    tenant,
    client_id: null,
    client_secret: null,
    project_id: effectiveProjectId,
    redirect_uri: effectiveRedirectUri,
    pubsub_topic_name: pubsubNames.topicName,
    pubsub_subscription_name: pubsubNames.subscriptionName,
    auto_process_emails: config.auto_process_emails,
    max_emails_per_sync: config.max_emails_per_sync,
    label_filters: JSON.stringify(labelFiltersArray),
    access_token: config.access_token,
    refresh_token: config.refresh_token,
    token_expires_at: config.token_expires_at,
    history_id: config.history_id,
    watch_expiration: config.watch_expiration,
    updated_at: trx.fn.now()
  };
  
  const now = new Date();

  const googleConfigRows = await tenantDb(trx, tenant)
    .table('google_email_provider_config')
    .insert({
      email_provider_id: providerId,
      tenant,
      client_id: configPayload.client_id,
      client_secret: configPayload.client_secret,
      project_id: configPayload.project_id,
      redirect_uri: configPayload.redirect_uri,
      pubsub_topic_name: configPayload.pubsub_topic_name,
      pubsub_subscription_name: configPayload.pubsub_subscription_name,
      auto_process_emails: configPayload.auto_process_emails,
      max_emails_per_sync: configPayload.max_emails_per_sync,
      label_filters: configPayload.label_filters,
      access_token: configPayload.access_token || null,
      refresh_token: configPayload.refresh_token || null,
      token_expires_at: configPayload.token_expires_at || null,
      history_id: configPayload.history_id || null,
      watch_expiration: configPayload.watch_expiration || null,
      created_at: now,
      updated_at: now,
    })
    .onConflict(['email_provider_id', 'tenant'])
    .merge({
      // client_id is deliberately not merged: the OAuth callback records the
      // client that issued the refresh token there, and a settings save must
      // not erase it.
      client_secret: configPayload.client_secret,
      project_id: configPayload.project_id,
      redirect_uri: configPayload.redirect_uri,
      pubsub_topic_name: configPayload.pubsub_topic_name,
      pubsub_subscription_name: configPayload.pubsub_subscription_name,
      auto_process_emails: configPayload.auto_process_emails,
      max_emails_per_sync: configPayload.max_emails_per_sync,
      label_filters: configPayload.label_filters,
      access_token: trx.raw('COALESCE(EXCLUDED.access_token, google_email_provider_config.access_token)'),
      refresh_token: trx.raw('COALESCE(EXCLUDED.refresh_token, google_email_provider_config.refresh_token)'),
      token_expires_at: trx.raw('COALESCE(EXCLUDED.token_expires_at, google_email_provider_config.token_expires_at)'),
      history_id: trx.raw('COALESCE(EXCLUDED.history_id, google_email_provider_config.history_id)'),
      watch_expiration: trx.raw('COALESCE(EXCLUDED.watch_expiration, google_email_provider_config.watch_expiration)'),
      updated_at: now,
    })
    .returning('*') as unknown as GoogleEmailProviderConfig[];
  const [googleConfig] = googleConfigRows;
  
  if (googleConfig) {
    // For jsonb columns, PostgreSQL automatically parses the JSON, so no need to JSON.parse
    googleConfig.label_filters = googleConfig.label_filters || [];
  }
  
  return googleConfig;
}

/**
 * Persist IMAP email provider configuration
 */
async function persistImapConfig(
  trx: any,
  tenant: string,
  providerId: string,
  config?: Omit<ImapEmailProviderConfig, 'email_provider_id' | 'tenant' | 'created_at' | 'updated_at' | 'credential_generation'>
): Promise<{
  config: ImapEmailProviderConfig | undefined;
  reconnectRequired: boolean;
  secretWrites: Array<{ key: string; value: string }>;
  credentialGeneration: string | null;
  retiredCredentialGeneration: string | null;
  stagedCredentialGeneration: string | null;
}> {
  if (!config) return { config: undefined, reconnectRequired: false, secretWrites: [], credentialGeneration: null, retiredCredentialGeneration: null, stagedCredentialGeneration: null };
  if (!tenant) throwExpectedEmailProviderError('Tenant context is required to save IMAP email configuration');

  // Both OAuth endpoints receive tokens or client credentials, so they must
  // satisfy the outbound URL policy before they are ever stored.
  for (const [label, url] of [
    ['token URL', config.oauth_token_url],
    ['authorize URL', config.oauth_authorize_url],
  ] as const) {
    if (!url) continue;
    try {
      await assertSafeOutboundUrl(url);
    } catch (error) {
      if (error instanceof UnsafeOutboundUrlError) {
        throwExpectedEmailProviderError(`IMAP OAuth ${label} is not allowed: ${error.message}`);
      }
      throw error;
    }
  }

  // undefined = keep the stored list (a stale/older client that does not send the field must
  // not wipe trust); null or [] = clear it explicitly; otherwise validated + canonicalized.
  const trustedAuthservIds = config.trusted_authserv_ids === undefined
    ? undefined
    : (() => {
        try {
          return parseTrustedAuthservIdsForWrite(config.trusted_authserv_ids);
        } catch (error) {
          throwExpectedEmailProviderError(error instanceof Error ? error.message : String(error));
        }
      })();

  try {
    await validateOutboundHost(config.host, Number(config.port));
  } catch (error) {
    if (error instanceof UnsafeOutboundAddressError) {
      throwExpectedEmailProviderError(`IMAP destination is not allowed: ${error.message}`);
    }
    throw error;
  }

  const secretProvider = await getSecretProviderInstance();

  // Credentials are bound to the complete IMAP destination and authentication
  // identity, not only the OAuth issuer.
  const existing = await tenantDb(trx, tenant)
    .table('imap_email_provider_config')
    .where({ email_provider_id: providerId })
    .forUpdate()
    .first();
  const incomingClientSecret =
    typeof config.oauth_client_secret === 'string' && config.oauth_client_secret.length > 0
      ? config.oauth_client_secret
      : null;
  const normalizeHost = (value: unknown) => typeof value === 'string'
    ? normalizeOutboundHostname(value.trim())
    : null;
  const normalizeOAuthUrl = (value: unknown) => {
    if (typeof value !== 'string' || value.trim() === '') return null;
    try {
      return new URL(value).toString();
    } catch {
      return value;
    }
  };
  const oldOauth = existing
    ? await getImapOauthAuthorizationCredentials({ ...existing, id: providerId, tenant })
    : { clientSecret: null, refreshToken: null };
  const issuerChanged = Boolean(existing && (
    normalizeOAuthUrl(existing.oauth_token_url) !== normalizeOAuthUrl(config.oauth_token_url) ||
    normalizeOAuthUrl(existing.oauth_authorize_url) !== normalizeOAuthUrl(config.oauth_authorize_url) ||
    (existing.oauth_client_id ?? null) !== (config.oauth_client_id || null)
  ));
  const acceptedClientSecret = issuerChanged ? null : incomingClientSecret;
  // Filling a cleared application-secret slot is part of reauthorization;
  // it must not invalidate the replacement mailbox credentials supplied with it.
  const clientSecretChanged = Boolean(existing && incomingClientSecret !== null &&
    incomingClientSecret !== oldOauth.clientSecret && !existing.oauth_reauthorization_required &&
    (oldOauth.clientSecret || isImapOauthCredentialIssuerBound(existing)));
  const credentialScopeChanged = Boolean(existing && (
    normalizeHost(existing.host) !== normalizeHost(config.host) ||
    Number(existing.port) !== Number(config.port) ||
    Boolean(existing.secure ?? true) !== Boolean(config.secure ?? true) ||
    Boolean(existing.allow_starttls ?? false) !== Boolean(config.allow_starttls ?? false) ||
    (existing.username ?? null) !== (config.username || null) ||
    (existing.auth_type ?? null) !== (config.auth_type ?? null) ||
    normalizeOAuthUrl(existing.oauth_token_url) !== normalizeOAuthUrl(config.oauth_token_url) ||
    normalizeOAuthUrl(existing.oauth_authorize_url) !== normalizeOAuthUrl(config.oauth_authorize_url) ||
    (existing.oauth_client_id ?? null) !== (config.oauth_client_id || null) ||
    clientSecretChanged
  ));
  const tokenEndpointChanged = credentialScopeChanged;
  const credentialsInvalidated = credentialScopeChanged || Boolean(existing?.oauth_reauthorization_required && !config.refresh_token);
  const credentialsWillBeIssuerBound = !credentialsInvalidated && Boolean(
    (existing && isImapOauthCredentialIssuerBound(existing)) || config.refresh_token
  );
  const credentialsTokenUrl = credentialsWillBeIssuerBound ? config.oauth_token_url ?? null : null;
  const explicitPasswordReplacement = typeof config.password === 'string' && config.password.length > 0;
  const explicitRefreshTokenReplacement = typeof config.refresh_token === 'string' && config.refresh_token.length > 0;
  const replaceClientSecret = acceptedClientSecret !== null &&
    (!existing || credentialScopeChanged || acceptedClientSecret !== oldOauth.clientSecret);
  const credentialReplacement = explicitPasswordReplacement || explicitRefreshTokenReplacement;
  const rotateGeneration = !existing || credentialScopeChanged || credentialReplacement || replaceClientSecret || (!existing.credential_generation && incomingClientSecret !== null);
  const credentialsSecretVersion = credentialsWillBeIssuerBound ? (rotateGeneration ? 1 : Number(existing?.oauth_credentials_secret_version || 0)) : 0;
  const credentialGeneration = rotateGeneration
    ? randomUUID()
    : existing.credential_generation ?? null;

  // IMAP runtime tuning is configured via env (not exposed in UI).
  const maxEmailsPerSync = Number(process.env.IMAP_MAX_EMAILS_PER_SYNC || 5);
  const connectionTimeoutMs = Number(process.env.IMAP_CONNECTION_TIMEOUT_MS || 10_000);
  const socketKeepalive = (process.env.IMAP_SOCKET_KEEPALIVE || 'true') !== 'false';

  const secretWrites: Array<{ key: string; value: string }> = [];
  // A generation is the database-published credential pointer. When rotating
  // on an unchanged scope, copy untouched credentials into the new namespace;
  // never mutate the namespace selected by the currently committed row.
  if (existing && !credentialScopeChanged && rotateGeneration) {
    for (const kind of ['password', 'refresh_token', 'oauth_client_secret'] as const) {
      if ((kind === 'password' && explicitPasswordReplacement) ||
          (kind === 'refresh_token' && explicitRefreshTokenReplacement) ||
          (kind === 'oauth_client_secret' && replaceClientSecret)) continue;
      const value = kind === 'password'
        ? await getImapCredentialSecret(secretProvider, tenant, providerId, kind, existing.credential_generation)
        : kind === 'refresh_token' ? oldOauth.refreshToken : oldOauth.clientSecret;
      if (value) secretWrites.push({ key: imapCredentialSecretKey(kind, providerId, credentialGeneration), value });
    }
  }
  if (config.password && typeof config.password === 'string') {
    secretWrites.push({ key: imapCredentialSecretKey('password', providerId, credentialGeneration), value: config.password });
  }
  if (replaceClientSecret) {
    secretWrites.push({ key: imapCredentialSecretKey('oauth_client_secret', providerId, credentialGeneration), value: acceptedClientSecret! });
  }
  if (!credentialScopeChanged && config.refresh_token && typeof config.refresh_token === 'string') {
    secretWrites.push({ key: imapCredentialSecretKey('refresh_token', providerId, credentialGeneration), value: config.refresh_token });
  }

  const folderFiltersArray = config.folder_filters || [];

  const now = new Date();

  const imapConfigRows = await tenantDb(trx, tenant)
    .table('imap_email_provider_config')
    .insert({
      email_provider_id: providerId,
      tenant,
      host: config.host,
      port: config.port,
      secure: config.secure ?? true,
      allow_starttls: config.allow_starttls ?? false,
      auth_type: config.auth_type,
      username: config.username,
      auto_process_emails: config.auto_process_emails ?? true,
      max_emails_per_sync: maxEmailsPerSync,
      folder_filters: JSON.stringify(folderFiltersArray),
      trusted_authserv_ids: trustedAuthservIds?.length ? JSON.stringify(trustedAuthservIds) : null,
      oauth_authorize_url: config.oauth_authorize_url || null,
      oauth_token_url: config.oauth_token_url ?? existing?.oauth_token_url ?? null,
      oauth_credentials_token_url: credentialsTokenUrl,
      oauth_credentials_secret_version: credentialsSecretVersion,
      oauth_reauthorization_required: tokenEndpointChanged
        ? true
        : credentialsWillBeIssuerBound
          ? false
          : Boolean(existing?.oauth_reauthorization_required),
      oauth_client_id: config.oauth_client_id || null,
      credential_generation: credentialGeneration,
      oauth_client_secret: acceptedClientSecret,
      oauth_scopes: config.oauth_scopes || null,
      access_token: credentialsInvalidated ? null : (config.access_token || null),
      refresh_token: credentialsInvalidated ? null : (config.refresh_token || null),
      token_expires_at: credentialsInvalidated ? null : (config.token_expires_at || null),
      uid_validity: config.uid_validity || null,
      last_uid: config.last_uid || null,
      last_seen_at: config.last_seen_at || null,
      last_sync_at: config.last_sync_at || null,
      last_error: config.last_error || null,
      connection_timeout_ms: connectionTimeoutMs,
      socket_keepalive: socketKeepalive,
      created_at: now,
      updated_at: now,
    })
    .onConflict(['email_provider_id', 'tenant'])
    .merge({
      host: config.host,
      port: config.port,
      secure: config.secure ?? true,
      allow_starttls: config.allow_starttls ?? false,
      auth_type: config.auth_type,
      username: config.username,
      auto_process_emails: config.auto_process_emails ?? true,
      max_emails_per_sync: maxEmailsPerSync,
      folder_filters: JSON.stringify(folderFiltersArray),
      // Conflict/merge: omitted keeps the stored column; an explicit empty list clears it.
      trusted_authserv_ids: trustedAuthservIds === undefined
        ? trx.raw('imap_email_provider_config.trusted_authserv_ids')
        : trustedAuthservIds.length ? JSON.stringify(trustedAuthservIds) : null,
      oauth_authorize_url: config.oauth_authorize_url || null,
      oauth_token_url: config.oauth_token_url ?? existing?.oauth_token_url ?? null,
      oauth_credentials_token_url: credentialsInvalidated
        ? null
        : credentialsTokenUrl ?? trx.raw('COALESCE(EXCLUDED.oauth_credentials_token_url, imap_email_provider_config.oauth_credentials_token_url)'),
      oauth_credentials_secret_version: credentialsInvalidated
        ? 0
        : trx.raw('GREATEST(EXCLUDED.oauth_credentials_secret_version, imap_email_provider_config.oauth_credentials_secret_version)'),
      oauth_reauthorization_required: tokenEndpointChanged
        ? true
        : credentialsWillBeIssuerBound
          ? false
          : trx.raw('imap_email_provider_config.oauth_reauthorization_required'),
      oauth_client_id: config.oauth_client_id || null,
      credential_generation: credentialGeneration,
      // A blank/undefined secret means "keep the stored one" only for the same
      // credential scope.
      oauth_client_secret: credentialScopeChanged
        ? acceptedClientSecret
        : trx.raw('COALESCE(EXCLUDED.oauth_client_secret, imap_email_provider_config.oauth_client_secret)'),
      oauth_scopes: config.oauth_scopes || null,
      connection_timeout_ms: trx.raw('COALESCE(EXCLUDED.connection_timeout_ms, imap_email_provider_config.connection_timeout_ms)'),
      socket_keepalive: trx.raw('COALESCE(EXCLUDED.socket_keepalive, imap_email_provider_config.socket_keepalive)'),
      // Scope changed: tokens are discarded outright (no COALESCE) so they can
      // never be replayed against the new destination or issuer.
      access_token: credentialsInvalidated
        ? null
        : trx.raw('COALESCE(EXCLUDED.access_token, imap_email_provider_config.access_token)'),
      refresh_token: credentialsInvalidated
        ? null
        : trx.raw('COALESCE(EXCLUDED.refresh_token, imap_email_provider_config.refresh_token)'),
      token_expires_at: credentialsInvalidated
        ? null
        : trx.raw('COALESCE(EXCLUDED.token_expires_at, imap_email_provider_config.token_expires_at)'),
      uid_validity: trx.raw('COALESCE(EXCLUDED.uid_validity, imap_email_provider_config.uid_validity)'),
      last_uid: trx.raw('COALESCE(EXCLUDED.last_uid, imap_email_provider_config.last_uid)'),
      last_seen_at: trx.raw('COALESCE(EXCLUDED.last_seen_at, imap_email_provider_config.last_seen_at)'),
      last_sync_at: trx.raw('COALESCE(EXCLUDED.last_sync_at, imap_email_provider_config.last_sync_at)'),
      last_error: trx.raw('COALESCE(EXCLUDED.last_error, imap_email_provider_config.last_error)'),
      updated_at: now,
    })
    .returning('*') as unknown as ImapEmailProviderConfig[];
  const [imapConfig] = imapConfigRows;

  if (imapConfig) {
    imapConfig.folder_filters = imapConfig.folder_filters || [];
    imapConfig.trusted_authserv_ids = imapConfig.trusted_authserv_ids ?? [];
  }

  return {
    config: imapConfig,
    reconnectRequired: credentialScopeChanged,
    secretWrites,
    credentialGeneration,
    retiredCredentialGeneration: rotateGeneration ? existing?.credential_generation ?? null : null,
    stagedCredentialGeneration: rotateGeneration ? credentialGeneration : null,
  };
}

async function applyImapSecretWrites(tenant: string, writes: Array<{ key: string; value: string }>): Promise<void> {
  if (writes.length === 0) return;
  const secretProvider = await getSecretProviderInstance();
  for (const { key, value } of writes) await secretProvider.setTenantSecret(tenant, key, value);
}

async function retireImapCredentialsAfterCommit(
  tenant: string,
  providerId: string,
  retiredGeneration: string | null,
  generationPublished: string | null,
  cleanLegacyKeys: boolean
): Promise<void> {
  if (!retiredGeneration && !cleanLegacyKeys) return;
  try {
    const { knex } = await createTenantKnex();
    const committed = await tenantDb(knex, tenant)
      .table('imap_email_provider_config')
      .where({ email_provider_id: providerId })
      .first();
    // A later committed operation may still select this generation. Recheck
    // the database pointer before retiring it so cleanup cannot break it.
    if (!committed || (retiredGeneration && committed.credential_generation === retiredGeneration)) return;
    const secretProvider = await getSecretProviderInstance();
    if (retiredGeneration) {
      for (const kind of ['password', 'refresh_token', 'oauth_client_secret', 'access_token'] as const) {
        await secretProvider.deleteTenantSecret(tenant, imapCredentialSecretKey(kind, providerId, retiredGeneration));
      }
    }
    if (cleanLegacyKeys && generationPublished) {
      for (const kind of ['password', 'refresh_token', 'oauth_client_secret', 'access_token'] as const) {
        await secretProvider.deleteTenantSecret(tenant, imapCredentialSecretKey(kind, providerId));
      }
    }
  } catch (error) {
    // Cleanup is best-effort after commit: a storage outage must not turn a
    // committed configuration into an apparent rollback.
    console.warn('Failed to retire superseded IMAP credentials after commit:', error);
  }
}

async function discardUnpublishedImapCredentials(
  tenant: string,
  providerId: string,
  generation: string | null
): Promise<void> {
  if (!generation) return;
  try {
    const { knex } = await createTenantKnex();
    const committed = await tenantDb(knex, tenant)
      .table('imap_email_provider_config')
      .where({ email_provider_id: providerId })
      .first();
    if (committed?.credential_generation === generation) return;
    const secretProvider = await getSecretProviderInstance();
    for (const kind of ['password', 'refresh_token', 'oauth_client_secret', 'access_token'] as const) {
      await secretProvider.deleteTenantSecret(tenant, imapCredentialSecretKey(kind, providerId, generation));
    }
  } catch (error) {
    console.warn('Failed to discard unpublished IMAP credentials:', error);
  }
}

/**
 * Finalize Google provider setup with Pub/Sub and Gmail watch
 */

export const getEmailProviders = withAuth(async (
  user,
  { tenant }
): Promise<{ providers: PublicEmailProvider[]; error?: string }> => {
  const { knex } = await createTenantKnex();
  const access = await requireOutboundEmailReader(user, knex);
  if (!access.allowed) return { providers: [], error: access.message };
  const db = tenantDb(knex, tenant);
  
  try {
    const providers = await db.table('email_providers')
      .orderBy('created_at', 'desc')
      .select(PROVIDER_COLUMNS) as unknown as ProviderRow[];

    const idsByVendor = { google: [] as string[], microsoft: [] as string[], imap: [] as string[] };
    for (const provider of providers) {
      const { providerType, id } = provider;
      if (providerType === 'google' || providerType === 'microsoft' || providerType === 'imap') {
        idsByVendor[providerType].push(id);
      }
    }

    const googleConfigs = idsByVendor.google.length
      ? await db.table<GoogleEmailProviderConfig>('google_email_provider_config')
          .whereIn('email_provider_id', idsByVendor.google)
          .select(
            'email_provider_id',
            'tenant',
            'client_id',
            'project_id',
            'redirect_uri',
            'pubsub_topic_name',
            'pubsub_subscription_name',
            'auto_process_emails',
            'max_emails_per_sync',
            'label_filters',
            'token_expires_at',
            'history_id',
            'watch_expiration',
            'last_push_received_at',
            'created_at',
            'updated_at'
          )
      : [];
    const microsoftConfigs = idsByVendor.microsoft.length
      ? await db.table<MicrosoftEmailProviderConfig>('microsoft_email_provider_config')
          .whereIn('email_provider_id', idsByVendor.microsoft)
          .select(
            'email_provider_id',
            'tenant',
            'client_id',
            'microsoft_profile_id',
            'tenant_id',
            'redirect_uri',
            'auto_process_emails',
            'max_emails_per_sync',
            'folder_filters',
            'token_expires_at',
            'webhook_subscription_id',
            'webhook_expires_at',
            'last_subscription_renewal',
            'delivery_mode',
            'last_webhook_delivery_at',
            'webhook_silent_runs',
            'next_subscription_probe_at',
            'created_at',
            'updated_at'
          )
      : [];
    const imapConfigs = idsByVendor.imap.length
      ? await db.table<ImapEmailProviderConfig>('imap_email_provider_config')
          .whereIn('email_provider_id', idsByVendor.imap)
          .select(
            'email_provider_id',
            'tenant',
            'host',
            'port',
            'secure',
            'allow_starttls',
            'auth_type',
            'username',
            'auto_process_emails',
            'max_emails_per_sync',
            'folder_filters',
            'trusted_authserv_ids',
            'oauth_authorize_url',
            'oauth_token_url',
            'oauth_credentials_token_url',
            'oauth_credentials_secret_version',
            'credential_generation',
            'oauth_reauthorization_required',
            'oauth_client_id',
            'oauth_scopes',
            'access_token',
            'refresh_token',
            'token_expires_at',
            'uid_validity',
            'last_uid',
            'folder_state',
            'last_processed_message_id',
            'server_capabilities',
            'lease_owner',
            'lease_expires_at',
            'connection_timeout_ms',
            'socket_keepalive',
            'last_seen_at',
            'last_sync_at',
            'last_error',
            'created_at',
            'updated_at'
          )
      : [];

    const googleById = new Map(googleConfigs.map((config) => [config.email_provider_id, config]));
    const microsoftById = new Map(microsoftConfigs.map((config) => [config.email_provider_id, config]));
    const imapById = new Map(imapConfigs.map((config) => [config.email_provider_id, config]));

    // The public projection accepts the list selections with credentials omitted.
    for (const provider of providers) {
      if (provider.providerType === 'microsoft') {
        const msConfig = microsoftById.get(provider.id);
        if (msConfig) {
          msConfig.folder_filters = msConfig.folder_filters || [];
          provider.microsoftConfig = msConfig as MicrosoftEmailProviderConfig;
        }
      } else if (provider.providerType === 'google') {
        const googleConfig = googleById.get(provider.id);
        if (googleConfig) {
          googleConfig.label_filters = googleConfig.label_filters || [];
          provider.googleConfig = googleConfig as GoogleEmailProviderConfig;
        }
      } else if (provider.providerType === 'imap') {
        const imapConfig = imapById.get(provider.id);
        if (imapConfig) {
          imapConfig.folder_filters = imapConfig.folder_filters || [];
          if (
            imapConfig.oauth_credentials_token_url === imapConfig.oauth_token_url &&
            imapConfig.oauth_token_url
          ) {
            const names = getImapOauthSecretNames(imapConfig);
            const secrets = await getSecretProviderInstance();
            const storedRefreshToken = await secrets.getTenantSecret(tenant, names.refreshToken);
            if (storedRefreshToken) imapConfig.refresh_token = storedRefreshToken;
          }
          provider.imapConfig = imapConfig;
        }
      }
    }

    // Secrets stay server-side: only the explicit projection leaves this action.
    return { providers: providers.map(toPublicProvider) };
  } catch (error) {
    console.error('Failed to load email providers:', error);
    // Return empty array if table doesn't exist yet
    return { providers: [] };
  }
});

export const upsertEmailProvider = withAuth(async (
  user,
  { tenant },
  data: {
  tenant: string;
  providerType: string;
  providerName: string;
  senderDisplayName?: string | null;
  mailbox: string;
  isActive: boolean;
  inboundTicketDefaultsId?: string;
  microsoftConfig?: MicrosoftEmailProviderConfigInput;
  microsoftIssuer?: MicrosoftEmailIssuerChoice;
  googleConfig?: Omit<GoogleEmailProviderConfig, 'email_provider_id' | 'tenant' | 'created_at' | 'updated_at'>;
  imapConfig?: Omit<ImapEmailProviderConfig, 'email_provider_id' | 'tenant' | 'created_at' | 'updated_at' | 'credential_generation'>;
},
  skipAutomation?: boolean
): Promise<EmailProviderSetupActionResult> => {
  const { knex } = await createTenantKnex();
  const access = await requireOutboundEmailAdmin(user, knex);
  if (!access.allowed) return actionError(access.message, PERMISSION_DENIED_KEY);

  const result: InternalSetupResult = {
    provider: null as unknown as EmailProvider,
    setupWarnings: []
  };
  let imapGenerationToDiscard: string | null = null;
  let retiredImapGeneration: string | null = null;
  let publishedImapGeneration: string | null = null;
  let imapProviderId: string | null = null;

  const imapState = { oauthTokenEndpointChanged: false };
  try {
    const provider = await knex.transaction(async (trx): Promise<EmailProvider> => {
      const base = await getOrCreateProvider(trx, tenant, data);
      imapProviderId = base.id;

      if (data.providerType === 'microsoft') {
        base.microsoftConfig = await persistMicrosoftConfig(
          trx,
          tenant,
          base.id,
          data.microsoftConfig,
          data.microsoftIssuer
        );
      } else if (data.providerType === 'google') {
        base.googleConfig = await persistGoogleConfig(trx, tenant, base.id, data.googleConfig);
      } else if (data.providerType === 'imap') {
        const imap = await persistImapConfig(trx, tenant, base.id, data.imapConfig);
        base.imapConfig = imap.config;
        imapGenerationToDiscard = imap.stagedCredentialGeneration;
        publishedImapGeneration = imap.credentialGeneration;
        retiredImapGeneration = imap.retiredCredentialGeneration;
        await applyImapSecretWrites(tenant, imap.secretWrites);
        if (imap.reconnectRequired) { result.reconnectRequired = true; imapState.oauthTokenEndpointChanged = true; }
        await auditLog(trx, {
          tenant: tenant,
          userId: user.user_id,
          operation: 'upsert',
          tableName: 'imap_email_provider_config',
          recordId: base.id,
          changedData: {
            auth_type: data.imapConfig?.auth_type,
            username: data.imapConfig?.username,
            folder_filters: data.imapConfig?.folder_filters,
            trusted_authserv_ids: data.imapConfig?.trusted_authserv_ids,
          },
          details: {
            providerId: base.id,
            tenant,
          }
        });
      }

      return base;
    });

    await retireImapCredentialsAfterCommit(tenant, provider.id, retiredImapGeneration, publishedImapGeneration, imapGenerationToDiscard !== null);
    imapGenerationToDiscard = null;
    result.provider = provider;
    if (imapState.oauthTokenEndpointChanged) {
      result.reconnectRequired = true;
      result.setupWarnings = [
        ...(result.setupWarnings || []),
        'The IMAP destination or authentication settings changed, so stored credentials were cleared. Reconnect the mailbox by re-entering the password or reconnecting OAuth.',
      ];
    }

    if (!skipAutomation && data.providerType === 'google' && provider.googleConfig) {
      const secretProvider = await getSecretProviderInstance();
      const effectiveProjectId =
        (await secretProvider.getTenantSecret(tenant, 'google_project_id')) ||
        data.googleConfig?.project_id;

      if (effectiveProjectId) {
        const gmailResult = await configureGmailProvider({
          tenant,
          providerId: provider.id,
          projectId: effectiveProjectId
        });

        if (gmailResult.success) {
          // Update returned provider state to reflect side-effects
          provider.lastSyncAt = new Date().toISOString();
          provider.status = 'connected';
        } else {
          // Setup failed - record the error
          result.setupError = gmailResult.error || 'Gmail setup failed';
          provider.status = 'error';
        }

        // A failed auth-failure recovery leaves the mailbox ingestion-paused
        // even when the rest of the setup succeeded; never report connected.
        if (gmailResult.authFailureRecovery === 'failed') {
          provider.status = 'error';
          if (!result.setupError) {
            result.setupError = gmailResult.error || 'Gmail reconnection failed. Reconnect the mailbox and try again.';
          }
        }

        // Add any warnings
        if (gmailResult.warnings && gmailResult.warnings.length > 0) {
          result.setupWarnings = [...(result.setupWarnings || []), ...gmailResult.warnings];
        }
      }
    }

    if (!skipAutomation && data.providerType === 'microsoft' && provider.microsoftConfig) {
      try {
        const service = new EmailProviderService();
        await service.initializeProviderWebhook(provider.id, tenant);
        // Update returned provider state to reflect side-effects
        provider.lastSyncAt = new Date().toISOString();
        provider.status = 'connected';
      } catch (error) {
        console.error('Failed to initialize Microsoft webhook:', error);
        // Record the error so the UI can display it
        result.setupError = microsoft365ActionErrorMessage(
          error,
          'Failed to initialize Microsoft webhook. Check Microsoft 365 settings and try again.'
        );
        provider.status = 'error';
      }
    }

    return { ...result, provider: toPublicProvider(result.provider) };
  } catch (error) {
    if (imapProviderId) await discardUnpublishedImapCredentials(tenant, imapProviderId, imapGenerationToDiscard);
    if (error instanceof ExpectedEmailProviderActionError) {
      return actionError(error.message);
    }
    if (error instanceof MicrosoftEmailIssuerError) {
      return emailProviderActionError(error.message, error.code);
    }
    console.error('Unexpected failure while upserting email provider:', error);
    return actionError('Failed to save email provider. Please review the settings and try again.', 'msp/email-providers:errors.provider.saveFailed');
  }
});

export const createEmailProvider = withAuth(async (
  user,
  { tenant: _tenant },
  data: {
  tenant: string;
  providerType: string;
  providerName: string;
  senderDisplayName?: string | null;
  mailbox: string;
  isActive: boolean;
  inboundTicketDefaultsId?: string;
  microsoftConfig?: MicrosoftEmailProviderConfigInput;
  microsoftIssuer?: MicrosoftEmailIssuerChoice;
  googleConfig?: Omit<GoogleEmailProviderConfig, 'email_provider_id' | 'tenant' | 'created_at' | 'updated_at'>;
  imapConfig?: Omit<ImapEmailProviderConfig, 'email_provider_id' | 'tenant' | 'created_at' | 'updated_at' | 'credential_generation'>;
},
  skipAutomation?: boolean
): Promise<EmailProviderSetupActionResult> => {
  // Authorize before delegating so a denied caller never reaches upsert's work.
  const { knex } = await createTenantKnex();
  const access = await requireOutboundEmailAdmin(user, knex);
  if (!access.allowed) return actionError(access.message, PERMISSION_DENIED_KEY);
  // Delegate to upsertEmailProvider since they have identical logic
  return upsertEmailProvider(data, skipAutomation);
});

export const updateEmailProvider = withAuth(async (
  user,
  { tenant },
  providerId: string,
  data: {
    tenant: string;
    providerType: string;
    providerName: string;
    senderDisplayName?: string | null;
    mailbox: string;
    isActive: boolean;
    inboundTicketDefaultsId?: string;
    microsoftConfig?: MicrosoftEmailProviderConfigInput;
    microsoftIssuer?: MicrosoftEmailIssuerChoice;
    googleConfig?: Omit<GoogleEmailProviderConfig, 'email_provider_id' | 'tenant' | 'created_at' | 'updated_at'>;
    imapConfig?: Omit<ImapEmailProviderConfig, 'email_provider_id' | 'tenant' | 'created_at' | 'updated_at' | 'credential_generation'>;
  },
  skipAutomation?: boolean
): Promise<EmailProviderSetupActionResult> => {
  const { knex } = await createTenantKnex();
  const access = await requireOutboundEmailAdmin(user, knex);
  if (!access.allowed) return actionError(access.message, PERMISSION_DENIED_KEY);

  const result: InternalSetupResult = {
    provider: null as unknown as EmailProvider,
    setupWarnings: []
  };
  let imapGenerationToDiscard: string | null = null;
  let retiredImapGeneration: string | null = null;
  let publishedImapGeneration: string | null = null;

  const imapState = { oauthTokenEndpointChanged: false };
  try {
    const provider = await knex.transaction(async (trx): Promise<EmailProvider> => {
      const base = await getOrCreateProvider(trx, tenant, data, providerId);

      if (data.providerType === 'microsoft') {
        base.microsoftConfig = await persistMicrosoftConfig(
          trx,
          tenant,
          base.id,
          data.microsoftConfig,
          data.microsoftIssuer
        );
      } else if (data.providerType === 'google') {
        base.googleConfig = await persistGoogleConfig(trx, tenant, base.id, data.googleConfig);
      } else if (data.providerType === 'imap') {
        const imap = await persistImapConfig(trx, tenant, base.id, data.imapConfig);
        base.imapConfig = imap.config;
        imapGenerationToDiscard = imap.stagedCredentialGeneration;
        publishedImapGeneration = imap.credentialGeneration;
        retiredImapGeneration = imap.retiredCredentialGeneration;
        await applyImapSecretWrites(tenant, imap.secretWrites);
        if (imap.reconnectRequired) { result.reconnectRequired = true; imapState.oauthTokenEndpointChanged = true; }
        await auditLog(trx, {
          tenant: tenant,
          userId: user.user_id,
          operation: 'update',
          tableName: 'imap_email_provider_config',
          recordId: base.id,
          changedData: {
            auth_type: data.imapConfig?.auth_type,
            username: data.imapConfig?.username,
            folder_filters: data.imapConfig?.folder_filters,
            trusted_authserv_ids: data.imapConfig?.trusted_authserv_ids,
          },
          details: {
            providerId: base.id,
            tenant,
          }
        });
      }

      return base;
    });

    await retireImapCredentialsAfterCommit(tenant, provider.id, retiredImapGeneration, publishedImapGeneration, imapGenerationToDiscard !== null);
    imapGenerationToDiscard = null;
    result.provider = provider;
    if (imapState.oauthTokenEndpointChanged) {
      result.reconnectRequired = true;
      result.setupWarnings = [
        ...(result.setupWarnings || []),
        'The IMAP destination or authentication settings changed, so stored credentials were cleared. Reconnect the mailbox by re-entering the password or reconnecting OAuth.',
      ];
    }

    // Auth-pause recovery below mutates the provider row after `provider`
    // above was assembled (pause cleared + counters reset, or status flipped
    // to error with the pause left intact). The returned provider must
    // reflect that persisted post-recovery state — returning the stale
    // snapshot keeps the settings banner paused after a successful
    // reconnect.
    const refreshProviderAfterRecovery = async (): Promise<void> => {
      try {
        const { knex: refreshKnex } = await createTenantKnex(tenant);
        const [freshRow] = await tenantDb(refreshKnex, tenant)
          .table('email_providers')
          .where({ id: provider.id })
          .select([
            ...PROVIDER_COLUMNS,
            'inbound_auth_failure_count as inboundAuthFailureCount',
            'inbound_auth_failure_last_at as inboundAuthFailureLastAt',
            'inbound_auth_failure_code as inboundAuthFailureCode',
          ]) as unknown as ProviderRow[];
        if (freshRow) {
          // Transport setup above may stamp lastSyncAt in memory without
          // persisting it (initializeProviderWebhook does not write
          // last_sync_at); keep whichever timestamp is fresher.
          if (
            provider.lastSyncAt &&
            (!freshRow.lastSyncAt || new Date(provider.lastSyncAt) > new Date(freshRow.lastSyncAt))
          ) {
            freshRow.lastSyncAt = provider.lastSyncAt;
          }
          result.provider = { ...provider, ...freshRow };
        }
      } catch (error) {
        // The save/recovery outcome stands; the caller just gets the
        // pre-re-read snapshot, as before this refresh existed.
        console.error('Failed to re-read provider after auth-failure recovery:', error);
      }
    };

    let googleRecoveryAttempted = false;
    let googleAutomationRan = false;

    if (!skipAutomation && data.providerType === 'google' && provider.googleConfig) {
      const secretProvider = await getSecretProviderInstance();
      const effectiveProjectId =
        (await secretProvider.getTenantSecret(tenant, 'google_project_id')) ||
        data.googleConfig?.project_id;

      if (effectiveProjectId) {
        googleAutomationRan = true;
        const gmailResult = await configureGmailProvider({
          tenant,
          providerId: provider.id,
          projectId: effectiveProjectId
        });

        if (gmailResult.success) {
          // Update returned provider state to reflect side-effects
          provider.lastSyncAt = new Date().toISOString();
          provider.status = 'connected';
        } else {
          // Setup failed - record the error
          result.setupError = gmailResult.error || 'Gmail setup failed';
          provider.status = 'error';
        }

        // A failed auth-failure recovery leaves the mailbox ingestion-paused
        // even when the rest of the setup succeeded; never report connected.
        if (gmailResult.authFailureRecovery === 'failed') {
          provider.status = 'error';
          if (!result.setupError) {
            result.setupError = gmailResult.error || 'Gmail reconnection failed. Reconnect the mailbox and try again.';
          }
        }

        // The recovery (resumed or failed) rewrote the provider row; the
        // returned provider must not carry the pre-recovery pause state.
        if (gmailResult.authFailureRecovery !== undefined) {
          googleRecoveryAttempted = true;
        }

        // Add any warnings
        if (gmailResult.warnings && gmailResult.warnings.length > 0) {
          result.setupWarnings = [...(result.setupWarnings || []), ...gmailResult.warnings];
        }
      }
    }

    if (googleRecoveryAttempted) {
      await refreshProviderAfterRecovery();
    }

    if (data.providerType === 'google' && !googleAutomationRan) {
      // A save of an auth_failure-paused Google provider that did not run
      // the transport+recovery path above (skipAutomation=true, no Google
      // config in the payload, or no resolvable project id) must never
      // return success while the pause persists. Mirrors the IMAP and
      // Microsoft branches: skipAutomation skips transport automation only
      // and must not gate auth-pause recovery — recovery validates the
      // credentials and re-establishes delivery itself.
      try {
        const { knex: pausedKnex } = await createTenantKnex(tenant);
        const pausedProvider = await tenantDb(pausedKnex, tenant)
          .table('email_providers')
          .where({ id: provider.id })
          .first('inbound_paused_at', 'inbound_pause_reason');
        if (pausedProvider?.inbound_paused_at && pausedProvider.inbound_pause_reason === 'auth_failure') {
          const { EmailProviderLifecycleService } = await import(
            '@alga-psa/shared/services/email/EmailProviderLifecycleService'
          );
          const recovery = await new EmailProviderLifecycleService().recoverAuthPausedProvider(
            provider.id,
            tenant,
            {}
          );
          if (!recovery.resumed) {
            result.setupError = recovery.error || 'Gmail reconnection failed. Reconnect the mailbox and try again.';
            provider.status = 'error';
          }
          // Recovery rewrote the provider row (pause cleared on success;
          // status/error_message flipped on failure) — re-read it so the
          // returned provider reflects the persisted post-recovery state.
          await refreshProviderAfterRecovery();
        }
      } catch (error) {
        console.error('Google auth-failure recovery after credential update failed:', error);
        result.setupError = 'Gmail reconnection failed. Reconnect the mailbox and try again.';
        provider.status = 'error';
      }
    }

    if (!skipAutomation && data.providerType === 'microsoft' && provider.microsoftConfig) {
      try {
        const service = new EmailProviderService();
        await service.initializeProviderWebhook(provider.id, tenant);
        // Update returned provider state to reflect side-effects
        provider.lastSyncAt = new Date().toISOString();
        provider.status = 'connected';
      } catch (error) {
        console.error('Failed to initialize Microsoft webhook:', error);
        // Record the error so the UI can display it
        result.setupError = microsoft365ActionErrorMessage(
          error,
          'Failed to initialize Microsoft webhook. Check Microsoft 365 settings and try again.'
        );
        provider.status = 'error';
      }
    }

    if (data.providerType === 'microsoft') {
      // An edited Microsoft configuration (e.g. a renewed client secret — the
      // EQUIT scenario) is a reconnect path for a provider auto-paused on
      // repeated auth failures. When the webhook initialization above ran, it
      // already re-established delivery; recovery then reconciles the paused
      // interval and only then clears the pause. Without this, the provider
      // stays paused while its freshly registered webhook feeds gated jobs.
      // This runs even when skipAutomation skipped the webhook setup above:
      // skipping transport automation must not skip lifecycle recovery, but
      // the credentialsValidated/deliveryEstablished hints may only be
      // claimed when that setup actually ran — otherwise recovery validates
      // the credentials itself.
      try {
        const { knex: pausedKnex } = await createTenantKnex(tenant);
        const pausedProvider = await tenantDb(pausedKnex, tenant)
          .table('email_providers')
          .where({ id: provider.id })
          .first('inbound_paused_at', 'inbound_pause_reason');
        if (pausedProvider?.inbound_paused_at && pausedProvider.inbound_pause_reason === 'auth_failure') {
          const { EmailProviderLifecycleService } = await import(
            '@alga-psa/shared/services/email/EmailProviderLifecycleService'
          );
          const webhookInitSucceeded = !skipAutomation && !result.setupError;
          const recovery = await new EmailProviderLifecycleService().recoverAuthPausedProvider(
            provider.id,
            tenant,
            // When the webhook initialization above succeeded, the freshly
            // saved credentials are proven and delivery is re-established;
            // otherwise recovery re-validates the credentials itself and
            // refuses to clear the pause if they still fail.
            { credentialsValidated: webhookInitSucceeded, deliveryEstablished: webhookInitSucceeded }
          );
          if (!recovery.resumed) {
            result.setupError = microsoft365ActionErrorMessage(
              recovery.error,
              'Microsoft reconnection failed. Verify the client secret and try again.'
            );
            provider.status = 'error';
          }
          // Recovery rewrote the provider row (pause cleared on success;
          // status/error_message flipped on failure) — re-read it so the
          // returned provider reflects the persisted post-recovery state.
          await refreshProviderAfterRecovery();
        }
      } catch (error) {
        console.error('Microsoft auth-failure recovery after credential update failed:', error);
        result.setupError = microsoft365ActionErrorMessage(
          error,
          'Microsoft reconnection failed. Verify the client secret and try again.'
        );
        provider.status = 'error';
      }
    }

    if (data.providerType === 'imap') {
      // Edited IMAP credentials are the reconnect path for a provider
      // auto-paused on repeated auth failures. Recovery validates the new
      // credentials while still paused, clears UID/folder cursors so the
      // poller rescans the paused interval, and only then clears the pause.
      // This deliberately runs regardless of skipAutomation: that flag means
      // "don't touch transport automation (Pub/Sub/webhooks)" — IMAP has none
      // in this action, and credential saves are the only reconnect surface an
      // auth-paused IMAP provider has. Gating recovery on the flag left the
      // Reconnect drawer's save (which passes skipAutomation=true) silently
      // keeping the provider paused after a successful credential save.
      try {
        const { knex: pausedKnex } = await createTenantKnex(tenant);
        const pausedProvider = await tenantDb(pausedKnex, tenant)
          .table('email_providers')
          .where({ id: provider.id })
          .first('inbound_paused_at', 'inbound_pause_reason');
        if (pausedProvider?.inbound_paused_at && pausedProvider.inbound_pause_reason === 'auth_failure') {
          const { EmailProviderLifecycleService } = await import(
            '@alga-psa/shared/services/email/EmailProviderLifecycleService'
          );
          const recovery = await new EmailProviderLifecycleService().recoverAuthPausedProvider(
            provider.id,
            tenant,
            {}
          );
          if (!recovery.resumed) {
            result.setupError = recovery.error || 'IMAP reconnection failed. Check the credentials and try again.';
            provider.status = 'error';
          }
          // Recovery rewrote the provider row (pause cleared on success;
          // status/error_message flipped on failure) — re-read it so the
          // returned provider reflects the persisted post-recovery state.
          await refreshProviderAfterRecovery();
        }
      } catch (error) {
        console.error('IMAP auth-failure recovery after credential update failed:', error);
        result.setupError = 'IMAP reconnection failed. Check the credentials and try again.';
        provider.status = 'error';
      }
    }

    return { ...result, provider: toPublicProvider(result.provider) };
  } catch (error) {
    await discardUnpublishedImapCredentials(tenant, providerId, imapGenerationToDiscard);
    if (error instanceof ExpectedEmailProviderActionError) {
      return actionError(error.message);
    }
    if (error instanceof MicrosoftEmailIssuerError) {
      return emailProviderActionError(error.message, error.code);
    }
    console.error('Unexpected failure while updating email provider:', error);
    return actionError('Failed to update email provider. Please review the settings and try again.', 'msp/email-providers:errors.provider.updateFailed');
  }
});

export const deleteEmailProvider = withAuth(async (
  user,
  { tenant },
  providerId: string
): Promise<{ success: true } | EmailProviderActionError> => {
  try {
    const { knex } = await createTenantKnex();
    const access = await requireOutboundEmailAdmin(user, knex);
    if (!access.allowed) return actionError(access.message, PERMISSION_DENIED_KEY);
    const routedSender = await tenantDb(knex, tenant).table('email_sender_addresses')
      .where({ microsoft_provider_id: providerId }).first('email_address');
    const senderDeleteBlockMessage = getMicrosoftSenderDeleteBlockMessage(routedSender?.email_address);
    if (senderDeleteBlockMessage) {
      return actionError(
        senderDeleteBlockMessage,
        'msp/email-providers:errors.provider.senderInUse'
      );
    }
    await new EmailProviderService().deleteProvider(providerId, tenant);
    return { success: true };
  } catch (error) {
    if (error instanceof Error && error.message === 'Provider not found') {
      return actionError('Email provider not found', 'msp/email-providers:errors.provider.notFound');
    }
    console.error('Failed to delete email provider:', error);
    return actionError('Failed to delete email provider', 'msp/email-providers:errors.provider.deleteFailed');
  }
});

export const resyncImapProvider = withAuth(async (
  user,
  { tenant },
  providerId: string
): Promise<EmailProviderOperationResult> => {
  const { knex } = await createTenantKnex();
  const access = await requireOutboundEmailAdmin(user, knex);
  if (!access.allowed) return emailProviderOperationError(access.message, 'permission_denied');
  const db = tenantDb(knex, tenant);

  const provider = await db.table('email_providers')
    .where({ id: providerId, provider_type: 'imap' })
    .first();

  if (!provider) {
    return emailProviderOperationError('IMAP provider not found.', 'not_found');
  }

  try {
    await db.table('imap_email_provider_config')
      .where({ email_provider_id: providerId })
      .update({
        uid_validity: null,
        last_uid: null,
        last_processed_message_id: null,
        folder_state: {},
        last_error: null,
        lease_owner: null,
        lease_expires_at: null,
        updated_at: knex.fn.now(),
      });

    await db.table('email_providers')
      .where({ id: providerId })
      .update({
        status: 'disconnected',
        error_message: null,
        updated_at: knex.fn.now(),
      });

    return { success: true };
  } catch (error) {
    console.error('IMAP resync failed:', error);
    return emailProviderOperationError(
      'Failed to resync IMAP provider. Please try again.',
      'unexpected'
    );
  }
});

export const testEmailProviderConnection = withAuth(async (
  user,
  { tenant },
  providerId: string
): Promise<EmailProviderOperationResult> => {
  const { knex: baseKnex } = await createTenantKnex();
  const access = await requireOutboundEmailAdmin(user, baseKnex);
  if (!access.allowed) return emailProviderOperationError(access.message, 'permission_denied');
  const knex = baseKnex as any;
  const db = tenantDb(knex, tenant);
  
  try {
    const provider = await db.table('email_providers')
      .where({ id: providerId })
      .first();

    if (!provider) {
      return emailProviderOperationError('Email provider not found.', 'not_found');
    }

    if (provider.provider_type === 'imap') {
      const config = await db.table('imap_email_provider_config')
        .where({ email_provider_id: providerId })
        .first();

      if (!config) {
        return emailProviderOperationError('IMAP provider configuration not found.', 'missing_config');
      }

      let imapDestination;
      try {
        imapDestination = await validateOutboundHost(config.host, Number(config.port));
      } catch (policyError) {
        console.warn('IMAP destination rejected by outbound policy:', policyError);
        return emailProviderOperationError(
          'The IMAP destination is not allowed by the outbound network policy.',
          'missing_config'
        );
      }

      const secretProvider = await getSecretProviderInstance();
      let accessToken = config.access_token;

      if (config.auth_type === 'oauth2') {
        try {
          assertImapOauthCredentialIssuerBound(config);
        } catch {
          return emailProviderOperationError(
            'IMAP OAuth credentials must be reauthorized for the configured token endpoint.',
            'missing_config'
          );
        }
      }

      if (config.auth_type === 'oauth2') {
        if (!accessToken || (config.token_expires_at && new Date(config.token_expires_at).getTime() < Date.now() + 5 * 60 * 1000)) {
          if (!config.oauth_token_url || !config.oauth_client_id) {
            return emailProviderOperationError(
              'IMAP OAuth token configuration is incomplete. Reconnect the mailbox and try again.',
              'missing_config'
            );
          }
          try { await assertSafeOutboundUrl(config.oauth_token_url); }
          catch { return emailProviderOperationError('The IMAP OAuth token URL is not allowed. Update the OAuth settings and reconnect the mailbox.', 'missing_config'); }
          const { clientSecret, refreshToken } = await getImapOauthAuthorizationCredentials({ ...config, id: providerId, tenant });
          if (!refreshToken) {
            return emailProviderOperationError('Credentials were cleared because the IMAP destination or authentication settings changed. Reconnect the mailbox to authorize OAuth again.', 'missing_credentials');
          }

          const params = new URLSearchParams();
          params.append('grant_type', 'refresh_token');
          params.append('refresh_token', refreshToken as string);
          
          const oauthClientId = config.oauth_client_id || undefined;
          if (oauthClientId) {
            params.append('client_id', oauthClientId);
          }
          if (clientSecret) {
            params.append('client_secret', clientSecret as string);
          }

          // Rows saved before issuer binding existed may hold any URL; never send
          // a refresh token or client secret to one that fails the policy.
          let response;
          try {
            response = await postImapOAuthToken(config.oauth_token_url, params);
          } catch (oauthError) {
            console.warn('IMAP OAuth token refresh failed');
            return emailProviderOperationError(
              'IMAP OAuth token refresh failed. Reconnect the mailbox and try again.',
              'oauth_refresh_failed'
            );
          }

          accessToken = response.data.access_token;
          const expiresIn = Number(response.data.expires_in || 3600);
          const expiresAt = new Date(Date.now() + expiresIn * 1000).toISOString();

          const updated = await db.table('imap_email_provider_config')
            .where({
              email_provider_id: providerId,
              credential_generation: config.credential_generation ?? null,
            })
            .update({
              access_token: accessToken,
              token_expires_at: expiresAt,
              updated_at: knex.fn.now(),
            });
          if (updated === 0) {
            return emailProviderOperationError(
              'IMAP credentials changed while OAuth was refreshing. Retry the connection test.',
              'missing_config'
            );
          }
        }
      }

      const oauthMechanism = process.env.IMAP_OAUTH_AUTH_MECHANISM === 'OAUTHBEARER' ? 'OAUTHBEARER' : 'XOAUTH2';

      const auth: any = { user: config.username };
      if (config.auth_type === 'oauth2') {
        auth.accessToken = accessToken;
        auth.method = oauthMechanism;
      } else {
        const passwordSecret = await getImapCredentialSecret(
          secretProvider,
          tenant,
          providerId,
          'password',
          config.credential_generation
        );
        const password = passwordSecret || undefined;
        if (password) {
          auth.pass = password;
        }
      }

      if (!auth.pass && !auth.accessToken) {
        return emailProviderOperationError(
          'Credentials were cleared because the IMAP destination or authentication settings changed. Re-enter the password or reconnect OAuth.',
          'missing_credentials'
        );
      }

      const client = new ImapFlow(createPinnedImapTransportOptions({
        host: config.host,
        port: Number(config.port),
        secure: config.secure,
        auth,
        disableAutoIdle: true,
        logger: false,
        tls: config.secure || config.allow_starttls ? { rejectUnauthorized: true } : undefined,
      }, imapDestination));

      applyOauthMechanismOverride(client, oauthMechanism);

      try {
        await client.connect();
        await client.logout();
      } catch (connectionError) {
        console.warn('IMAP connection test failed:', connectionError);
        return mapImapConnectionFailure(connectionError);
      }
    }

    if (provider.provider_type === 'microsoft') {
      const vendorConfig = await db.table('microsoft_email_provider_config')
        .where({ email_provider_id: providerId })
        .first();
      if (!vendorConfig) {
        return emailProviderOperationError('Microsoft provider configuration not found.', 'missing_config');
      }

      const adapterConfig = await buildMicrosoftEmailProviderConfig({
        id: provider.id,
        tenant: provider.tenant,
        name: provider.provider_name || provider.mailbox,
        provider_type: 'microsoft',
        mailbox: provider.mailbox,
        folder_to_monitor: Array.isArray(vendorConfig.folder_filters)
          ? vendorConfig.folder_filters[0] || 'Inbox'
          : 'Inbox',
        active: provider.is_active,
        webhook_notification_url: `${getWebhookBaseUrl()}/api/email/webhooks/microsoft`,
        webhook_subscription_id: vendorConfig.webhook_subscription_id || undefined,
        webhook_verification_token: vendorConfig.webhook_verification_token || undefined,
        webhook_expires_at: vendorConfig.webhook_expires_at || undefined,
        connection_status: provider.status || 'disconnected',
        created_at: provider.created_at,
        updated_at: provider.updated_at,
        provider_config: vendorConfig,
      });
      const result = await new MicrosoftGraphAdapter(adapterConfig).testConnection();
      if (!result.success) {
        await db.table('email_providers').where({ id: providerId }).update({
          status: 'error',
          error_message: result.error || 'Microsoft connection test failed',
          updated_at: knex.fn.now(),
        });
        // A mapped AADSTS failure from the token refresh carries an actionable,
        // already-sanitized message; show it instead of the generic wrapper.
        const mappedKind = kindFromMicrosoftOAuthErrorCode(result.error?.split(':', 1)[0]);
        return emailProviderOperationError(
          mappedKind && result.error
            ? result.error
            : 'Microsoft 365 authentication failed. Reconnect the mailbox and try again.',
          'connection_failed'
        );
      }

      if (vendorConfig.delivery_mode === 'polling') {
        const [probeResult] = await new EmailWebhookMaintenanceService().renewMicrosoftWebhooks({
          tenantId: tenant,
          providerId,
          lookAheadMinutes: 0,
        });
        if (probeResult && !probeResult.success) {
          return emailProviderOperationError(
            probeResult.error || 'Microsoft webhook recovery probe failed.',
            'connection_failed'
          );
        }
      }
    }

    await db.table('email_providers')
      .where({ id: providerId })
      .update({
        status: 'connected',
        error_message: null,
        updated_at: knex.fn.now()
      });

    // A successful connection test validates the current credentials: for a
    // provider auto-paused on repeated auth failures this is a legitimate
    // reconnect trigger. Recovery re-establishes delivery, reconciles the
    // paused interval, and only then clears the pause.
    if (provider.inbound_paused_at && provider.inbound_pause_reason === 'auth_failure') {
      try {
        const { EmailProviderLifecycleService } = await import(
          '@alga-psa/shared/services/email/EmailProviderLifecycleService'
        );
        const recovery = await new EmailProviderLifecycleService().recoverAuthPausedProvider(
          providerId,
          tenant,
          { credentialsValidated: true }
        );
        if (!recovery.resumed) {
          return emailProviderOperationError(
            recovery.error || 'Reconnection failed. Try the provider-specific reconnect flow.',
            'connection_failed'
          );
        }
      } catch (error) {
        console.error('Auth-failure recovery after successful connection test failed:', error);
        return emailProviderOperationError(
          'Reconnection failed. Try the provider-specific reconnect flow.',
          'connection_failed'
        );
      }
    }

    return { success: true };
  } catch (error) {
    console.error('Connection test failed:', error);
    return emailProviderOperationError(
      'Connection test failed. Please try again.',
      'unexpected'
    );
  }
});

/**
 * Manually retry Microsoft subscription renewal for a specific provider
 */
export const retryMicrosoftSubscriptionRenewal = withAuth(async (
  user,
  { tenant },
  providerId: string
): Promise<{ success: boolean; message?: string }> => {
  try {
    const { knex } = await createTenantKnex();
    const access = await requireOutboundEmailAdmin(user, knex);
    if (!access.allowed) return { success: false, message: access.message };
    const service = new EmailWebhookMaintenanceService();
    const results = await service.renewMicrosoftWebhooks({
      tenantId: tenant,
      providerId: providerId,
      lookAheadMinutes: 0 // Force check regardless of expiration time
    });

    if (results.length === 0) {
      return { success: false, message: 'Provider not found or not eligible for renewal' };
    }

    const result = results[0];
    if (result.success) {
      return { success: true, message: `Subscription ${result.action} successfully` };
    } else {
      return { success: false, message: result.error || 'Renewal failed' };
    }
  } catch (error: any) {
    console.error('Manual renewal failed:', error);
    return {
      success: false,
      message: microsoft365ActionErrorMessage(error, 'Microsoft subscription renewal failed. Please try again.'),
    };
  }
});

/**
 * Check whether inbound Gmail delivery is actually working for a provider.
 *
 * Deliberately reports state it has just read from Google rather than state the
 * database claims: a provider row can say "connected" while every push is being
 * rejected for a mismatched audience.
 */
export const runGmailDiagnostics = withAuth(async (
  user,
  { tenant },
  providerId: string
): Promise<{ success: boolean; report?: GmailDiagnosticsReport; error?: string }> => {
  try {
    const { knex } = await createTenantKnex();
    const access = await requireOutboundEmailAdmin(user, knex);
    if (!access.allowed) return { success: false, error: access.message };
    const db = tenantDb(knex, tenant);

    const provider = await db.table('email_providers')
      .where({ id: providerId })
      .first();

    if (!provider) {
      return { success: false, error: 'Provider not found' };
    }

    if (provider.provider_type !== 'google') {
      return { success: false, error: 'Diagnostics are only available for Gmail providers' };
    }

    const googleConfig = await db.table('google_email_provider_config')
      .where({ email_provider_id: providerId })
      .first();

    const report = await runGmailDeliveryDiagnostics({
      tenant,
      provider: { id: provider.id, mailbox: provider.mailbox },
      googleConfig: googleConfig || null,
    });

    return { success: true, report };
  } catch (error: any) {
    console.error('Gmail diagnostics failed:', error);
    return {
      success: false,
      error: error?.message ? String(error.message) : 'Failed to run Gmail diagnostics. Please try again.',
    };
  }
});

export const runMicrosoft365Diagnostics = withAuth(async (
  user,
  { tenant },
  providerId: string
): Promise<{ success: boolean; report?: Microsoft365DiagnosticsReport; error?: string }> => {
  try {
    const { knex } = await createTenantKnex();
    const access = await requireOutboundEmailAdmin(user, knex);
    if (!access.allowed) return { success: false, error: access.message };
    const db = tenantDb(knex, tenant);

    const provider = await db.table('email_providers')
      .where({ id: providerId })
      .first();

    if (!provider) {
      return { success: false, error: 'Provider not found' };
    }

    if (provider.provider_type !== 'microsoft') {
      return { success: false, error: 'Diagnostics are only available for Microsoft 365 providers' };
    }

    const vendorConfig = await db.table('microsoft_email_provider_config')
      .where({ email_provider_id: providerId })
      .first();

    const baseUrl = getWebhookBaseUrl();
    const webhookUrl = `${baseUrl}/api/email/webhooks/microsoft`;

    const adapterConfig = {
      id: provider.id,
      tenant: provider.tenant,
      name: provider.provider_name,
      provider_type: 'microsoft' as const,
      mailbox: provider.mailbox,
      folder_to_monitor: 'Inbox',
      active: provider.is_active,
      webhook_notification_url: webhookUrl,
      webhook_subscription_id: vendorConfig?.webhook_subscription_id || null,
      webhook_verification_token: vendorConfig?.webhook_verification_token || null,
      webhook_expires_at: vendorConfig?.webhook_expires_at || null,
      last_subscription_renewal: vendorConfig?.last_subscription_renewal || null,
      connection_status: provider.status || 'configuring',
      last_connection_test: provider.last_sync_at || null,
      connection_error_message: provider.error_message || null,
      provider_config: vendorConfig || {},
      created_at: provider.created_at,
      updated_at: provider.updated_at,
    };

    const adapter = new MicrosoftGraphAdapter(
      await buildMicrosoftEmailProviderConfig(adapterConfig as any)
    );

    const report = await resolveMicrosoft365DiagnosticsReport(vendorConfig, () =>
      adapter.runMicrosoft365Diagnostics({
        includeIdentifiers: true,
        liveSubscriptionTest: true,
        requiredScopes: ['Mail.Read', 'Mail.Read.Shared'],
        folderListTop: 100,
      })
    );

    return { success: true, report };
  } catch (error: any) {
    return {
      success: false,
      error: microsoft365ActionErrorMessage(error, 'Failed to run Microsoft 365 diagnostics. Please try again.'),
    };
  }
});

// Re-export setupPubSub from the actual implementation
// export { setupPubSub } from './setupPubSub';

/**
 * Initiate OAuth flow for email provider
 */
// export async function initiateOAuth(params: {
//   provider: 'google' | 'microsoft';
//   redirectUri?: string;
//   providerId?: string;
//   hosted?: boolean;
// }): Promise<{
//   success: boolean;
//   authUrl?: string;
//   error?: string;
// }> {
//   try {
//     const user = await assertAuthenticated();
    
//     if (!params.provider || !['microsoft', 'google'].includes(params.provider)) {
//       return { success: false, error: 'Invalid provider' };
//     }

//     // Import OAuth helpers
//     const { generateMicrosoftAuthUrl, generateGoogleAuthUrl, generateNonce } = await import('../../../utils/email/oauthHelpers');
//     type OAuthState = import('../../../utils/email/oauthHelpers').OAuthState;
    
//     // Get OAuth credentials - use hosted credentials for EE or tenant-specific secrets for CE
//     const secretProvider = await getSecretProviderInstance();
//     let clientId: string | null = null;
//     let effectiveRedirectUri = params.redirectUri;

//     // Prefer server-side NEXTAUTH_URL for hosted detection
//     const nextauthUrl = process.env.NEXTAUTH_URL || (await secretProvider.getAppSecret('NEXTAUTH_URL')) || '';
//     const isHosted = nextauthUrl.startsWith('https://algapsa.com');

//     if (isHosted) {
//       // Use app-level configuration
//       if (params.provider === 'google') {
//         clientId = await secretProvider.getAppSecret('GOOGLE_CLIENT_ID') || null;
//         effectiveRedirectUri = await secretProvider.getAppSecret('GOOGLE_REDIRECT_URI') || 'https://algapsa.com/api/auth/google/callback';
//       } else if (params.provider === 'microsoft') {
//         clientId = await secretProvider.getAppSecret('MICROSOFT_CLIENT_ID') || null;
//         effectiveRedirectUri = await secretProvider.getAppSecret('MICROSOFT_REDIRECT_URI') || 'https://algapsa.com/api/auth/microsoft/callback';
//       }
//     } else {
//       // Use tenant-specific or fallback credentials
//       clientId = params.provider === 'microsoft'
//         ? await secretProvider.getAppSecret('MICROSOFT_CLIENT_ID') || await secretProvider.getTenantSecret(user.tenant, 'microsoft_client_id') || null
//         : await secretProvider.getAppSecret('GOOGLE_CLIENT_ID') || await secretProvider.getTenantSecret(user.tenant, 'google_client_id') || null;
//     }

//     if (!clientId) {
//       return { 
//         success: false,
//         error: `${params.provider} OAuth client ID not configured` 
//       };
//     }

//     // Generate OAuth state
//     const state: OAuthState = {
//       tenant: user.tenant,
//       userId: user.user_id,
//       providerId: params.providerId,
//       redirectUri: effectiveRedirectUri || `${await secretProvider.getAppSecret('NEXT_PUBLIC_BASE_URL')}/api/auth/${params.provider}/callback`,
//       timestamp: Date.now(),
//       nonce: generateNonce(),
//       hosted: !!isHosted
//     };

//     // Generate authorization URL
//     const authUrl = params.provider === 'microsoft'
//       ? generateMicrosoftAuthUrl(
//           clientId,
//           state.redirectUri,
//           state
//         )
//       : generateGoogleAuthUrl(
//           clientId,
//           state.redirectUri,
//           state
//         );

//     return {
//       success: true,
//       authUrl
//     };

//   } catch (error: any) {
//     console.error('Error initiating OAuth:', error);
//     return { 
//       success: false, 
//       error: error.message || 'Failed to initiate OAuth' 
//     };
//   }
// }
