import axios, { AxiosInstance } from 'axios';
import { BaseEmailAdapter, type AdapterConnectionTestResult } from './base/BaseEmailAdapter';
import { EmailMessageDetails, EmailProviderConfig } from '../../../interfaces/inbound-email.interfaces';
import { resolveGoogleMailboxOAuthClient, toActionableGoogleRefreshError } from './googleMailboxOAuthClient';
import * as google from 'googleapis/build/src/apis/gmail/index.js';
import { OAuth2Client } from 'google-auth-library';
import { simpleParser } from 'mailparser';
import { getAdminConnection } from '@alga-psa/db/admin';
import { tenantDb } from '@alga-psa/db';
import { parseEmailAddress, parseEmailAddressList } from '../../../lib/email/addressUtils';
import { deriveReplyIdentity, repairUtf8Mojibake } from '../inboundEmailMimeHelpers';
import { buildSenderAuthEvidence } from '../../../lib/email/senderAuthVerification';
import { GOOGLE_TRUSTED_AUTHSERV_IDS } from '../../../lib/email/trustedAuthservIds';

/**
 * Gmail API adapter for email processing
 * Handles OAuth authentication, Pub/Sub subscriptions, and message retrieval
 */
export class GmailAdapter extends BaseEmailAdapter {
  private httpClient: AxiosInstance;
  private baseUrl = 'https://gmail.googleapis.com/gmail/v1';
  private oauth2Client: OAuth2Client;
  private gmail: any;
  
  constructor(config: EmailProviderConfig) {
    super(config);
    
    // Create axios instance with default headers
    this.httpClient = axios.create({
      baseURL: this.baseUrl,
      headers: {
        'Content-Type': 'application/json',
      },
      timeout: 30000,
    });

    // Initialize OAuth2 client (will be configured with credentials later)
    this.oauth2Client = new OAuth2Client();
    this.gmail = google.gmail({ version: 'v1', auth: this.oauth2Client });

    // Add request interceptor to include auth token
    this.httpClient.interceptors.request.use(async (config) => {
      await this.ensureValidToken();
      if (this.accessToken) {
        config.headers.Authorization = `Bearer ${this.accessToken}`;
      }
      return config;
    });
  }

  /**
   * Load stored credentials from the provider configuration
   */
  protected async loadCredentials(): Promise<void> {
    try {
      const vendorConfig = this.config.provider_config || {};

      // Check if OAuth tokens are available in provider config
      if (!vendorConfig.access_token || !vendorConfig.refresh_token) {
        throw new Error('OAuth tokens not found in provider configuration. Please complete OAuth authorization.');
      }

      this.accessToken = vendorConfig.access_token;
      this.refreshToken = vendorConfig.refresh_token;
      this.tokenExpiresAt = vendorConfig.token_expires_at ? new Date(vendorConfig.token_expires_at) : new Date();

      // Configure OAuth2 client with stored credentials
      this.oauth2Client.setCredentials({
        access_token: this.accessToken,
        refresh_token: this.refreshToken,
        token_type: 'Bearer',
        expiry_date: this.tokenExpiresAt.getTime()
      });

      this.log('info', 'Credentials loaded successfully from provider configuration');
    } catch (error) {
      throw this.handleError(error, 'loadCredentials');
    }
  }

