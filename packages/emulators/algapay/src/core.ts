import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import type { EmulatorCore, HostEnv } from '@alga-psa/emulator-host';
import {
  ALGAPAY_DEFAULT_ACCESS_TOKEN_TTL_MS,
  ALGAPAY_DEFAULT_AUTHORITY_MS,
  ALGAPAY_DEFAULT_CONFIRMATION_DEADLINE_MS,
  ALGAPAY_DEFAULT_ONBOARDING_TTL_MS,
  ALGAPAY_DEFAULT_PAYER_SESSION_TTL_MS,
  ALGAPAY_SCHEMA_VERSION,
  ALGAPAY_V1_FIXTURES,
  AlgaPayGrantSchema,
  ConfirmationResponseSchema,
  CreateConfirmationRequestSchema,
  CreateConnectionRequestSchema,
  CreateDeliveryRequestSchema,
  CreatePayerSessionRequestSchema,
  CreatePaymentRequestRequestSchema,
  CreateRefundRequestSchema,
  ExchangeConnectionRequestSchema,
  PatchPaymentRequestRequestSchema,
  ReauthorizeConnectionRequestSchema,
  RefreshCredentialsRequestSchema,
  RenewPaymentRequestRequestSchema,
  RevokeAuthorizationRequestSchema,
  RevokeConnectionRequestSchema,
  UpdateDeliveryStatusRequestSchema,
  UpsertCustomerRequestSchema,
  WithdrawPaymentRequestRequestSchema,
  formatEventCursor,
  parseEventCursor,
} from '@alga-psa/shared/lib/algapay';
import type {
  AlgaPayEnvironment,
  AlgaPayErrorCode,
  AlgaPayErrorDetail,
  AlgaPayErrorEnvelope,
  AlgaPayEventEnvelope,
  AlgaPayGrant,
  AuthorizationSummary,
  ConfirmationResponse,
  ConnectionCredentials,
  ConnectionCurrent,
  FeeSchedule,
  CreateConfirmationRequest,
  CreateConnectionRequest,
  CreateConnectionResponse,
  CreateDeliveryRequest,
  CreatePayerSessionRequest,
  CreatePaymentRequestRequest,
  CreateRefundRequest,
  Customer,
  DeliveryRecord,
  EnabledCapabilities,
  ExchangeConnectionResponse,
  ListEventsResponse,
  ListPaymentsResponse,
  ListPayoutsResponse,
  MerchantSummary,
  PatchPaymentRequestRequest,
  PayerSessionResponse,
  Payment,
  PaymentMethodType,
  PaymentRequest,
  Payout,
  ReauthorizeConnectionRequest,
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
} from '@alga-psa/shared/lib/algapay';

export const ALGAPAY_API_PREFIX = '/v1';
export const ALGAPAY_DEFAULT_PORT = 4130;

export const ALL_ALGAPAY_GRANTS: AlgaPayGrant[] = [...AlgaPayGrantSchema.options];

const HOSTED_ONBOARDING_GRANTS: AlgaPayGrant[] = [
  // Manage the connection.
  'connections:read',
  'connections:write',
  // Send invoice summaries and manage payment requests.
  'customers:write',
  'payment_requests:read',
  'payment_requests:write',
  // Read delivery and financial activity, including refund information in v1 events and snapshots.
  'deliveries:read',
  'events:read',
  'snapshot:read',
  'payments:read',
  'payouts:read',
];

export const DEFAULT_CAPABILITIES: EnabledCapabilities = {
  ach_debit: true,
  card: true,
  autopay: true,
  delegated_delivery: true,
  pdf_transfer: true,
  refunds: true,
};

export const DEFAULT_MERCHANT: MerchantSummary = {
  merchant_id: 'merch_sandbox_001',
  display_name: 'Northstar Managed IT Sandbox',
  country: 'US',
  supported_currencies: ['USD'],
};

/**
 * Single source for fees. The advertised `fee_schedule` and every charge (guest checkout, automatic
 * confirmation, ACH return) read the connection's schedule, so they cannot drift.
 * Defaults: card 2.9% + 30, ACH flat 250, return fee 1500. The dispute fee (1500, the same as the
 * return fee) is advertised only: this emulator does not model disputes yet.
 */
export const DEFAULT_FEE_RATES = {
  card_percentage_basis_points: 290,
  card_fixed_amount: 30,
  ach_flat_amount: 250,
  return_fee: 1500,
  dispute_fee: 1500,
} as const;
export type FeeRates = { -readonly [K in keyof typeof DEFAULT_FEE_RATES]: number };

export function buildFeeSchedule(
  rates: FeeRates,
  meta: { version: string; reference: string; currency: string; effective_at: string },
): FeeSchedule {
  return {
    version: meta.version,
    reference: meta.reference,
    currency: meta.currency,
    effective_at: meta.effective_at,
    card: { percentage_basis_points: rates.card_percentage_basis_points, fixed_amount: rates.card_fixed_amount },
    ach_debit: { flat_amount: rates.ach_flat_amount },
    return_fee: rates.return_fee,
    dispute_fee: rates.dispute_fee,
  };
}

/** Fee for one payment under a schedule, in minor units. */
export function feeForPayment(schedule: FeeSchedule, method: PaymentMethodType, amount: number): number {
  return method === 'ach_debit'
    ? schedule.ach_debit.flat_amount
    : Math.round((amount * schedule.card.percentage_basis_points) / 10_000) + schedule.card.fixed_amount;
}

export interface AlgaPayWireErrorInit {
  status: number;
  code: AlgaPayErrorCode;
  message: string;
  retryable?: boolean;
  details?: AlgaPayErrorDetail[];
  currentState?: Record<string, unknown>;
  headers?: Record<string, string>;
  retryAfterSeconds?: number;
  requestId?: string;
}

export class AlgaPayWireError extends Error {
  readonly status: number;
  readonly code: AlgaPayErrorCode;
  readonly retryable: boolean;
  readonly details?: AlgaPayErrorDetail[];
  readonly currentState?: Record<string, unknown>;
  readonly headers: Record<string, string>;
  readonly retryAfterSeconds?: number;
  readonly requestId?: string;

  constructor(init: AlgaPayWireErrorInit) {
    super(init.message);
    this.name = 'AlgaPayWireError';
    this.status = init.status;
    this.code = init.code;
    this.retryable = init.retryable ?? (init.status === 429 || init.status >= 500);
    this.details = init.details;
    this.currentState = init.currentState;
    this.headers = { ...(init.headers ?? {}) };
    this.retryAfterSeconds = init.retryAfterSeconds;
    this.requestId = init.requestId;
  }

  toEnvelope(): AlgaPayErrorEnvelope {
    return {
      error: {
        code: this.code,
        message: this.message,
        retryable: this.retryable,
        ...(this.requestId ? { request_id: this.requestId } : {}),
        ...(this.details ? { details: this.details } : {}),
        ...(this.currentState ? { current_state: this.currentState } : {}),
        ...(this.retryAfterSeconds !== undefined ? { retry_after_seconds: this.retryAfterSeconds } : {}),
      },
    };
  }
}

export const HOSTED_TERMS = { terms_id: 'terms_algapay_v1', version: '2026-12-01' };
export type HostedVerification = 'required' | 'review' | 'restricted' | 'ready';

export interface HostedOnboarding {
  browser: string | null;
  identity: 'new' | 'existing' | null;
  identityVerified: boolean;
  merchant: MerchantSummary | null;
  draftMerchant?: MerchantSummary;
  reviewId?: string;
  sharePdfIntent?: boolean;
  consent: ConnectionCurrent['active_terms_reference'] | null;
  verification: HostedVerification;
  connectionId: string | null;
  consoleKey: string;
  recoveryId?: string;
  providerSession?: { id: string; owner: string; expiresAt: number };
}

const hostedVerification = {
  required: ['pending_verification', 'unverified', ['Complete provider verification']],
  review: ['pending_verification', 'pending', []],
  restricted: ['restricted', 'restricted', ['Resolve provider restriction']],
  ready: ['active', 'verified', []],
} as const;

export interface OnboardingRecord {
  onboarding_id: string;
  poll_handle: string;
  approval_url: string;
  installation_reference: string;
  tenant_reference: string;
  environment: AlgaPayEnvironment;
  status: 'pending_approval' | 'approved' | 'exchanged' | 'abandoned';
  expires_at: string;
  created_at: string;
  reauthorizing_connection_id: string | null;
  exchange_challenge?: string;
  exchange_receipt?: { connectionId: string; refreshHash: string };
  recovery?: { sourceId: string; writerGeneration: number; browser?: string };
  hosted?: HostedOnboarding;
  approved_merchant: MerchantSummary | null;
  approved_grants: AlgaPayGrant[] | null;
  approved_capabilities: EnabledCapabilities | null;
}

export interface TokenRecord {
  access_token: string;
  refresh_token: string;
  connection_id: string;
  writer_generation: number;
  expires_at_ms: number;
  revoked: boolean;
}

export interface IdempotencyRecord {
  key: string;
  connection_id: string;
  operation: string;
  body_canonical: string;
  status: number;
  response: unknown;
  created_at: string;
}

export interface PendingConfirmationAttempt {
  attempt_id: string;
  connection_id: string;
  request_id: string;
  external_reference: string;
  revision: number;
  amount: number;
  currency: string;
  deadline: string;
  authorization_reference: string;
  status: 'pending' | 'accepted' | 'deferred' | 'expired';
  confirmation: ConfirmationResponse | null;
}

export interface ActiveCheckoutAttempt {
  attempt_id: string;
  connection_id: string;
  request_id: string;
  kind: 'guest' | 'automatic';
  method: PaymentMethodType;
  amount: number;
  currency: string;
  payment_id: string | null;
  started_at: string;
}

export interface FrozenSnapshot {
  snapshot_id: string;
  connection_id: string;
  generated_at: string;
  high_water_sequence: number;
  high_water_cursor: string;
  items: Array<
    | { kind: 'open_payment_request'; value: PaymentRequest }
    | { kind: 'transaction'; value: Payment }
    | { kind: 'reversal'; value: SnapshotReversal }
  >;
}

export interface LostResponseFault {
  operation: string;
  mode: 'destroy' | '502';
  remaining: number;
}

export interface OperationFault {
  operation: string;
  status: number;
  code: AlgaPayErrorCode;
  message: string;
  retryAfter?: string | number | null;
  currentState?: Record<string, unknown> | null;
  remaining: number;
}

/** Tampers with the 200 body of POST /connections/current/revoke after the revoke was applied (test hook). */
export interface RevokeAnomalyFault {
  kind: 'not_revoked' | 'wrong_connection_id' | 'wrong_environment' | 'malformed';
  remaining: number;
}

export interface EventAnomalyFault {
  kind: 'gap' | 'reorder' | 'duplicate';
  remaining: number;
}

export interface ConnectionScopeData {
  connection: ConnectionCurrent;
  customers: Record<string, Customer>;
  payerSessions: Record<string, PayerSessionResponse>;
  authorizations: Record<string, AuthorizationSummary>;
  paymentRequests: Record<string, PaymentRequest>;
  deliveries: Record<string, DeliveryRecord>;
  confirmations: Record<string, PendingConfirmationAttempt>;
  activeAttempts: Record<string, ActiveCheckoutAttempt>;
  payments: Record<string, Payment>;
  payouts: Record<string, Payout>;
  refunds: Record<string, Refund>;
  reversals: SnapshotReversal[];
  events: AlgaPayEventEnvelope[];
  eventSeq: number;
  minValidSequence: number;
  idempotency: Record<string, IdempotencyRecord>;
  snapshots: Record<string, FrozenSnapshot>;
}

export interface SeedConnectionInput {
  connection_id?: string;
  installation_reference?: string;
  tenant_reference?: string;
  merchant?: Partial<MerchantSummary>;
  status?: ConnectionCurrent['status'];
  verification_state?: ConnectionCurrent['verification_state'];
  pending_requirements?: string[];
  grants?: AlgaPayGrant[];
  enabled_capabilities?: Partial<EnabledCapabilities>;
  writer_generation?: number;
  access_token?: string;
  refresh_token?: string;
}

export interface AuthContext {
  connectionId: string;
  token: TokenRecord;
  writerGenerationHeader: number | null;
}

