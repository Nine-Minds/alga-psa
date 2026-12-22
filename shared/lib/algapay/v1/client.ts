import type { z } from 'zod';
import {
  ALGAPAY_HEADERS,
  ALGAPAY_LIVE_BASE_URL,
  ALGAPAY_SANDBOX_BASE_URL,
  ALGAPAY_V1_PATHS,
  formatIfMatchRevision,
} from './constants';
import {
  AlgaPayAuthError,
  AlgaPayConfigurationError,
  AlgaPayConflictError,
  AlgaPayCursorExpiredError,
  AlgaPayError,
  AlgaPayNotFoundError,
  AlgaPayRateLimitError,
  AlgaPayServerError,
  AlgaPayTransportError,
  AlgaPayValidationError,
} from './errors';
import {
  AlgaPayEnvironmentSchema,
  AlgaPayErrorEnvelopeSchema,
  ConfirmationResponseSchema,
  ConnectionCredentialsSchema,
  ConnectionCurrentSchema,
  CreateConfirmationRequestSchema,
  CreateConnectionRequestSchema,
  CreateConnectionResponseSchema,
  CreateDeliveryRequestSchema,
  CreatePayerSessionRequestSchema,
  CreatePaymentRequestRequestSchema,
  CreateRefundRequestSchema,
  CustomerSchema,
  DeliveryRecordSchema,
  ExchangeConnectionRequestSchema,
  ExchangeConnectionResponseSchema,
  ListEventsResponseSchema,
  ListPaymentsResponseSchema,
  ListPayoutsResponseSchema,
  PatchPaymentRequestRequestSchema,
  PayerSessionResponseSchema,
  PaymentRequestSchema,
  PaymentSchema,
  PayoutSchema,
  ReauthorizeConnectionRequestSchema,
  RefreshCredentialsRequestSchema,
  RefundSchema,
  RenewPaymentRequestRequestSchema,
  RevokeAuthorizationRequestSchema,
  RevokeAuthorizationResponseSchema,
  RevokeConnectionRequestSchema,
  RevokeConnectionResponseSchema,
  SnapshotPageResponseSchema,
  UpdateDeliveryStatusRequestSchema,
  UpsertCustomerRequestSchema,
  WithdrawPaymentRequestRequestSchema,
} from './schemas';
import type {
  AlgaPayEnvironment,
  AlgaPayErrorCode,
  ConfirmationResponse,
  ConnectionCredentials,
  ConnectionCurrent,
  CreateConfirmationRequest,
  CreateConnectionRequest,
  CreateConnectionResponse,
  CreateDeliveryRequest,
  CreatePayerSessionRequest,
  CreatePaymentRequestRequest,
  CreateRefundRequest,
  Customer,
  DeliveryRecord,
  ExchangeConnectionRequest,
  ExchangeConnectionResponse,
  ListEventsResponse,
  ListPaymentsResponse,
  ListPayoutsResponse,
  PatchPaymentRequestRequest,
  PayerSessionResponse,
  Payment,
  PaymentRequest,
  Payout,
  ReauthorizeConnectionRequest,
  RefreshCredentialsRequest,
  Refund,
  RenewPaymentRequestRequest,
  RevokeAuthorizationRequest,
  RevokeAuthorizationResponse,
  RevokeConnectionRequest,
  RevokeConnectionResponse,
  SnapshotPageResponse,
  SnapshotReversal,
  UpdateDeliveryStatusRequest,
  UpsertCustomerRequest,
  WithdrawPaymentRequestRequest,
} from './schemas';

export type AlgaPayClock = () => Date;
export type AlgaPaySleep = (ms: number) => Promise<void>;
export type AlgaPayRng = () => number;

export interface AlgaPayRetryConfig {
  /** Total attempts including the initial request (default 4). */
  maxAttempts?: number;
  /** Initial backoff delay in milliseconds (default 200). */
  initialDelayMs?: number;
  /** Maximum single sleep delay in milliseconds (default 5000). */
  maxDelayMs?: number;
  /** Maximum cumulative retry sleep budget in milliseconds (default 15000). */
  maxTotalRetryDelayMs?: number;
  /** Per-attempt HTTP timeout in milliseconds (default 10000). */
  timeoutMs?: number;
}

export interface AlgaPayClientConfig {
  environment: AlgaPayEnvironment;
  baseUrl?: string;
  accessToken?: string;
  getAccessToken?: () => string | undefined | Promise<string | undefined>;
  writerGeneration?: number;
  fetch?: typeof globalThis.fetch;
  clock?: AlgaPayClock;
  sleep?: AlgaPaySleep;
  rng?: AlgaPayRng;
  retry?: AlgaPayRetryConfig;
}

export interface AlgaPayMutationOptions {
  idempotencyKey?: string;
  writerGeneration?: number;
}

export interface AlgaPayPreconditionMutationOptions extends AlgaPayMutationOptions {
  ifMatch: number;
}