  /**
   * Refresh the access token using Google OAuth
   */
  protected async refreshAccessToken(): Promise<void> {
    try {
      if (!this.refreshToken) {
        throw new Error('No refresh token available');
      }

      const vendorConfig = this.config.provider_config || {};
      
      // One resolver for every Google mailbox OAuth path: the refresh must use the
      // client that issued the token (tenant-owned), never Alga's env client.
      const { clientId, clientSecret } = await resolveGoogleMailboxOAuthClient({
        tenant: this.config.tenant,
        vendorConfig,
      });

      // Configure OAuth2 client with app credentials
      this.oauth2Client = new OAuth2Client(clientId, clientSecret);
      this.oauth2Client.setCredentials({
        refresh_token: this.refreshToken
      });

      // Get new access token
      let credentials;
      try {
        ({ credentials } = await this.oauth2Client.refreshAccessToken());
      } catch (refreshError) {
        throw toActionableGoogleRefreshError(refreshError) ?? refreshError;
      }
      
      if (!credentials.access_token) {
        throw new Error('Failed to obtain new access token');
      }

      this.accessToken = credentials.access_token;
      if (credentials.refresh_token) {
        this.refreshToken = credentials.refresh_token;
      }

      // Calculate expiry with 5-minute buffer
      const expiryTime = credentials.expiry_date 
        ? new Date(credentials.expiry_date - 300000) 
        : new Date(Date.now() + 3300000); // Default to 55 minutes
      
      this.tokenExpiresAt = expiryTime;

      // Update stored credentials
      await this.updateStoredCredentials();

      // Update gmail client
      this.gmail = google.gmail({ version: 'v1', auth: this.oauth2Client });

      this.log('info', 'Access token refreshed successfully');
    } catch (error) {
      throw this.handleError(error, 'refreshAccessToken');
    }
  }

  /**
   * Update stored credentials with new tokens
   * This method updates both in-memory config and persists changes to the database.
   */
  private async updateStoredCredentials(): Promise<void> {
    try {
      // Update the provider config with new tokens
      if (this.config.provider_config) {
        this.config.provider_config.access_token = this.accessToken;
        this.config.provider_config.refresh_token = this.refreshToken;
        this.config.provider_config.token_expires_at = this.tokenExpiresAt?.toISOString();
      }
      
      this.log('info', 'Updated credentials in provider configuration');

      // Persist updated credentials to database
      try {
        const knex = await getAdminConnection();
        await tenantDb(knex, this.config.tenant).table('google_email_provider_config')
          .where({ email_provider_id: this.config.id })
          .update({
            access_token: this.accessToken,
            refresh_token: this.refreshToken,
            token_expires_at: this.tokenExpiresAt?.toISOString(),
            updated_at: new Date().toISOString()
          });
        
        this.log('info', 'Successfully persisted refreshed OAuth tokens to database');
      } catch (dbError: any) {
        // Query errors can embed the bound values in message and stack, so log only these fields.
        this.log('error', 'Failed to persist credentials to database', {
          name: dbError?.name,
          code: dbError?.code,
        });
        // Don't throw here - we still have the tokens in memory, so the current operation can continue
        // But log the error so we know there's a persistence issue
      }
    } catch (error) {
      this.log('warn', 'Failed to update stored credentials', error);
      throw error; // Re-throw for the calling method to handle
    }
  }

  /**
   * Connect to Gmail API
   */
  async connect(): Promise<void> {
    try {
      await this.loadCredentials();
      // The constructor's OAuth2Client has no client ID, so an expired token must be
      // refreshed through the tenant's client before any Gmail call.
      await this.ensureValidToken();
      const connection = await this.testConnection();
      if (!connection.success) {
        // Preserve structured failure metadata (status, code, responseBody)
        // so callers can classify terminal OAuth errors instead of parsing
        // the human-readable message.
        const failure = new Error(connection.error || 'Gmail connection test failed');
        Object.assign(failure, {
          status: (connection as any).status,
          code: (connection as any).code,
          responseBody: (connection as any).responseBody,
        });
        throw failure;
      }
      this.log('info', 'Connected to Gmail API successfully');
    } catch (error) {
      throw this.handleError(error, 'connect');
    }
  }

