/**
 * Email Provider Manager - Handles email provider configuration and sending
 */

import type { Knex } from 'knex';
import logger from '@alga-psa/core/logger';
import { getSecretProviderInstance } from '@alga-psa/core/secrets';
import { findProviderSecretMismatch, normalizeProviderSecretAliases, SECRET_IDENTITY_MISMATCH_MESSAGE } from '@alga-psa/core/providerConnectionIdentity';
import { getConnection, tenantDb } from '@alga-psa/db';
import { describeMicrosoftGraphFailureForLog } from '@alga-psa/shared/services/email/emailLogRedaction';
import { describeMicrosoftProviderFailureForLog } from './microsoftProviderFailureLog';
import { buildMicrosoftEmailProviderConfig } from '@alga-psa/shared/services/email/microsoftEmailProviderConfig';
import { normalizeSecretValue, resolveProviderSecrets } from '../providerSecrets';
import { SystemEmailProviderFactory } from '../system/SystemEmailProviderFactory';
import {
  IEmailProvider,
  IEmailProviderManager,
  EmailMessage,
  EmailSendResult,
  TenantEmailSettings,
  EmailProviderError,
  EmailProviderConfig,
} from '@alga-psa/types';

export class EmailProviderManager implements IEmailProviderManager {
  private providers: Map<string, IEmailProvider> = new Map(); // Key: tenantId (Active provider)
  private providerCache: Map<string, IEmailProvider> = new Map(); // Key: providerId (All initialized providers)
  private tenantSettings: Map<string, TenantEmailSettings> = new Map();

  constructor() {
    logger.info('[EmailProviderManager] Initializing email provider manager');
  }

  async initialize(tenantSettings: TenantEmailSettings, options?: { tenantOnly: boolean }): Promise<void> {
    const tenantId = tenantSettings.tenantId;
    this.assertProviderSecretsMatch(tenantSettings);
    logger.info(`[EmailProviderManager] Initializing for tenant: ${tenantId}`);
    
    this.tenantSettings.set(tenantId, tenantSettings);
    this.providers.delete(tenantId);
    this.providerCache.delete(this.getSystemProviderCacheKey(tenantId));
    
    // Clear cache for this tenant's providers to ensure fresh config
    if (tenantSettings.providerConfigs) {
      for (const config of tenantSettings.providerConfigs) {
        this.providerCache.delete(config.providerId);
      }
    }
    
    // Microsoft senders may be backed by different connected mailboxes. Keep
    // one initialized provider per enabled mailbox and retain the first as default.
    const enabledConfigs = tenantSettings.providerConfigs.filter(config => config.isEnabled);
    const enabledConfig = enabledConfigs[0];
    
    if (enabledConfig) {
      let initializingConfig = enabledConfig;
      try {
        logger.debug(`[EmailProviderManager] Initializing provider: ${enabledConfig.providerId} (${enabledConfig.providerType})`);

        const configsToInitialize = enabledConfig.providerType === 'microsoft' ? enabledConfigs : [enabledConfig];
        for (const config of configsToInitialize) {
          initializingConfig = config;
          const inboundProviderId = config.config?.inboundProviderId;
          const configToInitialize = await this.resolveProviderConfig(
            tenantId,
            config,
            config.providerType === 'microsoft' && typeof inboundProviderId === 'string' ? inboundProviderId : config.providerId,
            undefined,
            options,
          );
          const provider = await this.createProvider(config);
          await provider.initialize(configToInitialize);
          this.providerCache.set(config.providerId, provider);
          if (config.providerType === 'microsoft' && typeof inboundProviderId === 'string') {
            this.providerCache.set(inboundProviderId, provider);
          }
          if (!this.providers.has(tenantId)) this.providers.set(tenantId, provider);
        }
        const provider = this.providers.get(tenantId)!;
        
        logger.info(`[EmailProviderManager] Initialized provider: ${provider.providerId} (${provider.providerType}) for tenant ${tenantId}`);
      } catch (error) {
        const diagnostics = initializingConfig.providerType === 'microsoft'
          ? describeMicrosoftProviderFailureForLog(error)
          : error;
        logger.error(`[EmailProviderManager] Failed to initialize provider ${initializingConfig.providerId}:`, diagnostics);
        throw error;
      }
    } else {
      logger.warn(`[EmailProviderManager] No enabled provider found for tenant ${tenantId}`);
      if (!options?.tenantOnly) await this.initializeSystemFallbackProvider(tenantId);
    }
  }