export interface AlgaPayCompleteSnapshot {
  snapshot_id: string;
  generated_at: string;
  high_water_cursor: string;
  high_water_sequence: number;
  open_payment_requests: PaymentRequest[];
  transactions: Payment[];
  reversals: SnapshotReversal[];
  page_count: number;
}

const DEFAULT_RETRY: Required<AlgaPayRetryConfig> = {
  maxAttempts: 4,
  initialDelayMs: 200,
  maxDelayMs: 5_000,
  maxTotalRetryDelayMs: 15_000,
  timeoutMs: 10_000,
};

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

function isLocalOrSandboxHost(hostname: string): boolean {
  const lower = hostname.toLowerCase();
  return (
    lower === 'localhost' ||
    lower === '127.0.0.1' ||
    lower === '::1' ||
    lower === '[::1]' ||
    lower === '0.0.0.0' ||
    lower.endsWith('.local') ||
    lower.endsWith('.test') ||
    lower.endsWith('.localhost') ||
    lower.includes('sandbox')
  );
}

function isLiveProductionHost(hostname: string): boolean {
  const lower = hostname.toLowerCase();
  return (
    lower === 'api.algapay.com' ||
    lower.startsWith('live.') ||
    lower.includes('.live.')
  );
}

export function validateAlgaPayEnvironmentConfig(
  environment: AlgaPayEnvironment,
  rawBaseUrl: string,
  accessToken?: string,
): string {
  const parsedEnv = AlgaPayEnvironmentSchema.safeParse(environment);
  if (!parsedEnv.success) {
    throw new AlgaPayConfigurationError(
      `Invalid AlgaPay environment "${String(environment)}"; expected "sandbox" or "live".`,
    );
  }

  let url: URL;
  try {
    url = new URL(rawBaseUrl);
  } catch {
    throw new AlgaPayConfigurationError(`Invalid AlgaPay baseUrl "${rawBaseUrl}".`);
  }

  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    throw new AlgaPayConfigurationError(
      `AlgaPay baseUrl must use http(s), got protocol "${url.protocol}".`,
    );
  }
  if (url.username !== '' || url.password !== '') {
    throw new AlgaPayConfigurationError('AlgaPay baseUrl must not contain embedded credentials.');
  }
  if (url.search !== '' || url.hash !== '') {
    throw new AlgaPayConfigurationError('AlgaPay baseUrl must not include query parameters or fragments.');
  }

  if (environment === 'live') {
    if (url.protocol !== 'https:') {
      throw new AlgaPayConfigurationError('AlgaPay live environment requires an https:// baseUrl.');
    }
    if (isLocalOrSandboxHost(url.hostname)) {
      throw new AlgaPayConfigurationError(
        `Refusing to connect live AlgaPay client to local/sandbox host "${url.hostname}".`,
      );
    }
  } else if (isLiveProductionHost(url.hostname)) {
    throw new AlgaPayConfigurationError(
      `Refusing to connect sandbox AlgaPay client to live production host "${url.hostname}".`,
    );
  }

  if (accessToken !== undefined) {
    assertTokenMatchesEnvironment(environment, accessToken);
  }

  return url.toString().replace(/\/+$/, '');
}

function assertTokenMatchesEnvironment(environment: AlgaPayEnvironment, token: string): void {
  if (environment === 'live' && (token.startsWith('ap_sandbox_') || token.startsWith('ap_rt_sandbox_'))) {
    throw new AlgaPayConfigurationError('Refusing to use a sandbox AlgaPay token with a live client.');
  }
  if (environment === 'sandbox' && (token.startsWith('ap_live_') || token.startsWith('ap_rt_live_'))) {
    throw new AlgaPayConfigurationError('Refusing to use a live AlgaPay token with a sandbox client.');
  }
}

/**
 * Parses an HTTP Retry-After header value (delta-seconds or IMF-fixdate / HTTP-date)
 * into milliseconds relative to `nowMs`.
 */
export function parseRetryAfterMs(headerValue: string | null, nowMs: number): number | null {
  if (!headerValue) return null;
  const trimmed = headerValue.trim();
  if (trimmed === '') return null;
  if (/^\d+$/.test(trimmed)) {
    const seconds = Number.parseInt(trimmed, 10);
    return Number.isFinite(seconds) ? seconds * 1000 : null;
  }
  const timestamp = Date.parse(trimmed);
  if (Number.isNaN(timestamp)) return null;
  return Math.max(0, timestamp - nowMs);
}

function defaultServerCodeForStatus(status: number): AlgaPayErrorCode {
  if (status === 502) return 'bad_gateway';
  if (status === 503) return 'service_unavailable';
  if (status === 504) return 'gateway_timeout';
  return 'internal_error';
}

function defaultClientCodeForStatus(status: number): AlgaPayErrorCode {
  if (status === 401) return 'invalid_credentials';
  if (status === 403) return 'missing_grant';
  if (status === 404) return 'not_found';
  if (status === 409) return 'conflict';
  if (status === 410) return 'cursor_expired';
  if (status === 429) return 'rate_limited';
  return 'validation_error';
}

