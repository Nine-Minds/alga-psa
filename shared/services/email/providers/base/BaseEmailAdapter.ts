import { EmailProviderAdapter } from '../../../../interfaces/emailProvider.interface';
import { EmailProviderConfig, EmailMessageDetails } from '../../../../interfaces/inbound-email.interfaces';
import { describeErrorForLog } from '../../emailLogRedaction';

/**
 * Connection-test outcome with structured failure metadata so callers can
 * classify terminal OAuth errors without parsing the human-readable message.
 */
export interface AdapterConnectionTestResult {
  success: boolean;
  error?: string;
  status?: number;
  code?: string;
  responseBody?: unknown;
}

/** Errors and HTTP client failures can carry the request, including its credentials. */
function isErrorLike(value: unknown): boolean {
  if (value instanceof Error) return true;
  if (!value || typeof value !== 'object') return false;
  const candidate = value as { isAxiosError?: unknown; response?: { config?: unknown } };
  return (
    candidate.isAxiosError === true ||
    ('config' in value && ('request' in value || 'response' in value)) ||
    Boolean(candidate.response?.config)
  );
}

/** Project errors passed as log data, directly or as a direct property value. */
function toLoggableData(data: any): any {
  if (isErrorLike(data)) return describeErrorForLog(data);
  if (!data || typeof data !== 'object' || !Object.values(data).some(isErrorLike)) return data;
  return Object.fromEntries(
    Object.entries(data).map(([key, value]) => [key, isErrorLike(value) ? describeErrorForLog(value) : value])
  );
}

/**
 * Base abstract class for email provider adapters
 * Provides common functionality and enforces interface implementation
 */
export abstract class BaseEmailAdapter implements EmailProviderAdapter {
  protected config: EmailProviderConfig;
  protected accessToken?: string;
  protected refreshToken?: string;
  protected tokenExpiresAt?: Date;

  constructor(config: EmailProviderConfig) {
    this.config = config;
  }

  /**
   * Get the current configuration
   */
  getConfig(): EmailProviderConfig {
    return this.config;
  }

  /**
   * Check if the access token is expired or will expire soon
   * @param bufferMinutes - Minutes of buffer before expiry (default: 5)
   */
  protected isTokenExpired(bufferMinutes: number = 5): boolean {
    if (!this.tokenExpiresAt) return true;
    
    const now = new Date();
    const bufferTime = bufferMinutes * 60 * 1000; // Convert to milliseconds
    return (this.tokenExpiresAt.getTime() - now.getTime()) <= bufferTime;
  }

  /**
   * Load stored credentials from the configuration
   * This should be implemented by each provider to load their specific credential format
   */
  protected abstract loadCredentials(): Promise<void>;

  /**
   * Refresh the access token using the refresh token
   * This should be implemented by each provider using their OAuth flow
   */
  protected abstract refreshAccessToken(): Promise<void>;

  /**
   * Ensure we have a valid access token, refreshing if necessary
   */
  protected async ensureValidToken(): Promise<void> {
    if (!this.accessToken) {
      await this.loadCredentials();
    }

    if (this.isTokenExpired()) {
      await this.refreshAccessToken();
    }
  }

  /**
   * Log messages with provider context
   */
  protected log(level: 'info' | 'warn' | 'error', message: string, data?: any): void {
    const logMessage = `[${this.config.provider_type.toUpperCase()}] ${message}`;
    
    if (data) {
      console[level](logMessage, toLoggableData(data));
    } else {
      console[level](logMessage);
    }
  }

  /**
   * Handle errors consistently across providers
   */
  protected handleError(error: any, context: string): Error {
    // Try to extract helpful details from Axios-style errors
    let details = '';
    const res = error?.response;
    if (res) {
      const err = res.data?.error || res.data;
      const code = err?.code || res.status;
      const inner = err?.innerError || err?.innererror;
      const reqId = res.headers?.['request-id'] || res.headers?.['client-request-id'];
      details = ` (code: ${code}${reqId ? `, request-id: ${reqId}` : ''}${inner?.dateTime ? `, time: ${inner.dateTime}` : ''})`;
    }

    const errorMessage = `Error in ${context}: ${error.message || error}${details}`;
    this.logHandledError(error, context, errorMessage);
    const wrapped = new Error(errorMessage);
    // Propagate metadata for outer catch blocks. Already-sanitized errors
    // (thrown by token refresh paths) carry status/code/responseBody at the
    // top level and no axios `response`; keep those instead of stripping them.
    try {
      (wrapped as any).status = res?.status ?? error?.status;
      (wrapped as any).code = (res?.data?.error?.code || res?.status || error?.code) ?? undefined;
      (wrapped as any).requestId = res?.headers?.['request-id']
        || res?.headers?.['client-request-id']
        || error?.requestId;
      (wrapped as any).responseBody = res?.data ?? error?.responseBody;
    } catch { /* no-op */ }
    return wrapped;
  }

  protected logHandledError(error: unknown, _context: string, errorMessage: string): void {
    this.log('error', errorMessage, describeErrorForLog(error));
  }

  // Abstract methods that must be implemented by each provider
  abstract connect(): Promise<void>;
  abstract registerWebhookSubscription(): Promise<void>;
  abstract renewWebhookSubscription(): Promise<void>;
  abstract processWebhookNotification(payload: any): Promise<string[]>;
  abstract markMessageProcessed(messageId: string): Promise<void>;
  abstract getMessageDetails(messageId: string): Promise<EmailMessageDetails>;
  abstract downloadMessageSource(messageId: string): Promise<Buffer>;
  abstract testConnection(): Promise<AdapterConnectionTestResult>;
  abstract disconnect(): Promise<void>;
}
