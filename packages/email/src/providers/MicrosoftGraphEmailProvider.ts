/**
 * Microsoft Graph outbound email provider.
 *
 * Wire-format conversion stays here; OAuth refresh and credential persistence
 * remain in the existing inbound MicrosoftGraphAdapter.
 */

import logger from '@alga-psa/core/logger';
import nodemailer from 'nodemailer';
import type Mail from 'nodemailer/lib/mailer';
import type {
  EmailAddress,
  EmailAttachment,
  EmailMessage,
  EmailProviderCapabilities,
  EmailSendResult,
  IEmailProvider,
} from '@alga-psa/types';
import { EmailProviderError } from '@alga-psa/types';
import {
  MicrosoftGraphAdapter,
  type MicrosoftGraphSendMailPayload,
} from '@alga-psa/shared/services/email/providers/MicrosoftGraphAdapter';
import { extractGraphBodyCorrelationIds } from '@alga-psa/shared/services/email/microsoftGraphDiagnostics';
import {
  describeMicrosoftGraphFailureForLog,
  microsoftCorrelationIdForLog,
} from '@alga-psa/shared/services/email/emailLogRedaction';
import type { EmailProviderConfig as InboundEmailProviderConfig } from '@alga-psa/shared/interfaces/inbound-email.interfaces';

const SIMPLE_ATTACHMENT_LIMIT = 3 * 1024 * 1024;

class MicrosoftProviderValidationError extends Error {}

interface MicrosoftGraphConfig {
  inboundProvider: InboundEmailProviderConfig;
}

interface GraphRecipient {
  emailAddress: {
    address: string;
    name?: string;
  };
}

export class MicrosoftGraphEmailProvider implements IEmailProvider {
  public readonly providerId: string;
  public readonly providerType = 'microsoft';
  public readonly capabilities: EmailProviderCapabilities = {
    supportsHtml: true,
    supportsAttachments: true,
    supportsTemplating: false,
    supportsBulkSending: false,
    supportsTracking: false,
    supportsCustomDomains: false,
    maxAttachmentSize: SIMPLE_ATTACHMENT_LIMIT,
    maxRecipientsPerMessage: 500,
  };

  private adapter: MicrosoftGraphAdapter | null = null;
  private mailbox = '';
  private initialized = false;
  private readonly mimeTransport = nodemailer.createTransport({
    streamTransport: true,
    buffer: true,
    newline: 'windows',
  });

  constructor(providerId: string) {
    this.providerId = providerId;
  }

  async initialize(config: Record<string, any>): Promise<void> {
    try {
      const validated = this.validateConfiguration(config);
      this.mailbox = validated.inboundProvider.mailbox.trim();
      this.adapter = new MicrosoftGraphAdapter(validated.inboundProvider);
      await this.adapter.connect();
      this.initialized = true;
    } catch (error) {
      const diagnostics = describeMicrosoftGraphFailureForLog(error);
      logger.error(`[MicrosoftGraphEmailProvider:${this.providerId}] Initialization failed`, diagnostics);
      throw new EmailProviderError(
        error instanceof MicrosoftProviderValidationError
          ? `Microsoft Graph initialization failed: ${error.message}`
          : 'Microsoft Graph initialization failed. Test the mailbox connection and try again.',
        this.providerId,
        this.providerType,
        false,
        'INIT_FAILED',
        { graphDiagnostics: diagnostics }
      );
    }
  }