interface InternalRequestOptions<T> {
  method: 'GET' | 'POST' | 'PATCH';
  path: string;
  query?: Record<string, string | number | undefined>;
  body?: unknown;
  responseSchema: z.ZodType<T>;
  requiresAuth?: boolean;
  idempotencyKey?: string;
  ifMatch?: number;
  writerGeneration?: number;
  isMutation?: boolean;
}

/**
 * Outbound-only typed HTTP(S) client for the AlgaPay v1 contract.
 *
 * Enforces sandbox/live environment isolation, strict Zod request/response
 * validation, stable Idempotency-Key replay across retries, If-Match optimistic
 * concurrency preconditions, and bounded exponential backoff with jitter + Retry-After.
 */
export class AlgaPayClient {
  readonly environment: AlgaPayEnvironment;
  readonly baseUrl: string;

  private readonly staticAccessToken?: string;
  private readonly getAccessTokenFn?: () => string | undefined | Promise<string | undefined>;
  private readonly defaultWriterGeneration?: number;
  private readonly fetchImpl: typeof globalThis.fetch;
  private readonly clock: AlgaPayClock;
  private readonly sleep: AlgaPaySleep;
  private readonly rng: AlgaPayRng;
  private readonly retry: Required<AlgaPayRetryConfig>;
  private idempotencyCounter = 0;

  constructor(config: AlgaPayClientConfig) {
    const rawBaseUrl =
      config.baseUrl ??
      (config.environment === 'live' ? ALGAPAY_LIVE_BASE_URL : ALGAPAY_SANDBOX_BASE_URL);

    this.baseUrl = validateAlgaPayEnvironmentConfig(
      config.environment,
      rawBaseUrl,
      config.accessToken,
    );
    this.environment = config.environment;
    this.staticAccessToken = config.accessToken;
    this.getAccessTokenFn = config.getAccessToken;
    this.defaultWriterGeneration = config.writerGeneration;

    if (
      this.defaultWriterGeneration !== undefined &&
      (!Number.isInteger(this.defaultWriterGeneration) || this.defaultWriterGeneration < 1)
    ) {
      throw new AlgaPayConfigurationError(
        `writerGeneration must be a positive integer, got ${String(this.defaultWriterGeneration)}.`,
      );
    }

    const fetchImpl = config.fetch ?? globalThis.fetch;
    if (typeof fetchImpl !== 'function') {
      throw new AlgaPayConfigurationError('No fetch implementation available for AlgaPayClient.');
    }
    this.fetchImpl = fetchImpl;
    this.clock = config.clock ?? (() => new Date());
    this.sleep = config.sleep ?? defaultSleep;
    this.rng = config.rng ?? (() => Math.random());

    this.retry = {
      maxAttempts: config.retry?.maxAttempts ?? DEFAULT_RETRY.maxAttempts,
      initialDelayMs: config.retry?.initialDelayMs ?? DEFAULT_RETRY.initialDelayMs,
      maxDelayMs: config.retry?.maxDelayMs ?? DEFAULT_RETRY.maxDelayMs,
      maxTotalRetryDelayMs: config.retry?.maxTotalRetryDelayMs ?? DEFAULT_RETRY.maxTotalRetryDelayMs,
      timeoutMs: config.retry?.timeoutMs ?? DEFAULT_RETRY.timeoutMs,
    };

    if (!Number.isInteger(this.retry.maxAttempts) || this.retry.maxAttempts < 1) {
      throw new AlgaPayConfigurationError('retry.maxAttempts must be an integer >= 1.');
    }
    if (this.retry.initialDelayMs < 0 || this.retry.maxDelayMs < 0 || this.retry.maxTotalRetryDelayMs < 0) {
      throw new AlgaPayConfigurationError('retry delay settings must be non-negative.');
    }
    if (this.retry.timeoutMs <= 0) {
      throw new AlgaPayConfigurationError('retry.timeoutMs must be positive.');
    }
  }

  // ── Connections ──────────────────────────────────────────────────────────

  async createConnection(
    input: CreateConnectionRequest,
    options: AlgaPayMutationOptions = {},
  ): Promise<CreateConnectionResponse> {
    const body = CreateConnectionRequestSchema.parse(input);
    const result = await this.request({
      method: 'POST',
      path: ALGAPAY_V1_PATHS.connections,
      body,
      responseSchema: CreateConnectionResponseSchema,
      requiresAuth: false,
      isMutation: true,
      idempotencyKey: options.idempotencyKey,
      writerGeneration: options.writerGeneration,
    });
    this.assertResponseEnvironment(result.environment);
    return result;
  }

