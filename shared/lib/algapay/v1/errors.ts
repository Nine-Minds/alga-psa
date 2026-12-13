import type { AlgaPayErrorCode, AlgaPayErrorDetail } from './schemas';

const SENSITIVE_PATTERNS: readonly RegExp[] = [
  /Bearer\s+[A-Za-z0-9._~+/-]+=*/gi,
  /\bap_(?:live|sandbox)_[A-Za-z0-9_-]{6,}\b/g,
  /\bap_rt_(?:live|sandbox)_[A-Za-z0-9_-]{6,}\b/g,
  /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g,
];

/**
 * Strip bearer tokens, AlgaPay credentials, and email addresses from error
 * messages before surfacing them to callers or logs.
 */
export function sanitizeAlgaPayErrorMessage(raw: string): string {
  let cleaned = raw;
  for (const pattern of SENSITIVE_PATTERNS) {
    cleaned = cleaned.replace(pattern, '[REDACTED]');
  }
  return cleaned;
}

export interface AlgaPayErrorInit {
  status: number;
  code: AlgaPayErrorCode | 'configuration_error' | 'transport_error';
  message: string;
  retryable: boolean;
  requestId?: string;
  details?: AlgaPayErrorDetail[];
  cause?: unknown;
}

export class AlgaPayError extends Error {
  readonly status: number;
  readonly code: AlgaPayErrorCode | 'configuration_error' | 'transport_error';
  readonly retryable: boolean;
  readonly requestId?: string;
  readonly details?: AlgaPayErrorDetail[];

  constructor(init: AlgaPayErrorInit) {
    super(sanitizeAlgaPayErrorMessage(init.message), init.cause !== undefined ? { cause: init.cause } : undefined);
    this.name = 'AlgaPayError';
    this.status = init.status;
    this.code = init.code;
    this.retryable = init.retryable;
    this.requestId = init.requestId;
    this.details = init.details;
  }
}

export class AlgaPayConfigurationError extends AlgaPayError {
  constructor(message: string) {
    super({
      status: 0,
      code: 'configuration_error',
      message,
      retryable: false,
    });
    this.name = 'AlgaPayConfigurationError';
  }
}

export class AlgaPayValidationError extends AlgaPayError {
  constructor(init: {
    status: 400 | 422;
    code?: AlgaPayErrorCode;
    message: string;
    requestId?: string;
    details?: AlgaPayErrorDetail[];
  }) {
    super({
      status: init.status,
      code: init.code ?? 'validation_error',
      message: init.message,
      retryable: false,
      requestId: init.requestId,
      details: init.details,
    });
    this.name = 'AlgaPayValidationError';
  }
}

export class AlgaPayAuthError extends AlgaPayError {
  constructor(init: {
    status: 401 | 403;
    code: AlgaPayErrorCode;
    message: string;
    requestId?: string;
    details?: AlgaPayErrorDetail[];
  }) {
    super({
      status: init.status,
      code: init.code,
      message: init.message,
      retryable: false,
      requestId: init.requestId,
      details: init.details,
    });
    this.name = 'AlgaPayAuthError';
  }
}

export class AlgaPayNotFoundError extends AlgaPayError {
  constructor(init: { message: string; requestId?: string; details?: AlgaPayErrorDetail[] }) {
    super({
      status: 404,
      code: 'not_found',
      message: init.message,
      retryable: false,
      requestId: init.requestId,
      details: init.details,
    });
    this.name = 'AlgaPayNotFoundError';
  }
}

export class AlgaPayConflictError extends AlgaPayError {
  readonly currentState: Record<string, unknown> | undefined;

  constructor(init: {
    code: AlgaPayErrorCode;
    message: string;
    currentState?: Record<string, unknown>;
    requestId?: string;
    details?: AlgaPayErrorDetail[];
  }) {
    super({
      status: 409,
      code: init.code,
      message: init.message,
      retryable: false,
      requestId: init.requestId,
      details: init.details,
    });
    this.name = 'AlgaPayConflictError';
    this.currentState = init.currentState;
  }
}

export class AlgaPayCursorExpiredError extends AlgaPayError {
  constructor(init: {
    code?: AlgaPayErrorCode;
    message: string;
    requestId?: string;
    details?: AlgaPayErrorDetail[];
  }) {
    super({
      status: 410,
      code: init.code ?? 'cursor_expired',
      message: init.message,
      retryable: false,
      requestId: init.requestId,
      details: init.details,
    });
    this.name = 'AlgaPayCursorExpiredError';
  }
}

export class AlgaPayRateLimitError extends AlgaPayError {
  readonly retryAfterMs: number | null;

  constructor(init: {
    message: string;
    retryAfterMs: number | null;
    requestId?: string;
    details?: AlgaPayErrorDetail[];
  }) {
    super({
      status: 429,
      code: 'rate_limited',
      message: init.message,
      retryable: true,
      requestId: init.requestId,
      details: init.details,
    });
    this.name = 'AlgaPayRateLimitError';
    this.retryAfterMs = init.retryAfterMs;
  }
}

export class AlgaPayServerError extends AlgaPayError {
  constructor(init: {
    status: number;
    code: AlgaPayErrorCode;
    message: string;
    requestId?: string;
    details?: AlgaPayErrorDetail[];
  }) {
    super({
      status: init.status,
      code: init.code,
      message: init.message,
      retryable: true,
      requestId: init.requestId,
      details: init.details,
    });
    this.name = 'AlgaPayServerError';
  }
}

export class AlgaPayTransportError extends AlgaPayError {
  readonly timedOut: boolean;

  constructor(init: { message: string; timedOut?: boolean; cause?: unknown }) {
    super({
      status: 0,
      code: 'transport_error',
      message: init.message,
      retryable: true,
      cause: init.cause,
    });
    this.name = 'AlgaPayTransportError';
    this.timedOut = init.timedOut ?? false;
  }
}