  async sendEmail(message: EmailMessage, tenantId: string): Promise<EmailSendResult> {
    const activeTransport = this.tenantSettings.get(tenantId)?.emailProvider?.toLowerCase();
    const requestedProviderId = activeTransport === 'microsoft' ? message.microsoftProviderId : undefined;
    if (requestedProviderId && !this.providerCache.has(requestedProviderId)) {
      const microsoftConfig = this.tenantSettings.get(tenantId)?.providerConfigs.find(config => config.providerType === 'microsoft' && config.isEnabled);
      if (microsoftConfig) {
        const provider = await this.createProvider(microsoftConfig);
        const resolvedConfig = await this.resolveProviderConfig(tenantId, microsoftConfig, requestedProviderId);
        await provider.initialize(resolvedConfig);
        this.providerCache.set(requestedProviderId, provider);
      }
    }
    const provider = (requestedProviderId && this.providerCache.get(requestedProviderId)) || this.providers.get(tenantId);
    if (requestedProviderId && !this.providerCache.has(requestedProviderId)) {
      throw new EmailProviderError(`Microsoft sender provider ${requestedProviderId} is not configured`, requestedProviderId, 'microsoft', false, 'MICROSOFT_PROVIDER_NOT_CONFIGURED');
    }
    
    if (!provider) {
      throw new EmailProviderError(
        'No email provider configured',
        'manager',
        'manager',
        false,
        'NO_PROVIDER'
      );
    }

    try {
      logger.info(`[EmailProviderManager] Sending email via ${provider.providerId}`);
      
      const result = await provider.sendEmail(message, tenantId);
      
      if (!message.singleAttempt) {
        if (result.success) {
          logger.info(`[EmailProviderManager] Email sent successfully via ${provider.providerId}, messageId: ${result.messageId}`);
        } else if (provider.providerType === 'microsoft') {
          logger.warn(`[EmailProviderManager] Email send failed via ${provider.providerId}:`,
            describeMicrosoftGraphFailureForLog({
              status: result.metadata?.status,
              code: result.metadata?.errorCode,
              requestId: result.metadata?.requestId,
            }));
        } else {
          logger.warn(`[EmailProviderManager] Email send failed via ${provider.providerId}: ${result.error}`);
        }
      }
      
      return result;
    } catch (error: any) {
      if (!message.singleAttempt) {
        logger.error(`[EmailProviderManager] Provider ${provider.providerId} threw exception:`,
          provider.providerType === 'microsoft' ? describeMicrosoftProviderFailureForLog(error) : error);
      }
      
      throw error instanceof EmailProviderError 
        ? error 
        : new EmailProviderError(
            error.message,
            provider.providerId,
            provider.providerType,
            true
          );
    }
  }

  async validateMicrosoftProvider(providerId: string, tenantId: string): Promise<void> {
    const config = this.tenantSettings.get(tenantId)?.providerConfigs.find((item) => item.providerType === 'microsoft' && item.isEnabled);
    if (!config) throw new EmailProviderError('No Microsoft mailbox is configured for this tenant.', providerId, 'microsoft', false, 'MICROSOFT_PROVIDER_NOT_CONFIGURED');
    await this.resolveMicrosoftProviderConfig(tenantId, config, providerId);
  }

  async sendBulkEmails(messages: EmailMessage[], tenantId: string): Promise<EmailSendResult[]> {
    const provider = this.providers.get(tenantId);
    
    if (!provider) {
      throw new EmailProviderError(
        'No email provider configured',
        'manager',
        'manager',
        false,
        'NO_PROVIDER'
      );
    }

    try {
      logger.info(`[EmailProviderManager] Attempting bulk send via ${provider.providerId} (${messages.length} messages)`);
      
      let results: EmailSendResult[];
      
      if (provider.sendBulkEmails && provider.capabilities.supportsBulkSending) {
        results = await provider.sendBulkEmails(messages, tenantId);
      } else {
        // Send individually if bulk not supported
        results = [];
        for (const message of messages) {
          try {
            const result = await provider.sendEmail(message, tenantId);
            results.push(result);
          } catch (error: any) {
            results.push({
              success: false,
              providerId: provider.providerId,
              providerType: provider.providerType,
              error: error.message,
              sentAt: new Date()
            });
          }
        }
      }
      
      const successCount = results.filter(r => r.success).length;
      const failureCount = results.length - successCount;
      
      logger.info(`[EmailProviderManager] Bulk send completed via ${provider.providerId}: ${successCount} success, ${failureCount} failures`);
      
      return results;
    } catch (error: any) {
      logger.error(`[EmailProviderManager] Bulk send failed via ${provider.providerId}:`,
        provider.providerType === 'microsoft' ? describeMicrosoftProviderFailureForLog(error) : error);
      throw error;
    }
  }