  async exchangeConnection(input: ExchangeConnectionRequest): Promise<ExchangeConnectionResponse> {
    const body = ExchangeConnectionRequestSchema.parse(input);
    const result = await this.request({
      method: 'POST',
      path: ALGAPAY_V1_PATHS.connectionExchange,
      body,
      responseSchema: ExchangeConnectionResponseSchema,
      requiresAuth: false,
    });
    const responseEnv = result.status === 'approved' ? result.connection.environment : result.environment;
    this.assertResponseEnvironment(responseEnv);
    return result;
  }

  async refreshCredentials(input: RefreshCredentialsRequest): Promise<ConnectionCredentials> {
    const body = RefreshCredentialsRequestSchema.parse(input);
    assertTokenMatchesEnvironment(this.environment, body.refresh_token);
    return this.request({
      method: 'POST',
      path: ALGAPAY_V1_PATHS.connectionRefresh,
      body,
      responseSchema: ConnectionCredentialsSchema,
      requiresAuth: false,
    });
  }

  async getCurrentConnection(): Promise<ConnectionCurrent> {
    const result = await this.request({
      method: 'GET',
      path: ALGAPAY_V1_PATHS.connectionCurrent,
      responseSchema: ConnectionCurrentSchema,
    });
    this.assertResponseEnvironment(result.environment);
    return result;
  }

  async revokeConnection(
    input: RevokeConnectionRequest,
    options: AlgaPayMutationOptions = {},
  ): Promise<RevokeConnectionResponse> {
    const body = RevokeConnectionRequestSchema.parse(input);
    const result = await this.request({
      method: 'POST',
      path: ALGAPAY_V1_PATHS.connectionRevoke,
      body,
      responseSchema: RevokeConnectionResponseSchema,
      isMutation: true,
      idempotencyKey: options.idempotencyKey,
      writerGeneration: options.writerGeneration,
    });
    this.assertResponseEnvironment(result.connection.environment);
    return result;
  }

  async reauthorizeConnection(
    input: ReauthorizeConnectionRequest,
    options: AlgaPayMutationOptions = {},
  ): Promise<CreateConnectionResponse> {
    const body = ReauthorizeConnectionRequestSchema.parse(input);
    const result = await this.request({
      method: 'POST',
      path: ALGAPAY_V1_PATHS.connectionReauthorize,
      body,
      responseSchema: CreateConnectionResponseSchema,
      isMutation: true,
      idempotencyKey: options.idempotencyKey,
      writerGeneration: options.writerGeneration,
    });
    this.assertResponseEnvironment(result.environment);
    return result;
  }

  // ── Customers ────────────────────────────────────────────────────────────

  async upsertCustomer(
    input: UpsertCustomerRequest,
    options: AlgaPayMutationOptions = {},
  ): Promise<Customer> {
    const body = UpsertCustomerRequestSchema.parse(input);
    return this.request({
      method: 'POST',
      path: ALGAPAY_V1_PATHS.customers,
      body,
      responseSchema: CustomerSchema,
      isMutation: true,
      idempotencyKey: options.idempotencyKey,
      writerGeneration: options.writerGeneration,
    });
  }

  // ── Payer Sessions & Authorizations (S13) ────────────────────────────────

  async createPayerSession(
    input: CreatePayerSessionRequest,
    options: AlgaPayMutationOptions = {},
  ): Promise<PayerSessionResponse> {
    const body = CreatePayerSessionRequestSchema.parse(input);
    return this.request({
      method: 'POST',
      path: ALGAPAY_V1_PATHS.payerSessions,
      body,
      responseSchema: PayerSessionResponseSchema,
      isMutation: true,
      idempotencyKey: options.idempotencyKey,
      writerGeneration: options.writerGeneration,
    });
  }

  async revokeAuthorization(
    authorizationReference: string,
    input: RevokeAuthorizationRequest,
    options: AlgaPayMutationOptions = {},
  ): Promise<RevokeAuthorizationResponse> {
    this.assertNonEmptyId('authorizationReference', authorizationReference);
    const body = RevokeAuthorizationRequestSchema.parse(input);
    return this.request({
      method: 'POST',
      path: ALGAPAY_V1_PATHS.authorizationRevoke(authorizationReference),
      body,
      responseSchema: RevokeAuthorizationResponseSchema,
      isMutation: true,
      idempotencyKey: options.idempotencyKey,
      writerGeneration: options.writerGeneration,
    });
  }

  // ── Payment Requests ─────────────────────────────────────────────────────

  async createPaymentRequest(
    input: CreatePaymentRequestRequest,
    options: AlgaPayMutationOptions = {},
  ): Promise<PaymentRequest> {
    const body = CreatePaymentRequestRequestSchema.parse(input);
    return this.request({
      method: 'POST',
      path: ALGAPAY_V1_PATHS.paymentRequests,
      body,
      responseSchema: PaymentRequestSchema,
      isMutation: true,
      idempotencyKey: options.idempotencyKey,
      writerGeneration: options.writerGeneration,
    });
  }