  /**
   * Register webhook subscription using Google Pub/Sub
   */
  async registerWebhookSubscription(): Promise<void> {
    try {
      const vendorConfig = this.config.provider_config || {};
      const topicName = vendorConfig.pubsub_topic_name;
      const projectId = vendorConfig.project_id;
      
      if (!topicName) {
        throw new Error('Pub/Sub topic name not configured');
      }

      if (!projectId) {
        throw new Error('Google Cloud project ID not configured');
      }

      // Check if user has completed OAuth authorization
      if (!vendorConfig.access_token || !vendorConfig.refresh_token) {
        const errorMsg = `Gmail watch subscription setup failed: OAuth tokens are missing. 
Expected tokens to be saved after OAuth authorization but found:
- access_token: ${vendorConfig.access_token ? '[PRESENT]' : '[MISSING]'}
- refresh_token: ${vendorConfig.refresh_token ? '[PRESENT]' : '[MISSING]'}
This indicates a problem with the OAuth token saving process.`;
        
        this.log('error', errorMsg);
        throw new Error('Gmail OAuth tokens are missing. Please check the OAuth authorization flow.');
      }

      // Load credentials and ensure valid token
      await this.ensureValidToken();

      const uniqueFilters = await this.loadMonitoredLabelNames();
      let effectiveLabelIds: string[] = [];
      if (uniqueFilters.length > 0) {
        try {
          const resolved = await this.resolveLabelIds(uniqueFilters);
          effectiveLabelIds = resolved.ids;
          if (resolved.missing.length > 0) {
            this.log('warn', `Some Gmail label filters were not found and will be ignored`, { missing: resolved.missing });
          }
        } catch (e: any) {
          this.log('warn', `Failed to resolve Gmail labels; proceeding without label filters: ${e?.message || e}`);
          effectiveLabelIds = [];
        }
      }

      // Build watch request; include label filters only when provided
      const watchBody: any = {
        topicName: `projects/${projectId}/topics/${topicName}`,
      };
      if (effectiveLabelIds.length > 0) {
        watchBody.labelIds = effectiveLabelIds;
        watchBody.labelFilterBehavior = 'include';
      }
      const response = await this.gmail.users.watch({
        userId: 'me',
        requestBody: watchBody
      });

      this.log('info', 'Gmail watch configured', { labelFilters: uniqueFilters, effectiveLabelIds });

      // Store the history ID for tracking changes in provider config
      if (!this.config.provider_config) {
        this.config.provider_config = {};
      }
      this.config.provider_config.history_id = response.data.historyId;
      
      // Handle expiration date safely - Gmail API returns expiration as a string timestamp in milliseconds
      let expirationISO: string | null = null;
      if (response.data.expiration) {
        try {
          // Gmail API returns expiration as a string of milliseconds since epoch
          const expirationMs = parseInt(response.data.expiration, 10);
          if (!isNaN(expirationMs) && expirationMs > 0) {
            expirationISO = new Date(expirationMs).toISOString();
          }
        } catch (err) {
          this.log('warn', `Failed to parse expiration date: ${response.data.expiration}`, err);
        }
      }
      
      this.config.provider_config.watch_expiration = expirationISO || undefined;

      // Save updated history_id and watch_expiration to database.
      // INTENTIONALLY AUTHORITATIVE (not monotonic): a freshly registered
      // watch's historyId is Gmail's own authoritative snapshot of the current
      // mailbox state at watch creation — the baseline every subsequent
      // notification advances from — so it must replace any prior cursor,
      // including the older one a watch re-establishment after historyId
      // invalidation (attemptWatchRecovery) is recovering from. Guarding this
      // write with a monotonic predicate would strand that dead cursor
      // forever. The only possible regression is against a NEWER
      // notification-derived cursor persisted concurrently after the watch
      // call; replaying from the watch baseline is the safe direction (the
      // durable inbox dedupe re-covers already-staged messages, and the next
      // notification re-advances the cursor).
      try {
        const knex = await getAdminConnection();
        await tenantDb(knex, this.config.tenant).table('google_email_provider_config')
          .where({ email_provider_id: this.config.id })
          .update({
            history_id: response.data.historyId,
            watch_expiration: expirationISO,
            updated_at: new Date().toISOString()
          });
        this.log('info', 'Updated database with new watch subscription details');
      } catch (dbError: any) {
        this.log('error', 'Failed to update database with watch subscription details', dbError);
        // Continue execution - the watch subscription is still valid even if DB update fails
      }

      this.log('info', `Gmail watch created with historyId: ${response.data.historyId}, expiration: ${expirationISO}`);
    } catch (error) {
      throw this.handleError(error, 'registerWebhookSubscription');
    }
  }

