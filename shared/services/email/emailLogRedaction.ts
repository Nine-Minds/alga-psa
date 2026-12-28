/**
 * Safe projections for email provider logging.
 *
 * Provider configs hold mailbox OAuth tokens and client secrets, and HTTP client
 * errors carry the whole request (bearer header, token-refresh body). Both
 * functions build a new object from named fields, so anything not named here is
 * never logged.
 */

export interface ProviderConfigLogSummary {
  projectId?: string;
  pubsubTopicName?: string;
  pubsubSubscriptionName?: string;
  historyId?: string;
  watchExpiration?: string;
  tokenExpiresAt?: string;
  labelFilterCount: number;
  hasClientId: boolean;
  hasClientSecret: boolean;
  hasAccessToken: boolean;
  hasRefreshToken: boolean;
}

export interface ErrorLogSummary {
  name?: string;
  message: string;
  status?: number;
  code?: string | number;
  oauthError?: string;
  requestId?: string;
  stack?: string;
}

const OAUTH_ERROR_CODE = /^[a-z_]{1,64}$/;

/** Property read that tolerates non-objects and throwing getters. */
function read(source: unknown, key: string): unknown {
  if (source === null || (typeof source !== 'object' && typeof source !== 'function')) return undefined;
  try {
    return (source as Record<string, unknown>)[key];
  } catch {
    return undefined;
  }
}

function text(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function scalar(value: unknown): string | undefined {
  if (typeof value === 'number') return String(value);
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? undefined : value.toISOString();
  return text(value);
}

export function describeProviderConfigForLog(config: unknown): ProviderConfigLogSummary {
  const labelFilters = read(config, 'label_filters');

  return {
    projectId: scalar(read(config, 'project_id')),
    pubsubTopicName: scalar(read(config, 'pubsub_topic_name')),
    pubsubSubscriptionName: scalar(read(config, 'pubsub_subscription_name')),
    historyId: scalar(read(config, 'history_id')),
    watchExpiration: scalar(read(config, 'watch_expiration')),
    tokenExpiresAt: scalar(read(config, 'token_expires_at')),
    // Label names are customer content.
    labelFilterCount: Array.isArray(labelFilters) ? labelFilters.length : 0,
    hasClientId: Boolean(read(config, 'client_id')),
    hasClientSecret: Boolean(read(config, 'client_secret')),
    hasAccessToken: Boolean(read(config, 'access_token')),
    hasRefreshToken: Boolean(read(config, 'refresh_token')),
  };
}

function readHeader(headers: unknown, name: string): string | undefined {
  const get = read(headers, 'get');
  if (typeof get === 'function') {
    try {
      return text(get.call(headers, name));
    } catch {
      return undefined;
    }
  }
  return text(read(headers, name));
}

/**
 * `message` and `stack` are free text and are kept because support needs them.
 * `config`, `request`, `cause` and response bodies are never read, apart from the
 * OAuth `error` code. That free text makes this unsafe for errors from queries that
 * bind secrets.
 */
export function describeErrorForLog(error: unknown): ErrorLogSummary {
  if (error === null || typeof error !== 'object') {
    return { message: typeof error === 'function' ? 'Non-Error value (function)' : String(error) };
  }

  const response = read(error, 'response');
  const headers = read(response, 'headers');
  const status = read(response, 'status') ?? read(error, 'status');
  const code = read(error, 'code');
  const oauthError =
    read(read(response, 'data'), 'error') ?? read(read(error, 'responseBody'), 'error');

  return {
    name: text(read(error, 'name')),
    message: text(read(error, 'message')) ?? 'Error without a message',
    status: typeof status === 'number' ? status : undefined,
    code: typeof code === 'string' || typeof code === 'number' ? code : undefined,
    oauthError: typeof oauthError === 'string' && OAUTH_ERROR_CODE.test(oauthError) ? oauthError : undefined,
    requestId:
      text(read(error, 'requestId')) ??
      readHeader(headers, 'request-id') ??
      readHeader(headers, 'client-request-id'),
    stack: text(read(error, 'stack')),
  };
}

const MICROSOFT_GRAPH_LOG_CODES = new Set([
  'ErrorAccessDenied', 'ErrorSendAsDenied', 'ErrorItemNotFound', 'ErrorInvalidIdMalformed',
  'InvalidAuthenticationToken', 'InvalidRequest', 'BadRequest', 'Forbidden',
  'ResourceNotFound', 'TooManyRequests', 'ServiceUnavailable', 'InternalServerError',
]);

/** Microsoft correlation identifiers are GUIDs. Drop arbitrary header or body text. */
export function microsoftCorrelationIdForLog(value: unknown): string | undefined {
  return typeof value === 'string' && /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i.test(value)
    ? value
    : undefined;
}

/** For Microsoft logs, the exception message and stack may echo credentials. */
export function describeMicrosoftGraphFailureForLog(error: unknown) {
  const response = read(error, 'response');
  const status = read(response, 'status') ?? read(error, 'status');
  const code = read(read(read(response, 'data'), 'error'), 'code') ?? read(error, 'code');
  const headers = read(response, 'headers');
  const requestId =
    microsoftCorrelationIdForLog(read(error, 'requestId')) ??
    microsoftCorrelationIdForLog(readHeader(headers, 'request-id')) ??
    microsoftCorrelationIdForLog(readHeader(headers, 'client-request-id'));

  return {
    status: typeof status === 'number' && Number.isInteger(status) && status >= 100 && status <= 599
      ? status
      : undefined,
    code: typeof code === 'string' && MICROSOFT_GRAPH_LOG_CODES.has(code) ? code : undefined,
    requestId,
  };
}