  async getPaymentRequest(requestId: string): Promise<PaymentRequest> {
    this.assertNonEmptyId('requestId', requestId);
    return this.request({
      method: 'GET',
      path: ALGAPAY_V1_PATHS.paymentRequest(requestId),
      responseSchema: PaymentRequestSchema,
    });
  }

  async patchPaymentRequest(
    requestId: string,
    input: PatchPaymentRequestRequest,
    options: AlgaPayPreconditionMutationOptions,
  ): Promise<PaymentRequest> {
    this.assertNonEmptyId('requestId', requestId);
    const body = PatchPaymentRequestRequestSchema.parse(input);
    return this.request({
      method: 'PATCH',
      path: ALGAPAY_V1_PATHS.paymentRequest(requestId),
      body,
      responseSchema: PaymentRequestSchema,
      isMutation: true,
      ifMatch: options.ifMatch,
      idempotencyKey: options.idempotencyKey,
      writerGeneration: options.writerGeneration,
    });
  }

  async renewPaymentRequest(
    requestId: string,
    input: RenewPaymentRequestRequest,
    options: AlgaPayPreconditionMutationOptions,
  ): Promise<PaymentRequest> {
    this.assertNonEmptyId('requestId', requestId);
    const body = RenewPaymentRequestRequestSchema.parse(input);
    return this.request({
      method: 'POST',
      path: ALGAPAY_V1_PATHS.paymentRequestRenew(requestId),
      body,
      responseSchema: PaymentRequestSchema,
      isMutation: true,
      ifMatch: options.ifMatch,
      idempotencyKey: options.idempotencyKey,
      writerGeneration: options.writerGeneration,
    });
  }

  async withdrawPaymentRequest(
    requestId: string,
    input: WithdrawPaymentRequestRequest,
    options: AlgaPayPreconditionMutationOptions,
  ): Promise<PaymentRequest> {
    this.assertNonEmptyId('requestId', requestId);
    const body = WithdrawPaymentRequestRequestSchema.parse(input);
    return this.request({
      method: 'POST',
      path: ALGAPAY_V1_PATHS.paymentRequestWithdraw(requestId),
      body,
      responseSchema: PaymentRequestSchema,
      isMutation: true,
      ifMatch: options.ifMatch,
      idempotencyKey: options.idempotencyKey,
      writerGeneration: options.writerGeneration,
    });
  }

  // ── Deliveries ───────────────────────────────────────────────────────────

  async createDelivery(
    requestId: string,
    input: CreateDeliveryRequest,
    options: AlgaPayMutationOptions = {},
  ): Promise<DeliveryRecord> {
    this.assertNonEmptyId('requestId', requestId);
    const body = CreateDeliveryRequestSchema.parse(input);
    return this.request({
      method: 'POST',
      path: ALGAPAY_V1_PATHS.paymentRequestDeliveries(requestId),
      body,
      responseSchema: DeliveryRecordSchema,
      isMutation: true,
      idempotencyKey: options.idempotencyKey,
      writerGeneration: options.writerGeneration,
    });
  }

  async getDelivery(sendReference: string): Promise<DeliveryRecord> {
    this.assertNonEmptyId('sendReference', sendReference);
    return this.request({
      method: 'GET',
      path: ALGAPAY_V1_PATHS.deliveryBySendReference(sendReference),
      responseSchema: DeliveryRecordSchema,
    });
  }

  async updateDeliveryStatus(
    sendReference: string,
    input: UpdateDeliveryStatusRequest,
    options: AlgaPayMutationOptions = {},
  ): Promise<DeliveryRecord> {
    this.assertNonEmptyId('sendReference', sendReference);
    const body = UpdateDeliveryStatusRequestSchema.parse(input);
    return this.request({
      method: 'PATCH',
      path: ALGAPAY_V1_PATHS.deliveryBySendReference(sendReference),
      body,
      responseSchema: DeliveryRecordSchema,
      isMutation: true,
      idempotencyKey: options.idempotencyKey,
      writerGeneration: options.writerGeneration,
    });
  }

  // ── Confirmations ────────────────────────────────────────────────────────

  async submitConfirmation(
    input: CreateConfirmationRequest,
    options: AlgaPayMutationOptions = {},
  ): Promise<ConfirmationResponse> {
    const body = CreateConfirmationRequestSchema.parse(input);
    return this.request({
      method: 'POST',
      path: ALGAPAY_V1_PATHS.confirmations,
      body,
      responseSchema: ConfirmationResponseSchema,
      isMutation: true,
      idempotencyKey: options.idempotencyKey,
      writerGeneration: options.writerGeneration,
    });
  }

  // ── Events & Snapshot ────────────────────────────────────────────────────

  async listEvents(params: {
    after?: string;
    limit?: number;
    waitSeconds?: number;
  } = {}): Promise<ListEventsResponse> {
    return this.request({
      method: 'GET',
      path: ALGAPAY_V1_PATHS.events,
      query: {
        after: params.after,
        limit: params.limit,
        wait_seconds: params.waitSeconds,
      },
      responseSchema: ListEventsResponseSchema,
    });
  }

