import type { Knex } from 'knex';
import { createHash } from 'node:crypto';
import { tenantDb, getConnection, isTenantSuspended } from '@alga-psa/db';
import { createResendRetrieve } from './resendRetrieve';
import { EmailProviderManager } from './providers/EmailProviderManager';
import { 
  TenantEmailSettings, 
  EmailAddress,
  IEmailProvider,
  EmailMessage,
  EmailProviderConfig,
  EmailProviderError,
} from '@alga-psa/types';
import logger from '@alga-psa/core/logger';
import { bindLegacyProviderSecrets, findProviderSecretMismatch } from '@alga-psa/core/providerConnectionIdentity';
import {
  ITemplateProcessor
} from './templateProcessors';
import { SupportedLocale } from './lib/localeConfig';
import { BaseEmailService, BaseEmailParams, EmailSendResult } from './BaseEmailService';
import { SystemEmailProviderFactory } from './system/SystemEmailProviderFactory';
import { isEnterprise } from './features';
import { DelayedEmailQueue } from './DelayedEmailQueue';
import { EmailTemplateRenderError } from './renderEmailTemplate';
import { TokenBucketRateLimiter } from '@alga-psa/core/rateLimit';
import {
  applyFromNameOverride,
  parseEmailAddress,
  resolveDefaultFromAddress,
  resolveOutboundSender,
  resolveTenantCompanyName,
  type OutboundSenderRequest,
} from './senderIdentity';

// A failed provider init is cached only briefly so a reconnect that does not
// move email_providers.updated_at is still picked up without a stampede.
export const FAILED_PROVIDER_RETRY_MS = 5000;

export interface SendEmailParams {
  tenantId: string;
  to: string | EmailAddress;
  templateData?: Record<string, any>;
  from?: EmailAddress;
  fromName?: string;
  mailClass: import('@alga-psa/types').OutboundMailClass;
  boardId?: string;
  senderId?: string;
  cc?: EmailAddress[];
  bcc?: EmailAddress[];
  attachments?: any[];
  replyTo?: EmailAddress;
  templateProcessor: ITemplateProcessor;
  headers?: Record<string, string>;
  providerId?: string;
  /**
   * Recipient locale, forwarded to the template processor for language-aware
   * template lookup (system_email_templates.language_code).
   */
  locale?: SupportedLocale;
}

export interface EmailSettingsValidation {
  valid: boolean;
  error?: string;
  settings?: TenantEmailSettings;
}

interface TenantProviderSnapshot {
  emailProvider: IEmailProvider | null;
  providerInitError: string | null;
  fromAddress: EmailAddress;
  systemFallbackFromAddress?: EmailAddress;
  settings: TenantEmailSettings | null;
}

function isValidEmailAddress(value: string): boolean {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value.trim());
}

export class TenantEmailService extends BaseEmailService {
  private static instances: Map<string, TenantEmailService> = new Map();
  private tenantId: string;
  private providerManager: EmailProviderManager | null = null;
  private tenantSettings: TenantEmailSettings | null = null;
  private tenantSettingsLoaded = false;
  private providerSettingsFingerprint: string | null = null;
  private failedProviderInitAt: number | null = null;
  private mailboxStateKey: string | null = null;
  private providerStateQueue: Promise<void> = Promise.resolve();
  private usingSystemProvider = false;
  // True only when the system provider is in use because the tenant's selected
  // provider failed to initialize (EE). A tenant with no outbound provider
  // configured uses the system provider deliberately and leaves this false.
  private usingFallbackSystemProvider = false;

  private constructor(tenantId: string) {
    super();
    this.tenantId = tenantId;
  }

  /**
   * Get or create a singleton instance per tenant
   */
  public static getInstance(tenantId: string): TenantEmailService {
    if (!TenantEmailService.instances.has(tenantId)) {
      TenantEmailService.instances.set(tenantId, new TenantEmailService(tenantId));
    }
    return TenantEmailService.instances.get(tenantId)!;
  }

  /**
   * Clear one tenant's process-local provider state after an email settings
   * save. The instance itself is reset before it is evicted so callers holding
   * an older reference cannot continue using the prior credentials.
   */
  public static async invalidateTenantSettings(tenantId: string): Promise<void> {
    const instance = TenantEmailService.instances.get(tenantId);
    if (!instance) return;

    await instance.withProviderStateLock(async () => {
      instance.resetProviderState();
    });

    if (TenantEmailService.instances.get(tenantId) === instance) {
      TenantEmailService.instances.delete(tenantId);
    }
  }

  public async getAttachmentCapabilities() {
    const knex = await getConnection(this.tenantId);
    const snapshot = await this.refreshProviderState(knex);
    return snapshot.emailProvider?.capabilities ?? { supportsAttachments: false, maxAttachmentSize: 0, blockedAttachmentExtensions: [] as string[] };
  }