  async sendEmail(message: EmailMessage, tenantId: string): Promise<EmailSendResult> {
    this.ensureInitialized();

    let transportStarted = false;
    try {
      const payload = await this.buildSendPayload(message);
      transportStarted = true;
      const metadata = await this.adapter!.sendMail(payload, ...(message.singleAttempt ? [{ singleAttempt: true }] : []));
      if (!message.singleAttempt) logger.info(`[MicrosoftGraphEmailProvider:${this.providerId}] Email accepted by Microsoft Graph`, {
        tenantId,
        requestId: microsoftCorrelationIdForLog(metadata.requestId),
      });

      return {
        success: true,
        providerId: this.providerId,
        providerType: this.providerType,
        sentAt: new Date(),
        metadata,
      };
    } catch (error: any) {
      if (message.singleAttempt && !transportStarted) {
        return {
          success: false, providerId: this.providerId, providerType: this.providerType, sentAt: new Date(),
          error: 'Microsoft Graph could not encode the message.', metadata: { definitelyNotSent: true },
        };
      }
      if (error && typeof error === 'object') error.fromAddress = message.from?.email || this.mailbox;
      throw this.toProviderError(error, message.singleAttempt);
    }
  }

  async healthCheck(): Promise<{ healthy: boolean; details?: string }> {
    if (!this.initialized || !this.adapter) {
      return { healthy: false, details: 'Provider not initialized' };
    }

    try {
      const result = await this.adapter.testConnection();
      return result.success
        ? { healthy: true, details: `Microsoft Graph mailbox ${this.mailbox} is reachable` }
        : { healthy: false, details: result.error || 'Microsoft Graph connection test failed' };
    } catch (error) {
      return {
        healthy: false,
        details: error instanceof Error ? error.message : 'Microsoft Graph connection test failed',
      };
    }
  }

  validateConfiguration(config: Record<string, any>): MicrosoftGraphConfig {
    const inboundProvider = config?.inboundProvider as InboundEmailProviderConfig | undefined;
    if (!inboundProvider?.id || inboundProvider.provider_type !== 'microsoft') {
      throw new MicrosoftProviderValidationError('A Microsoft inbound email provider is required');
    }
    if (!inboundProvider.tenant) {
      throw new MicrosoftProviderValidationError('Microsoft provider tenant is required');
    }
    if (!inboundProvider.mailbox?.trim()) {
      throw new MicrosoftProviderValidationError('Microsoft sending mailbox is required');
    }

    const vendorConfig = inboundProvider.provider_config || {};
    if (!vendorConfig.access_token && !vendorConfig.refresh_token) {
      throw new MicrosoftProviderValidationError('Microsoft OAuth tokens are missing. Reconnect the mailbox.');
    }

    this.assertMailSendConsent(vendorConfig.access_token);
    return { inboundProvider };
  }

  private assertMailSendConsent(accessToken: unknown): void {
    if (typeof accessToken !== 'string') return;
    const payload = this.decodeJwtPayload(accessToken);
    if (!payload || typeof payload.scp !== 'string') return;

    const scopes = new Set(payload.scp.split(/\s+/).filter(Boolean));
    if (!scopes.has('Mail.Send')) {
      throw new MicrosoftProviderValidationError('Microsoft Mail.Send consent is missing. Reconnect the mailbox and grant outbound mail permission.');
    }
  }

  private decodeJwtPayload(token: string): Record<string, unknown> | null {
    try {
      const payload = token.split('.')[1];
      if (!payload) return null;
      const normalized = payload.replace(/-/g, '+').replace(/_/g, '/');
      const padded = normalized.padEnd(Math.ceil(normalized.length / 4) * 4, '=');
      return JSON.parse(Buffer.from(padded, 'base64').toString('utf8'));
    } catch {
      return null;
    }
  }