  /**
   * Stop Gmail push notifications for the configured account.
   */
  async stopWatch(): Promise<void> {
    try {
      await this.ensureValidToken();
      await this.gmail.users.stop({ userId: 'me' });
      this.log('info', 'Stopped Gmail watch subscription');
    } catch (error) {
      throw this.handleError(error, 'stopWatch');
    }
  }

  /**
   * Renew webhook subscription
   */
  async renewWebhookSubscription(): Promise<void> {
    try {
      // Load credentials and ensure valid token
      await this.ensureValidToken();
      
      // Stop existing watch subscription first
      try {
        await this.stopWatch();
      } catch (error: any) {
        // It's okay if there's no existing watch to stop
        this.log('warn', `No existing watch to stop: ${error.message}`);
      }
      
      // Create new watch subscription
      await this.registerWebhookSubscription();
      
      this.log('info', 'Successfully renewed Gmail watch subscription');
    } catch (error) {
      this.log('error', 'Failed to renew Gmail watch subscription', error);
      throw error;
    }
  }

  /**
   * Process webhook notification from Google Pub/Sub
   */
  async processWebhookNotification(payload: any): Promise<string[]> {
    try {
      const messageIds: string[] = [];
      const vendorConfig = this.config.provider_config || {};
      
      // Extract historyId from the notification
      const historyId = payload.historyId;
      const lastHistoryId = this.config.provider_config?.history_id;

      if (!historyId || !lastHistoryId) {
        this.log('warn', 'Missing history ID in webhook notification');
        return messageIds;
      }

      // Get history of changes since last known historyId
      const history = await this.gmail.users.history.list({
        userId: 'me',
        startHistoryId: lastHistoryId,
        historyTypes: ['messageAdded'],
        labelId: 'INBOX'
      });

      if (history.data.history) {
        for (const record of history.data.history) {
          if (record.messagesAdded) {
            for (const msg of record.messagesAdded) {
              messageIds.push(msg.message.id);
            }
          }
        }
      }

      // Update last known historyId
      if (history.data.historyId) {
        if (!this.config.provider_config) {
          this.config.provider_config = {};
        }
        this.config.provider_config.history_id = history.data.historyId;
      }

      return messageIds;
    } catch (error) {
      throw this.handleError(error, 'processWebhookNotification');
    }
  }

  /**
   * List Gmail message IDs added since a given historyId
   */
  async listMessagesSince(startHistoryId: string): Promise<string[]> {
    try {
      await this.ensureValidToken();
      const messageIds: string[] = [];

      let pageToken: string | undefined = undefined;
      let lastHistoryId = startHistoryId;

      do {
        const historyResp: any = await this.gmail.users.history.list({
          userId: 'me',
          startHistoryId: startHistoryId, // Use original startHistoryId for pagination consistency
          historyTypes: ['messageAdded'],
          // labelId: 'INBOX', // Removed to allow processing of all incoming messages (even if archived/filtered)
          pageToken,
        });

        if (historyResp.data.history) {
          for (const record of historyResp.data.history) {
            if (record.messagesAdded) {
              for (const msg of record.messagesAdded) {
                if (msg.message?.id) {
                  messageIds.push(msg.message.id);
                }
              }
            }
            // Track the most recent historyId seen to update our cursor
            if (record.id) {
              lastHistoryId = record.id;
            }
          }
        }

        pageToken = historyResp.data.nextPageToken || undefined;

        // Update stored last historyId if API returned a newer one
        const newHistoryId = historyResp.data.historyId || lastHistoryId;
        if (!this.config.provider_config) {
          this.config.provider_config = {};
        }
        this.config.provider_config.history_id = newHistoryId;
      } while (pageToken);

      return this.keepMessagesInMonitoredLabels(Array.from(new Set(messageIds)));
    } catch (error) {
      const gmailNotFound = this.isHistoryIdNotFoundError(error);
      if (gmailNotFound) {
        const axiosError = error as any;
        await this.attemptWatchRecovery(startHistoryId);
        const historyError = new Error('Gmail history_id is no longer valid. Request a resync and establish a new watch.');
        (historyError as any).code = 'gmail.historyIdNotFound';
        (historyError as any).status = 404;
        (historyError as any).responseBody = axiosError?.response?.data;
        (historyError as any).requestId = axiosError?.response?.headers?.['request-id'] || axiosError?.response?.headers?.['client-request-id'];
        this.log('warn', 'Gmail history_id rejected by API; downstream should reset cursor and re-register watch.', {
          providerId: this.config.id,
          attemptedHistoryId: startHistoryId
        });
        throw historyError;
      }
      throw this.handleError(error, 'listMessagesSince');
    }
  }