  async getSnapshotPage(params: {
    pageToken?: string;
    limit?: number;
  } = {}): Promise<SnapshotPageResponse> {
    return this.request({
      method: 'GET',
      path: ALGAPAY_V1_PATHS.snapshot,
      query: {
        page_token: params.pageToken,
        limit: params.limit,
      },
      responseSchema: SnapshotPageResponseSchema,
    });
  }

  /**
   * Walks every page of GET /v1/snapshot and verifies that every page shares the
   * same snapshot_id and high_water_cursor.
   */
  async fetchCompleteSnapshot(params: { limit?: number; maxPages?: number } = {}): Promise<AlgaPayCompleteSnapshot> {
    const maxPages = params.maxPages ?? 100;
    let pageToken: string | undefined;
    let firstPage: SnapshotPageResponse | null = null;
    const openPaymentRequests: PaymentRequest[] = [];
    const transactions: Payment[] = [];
    const reversals: SnapshotReversal[] = [];
    let pageCount = 0;

    while (pageCount < maxPages) {
      const page = await this.getSnapshotPage({ pageToken, limit: params.limit });
      pageCount += 1;

      if (!firstPage) {
        firstPage = page;
      } else if (
        page.snapshot_id !== firstPage.snapshot_id ||
        page.high_water_cursor !== firstPage.high_water_cursor
      ) {
        throw new AlgaPayTransportError({
          message: `Snapshot consistency violation: page ${pageCount} returned high_water_cursor ${page.high_water_cursor}, expected ${firstPage.high_water_cursor}.`,
        });
      }

      openPaymentRequests.push(...page.open_payment_requests);
      transactions.push(...page.transactions);
      reversals.push(...page.reversals);

      if (!page.has_more || !page.next_page_token) {
        return {
          snapshot_id: firstPage.snapshot_id,
          generated_at: firstPage.generated_at,
          high_water_cursor: firstPage.high_water_cursor,
          high_water_sequence: firstPage.high_water_sequence,
          open_payment_requests: openPaymentRequests,
          transactions,
          reversals,
          page_count: pageCount,
        };
      }

      pageToken = page.next_page_token;
    }

    throw new AlgaPayTransportError({
      message: `Snapshot pagination exceeded maxPages (${maxPages}) without completing.`,
    });
  }

  // ── Payments, Payouts, Refunds ───────────────────────────────────────────

  async listPayments(params: {
    requestId?: string;
    externalReference?: string;
    pageToken?: string;
    limit?: number;
  } = {}): Promise<ListPaymentsResponse> {
    return this.request({
      method: 'GET',
      path: ALGAPAY_V1_PATHS.payments,
      query: {
        request_id: params.requestId,
        external_reference: params.externalReference,
        page_token: params.pageToken,
        limit: params.limit,
      },
      responseSchema: ListPaymentsResponseSchema,
    });
  }

  async getPayment(paymentId: string): Promise<Payment> {
    this.assertNonEmptyId('paymentId', paymentId);
    return this.request({
      method: 'GET',
      path: ALGAPAY_V1_PATHS.payment(paymentId),
      responseSchema: PaymentSchema,
    });
  }

  async listPayouts(params: {
    pageToken?: string;
    limit?: number;
  } = {}): Promise<ListPayoutsResponse> {
    return this.request({
      method: 'GET',
      path: ALGAPAY_V1_PATHS.payouts,
      query: {
        page_token: params.pageToken,
        limit: params.limit,
      },
      responseSchema: ListPayoutsResponseSchema,
    });
  }

  async getPayout(payoutId: string): Promise<Payout> {
    this.assertNonEmptyId('payoutId', payoutId);
    return this.request({
      method: 'GET',
      path: ALGAPAY_V1_PATHS.payout(payoutId),
      responseSchema: PayoutSchema,
    });
  }

  async createRefund(
    input: CreateRefundRequest,
    options: AlgaPayMutationOptions = {},
  ): Promise<Refund> {
    const body = CreateRefundRequestSchema.parse(input);
    return this.request({
      method: 'POST',
      path: ALGAPAY_V1_PATHS.refunds,
      body,
      responseSchema: RefundSchema,
      isMutation: true,
      idempotencyKey: options.idempotencyKey,
      writerGeneration: options.writerGeneration,
    });
  }

  // ── Core HTTP + Retry Pipeline ───────────────────────────────────────────

  private assertNonEmptyId(name: string, value: string): void {
    if (typeof value !== 'string' || value.trim() === '') {
      throw new AlgaPayValidationError({
        status: 400,
        message: `${name} must be a non-empty string.`,
      });
    }
  }

  private assertResponseEnvironment(actual: AlgaPayEnvironment): void {
    if (actual !== this.environment) {
      throw new AlgaPayConfigurationError(
        `Environment isolation violation: client configured for "${this.environment}" received "${actual}".`,
      );
    }
  }

