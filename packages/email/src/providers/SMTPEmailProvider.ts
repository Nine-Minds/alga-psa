/**
 * SMTP Email Provider - Implements email sending via SMTP protocol
 */

import nodemailer, { type Transporter } from 'nodemailer';
import logger from '@alga-psa/core/logger';
import { onWireMessageIdFields } from '../onWireMessageId';
import {
  IEmailProvider,
  EmailMessage,
  EmailSendResult,
  EmailProviderCapabilities,
  EmailProviderError,
  EmailAddress,
  EmailAttachment
} from '@alga-psa/types';

interface SMTPConfig {
  host: string;
  port: number;
  secure?: boolean; // true for 465, false for other ports
  // Optional: some relays (e.g. an on-LAN smtp-oauth-relay) accept mail
  // without client authentication. When omitted, no AUTH is attempted.
  username?: string;
  password?: string;
  from: string;
  rejectUnauthorized?: boolean;
  requireTLS?: boolean;
}

/**
 * Build the nodemailer transport options from a raw SMTP provider config.
 * Exported so diagnostics can reuse the exact transport settings (including
 * TLS/AUTH decisions) rather than re-deriving them.
 */
export function buildSmtpTransportOptions(config: Record<string, any>): {
  options: any;
  secure: boolean;
  requireTLS: boolean;
  authConfigured: boolean;
} {
  const secure = config.secure ?? (parseInt(config.port?.toString() || '587', 10) === 465);
  const requireTLS = config.requireTLS ?? false;
  const authConfigured = Boolean(config.username && config.password);

  const options: any = {
    host: config.host,
    port: parseInt(config.port?.toString() || '587', 10),
    secure,
    tls: {
      rejectUnauthorized: config.rejectUnauthorized ?? true,
    },
  };

  if (authConfigured) {
    options.auth = { user: config.username, pass: config.password };
  }
  if (requireTLS) {
    options.requireTLS = true;
  }

  return { options, secure, requireTLS, authConfigured };
}


/**
 * Amazon SES's SMTP interface discards the Message-ID we put on the message and
 * stamps its own `<id@email.amazonses.com>` (us-east-1; other regions use
 * `<id@{region}.amazonses.com>`). The id is only reported in the final reply line,
 * `250 Ok <id>`. Recipients reply to the on-wire id, so that is the id inbound
 * threading must be able to match (alga-2026-0002798).
 */
export function resolveSesOnWireMessageId(host: string | undefined, response: unknown): string | null {
  const region = /^email-smtp(?:-fips)?\.([a-z0-9-]+)\.amazonaws\.com$/i.exec(host?.trim() ?? '')?.[1]?.toLowerCase();
  if (!region || typeof response !== 'string') {
    return null;
  }
  const sesId = /^250 Ok ([A-Za-z0-9-]+)\s*$/.exec(response.trim())?.[1];
  if (!sesId) {
    return null;
  }
  return `<${sesId}@${region === 'us-east-1' ? 'email' : region}.amazonses.com>`;
}

export class SMTPEmailProvider implements IEmailProvider {
  public readonly providerId: string;
  public readonly providerType = 'smtp';
  public readonly capabilities: EmailProviderCapabilities = {
    supportsHtml: true,
    supportsAttachments: true,
    supportsTemplating: false, // We handle templating at the manager level
    supportsBulkSending: false, // SMTP is typically one-by-one
    supportsTracking: false,
    supportsCustomDomains: true, // SMTP can send from any domain configured
    maxAttachmentSize: 25 * 1024 * 1024, // 25MB default
    maxRecipientsPerMessage: 100
  };

  private transporter: Transporter | null = null;
  private config: SMTPConfig | null = null;
  private initialized = false;

  constructor(providerId: string) {
    this.providerId = providerId;
    logger.info(`[SMTPEmailProvider:${this.providerId}] Created SMTP email provider`);
  }

  async initialize(config: Record<string, any>): Promise<void> {
    logger.info(`[SMTPEmailProvider:${this.providerId}] Initializing SMTP provider`);
    
    try {
      this.config = this.validateConfiguration(config);
      await this.createTransporter();
      this.initialized = true;
      
      logger.info(`[SMTPEmailProvider:${this.providerId}] SMTP provider initialized successfully`);
    } catch (error: any) {
      logger.error(`[SMTPEmailProvider:${this.providerId}] Failed to initialize:`, error);
      throw new EmailProviderError(
        `SMTP initialization failed: ${error.message}`,
        this.providerId,
        this.providerType,
        false,
        'INIT_FAILED'
      );
    }
  }