  /**
   * List Gmail message ids received after a point in time, oldest first.
   *
   * Fallback reconciliation path when the saved history cursor has been
   * invalidated (e.g. after a pause long enough for Gmail to expire it): a
   * mailbox query bounded by the pause timestamp instead of silently
   * accepting a gap. Capped by `maxResults`, or fully paginated when
   * `options.paginateAll` is set (auth-pause recovery must cover the whole
   * paused interval, never a truncated prefix).
   */
  async listMessageIdsSinceTime(
    since: Date,
    maxResults = 200,
    options?: { paginateAll?: boolean }
  ): Promise<string[]> {
    await this.ensureValidToken();
    const ids: string[] = [];
    let pageToken: string | undefined;

    do {
      const response: any = await this.gmail.users.messages.list({
        userId: 'me',
        q: `after:${Math.floor(since.getTime() / 1000)}`,
        maxResults: options?.paginateAll ? 500 : Math.min(100, Math.max(1, maxResults - ids.length)),
        pageToken,
      });
      for (const message of response?.data?.messages || []) {
        if (message?.id && !ids.includes(message.id)) {
          ids.push(String(message.id));
        }
      }
      pageToken = response?.data?.nextPageToken || undefined;
    } while (pageToken && (options?.paginateAll || ids.length < maxResults));

    // users.messages.list returns newest-first; reconcile oldest-first.
    return this.keepMessagesInMonitoredLabels(ids.reverse());
  }

  private async loadMonitoredLabelNames(): Promise<string[]> {
    const normalize = (value: unknown): string[] => {
      const list = Array.isArray(value)
        ? value
        : (() => { try { return JSON.parse(String(value ?? '[]')); } catch { return []; } })();
      return Array.from(new Set((Array.isArray(list) ? list : []).map((s: unknown) => String(s ?? '').trim()).filter(Boolean)));
    };

    let names = normalize(this.config.provider_config?.label_filters);
    if (names.length === 0) {
      try {
        const knex = await getAdminConnection();
        const rec: any = await tenantDb(knex, this.config.tenant).table('google_email_provider_config')
          .select('label_filters')
          .where({ email_provider_id: this.config.id })
          .first();
        names = normalize(rec?.label_filters);
      } catch (e: any) {
        this.log('warn', 'Unable to load label_filters from DB; proceeding without label filters', e);
      }
    }
    return names;
  }

  private async resolveLabelIds(names: string[]): Promise<{ ids: string[]; missing: string[] }> {
    const labelsResp = await this.gmail.users.labels.list({ userId: 'me' });
    const allLabels: Array<{ id?: string; name?: string }> = (labelsResp.data.labels as any) || [];
    const ids = names.map(n => allLabels.find(l => l.name === n)?.id).filter((id): id is string => !!id);
    const missing = names.filter(n => !allLabels.find(l => l.name === n)?.id);
    return { ids, missing };
  }