  private generateIdempotencyKey(): string {
    this.idempotencyCounter += 1;
    const now = this.clock().getTime();
    const rand = Math.floor(this.rng() * 1e9)
      .toString(36)
      .padStart(6, '0');
    return `idem_${this.environment}_${now}_${this.idempotencyCounter}_${rand}`;
  }

  private async resolveAccessToken(): Promise<string | undefined> {
    const token = this.getAccessTokenFn ? await this.getAccessTokenFn() : this.staticAccessToken;
    if (token !== undefined) {
      assertTokenMatchesEnvironment(this.environment, token);
    }
    return token;
  }

  private buildUrl(path: string, query?: Record<string, string | number | undefined>): string {
    const url = new URL(`${this.baseUrl}${path}`);
    if (query) {
      for (const [key, value] of Object.entries(query)) {
        if (value !== undefined) {
          url.searchParams.set(key, String(value));
        }
      }
    }
    return url.toString();
  }

  private computeRetryDelayMs(attempt: number, retryAfterMs: number | null): number {
    if (retryAfterMs !== null) {
      return Math.min(this.retry.maxDelayMs, Math.max(0, retryAfterMs));
    }
    const base = Math.min(this.retry.maxDelayMs, this.retry.initialDelayMs * 2 ** (attempt - 1));
    const sample = Math.min(1, Math.max(0, this.rng()));
    return Math.round(base * (0.5 + 0.5 * sample));
  }

  private async request<T>(opts: InternalRequestOptions<T>): Promise<T> {
    const url = this.buildUrl(opts.path, opts.query);
    const requiresAuth = opts.requiresAuth ?? true;

    // Generate Idempotency-Key ONCE before the retry loop so every retry
    // replays the exact same key for the same intent.
    const stableIdempotencyKey = opts.isMutation
      ? opts.idempotencyKey ?? this.generateIdempotencyKey()
      : opts.idempotencyKey;

    if (stableIdempotencyKey !== undefined && stableIdempotencyKey.trim() === '') {
      throw new AlgaPayValidationError({
        status: 400,
        message: 'Idempotency-Key must be a non-empty string.',
      });
    }

    const ifMatchHeader = opts.ifMatch !== undefined ? formatIfMatchRevision(opts.ifMatch) : undefined;
    const writerGen = opts.writerGeneration ?? this.defaultWriterGeneration;
    if (writerGen !== undefined && (!Number.isInteger(writerGen) || writerGen < 1)) {
      throw new AlgaPayValidationError({
        status: 400,
        message: `writerGeneration must be a positive integer, got ${String(writerGen)}.`,
      });
    }

    const serializedBody = opts.body !== undefined ? JSON.stringify(opts.body) : undefined;

    let totalDelayedMs = 0;
    let lastError: AlgaPayError | undefined;

    for (let attempt = 1; attempt <= this.retry.maxAttempts; attempt += 1) {
      const headers: Record<string, string> = {
        Accept: 'application/json',
        [ALGAPAY_HEADERS.environment]: this.environment,
      };
      if (serializedBody !== undefined) {
        headers['Content-Type'] = 'application/json';
      }
      if (stableIdempotencyKey !== undefined) {
        headers[ALGAPAY_HEADERS.idempotencyKey] = stableIdempotencyKey;
      }
      if (ifMatchHeader !== undefined) {
        headers[ALGAPAY_HEADERS.ifMatch] = ifMatchHeader;
      }
      if (writerGen !== undefined) {
        headers[ALGAPAY_HEADERS.writerGeneration] = String(writerGen);
      }

      if (requiresAuth) {
        const token = await this.resolveAccessToken();
        if (token) {
          headers[ALGAPAY_HEADERS.authorization] = `Bearer ${token}`;
        }
      }

      const controller = new AbortController();
      const timeoutHandle = setTimeout(() => {
        controller.abort();
      }, this.retry.timeoutMs);

      let response: Response;
      try {
        response = await this.fetchImpl(url, {
          method: opts.method,
          headers,
          body: serializedBody,
          signal: controller.signal,
        });
      } catch (err) {
        clearTimeout(timeoutHandle);
        const timedOut =
          err instanceof Error && (err.name === 'AbortError' || err.name === 'TimeoutError');
        const transportErr = new AlgaPayTransportError({
          message: timedOut
            ? `AlgaPay request ${opts.method} ${opts.path} timed out after ${this.retry.timeoutMs}ms.`
            : `AlgaPay transport failure on ${opts.method} ${opts.path}: ${err instanceof Error ? err.message : String(err)}`,
          timedOut,
          cause: err,
        });
        lastError = transportErr;

        if (attempt >= this.retry.maxAttempts) {
          throw transportErr;
        }
        const delayMs = this.computeRetryDelayMs(attempt, null);
        if (totalDelayedMs + delayMs > this.retry.maxTotalRetryDelayMs) {
          throw transportErr;
        }
        totalDelayedMs += delayMs;
        await this.sleep(delayMs);
        continue;
      }

      let rawText: string;
      try {
        rawText = await response.text();
      } catch (err) {
        clearTimeout(timeoutHandle);
        const transportErr = new AlgaPayTransportError({
          message: `AlgaPay response stream interrupted on ${opts.method} ${opts.path}: ${err instanceof Error ? err.message : String(err)}`,
          cause: err,
        });
        lastError = transportErr;
        if (attempt >= this.retry.maxAttempts) {
          throw transportErr;
        }
        const delayMs = this.computeRetryDelayMs(attempt, null);
        if (totalDelayedMs + delayMs > this.retry.maxTotalRetryDelayMs) {
          throw transportErr;
        }
        totalDelayedMs += delayMs;
        await this.sleep(delayMs);
        continue;
      } finally {
        clearTimeout(timeoutHandle);
      }

      if (response.ok) {
        let parsedJson: unknown;
        try {
          parsedJson = rawText === '' ? {} : JSON.parse(rawText);
        } catch (err) {
          throw new AlgaPayTransportError({
            message: `AlgaPay returned non-JSON body on ${opts.method} ${opts.path} (HTTP ${response.status}).`,
            cause: err,
          });
        }

        const validated = opts.responseSchema.safeParse(parsedJson);
        if (!validated.success) {
          throw new AlgaPayTransportError({
            message: `AlgaPay response schema validation failed on ${opts.method} ${opts.path}: ${validated.error.message}`,
            cause: validated.error,
          });
        }
        return validated.data;
      }

      const retryAfterHeader = response.headers.get(ALGAPAY_HEADERS.retryAfter);
      const retryAfterMs = parseRetryAfterMs(retryAfterHeader, this.clock().getTime());
      const mappedError = this.mapHttpError(response.status, rawText, retryAfterMs);
      lastError = mappedError;

      if (!mappedError.retryable || attempt >= this.retry.maxAttempts) {
        throw mappedError;
      }

      const delayMs = this.computeRetryDelayMs(attempt, retryAfterMs);
      if (totalDelayedMs + delayMs > this.retry.maxTotalRetryDelayMs) {
        throw mappedError;
      }
      totalDelayedMs += delayMs;
      await this.sleep(delayMs);
    }

    throw (
      lastError ??
      new AlgaPayTransportError({
        message: `AlgaPay request ${opts.method} ${opts.path} failed without a response.`,
      })
    );
  }