  async sendEmail(message: EmailMessage, tenantId: string): Promise<EmailSendResult> {
    if (!this.initialized || !this.transporter || !this.config) {
      throw new EmailProviderError(
        'SMTP provider not initialized',
        this.providerId,
        this.providerType,
        false,
        'NOT_INITIALIZED'
      );
    }

    try {
      logger.info(`[SMTPEmailProvider:${this.providerId}] Sending email to ${message.to.map(t => t.email).join(', ')}`);
      
      const mailOptions = this.buildMailOptions(message);
      const result = await this.transporter.sendMail(mailOptions);
      
      if (message.singleAttempt && result.rejected?.length) {
        // A relay may accept only some recipients. Resending could duplicate those copies.
        return { success: false, providerId: this.providerId, providerType: this.providerType, sentAt: new Date() };
      }
      if (!message.singleAttempt) logger.info(`[SMTPEmailProvider:${this.providerId}] Email sent successfully:`, {
        messageId: result.messageId,
        response: result.response,
        tenantId
      });

      // Prefer the on-wire id when the relay rewrote ours (Amazon SES SMTP).
      // Shared on-wire contract (onWireMessageId.ts): rfcMessageId = on-wire id,
      // metadata.generatedRfcMessageId = the id we generated.
      const sesMessageId = resolveSesOnWireMessageId(this.config.host, result.response);
      const onWire = onWireMessageIdFields(result.messageId, sesMessageId);

      return {
        success: true,
        messageId: result.messageId,
        providerMessageId: result.messageId,
        rfcMessageId: onWire.rfcMessageId ?? result.messageId,
        providerId: this.providerId,
        providerType: this.providerType,
        sentAt: new Date(),
        metadata: {
          response: result.response,
          envelope: result.envelope,
          ...onWire.metadata,
          ...(onWire.metadata && sesMessageId ? { sesMessageId } : {})
        }
      };
    } catch (error: any) {
      if (!message.singleAttempt) logger.error(`[SMTPEmailProvider:${this.providerId}] Failed to send email:`, error);

      const isRetryable = this.isRetryableError(error);
      const responseCode = Number.isFinite(Number(error?.responseCode))
        ? Number(error.responseCode)
        : undefined;
      // Nodemailer also labels socket errors after DATA as CONN. Only setup-specific
      // errors or a negative SMTP reply establish non-delivery for prepared sends.
      const setupFailure = message.singleAttempt
        ? error.originalCode === 'ECONNREFUSED' || error.code === 'ETLS' ||
          ['CONNECT_TIMEOUT', 'GREETING_TIMEOUT', 'UPGRADE_TIMEOUT'].includes(error.timeoutType)
        : error.command === 'CONN';

      return {
        success: false,
        providerId: this.providerId,
        providerType: this.providerType,
        error: 'SMTP send failed. Check the SMTP host, port, credentials, and TLS settings.',
        sentAt: new Date(),
        metadata: {
          definitelyNotSent: ['ECONNREFUSED', 'ENOTFOUND', 'EDNS', 'EAUTH', 'EENVELOPE'].includes(error.code) ||
            setupFailure || error.command === 'AUTH' ||
            (Number(error.responseCode) >= 400 && Number(error.responseCode) < 600),
          errorCode: error.code,
          command: error.command,
          // Native protocol evidence only (server response text, never the AUTH
          // payload), so diagnostics can show the real rejection.
          response: typeof error.response === 'string' ? error.response : undefined,
          responseCode,
          status: responseCode,
          retryable: isRetryable
        }
      };
    }
  }

  async healthCheck(): Promise<{ healthy: boolean; details?: string }> {
    if (!this.initialized || !this.transporter) {
      return {
        healthy: false,
        details: 'Provider not initialized'
      };
    }

    try {
      await this.transporter.verify();
      return {
        healthy: true,
        details: 'SMTP connection verified'
      };
    } catch (error: any) {
      logger.error(`[SMTPEmailProvider:${this.providerId}] Health check failed:`, error);
      return {
        healthy: false,
        details: `SMTP verification failed: ${error.message}`
      };
    }
  }

  async getRateLimitStatus(): Promise<{
    remaining: number;
    resetAt: Date;
    limit: number;
  }> {
    // SMTP servers typically don't have explicit rate limits exposed
    // Return a conservative estimate
    return {
      remaining: 1000,
      resetAt: new Date(Date.now() + 60 * 60 * 1000), // 1 hour from now
      limit: 1000
    };
  }