  private buildGraphMessage(message: EmailMessage): Record<string, unknown> {
    if (!message.to?.length) {
      throw new EmailProviderError(
        'At least one recipient is required',
        this.providerId,
        this.providerType,
        false,
        'INVALID_MESSAGE'
      );
    }

    const graphMessage: Record<string, unknown> = {
      subject: message.subject,
      body: {
        contentType: message.html ? 'HTML' : 'Text',
        content: message.html || message.text || '',
      },
      toRecipients: message.to.map(address => this.toRecipient(address)),
      from: { emailAddress: { address: message.from?.email || this.mailbox, name: message.from?.name || '' } },
    };

    if (message.cc?.length) graphMessage.ccRecipients = message.cc.map(address => this.toRecipient(address));
    if (message.bcc?.length) graphMessage.bccRecipients = message.bcc.map(address => this.toRecipient(address));
    if (message.replyTo) graphMessage.replyTo = [this.toRecipient(message.replyTo)];
    if (message.headers && Object.keys(message.headers).length > 0) {
      graphMessage.internetMessageHeaders = Object.entries(message.headers).map(([name, value]) => ({ name, value }));
    }
    if (message.attachments?.length) {
      graphMessage.attachments = message.attachments.map(attachment => this.toAttachment(attachment));
    }

    return graphMessage;
  }

  private async buildSendPayload(message: EmailMessage): Promise<MicrosoftGraphSendMailPayload> {
    const headers = Object.keys(message.headers || {});
    const requiresMime = Boolean(message.from?.name?.trim())
      || headers.some(name => !name.toLowerCase().startsWith('x-'));

    if (!requiresMime) {
      return { kind: 'json', message: this.buildGraphMessage(message), fromAddress: message.from?.email || this.mailbox };
    }

    const mime = await this.buildMimeMessage(message);
    return { kind: 'mime', content: mime.toString('base64'), fromAddress: message.from?.email || this.mailbox };
  }

  private async buildMimeMessage(message: EmailMessage): Promise<Buffer> {
    if (!message.to?.length) {
      throw new EmailProviderError(
        'At least one recipient is required',
        this.providerId,
        this.providerType,
        false,
        'INVALID_MESSAGE'
      );
    }

    const specialHeaders = this.extractSpecialHeaders(message.headers || {});
    const mail: Mail.Options = {
      from: {
        address: message.from?.email || this.mailbox,
        name: message.from?.name || '',
      },
      to: message.to.map(address => ({ address: address.email, name: address.name || '' })),
      cc: message.cc?.map(address => ({ address: address.email, name: address.name || '' })),
      bcc: message.bcc?.map(address => ({ address: address.email, name: address.name || '' })),
      replyTo: message.replyTo
        ? { address: message.replyTo.email, name: message.replyTo.name || '' }
        : undefined,
      subject: message.subject,
      text: message.text,
      html: message.html,
      messageId: specialHeaders.messageId,
      inReplyTo: specialHeaders.inReplyTo,
      references: specialHeaders.references,
      headers: specialHeaders.remaining,
      attachments: message.attachments?.map(attachment => {
        const content = Buffer.isBuffer(attachment.content)
          ? attachment.content
          : Buffer.from(attachment.content);
        this.assertAttachmentSize(attachment.filename, content);
        return {
          filename: attachment.filename,
          content,
          contentType: attachment.contentType,
          cid: attachment.cid,
          contentDisposition: attachment.cid ? 'inline' as const : 'attachment' as const,
        };
      }),
    };

    const result = await this.mimeTransport.sendMail(mail);
    if (!Buffer.isBuffer(result.message)) {
      throw new Error('Microsoft Graph MIME compilation did not return a buffer');
    }
    return result.message;
  }

  private extractSpecialHeaders(headers: Record<string, string>): {
    messageId?: string;
    inReplyTo?: string;
    references?: string;
    remaining: Record<string, string>;
  } {
    const result: {
      messageId?: string;
      inReplyTo?: string;
      references?: string;
      remaining: Record<string, string>;
    } = { remaining: {} };

    for (const [name, value] of Object.entries(headers)) {
      switch (name.toLowerCase()) {
        case 'message-id':
          result.messageId = value;
          break;
        case 'in-reply-to':
          result.inReplyTo = value;
          break;
        case 'references':
          result.references = value;
          break;
        default:
          result.remaining[name] = value;
      }
    }

    return result;
  }

  private toRecipient(address: EmailAddress): GraphRecipient {
    return {
      emailAddress: {
        address: address.email,
        ...(address.name ? { name: address.name } : {}),
      },
    };
  }

