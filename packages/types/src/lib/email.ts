/**
 * Email provider types and interfaces for the outbound email abstraction system
 */

export interface EmailAttachment {
  filename: string;
  content: Buffer | string;
  contentType?: string;
  cid?: string;
}

export interface EmailAddress {
  email: string;
  name?: string;
}

export interface EmailMessage {
  from: EmailAddress;
  to: EmailAddress[];
  cc?: EmailAddress[];
  bcc?: EmailAddress[];
  subject: string;
  text?: string;
  html?: string;
  attachments?: EmailAttachment[];
  headers?: Record<string, string>;
  tags?: Record<string, string>;
  /** Internal provider selection for routed Microsoft send-as identities. */
  microsoftProviderId?: string;
  replyTo?: EmailAddress;
  /** Disable provider POST replay and suppress provider diagnostics that may echo message data. */
  singleAttempt?: boolean;
}

export interface EmailProviderConfig {
  providerId: string;
  providerType: 'smtp' | 'resend' | 'ses' | 'sendgrid' | 'microsoft' | 'google';
  isEnabled: boolean;
  config: Record<string, any>;
  rateLimits?: {
    perSecond?: number;
    perMinute?: number;
    perHour?: number;
    perDay?: number;
  };
}

export interface EmailSendResult {
  success: boolean;
  messageId?: string;
  providerMessageId?: string;
  rfcMessageId?: string;
  providerId: string;
  providerType: string;
  error?: string;
  metadata?: Record<string, any>;
  sentAt: Date;
}

export interface EmailProviderCapabilities {
  supportsHtml: boolean;
  supportsAttachments: boolean;
  supportsTemplating: boolean;
  supportsBulkSending: boolean;
  supportsTracking: boolean;
  supportsCustomDomains: boolean;
  maxAttachmentSize?: number;
  blockedAttachmentExtensions?: string[];
  maxRecipientsPerMessage?: number;
}

export interface DomainVerificationResult {
  domain: string;
  status: 'pending' | 'verified' | 'failed';
  verifiedAt?: Date;
  dnsRecords?: DnsRecord[];
  failureReason?: string;
  providerId?: string;
  providerStatus?: string;
}

export interface DnsRecord {
  type: 'TXT' | 'MX' | 'CNAME' | 'A';
  /** Fully qualified record name. */
  name: string;
  /** Name relative to the zone the customer edits, as the provider reports it (`@` for the zone apex). */
  host?: string;
  value: string;
  ttl?: number;
  priority?: number;
}

export interface DnsLookupResult {
  record: DnsRecord;
  values: string[];
  matchedValue?: boolean;
  error?: 'not_found' | 'mismatch' | 'lookup_failed';
  checkedAt?: string;
}

export interface TenantEmailSettings {
  tenantId: string;
  defaultFromDomain?: string;
  ticketingFromEmail?: string | null;
  ticketingFromName?: string | null;
  customDomains: string[];
  emailProvider: 'smtp' | 'resend' | 'microsoft';
  providerConfigs: EmailProviderConfig[];
  trackingEnabled: boolean;
  maxDailyEmails?: number;
  createdAt: Date;
  updatedAt: Date;
  outboundSenders?: OutboundEmailSender[];
  outboundRoutes?: OutboundEmailRoute[];
}

export type OutboundMailClass =
  | 'ticket'
  | 'project'
  | 'billing'
  | 'sales'
  | 'scheduling'
  | 'survey'
  | 'account'
  | 'general';

export interface OutboundEmailSender {
  tenant: string;
  sender_id: string;
  email_address: string;
  display_name: string | null;
  microsoft_provider_id: string | null;
  verification_status: 'unverified' | 'verified' | 'failed';
  verified_at: Date | null;
  last_verification_error: string | null;
  created_at: Date;
  updated_at: Date;
}

export interface OutboundEmailRoute {
  tenant: string;
  route_id: string;
  route_type: 'default' | 'mail_class' | 'board';
  mail_class: OutboundMailClass | null;
  board_id: string | null;
  sender_id: string | null;
  display_name: string | null;
  created_at: Date;
  updated_at: Date;
}

export interface IEmailProvider {
  readonly providerId: string;
  readonly providerType: string;
  readonly capabilities: EmailProviderCapabilities;
  initialize(config: Record<string, any>): Promise<void>;
  sendEmail(message: EmailMessage, tenantId: string): Promise<EmailSendResult>;
  sendBulkEmails?(messages: EmailMessage[], tenantId: string): Promise<EmailSendResult[]>;
  healthCheck(): Promise<{ healthy: boolean; details?: string }>;
  getRateLimitStatus?(): Promise<{
    remaining: number;
    resetAt: Date;
    limit: number;
  }>;
  createDomain?(domain: string, region?: string): Promise<{
    domainId: string;
    dnsRecords: DnsRecord[];
    status: string;
  }>;
  verifyDomain?(domainId: string): Promise<DomainVerificationResult>;
  listDomains?(): Promise<
    Array<{
      domainId: string;
      domain: string;
      status: string;
      verifiedAt?: Date;
    }>
  >;
  deleteDomain?(domainId: string): Promise<{ success: boolean }>;
}

export class EmailProviderError extends Error {
  public readonly providerId: string;
  public readonly providerType: string;
  public readonly isRetryable: boolean;
  public readonly errorCode?: string;
  public readonly metadata?: Record<string, any>;

  constructor(
    message: string,
    providerId: string,
    providerType: string,
    isRetryable = false,
    errorCode?: string,
    metadata?: Record<string, any>
  ) {
    super(message);
    this.name = 'EmailProviderError';
    this.providerId = providerId;
    this.providerType = providerType;
    this.isRetryable = isRetryable;
    this.errorCode = errorCode;
    this.metadata = metadata;
  }
}

export interface IEmailProviderManager {
  initialize(tenantSettings: TenantEmailSettings): Promise<void>;
  sendEmail(message: EmailMessage, tenantId: string): Promise<EmailSendResult>;
  sendBulkEmails(messages: EmailMessage[], tenantId: string): Promise<EmailSendResult[]>;
  getAvailableProviders(tenantId: string): Promise<IEmailProvider[]>;
}

/**
 * Inbound ticket defaults for email-to-ticket processing
 */
export interface InboundTicketDefaults {
  id: string;
  tenant: string;
  short_name: string;
  display_name: string;
  description?: string;
  board_id?: string;
  status_id?: string;
  priority_id?: string;
  client_id?: string;
  entered_by?: string | null;
  category_id?: string;
  subcategory_id?: string;
  location_id?: string;
  is_active: boolean;
  created_at: string;
  updated_at: string;
}

/**
 * Options for ticket field dropdowns
 */
export interface TicketFieldOptions {
  boards: Array<{ id: string; name: string; is_default: boolean; priority_type?: string | null }>;
  statuses: Array<{ id: string; name: string; is_default?: boolean; board_id?: string; board_name?: string; is_closed?: boolean }>;
  priorities: Array<{ id: string; name: string; is_default?: boolean; is_from_itil_standard?: boolean | null }>;
  categories: Array<{ id: string; name: string; parent_id?: string; board_id?: string }>;
  users: Array<{ id: string; name: string; username: string }>;
  locations: Array<{ id: string; name: string; client_id: string }>;
}