  /**
   * The watch's label filter only decides when Gmail notifies us; history.list
   * then returns every message added to the mailbox. This is where a mailbox
   * shared with personal mail is actually kept out of ticket intake. The INBOX
   * default keeps today's behaviour (archived/filtered mail still ingested);
   * only a user-defined label turns filtering on, and a label that does not
   * exist in the mailbox matches nothing rather than everything.
   */
  private async keepMessagesInMonitoredLabels(messageIds: string[]): Promise<string[]> {
    if (messageIds.length === 0) return messageIds;
    const names = await this.loadMonitoredLabelNames();
    if (!names.some(name => name !== 'INBOX')) return messageIds;

    const { ids: monitored, missing } = await this.resolveLabelIds(names);
    if (missing.length > 0) {
      this.log('warn', 'Some Gmail label filters were not found in the mailbox', { missing });
    }
    if (monitored.length === 0) {
      this.log('warn', 'No monitored Gmail labels exist in the mailbox; ingesting nothing', { names });
      return [];
    }

    const monitoredSet = new Set(monitored);
    const kept: string[] = [];
    const chunkSize = 10;
    for (let i = 0; i < messageIds.length; i += chunkSize) {
      const chunk = messageIds.slice(i, i + chunkSize);
      const results = await Promise.all(chunk.map(async (id) => {
        try {
          const resp = await this.gmail.users.messages.get({ userId: 'me', id, format: 'minimal' });
          const labelIds: string[] = resp?.data?.labelIds || [];
          return labelIds.some(l => monitoredSet.has(l)) ? id : null;
        } catch (error: any) {
          const status = Number(error?.response?.status ?? error?.status ?? error?.code);
          if (status === 404) return null;
          throw error;
        }
      }));
      for (const id of results) if (id) kept.push(id);
    }

    this.log('info', 'Filtered Gmail messages by monitored labels', {
      labels: names,
      total: messageIds.length,
      kept: kept.length,
      dropped: messageIds.length - kept.length,
    });
    return kept;
  }

  private isHistoryIdNotFoundError(error: any): boolean {    if (!error) return false;
    const status = error?.response?.status || error?.status;
    if (status !== 404) return false;

    const errorBody = error?.response?.data?.error || {};
    const reason = Array.isArray(errorBody?.errors) ? errorBody.errors.find((e: any) => e?.reason)?.reason : undefined;
    const message: string = errorBody?.message || error?.message || '';
    const matchedReason = reason === 'notFound';
    const matchedStatus = (errorBody?.status || '').toUpperCase() === 'NOT_FOUND';
    const matchedMessage = typeof message === 'string' && message.toLowerCase().includes('requested entity was not found');
    return Boolean(matchedReason || matchedStatus || matchedMessage);
  }

  private async attemptWatchRecovery(startHistoryId: string): Promise<void> {
    try {
      this.log('info', 'Attempting to recreate Gmail watch after history_id invalidation', {
        providerId: this.config.id,
        rejectedHistoryId: startHistoryId
      });
      await this.registerWebhookSubscription();
      this.log('info', 'Gmail watch recreated successfully after history_id invalidation');
    } catch (recoveryError: any) {
      this.log('error', 'Failed to recreate Gmail watch after history_id invalidation', recoveryError);
    }
  }

  /**
   * Mark a message as processed (READ-ONLY MODE: No-op)
   * Note: This system now operates in read-only mode and does not modify emails.
   * Email processing status is tracked in the database instead.
   */
  async markMessageProcessed(messageId: string): Promise<void> {
    this.log('info', `Email ${messageId} processed (read-only mode - not adding labels in mailbox)`);
    // No API call made - operating in read-only mode
  }