  /** Send an already rendered message through one enabled tenant transport. The caller
   * owns the delivery record and supplies its authorized sender and settings snapshot. */
  public async sendPreparedEmailOnce(
    db: Knex, settings: TenantEmailSettings, message: EmailMessage, userId?: string,
  ): Promise<
    | { status: 'sent'; rfcMessageId?: string; providerId: string; providerMessageId?: string }
    | { status: 'failed'; code: 'tenant_suspended' | 'rate_limited' | 'transport_unavailable' | 'transport_rejected' }
    | { status: 'unknown' }
  > {
    if (await isTenantSuspended(db, this.tenantId)) return { status: 'failed', code: 'tenant_suspended' };
    if (!(await TenantEmailService.checkEmailRateLimit(this.tenantId, userId)).allowed) {
      return { status: 'failed', code: 'rate_limited' };
    }

    const config = settings.providerConfigs.find((item) => item.isEnabled);
    if (settings.tenantId !== this.tenantId || !config ||
        config.providerType !== settings.emailProvider?.toLowerCase() ||
        !['smtp', 'resend', 'microsoft'].includes(config.providerType) ||
        (config.providerType === 'microsoft' && !message.microsoftProviderId)) {
      return { status: 'failed', code: 'transport_unavailable' };
    }
    const manager = new EmailProviderManager();
    try {
      await manager.initialize({
        ...settings,
        providerConfigs: [{
          ...config,
          config: { ...config.config, ...(message.microsoftProviderId && { inboundProviderId: message.microsoftProviderId }) },
        }],
      }, { tenantOnly: true });
    } catch {
      return { status: 'failed', code: 'transport_unavailable' };
    }

    try {
      const result = await manager.sendEmail({ ...message, singleAttempt: true }, this.tenantId);
      if (result.success) return {
        status: 'sent', rfcMessageId: result.rfcMessageId,
        providerId: config.providerId, providerMessageId: result.providerMessageId,
      };
      if (result.metadata?.definitelyNotSent) return { status: 'failed', code: 'transport_rejected' };
    } catch (error) {
      if (error instanceof EmailProviderError && error.metadata?.definitelyNotSent) {
        return { status: 'failed', code: 'transport_rejected' };
      }
    }
    return { status: 'unknown' };
  }

  /** Retrieve a previously accepted Resend message using its original tenant transport. */
  public async retrieveResendMessageId(db: Knex, providerId: string, emailId: string): Promise<string | null> {
    const settings = await TenantEmailService.getTenantEmailSettings(this.tenantId, db);
    const config = settings?.providerConfigs.find((item) =>
      item.providerType === 'resend' && item.providerId === providerId && item.isEnabled);
    if (!config || findProviderSecretMismatch({ providerConfigs: [config] })) return null;
    const manager = new EmailProviderManager();
    const resolved = await manager.resolveProviderConfig(this.tenantId, config, providerId, db, { tenantOnly: true });
    const key = resolved.apiKey || resolved.api_key;
    if (typeof key !== 'string' || !key) return null;
    const result = await createResendRetrieve(key, resolved.baseUrl || resolved.base_url)(emailId);
    return result.kind === 'found' ? result.messageId : null;
  }

  protected getServiceName(): string {
    return `TenantEmailService[${this.tenantId}]`;
  }

