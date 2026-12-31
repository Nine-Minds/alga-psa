import type { InboundAuthTrustPolicy } from '@alga-psa/shared/lib/email/authResultsChain';

export interface EmailProvider {
  id: string;
  tenant: string;
  providerType: 'microsoft' | 'google' | 'imap';
  providerName: string;
  /**
   * Optional display name shown in the From header on outbound ticket emails
   * (replies, ticket-closed, etc.). When null, paths that previously hard-coded
   * `ticket.board_name` continue to use the board name as a fallback.
   */
  senderDisplayName?: string | null;
  mailbox: string;
  isActive: boolean;
  inboundPausedAt?: string | null;
  inboundPauseReason?: 'manual' | 'tenant_cancelled' | 'auth_failure' | null;
  /** Trusted inbound gateway policy for contact attribution; absent/`off` = receiving MTA only. */
  inboundAuthTrust?: InboundAuthTrustPolicy;
  inboundAuthFailureCount?: number;
  inboundAuthFailureLastAt?: string | null;
  inboundAuthFailureCode?: string | null;
  status: 'connected' | 'disconnected' | 'error' | 'configuring';
  lastSyncAt?: string;
  errorMessage?: string;
  createdAt: string;
  updatedAt: string;
  inboundTicketDefaultsId?: string;
  // Vendor-specific config will be loaded separately
  microsoftConfig?: MicrosoftEmailProviderConfig;
  googleConfig?: GoogleEmailProviderConfig;
  imapConfig?: ImapEmailProviderConfig;
}

export interface MicrosoftEmailProviderConfig {
  email_provider_id: string;
  tenant: string;
  client_id: string | null;
  client_secret: string | null;
  microsoft_profile_id?: string | null;
  client_secret_ref?: string | null;
  tenant_id: string;
  redirect_uri: string;
  auto_process_emails: boolean;
  max_emails_per_sync: number;
  folder_filters: string[];
  access_token?: string;
  refresh_token?: string;
  token_expires_at?: string;
  webhook_subscription_id?: string;
  webhook_verification_token?: string; // Added to match database
  webhook_expires_at?: string;
  last_subscription_renewal?: string; // Added to match database
  delivery_mode?: 'webhook' | 'polling';
  last_webhook_delivery_at?: string;
  webhook_silent_runs?: number;
  next_subscription_probe_at?: string;
  created_at: string;
  updated_at: string;
}

export interface GoogleEmailProviderConfig {
  email_provider_id: string;
  tenant: string;
  client_id: string | null;
  client_secret: string | null;
  project_id?: string | null;
  redirect_uri?: string | null;
  auto_process_emails: boolean;
  max_emails_per_sync: number;
  label_filters: string[];
  access_token?: string;
  refresh_token?: string;
  token_expires_at?: string;
  history_id?: string;
  watch_expiration?: string;
  /** Last verified Pub/Sub push accepted for this mailbox. */
  last_push_received_at?: string;
  pubsub_initialised_at?: string;
  pubsub_topic_name?: string | null;
  pubsub_subscription_name?: string | null;
  created_at: string;
  updated_at: string;
}

export interface ImapEmailProviderConfig {
  email_provider_id: string;
  tenant: string;
  host: string;
  port: number;
  secure: boolean;
  allow_starttls: boolean;
  auth_type: 'password' | 'oauth2';
  username: string;
  /** Internal secret namespace; excluded from the public provider projection. */
  credential_generation?: string | null;
  password?: string;
  folder_filters: string[];
  /**
   * authserv-ids whose topmost Authentication-Results block this mailbox trusts. On write:
   * `undefined` keeps the stored list, `[]`/`null` clears it, an array replaces it. Empty
   * means the mailbox's Authentication-Results is not trusted at all.
   */
  trusted_authserv_ids?: string[] | null;
  auto_process_emails: boolean;
  max_emails_per_sync: number;
  oauth_authorize_url?: string | null;
  oauth_token_url?: string | null;
  /** Issuer currently authorized to use the stored OAuth credentials. */
  oauth_credentials_token_url?: string | null;
  /** 0 reads legacy secret keys; 1 reads endpoint-scoped secret keys only. */
  oauth_credentials_secret_version?: number;
  /** UI state, independent of the active credential issuer binding. */
  oauth_reauthorization_required?: boolean;
  /** Safe UI state; never contains credential material. */
  oauth_authorization_status?: 'connected' | 'not_connected' | 'reauthorization_required';
  oauth_client_id?: string | null;
  oauth_client_secret?: string | null;
  oauth_scopes?: string | null;
  access_token?: string;
  refresh_token?: string;
  token_expires_at?: string;
  uid_validity?: string;
  last_uid?: string;
  folder_state?: Record<string, { uid_validity?: string; last_uid?: string; last_seen_at?: string }>;
  last_processed_message_id?: string;
  server_capabilities?: string | null;
  lease_owner?: string | null;
  lease_expires_at?: string | null;
  connection_timeout_ms?: number | null;
  socket_keepalive?: boolean | null;
  last_seen_at?: string;
  last_sync_at?: string;
  last_error?: string;
  created_at: string;
  updated_at: string;
}

/**
 * Secret-free read model. These are the only provider shapes allowed to cross
 * the server-action boundary to the browser. Secret values are replaced by
 * `has_*` booleans; build them with `toPublicProvider()`.
 */
export interface PublicMicrosoftConfig
  extends Omit<
    MicrosoftEmailProviderConfig,
    'client_secret' | 'access_token' | 'refresh_token' | 'webhook_verification_token'
  > {
  has_client_secret: boolean;
  has_access_token: boolean;
  has_refresh_token: boolean;
  has_webhook_verification_token: boolean;
}

export interface PublicGoogleConfig
  extends Omit<GoogleEmailProviderConfig, 'client_secret' | 'access_token' | 'refresh_token'> {
  has_client_secret: boolean;
  has_access_token: boolean;
  has_refresh_token: boolean;
}

export interface PublicImapConfig
  extends Omit<
    ImapEmailProviderConfig,
    'password' | 'oauth_client_secret' | 'access_token' | 'refresh_token' | 'credential_generation'
  > {
  has_client_secret: boolean;
  has_access_token: boolean;
  has_refresh_token: boolean;
}

export interface PublicEmailProvider
  extends Omit<EmailProvider, 'microsoftConfig' | 'googleConfig' | 'imapConfig'> {
  microsoftConfig?: PublicMicrosoftConfig;
  googleConfig?: PublicGoogleConfig;
  imapConfig?: PublicImapConfig;
}
