export const ALGAPAY_CONTRACT_VERSION = 'v1' as const;
export const ALGAPAY_SCHEMA_VERSION = '1.0' as const;

export const ALGAPAY_SUPPORTED_FINANCIAL_SCHEMA_VERSIONS: readonly string[] = [
  ALGAPAY_SCHEMA_VERSION,
];

export const ALGAPAY_DEFAULT_AUTHORITY_MS = 24 * 60 * 60 * 1000;
export const ALGAPAY_DEFAULT_ONBOARDING_TTL_MS = 30 * 60 * 1000;
export const ALGAPAY_DEFAULT_PAYER_SESSION_TTL_MS = 30 * 60 * 1000;
export const ALGAPAY_DEFAULT_ACCESS_TOKEN_TTL_MS = 60 * 60 * 1000;
export const ALGAPAY_DEFAULT_CONFIRMATION_DEADLINE_MS = 15 * 60 * 1000;

export const ALGAPAY_LIVE_BASE_URL = 'https://api.algapay.com/v1';
export const ALGAPAY_SANDBOX_BASE_URL = 'https://sandbox.api.algapay.com/v1';

export const ALGAPAY_HEADERS = {
  idempotencyKey: 'Idempotency-Key',
  ifMatch: 'If-Match',
  writerGeneration: 'X-Writer-Generation',
  environment: 'X-AlgaPay-Environment',
  authorization: 'Authorization',
  retryAfter: 'Retry-After',
  requestId: 'X-AlgaPay-Request-Id',
} as const;

export const ALGAPAY_V1_PATHS = {
  connections: '/connections',
  connectionExchange: '/connections/exchange',
  connectionRefresh: '/connections/credentials/refresh',
  connectionCurrent: '/connections/current',
  connectionRevoke: '/connections/current/revoke',
  connectionReauthorize: '/connections/current/reauthorize',
  customers: '/customers',
  payerSessions: '/payer-sessions',
  authorizationRevoke: (authorizationReference: string) =>
    `/authorizations/${encodeURIComponent(authorizationReference)}/revoke`,
  paymentRequests: '/payment-requests',
  paymentRequest: (requestId: string) => `/payment-requests/${encodeURIComponent(requestId)}`,
  paymentRequestRenew: (requestId: string) => `/payment-requests/${encodeURIComponent(requestId)}/renew`,
  paymentRequestWithdraw: (requestId: string) => `/payment-requests/${encodeURIComponent(requestId)}/withdraw`,
  paymentRequestDeliveries: (requestId: string) => `/payment-requests/${encodeURIComponent(requestId)}/deliveries`,
  deliveryBySendReference: (sendReference: string) => `/deliveries/${encodeURIComponent(sendReference)}`,
  confirmations: '/confirmations',
  events: '/events',
  snapshot: '/snapshot',
  payments: '/payments',
  payment: (paymentId: string) => `/payments/${encodeURIComponent(paymentId)}`,
  payouts: '/payouts',
  payout: (payoutId: string) => `/payouts/${encodeURIComponent(payoutId)}`,
  refunds: '/refunds',
} as const;

export const ALGAPAY_FINANCIAL_EVENT_TYPES = [
  'payment.processing',
  'payment.succeeded',
  'payment.failed',
  'payment.returned',
  'refund.succeeded',
  'refund.failed',
  'dispute.opened',
  'dispute.resolved',
  'payout.paid',
  'payout.failed',
] as const;

export function formatIfMatchRevision(revision: number): string {
  if (!Number.isInteger(revision) || revision < 1) {
    throw new RangeError(`AlgaPay revision must be a positive integer, got ${String(revision)}`);
  }
  return `"${revision}"`;
}

export function parseIfMatchRevision(rawHeader: string | undefined): number | null {
  if (!rawHeader) return null;
  const trimmed = rawHeader.trim();
  const unquoted = trimmed.startsWith('W/') ? trimmed.slice(2).trim() : trimmed;
  const stripped = unquoted.startsWith('"') && unquoted.endsWith('"')
    ? unquoted.slice(1, -1)
    : unquoted;
  if (!/^[1-9]\d*$/.test(stripped)) return null;
  const parsed = Number.parseInt(stripped, 10);
  return Number.isSafeInteger(parsed) && parsed >= 1 ? parsed : null;
}

export function formatEventCursor(sequence: number): string {
  if (!Number.isInteger(sequence) || sequence < 0) {
    throw new RangeError(`AlgaPay sequence must be a non-negative integer, got ${String(sequence)}`);
  }
  return `evt_seq_${sequence}`;
}

export function parseEventCursor(cursor: string): number | null {
  const match = /^evt_seq_(\d+)$/.exec(cursor.trim());
  if (!match) return null;
  const parsed = Number.parseInt(match[1], 10);
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : null;
}