  async getAvailableProviders(tenantId: string): Promise<IEmailProvider[]> {
    const provider = this.providers.get(tenantId);
    return provider ? [provider] : [];
  }

  async getProvidersHealth(tenantId: string): Promise<Array<{
    providerId: string;
    healthy: boolean;
    details?: string;
  }>> {
    const provider = this.providers.get(tenantId);
    
    if (!provider) {
      return [];
    }
    
    try {
      const health = await provider.healthCheck();
      return [{
        providerId: provider.providerId,
        healthy: health.healthy,
        details: health.details
      }];
    } catch (error: any) {
      return [{
        providerId: provider.providerId,
        healthy: false,
        details: `Health check failed: ${error.message}`
      }];
    }
  }

  async updateTenantSettings(tenantId: string, settings: Partial<TenantEmailSettings>): Promise<void> {
    const currentSettings = this.tenantSettings.get(tenantId);
    if (!currentSettings) {
      throw new Error(`No settings found for tenant: ${tenantId}`);
    }
    
    const updatedSettings: TenantEmailSettings = {
      ...currentSettings,
      ...settings,
      updatedAt: new Date()
    };
    
    this.tenantSettings.set(tenantId, updatedSettings);
    
    // Re-initialize provider if provider configs changed
    if (settings.providerConfigs) {
      await this.initialize(updatedSettings);
    }
    
    logger.info(`[EmailProviderManager] Updated settings for tenant: ${tenantId}`);
  }

  /** Check a selected, configured transport without initializing it or opening a connection. */
  async validateConfiguredTransport(
    settings: TenantEmailSettings, config: EmailProviderConfig, providerId: string | undefined, db: Knex,
  ): Promise<void> {
    this.assertProviderSecretsMatch(settings);
    const resolved = await this.resolveProviderConfig(settings.tenantId, config, providerId, db);
    const provider = await this.createProvider(config);
    provider.validateConfiguration(resolved);
  }

  private assertProviderSecretsMatch(tenantSettings: TenantEmailSettings): void {
    const secretMismatch = findProviderSecretMismatch(tenantSettings);
    if (secretMismatch) {
      throw new EmailProviderError(
        SECRET_IDENTITY_MISMATCH_MESSAGE,
        secretMismatch.providerId ?? secretMismatch.providerType,
        secretMismatch.providerType,
        false,
        'SECRET_IDENTITY_MISMATCH',
      );
    }
  }

  /**
   * Resolve the runtime config for a saved provider config using the same
   * secret/vendor lookups as real sending (Microsoft inbound provider binding,
   * Resend secret fallback). Exposed so diagnostics dispatch through production
   * selection instead of re-deriving it.
   */
  public async resolveProviderConfig(tenantId: string, config: EmailProviderConfig, providerId?: string, db?: Knex, options?: { tenantOnly: boolean }): Promise<Record<string, any>> {
    const rawConfig = typeof config.config === 'object' && config.config !== null ? config.config : {};
    const originalConfig = config.providerType === 'resend'
      ? normalizeProviderSecretAliases(rawConfig, config.providerType)
      : rawConfig;

    if (config.providerType === 'microsoft') {
      return this.resolveMicrosoftProviderConfig(tenantId, config, providerId ?? config.providerId, db);
    }

    if (config.providerType !== 'resend' && config.providerType !== 'smtp') {
      return originalConfig;
    }

    // Secrets live in the tenant secret provider; refs in `config.secretRefs`.
    const secretProvider = await getSecretProviderInstance();
    const resolvedConfig = await resolveProviderSecrets(tenantId, config, secretProvider);

    if (config.providerType !== 'resend') {
      return resolvedConfig;
    }

    // System/env fallback applies only when the tenant has neither a secret
    // reference nor a legacy inline key.
    if (normalizeSecretValue(resolvedConfig.apiKey ?? resolvedConfig.api_key)) {
      return resolvedConfig;
    }

    const fallbackApiKey = await this.getResendFallbackApiKey(tenantId, config.providerId, options?.tenantOnly);
    if (!fallbackApiKey) {
      return resolvedConfig;
    }

    return {
      ...resolvedConfig,
      apiKey: fallbackApiKey,
    };
  }