  private mapHttpError(status: number, rawText: string, retryAfterMs: number | null): AlgaPayError {
    let parsedEnvelope: ReturnType<typeof AlgaPayErrorEnvelopeSchema.safeParse> | null = null;
    if (rawText.trim() !== '') {
      try {
        parsedEnvelope = AlgaPayErrorEnvelopeSchema.safeParse(JSON.parse(rawText));
      } catch {
        parsedEnvelope = null;
      }
    }

    const envelopeError = parsedEnvelope?.success ? parsedEnvelope.data.error : undefined;
    const message = envelopeError?.message ?? `AlgaPay request failed with HTTP ${status}.`;
    const requestId = envelopeError?.request_id;
    const details = envelopeError?.details;

    if (status === 400 || status === 422) {
      return new AlgaPayValidationError({
        status,
        code: envelopeError?.code ?? 'validation_error',
        message,
        requestId,
        details,
      });
    }
    if (status === 401 || status === 403) {
      return new AlgaPayAuthError({
        status,
        code: envelopeError?.code ?? defaultClientCodeForStatus(status),
        message,
        requestId,
        details,
      });
    }
    if (status === 404) {
      return new AlgaPayNotFoundError({ message, requestId, details });
    }
    if (status === 409) {
      return new AlgaPayConflictError({
        code: envelopeError?.code ?? 'conflict',
        message,
        currentState: envelopeError?.current_state,
        requestId,
        details,
      });
    }
    if (status === 410) {
      return new AlgaPayCursorExpiredError({
        code: envelopeError?.code ?? 'cursor_expired',
        message,
        requestId,
        details,
      });
    }
    if (status === 429) {
      const effectiveRetryAfterMs =
        retryAfterMs ??
        (envelopeError?.retry_after_seconds !== undefined
          ? envelopeError.retry_after_seconds * 1000
          : null);
      return new AlgaPayRateLimitError({
        message,
        retryAfterMs: effectiveRetryAfterMs,
        requestId,
        details,
      });
    }
    if (status >= 500 && status <= 599) {
      return new AlgaPayServerError({
        status,
        code: envelopeError?.code ?? defaultServerCodeForStatus(status),
        message,
        requestId,
        details,
      });
    }

    return new AlgaPayError({
      status,
      code: envelopeError?.code ?? defaultClientCodeForStatus(status),
      message,
      retryable: false,
      requestId,
      details,
    });
  }
}