  private toAttachment(attachment: EmailAttachment): Record<string, unknown> {
    const content = Buffer.isBuffer(attachment.content)
      ? attachment.content
      : Buffer.from(attachment.content);
    this.assertAttachmentSize(attachment.filename, content);

    return {
      '@odata.type': '#microsoft.graph.fileAttachment',
      name: attachment.filename,
      contentType: attachment.contentType || 'application/octet-stream',
      contentBytes: content.toString('base64'),
      ...(attachment.cid ? { contentId: attachment.cid, isInline: true } : {}),
    };
  }

  private assertAttachmentSize(filename: string, content: Buffer): void {
    if (content.byteLength <= SIMPLE_ATTACHMENT_LIMIT) return;

    throw new EmailProviderError(
      `Attachment ${filename} exceeds Microsoft Graph's 3 MB simple attachment limit`,
      this.providerId,
      this.providerType,
      false,
      'ATTACHMENT_TOO_LARGE'
    );
  }

  private ensureInitialized(): void {
    if (!this.initialized || !this.adapter) {
      throw new EmailProviderError(
        'Microsoft Graph provider not initialized',
        this.providerId,
        this.providerType,
        false,
        'NOT_INITIALIZED'
      );
    }
  }

  private toProviderError(error: any, singleAttempt?: boolean): EmailProviderError {
    if (error instanceof EmailProviderError) return error;

    const status = Number(error?.status || error?.response?.status || 0) || undefined;
    const code = String(error?.code || error?.response?.data?.error?.code || status || 'SEND_FAILED');
    // Header/top-level ids win; fall back to a body-only Graph failure's
    // error.innerError (native response.data or sanitized responseBody). Only
    // the two safe id fields are read, so the raw body stays out of metadata.
    const bodyIds = extractGraphBodyCorrelationIds(
      error?.responseBody ?? error?.response?.data,
    );
    const requestId = error?.requestId || error?.response?.headers?.['request-id'] || bodyIds.requestId;
    const clientRequestId =
      error?.clientRequestId || error?.response?.headers?.['client-request-id'] || bodyIds.clientRequestId;
    // A named Graph code does not identify acceptance. HTTP 429 is an explicit
    // rejection; network failures and 5xx responses may follow an accepted send.
    const definitelyNotSent = Boolean(status && status >= 400 && status < 500 && status !== 408);
    const retryable = status === 429;
    const retryAfter = error?.retryAfter ?? error?.response?.headers?.['retry-after'];
    const seconds = Number(retryAfter);
    const retryAfterMs = retryAfter == null ? undefined : Number.isFinite(seconds)
      ? Math.max(0, seconds * 1000) : Math.max(0, Date.parse(String(retryAfter)) - Date.now());

    let message = 'Microsoft Graph could not send the email.';
    if (status === 401) {
      message = 'Microsoft authorization expired. Reconnect the mailbox and try again.';
    } else if (status === 403) {
      message = `Send As not granted for ${error?.fromAddress || 'the requested sender'} via ${this.mailbox}. Verify Exchange Send As permission and Mail.Send.Shared consent.`;
    } else if (status === 429) {
      message = 'Microsoft Graph throttled the send. Try again later.';
    } else if (status && status >= 500) {
      message = 'Microsoft Graph is temporarily unavailable. Try again later.';
    }

    if (!singleAttempt) logger.error(`[MicrosoftGraphEmailProvider:${this.providerId}] Send failed`, {
      ...describeMicrosoftGraphFailureForLog({ status, code, requestId }),
      retryable,
    });

    return new EmailProviderError(
      message,
      this.providerId,
      this.providerType,
      retryable,
      code,
      { status, requestId, clientRequestId, definitelyNotSent, requiresReconciliation: !definitelyNotSent,
        ...(Number.isFinite(retryAfterMs) ? { retryAfterMs } : {}) }
    );
  }
}