  /**
   * Get detailed information about a specific email message
   */
  async getMessageDetails(messageId: string): Promise<EmailMessageDetails> {
    try {
      const message = await this.gmail.users.messages.get({
        userId: 'me',
        id: messageId,
        format: 'full'
      });

      // Skip Drafts and Sent messages
      const labelIds = message.data.labelIds || [];
      if (labelIds.includes('DRAFT') || labelIds.includes('SENT')) {
        throw new Error('Message is a DRAFT/SENT type, skipping');
      }

      const headers = message.data.payload?.headers || [];
      const getHeader = (name: string) => 
        headers.find((h: any) => h.name.toLowerCase() === name.toLowerCase())?.value || '';

      // Extract body content
      let bodyContent = '';
      let htmlContent = '';
      let textDerivedFromHtml = false;
      
      const extractBody = (parts: any[]): void => {
        for (const part of parts) {
          if (part.mimeType === 'text/plain' && part.body?.data) {
            bodyContent = Buffer.from(part.body.data, 'base64').toString();
          } else if (part.mimeType === 'text/html' && part.body?.data) {
            htmlContent = Buffer.from(part.body.data, 'base64').toString();
          } else if (part.parts) {
            extractBody(part.parts);
          }
        }
      };

      if (message.data.payload?.parts) {
        extractBody(message.data.payload.parts);
      } else if (message.data.payload?.body?.data) {
        const content = Buffer.from(message.data.payload.body.data, 'base64').toString();
        if (message.data.payload.mimeType === 'text/html') {
          // Inbound rules match on text. Derive it with the parser the IMAP and Microsoft paths use.
          const parsed = await simpleParser(Buffer.from(`Content-Type: text/html; charset=utf-8\r\n\r\n${content}`));
          htmlContent = content;
          bodyContent = parsed.text || '';
          textDerivedFromHtml = true;
        } else {
          bodyContent = content;
        }
      }

      // Extract attachments
      const attachments: any[] = [];
      const extractAttachments = (parts: any[]): void => {
        for (const part of parts) {
          if (part.filename && part.body?.attachmentId) {
            const partHeaders = part.headers || [];
            const getPartHeader = (name: string) =>
              partHeaders.find((h: any) => String(h.name || '').toLowerCase() === name.toLowerCase())?.value || '';

            const contentDisposition = String(getPartHeader('Content-Disposition') || '').toLowerCase();
            const isInline = contentDisposition.includes('inline');

            const rawContentId = String(getPartHeader('Content-ID') || '').trim();
            const contentId = rawContentId ? rawContentId.replace(/^<|>$/g, '') : undefined;

            attachments.push({
              filename: part.filename,
              mimeType: part.mimeType,
              size: part.body.size,
              attachmentId: part.body.attachmentId,
              contentId,
              isInline
            });
          } else if (part.parts) {
            extractAttachments(part.parts);
          }
        }
      };

      if (message.data.payload?.parts) {
        extractAttachments(message.data.payload.parts);
      }

      const fromEmail = getHeader('From') || '';
      const toEmails = getHeader('To') || '';
      const ccEmails = getHeader('Cc') || '';
      const parsedFrom = parseEmailAddress(fromEmail);
      const parsedTo = parseEmailAddressList(toEmails);
      const parsedCc = parseEmailAddressList(ccEmails);
      
      // Gmail's API threadId is the mailbox's own conversation id and is stable
      // across a conversation, which is what tickets.email_metadata.threadId
      // is compared against. Headers come from the same format:'full' response.
      const replyIdentity = deriveReplyIdentity({
        headers,
        conversationId: message.data.threadId,
      });

      return {
        ...replyIdentity,
        id: message.data.id!,
        provider: 'google' as const,
        providerId: this.config.id,
        tenant: this.config.tenant,
        receivedAt: getHeader('Date') || new Date().toISOString(),
        from: {
          email: parsedFrom?.email || fromEmail.trim(),
          name: parsedFrom?.name
        },
        to: parsedTo,
        cc: parsedCc.length > 0 ? parsedCc : undefined,
        subject: repairUtf8Mojibake(getHeader('Subject') || ''),
        body: {
          text: bodyContent,
          html: htmlContent,
          ...(textDerivedFromHtml ? { textDerivedFromHtml: true as const } : {}),
        },
        attachments: attachments.map(att => ({
          id: att.attachmentId,
          name: att.filename,
          size: att.size,
          contentType: att.mimeType,
          contentId: att.contentId,
          isInline: att.isInline
        })),
        senderAuth: buildSenderAuthEvidence({
          provider: 'google',
          // Gmail returns headers in wire order; the first Authentication-Results is the
          // topmost block, stamped by Google's receiving MTA. Lower ones are sender-controlled.
          authenticationResults: headers
            .filter((header: any) => String(header?.name || '').toLowerCase() === 'authentication-results')
            .map((header: any) => String(header?.value ?? '')),
          fromEmail: parsedFrom?.email || fromEmail.trim(),
          trustedAuthservIds: GOOGLE_TRUSTED_AUTHSERV_IDS,
        }),
        // Diagnostics only: nothing may derive a trust decision from these raw values.
        // Duplicate names are kept in wire order (joined by newline) instead of letting
        // the last occurrence overwrite earlier ones.
        headers: headers.reduce((acc: Record<string, string>, header: any) => {
          const headerName = String(header?.name || '');
          const normalizedHeaderName = headerName.toLowerCase();
          // These names are trusted processor metadata, not provider headers.
          // Gmail has no verified list-rewrite branch, so it must never forward
          // raw values in either reserved namespace.
          if (normalizedHeaderName.startsWith('x-resolved-') || normalizedHeaderName.startsWith('x-list-')) {
            return acc;
          }
          const existingName = Object.keys(acc).find((name) => name.toLowerCase() === normalizedHeaderName);
          if (existingName === undefined) {
            acc[headerName] = String(header.value ?? '');
          } else {
            acc[existingName] = `${acc[existingName]}\n${String(header.value ?? '')}`;
          }
          return acc;
        }, {})
      };
    } catch (error) {
      throw this.handleError(error, 'getMessageDetails');
    }
  }