  /**
   * Override sendEmail to support provider-specific routing and rate limiting
   */
  public async sendEmail(input: BaseEmailParams): Promise<EmailSendResult> {
    // The inbound provider id describes where a ticket arrived; outbound identity is resolved by mail class and route.

    // Belt-and-braces: no tenant-scoped email leaves a suspended tenant
    // (cancelled, pending deletion) even if some generator was missed by the
    // job/event gates. System emails (win-back, reactivation) go through
    // SystemEmailService and are unaffected. isTenantSuspended fails open.
    const suspensionKnex = await getConnection(this.tenantId);
    const [tenantSuspended, resolvedTenantCompanyName] = await Promise.all([
      isTenantSuspended(suspensionKnex, this.tenantId),
      resolveTenantCompanyName(suspensionKnex, this.tenantId),
    ]);
    if (tenantSuspended) {
      logger.info(`[${this.getServiceName()}] Dropping email for suspended tenant`, {
        tenantId: this.tenantId,
        to: input.to,
        event: 'email_dropped_tenant_suspended'
      });
      return {
        success: false,
        error: 'Tenant is suspended; outbound email is disabled',
        metadata: { definitelyNotSent: true, retryable: false, errorCode: 'TENANT_SUSPENDED' }
      };
    }

    // Prepare the message before quota can turn the send into an accepted retry.
    // Neither the processor nor its input data belongs in the delivery payload.
    const { templateProcessor, templateData, ...params } = input;
    if (templateProcessor || params.renderedTemplate) {
      try {
        const content = await this.renderTemplate({ ...params, templateProcessor, templateData });
        if (typeof content?.subject !== 'string' || typeof content.html !== 'string' ||
            typeof content.text !== 'string') {
          throw new EmailTemplateRenderError('email template');
        }
        const { subject, html, text } = content;
        params.renderedTemplate = { subject, html, text };
      } catch (error) {
        return {
          success: false,
          error: error instanceof Error ? error.message : 'Could not prepare email template',
          metadata: {
            definitelyNotSent: true,
            retryable: false,
            ...(error instanceof EmailTemplateRenderError ? { errorCode: error.code } : {}),
          },
        };
      }
    }

    // Check rate limits before sending
    const rateLimitResult = await this.checkRateLimits(params);
    if (!rateLimitResult.allowed) {
      // Scheduled reports contain ephemeral attachments and must record actual delivery.
      if (params.rateLimitBehavior === 'fail') return {
        success: false,
        error: 'Email rate limited',
        metadata: { retryable: false, definitelyNotSent: true, errorCode: 'RATE_LIMITED' },
      };

      // Event retries must reconstruct comment attachments and recheck visibility.
      if (params.revalidateCommentOnRetry) return {
        success: false, error: 'Comment notification rate limited',
        metadata: { retryable: true, errorCode: 'COMMENT_RATE_LIMITED', definitelyNotSent: true, retryAfterMs: rateLimitResult.retryAfterMs, rateLimitReason: rateLimitResult.reason },
      };

      const retryCount = params._retryCount ?? 0;

      // Check if we've exceeded max retries
      if (retryCount >= DelayedEmailQueue.MAX_RETRIES) {
        logger.error(`[${this.getServiceName()}] Max retries exceeded, dropping email`, {
          tenantId: this.tenantId,
          to: params.to,
          retryCount
        });
        return {
          success: false,
          error: `Rate limit exceeded after ${retryCount} retries`
        };
      }

      // Try to queue for retry if the queue is initialized
      const queue = DelayedEmailQueue.getInstance();
      if (queue.isReady()) {
        try {
          await queue.enqueue(this.tenantId, params, retryCount);

          const nextDelay = DelayedEmailQueue.calculateDelay(retryCount);
          logger.info(`[${this.getServiceName()}] Rate limited, queued for retry`, {
            tenantId: this.tenantId,
            to: params.to,
            retryCount,
            nextRetryInMs: nextDelay
          });

          return {
            success: true,  // Queued successfully counts as success
            queued: true,
            retryCount
          };
        } catch (queueError) {
          logger.error(`[${this.getServiceName()}] Failed to queue email for retry`, {
            error: queueError instanceof Error ? queueError.message : 'Unknown error',
            tenantId: this.tenantId,
            to: params.to
          });
          // Fall through to return the rate limit error
        }
      } else {
        logger.warn(`[${this.getServiceName()}] Rate limit exceeded, queue not available`, {
          reason: rateLimitResult.reason,
          tenantId: this.tenantId,
          to: params.to,
          userId: params.userId
        });
      }

      return {
        success: false,
        error: `Rate limit exceeded: ${rateLimitResult.reason}`
      };
    }

    // Settings actions invalidate this cache in-process for an immediate
    // refresh. The database check on every actual send also covers saves made
    // by another server process and direct settings updates outside that action.
    const providerSnapshot = await this.refreshProviderState(
      suspensionKnex,
      resolvedTenantCompanyName
    );
    params.resolvedTenantEmailSettings = providerSnapshot.settings;

    if (params.mailClass === 'ticket' && params.boardId && !params.boardName?.trim() && !params.fromName?.trim()) {
      try {
        const board = await tenantDb(suspensionKnex, this.tenantId).table('boards')
          .where({ board_id: params.boardId }).first('board_name');
        if (typeof board?.board_name === 'string' && board.board_name.trim()) {
          params.boardName = board.board_name;
        }
      } catch (error) {
        logger.warn(`[${this.getServiceName()}] Could not load ticket board name for From display name`, {
          boardId: params.boardId,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }

    if (params.senderId && !providerSnapshot.settings) {
      throw new Error(`Outbound sender ${params.senderId} cannot be resolved because tenant email settings are unavailable.`);
    }

    if (providerSnapshot.settings && params.mailClass) {
      const sender = resolveOutboundSender({
        tenantId: this.tenantId,
        mailClass: params.mailClass,
        boardId: params.boardId,
        senderId: params.senderId,
        from: params.from,
        fromName: params.fromName,
        allowUnverifiedSender: params.allowUnverifiedSender,
      }, providerSnapshot.settings, resolvedTenantCompanyName, params.boardName).sender;
      if (sender && providerSnapshot.settings.emailProvider === 'resend') {
        const domain = sender.email_address.split('@').at(-1)?.toLowerCase();
        const verifiedDomain = domain && await tenantDb(suspensionKnex, this.tenantId).table('email_domains')
          .where({ domain_name: domain, status: 'verified' }).first('domain_name');
        if (!verifiedDomain) {
          const message = `Outbound sender ${sender.email_address} is routed for ${params.mailClass}, but its domain is no longer verified.`;
          await tenantDb(suspensionKnex, this.tenantId).table('email_sender_addresses')
            .where({ sender_id: sender.sender_id }).update({ last_verification_error: message, verification_status: 'failed', updated_at: new Date() });
          await TenantEmailService.invalidateTenantSettings(this.tenantId);
          await this.logSenderValidationFailure(params, providerSnapshot.settings, message);
          throw new Error(message);
        }
      }
      if (sender?.microsoft_provider_id && providerSnapshot.settings.emailProvider === 'microsoft') {
        try {
          if (!this.providerManager) throw new Error('Microsoft provider manager is unavailable.');
          await this.providerManager.validateMicrosoftProvider(sender.microsoft_provider_id, this.tenantId);
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          await tenantDb(suspensionKnex, this.tenantId).table('email_sender_addresses')
            .where({ sender_id: sender.sender_id }).update({ last_verification_error: message, updated_at: new Date() });
          await this.logSenderValidationFailure(params, providerSnapshot.settings, message);
          throw error;
        }
      }
    }

    return super.sendEmail({
      ...params,
      resolvedTenantCompanyName,
      resolvedTenantFromAddress: providerSnapshot.fromAddress,
      resolvedEmailProvider: providerSnapshot.emailProvider,
      resolvedProviderInitError: providerSnapshot.providerInitError,
      ...(providerSnapshot.systemFallbackFromAddress ? {
        resolvedSystemFallbackFromAddress: providerSnapshot.systemFallbackFromAddress,
        resolvedSystemFallbackReplyTo: providerSnapshot.fromAddress,
      } : {}),
    });
  }

  private async logSenderValidationFailure(params: BaseEmailParams, settings: TenantEmailSettings, error: string): Promise<void> {
    const resolved = resolveOutboundSender({
      tenantId: this.tenantId,
      mailClass: params.mailClass,
      boardId: params.boardId,
      senderId: params.senderId,
      from: params.from,
      fromName: params.fromName,
      allowUnverifiedSender: true,
    }, settings, params.resolvedTenantCompanyName, params.boardName);
    const recipients = Array.isArray(params.to) ? params.to : [params.to];
    await this.logEmailSendResult({
      tenantId: this.tenantId,
      providerResult: { success: false, providerId: 'sender-validation', providerType: 'validation', error, sentAt: new Date() },
      message: {
        from: resolved.from,
        to: recipients.map((value) => typeof value === 'string' ? { email: value } : value),
        subject: typeof params.subject === 'string' ? params.subject : 'Outbound sender validation failed',
      },
      entityType: params.entityType,
      entityId: params.entityId,
      contactId: params.contactId,
      notificationSubtypeId: params.notificationSubtypeId,
      replyContext: params.replyContext,
    });
  }

  /**
   * Check rate limits for the tenant/user combination using token bucket algorithm
   *
   * Token bucket provides smoother rate limiting:
   * - Allows controlled bursts up to maxTokens
   * - Tokens refill at a steady rate (default: 1/second)
   * - No database queries needed (Redis only)
   * - Fails open if rate limiter unavailable
   */
  private async checkRateLimits(params: BaseEmailParams): Promise<{ allowed: boolean; reason?: string; retryAfterMs?: number }> {
    return TenantEmailService.checkEmailRateLimit(this.tenantId, params.userId);
  }

  /**
   * Shared token-bucket check for any tenant-scoped outbound send (regular
   * sends and the diagnostics live-send both go through this). Fails open if
   * the limiter is unavailable or Redis EVAL fails; valid quota denials block.
   */
  static async checkEmailRateLimit(
    tenantId: string,
    userId?: string
  ): Promise<{ allowed: boolean; reason?: string; retryAfterMs?: number }> {
    const serviceName = `TenantEmailService[${tenantId}]`;
    const rateLimiter = TokenBucketRateLimiter.getInstance();

    // Fail open if rate limiter is not initialized
    if (!rateLimiter.isReady()) {
      logger.debug(`[${serviceName}] Rate limiter not ready, allowing request`);
      return { allowed: true };
    }

    try {
      const result = await rateLimiter.tryConsumeAtomic('email', tenantId, userId);

      if (result.failure === 'eval-error') {
        // Preserve the pre-atomic availability policy for infrastructure
        // errors. Quota denials still have a valid remaining value and block.
        logger.error(`[${serviceName}] Atomic email rate-limit EVAL failed; allowing send`, {
          tenantId,
          failure: result.failure,
        });
        return { allowed: true };
      }

      if (!result.allowed) {
        return {
          allowed: false,
          reason: result.reason ?? 'Rate limit exceeded',
          retryAfterMs: result.retryAfterMs
        };
      }

      return { allowed: true };
    } catch (error) {
      // Fail open on error
      logger.error(`[${serviceName}] Rate limit check failed, allowing request`, {
        tenantId,
        errorName: error instanceof Error ? error.name : 'UnknownError',
      });
      return { allowed: true };
    }
  }

  protected async getEmailProvider(): Promise<IEmailProvider | null> {
    if (!this.providerManager) {
      let settings: TenantEmailSettings | null = this.tenantSettingsLoaded
        ? this.tenantSettings
        : null;
      try {
        if (!this.tenantSettingsLoaded) {
          const knex = await getConnection(this.tenantId);
          settings = await TenantEmailService.getTenantEmailSettings(this.tenantId, knex);
          this.tenantSettings = settings;
          this.tenantSettingsLoaded = true;
        }

        if (settings) {
          this.providerManager = new EmailProviderManager();
          await this.providerManager.initialize(settings);
          this.tenantSettings = settings;
        } else {
          logger.warn(`[${this.getServiceName()}] No tenant email settings found`);
          this.tenantSettings = null;
        }
      } catch (error) {
        logger.error(`[${this.getServiceName()}] Failed to initialize tenant provider:`, error);
        if (settings) {
          this.tenantSettings = settings;
        }

        // A changed credential scope is a security rejection, not an
        // initialization outage. Never route it through the Enterprise
        // system-provider fallback, which would hide the rejected tenant config.
        if (error instanceof EmailProviderError && error.errorCode === 'SECRET_IDENTITY_MISMATCH') {
          this.providerManager = null;
          this.providerInitError = error.message;
          throw error;
        }

        // Preserve the real cause (e.g. "SMTP initialization failed: ...") so it
        // can surface to the admin if no working provider is available.
        const realError = error instanceof Error ? error.message : String(error);

        if (isEnterprise) {
          logger.info(`[${this.getServiceName()}] Using system email provider (Enterprise Edition)`);
          try {
            const systemProvider = await SystemEmailProviderFactory.createProvider();
            if (systemProvider) {
              this.usingSystemProvider = true;
              this.usingFallbackSystemProvider = true;
              return systemProvider;
            }
          } catch (fallbackError) {
            logger.error(`[${this.getServiceName()}] Failed to create system email provider:`, fallbackError);
          }
          // No system fallback available: the tenant provider error is the real
          // reason sending is unavailable, so don't mask it as "disabled".
          this.providerInitError = realError;
          return null;
        }

        throw error;
      }
    }

    // Use tenant-configured provider first (SMTP, Resend, etc.)
    if (this.providerManager) {
      const providers = await this.providerManager.getAvailableProviders(this.tenantId);
      if (providers.length > 0) {
        logger.info(`[${this.getServiceName()}] Using tenant-configured provider: ${providers[0].providerId} (${providers[0].providerType})`);
        return providers[0];
      }
    }

    // Fall back to system provider in Enterprise Edition when no tenant provider is configured
    if (isEnterprise) {
      logger.info(`[${this.getServiceName()}] No tenant provider configured, using system email provider (Enterprise Edition)`);
      try {
        const systemProvider = await SystemEmailProviderFactory.createProvider();
        this.usingSystemProvider = Boolean(systemProvider);
        return systemProvider;
      } catch (err) {
        logger.error(`[${this.getServiceName()}] Failed to create system email provider:`, err);
        return null;
      }
    }

    logger.error(`[${this.getServiceName()}] No email provider available`);
    return null;
  }

  protected getFromAddress(params?: BaseEmailParams): EmailAddress | string {
    if (params?.resolvedSystemFallbackFromAddress) {
      return params.resolvedSystemFallbackFromAddress;
    }

    const settings = params?.resolvedTenantEmailSettings ?? this.tenantSettings;
    if (params && settings) {
      const routed = resolveOutboundSender({
        tenantId: this.tenantId,
        mailClass: params.mailClass,
        boardId: params.boardId,
        senderId: params.senderId,
        from: params.from,
        fromName: params.fromName,
        allowUnverifiedSender: params.allowUnverifiedSender,
      }, settings, params.resolvedTenantCompanyName, params.boardName);
      params.resolvedMicrosoftProviderId = routed.microsoftProviderId;
      return routed.from;
    }
    const resolved = params?.from as EmailAddress | string | undefined
      ?? params?.resolvedTenantFromAddress
      ?? this.buildTenantFromAddress(params?.resolvedTenantCompanyName);
    return applyFromNameOverride(resolved, params?.fromName);
  }

  public override async isConfigured(): Promise<boolean> {
    const knex = await getConnection(this.tenantId);
    const providerSnapshot = await this.refreshProviderState(knex);
    return providerSnapshot.emailProvider !== null;
  }

  public override async getInitializationError(): Promise<string | null> {
    const knex = await getConnection(this.tenantId);
    const providerSnapshot = await this.refreshProviderState(knex);
    return providerSnapshot.providerInitError;
  }

  /**
   * Get tenant email settings from database
   * This is the centralized method that should be used across the application
   */
  static async getTenantEmailSettings(
    tenantId: string, 
    knex: Knex | Knex.Transaction
  ): Promise<TenantEmailSettings | null> {
    try {
      return await TenantEmailService.loadTenantEmailSettings(tenantId, knex);
    } catch (error) {
      logger.error(`[TenantEmailService] Error fetching tenant email settings:`, error);
      return null;
    }
  }

  /**
   * Verify the tenant's outbound provider configuration. This never sends mail;
   * the only test-send path is the diagnostics live-send. Uses a fresh provider manager (not the cached singleton) so it
   * always reflects the currently-saved settings and returns the real failure
   * reason (SMTP auth/TLS/connection error) rather than a generic message.
   */
  static async testConnection(
    tenantId: string
  ): Promise<{ success: boolean; message?: string; error?: string }> {
    const knex = await getConnection(tenantId);
    const settings = await this.getTenantEmailSettings(tenantId, knex);

    if (!settings) {
      return { success: false, error: 'No outbound email settings are configured.' };
    }

    const enabled = settings.providerConfigs.find(config => config.isEnabled);
    if (!enabled) {
      return { success: false, error: 'No outbound email provider is enabled.' };
    }

    const manager = new EmailProviderManager();
    try {
      // For SMTP this opens a connection and runs verify() (incl. AUTH/TLS).
      await manager.initialize(settings);
    } catch (error) {
      if (error instanceof EmailProviderError) {
        return { success: false, error: error.message };
      }
      return { success: false, error: 'The outbound email provider could not be initialized. Check host, credentials, and security settings.' };
    }

    const providers = await manager.getAvailableProviders(tenantId);
    if (providers.length === 0) {
      return { success: false, error: 'The provider did not initialize. Check host, port, and credentials.' };
    }

    const providerLabel = enabled.providerType.toUpperCase();
    return { success: true, message: `${providerLabel} connection verified.` };
  }

  /**
   * Send an email with automatic provider initialization and template support
   * @deprecated Use instance method sendEmail instead
   */
  static async sendEmail(params: SendEmailParams): Promise<EmailSendResult> {
    const { tenantId } = params;
    const service = TenantEmailService.getInstance(tenantId);
    
    // Convert params to BaseEmailParams format
    const baseParams: BaseEmailParams = {
      to: params.to,
      mailClass: params.mailClass,
      cc: params.cc,
      bcc: params.bcc,
      attachments: params.attachments,
      replyTo: params.replyTo,
      templateProcessor: params.templateProcessor,
      templateData: params.templateData,
      from: params.from,
      fromName: params.fromName,
      tenantId,
      boardId: params.boardId,
      senderId: params.senderId,
      locale: params.locale
    };

    return service.sendEmail(baseParams);
  }

  /**
   * Validate that email settings are properly configured for a tenant
   */
  static async validateEmailSettings(tenantId: string): Promise<EmailSettingsValidation> {
    try {
      const knex = await getConnection(tenantId);
      const settings = await this.getTenantEmailSettings(tenantId, knex);
      
      if (!settings) {
        return {
          valid: false,
          error: 'Email settings are not configured for your organization. Please contact your administrator to set up email services.'
        };
      }
      
      // Check if at least one tenant provider is enabled, or fall back to the
      // configured system provider (matches EmailProviderManager.initialize for
      // Managed Resend tenants whose provider_configs array is empty).
      const hasEnabledProvider = settings.providerConfigs.some(config => config.isEnabled);
      
      if (!hasEnabledProvider) {
        const systemProvider = await SystemEmailProviderFactory.createProvider().catch(() => null);
        if (!systemProvider) {
          return {
            valid: false,
            error: 'No email provider is enabled. Please enable at least one email provider in settings.'
          };
        }
      }    
      
      // Check if default from domain is set
      if (!settings.defaultFromDomain || settings.defaultFromDomain === 'localhost') {
        return {
          valid: false,
          error: 'Default from domain is not configured. Please set a valid domain in email settings.'
        };
      }
      
      return {
        valid: true,
        settings
      };
    } catch (error) {
      logger.error('[TenantEmailService] Error validating email settings:', error);
      return {
        valid: false,
        error: 'Failed to validate email settings'
      };
    }
  }

  private static normalizeSettingsRecord(tenantId: string, settings: any): TenantEmailSettings {
    return {
      tenantId,
      defaultFromDomain: settings.default_from_domain || undefined,
      ticketingFromEmail: settings.ticketing_from_email || null,
      ticketingFromName: settings.ticketing_from_name || null,
      customDomains: this.normalizeDomains(settings.custom_domains),
      emailProvider: settings.email_provider,
      providerConfigs: this.normalizeProviderConfigs(settings.provider_configs),
      trackingEnabled: Boolean(settings.tracking_enabled),
      maxDailyEmails: settings.max_daily_emails ?? undefined,
      createdAt: settings.created_at,
      updatedAt: settings.updated_at
    };
  }

  private static normalizeDomains(raw: unknown): string[] {
    if (!raw) {
      return [];
    }

    if (Array.isArray(raw)) {
      return raw.filter((value): value is string => typeof value === 'string' && value.trim().length > 0);
    }

    if (Buffer.isBuffer(raw)) {
      return this.normalizeDomains(raw.toString('utf8'));
    }

    if (typeof raw === 'string') {
      const trimmed = raw.trim();
      if (!trimmed) {
        return [];
      }
      try {
        const parsed = JSON.parse(trimmed);
        return this.normalizeDomains(parsed);
      } catch {
        return trimmed
          .split(',')
          .map(part => part.trim())
          .filter(Boolean);
      }
    }

    return [];
  }

  private static normalizeProviderConfigs(raw: unknown): EmailProviderConfig[] {
    if (!raw) {
      return [];
    }

    if (Array.isArray(raw)) {
      return raw as EmailProviderConfig[];
    }

    if (Buffer.isBuffer(raw)) {
      return this.normalizeProviderConfigs(raw.toString('utf8'));
    }

    if (typeof raw === 'string') {
      const trimmed = raw.trim();
      if (!trimmed) {
        return [];
      }
      try {
        const parsed = JSON.parse(trimmed);
        return this.normalizeProviderConfigs(parsed);
      } catch (error) {
        logger.warn('[TenantEmailService] Failed to parse provider_configs JSON', {
          error: error instanceof Error ? error.message : error
        });
        return [];
      }
    }

    return [];
  }

  private buildTenantFromAddress(tenantCompanyName?: string | null): EmailAddress {
    return TenantEmailService.getDefaultFromAddress(this.tenantSettings, tenantCompanyName);
  }

  private async withProviderStateLock<T>(operation: () => Promise<T>): Promise<T> {
    const previous = this.providerStateQueue;
    let release!: () => void;
    this.providerStateQueue = new Promise<void>((resolve) => {
      release = resolve;
    });

    await previous;
    try {
      return await operation();
    } finally {
      release();
    }
  }

  private async refreshProviderState(
    knex: Knex | Knex.Transaction,
    tenantCompanyName?: string | null
  ): Promise<TenantProviderSnapshot> {
    return this.withProviderStateLock(async () => {
      // Unlike the public compatibility helper, this strict read does not turn
      // a transient database error into "no settings" and accidentally replace
      // a working tenant provider with the system fallback.
      const settings = await TenantEmailService.loadTenantEmailSettings(this.tenantId, knex);
      // Mailbox lifecycle is tracked apart from the settings fingerprint: a
      // reconnect changes only the email_providers row, never tenant settings.
      const mailboxState = await TenantEmailService.loadMicrosoftMailboxState(this.tenantId, settings, knex);
      const mailboxKey = JSON.stringify(mailboxState);
      const fingerprint = TenantEmailService.getProviderSettingsFingerprint(settings);

      // A healthy cached provider survives mailbox changes. A null provider or a
      // fallback system provider is degraded: it is retried when the mailbox
      // changed or the retry window ended, so failures stay bounded.
      const settingsUnchanged = this.initialized && fingerprint === this.providerSettingsFingerprint;
      const reusable = (this.emailProvider !== null && !this.usingFallbackSystemProvider)
        || (this.failedProviderInitAt !== null
          && mailboxKey === this.mailboxStateKey
          && Date.now() - this.failedProviderInitAt < FAILED_PROVIDER_RETRY_MS);
      if (settingsUnchanged && reusable) {
        if (this.emailProvider !== null) this.mailboxStateKey = mailboxKey;
        // Retain the freshly-normalized object even when its provider-relevant
        // values are unchanged so From resolution never depends on old state.
        this.tenantSettings = settings;
        this.tenantSettingsLoaded = true;
        return {
          emailProvider: this.emailProvider,
          providerInitError: this.providerInitError,
          fromAddress: this.buildTenantFromAddress(tenantCompanyName),
          settings,
          ...(this.usingSystemProvider ? {
            systemFallbackFromAddress: this.buildSystemFallbackFromAddress(tenantCompanyName),
          } : {}),
        };
      }

      this.resetProviderState();
      this.tenantSettings = settings;
      this.tenantSettingsLoaded = true;
      await this.initialize();
      this.providerSettingsFingerprint = fingerprint;
      this.mailboxStateKey = mailboxKey;
      this.failedProviderInitAt = this.emailProvider === null || this.usingFallbackSystemProvider
        ? Date.now()
        : null;
      return {
        emailProvider: this.emailProvider,
        providerInitError: this.providerInitError,
        fromAddress: this.buildTenantFromAddress(tenantCompanyName),
        settings,
        ...(this.usingSystemProvider ? {
          systemFallbackFromAddress: this.buildSystemFallbackFromAddress(tenantCompanyName),
        } : {}),
      };
    });
  }

  private resetProviderState(): void {
    this.initialized = false;
    this.emailProvider = null;
    this.providerInitError = null;
    this.providerManager = null;
    this.tenantSettings = null;
    this.tenantSettingsLoaded = false;
    this.providerSettingsFingerprint = null;
    this.failedProviderInitAt = null;
    this.mailboxStateKey = null;
    this.usingSystemProvider = false;
    this.usingFallbackSystemProvider = false;
  }

  // Strict, tenant-scoped read; errors propagate rather than meaning "no mailbox".
  private static async loadMicrosoftMailboxState(
    tenantId: string,
    settings: TenantEmailSettings | null,
    knex: Knex | Knex.Transaction
  ): Promise<Array<Record<string, unknown>>> {
    if (settings?.emailProvider?.toLowerCase() !== 'microsoft') return [];

    const ids = new Set<string>();
    for (const config of settings.providerConfigs ?? []) {
      if (config.providerType !== 'microsoft' || !config.isEnabled) continue;
      const inboundId = config.config?.inboundProviderId;
      ids.add(typeof inboundId === 'string' ? inboundId : config.providerId);
    }
    for (const sender of settings.outboundSenders ?? []) {
      if (sender.microsoft_provider_id) ids.add(sender.microsoft_provider_id);
    }
    if (ids.size === 0) return [];

    const rows = await tenantDb(knex, tenantId).table('email_providers')
      .whereIn('id', [...ids])
      .where({ provider_type: 'microsoft' })
      .select('id', 'is_active', 'status', 'updated_at');

    return rows
      .map((row: any) => ({
        id: row.id,
        isActive: row.is_active,
        status: row.status,
        updatedAt: row.updated_at instanceof Date ? row.updated_at.toISOString() : row.updated_at ?? null,
      }))
      .sort((a: any, b: any) => String(a.id).localeCompare(String(b.id)));
  }

  private static getProviderSettingsFingerprint(settings: TenantEmailSettings | null): string {
    const providerState = {
      defaultFromDomain: settings?.defaultFromDomain ?? null,
      emailProvider: settings?.emailProvider ?? null,
      providerConfigs: settings?.providerConfigs ?? [],
      // Every settings action advances updatedAt. Including it makes a save an
      // explicit cross-process refresh signal even if the submitted provider
      // values happen to be identical to the prior values.
      updatedAt: settings?.updatedAt ?? null,
      // Enterprise tenant mail can fall back directly to the system provider,
      // so its environment-backed credentials are part of this snapshot too.
      systemProvider: isEnterprise
        ? SystemEmailProviderFactory.getConfigFingerprint()
        : null,
    };

    return createHash('sha256').update(JSON.stringify(providerState)).digest('hex');
  }

  private buildSystemFallbackFromAddress(tenantCompanyName?: string | null): EmailAddress {
    const systemAddress = parseEmailAddress(process.env.EMAIL_FROM || process.env.SMTP_FROM);
    if (!systemAddress?.email || !isValidEmailAddress(systemAddress.email)) {
      throw new Error('System fallback sender is missing or malformed; set EMAIL_FROM to a valid, verified system-domain address');
    }

    return {
      email: systemAddress.email,
      name: this.buildTenantFromAddress(tenantCompanyName).name || systemAddress.name,
    };
  }

  private static async loadTenantEmailSettings(
    tenantId: string,
    knex: Knex | Knex.Transaction
  ): Promise<TenantEmailSettings | null> {
    const db = tenantDb(knex, tenantId);
    const [outboundSenders, outboundRoutes] = await Promise.all([
      db.table('email_sender_addresses').select('*'),
      db.table('email_sender_routes').select('*'),
    ]);

    // Hold the row lock from trusted snapshot read through binding. A settings
    // writer must either commit first (and its fingerprint is observed here),
    // or wait until this legacy identity has been durably bound. This makes the
    // first binding a single serialized transition across all application nodes.
    const settings = await knex.transaction(async (trx) => {
      const lockedDb = tenantDb(trx, tenantId);
      const row = await lockedDb.table('tenant_email_settings').forUpdate().first();
      if (!row) return null;

      const persistedConfigs = TenantEmailService.normalizeProviderConfigs(row.provider_configs);
      const boundConfigs = bindLegacyProviderSecrets(persistedConfigs);
      if (JSON.stringify(boundConfigs) !== JSON.stringify(persistedConfigs)) {
        await lockedDb.table('tenant_email_settings')
          .update({ provider_configs: JSON.stringify(boundConfigs) });
        return { ...row, provider_configs: JSON.stringify(boundConfigs) };
      }
      return row;
    });

    if (!settings) {
      logger.warn(`[TenantEmailService] No email settings found for tenant ${tenantId}`);
      return null;
    }

    return {
      ...TenantEmailService.normalizeSettingsRecord(tenantId, settings),
      outboundSenders,
      outboundRoutes,
    };
  }

  /**
   * Resolve the tenant's default sender identity (email + display name) purely
   * from persisted settings and environment fallbacks, re-homed onto the
   * configured outbound domain. Exposed as a static so callers that need the
   * resolved address without a configured From override — notably the ticketing
   * subscriber layering a tenant display name onto the default address — reuse
   * this logic instead of re-deriving it.
   */
  static getDefaultFromAddress(
    settings?: TenantEmailSettings | null,
    tenantCompanyName?: string | null
  ): EmailAddress {
    return resolveDefaultFromAddress(settings, tenantCompanyName);
  }

  static resolveOutboundSender(
    request: Pick<OutboundSenderRequest, 'tenantId' | 'mailClass' | 'senderId' | 'allowUnverifiedSender'>,
    settings: TenantEmailSettings,
    companyName?: string | null,
  ) {
    return resolveOutboundSender(request, settings, companyName);
  }

  static async resolveOutboundSenderForTenant(request: { tenantId: string; mailClass: import('@alga-psa/types').OutboundMailClass; senderId?: string }, settings: TenantEmailSettings, knex: Knex | Knex.Transaction) {
    const companyName = await resolveTenantCompanyName(knex, request.tenantId);
    return resolveOutboundSender(request, settings, companyName);
  }
}