function canonicalizeJson(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalizeJson(item)).join(',')}]`;
  }
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => a.localeCompare(b));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalizeJson(v)}`).join(',')}}`;
}

function matchesOperation(pattern: string, operation: string): boolean {
  if (pattern === '*') return true;
  if (pattern.endsWith('*')) {
    return operation.startsWith(pattern.slice(0, -1));
  }
  return pattern === operation;
}

function defaultErrorCodeForStatus(status: number): AlgaPayErrorCode {
  switch (status) {
    case 400:
    case 422:
      return 'validation_error';
    case 401:
      return 'invalid_credentials';
    case 403:
      return 'missing_grant';
    case 404:
      return 'not_found';
    case 409:
      return 'conflict';
    case 410:
      return 'cursor_expired';
    case 429:
      return 'rate_limited';
    case 502:
      return 'bad_gateway';
    case 503:
      return 'service_unavailable';
    case 504:
      return 'gateway_timeout';
    default:
      return 'internal_error';
  }
}

export interface AlgaPayEmulatorSnapshot {
  environment: AlgaPayEnvironment;
  idCounter: number;
  onboardings: OnboardingRecord[];
  tokens: TokenRecord[];
  scopes: ConnectionScopeData[];
  lostResponseFaults: LostResponseFault[];
  operationFaults: OperationFault[];
  eventAnomalyFaults: EventAnomalyFault[];
  revokeAnomalyFaults?: RevokeAnomalyFault[];
}

export class AlgaPayEmulatorCore implements EmulatorCore {
  private readonly env: HostEnv;
  environment: AlgaPayEnvironment = 'sandbox';
  hostedApprovalOrigin: string | null = null;
  private idCounter = 0;

  readonly onboardings = new Map<string, OnboardingRecord>();
  readonly onboardingsByPollHandle = new Map<string, string>();
  readonly tokensByAccess = new Map<string, TokenRecord>();
  readonly tokensByRefresh = new Map<string, TokenRecord>();
  readonly scopes = new Map<string, ConnectionScopeData>();

  lostResponseFaults: LostResponseFault[] = [];
  operationFaults: OperationFault[] = [];
  eventAnomalyFaults: EventAnomalyFault[] = [];
  revokeAnomalyFaults: RevokeAnomalyFault[] = [];

  private readonly eventWaiters = new Map<string, Set<() => void>>();

  constructor(env: HostEnv) {
    this.env = env;
    this.reset();
  }

  now(): Date {
    return this.env.clock.now();
  }

  nowIso(): string {
    return this.now().toISOString();
  }

  private nextId(prefix: string): string {
    this.idCounter += 1;
    const rand = Math.floor(this.env.rng() * 0xffffff)
      .toString(16)
      .padStart(6, '0');
    return `${prefix}_${String(this.idCounter).padStart(4, '0')}_${rand}`;
  }

  reset(): void {
    this.environment = 'sandbox';
    this.idCounter = 0;
    this.onboardings.clear();
    this.onboardingsByPollHandle.clear();
    this.tokensByAccess.clear();
    this.tokensByRefresh.clear();
    this.scopes.clear();
    this.lostResponseFaults = [];
    this.operationFaults = [];
    this.eventAnomalyFaults = [];
    this.revokeAnomalyFaults = [];
    for (const waiters of this.eventWaiters.values()) {
      for (const wake of waiters) wake();
    }
    this.eventWaiters.clear();
  }

  snapshot(): AlgaPayEmulatorSnapshot {
    return structuredClone({
      environment: this.environment,
      idCounter: this.idCounter,
      onboardings: [...this.onboardings.values()],
      tokens: [...this.tokensByAccess.values()],
      scopes: [...this.scopes.values()],
      lostResponseFaults: this.lostResponseFaults,
      operationFaults: this.operationFaults,
      eventAnomalyFaults: this.eventAnomalyFaults,
      revokeAnomalyFaults: this.revokeAnomalyFaults,
    });
  }

  restore(raw: unknown): void {
    const state = raw as AlgaPayEmulatorSnapshot;
    if (!state || typeof state !== 'object') {
      throw new Error('Invalid AlgaPay emulator snapshot payload');
    }
    this.reset();
    this.environment = state.environment ?? 'sandbox';
    this.idCounter = state.idCounter ?? 0;
    for (const onb of state.onboardings ?? []) {
      const cloned = structuredClone(onb);
      this.onboardings.set(cloned.onboarding_id, cloned);
      this.onboardingsByPollHandle.set(cloned.poll_handle, cloned.onboarding_id);
    }
    for (const tok of state.tokens ?? []) {
      const cloned = structuredClone(tok);
      this.tokensByAccess.set(cloned.access_token, cloned);
      this.tokensByRefresh.set(cloned.refresh_token, cloned);
    }
    for (const scope of state.scopes ?? []) {
      const cloned = structuredClone(scope);
      cloned.payerSessions = cloned.payerSessions ?? {};
      cloned.authorizations = cloned.authorizations ?? {};
      this.scopes.set(cloned.connection.connection_id, cloned);
    }
    this.lostResponseFaults = structuredClone(state.lostResponseFaults ?? []);
    this.operationFaults = structuredClone(state.operationFaults ?? []);
    this.eventAnomalyFaults = structuredClone(state.eventAnomalyFaults ?? []);
    this.revokeAnomalyFaults = structuredClone(state.revokeAnomalyFaults ?? []);
  }

  // ── Environment & Auth Helpers ───────────────────────────────────────────

  checkEnvironmentHeader(headerValue: string | undefined): void {
    if (!headerValue) return;
    if (headerValue !== this.environment) {
      throw new AlgaPayWireError({
        status: 400,
        code: 'validation_error',
        message: `Environment mismatch: emulator runs in "${this.environment}" mode, received "${headerValue}".`,
      });
    }
  }

  authenticate(authorizationHeader: string | undefined, writerGenHeader: string | undefined): AuthContext {
    if (!authorizationHeader || !authorizationHeader.startsWith('Bearer ')) {
      throw new AlgaPayWireError({
        status: 401,
        code: 'invalid_credentials',
        message: 'Bearer access token is missing or malformed.',
      });
    }
    const rawToken = authorizationHeader.slice('Bearer '.length).trim();
    const token = this.tokensByAccess.get(rawToken);
    if (!token || token.revoked) {
      throw new AlgaPayWireError({
        status: 401,
        code: 'invalid_credentials',
        message: 'Bearer access token is invalid or revoked.',
      });
    }
    if (this.now().getTime() >= token.expires_at_ms) {
      throw new AlgaPayWireError({
        status: 401,
        code: 'token_expired',
        message: 'Access token has expired; refresh credentials before retrying.',
      });
    }

    let writerGenerationHeader: number | null = null;
    if (writerGenHeader !== undefined && writerGenHeader.trim() !== '') {
      if (!/^[1-9]\d*$/.test(writerGenHeader.trim())) {
        throw new AlgaPayWireError({
          status: 400,
          code: 'validation_error',
          message: 'X-Writer-Generation header must be a positive integer.',
        });
      }
      writerGenerationHeader = Number.parseInt(writerGenHeader.trim(), 10);
    }

    return {
      connectionId: token.connection_id,
      token,
      writerGenerationHeader,
    };
  }

  private getScope(connectionId: string): ConnectionScopeData {
    const scope = this.scopes.get(connectionId);
    if (!scope) {
      throw new AlgaPayWireError({
        status: 404,
        code: 'not_found',
        message: `Connection ${connectionId} was not found.`,
      });
    }
    return scope;
  }

  private assertConnectionActive(scope: ConnectionScopeData): void {
    if (scope.connection.status === 'revoked') {
      throw new AlgaPayWireError({
        status: 403,
        code: 'connection_revoked',
        message: 'Connection has been revoked; new writes are refused.',
      });
    }
  }

  private assertWriterGeneration(scope: ConnectionScopeData, auth: AuthContext): void {
    const effectiveWriter = auth.writerGenerationHeader ?? auth.token.writer_generation;
    if (effectiveWriter < scope.connection.writer_generation) {
      throw new AlgaPayWireError({
        status: 403,
        code: 'stale_writer_generation',
        message: `Writer generation ${effectiveWriter} has been fenced by active writer generation ${scope.connection.writer_generation}.`,
        details: [
          {
            field: 'X-Writer-Generation',
            issue: `Expected writer generation ${scope.connection.writer_generation}, received ${effectiveWriter}`,
            code: 'stale_writer_generation',
          },
        ],
      });
    }
  }

  private assertGrant(scope: ConnectionScopeData, grant: AlgaPayGrant): void {
    if (!scope.connection.grants.includes(grant)) {
      throw new AlgaPayWireError({
        status: 403,
        code: 'missing_grant',
        message: `Connection does not hold required grant ${grant}.`,
        details: [{ field: 'grants', issue: `Missing required grant ${grant}`, code: 'missing_grant' }],
      });
    }
  }

  private assertCapability(
    scope: ConnectionScopeData,
    capability: keyof EnabledCapabilities,
    field: string = capability,
  ): void {
    if (!scope.connection.enabled_capabilities[capability]) {
      throw new AlgaPayWireError({
        status: 403,
        code: 'capability_disabled',
        message: `Capability ${capability} is disabled on this connection.`,
        details: [{ field, issue: `Capability ${capability} is not enabled`, code: 'capability_disabled' }],
      });
    }
  }

  private requireIdempotencyKey(key: string | undefined): string {
    if (!key || key.trim() === '') {
      throw new AlgaPayWireError({
        status: 400,
        code: 'validation_error',
        message: 'Idempotency-Key header is required on mutation endpoints.',
        details: [{ field: 'Idempotency-Key', issue: 'Header is required', code: 'required_header' }],
      });
    }
    return key.trim();
  }

  private withIdempotency<T>(
    scope: ConnectionScopeData,
    operation: string,
    idempotencyKey: string | undefined,
    body: unknown,
    status: number,
    execute: () => T,
  ): { status: number; body: T; replayed: boolean } {
    const key = this.requireIdempotencyKey(idempotencyKey);
    const compoundKey = `${operation}::${key}`;
    const canonical = canonicalizeJson(body);
    const existing = scope.idempotency[compoundKey];

    if (existing) {
      if (existing.body_canonical !== canonical) {
        throw new AlgaPayWireError({
          status: 409,
          code: 'idempotency_conflict',
          message: `Idempotency-Key "${key}" was already used for ${operation} with a different payload.`,
          currentState: {
            idempotency_key: key,
            operation,
            recorded_at: existing.created_at,
          },
        });
      }
      return {
        status: existing.status,
        body: structuredClone(existing.response) as T,
        replayed: true,
      };
    }

    const result = execute();
    scope.idempotency[compoundKey] = {
      key,
      connection_id: scope.connection.connection_id,
      operation,
      body_canonical: canonical,
      status,
      response: structuredClone(result),
      created_at: this.nowIso(),
    };
    return { status, body: structuredClone(result), replayed: false };
  }

  private emitEvent(
    scope: ConnectionScopeData,
    event: Omit<AlgaPayEventEnvelope, 'event_id' | 'sequence' | 'occurred_at' | 'schema_version'> & {
      schema_version?: string;
      occurred_at?: string;
    },
  ): AlgaPayEventEnvelope {
    scope.eventSeq += 1;
    const envelope = {
      event_id: this.nextId('evt'),
      sequence: scope.eventSeq,
      schema_version: event.schema_version ?? ALGAPAY_SCHEMA_VERSION,
      occurred_at: event.occurred_at ?? this.nowIso(),
      type: event.type,
      external_reference: event.external_reference,
      request_id: event.request_id,
      revision: event.revision,
      payload: event.payload,
    } as AlgaPayEventEnvelope;
    scope.events.push(envelope);

    const waiters = this.eventWaiters.get(scope.connection.connection_id);
    if (waiters) {
      for (const wake of waiters) wake();
      waiters.clear();
    }
    return envelope;
  }

  private issueTokenPair(connectionId: string, writerGeneration: number, override?: {
    access_token?: string;
    refresh_token?: string;
  }): ConnectionCredentials {
    const prefix = this.environment === 'live' ? 'ap_live' : 'ap_sandbox';
    const refreshPrefix = this.environment === 'live' ? 'ap_rt_live' : 'ap_rt_sandbox';
    const accessToken = override?.access_token ?? this.nextId(`${prefix}_tok`);
    const refreshToken = override?.refresh_token ?? this.nextId(refreshPrefix);
    const expiresAtMs = this.now().getTime() + ALGAPAY_DEFAULT_ACCESS_TOKEN_TTL_MS;

    const record: TokenRecord = {
      access_token: accessToken,
      refresh_token: refreshToken,
      connection_id: connectionId,
      writer_generation: writerGeneration,
      expires_at_ms: expiresAtMs,
      revoked: false,
    };
    this.tokensByAccess.set(accessToken, record);
    this.tokensByRefresh.set(refreshToken, record);

    return {
      access_token: accessToken,
      refresh_token: refreshToken,
      token_type: 'Bearer',
      expires_at: new Date(expiresAtMs).toISOString(),
    };
  }

  // ── Connections & Onboarding ─────────────────────────────────────────────

  createConnection(rawInput: unknown): CreateConnectionResponse {
    const parsed = CreateConnectionRequestSchema.safeParse(rawInput);
    if (!parsed.success) {
      throw this.validationError(parsed.error.issues);
    }
    const input: CreateConnectionRequest = parsed.data;
    return this.startOnboarding(input.installation_reference, input.tenant_reference, null, undefined, input.exchange_challenge);
  }

  private startOnboarding(
    installationReference: string,
    tenantReference: string,
    reauthorizingConnectionId: string | null,
    recovery?: OnboardingRecord['recovery'],
    exchangeChallenge?: string,
  ): CreateConnectionResponse {
    const onboardingId = this.nextId('onb');
    const pollHandle = this.nextId('poll');
    const hosted = this.environment === 'sandbox' && (!reauthorizingConnectionId || recovery) && this.hostedApprovalOrigin;
    const approvalToken = hosted ? randomUUID() : this.nextId('onb_tok');
    const nowIso = this.nowIso();
    const expiresAt = new Date(this.now().getTime() + ALGAPAY_DEFAULT_ONBOARDING_TTL_MS).toISOString();
    const hostPrefix = this.environment === 'live' ? 'console.algapay.com' : 'sandbox.console.algapay.com';

    const record: OnboardingRecord = {
      onboarding_id: onboardingId,
      poll_handle: pollHandle,
      approval_url: `${hosted || `https://${hostPrefix}`}/approve/${approvalToken}`,
      installation_reference: installationReference,
      tenant_reference: tenantReference,
      environment: this.environment,
      status: 'pending_approval',
      expires_at: expiresAt,
      created_at: nowIso,
      reauthorizing_connection_id: reauthorizingConnectionId,
      ...(recovery ? { recovery } : {}),
      ...(exchangeChallenge ? { exchange_challenge: exchangeChallenge } : {}),
      ...(hosted && !recovery ? { hosted: {
        browser: null, identity: null, identityVerified: false, merchant: null, consent: null,
        verification: 'required' as const, connectionId: null, consoleKey: randomUUID(),
      } } : {}),
      approved_merchant: null,
      approved_grants: null,
      approved_capabilities: null,
    };

    this.onboardings.set(onboardingId, record);
    this.onboardingsByPollHandle.set(pollHandle, onboardingId);

    return {
      onboarding_id: record.onboarding_id,
      poll_handle: record.poll_handle,
      approval_url: record.approval_url,
      expires_at: record.expires_at,
      status: 'pending_approval',
      environment: record.environment,
    };
  }

  selectHostedMerchant(record: OnboardingRecord, name: string): void {
    const hosted = record.hosted!;
    if (hosted.identity === 'existing') {
      hosted.merchant = { ...DEFAULT_MERCHANT };
      return;
    }
    hosted.draftMerchant ??= { ...DEFAULT_MERCHANT, merchant_id: this.nextId('merch') };
    hosted.draftMerchant.display_name = name;
    hosted.merchant = hosted.draftMerchant;
  }

  approveHostedOnboarding(record: OnboardingRecord, sharePdf: boolean): void {
    const hosted = record.hosted!;
    if (hosted.consent) return;
    this.approveOnboarding({
      onboardingId: record.onboarding_id,
      merchant: hosted.merchant!,
      grants: HOSTED_ONBOARDING_GRANTS,
      enabledCapabilities: { pdf_transfer: sharePdf },
    });
    hosted.consent = { ...HOSTED_TERMS, accepted_at: this.nowIso() };
  }

  private hostedConnectionSource(connectionId: string): OnboardingRecord | undefined {
    return [...this.onboardings.values()].find(record => record.hosted?.connectionId === connectionId);
  }

  hostedRecoverySource(record: OnboardingRecord): OnboardingRecord | undefined {
    if (!record.recovery || record.status === 'abandoned' || this.now().getTime() >= Date.parse(record.expires_at)) {
      return undefined;
    }
    const source = this.onboardings.get(record.recovery.sourceId);
    const scope = record.reauthorizing_connection_id ? this.scopes.get(record.reauthorizing_connection_id) : undefined;
    const connection = scope?.connection;
    if (!connection || connection.status === 'revoked' || !connection.grants.includes('connections:write') ||
      !connection.grants.includes('connections:read') || connection.installation_reference !== record.installation_reference ||
      connection.tenant_reference !== record.tenant_reference ||
      connection.writer_generation !== record.recovery.writerGeneration ||
      source?.hosted?.connectionId !== connection.connection_id ||
      source.hosted.merchant?.merchant_id !== connection.merchant.merchant_id ||
      source.hosted.recoveryId !== record.onboarding_id) return undefined;
    return source;
  }

  startHostedProvider(record: OnboardingRecord, owner: string): void {
    const hosted = record.hosted!;
    if (hosted.verification !== 'required' && hosted.verification !== 'restricted') return;
    hosted.providerSession = { id: randomUUID(), owner, expiresAt: this.now().getTime() + 10 * 60_000 };
  }

  submitHostedProvider(record: OnboardingRecord, owner: string, sessionId: unknown, result: HostedVerification): boolean {
    const hosted = record.hosted!;
    const session = hosted.providerSession;
    if (!session || session.owner !== owner || session.id !== sessionId || session.expiresAt <= this.now().getTime()) return false;
    delete hosted.providerSession;
    this.setHostedVerification(record, result);
    return true;
  }

  setHostedVerification(record: OnboardingRecord, verification: HostedVerification): void {
    const hosted = record.hosted;
    if (!hosted?.consent) {
      throw new AlgaPayWireError({ status: 409, code: 'conflict', message: 'Approve the sandbox connection first.' });
    }
    if (hosted.verification === verification) return;
    const scope = hosted.connectionId ? this.getScope(hosted.connectionId) : undefined;
    if (scope?.connection.status === 'revoked') return;
    delete hosted.providerSession;
    hosted.verification = verification;
    if (scope) {
      this.applyHostedVerification(scope.connection, verification);
      scope.connection.updated_at = this.nowIso();
      this.emitConnectionUpdated(scope);
    }
  }

  private applyHostedVerification(connection: ConnectionCurrent, verification: HostedVerification): void {
    const [status, state, requirements] = hostedVerification[verification];
    connection.status = status;
    connection.verification_state = state;
    connection.pending_requirements = [...requirements];
    const methodsEnabled = state === 'verified';
    connection.enabled_capabilities.card = methodsEnabled;
    connection.enabled_capabilities.ach_debit = methodsEnabled;
    connection.enabled_capabilities.autopay = methodsEnabled;
  }

  approveOnboarding(params: {
    onboardingId?: string;
    pollHandle?: string;
    merchant?: Partial<MerchantSummary>;
    grants?: AlgaPayGrant[];
    enabledCapabilities?: Partial<EnabledCapabilities>;
  }): OnboardingRecord {
    const record = this.resolveOnboarding(params.onboardingId, params.pollHandle);
    if (this.now().getTime() >= Date.parse(record.expires_at)) {
      throw new AlgaPayWireError({
        status: 410,
        code: 'onboarding_expired',
        message: `Onboarding ${record.onboarding_id} has expired.`,
      });
    }
    if (record.status !== 'pending_approval') {
      throw new AlgaPayWireError({
        status: 409,
        code: record.status === 'abandoned' ? 'onboarding_abandoned' : 'approval_already_exchanged',
        message: `Onboarding ${record.onboarding_id} cannot be approved from status "${record.status}".`,
        currentState: { onboarding_id: record.onboarding_id, status: record.status },
      });
    }

    if (record.recovery) {
      throw new AlgaPayWireError({ status: 409, code: 'conflict', message: 'Open hosted recovery to resume verification.' });
    }
    record.status = 'approved';
    record.approved_merchant = {
      ...DEFAULT_MERCHANT,
      ...(params.merchant ?? {}),
    };
    record.approved_grants = params.grants ? [...params.grants] : [...ALL_ALGAPAY_GRANTS];
    record.approved_capabilities = {
      ...DEFAULT_CAPABILITIES,
      ...(params.enabledCapabilities ?? {}),
    };
    return structuredClone(record);
  }

  abandonOnboarding(params: { onboardingId?: string; pollHandle?: string }): OnboardingRecord {
    const record = this.resolveOnboarding(params.onboardingId, params.pollHandle);
    if (record.status === 'exchanged') {
      throw new AlgaPayWireError({
        status: 409,
        code: 'approval_already_exchanged',
        message: `Onboarding ${record.onboarding_id} has already been exchanged.`,
        currentState: { onboarding_id: record.onboarding_id, status: record.status },
      });
    }
    record.status = 'abandoned';
    return structuredClone(record);
  }

  private resolveOnboarding(onboardingId?: string, pollHandle?: string): OnboardingRecord {
    let record: OnboardingRecord | undefined;
    if (onboardingId) {
      record = this.onboardings.get(onboardingId);
    } else if (pollHandle) {
      const id = this.onboardingsByPollHandle.get(pollHandle);
      if (id) record = this.onboardings.get(id);
    }
    if (!record) {
      throw new AlgaPayWireError({
        status: 404,
        code: 'not_found',
        message: 'Onboarding handle was not found.',
      });
    }
    return record;
  }

  exchangeConnection(rawInput: unknown): ExchangeConnectionResponse {
    const parsed = ExchangeConnectionRequestSchema.safeParse(rawInput);
    if (!parsed.success) {
      throw this.validationError(parsed.error.issues);
    }
    const record = this.resolveOnboarding(undefined, parsed.data.poll_handle);

    const verifier = parsed.data.exchange_verifier;
    const challenge = record.exchange_challenge;
    if (challenge && (!verifier || !timingSafeEqual(
      Buffer.from(challenge, 'hex'), createHash('sha256').update(verifier).digest(),
    ))) {
      throw new AlgaPayWireError({ status: 404, code: 'not_found', message: 'Approval unavailable.' });
    }

    if (record.status === 'exchanged') {
      const receipt = record.exchange_receipt;
      if (challenge && receipt && this.now().getTime() < Date.parse(record.expires_at)) {
        const connection = this.getScope(receipt.connectionId).connection;
        const token = [...this.tokensByRefresh.values()].find(candidate =>
          candidate.connection_id === receipt.connectionId &&
          candidate.writer_generation === connection.writer_generation &&
          !candidate.revoked &&
          createHash('sha256').update(candidate.refresh_token).digest('hex') === receipt.refreshHash,
        );
        if (token && connection.status !== 'revoked') {
          return {
            status: 'approved',
            connection: structuredClone(connection),
            credentials: {
              access_token: token.access_token, refresh_token: token.refresh_token, token_type: 'Bearer',
              expires_at: new Date(token.expires_at_ms).toISOString(),
            },
          };
        }
      }
      throw new AlgaPayWireError({
        status: 409,
        code: 'approval_already_exchanged',
        message: 'Approval has already been exchanged.',
        currentState: { onboarding_id: record.onboarding_id, status: record.status },
      });
    }
    if (record.status === 'abandoned') {
      throw new AlgaPayWireError({
        status: 409,
        code: 'onboarding_abandoned',
        message: `Onboarding ${record.onboarding_id} was abandoned; start a new onboarding flow.`,
        currentState: { onboarding_id: record.onboarding_id, status: record.status },
      });
    }
    if (this.now().getTime() >= Date.parse(record.expires_at)) {
      throw new AlgaPayWireError({
        status: 410,
        code: 'onboarding_expired',
        message: `Onboarding ${record.onboarding_id} expired at ${record.expires_at}; restart onboarding.`,
      });
    }

    if (record.recovery && !this.hostedRecoverySource(record)) {
      throw new AlgaPayWireError({ status: 409, code: 'onboarding_abandoned', message: 'Recovery is no longer available.' });
    }

    if (record.status === 'pending_approval') {
      return {
        status: 'pending_approval',
        onboarding_id: record.onboarding_id,
        poll_handle: record.poll_handle,
        expires_at: record.expires_at,
        environment: record.environment,
      };
    }

    record.status = 'exchanged';
    const nowIso = this.nowIso();

    if (record.reauthorizing_connection_id) {
      const scope = this.getScope(record.reauthorizing_connection_id);
      if (record.recovery) {
        return {
          status: 'approved',
          connection: this.currentSnapshot(scope.connection),
          credentials: this.issueTokenPair(scope.connection.connection_id, scope.connection.writer_generation),
        };
      }
      const prevGen = scope.connection.writer_generation;
      const nextGen = prevGen + 1;
      scope.connection.writer_generation = nextGen;
      scope.connection.installation_reference = record.installation_reference;
      scope.connection.status = 'active';
      scope.connection.revoked_at = null;
      scope.connection.health = { status: 'healthy', last_sync_at: nowIso, degraded_reason: null };
      scope.connection.updated_at = nowIso;
      if (record.approved_grants) scope.connection.grants = [...record.approved_grants];
      if (record.approved_capabilities) {
        scope.connection.enabled_capabilities = { ...record.approved_capabilities };
      }
      const hosted = this.hostedConnectionSource(scope.connection.connection_id)?.hosted;
      if (hosted) {
        delete hosted.providerSession;
        this.applyHostedVerification(scope.connection, hosted.verification);
      }

      this.emitEvent(scope, {
        type: 'connection.writer_rotated',
        external_reference: null,
        request_id: null,
        revision: null,
        payload: {
          connection_id: scope.connection.connection_id,
          previous_writer_generation: prevGen,
          writer_generation: nextGen,
          installation_reference: scope.connection.installation_reference,
        },
      });

      const credentials = this.issueTokenPair(scope.connection.connection_id, nextGen);
      return {
        status: 'approved',
        connection: structuredClone(scope.connection),
        credentials,
      };
    }

    const connectionId = this.nextId('conn');
    const merchant = record.approved_merchant ?? { ...DEFAULT_MERCHANT };
    const hostPrefix = this.environment === 'live' ? 'console.algapay.com' : 'sandbox.console.algapay.com';
    const connection: ConnectionCurrent = {
      connection_id: connectionId,
      environment: this.environment,
      installation_reference: record.installation_reference,
      tenant_reference: record.tenant_reference,
      merchant,
      status: 'active',
      verification_state: 'verified',
      pending_requirements: [],
      grants: record.approved_grants ?? [...ALL_ALGAPAY_GRANTS],
      enabled_capabilities: record.approved_capabilities ?? { ...DEFAULT_CAPABILITIES },
      active_terms_reference: record.hosted?.consent ?? { ...HOSTED_TERMS, accepted_at: nowIso },
      health: {
        status: 'healthy',
        last_sync_at: nowIso,
        degraded_reason: null,
      },
      writer_generation: 1,
      console_url: `https://${hostPrefix}/merchants/${merchant.merchant_id}`,
      created_at: nowIso,
      updated_at: nowIso,
      revoked_at: null,
      fee_schedule: this.defaultFeeSchedule(connectionId, merchant.supported_currencies[0] ?? 'USD', nowIso),
    };

    if (record.hosted?.consent) {
      record.hosted.connectionId = connectionId;
      connection.console_url = `${new URL(record.approval_url).origin}/sandbox/merchant/${record.hosted.consoleKey}`;
      this.applyHostedVerification(connection, record.hosted.verification);
    }
    const scope = this.createEmptyScope(connection);
    this.scopes.set(connectionId, scope);
    this.emitConnectionUpdated(scope);

    const credentials = this.issueTokenPair(connectionId, connection.writer_generation);
    if (challenge) {
      record.exchange_receipt = {
        connectionId, refreshHash: createHash('sha256').update(credentials.refresh_token).digest('hex'),
      };
    }
    return {
      status: 'approved',
      connection: structuredClone(connection),
      credentials,
    };
  }

  private emitConnectionUpdated(scope: ConnectionScopeData): void {
    const { connection } = scope;
    this.emitEvent(scope, {
      type: 'connection.updated',
      external_reference: null,
      request_id: null,
      revision: null,
      payload: {
        connection_id: connection.connection_id,
        status: connection.status,
        verification_state: connection.verification_state,
        pending_requirements: connection.pending_requirements,
        writer_generation: connection.writer_generation,
      },
    });
  }

  refreshCredentials(rawInput: unknown): ConnectionCredentials {
    const parsed = RefreshCredentialsRequestSchema.safeParse(rawInput);
    if (!parsed.success) {
      throw this.validationError(parsed.error.issues);
    }
    const existing = this.tokensByRefresh.get(parsed.data.refresh_token);
    if (!existing || existing.revoked) {
      throw new AlgaPayWireError({
        status: 401,
        code: 'invalid_credentials',
        message: 'Refresh token is invalid or revoked.',
      });
    }
    const scope = this.getScope(existing.connection_id);
    if (scope.connection.status === 'revoked') {
      throw new AlgaPayWireError({
        status: 403,
        code: 'connection_revoked',
        message: 'Cannot refresh credentials for a revoked connection.',
      });
    }
    existing.revoked = true;
    return this.issueTokenPair(scope.connection.connection_id, existing.writer_generation);
  }

  getCurrentConnection(auth: AuthContext): ConnectionCurrent {
    const scope = this.getScope(auth.connectionId);
    if (scope.connection.status !== 'revoked') {
      this.assertGrant(scope, 'connections:read');
    }
    return this.currentSnapshot(scope.connection);
  }

  private currentSnapshot(connection: ConnectionCurrent): ConnectionCurrent {
    const current = structuredClone(connection);
    // The schedule is advertised only once verification has completed (absent before approval).
    if (current.verification_state === 'unverified' || current.verification_state === 'pending') {
      current.fee_schedule = null;
    }
    return current;
  }

  private defaultFeeSchedule(connectionId: string, currency: string, effectiveAt: string): FeeSchedule {
    return buildFeeSchedule({ ...DEFAULT_FEE_RATES }, {
      version: '1',
      reference: `fees_${connectionId}_1`,
      currency,
      effective_at: effectiveAt,
    });
  }

  private activeFeeSchedule(scope: ConnectionScopeData): FeeSchedule {
    return (
      scope.connection.fee_schedule ??
      this.defaultFeeSchedule(scope.connection.connection_id, scope.connection.merchant.supported_currencies[0] ?? 'USD', scope.connection.created_at)
    );
  }

  /** Control API: change the rates. The advertised schedule and all later charges use the new rates. */
  setFeeSchedule(connectionId: string, changes: Partial<FeeRates>): ConnectionCurrent {
    const scope = this.getScope(connectionId);
    const schedule = this.activeFeeSchedule(scope);
    const rates: FeeRates = {
      card_percentage_basis_points: schedule.card.percentage_basis_points,
      card_fixed_amount: schedule.card.fixed_amount,
      ach_flat_amount: schedule.ach_debit.flat_amount,
      return_fee: schedule.return_fee,
      dispute_fee: schedule.dispute_fee,
      ...changes,
    };
    const nextVersion = String(Number.parseInt(schedule.version, 10) + 1 || 2);
    const nowIso = this.nowIso();
    scope.connection.fee_schedule = buildFeeSchedule(rates, {
      version: nextVersion,
      reference: `fees_${connectionId}_${nextVersion}`,
      currency: schedule.currency,
      effective_at: nowIso,
    });
    scope.connection.updated_at = nowIso;
    return structuredClone(scope.connection);
  }

  revokeConnection(
    auth: AuthContext,
    rawInput: unknown,
    idempotencyKey: string | undefined,
  ): { status: number; body: RevokeConnectionResponse } {
    const parsed = RevokeConnectionRequestSchema.safeParse(rawInput);
    if (!parsed.success) {
      throw this.validationError(parsed.error.issues);
    }
    const input: RevokeConnectionRequest = parsed.data;
    const scope = this.getScope(auth.connectionId);
    const operation = 'POST /connections/current/revoke';

    // Idempotent: revoking an already-revoked connection (same key replay, or a new key with the same
    // intent) returns 200 with the revoked connection and its ORIGINAL revoked_at. The credentials of a
    // revoked connection authenticate for this endpoint and GET /connections/current only.
    if (scope.connection.status !== 'revoked') {
      this.assertWriterGeneration(scope, auth);
      this.assertGrant(scope, 'connections:write');
    }

    return this.withIdempotency(scope, operation, idempotencyKey, input, 200, () => {
      if (scope.connection.status === 'revoked') return { connection: structuredClone(scope.connection) };
      return { connection: this.applyRevocation(scope, input.reason) };
    });
  }

  /** Test hook: applies the next armed anomaly to a revoke response body (the stored replay is untouched). */
  applyRevokeAnomaly(body: RevokeConnectionResponse): unknown {
    const index = this.revokeAnomalyFaults.findIndex((fault) => fault.remaining > 0);
    if (index === -1) return body;
    const fault = this.revokeAnomalyFaults[index];
    fault.remaining -= 1;
    if (fault.remaining <= 0) this.revokeAnomalyFaults.splice(index, 1);
    const tampered = structuredClone(body);
    switch (fault.kind) {
      case 'not_revoked':
        tampered.connection.status = 'active';
        tampered.connection.revoked_at = null;
        return tampered;
      case 'wrong_connection_id':
        tampered.connection.connection_id = `${tampered.connection.connection_id}_other`;
        return tampered;
      case 'wrong_environment':
        tampered.connection.environment = tampered.connection.environment === 'live' ? 'sandbox' : 'live';
        return tampered;
      case 'malformed':
        return { connection: { connection_id: tampered.connection.connection_id } };
    }
  }

  armRevokeAnomaly(fault: { kind: RevokeAnomalyFault['kind']; remaining?: number }): void {
    this.revokeAnomalyFaults.push({ kind: fault.kind, remaining: fault.remaining ?? 1 });
  }

  disarmRevokeAnomalies(): void {
    this.revokeAnomalyFaults = [];
  }

  revokeConnectionByControl(connectionId: string, reason = 'Revoked by merchant administrator'): ConnectionCurrent {
    const scope = this.getScope(connectionId);
    return this.applyRevocation(scope, reason);
  }

  private applyRevocation(scope: ConnectionScopeData, reason: string): ConnectionCurrent {
    const nowIso = this.nowIso();
    scope.connection.status = 'revoked';
    scope.connection.revoked_at = nowIso;
    scope.connection.updated_at = nowIso;
    scope.connection.grants = [];
    scope.connection.enabled_capabilities = {
      ach_debit: false,
      card: false,
      autopay: false,
      delegated_delivery: false,
      pdf_transfer: false,
      refunds: false,
    };
    scope.connection.health = {
      status: 'revoked',
      last_sync_at: scope.connection.health.last_sync_at,
      degraded_reason: reason,
    };

    this.emitEvent(scope, {
      type: 'connection.revoked',
      external_reference: null,
      request_id: null,
      revision: null,
      payload: {
        connection_id: scope.connection.connection_id,
        reason,
        revoked_at: nowIso,
      },
    });
    return structuredClone(scope.connection);
  }

  reauthorizeConnection(
    auth: AuthContext,
    rawInput: unknown,
    idempotencyKey: string | undefined,
  ): { status: number; body: CreateConnectionResponse } {
    const parsed = ReauthorizeConnectionRequestSchema.safeParse(rawInput);
    if (!parsed.success) {
      throw this.validationError(parsed.error.issues);
    }
    const input: ReauthorizeConnectionRequest = parsed.data;
    const scope = this.getScope(auth.connectionId);
    const operation = 'POST /connections/current/reauthorize';

    const connection = scope.connection;
    if (input.reason === 'recovery' && this.environment === 'sandbox' && this.hostedApprovalOrigin) {
      const source = this.hostedConnectionSource(connection.connection_id);
      if (source?.hosted) {
        this.assertConnectionActive(scope);
        this.assertGrant(scope, 'connections:write');
        this.assertGrant(scope, 'connections:read');
        this.assertWriterGeneration(scope, { ...auth, writerGenerationHeader: null });
        this.assertWriterGeneration(scope, auth);
        if (input.installation_reference !== connection.installation_reference ||
          source.tenant_reference !== connection.tenant_reference ||
          source.hosted.merchant?.merchant_id !== connection.merchant.merchant_id) {
          throw new AlgaPayWireError({ status: 403, code: 'validation_error', message: 'Recovery does not match this connection.' });
        }
        return this.withIdempotency(scope, operation, idempotencyKey, input, 201, () => {
          if (!['unverified', 'restricted'].includes(connection.verification_state)) {
            throw new AlgaPayWireError({ status: 409, code: 'conflict', message: 'No provider action is required.' });
          }
          const result = this.startOnboarding(connection.installation_reference, connection.tenant_reference,
            connection.connection_id, { sourceId: source.onboarding_id, writerGeneration: connection.writer_generation });
          source.hosted!.recoveryId = result.onboarding_id;
          delete source.hosted!.providerSession;
          return result;
        });
      }
    }

    const existingIdem = idempotencyKey ? scope.idempotency[`${operation}::${idempotencyKey.trim()}`] : undefined;
    if (!existingIdem) {
      this.assertGrant(scope, 'connections:write');
    }

    return this.withIdempotency(scope, operation, idempotencyKey, input, 201, () =>
      this.startOnboarding(
        input.installation_reference,
        scope.connection.tenant_reference,
        scope.connection.connection_id,
      ),
    );
  }

  rotateWriterGeneration(
    connectionId: string,
    installationReference?: string,
  ): { connection: ConnectionCurrent; credentials: ConnectionCredentials } {
    const scope = this.getScope(connectionId);
    const prevGen = scope.connection.writer_generation;
    const nextGen = prevGen + 1;
    scope.connection.writer_generation = nextGen;
    if (installationReference) {
      scope.connection.installation_reference = installationReference;
    }
    scope.connection.updated_at = this.nowIso();

    this.emitEvent(scope, {
      type: 'connection.writer_rotated',
      external_reference: null,
      request_id: null,
      revision: null,
      payload: {
        connection_id: connectionId,
        previous_writer_generation: prevGen,
        writer_generation: nextGen,
        installation_reference: scope.connection.installation_reference,
      },
    });

    const credentials = this.issueTokenPair(connectionId, nextGen);
    return { connection: structuredClone(scope.connection), credentials };
  }

  seedConnection(input: SeedConnectionInput = {}): {
    connection: ConnectionCurrent;
    credentials: ConnectionCredentials;
  } {
    const nowIso = this.nowIso();
    const connectionId = input.connection_id ?? this.nextId('conn');
    const merchant: MerchantSummary = {
      ...DEFAULT_MERCHANT,
      ...(input.merchant ?? {}),
    };
    const hostPrefix = this.environment === 'live' ? 'console.algapay.com' : 'sandbox.console.algapay.com';
    const connection: ConnectionCurrent = {
      connection_id: connectionId,
      environment: this.environment,
      installation_reference: input.installation_reference ?? 'inst_sandbox_alpha_001',
      tenant_reference: input.tenant_reference ?? 'ten_opaque_9f8e7d6c',
      merchant,
      status: input.status ?? 'active',
      verification_state: input.verification_state ?? 'verified',
      pending_requirements: input.pending_requirements ?? [],
      grants: input.grants ?? [...ALL_ALGAPAY_GRANTS],
      enabled_capabilities: {
        ...DEFAULT_CAPABILITIES,
        ...(input.enabled_capabilities ?? {}),
      },
      active_terms_reference: {
        terms_id: 'terms_algapay_v1',
        version: '2026-12-01',
        accepted_at: nowIso,
      },
      health: {
        status: input.status === 'revoked' ? 'revoked' : 'healthy',
        last_sync_at: nowIso,
        degraded_reason: null,
      },
      writer_generation: input.writer_generation ?? 1,
      console_url: `https://${hostPrefix}/merchants/${merchant.merchant_id}`,
      created_at: nowIso,
      updated_at: nowIso,
      revoked_at: input.status === 'revoked' ? nowIso : null,
      fee_schedule: this.defaultFeeSchedule(connectionId, merchant.supported_currencies[0] ?? 'USD', nowIso),
    };

    const scope = this.createEmptyScope(connection);
    this.scopes.set(connectionId, scope);
    const credentials = this.issueTokenPair(connectionId, connection.writer_generation, {
      access_token: input.access_token,
      refresh_token: input.refresh_token,
    });
    return { connection: structuredClone(connection), credentials };
  }

  seedFixtureDataset(): {
    connection: ConnectionCurrent;
    credentials: ConnectionCredentials;
    customer: Customer;
    paymentRequest: PaymentRequest;
  } {
    const seeded = this.seedConnection({
      connection_id: ALGAPAY_V1_FIXTURES.connections.currentResponse.connection_id,
      installation_reference: ALGAPAY_V1_FIXTURES.connections.currentResponse.installation_reference,
      tenant_reference: ALGAPAY_V1_FIXTURES.connections.currentResponse.tenant_reference,
      merchant: ALGAPAY_V1_FIXTURES.connections.currentResponse.merchant,
      access_token: ALGAPAY_V1_FIXTURES.connections.exchangeApprovedResponse.status === 'approved'
        ? ALGAPAY_V1_FIXTURES.connections.exchangeApprovedResponse.credentials.access_token
        : undefined,
      refresh_token: ALGAPAY_V1_FIXTURES.connections.exchangeApprovedResponse.status === 'approved'
        ? ALGAPAY_V1_FIXTURES.connections.exchangeApprovedResponse.credentials.refresh_token
        : undefined,
    });

    const auth = this.authenticate(`Bearer ${seeded.credentials.access_token}`, String(seeded.connection.writer_generation));
    const customer = this.upsertCustomer(
      auth,
      ALGAPAY_V1_FIXTURES.customers.upsertMinimalRequest,
      'seed_fixture_customer_001',
    ).body;
    const paymentRequest = this.createPaymentRequest(
      auth,
      {
        ...ALGAPAY_V1_FIXTURES.paymentRequests.createSandboxInvoiceRequest,
        collection: {
          ...ALGAPAY_V1_FIXTURES.paymentRequests.createSandboxInvoiceRequest.collection,
          authority_until: new Date(this.now().getTime() + ALGAPAY_DEFAULT_AUTHORITY_MS).toISOString(),
        },
      },
      'seed_fixture_pr_001',
    ).body;

    return {
      connection: seeded.connection,
      credentials: seeded.credentials,
      customer,
      paymentRequest,
    };
  }

  private createEmptyScope(connection: ConnectionCurrent): ConnectionScopeData {
    return {
      connection,
      customers: {},
      payerSessions: {},
      authorizations: {},
      paymentRequests: {},
      deliveries: {},
      confirmations: {},
      activeAttempts: {},
      payments: {},
      payouts: {},
      refunds: {},
      reversals: [],
      events: [],
      eventSeq: 0,
      minValidSequence: 0,
      idempotency: {},
      snapshots: {},
    };
  }

  // ── Customers ────────────────────────────────────────────────────────────

  upsertCustomer(
    auth: AuthContext,
    rawInput: unknown,
    idempotencyKey: string | undefined,
  ): { status: number; body: Customer } {
    const parsed = UpsertCustomerRequestSchema.safeParse(rawInput);
    if (!parsed.success) {
      throw this.validationError(parsed.error.issues);
    }
    const input: UpsertCustomerRequest = parsed.data;
    const scope = this.getScope(auth.connectionId);
    this.assertConnectionActive(scope);
    this.assertWriterGeneration(scope, auth);
    this.assertGrant(scope, 'customers:write');

    return this.withIdempotency(scope, 'POST /customers', idempotencyKey, input, 200, () => {
      const nowIso = this.nowIso();
      const existing = scope.customers[input.external_reference];
      const customer: Customer = {
        customer_id: existing?.customer_id ?? this.nextId('cust'),
        external_reference: input.external_reference,
        display_name: input.display_name ?? existing?.display_name ?? null,
        contact: input.contact ?? existing?.contact ?? null,
        created_at: existing?.created_at ?? nowIso,
        updated_at: nowIso,
      };
      scope.customers[input.external_reference] = customer;
      return customer;
    });
  }

  // ── Payer Sessions & Authorizations (S13) ────────────────────────────────

  createPayerSession(
    auth: AuthContext,
    rawInput: unknown,
    idempotencyKey: string | undefined,
  ): { status: number; body: PayerSessionResponse } {
    const parsed = CreatePayerSessionRequestSchema.safeParse(rawInput);
    if (!parsed.success) {
      throw this.validationError(parsed.error.issues);
    }
    const input: CreatePayerSessionRequest = parsed.data;
    const scope = this.getScope(auth.connectionId);
    this.assertConnectionActive(scope);
    this.assertWriterGeneration(scope, auth);
    this.assertGrant(scope, 'customers:write');

    const purpose = input.purpose ?? 'autopay_authorization';
    if (purpose === 'autopay_authorization') {
      this.assertCapability(scope, 'autopay', 'purpose');
    }
    if (input.allowed_methods) {
      for (const method of input.allowed_methods) {
        this.assertCapability(scope, method, 'allowed_methods');
      }
    }

    return this.withIdempotency(scope, 'POST /payer-sessions', idempotencyKey, input, 201, () => {
      const nowIso = this.nowIso();
      const sessionId = this.nextId('psess');
      const token = this.nextId('pstok');
      const hostPrefix = this.environment === 'live' ? 'pay.algapay.com' : 'sandbox.pay.algapay.com';
      const expiresAt = new Date(this.now().getTime() + ALGAPAY_DEFAULT_PAYER_SESSION_TTL_MS).toISOString();

      const session: PayerSessionResponse = {
        session_id: sessionId,
        customer_reference: input.customer_reference,
        purpose,
        hosted_url: `https://${hostPrefix}/p/${token}`,
        expires_at: expiresAt,
        created_at: nowIso,
      };
      scope.payerSessions[sessionId] = session;
      return session;
    });
  }

  revokeAuthorization(
    auth: AuthContext,
    authorizationReference: string,
    rawInput: unknown,
    idempotencyKey: string | undefined,
  ): { status: number; body: RevokeAuthorizationResponse } {
    const parsed = RevokeAuthorizationRequestSchema.safeParse(rawInput);
    if (!parsed.success) {
      throw this.validationError(parsed.error.issues);
    }
    const input: RevokeAuthorizationRequest = parsed.data;
    const scope = this.getScope(auth.connectionId);
    this.assertConnectionActive(scope);
    this.assertWriterGeneration(scope, auth);
    this.assertGrant(scope, 'customers:write');

    return this.withIdempotency(
      scope,
      `POST /authorizations/${authorizationReference}/revoke`,
      idempotencyKey,
      input,
      200,
      () => {
        const existing = scope.authorizations[authorizationReference];
        if (!existing) {
          throw new AlgaPayWireError({
            status: 404,
            code: 'not_found',
            message: `Authorization ${authorizationReference} was not found.`,
          });
        }
        if (existing.status === 'revoked') {
          return { authorization: structuredClone(existing) };
        }

        const nowIso = this.nowIso();
        existing.status = 'revoked';
        existing.revoked_at = nowIso;
        existing.revoked_reason = input.reason;
        existing.updated_at = nowIso;

        this.emitEvent(scope, {
          type: 'authorization.revoked',
          external_reference: existing.customer_reference,
          request_id: null,
          revision: null,
          payload: {
            authorization_reference: existing.authorization_reference,
            customer_reference: existing.customer_reference,
            method: existing.method,
            masked_label: existing.masked_label,
            max_amount: existing.max_amount,
            currency: existing.currency,
            status: 'revoked',
            revoked_reason: existing.revoked_reason,
          },
        });

        return { authorization: structuredClone(existing) };
      },
    );
  }

  completePayerAuthorization(params: {
    connectionId: string;
    sessionId?: string;
    customerReference?: string;
    authorizationReference?: string;
    method?: PaymentMethodType;
    maskedLabel?: string;
    maxAmount?: number | null;
    currency?: string;
  }): AuthorizationSummary {
    const scope = this.getScope(params.connectionId);
    this.assertConnectionActive(scope);

    let customerReference = params.customerReference;
    if (params.sessionId) {
      const session = scope.payerSessions[params.sessionId];
      if (!session) {
        throw new AlgaPayWireError({
          status: 404,
          code: 'not_found',
          message: `Payer session ${params.sessionId} was not found.`,
        });
      }
      if (this.now().getTime() > Date.parse(session.expires_at)) {
        throw new AlgaPayWireError({
          status: 410,
          code: 'onboarding_expired',
          message: `Payer session ${params.sessionId} has expired.`,
        });
      }
      customerReference = session.customer_reference;
    }

    if (!customerReference) {
      throw new AlgaPayWireError({
        status: 400,
        code: 'validation_error',
        message: 'Either sessionId or customerReference is required.',
      });
    }

    const nowIso = this.nowIso();
    const method: PaymentMethodType = params.method ?? 'ach_debit';
    const maskedLabel =
      params.maskedLabel?.trim() ||
      (method === 'ach_debit' ? 'Checking ••••4821' : 'Visa ••••4242');
    const currency = (
      params.currency ??
      scope.connection.merchant.supported_currencies[0] ??
      'USD'
    ).toUpperCase();
    const authRef = params.authorizationReference?.trim() || this.nextId('authz');

    const summary: AuthorizationSummary = {
      authorization_reference: authRef,
      customer_reference: customerReference,
      method,
      masked_label: maskedLabel,
      max_amount: params.maxAmount ?? null,
      currency,
      status: 'active',
      created_at: nowIso,
      updated_at: nowIso,
      revoked_at: null,
      revoked_reason: null,
    };

    scope.authorizations[authRef] = summary;

    this.emitEvent(scope, {
      type: 'authorization.created',
      external_reference: customerReference,
      request_id: null,
      revision: null,
      payload: {
        authorization_reference: summary.authorization_reference,
        customer_reference: summary.customer_reference,
        method: summary.method,
        masked_label: summary.masked_label,
        max_amount: summary.max_amount,
        currency: summary.currency,
        status: 'active',
      },
    });

    return structuredClone(summary);
  }

  revokeAuthorizationByControl(params: {
    connectionId: string;
    authorizationReference: string;
    reason?: string;
  }): AuthorizationSummary {
    const scope = this.getScope(params.connectionId);
    const existing = scope.authorizations[params.authorizationReference];
    if (!existing) {
      throw new AlgaPayWireError({
        status: 404,
        code: 'not_found',
        message: `Authorization ${params.authorizationReference} was not found.`,
      });
    }
    if (existing.status === 'revoked') {
      return structuredClone(existing);
    }

    const nowIso = this.nowIso();
    existing.status = 'revoked';
    existing.revoked_at = nowIso;
    existing.revoked_reason = params.reason?.trim() || 'Payer revoked authorization on hosted surface';
    existing.updated_at = nowIso;

    this.emitEvent(scope, {
      type: 'authorization.revoked',
      external_reference: existing.customer_reference,
      request_id: null,
      revision: null,
      payload: {
        authorization_reference: existing.authorization_reference,
        customer_reference: existing.customer_reference,
        method: existing.method,
        masked_label: existing.masked_label,
        max_amount: existing.max_amount,
        currency: existing.currency,
        status: 'revoked',
        revoked_reason: existing.revoked_reason,
      },
    });

    return structuredClone(existing);
  }

  // ── Payment Requests ─────────────────────────────────────────────────────

  private presentPaymentRequest(req: PaymentRequest): PaymentRequest {
    const cloned = structuredClone(req);
    if (
      (cloned.state === 'open' || cloned.state === 'partially_paid') &&
      cloned.active_attempt_id === null &&
      this.now().getTime() > Date.parse(cloned.collection.authority_until)
    ) {
      cloned.state = 'expired';
    }
    return cloned;
  }

  private assertMethodsAndCapabilities(
    scope: ConnectionScopeData,
    input: {
      allowed_methods?: PaymentMethodType[];
      collection?: { mode: 'manual' | 'automatic' };
      delivery?: { original: string; revision?: string; reminders: string; receipts: string };
      pdf_transfer?: unknown;
    },
  ): void {
    if (input.allowed_methods) {
      for (const method of input.allowed_methods) {
        this.assertCapability(scope, method, 'allowed_methods');
      }
    }
    if (input.collection?.mode === 'automatic') {
      this.assertCapability(scope, 'autopay', 'collection.mode');
    }
    if (
      input.delivery &&
      (input.delivery.original === 'algapay' ||
        input.delivery.revision === 'algapay' ||
        input.delivery.reminders === 'algapay' ||
        input.delivery.receipts === 'algapay')
    ) {
      this.assertCapability(scope, 'delegated_delivery', 'delivery');
    }
    if (input.pdf_transfer) {
      this.assertCapability(scope, 'pdf_transfer', 'pdf_transfer');
    }
  }

  createPaymentRequest(
    auth: AuthContext,
    rawInput: unknown,
    idempotencyKey: string | undefined,
  ): { status: number; body: PaymentRequest } {
    const parsed = CreatePaymentRequestRequestSchema.safeParse(rawInput);
    if (!parsed.success) {
      throw this.validationError(parsed.error.issues);
    }
    const input: CreatePaymentRequestRequest = parsed.data;
    const scope = this.getScope(auth.connectionId);
    this.assertConnectionActive(scope);
    this.assertWriterGeneration(scope, auth);
    this.assertGrant(scope, 'payment_requests:write');
    this.assertMethodsAndCapabilities(scope, input);

    if (input.collection.mode === 'automatic' && !input.authorization_reference) {
      throw new AlgaPayWireError({
        status: 422,
        code: 'validation_error',
        message: 'Automatic collection mode requires authorization_reference.',
        details: [{ field: 'authorization_reference', issue: 'Required for automatic mode' }],
      });
    }
    if (
      input.collection.mode === 'automatic' &&
      input.authorization_reference &&
      scope.authorizations[input.authorization_reference]?.status === 'revoked'
    ) {
      throw new AlgaPayWireError({
        status: 409,
        code: 'conflict',
        message: `Authorization ${input.authorization_reference} has been revoked.`,
        currentState: {
          authorization_reference: input.authorization_reference,
          status: 'revoked',
        },
      });
    }

    return this.withIdempotency(scope, 'POST /payment-requests', idempotencyKey, input, 201, () => {
      const nowIso = this.nowIso();
      const requestId = this.nextId('pr');
      const token = this.nextId('prtok');
      const hostPrefix = this.environment === 'live' ? 'pay.algapay.com' : 'sandbox.pay.algapay.com';

      const req: PaymentRequest = {
        request_id: requestId,
        external_reference: input.external_reference,
        customer_reference: input.customer_reference,
        display_reference: input.display_reference,
        revision: input.revision,
        state: 'open',
        amount: input.amount,
        amount_paid: 0,
        amount_remaining: input.amount,
        currency: input.currency,
        due_date: input.due_date,
        time_zone: input.time_zone,
        allowed_methods: [...input.allowed_methods],
        collection: { ...input.collection },
        authorization_reference: input.authorization_reference ?? null,
        delivery: { ...input.delivery },
        delivery_status: {
          original: 'not_sent',
          last_send_reference: null,
          last_sent_at: null,
        },
        hosted_url: `https://${hostPrefix}/r/${token}`,
        active_attempt_id: null,
        summary: input.summary ?? null,
        contact: input.contact ?? null,
        pdf_transfer: input.pdf_transfer
          ? {
              sha256: input.pdf_transfer.sha256,
              content_type: input.pdf_transfer.content_type,
              byte_length: input.pdf_transfer.byte_length,
              filename: input.pdf_transfer.filename,
            }
          : null,
        created_at: nowIso,
        updated_at: nowIso,
        withdrawn_at: null,
      };

      scope.paymentRequests[requestId] = req;
      this.emitEvent(scope, {
        type: 'payment_request.created',
        external_reference: req.external_reference,
        request_id: req.request_id,
        revision: req.revision,
        payload: {
          request_id: req.request_id,
          external_reference: req.external_reference,
          revision: req.revision,
          state: req.state,
          amount: req.amount,
          amount_remaining: req.amount_remaining,
          currency: req.currency,
          authority_until: req.collection.authority_until,
          reason: null,
        },
      });
      return this.presentPaymentRequest(req);
    });
  }

  getPaymentRequest(auth: AuthContext, requestId: string): PaymentRequest {
    const scope = this.getScope(auth.connectionId);
    if (scope.connection.status !== 'revoked') {
      this.assertGrant(scope, 'payment_requests:read');
    }
    const req = scope.paymentRequests[requestId];
    if (!req) {
      throw new AlgaPayWireError({
        status: 404,
        code: 'not_found',
        message: `Payment request ${requestId} was not found.`,
      });
    }
    return this.presentPaymentRequest(req);
  }

  private assertPreconditionAndIdle(
    req: PaymentRequest,
    ifMatch: number | null,
    operationLabel: string,
  ): void {
    if (ifMatch === null) {
      throw new AlgaPayWireError({
        status: 400,
        code: 'validation_error',
        message: `If-Match revision header is required on ${operationLabel}.`,
        details: [{ field: 'If-Match', issue: 'Positive integer revision is required' }],
      });
    }
    if (req.active_attempt_id !== null) {
      throw new AlgaPayWireError({
        status: 409,
        code: 'active_collection_attempt',
        message: `Payment request ${req.request_id} has active collection attempt ${req.active_attempt_id}.`,
        currentState: this.presentPaymentRequest(req) as unknown as Record<string, unknown>,
      });
    }
    if (ifMatch !== req.revision) {
      throw new AlgaPayWireError({
        status: 409,
        code: 'revision_conflict',
        message: `If-Match revision ${ifMatch} does not match current revision ${req.revision}.`,
        currentState: this.presentPaymentRequest(req) as unknown as Record<string, unknown>,
      });
    }
  }

  patchPaymentRequest(
    auth: AuthContext,
    requestId: string,
    rawInput: unknown,
    ifMatch: number | null,
    idempotencyKey: string | undefined,
  ): { status: number; body: PaymentRequest } {
    const parsed = PatchPaymentRequestRequestSchema.safeParse(rawInput);
    if (!parsed.success) {
      throw this.validationError(parsed.error.issues);
    }
    const input: PatchPaymentRequestRequest = parsed.data;
    const scope = this.getScope(auth.connectionId);
    this.assertConnectionActive(scope);
    this.assertWriterGeneration(scope, auth);
    this.assertGrant(scope, 'payment_requests:write');
    this.assertMethodsAndCapabilities(scope, input);

    const req = scope.paymentRequests[requestId];
    if (!req) {
      throw new AlgaPayWireError({
        status: 404,
        code: 'not_found',
        message: `Payment request ${requestId} was not found.`,
      });
    }

    const operation = `PATCH /payment-requests/${requestId}`;
    return this.withIdempotency(scope, operation, idempotencyKey, { ifMatch, body: input }, 200, () => {
      this.assertPreconditionAndIdle(req, ifMatch, operation);
      if (req.state === 'paid' || req.state === 'withdrawn') {
        throw new AlgaPayWireError({
          status: 409,
          code: 'conflict',
          message: `Cannot amend payment request ${requestId} in terminal state "${req.state}".`,
          currentState: this.presentPaymentRequest(req) as unknown as Record<string, unknown>,
        });
      }

      if (input.amount !== undefined) {
        if (input.amount < req.amount_paid) {
          throw new AlgaPayWireError({
            status: 409,
            code: 'conflict',
            message: `Amended amount ${input.amount} cannot be less than already paid amount ${req.amount_paid}.`,
            currentState: this.presentPaymentRequest(req) as unknown as Record<string, unknown>,
          });
        }
        req.amount = input.amount;
        req.amount_remaining = req.amount - req.amount_paid;
      }
      if (input.display_reference !== undefined) req.display_reference = input.display_reference;
      if (input.due_date !== undefined) req.due_date = input.due_date;
      if (input.time_zone !== undefined) req.time_zone = input.time_zone;
      if (input.allowed_methods !== undefined) req.allowed_methods = [...input.allowed_methods];
      if (input.collection !== undefined) req.collection = { ...input.collection };
      if (input.authorization_reference !== undefined) req.authorization_reference = input.authorization_reference;
      if (input.delivery !== undefined) req.delivery = { ...input.delivery };
      if (input.summary !== undefined) req.summary = input.summary;
      if (input.contact !== undefined) req.contact = input.contact;
      if (input.pdf_transfer !== undefined) {
        req.pdf_transfer = input.pdf_transfer
          ? {
              sha256: input.pdf_transfer.sha256,
              content_type: input.pdf_transfer.content_type,
              byte_length: input.pdf_transfer.byte_length,
              filename: input.pdf_transfer.filename,
            }
          : null;
      }

      req.revision += 1;
      req.updated_at = this.nowIso();
      if (req.amount_remaining === 0) {
        req.state = 'paid';
      }

      const presented = this.presentPaymentRequest(req);
      this.emitEvent(scope, {
        type: 'payment_request.amended',
        external_reference: req.external_reference,
        request_id: req.request_id,
        revision: req.revision,
        payload: {
          request_id: req.request_id,
          external_reference: req.external_reference,
          revision: req.revision,
          state: presented.state,
          amount: req.amount,
          amount_remaining: req.amount_remaining,
          currency: req.currency,
          authority_until: req.collection.authority_until,
          reason: input.reason ?? null,
        },
      });
      return presented;
    });
  }

  renewPaymentRequest(
    auth: AuthContext,
    requestId: string,
    rawInput: unknown,
    ifMatch: number | null,
    idempotencyKey: string | undefined,
  ): { status: number; body: PaymentRequest } {
    const parsed = RenewPaymentRequestRequestSchema.safeParse(rawInput ?? {});
    if (!parsed.success) {
      throw this.validationError(parsed.error.issues);
    }
    const input: RenewPaymentRequestRequest = parsed.data;
    const scope = this.getScope(auth.connectionId);
    this.assertConnectionActive(scope);
    this.assertWriterGeneration(scope, auth);
    this.assertGrant(scope, 'payment_requests:write');

    const req = scope.paymentRequests[requestId];
    if (!req) {
      throw new AlgaPayWireError({
        status: 404,
        code: 'not_found',
        message: `Payment request ${requestId} was not found.`,
      });
    }

    const operation = `POST /payment-requests/${requestId}/renew`;
    return this.withIdempotency(scope, operation, idempotencyKey, { ifMatch, body: input }, 200, () => {
      this.assertPreconditionAndIdle(req, ifMatch, operation);
      if (req.state === 'paid' || req.state === 'withdrawn') {
        throw new AlgaPayWireError({
          status: 409,
          code: 'conflict',
          message: `Cannot renew authority for payment request ${requestId} in state "${req.state}".`,
          currentState: this.presentPaymentRequest(req) as unknown as Record<string, unknown>,
        });
      }

      const nowMs = this.now().getTime();
      const targetAuthority =
        input.authority_until ?? new Date(nowMs + ALGAPAY_DEFAULT_AUTHORITY_MS).toISOString();
      if (Date.parse(targetAuthority) <= nowMs) {
        throw new AlgaPayWireError({
          status: 422,
          code: 'validation_error',
          message: 'Renewed authority_until must be in the future.',
          details: [{ field: 'authority_until', issue: 'Must be strictly after current time' }],
        });
      }

      req.collection = {
        ...req.collection,
        authority_until: targetAuthority,
      };
      req.revision += 1;
      req.state = req.amount_paid > 0 ? 'partially_paid' : 'open';
      req.updated_at = this.nowIso();

      const presented = this.presentPaymentRequest(req);
      this.emitEvent(scope, {
        type: 'payment_request.authority_renewed',
        external_reference: req.external_reference,
        request_id: req.request_id,
        revision: req.revision,
        payload: {
          request_id: req.request_id,
          external_reference: req.external_reference,
          revision: req.revision,
          state: presented.state,
          amount: req.amount,
          amount_remaining: req.amount_remaining,
          currency: req.currency,
          authority_until: req.collection.authority_until,
          reason: input.reason ?? null,
        },
      });
      return presented;
    });
  }

  withdrawPaymentRequest(
    auth: AuthContext,
    requestId: string,
    rawInput: unknown,
    ifMatch: number | null,
    idempotencyKey: string | undefined,
  ): { status: number; body: PaymentRequest } {
    const parsed = WithdrawPaymentRequestRequestSchema.safeParse(rawInput);
    if (!parsed.success) {
      throw this.validationError(parsed.error.issues);
    }
    const input: WithdrawPaymentRequestRequest = parsed.data;
    const scope = this.getScope(auth.connectionId);
    this.assertConnectionActive(scope);
    this.assertWriterGeneration(scope, auth);
    this.assertGrant(scope, 'payment_requests:write');

    const req = scope.paymentRequests[requestId];
    if (!req) {
      throw new AlgaPayWireError({
        status: 404,
        code: 'not_found',
        message: `Payment request ${requestId} was not found.`,
      });
    }

    const operation = `POST /payment-requests/${requestId}/withdraw`;
    return this.withIdempotency(scope, operation, idempotencyKey, { ifMatch, body: input }, 200, () => {
      this.assertPreconditionAndIdle(req, ifMatch, operation);
      if (req.state === 'paid' || req.state === 'withdrawn') {
        throw new AlgaPayWireError({
          status: 409,
          code: 'conflict',
          message: `Cannot withdraw payment request ${requestId} in state "${req.state}".`,
          currentState: this.presentPaymentRequest(req) as unknown as Record<string, unknown>,
        });
      }

      const nowIso = this.nowIso();
      req.revision += 1;
      req.state = 'withdrawn';
      req.amount_remaining = 0;
      req.withdrawn_at = nowIso;
      req.updated_at = nowIso;

      const presented = this.presentPaymentRequest(req);
      this.emitEvent(scope, {
        type: 'payment_request.withdrawn',
        external_reference: req.external_reference,
        request_id: req.request_id,
        revision: req.revision,
        payload: {
          request_id: req.request_id,
          external_reference: req.external_reference,
          revision: req.revision,
          state: presented.state,
          amount: req.amount,
          amount_remaining: req.amount_remaining,
          currency: req.currency,
          authority_until: req.collection.authority_until,
          reason: input.reason,
        },
      });
      return presented;
    });
  }

  // ── Deliveries ───────────────────────────────────────────────────────────

  createDelivery(
    auth: AuthContext,
    requestId: string,
    rawInput: unknown,
    idempotencyKey: string | undefined,
  ): { status: number; body: DeliveryRecord } {
    const parsed = CreateDeliveryRequestSchema.safeParse(rawInput);
    if (!parsed.success) {
      throw this.validationError(parsed.error.issues);
    }
    const input: CreateDeliveryRequest = parsed.data;
    const scope = this.getScope(auth.connectionId);
    this.assertConnectionActive(scope);
    this.assertWriterGeneration(scope, auth);
    this.assertGrant(scope, 'deliveries:write');
    if (input.owner === 'algapay') {
      this.assertCapability(scope, 'delegated_delivery', 'owner');
    }

    const req = scope.paymentRequests[requestId];
    if (!req) {
      throw new AlgaPayWireError({
        status: 404,
        code: 'not_found',
        message: `Payment request ${requestId} was not found.`,
      });
    }

    const operation = `POST /payment-requests/${requestId}/deliveries`;
    return this.withIdempotency(scope, operation, idempotencyKey, input, 201, () => {
      const existingByRef = scope.deliveries[input.send_reference];
      if (existingByRef) {
        throw new AlgaPayWireError({
          status: 409,
          code: 'idempotency_conflict',
          message: `Delivery send_reference "${input.send_reference}" already exists.`,
          currentState: structuredClone(existingByRef) as unknown as Record<string, unknown>,
        });
      }

      const nowIso = this.nowIso();
      const occurredAt = input.occurred_at ?? nowIso;
      const initialStatus = input.status ?? 'sent';
      const delivery: DeliveryRecord = {
        delivery_id: this.nextId('deliv'),
        send_reference: input.send_reference,
        request_id: req.request_id,
        external_reference: req.external_reference,
        revision: req.revision,
        communication_type: input.communication_type,
        owner: input.owner,
        status: initialStatus,
        occurred_at: occurredAt,
        updated_at: nowIso,
        bounce_reason: input.bounce_reason ?? null,
        delay_reason: input.delay_reason ?? null,
      };
      scope.deliveries[input.send_reference] = delivery;

      if (input.communication_type === 'original') {
        req.delivery_status = {
          original: initialStatus,
          last_send_reference: delivery.send_reference,
          last_sent_at: occurredAt,
        };
      } else {
        req.delivery_status = {
          ...req.delivery_status,
          last_send_reference: delivery.send_reference,
          last_sent_at: occurredAt,
        };
      }
      req.updated_at = nowIso;

      if (
        initialStatus === 'sent' ||
        initialStatus === 'delivered' ||
        initialStatus === 'bounced' ||
        initialStatus === 'delayed'
      ) {
        const eventType =
          initialStatus === 'sent'
            ? 'delivery.sent'
            : initialStatus === 'delivered'
              ? 'delivery.delivered'
              : initialStatus === 'bounced'
                ? 'delivery.bounced'
                : 'delivery.delayed';
        this.emitEvent(scope, {
          type: eventType,
          external_reference: req.external_reference,
          request_id: req.request_id,
          revision: req.revision,
          payload: {
            delivery_id: delivery.delivery_id,
            send_reference: delivery.send_reference,
            request_id: req.request_id,
            communication_type: delivery.communication_type,
            owner: delivery.owner,
            status: initialStatus,
            ...(delivery.bounce_reason ? { bounce_reason: delivery.bounce_reason } : {}),
            ...(delivery.delay_reason ? { delay_reason: delivery.delay_reason } : {}),
          },
        });
      }
      return delivery;
    });
  }

  updateDeliveryStatus(
    auth: AuthContext,
    sendReference: string,
    rawInput: unknown,
    idempotencyKey: string | undefined,
  ): { status: number; body: DeliveryRecord } {
    const parsed = UpdateDeliveryStatusRequestSchema.safeParse(rawInput);
    if (!parsed.success) {
      throw this.validationError(parsed.error.issues);
    }
    const input: UpdateDeliveryStatusRequest = parsed.data;
    const scope = this.getScope(auth.connectionId);
    this.assertConnectionActive(scope);
    this.assertWriterGeneration(scope, auth);
    this.assertGrant(scope, 'deliveries:write');

    const existing = scope.deliveries[sendReference];
    if (!existing) {
      throw new AlgaPayWireError({
        status: 404,
        code: 'not_found',
        message: `Delivery ${sendReference} was not found.`,
      });
    }

    const operation = `PATCH /deliveries/${sendReference}`;
    return this.withIdempotency(scope, operation, idempotencyKey, input, 200, () => {
      const delivery = scope.deliveries[sendReference];
      const nowIso = input.occurred_at ?? this.nowIso();
      delivery.status = input.status;
      delivery.updated_at = nowIso;
      if (input.bounce_reason !== undefined) {
        delivery.bounce_reason = input.bounce_reason;
      } else if (input.status === 'delivered' || input.status === 'sent') {
        delivery.bounce_reason = null;
      }
      if (input.delay_reason !== undefined) {
        delivery.delay_reason = input.delay_reason;
      } else if (input.status === 'delivered' || input.status === 'sent') {
        delivery.delay_reason = null;
      }

      const req = scope.paymentRequests[delivery.request_id];
      if (req && delivery.communication_type === 'original') {
        req.delivery_status.original = input.status;
        req.updated_at = nowIso;
      }

      if (
        input.status === 'sent' ||
        input.status === 'delivered' ||
        input.status === 'bounced' ||
        input.status === 'delayed'
      ) {
        const eventType =
          input.status === 'sent'
            ? 'delivery.sent'
            : input.status === 'delivered'
              ? 'delivery.delivered'
              : input.status === 'bounced'
                ? 'delivery.bounced'
                : 'delivery.delayed';
        this.emitEvent(scope, {
          type: eventType,
          external_reference: delivery.external_reference,
          request_id: delivery.request_id,
          revision: delivery.revision,
          payload: {
            delivery_id: delivery.delivery_id,
            send_reference: delivery.send_reference,
            request_id: delivery.request_id,
            communication_type: delivery.communication_type,
            owner: delivery.owner,
            status: input.status,
            ...(delivery.bounce_reason ? { bounce_reason: delivery.bounce_reason } : {}),
            ...(delivery.delay_reason ? { delay_reason: delivery.delay_reason } : {}),
          },
        });
      }

      return structuredClone(delivery);
    });
  }

  getDelivery(auth: AuthContext, sendReference: string): DeliveryRecord {
    const scope = this.getScope(auth.connectionId);
    if (scope.connection.status !== 'revoked') {
      this.assertGrant(scope, 'deliveries:read');
    }
    const delivery = scope.deliveries[sendReference];
    if (!delivery) {
      throw new AlgaPayWireError({
        status: 404,
        code: 'not_found',
        message: `Delivery ${sendReference} was not found.`,
      });
    }
    return structuredClone(delivery);
  }

  emitDeliveryFeedback(params: {
    connectionId: string;
    sendReference: string;
    status: 'delivered' | 'bounced' | 'delayed';
    reason?: string;
  }): DeliveryRecord {
    const scope = this.getScope(params.connectionId);
    const delivery = scope.deliveries[params.sendReference];
    if (!delivery) {
      throw new AlgaPayWireError({
        status: 404,
        code: 'not_found',
        message: `Delivery ${params.sendReference} was not found.`,
      });
    }
    const nowIso = this.nowIso();
    delivery.status = params.status;
    delivery.updated_at = nowIso;
    if (params.status === 'bounced') {
      delivery.bounce_reason = params.reason ?? 'Delivery bounced';
    } else if (params.status === 'delayed') {
      delivery.delay_reason = params.reason ?? 'Delivery delayed';
    } else {
      delivery.bounce_reason = null;
      delivery.delay_reason = null;
    }
    const req = scope.paymentRequests[delivery.request_id];
    if (req && delivery.communication_type === 'original') {
      req.delivery_status.original = params.status;
      req.updated_at = nowIso;
    }

    const eventType =
      params.status === 'delivered'
        ? 'delivery.delivered'
        : params.status === 'bounced'
          ? 'delivery.bounced'
          : 'delivery.delayed';
    this.emitEvent(scope, {
      type: eventType,
      external_reference: delivery.external_reference,
      request_id: delivery.request_id,
      revision: delivery.revision,
      payload: {
        delivery_id: delivery.delivery_id,
        send_reference: delivery.send_reference,
        request_id: delivery.request_id,
        communication_type: delivery.communication_type,
        owner: delivery.owner,
        status: params.status,
        ...(params.status === 'bounced' && delivery.bounce_reason
          ? { bounce_reason: delivery.bounce_reason }
          : {}),
        ...(params.status === 'delayed' && delivery.delay_reason
          ? { delay_reason: delivery.delay_reason }
          : {}),
      },
    });
    return structuredClone(delivery);
  }

  // ── Guest Checkout & Automatic Confirmations ─────────────────────────────

  startGuestCheckout(params: {
    connectionId: string;
    requestId: string;
    method?: PaymentMethodType;
    amount?: number;
  }): { attempt: ActiveCheckoutAttempt; payment: Payment } {
    const scope = this.getScope(params.connectionId);
    this.assertConnectionActive(scope);
    const req = scope.paymentRequests[params.requestId];
    if (!req) {
      throw new AlgaPayWireError({
        status: 404,
        code: 'not_found',
        message: `Payment request ${params.requestId} was not found.`,
      });
    }
    if (req.active_attempt_id !== null) {
      throw new AlgaPayWireError({
        status: 409,
        code: 'active_collection_attempt',
        message: `Payment request ${req.request_id} already has active attempt ${req.active_attempt_id}.`,
        currentState: this.presentPaymentRequest(req) as unknown as Record<string, unknown>,
      });
    }
    if (req.state === 'paid' || req.state === 'withdrawn') {
      throw new AlgaPayWireError({
        status: 409,
        code: 'conflict',
        message: `Cannot start checkout on payment request in state "${req.state}".`,
        currentState: this.presentPaymentRequest(req) as unknown as Record<string, unknown>,
      });
    }
    if (this.now().getTime() > Date.parse(req.collection.authority_until)) {
      throw new AlgaPayWireError({
        status: 409,
        code: 'authority_expired',
        message: `Delegated collection authority expired at ${req.collection.authority_until}.`,
        currentState: this.presentPaymentRequest(req) as unknown as Record<string, unknown>,
      });
    }

    const method = params.method ?? req.allowed_methods[0];
    if (!req.allowed_methods.includes(method)) {
      throw new AlgaPayWireError({
        status: 422,
        code: 'validation_error',
        message: `Method "${method}" is not allowed on payment request ${req.request_id}.`,
      });
    }
    const amount = params.amount ?? req.amount_remaining;
    if (!Number.isInteger(amount) || amount <= 0 || amount > req.amount_remaining) {
      throw new AlgaPayWireError({
        status: 422,
        code: 'validation_error',
        message: `Checkout amount ${amount} must be between 1 and ${req.amount_remaining}.`,
      });
    }

    const nowIso = this.nowIso();
    const attemptId = this.nextId('att_guest');
    const paymentId = this.nextId('pay');
    const transactionId = this.nextId('txn');
    const allocationId = this.nextId('alloc');
    const feeAmount = feeForPayment(this.activeFeeSchedule(scope), method, amount);

    const payment: Payment = {
      payment_id: paymentId,
      transaction_id: transactionId,
      allocation_id: allocationId,
      request_id: req.request_id,
      external_reference: req.external_reference,
      customer_reference: req.customer_reference,
      revision: req.revision,
      status: 'processing',
      method,
      amount,
      fee_amount: feeAmount,
      net_amount: amount - feeAmount,
      currency: req.currency,
      attempt_id: attemptId,
      original_transaction_id: null,
      failure_code: null,
      failure_message: null,
      return_code: null,
      return_reason: null,
      created_at: nowIso,
      settled_at: null,
      updated_at: nowIso,
    };

    const attempt: ActiveCheckoutAttempt = {
      attempt_id: attemptId,
      connection_id: scope.connection.connection_id,
      request_id: req.request_id,
      kind: 'guest',
      method,
      amount,
      currency: req.currency,
      payment_id: paymentId,
      started_at: nowIso,
    };

    scope.payments[paymentId] = payment;
    scope.activeAttempts[attemptId] = attempt;
    req.active_attempt_id = attemptId;
    req.state = 'collection_pending';
    req.updated_at = nowIso;

    this.emitEvent(scope, {
      type: 'payment.processing',
      external_reference: req.external_reference,
      request_id: req.request_id,
      revision: req.revision,
      payload: {
        payment_id: payment.payment_id,
        transaction_id: payment.transaction_id,
        allocation_id: payment.allocation_id,
        attempt_id: attemptId,
        method: payment.method,
        amount: payment.amount,
        fee_amount: payment.fee_amount,
        net_amount: payment.net_amount,
        currency: payment.currency,
        original_transaction_id: null,
      },
    });

    return { attempt: structuredClone(attempt), payment: structuredClone(payment) };
  }

  /**
   * Completes an already in-flight collection attempt. Succeeds even after
   * authority_until has elapsed ("At expiry allow status reads and completion
   * of in-flight work only").
   */
  completeCollectionAttempt(params: {
    connectionId: string;
    attemptId: string;
  }): { payment: Payment; paymentRequest: PaymentRequest } {
    const scope = this.getScope(params.connectionId);
    const attempt = scope.activeAttempts[params.attemptId];
    if (!attempt) {
      throw new AlgaPayWireError({
        status: 404,
        code: 'not_found',
        message: `Active collection attempt ${params.attemptId} was not found.`,
      });
    }
    const req = scope.paymentRequests[attempt.request_id];
    const payment = attempt.payment_id ? scope.payments[attempt.payment_id] : undefined;
    if (!req || !payment) {
      throw new AlgaPayWireError({
        status: 404,
        code: 'not_found',
        message: `Payment or request for attempt ${params.attemptId} was not found.`,
      });
    }

    const nowIso = this.nowIso();
    payment.status = 'succeeded';
    payment.settled_at = nowIso;
    payment.updated_at = nowIso;

    req.amount_paid += payment.amount;
    req.amount_remaining = Math.max(0, req.amount - req.amount_paid);
    req.revision += 1;
    req.active_attempt_id = null;
    req.state = req.amount_remaining === 0 ? 'paid' : 'partially_paid';
    req.updated_at = nowIso;
    delete scope.activeAttempts[attempt.attempt_id];

    this.emitEvent(scope, {
      type: 'payment.succeeded',
      external_reference: req.external_reference,
      request_id: req.request_id,
      revision: req.revision,
      payload: {
        payment_id: payment.payment_id,
        transaction_id: payment.transaction_id,
        allocation_id: payment.allocation_id,
        attempt_id: attempt.attempt_id,
        method: payment.method,
        amount: payment.amount,
        fee_amount: payment.fee_amount,
        net_amount: payment.net_amount,
        currency: payment.currency,
        original_transaction_id: null,
      },
    });

    return {
      payment: structuredClone(payment),
      paymentRequest: this.presentPaymentRequest(req),
    };
  }

  failCollectionAttempt(params: {
    connectionId: string;
    attemptId: string;
    failureCode?: string;
    failureMessage?: string;
  }): { payment: Payment; paymentRequest: PaymentRequest } {
    const scope = this.getScope(params.connectionId);
    const attempt = scope.activeAttempts[params.attemptId];
    if (!attempt) {
      throw new AlgaPayWireError({
        status: 404,
        code: 'not_found',
        message: `Active collection attempt ${params.attemptId} was not found.`,
      });
    }
    const req = scope.paymentRequests[attempt.request_id];
    const payment = attempt.payment_id ? scope.payments[attempt.payment_id] : undefined;
    if (!req || !payment) {
      throw new AlgaPayWireError({
        status: 404,
        code: 'not_found',
        message: `Payment or request for attempt ${params.attemptId} was not found.`,
      });
    }

    const nowIso = this.nowIso();
    payment.status = 'failed';
    payment.fee_amount = 0;
    payment.net_amount = 0;
    payment.failure_code = params.failureCode ?? 'card_declined';
    payment.failure_message = params.failureMessage ?? 'Issuer declined transaction';
    payment.updated_at = nowIso;

    req.active_attempt_id = null;
    req.state = req.amount_paid > 0 ? 'partially_paid' : 'open';
    req.updated_at = nowIso;
    delete scope.activeAttempts[attempt.attempt_id];

    this.emitEvent(scope, {
      type: 'payment.failed',
      external_reference: req.external_reference,
      request_id: req.request_id,
      revision: req.revision,
      payload: {
        payment_id: payment.payment_id,
        transaction_id: payment.transaction_id,
        allocation_id: payment.allocation_id,
        attempt_id: attempt.attempt_id,
        method: payment.method,
        amount: payment.amount,
        fee_amount: 0,
        net_amount: 0,
        currency: payment.currency,
        original_transaction_id: null,
        failure_code: payment.failure_code,
        failure_message: payment.failure_message,
      },
    });

    return {
      payment: structuredClone(payment),
      paymentRequest: this.presentPaymentRequest(req),
    };
  }

  requestAutomaticConfirmation(params: {
    connectionId: string;
    requestId: string;
    revision?: number;
    amount?: number;
    deadlineMsFromNow?: number;
    authorizationReference?: string;
  }): PendingConfirmationAttempt {
    const scope = this.getScope(params.connectionId);
    this.assertConnectionActive(scope);
    const req = scope.paymentRequests[params.requestId];
    if (!req) {
      throw new AlgaPayWireError({
        status: 404,
        code: 'not_found',
        message: `Payment request ${params.requestId} was not found.`,
      });
    }
    if (req.active_attempt_id !== null) {
      throw new AlgaPayWireError({
        status: 409,
        code: 'active_collection_attempt',
        message: `Payment request ${req.request_id} already has active attempt ${req.active_attempt_id}.`,
        currentState: this.presentPaymentRequest(req) as unknown as Record<string, unknown>,
      });
    }

    const attemptId = this.nextId('att_auto');
    const deadlineMs = params.deadlineMsFromNow ?? ALGAPAY_DEFAULT_CONFIRMATION_DEADLINE_MS;
    const deadline = new Date(this.now().getTime() + deadlineMs).toISOString();
    const attempt: PendingConfirmationAttempt = {
      attempt_id: attemptId,
      connection_id: scope.connection.connection_id,
      request_id: req.request_id,
      external_reference: req.external_reference,
      revision: params.revision ?? req.revision,
      amount: params.amount ?? req.amount_remaining,
      currency: req.currency,
      deadline,
      authorization_reference:
        params.authorizationReference ?? req.authorization_reference ?? 'authz_default',
      status: 'pending',
      confirmation: null,
    };

    scope.confirmations[attemptId] = attempt;
    req.active_attempt_id = attemptId;
    req.state = 'collection_pending';
    req.updated_at = this.nowIso();

    this.emitEvent(scope, {
      type: 'collection.confirmation_requested',
      external_reference: req.external_reference,
      request_id: req.request_id,
      revision: attempt.revision,
      payload: {
        attempt_id: attempt.attempt_id,
        request_id: attempt.request_id,
        external_reference: attempt.external_reference,
        revision: attempt.revision,
        amount: attempt.amount,
        currency: attempt.currency,
        deadline: attempt.deadline,
        authorization_reference: attempt.authorization_reference,
      },
    });

    return structuredClone(attempt);
  }

  submitConfirmation(
    auth: AuthContext,
    rawInput: unknown,
    idempotencyKey: string | undefined,
  ): { status: number; body: ConfirmationResponse } {
    const parsed = CreateConfirmationRequestSchema.safeParse(rawInput);
    if (!parsed.success) {
      throw this.validationError(parsed.error.issues);
    }
    const input: CreateConfirmationRequest = parsed.data;
    const scope = this.getScope(auth.connectionId);
    this.assertConnectionActive(scope);
    this.assertWriterGeneration(scope, auth);
    this.assertGrant(scope, 'confirmations:write');

    return this.withIdempotency(scope, 'POST /confirmations', idempotencyKey, input, 200, () => {
      const attempt = scope.confirmations[input.attempt_id];
      if (!attempt) {
        throw new AlgaPayWireError({
          status: 404,
          code: 'not_found',
          message: `Confirmation attempt ${input.attempt_id} was not found.`,
        });
      }
      const req = scope.paymentRequests[attempt.request_id];
      if (!req) {
        throw new AlgaPayWireError({
          status: 404,
          code: 'not_found',
          message: `Payment request ${attempt.request_id} was not found.`,
        });
      }

      if (attempt.status !== 'pending') {
        throw new AlgaPayWireError({
          status: 409,
          code: 'confirmation_conflict',
          message: `Confirmation attempt ${attempt.attempt_id} is already in status "${attempt.status}".`,
          currentState: {
            attempt_id: attempt.attempt_id,
            request_id: attempt.request_id,
            status: attempt.status,
            expected_revision: req.revision,
          },
        });
      }

      const nowMs = this.now().getTime();
      const nowIso = this.nowIso();

      if (input.decision === 'defer') {
        attempt.status = 'deferred';
        if (req.active_attempt_id === attempt.attempt_id) {
          req.active_attempt_id = null;
          req.state = req.amount_paid > 0 ? 'partially_paid' : 'open';
          req.updated_at = nowIso;
        }
        const response: ConfirmationResponse = ConfirmationResponseSchema.parse({
          confirmation_id: this.nextId('conf'),
          attempt_id: attempt.attempt_id,
          request_id: attempt.request_id,
          amount: input.amount,
          currency: input.currency,
          revision: input.revision,
          decision: 'defer',
          reason: input.reason ?? 'Deferred by PSA',
          status: 'deferred',
          decided_at: nowIso,
        });
        attempt.confirmation = response;
        this.emitEvent(scope, {
          type: 'collection.confirmation_resolved',
          external_reference: req.external_reference,
          request_id: req.request_id,
          revision: req.revision,
          payload: {
            confirmation_id: response.confirmation_id,
            attempt_id: response.attempt_id,
            request_id: response.request_id,
            revision: response.revision,
            decision: response.decision,
            reason: response.reason,
            resolved_at: nowIso,
          },
        });
        return response;
      }

      // Approve path: enforce deadline, authority, authorization status, and exact binding to current request state.
      if (scope.authorizations[attempt.authorization_reference]?.status === 'revoked') {
        attempt.status = 'deferred';
        if (req.active_attempt_id === attempt.attempt_id) {
          req.active_attempt_id = null;
          req.state = req.amount_paid > 0 ? 'partially_paid' : 'open';
          req.updated_at = nowIso;
        }
        throw new AlgaPayWireError({
          status: 409,
          code: 'confirmation_conflict',
          message: `Authorization ${attempt.authorization_reference} has been revoked; automatic debit cannot proceed.`,
          currentState: {
            attempt_id: attempt.attempt_id,
            request_id: attempt.request_id,
            status: 'deferred',
            authorization_reference: attempt.authorization_reference,
            authorization_status: 'revoked',
          },
        });
      }

      if (nowMs > Date.parse(attempt.deadline)) {
        attempt.status = 'expired';
        if (req.active_attempt_id === attempt.attempt_id) {
          req.active_attempt_id = null;
          req.state = req.amount_paid > 0 ? 'partially_paid' : 'open';
          req.updated_at = nowIso;
        }
        throw new AlgaPayWireError({
          status: 409,
          code: 'confirmation_conflict',
          message: `Confirmation attempt ${attempt.attempt_id} expired at ${attempt.deadline}.`,
          currentState: {
            attempt_id: attempt.attempt_id,
            request_id: attempt.request_id,
            status: 'expired',
            deadline: attempt.deadline,
            expected_revision: req.revision,
          },
        });
      }

      if (nowMs > Date.parse(req.collection.authority_until)) {
        attempt.status = 'deferred';
        if (req.active_attempt_id === attempt.attempt_id) {
          req.active_attempt_id = null;
          req.state = 'expired';
          req.updated_at = nowIso;
        }
        throw new AlgaPayWireError({
          status: 409,
          code: 'authority_expired',
          message: `Collection authority expired at ${req.collection.authority_until}; automatic debit must be deferred.`,
          currentState: this.presentPaymentRequest(req) as unknown as Record<string, unknown>,
        });
      }

      if (
        input.request_id !== attempt.request_id ||
        input.revision !== attempt.revision ||
        input.revision !== req.revision ||
        input.amount !== attempt.amount ||
        input.amount !== req.amount_remaining ||
        input.currency !== attempt.currency ||
        input.currency !== req.currency
      ) {
        throw new AlgaPayWireError({
          status: 409,
          code: 'confirmation_conflict',
          message: 'Confirmation does not match current request revision, amount, or currency.',
          currentState: {
            attempt_id: attempt.attempt_id,
            request_id: req.request_id,
            expected_revision: req.revision,
            expected_amount: req.amount_remaining,
            expected_currency: req.currency,
            status: attempt.status,
          },
        });
      }

      attempt.status = 'accepted';
      const response: ConfirmationResponse = ConfirmationResponseSchema.parse({
        confirmation_id: this.nextId('conf'),
        attempt_id: attempt.attempt_id,
        request_id: attempt.request_id,
        amount: input.amount,
        currency: input.currency,
        revision: input.revision,
        decision: 'approve',
        reason: input.reason ?? null,
        status: 'accepted',
        decided_at: nowIso,
      });
      attempt.confirmation = response;

      // Move the approved automatic attempt into processing so completion/failure can resolve it.
      const paymentId = this.nextId('pay');
      const method: PaymentMethodType = req.allowed_methods.includes('ach_debit')
        ? 'ach_debit'
        : req.allowed_methods[0];
      const feeAmount = feeForPayment(this.activeFeeSchedule(scope), method, attempt.amount);
      const payment: Payment = {
        payment_id: paymentId,
        transaction_id: this.nextId('txn'),
        allocation_id: this.nextId('alloc'),
        request_id: req.request_id,
        external_reference: req.external_reference,
        customer_reference: req.customer_reference,
        revision: req.revision,
        status: 'processing',
        method,
        amount: attempt.amount,
        fee_amount: feeAmount,
        net_amount: attempt.amount - feeAmount,
        currency: req.currency,
        attempt_id: attempt.attempt_id,
        original_transaction_id: null,
        failure_code: null,
        failure_message: null,
        return_code: null,
        return_reason: null,
        created_at: nowIso,
        settled_at: null,
        updated_at: nowIso,
      };
      scope.payments[paymentId] = payment;
      scope.activeAttempts[attempt.attempt_id] = {
        attempt_id: attempt.attempt_id,
        connection_id: scope.connection.connection_id,
        request_id: req.request_id,
        kind: 'automatic',
        method,
        amount: attempt.amount,
        currency: req.currency,
        payment_id: paymentId,
        started_at: nowIso,
      };

      this.emitEvent(scope, {
        type: 'collection.confirmation_resolved',
        external_reference: req.external_reference,
        request_id: req.request_id,
        revision: req.revision,
        payload: {
          confirmation_id: response.confirmation_id,
          attempt_id: response.attempt_id,
          request_id: response.request_id,
          revision: response.revision,
          decision: response.decision,
          reason: response.reason,
          resolved_at: nowIso,
        },
      });
      this.emitEvent(scope, {
        type: 'payment.processing',
        external_reference: req.external_reference,
        request_id: req.request_id,
        revision: req.revision,
        payload: {
          payment_id: payment.payment_id,
          transaction_id: payment.transaction_id,
          allocation_id: payment.allocation_id,
          attempt_id: attempt.attempt_id,
          method: payment.method,
          amount: payment.amount,
          fee_amount: payment.fee_amount,
          net_amount: payment.net_amount,
          currency: payment.currency,
          original_transaction_id: null,
        },
      });

      return response;
    });
  }

  // ── Payments, Returns, Payouts, Refunds ──────────────────────────────────

  returnPayment(params: {
    connectionId: string;
    paymentId: string;
    returnCode?: string;
    returnReason?: string;
    returnFeeAmount?: number;
  }): { payment: Payment; reversal: SnapshotReversal } {
    const scope = this.getScope(params.connectionId);
    const payment = scope.payments[params.paymentId];
    if (!payment) {
      throw new AlgaPayWireError({
        status: 404,
        code: 'not_found',
        message: `Payment ${params.paymentId} was not found.`,
      });
    }
    if (payment.status !== 'succeeded' && payment.status !== 'partially_refunded') {
      throw new AlgaPayWireError({
        status: 409,
        code: 'conflict',
        message: `Payment ${payment.payment_id} cannot be returned from status "${payment.status}".`,
        currentState: structuredClone(payment) as unknown as Record<string, unknown>,
      });
    }

    const nowIso = this.nowIso();
    const returnCode = params.returnCode ?? 'R01';
    const returnReason = params.returnReason ?? 'Insufficient Funds';
    const returnFee = params.returnFeeAmount ?? this.activeFeeSchedule(scope).return_fee;
    const returnTxnId = this.nextId('txn_ret');
    const returnAllocId = this.nextId('alloc_ret');

    // Never overwrite original payment's amount or transaction_id — record return metadata + immutable reversal.
    payment.status = 'returned';
    payment.return_code = returnCode;
    payment.return_reason = returnReason;
    payment.updated_at = nowIso;

    const reversal: SnapshotReversal = {
      reversal_id: this.nextId('rev'),
      kind: 'return',
      transaction_id: returnTxnId,
      allocation_id: returnAllocId,
      original_transaction_id: payment.transaction_id,
      payment_id: payment.payment_id,
      request_id: payment.request_id,
      external_reference: payment.external_reference,
      amount: payment.amount,
      currency: payment.currency,
      reason: `${returnCode}: ${returnReason}`,
      status: 'returned',
      occurred_at: nowIso,
    };
    scope.reversals.push(reversal);

    const req = scope.paymentRequests[payment.request_id];
    if (req) {
      req.amount_paid = Math.max(0, req.amount_paid - payment.amount);
      req.amount_remaining = Math.min(req.amount, req.amount - req.amount_paid);
      req.revision += 1;
      req.state = req.amount_paid > 0 ? 'partially_paid' : 'open';
      req.updated_at = nowIso;
    }

    this.emitEvent(scope, {
      type: 'payment.returned',
      external_reference: payment.external_reference,
      request_id: payment.request_id,
      revision: req?.revision ?? payment.revision,
      payload: {
        payment_id: payment.payment_id,
        transaction_id: returnTxnId,
        allocation_id: returnAllocId,
        attempt_id: payment.attempt_id,
        method: payment.method,
        amount: payment.amount,
        fee_amount: returnFee,
        net_amount: -(payment.amount + returnFee),
        currency: payment.currency,
        original_transaction_id: payment.transaction_id,
        return_code: returnCode,
        return_reason: returnReason,
      },
    });

    return { payment: structuredClone(payment), reversal: structuredClone(reversal) };
  }

  emitPayout(params: {
    connectionId: string;
    paymentIds?: string[];
    status?: 'paid' | 'failed';
    failureReason?: string;
  }): Payout {
    const scope = this.getScope(params.connectionId);
    const settledPayments = Object.values(scope.payments).filter((p) => {
      if (params.paymentIds && params.paymentIds.length > 0) {
        return params.paymentIds.includes(p.payment_id);
      }
      return p.status === 'succeeded';
    });
    if (settledPayments.length === 0) {
      throw new AlgaPayWireError({
        status: 409,
        code: 'conflict',
        message: 'No matching payments available to include in payout.',
        currentState: { payment_count: Object.keys(scope.payments).length },
      });
    }

    const currency = settledPayments[0].currency;
    const grossAmount = settledPayments.reduce((sum, p) => sum + p.amount, 0);
    const feeAmount = settledPayments.reduce((sum, p) => sum + p.fee_amount, 0);
    const netAmount = grossAmount - feeAmount;
    const nowIso = this.nowIso();
    const status = params.status ?? 'paid';
    const payout: Payout = {
      payout_id: this.nextId('po'),
      status,
      currency,
      gross_amount: grossAmount,
      fee_amount: feeAmount,
      net_amount: netAmount,
      payment_ids: settledPayments.map((p) => p.payment_id),
      transaction_ids: settledPayments.map((p) => p.transaction_id),
      arrival_date: nowIso.slice(0, 10),
      created_at: nowIso,
      paid_at: status === 'paid' ? nowIso : null,
    };
    scope.payouts[payout.payout_id] = payout;

    this.emitEvent(scope, {
      type: status === 'paid' ? 'payout.paid' : 'payout.failed',
      external_reference: null,
      request_id: null,
      revision: null,
      payload: {
        payout_id: payout.payout_id,
        status: payout.status,
        currency: payout.currency,
        gross_amount: payout.gross_amount,
        fee_amount: payout.fee_amount,
        net_amount: payout.net_amount,
        payment_ids: payout.payment_ids,
        transaction_ids: payout.transaction_ids,
        arrival_date: payout.arrival_date,
        ...(status === 'failed' ? { failure_reason: params.failureReason ?? 'Destination bank rejected payout' } : {}),
      },
    });
    return structuredClone(payout);
  }

  listPayments(
    auth: AuthContext,
    params: { requestId?: string; externalReference?: string; pageToken?: string; limit?: number },
  ): ListPaymentsResponse {
    const scope = this.getScope(auth.connectionId);
    if (scope.connection.status !== 'revoked') {
      this.assertGrant(scope, 'payments:read');
    }
    const items = Object.values(scope.payments).filter((payment) => {
      if (params.requestId && payment.request_id !== params.requestId) return false;
      if (params.externalReference && payment.external_reference !== params.externalReference) return false;
      return true;
    });
    return this.paginateList(items, params.pageToken, params.limit);
  }

  getPayment(auth: AuthContext, paymentId: string): Payment {
    const scope = this.getScope(auth.connectionId);
    if (scope.connection.status !== 'revoked') {
      this.assertGrant(scope, 'payments:read');
    }
    const payment = scope.payments[paymentId];
    if (!payment) {
      throw new AlgaPayWireError({
        status: 404,
        code: 'not_found',
        message: `Payment ${paymentId} was not found.`,
      });
    }
    return structuredClone(payment);
  }

  listPayouts(auth: AuthContext, params: { pageToken?: string; limit?: number }): ListPayoutsResponse {
    const scope = this.getScope(auth.connectionId);
    if (scope.connection.status !== 'revoked') {
      this.assertGrant(scope, 'payouts:read');
    }
    return this.paginateList(Object.values(scope.payouts), params.pageToken, params.limit);
  }

  getPayout(auth: AuthContext, payoutId: string): Payout {
    const scope = this.getScope(auth.connectionId);
    if (scope.connection.status !== 'revoked') {
      this.assertGrant(scope, 'payouts:read');
    }
    const payout = scope.payouts[payoutId];
    if (!payout) {
      throw new AlgaPayWireError({
        status: 404,
        code: 'not_found',
        message: `Payout ${payoutId} was not found.`,
      });
    }
    return structuredClone(payout);
  }

  createRefund(
    auth: AuthContext,
    rawInput: unknown,
    idempotencyKey: string | undefined,
  ): { status: number; body: Refund } {
    const parsed = CreateRefundRequestSchema.safeParse(rawInput);
    if (!parsed.success) {
      throw this.validationError(parsed.error.issues);
    }
    const input: CreateRefundRequest = parsed.data;
    const scope = this.getScope(auth.connectionId);
    this.assertConnectionActive(scope);
    this.assertWriterGeneration(scope, auth);
    this.assertGrant(scope, 'refunds:write');
    this.assertCapability(scope, 'refunds', 'refunds');

    return this.withIdempotency(scope, 'POST /refunds', idempotencyKey, input, 201, () => {
      const payment = scope.payments[input.payment_id];
      if (!payment) {
        throw new AlgaPayWireError({
          status: 404,
          code: 'not_found',
          message: `Payment ${input.payment_id} was not found.`,
        });
      }
      if (payment.status !== 'succeeded' && payment.status !== 'partially_refunded') {
        throw new AlgaPayWireError({
          status: 409,
          code: 'conflict',
          message: `Payment ${payment.payment_id} cannot be refunded in status "${payment.status}".`,
          currentState: structuredClone(payment) as unknown as Record<string, unknown>,
        });
      }
      if (payment.currency !== input.currency) {
        throw new AlgaPayWireError({
          status: 422,
          code: 'validation_error',
          message: `Refund currency ${input.currency} does not match payment currency ${payment.currency}.`,
        });
      }
      const alreadyRefunded = Object.values(scope.refunds)
        .filter((r) => r.payment_id === payment.payment_id && r.status === 'succeeded')
        .reduce((sum, r) => sum + r.amount, 0);
      if (alreadyRefunded + input.amount > payment.amount) {
        throw new AlgaPayWireError({
          status: 409,
          code: 'conflict',
          message: `Refund amount ${input.amount} exceeds refundable balance ${payment.amount - alreadyRefunded}.`,
          currentState: {
            payment_id: payment.payment_id,
            payment_amount: payment.amount,
            already_refunded: alreadyRefunded,
          },
        });
      }

      const nowIso = this.nowIso();
      const refund: Refund = {
        refund_id: this.nextId('ref'),
        transaction_id: this.nextId('txn_ref'),
        allocation_id: this.nextId('alloc_ref'),
        payment_id: payment.payment_id,
        original_transaction_id: payment.transaction_id,
        request_id: payment.request_id,
        external_reference: payment.external_reference,
        amount: input.amount,
        currency: input.currency,
        reason: input.reason,
        status: 'succeeded',
        created_at: nowIso,
        settled_at: nowIso,
      };
      scope.refunds[refund.refund_id] = refund;

      // Never mutate prior payment's original amount or transaction_id.
      const totalRefunded = alreadyRefunded + refund.amount;
      payment.status = totalRefunded === payment.amount ? 'refunded' : 'partially_refunded';
      payment.updated_at = nowIso;

      scope.reversals.push({
        reversal_id: this.nextId('rev'),
        kind: 'refund',
        transaction_id: refund.transaction_id,
        allocation_id: refund.allocation_id,
        original_transaction_id: payment.transaction_id,
        payment_id: payment.payment_id,
        request_id: payment.request_id,
        external_reference: payment.external_reference,
        amount: refund.amount,
        currency: refund.currency,
        reason: refund.reason,
        status: refund.status,
        occurred_at: nowIso,
      });

      this.emitEvent(scope, {
        type: 'refund.succeeded',
        external_reference: refund.external_reference,
        request_id: refund.request_id,
        revision: payment.revision,
        payload: {
          refund_id: refund.refund_id,
          payment_id: refund.payment_id,
          transaction_id: refund.transaction_id,
          allocation_id: refund.allocation_id,
          original_transaction_id: refund.original_transaction_id,
          amount: refund.amount,
          currency: refund.currency,
          reason: refund.reason,
          status: refund.status,
        },
      });
      return refund;
    });
  }

  // ── Events & Snapshot ────────────────────────────────────────────────────

  expireEventCursor(connectionId: string, minValidSequence?: number): { minValidSequence: number } {
    const scope = this.getScope(connectionId);
    // Default floor is current eventSeq so any older cursor (< high_water_sequence)
    // answers 410 cursor_expired while resuming at snapshot.high_water_cursor succeeds.
    scope.minValidSequence = minValidSequence ?? Math.max(1, scope.eventSeq);
    return { minValidSequence: scope.minValidSequence };
  }

  emitUnknownSchemaVersionEvent(params: {
    connectionId: string;
    schemaVersion?: string;
    type?: string;
    requestId?: string | null;
    externalReference?: string | null;
  }): AlgaPayEventEnvelope {
    const scope = this.getScope(params.connectionId);
    return this.emitEvent(scope, {
      schema_version: params.schemaVersion ?? '2.0',
      type: params.type ?? 'payment.succeeded',
      external_reference: params.externalReference ?? 'demo-invoice',
      request_id: params.requestId ?? null,
      revision: 1,
      payload: {
        payment_id: this.nextId('pay_v2'),
        unrecognized_settlement_model: true,
      },
    } as unknown as Parameters<AlgaPayEmulatorCore['emitEvent']>[1]);
  }

  waitForEvents(connectionId: string, timeoutMs: number): Promise<void> {
    if (timeoutMs <= 0) return Promise.resolve();
    return new Promise((resolve) => {
      let waiters = this.eventWaiters.get(connectionId);
      if (!waiters) {
        waiters = new Set();
        this.eventWaiters.set(connectionId, waiters);
      }
      const timer = setTimeout(() => {
        waiters?.delete(onWake);
        resolve();
      }, timeoutMs);
      const onWake = () => {
        clearTimeout(timer);
        waiters?.delete(onWake);
        resolve();
      };
      waiters.add(onWake);
    });
  }

  listEvents(
    auth: AuthContext,
    params: { after?: string; limit?: number },
  ): ListEventsResponse {
    const scope = this.getScope(auth.connectionId);
    if (scope.connection.status !== 'revoked') {
      this.assertGrant(scope, 'events:read');
    }

    let afterSeq = 0;
    if (params.after !== undefined && params.after !== '') {
      const parsed = parseEventCursor(params.after);
      if (parsed === null) {
        throw new AlgaPayWireError({
          status: 400,
          code: 'validation_error',
          message: `Malformed event cursor "${params.after}".`,
        });
      }
      afterSeq = parsed;
      if (afterSeq < scope.minValidSequence) {
        throw new AlgaPayWireError({
          status: 410,
          code: 'cursor_expired',
          message: `Event cursor ${params.after} is outside retention window; recover via GET /v1/snapshot.`,
        });
      }
    } else if (scope.minValidSequence > 0) {
      throw new AlgaPayWireError({
        status: 410,
        code: 'cursor_expired',
        message: 'Initial event cursor has expired; recover via GET /v1/snapshot.',
      });
    }

    const limit = Math.min(200, Math.max(1, params.limit ?? 50));
    const matching = scope.events.filter((evt) => evt.sequence > afterSeq);
    let page = matching.slice(0, limit).map((evt) => structuredClone(evt));
    const hasMore = matching.length > limit;
    const lastSeq = page.length > 0 ? page[page.length - 1].sequence : afterSeq;

    const anomaly = this.consumeEventAnomaly();
    if (anomaly && page.length > 0) {
      if (anomaly.kind === 'gap') {
        if (page.length >= 2) {
          page = page.slice(1);
        } else {
          page = [{ ...page[0], sequence: page[0].sequence + 1 }];
        }
      } else if (anomaly.kind === 'reorder') {
        if (page.length >= 2) {
          page = [page[1], page[0], ...page.slice(2)];
        } else if (scope.events.length >= 2) {
          const earlier = structuredClone(scope.events[0]);
          page = [page[0], { ...earlier, event_id: `${earlier.event_id}_reordered` }];
        }
      } else if (anomaly.kind === 'duplicate') {
        page = [page[0], structuredClone(page[0]), ...page.slice(1)];
      }
    }

    return {
      data: page,
      next_cursor: formatEventCursor(lastSeq),
      has_more: hasMore,
    };
  }

  getSnapshotPage(
    auth: AuthContext,
    params: { pageToken?: string; limit?: number },
  ): SnapshotPageResponse {
    const scope = this.getScope(auth.connectionId);
    if (scope.connection.status !== 'revoked') {
      this.assertGrant(scope, 'snapshot:read');
    }
    const limit = Math.min(200, Math.max(1, params.limit ?? 50));

    let snapshot: FrozenSnapshot;
    let offset = 0;

    if (params.pageToken) {
      const match = /^([^:]+):offset:(\d+)$/.exec(params.pageToken);
      if (!match) {
        throw new AlgaPayWireError({
          status: 400,
          code: 'validation_error',
          message: `Malformed snapshot page_token "${params.pageToken}".`,
        });
      }
      const [, snapshotId, rawOffset] = match;
      const existing = scope.snapshots[snapshotId];
      if (!existing) {
        throw new AlgaPayWireError({
          status: 410,
          code: 'cursor_expired',
          message: `Snapshot ${snapshotId} is no longer available; restart GET /v1/snapshot.`,
        });
      }
      snapshot = existing;
      offset = Number.parseInt(rawOffset, 10);
    } else {
      const snapshotId = this.nextId('snap');
      const openRequests = Object.values(scope.paymentRequests)
        .map((req) => this.presentPaymentRequest(req))
        .filter((req) => req.state !== 'paid' && req.state !== 'withdrawn');
      const transactions = Object.values(scope.payments).map((p) => structuredClone(p));
      const reversals = scope.reversals.map((r) => structuredClone(r));

      const items: FrozenSnapshot['items'] = [
        ...openRequests.map((value) => ({ kind: 'open_payment_request' as const, value })),
        ...transactions.map((value) => ({ kind: 'transaction' as const, value })),
        ...reversals.map((value) => ({ kind: 'reversal' as const, value })),
      ];

      snapshot = {
        snapshot_id: snapshotId,
        connection_id: scope.connection.connection_id,
        generated_at: this.nowIso(),
        high_water_sequence: scope.eventSeq,
        high_water_cursor: formatEventCursor(scope.eventSeq),
        items,
      };
      scope.snapshots[snapshotId] = snapshot;
    }

    const slice = snapshot.items.slice(offset, offset + limit);
    const nextOffset = offset + slice.length;
    const hasMore = nextOffset < snapshot.items.length;

    return {
      snapshot_id: snapshot.snapshot_id,
      generated_at: snapshot.generated_at,
      high_water_cursor: snapshot.high_water_cursor,
      high_water_sequence: snapshot.high_water_sequence,
      open_payment_requests: slice
        .filter((item): item is { kind: 'open_payment_request'; value: PaymentRequest } => item.kind === 'open_payment_request')
        .map((item) => structuredClone(item.value)),
      transactions: slice
        .filter((item): item is { kind: 'transaction'; value: Payment } => item.kind === 'transaction')
        .map((item) => structuredClone(item.value)),
      reversals: slice
        .filter((item): item is { kind: 'reversal'; value: SnapshotReversal } => item.kind === 'reversal')
        .map((item) => structuredClone(item.value)),
      next_page_token: hasMore ? `${snapshot.snapshot_id}:offset:${nextOffset}` : null,
      has_more: hasMore,
    };
  }

  // ── Fault Controls ───────────────────────────────────────────────────────

  armLostResponse(fault: { operation: string; mode?: 'destroy' | '502'; remaining?: number }): void {
    this.lostResponseFaults.push({
      operation: fault.operation,
      mode: fault.mode ?? 'destroy',
      remaining: fault.remaining ?? 1,
    });
  }

  disarmLostResponse(): void {
    this.lostResponseFaults = [];
  }

  consumeLostResponse(operation: string): LostResponseFault | null {
    const index = this.lostResponseFaults.findIndex(
      (fault) => fault.remaining > 0 && matchesOperation(fault.operation, operation),
    );
    if (index === -1) return null;
    const fault = this.lostResponseFaults[index];
    fault.remaining -= 1;
    if (fault.remaining <= 0) {
      this.lostResponseFaults.splice(index, 1);
    }
    return { ...fault };
  }

  armOperationFault(fault: {
    operation: string;
    status: number;
    code?: AlgaPayErrorCode;
    message?: string;
    retryAfter?: string | number | null;
    currentState?: Record<string, unknown> | null;
    remaining?: number;
  }): void {
    this.operationFaults.push({
      operation: fault.operation,
      status: fault.status,
      code: fault.code ?? defaultErrorCodeForStatus(fault.status),
      message: fault.message ?? `Injected fault HTTP ${fault.status} on ${fault.operation}`,
      retryAfter: fault.retryAfter ?? null,
      currentState: fault.currentState ?? null,
      remaining: fault.remaining ?? 1,
    });
  }

  disarmOperationFaults(): void {
    this.operationFaults = [];
  }

  consumeOperationFault(operation: string): OperationFault | null {
    const index = this.operationFaults.findIndex(
      (fault) => fault.remaining > 0 && matchesOperation(fault.operation, operation),
    );
    if (index === -1) return null;
    const fault = this.operationFaults[index];
    fault.remaining -= 1;
    if (fault.remaining <= 0) {
      this.operationFaults.splice(index, 1);
    }
    return { ...fault };
  }

  armEventAnomaly(fault: { kind: 'gap' | 'reorder' | 'duplicate'; remaining?: number }): void {
    this.eventAnomalyFaults.push({
      kind: fault.kind,
      remaining: fault.remaining ?? 1,
    });
  }

  disarmEventAnomalies(): void {
    this.eventAnomalyFaults = [];
  }

  private consumeEventAnomaly(): EventAnomalyFault | null {
    const index = this.eventAnomalyFaults.findIndex((fault) => fault.remaining > 0);
    if (index === -1) return null;
    const fault = this.eventAnomalyFaults[index];
    fault.remaining -= 1;
    if (fault.remaining <= 0) {
      this.eventAnomalyFaults.splice(index, 1);
    }
    return { ...fault };
  }

  // ── Utilities ────────────────────────────────────────────────────────────

  private paginateList<T>(
    items: T[],
    pageToken: string | undefined,
    rawLimit: number | undefined,
  ): { data: T[]; next_page_token: string | null; has_more: boolean } {
    const limit = Math.min(200, Math.max(1, rawLimit ?? 50));
    let offset = 0;
    if (pageToken) {
      const match = /^offset:(\d+)$/.exec(pageToken);
      if (!match) {
        throw new AlgaPayWireError({
          status: 400,
          code: 'validation_error',
          message: `Malformed page_token "${pageToken}".`,
        });
      }
      offset = Number.parseInt(match[1], 10);
    }
    const slice = items.slice(offset, offset + limit).map((item) => structuredClone(item));
    const nextOffset = offset + slice.length;
    const hasMore = nextOffset < items.length;
    return {
      data: slice,
      next_page_token: hasMore ? `offset:${nextOffset}` : null,
      has_more: hasMore,
    };
  }

  private validationError(issues: Array<{ path: PropertyKey[]; message: string; code: string }>): AlgaPayWireError {
    return new AlgaPayWireError({
      status: 422,
      code: 'validation_error',
      message: issues.map((issue) => `${issue.path.join('.') || 'body'}: ${issue.message}`).join('; '),
      details: issues.map((issue) => ({
        field: issue.path.length > 0 ? issue.path.map(String).join('.') : undefined,
        issue: issue.message,
        code: issue.code,
      })),
    });
  }
}