  /**
   * Download attachment bytes for a Gmail message.
   *
   * Gmail returns attachment payload as base64url in `data`.
   */
  async downloadAttachmentBytes(messageId: string, attachmentId: string): Promise<Buffer> {
    try {
      await this.ensureValidToken();
      const res = await this.gmail.users.messages.attachments.get({
        userId: 'me',
        messageId,
        id: attachmentId,
      });

      const raw: string | undefined = res?.data?.data;
      if (!raw) {
        throw new Error('Attachment data missing');
      }

      const base64 = raw.replace(/-/g, '+').replace(/_/g, '/').padEnd(Math.ceil(raw.length / 4) * 4, '=');
      return Buffer.from(base64, 'base64');
    } catch (error) {
      throw this.handleError(error, 'downloadAttachmentBytes');
    }
  }

  /**
   * Download full RFC822 source bytes for a Gmail message.
   *
   * Gmail returns raw MIME as base64url in `raw` when using format=raw.
   */
  async downloadMessageSource(messageId: string): Promise<Buffer> {
    try {
      await this.ensureValidToken();
      const res = await this.gmail.users.messages.get({
        userId: 'me',
        id: messageId,
        format: 'raw',
      });

      const raw: string | undefined = res?.data?.raw || undefined;
      if (!raw) {
        throw new Error('Message raw MIME missing');
      }

      const base64 = raw.replace(/-/g, '+').replace(/_/g, '/').padEnd(Math.ceil(raw.length / 4) * 4, '=');
      return Buffer.from(base64, 'base64');
    } catch (error) {
      throw this.handleError(error, 'downloadMessageSource');
    }
  }

  /**
   * Test the connection to Gmail API
   */
  async testConnection(): Promise<AdapterConnectionTestResult> {
    try {
      // Try to get the user's profile
      const profile = await this.gmail.users.getProfile({ userId: 'me' });

      if (profile.data.emailAddress !== this.config.mailbox) {
        return {
          success: false,
          error: `Email mismatch: expected ${this.config.mailbox}, got ${profile.data.emailAddress}`
        };
      }

      return { success: true };
    } catch (error: any) {
      // Preserve structured failure metadata (status, code, responseBody) so
      // callers can classify terminal OAuth errors instead of parsing the
      // human-readable message.
      return {
        success: false,
        error: error.message || 'Failed to connect to Gmail API',
        status: error?.response?.status ?? error?.status,
        code: error?.response?.data?.error?.code ?? error?.code,
        responseBody: error?.response?.data ?? error?.responseBody,
      };
    }
  }

  /**
   * Disconnect from Gmail API
   */
  async disconnect(): Promise<void> {
    // Gmail doesn't require explicit disconnect
    this.log('info', 'Disconnected from Gmail API');
  }
}
