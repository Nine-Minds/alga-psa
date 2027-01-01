import logger from '@alga-psa/core/logger';
import { createHash } from 'node:crypto';
import { IEmailProvider, EmailProviderConfig } from '@alga-psa/types';
import { SMTPEmailProvider } from '../providers/SMTPEmailProvider';
import { ResendEmailProvider } from '../providers/ResendEmailProvider';
import { resolveSystemEmailState } from './systemEmailState';
import { warnOnceIfSystemEmailIntendedButMissing } from './systemEmailIntentWarning';

export interface SystemEmailProviderConfig {
  providerType: 'smtp' | 'resend';
  config: Record<string, any>;
}

/**
 * Factory for creating email providers for the system email service
 * Uses environment variables to determine which provider to create
 */
export class SystemEmailProviderFactory {
  /**
   * Hash every environment value that shapes the process-wide provider. This
   * lets long-lived services notice credential/address rotation without
   * retaining another plaintext copy of the credentials.
   */
  static getConfigFingerprint(): string {
    const config = {
      emailEnable: process.env.EMAIL_ENABLE,
      providerType: process.env.EMAIL_PROVIDER_TYPE,
      resendApiKey: process.env.RESEND_API_KEY,
      resendBaseUrl: process.env.RESEND_BASE_URL,
      emailHost: process.env.EMAIL_HOST,
      emailPort: process.env.EMAIL_PORT,
      emailUsername: process.env.EMAIL_USERNAME,
      emailUser: process.env.EMAIL_USER,
      emailPassword: process.env.EMAIL_PASSWORD,
      emailPass: process.env.EMAIL_PASS,
      emailFrom: process.env.EMAIL_FROM,
      smtpFrom: process.env.SMTP_FROM,
      rejectUnauthorized: process.env.EMAIL_REJECT_UNAUTHORIZED,
      requireTls: process.env.EMAIL_REQUIRE_TLS,
    };

    return createHash('sha256').update(JSON.stringify(config)).digest('hex');
  }

  /**
   * Create an email provider based on environment configuration
   */
  static async createProvider(): Promise<IEmailProvider | null> {
    const resolved = resolveSystemEmailState();

    if (resolved.state === 'disabled') {
      logger.info('[SystemEmailProviderFactory] System email is disabled (EMAIL_ENABLE=false)');
      return null;
    }

    if (resolved.state === 'unconfigured') {
      warnOnceIfSystemEmailIntendedButMissing();
      logger.info('[SystemEmailProviderFactory] System email is not configured (no provider credentials in the environment)');
      return null;
    }

    const providerType = resolved.providerType;
    const providerId = 'system-email-provider';

    logger.info(`[SystemEmailProviderFactory] Creating ${providerType} provider`);

    try {
      let provider: IEmailProvider;

      switch (providerType) {
        case 'resend':
          provider = await this.createResendProvider(providerId);
          break;
        case 'smtp':
        default:
          provider = await this.createSMTPProvider(providerId);
          break;
      }

      logger.info(`[SystemEmailProviderFactory] Successfully created ${providerType} provider`);
      return provider;
    } catch (error) {
      logger.error('[SystemEmailProviderFactory] Failed to create provider:', error);
      throw error;
    }
  }

  /**
   * Create SMTP provider from environment variables
   */
  private static async createSMTPProvider(providerId: string): Promise<IEmailProvider> {
    const config = {
      host: process.env.EMAIL_HOST,
      port: parseInt(process.env.EMAIL_PORT || '587', 10),
      secure: process.env.EMAIL_PORT === '465',
      username: process.env.EMAIL_USERNAME || process.env.EMAIL_USER,
      password: process.env.EMAIL_PASSWORD || process.env.EMAIL_PASS,
      from: process.env.EMAIL_FROM || 'noreply@example.com',
      rejectUnauthorized: process.env.EMAIL_REJECT_UNAUTHORIZED !== 'false',
      requireTLS: process.env.EMAIL_REQUIRE_TLS === 'true'
    };

    // Only host is strictly required here. Credentials are optional so an
    // unauthenticated relay works; SMTPEmailProvider validates the rest
    // (including the "both-or-neither" credential rule).
    if (!config.host) {
      throw new Error('Missing required SMTP configuration: EMAIL_HOST is required');
    }

    const provider = new SMTPEmailProvider(providerId);
    await provider.initialize(config);
    return provider;
  }

  /**
   * Create Resend provider from environment variables
   */
  private static async createResendProvider(providerId: string): Promise<IEmailProvider> {
    const apiKey = process.env.RESEND_API_KEY;
    
    if (!apiKey) {
      throw new Error('Missing required Resend API key. Please set RESEND_API_KEY environment variable.');
    }

    const config = {
      apiKey,
      baseUrl: process.env.RESEND_BASE_URL,
      defaultFromDomain: this.extractDomainFromEmail(process.env.EMAIL_FROM)
    };

    const provider = new ResendEmailProvider(providerId);
    await provider.initialize(config);
    return provider;
  }

  /**
   * Extract domain from email address
   */
  private static extractDomainFromEmail(email?: string): string | undefined {
    if (!email) return undefined;
    const match = email.match(/@(.+)$/);
    return match ? match[1] : undefined;
  }

  /**
   * Get provider configuration for logging (with sensitive data masked)
   */
  static getProviderConfigSummary(): Record<string, any> {
    const resolved = resolveSystemEmailState();

    if (resolved.state !== 'configured') {
      return { enabled: false, state: resolved.state };
    }

    const providerType = resolved.providerType;

    const summary: Record<string, any> = {
      enabled: true,
      state: resolved.state,
      providerType,
      from: process.env.EMAIL_FROM
    };

    if (providerType === 'smtp') {
      summary.host = process.env.EMAIL_HOST;
      summary.port = process.env.EMAIL_PORT;
      summary.secure = process.env.EMAIL_PORT === '465';
      summary.username = process.env.EMAIL_USERNAME || process.env.EMAIL_USER;
    } else if (providerType === 'resend') {
      summary.hasApiKey = !!process.env.RESEND_API_KEY;
      summary.defaultFromDomain = this.extractDomainFromEmail(process.env.EMAIL_FROM);
    }

    return summary;
  }
}