  validateConfiguration(config: Record<string, any>): SMTPConfig {
    // username/password are intentionally not required: relays that accept
    // unauthenticated mail can be configured with host/port/from only.
    const requiredFields = ['host', 'port', 'from'];
    const missingFields = requiredFields.filter(field => !config[field]);

    if (missingFields.length > 0) {
      throw new Error(`Missing required SMTP configuration fields: ${missingFields.join(', ')}`);
    }

    // If either credential is supplied, both must be, otherwise AUTH is malformed.
    const hasUsername = Boolean(config.username);
    const hasPassword = Boolean(config.password);
    if (hasUsername !== hasPassword) {
      throw new Error('SMTP username and password must be provided together (or both omitted for an unauthenticated relay)');
    }

    // Validate port
    const port = parseInt(config.port?.toString() || '587', 10);
    if (isNaN(port) || port < 1 || port > 65535) {
      throw new Error('Invalid SMTP port number');
    }

    return {
      host: config.host,
      port,
      secure: config.secure ?? (port === 465),
      username: hasUsername ? config.username : undefined,
      password: hasPassword ? config.password : undefined,
      from: config.from,
      rejectUnauthorized: config.rejectUnauthorized ?? true,
      requireTLS: config.requireTLS ?? false
    };
  }

  private async createTransporter(): Promise<void> {
    if (!this.config) {
      throw new Error('No configuration available');
    }

    const { options: transportOptions } = buildSmtpTransportOptions(this.config as unknown as Record<string, any>);

    this.transporter = nodemailer.createTransport(transportOptions);

    // Verify the connection
    try {
      await this.transporter?.verify();
      logger.info(`[SMTPEmailProvider:${this.providerId}] SMTP connection verified`);
    } catch (error: any) {
      logger.error(`[SMTPEmailProvider:${this.providerId}] SMTP verification failed:`, error);
      throw error;
    }
  }

  private buildMailOptions(message: EmailMessage): any {
    if (!this.config) {
      throw new Error('No configuration available');
    }

    const mailOptions: any = {
      from: message.singleAttempt ? { address: message.from.email, name: message.from.name ?? '' } : this.formatAddress(message.from),
      to: message.to.map(addr => this.formatAddress(addr)).join(', '),
      subject: message.subject
    };

    if (message.cc && message.cc.length > 0) {
      mailOptions.cc = message.cc.map(addr => this.formatAddress(addr)).join(', ');
    }

    if (message.bcc && message.bcc.length > 0) {
      mailOptions.bcc = message.bcc.map(addr => this.formatAddress(addr)).join(', ');
    }

    if (message.replyTo) {
      mailOptions.replyTo = this.formatAddress(message.replyTo);
    }

    if (message.text) {
      mailOptions.text = message.text;
    }

    if (message.html) {
      mailOptions.html = message.html;
    }

    if (message.attachments && message.attachments.length > 0) {
      mailOptions.attachments = message.attachments.map(att => this.convertAttachment(att));
    }

    if (message.headers) {
      mailOptions.headers = message.headers;
    }

    return mailOptions;
  }

  private formatAddress(address: EmailAddress): string {
    if (address.name) {
      return `"${address.name}" <${address.email}>`;
    }
    return address.email;
  }

  private convertAttachment(attachment: EmailAttachment): any {
    const result: any = {
      filename: attachment.filename,
      content: attachment.content
    };

    if (attachment.contentType) {
      result.contentType = attachment.contentType;
    }

    if (attachment.cid) {
      result.cid = attachment.cid;
      // Nodemailer puts it in the related part either way; saying so explicitly
      // keeps Outlook from also listing the logo as a file attachment.
      result.contentDisposition = 'inline';
    }

    return result;
  }

  private isRetryableError(error: any): boolean {
    // Determine if the error is retryable based on SMTP error codes
    const retryableCodes = [
      'ECONNRESET',
      'ENOTFOUND',
      'ECONNREFUSED',
      'ETIMEDOUT',
      'EMFILE',
      'ENFILE',
      'ENOMEM'
    ];

    if (retryableCodes.includes(error.code)) {
      return true;
    }

    // Check SMTP response codes
    if (error.responseCode) {
      const code = parseInt(error.responseCode.toString(), 10);
      // 4xx codes are generally temporary failures
      if (code >= 400 && code < 500) {
        return true;
      }
    }

    return false;
  }
}