  private async resolveMicrosoftProviderConfig(
    tenantId: string,
    config: EmailProviderConfig,
    providerId: string,
    connection?: Knex,
  ): Promise<Record<string, any>> {
    const requestedProviderId = providerId;
    const knex = connection ?? await getConnection(tenantId);
    const db = tenantDb(knex, tenantId);
    const provider = await db.table('email_providers')
      .where({ id: requestedProviderId, provider_type: 'microsoft' })
      .first();

    if (!provider) {
      throw new EmailProviderError(
        'The selected Microsoft mailbox no longer exists. Choose an active Microsoft 365 mailbox in outbound email settings.',
        config.providerId,
        config.providerType,
        false,
        'MICROSOFT_PROVIDER_NOT_FOUND'
      );
    }
    if (!provider.is_active || provider.status !== 'connected') {
      throw new EmailProviderError(
        'The selected Microsoft mailbox is not connected. Reconnect it before using it for outbound email.',
        config.providerId,
        config.providerType,
        false,
        'MICROSOFT_PROVIDER_NOT_CONNECTED'
      );
    }

    const vendorConfig = await db.table('microsoft_email_provider_config')
      .where({ email_provider_id: provider.id })
      .first();
    if (!vendorConfig) {
      throw new EmailProviderError(
        'The selected Microsoft mailbox has no OAuth configuration. Reconnect it before sending email.',
        config.providerId,
        config.providerType,
        false,
        'MICROSOFT_CONFIG_NOT_FOUND'
      );
    }

    const inboundProvider = await buildMicrosoftEmailProviderConfig({
      id: provider.id,
      tenant: provider.tenant,
      name: provider.provider_name || provider.mailbox,
      provider_type: 'microsoft',
      mailbox: provider.mailbox,
      folder_to_monitor: 'Inbox',
      active: provider.is_active,
      webhook_notification_url: '',
      connection_status: provider.status,
      created_at: provider.created_at,
      updated_at: provider.updated_at,
      provider_config: vendorConfig,
    });

    return { inboundProvider };
  }

  private async getResendFallbackApiKey(
    tenantId: string,
    providerId: string,
    tenantOnly?: boolean,
  ): Promise<string | undefined> {
    try {
      const secretProvider = await getSecretProviderInstance();
      const tenantSecret =
        normalizeSecretValue(await secretProvider.getTenantSecret(tenantId, 'resend_api_key')) ??
        normalizeSecretValue(await secretProvider.getTenantSecret(tenantId, `resend_api_key_${providerId}`));

      if (tenantSecret) {
        logger.info(
          `[EmailProviderManager] Using tenant-scoped Resend API key fallback for provider ${providerId} in tenant ${tenantId}`
        );
        return tenantSecret;
      }

      if (tenantOnly) return undefined;
      const appSecret = normalizeSecretValue(await secretProvider.getAppSecret('resend_api_key'));
      if (appSecret) {
        logger.info(
          `[EmailProviderManager] Using app-scoped Resend API key fallback for provider ${providerId} in tenant ${tenantId}`
        );
        return appSecret;
      }
    } catch (error) {
      logger.warn(
        `[EmailProviderManager] Failed to read Resend API key fallback from secret provider for provider ${providerId}`,
        {
          tenantId,
          error: error instanceof Error ? error.message : String(error),
        }
      );
    }

    if (tenantOnly) return undefined;
    const envApiKey = normalizeSecretValue(process.env.RESEND_API_KEY);
    if (envApiKey) {
      logger.info(
        `[EmailProviderManager] Using environment Resend API key fallback for provider ${providerId} in tenant ${tenantId}`
      );
      return envApiKey;
    }

    return undefined;
  }

  private async initializeSystemFallbackProvider(tenantId: string): Promise<void> {
    const provider = await SystemEmailProviderFactory.createProvider();
    if (!provider) {
      logger.warn(`[EmailProviderManager] System email provider fallback unavailable for tenant ${tenantId}`);
      return;
    }

    this.providers.set(tenantId, provider);
    this.providerCache.set(this.getSystemProviderCacheKey(tenantId), provider);

    logger.info(
      `[EmailProviderManager] Using system email provider fallback: ${provider.providerId} (${provider.providerType}) for tenant ${tenantId}`
    );
  }

  private getSystemProviderCacheKey(tenantId: string): string {
    return `system:${tenantId}`;
  }

  private async createProvider(config: EmailProviderConfig) {
    // Dynamic provider creation based on type
    switch (config.providerType) {
      case 'smtp':
        const { SMTPEmailProvider } = await import('./SMTPEmailProvider');
        return new SMTPEmailProvider(config.providerId);
      
      case 'resend':
        const { ResendEmailProvider } = await import('./ResendEmailProvider');
        return new ResendEmailProvider(config.providerId);

      case 'microsoft':
        const { MicrosoftGraphEmailProvider } = await import('./MicrosoftGraphEmailProvider');
        return new MicrosoftGraphEmailProvider(config.providerId);
      
      default:
        throw new Error(`Unsupported provider type: ${config.providerType}`);
    }
  }
}
