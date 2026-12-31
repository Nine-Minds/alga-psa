/**
 * An error whose message is written for the operator, not for a log.
 *
 * `entraRouteErrorMessage` used to decide what was safe to surface by matching
 * against a hardcoded list of exact strings, so anything not on the list became
 * "Entra preflight failed." — including the CIPP adapter's own careful "rotate
 * the credential from the Connection tab", which was written precisely so an
 * operator would know what to do and then thrown away one layer up.
 *
 * Throwing this type is the adapter saying "this message is for a person";
 * everything else still collapses to the generic fallback, which is what keeps
 * driver internals and stack detail off the screen.
 */
export type EntraOperatorErrorCode =
  /** The provider did not answer inside the adapter's timeout. */
  | 'timeout'
  | 'connection-missing'
  | 'credential-missing'
  | 'token-refresh-failed'
  | 'mapping-missing'
  /** The provider answered, and refused the stored credential. */
  | 'credential-rejected'
  /** The provider could not be reached at all. */
  | 'unreachable'
  /** A CIPP API client could not be exchanged for an access token. */
  | 'token-mint-failed'
  /** Microsoft does not recognise the CIPP API scope: the identifier URI needs repair. */
  | 'token-scope-rejected';

export class EntraOperatorError extends Error {
  public readonly code: EntraOperatorErrorCode;
  /**
   * Finer cause for errors that share a code (e.g. an IP-allowlist 403 and a
   * Custom Role 403 are both 'credential-rejected'), so diagnostics can pick
   * the right remedy without parsing the message.
   */
  public readonly reason?: string;

  constructor(code: EntraOperatorErrorCode, message: string, reason?: string) {
    super(message);
    this.name = 'EntraOperatorError';
    this.code = code;
    this.reason = reason;
  }
}

export function isEntraOperatorError(error: unknown): error is EntraOperatorError {
  // An instanceof check alone is unreliable across the EE/CE module boundary,
  // where the same class can be loaded twice.
  return (
    error instanceof Error
    && (error as { name?: string }).name === 'EntraOperatorError'
    && typeof (error as { code?: unknown }).code === 'string'
  );
}

/**
 * Whether an axios-shaped failure is the request running out of time rather
 * than the server saying no. Axios reports both a client-side timeout and some
 * socket timeouts this way, and neither carries a response.
 */
export function isTimeoutError(error: unknown): boolean {
  const code = (error as { code?: unknown } | null)?.code;
  return code === 'ECONNABORTED' || code === 'ETIMEDOUT';
}

/** Network failures that occur before an HTTP response arrives. */
export function isProviderNetworkError(error: { code?: string; response?: unknown }): boolean {
  return !error.response && [
    'ERR_NETWORK', 'ENOTFOUND', 'EAI_AGAIN', 'ECONNREFUSED', 'ECONNRESET',
    'ENETUNREACH', 'EHOSTUNREACH', 'EPIPE',
  ].includes(error.code ?? '');
}

/** Classify only recognized transport codes, with at most two wrapped causes. */
export function classifyDirectTransportError(error: unknown): 'timeout' | 'tls' | 'dns' | 'network' | undefined {
  let current = error;
  let network = false;
  for (let depth = 0; depth <= 2 && current && typeof current === 'object'; depth++) {
    const failure = current as { code?: unknown; response?: unknown; cause?: unknown };
    if (failure.response) return undefined;

    const code = typeof failure.code === 'string' ? failure.code.toUpperCase() : '';
    if (isTimeoutError({ code }) || code === 'ESOCKETTIMEDOUT') return 'timeout';
    if (
      /^(CERT_|ERR_SSL_|ERR_OSSL_SSL_|ERR_TLS)/.test(code) ||
      ['DEPTH_ZERO_SELF_SIGNED_CERT', 'SELF_SIGNED_CERT_IN_CHAIN', 'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
        'UNABLE_TO_GET_ISSUER_CERT', 'UNABLE_TO_GET_ISSUER_CERT_LOCALLY'].includes(code)
    ) {
      return 'tls';
    }
    if (['ENOTFOUND', 'EAI_AGAIN', 'EAI_NONAME'].includes(code)) return 'dns';
    network ||= isProviderNetworkError({ code });
    current = failure.cause;
  }
  return network ? 'network' : undefined;
}

export function directConnectivityGuidance(
  cause: 'tls' | 'dns' | 'network',
  endpoint: 'Microsoft Graph' | 'Microsoft sign-in'
): string {
  switch (cause) {
    case 'tls':
      return `Check the TLS certificate and trusted certificate chain for ${endpoint}, including any HTTPS proxy, then retry.`;
    case 'dns':
      return `Check DNS resolution for ${endpoint} from the Alga server, then retry.`;
    case 'network':
      return `Check outbound HTTPS connectivity to ${endpoint}, then retry.`;
  }
}

/** Only known OAuth codes may be copied into operator messages. */
export function safeOAuthErrorCode(value: unknown): string | undefined {
  return typeof value === 'string' && [
    'invalid_client', 'invalid_grant', 'invalid_request', 'invalid_scope',
    'unauthorized_client', 'unsupported_grant_type', 'consent_required',
    'interaction_required', 'login_required', 'temporarily_unavailable',
    'server_error', 'access_denied', 'bad_token', 'basic_action', 'additional_action',
  ].includes(value) ? value : undefined;
}
