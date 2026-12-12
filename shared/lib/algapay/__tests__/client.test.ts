import { describe, expect, it } from 'vitest';
import {
  ALGAPAY_HEADERS,
  ALGAPAY_V1_FIXTURES,
  AlgaPayAuthError,
  AlgaPayClient,
  AlgaPayConfigurationError,
  AlgaPayConflictError,
  AlgaPayCursorExpiredError,
  AlgaPayNotFoundError,
  AlgaPayRateLimitError,
  AlgaPayServerError,
  AlgaPayTransportError,
  AlgaPayValidationError,
  evaluateEventBatch,
  parseRetryAfterMs,
  sanitizeAlgaPayErrorMessage,
} from '../index';

function jsonResponse(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', ...headers },
  });
}

describe('AlgaPayClient configuration and environment isolation', () => {
  it('rejects live/sandbox URL and credential mismatches immediately', () => {
    expect(
      () => new AlgaPayClient({ environment: 'live', baseUrl: 'http://api.algapay.com/v1' }),
    ).toThrow(AlgaPayConfigurationError);

    expect(
      () => new AlgaPayClient({ environment: 'live', baseUrl: 'https://sandbox.api.algapay.com/v1' }),
    ).toThrow(AlgaPayConfigurationError);

    expect(
      () => new AlgaPayClient({ environment: 'live', baseUrl: 'https://localhost:4130/v1' }),
    ).toThrow(AlgaPayConfigurationError);

    expect(
      () => new AlgaPayClient({ environment: 'sandbox', baseUrl: 'https://api.algapay.com/v1' }),
    ).toThrow(AlgaPayConfigurationError);

    expect(
      () =>
        new AlgaPayClient({
          environment: 'live',
          baseUrl: 'https://api.algapay.com/v1',
          accessToken: 'ap_sandbox_tok_wrong',
        }),
    ).toThrow(AlgaPayConfigurationError);

    expect(
      () =>
        new AlgaPayClient({
          environment: 'sandbox',
          baseUrl: 'http://127.0.0.1:4130/v1',
          accessToken: 'ap_live_tok_wrong',
        }),
    ).toThrow(AlgaPayConfigurationError);
  });

  it('rejects response whose environment disagrees with client environment', async () => {
    const client = new AlgaPayClient({
      environment: 'sandbox',
      baseUrl: 'http://127.0.0.1:4130/v1',
      accessToken: 'ap_sandbox_tok_123456',
      fetch: async () =>
        jsonResponse(200, {
          ...ALGAPAY_V1_FIXTURES.connections.currentResponse,
          environment: 'live',
        }),
    });

    await expect(client.getCurrentConnection()).rejects.toThrow(AlgaPayConfigurationError);
  });

  it('redacts bearer tokens, AlgaPay credentials, and emails from error messages', () => {
    const cleaned = sanitizeAlgaPayErrorMessage(
      'Failed for ap@acme-clinic.example with Bearer secret.jwt.token and ap_live_abc123456789',
    );
    expect(cleaned).not.toContain('ap@acme-clinic.example');
    expect(cleaned).not.toContain('secret.jwt.token');
    expect(cleaned).not.toContain('ap_live_abc123456789');
  });
});

describe('AlgaPayClient retries, Retry-After, and Idempotency-Key stability', () => {
  it('parses delta-seconds and HTTP-date Retry-After headers deterministically', () => {
    const now = Date.parse('2027-01-01T12:00:00Z');
    expect(parseRetryAfterMs('3', now)).toBe(3000);
    expect(parseRetryAfterMs('Fri, 01 Jan 2027 12:00:05 GMT', now)).toBe(5000);
    expect(parseRetryAfterMs('Thu, 31 Dec 2026 12:00:00 GMT', now)).toBe(0);
    expect(parseRetryAfterMs('not-a-date', now)).toBeNull();
  });

  it('retries 429 (delta-seconds + HTTP-date) and 5xx while preserving Idempotency-Key', async () => {
    const sleeps: number[] = [];
    const seenKeys: Array<string | null> = [];
    let attempt = 0;

    const client = new AlgaPayClient({
      environment: 'sandbox',
      baseUrl: 'http://127.0.0.1:4130/v1',
      accessToken: 'ap_sandbox_tok_123456',
      clock: () => new Date('2027-01-01T12:00:00Z'),
      sleep: async (ms) => {
        sleeps.push(ms);
      },
      rng: () => 0.5,
      retry: {
        maxAttempts: 4,
        initialDelayMs: 100,
        maxDelayMs: 10_000,
        maxTotalRetryDelayMs: 20_000,
      },
      fetch: async (_url, init) => {
        attempt += 1;
        const headers = new Headers(init?.headers);
        seenKeys.push(headers.get(ALGAPAY_HEADERS.idempotencyKey));
        if (attempt === 1) {
          return jsonResponse(
            429,
            ALGAPAY_V1_FIXTURES.errors.rateLimited429DeltaSeconds.body,
            ALGAPAY_V1_FIXTURES.errors.rateLimited429DeltaSeconds.headers,
          );
        }
        if (attempt === 2) {
          return jsonResponse(
            429,
            ALGAPAY_V1_FIXTURES.errors.rateLimited429HttpDate.body,
            ALGAPAY_V1_FIXTURES.errors.rateLimited429HttpDate.headers,
          );
        }
        if (attempt === 3) {
          return jsonResponse(502, ALGAPAY_V1_FIXTURES.errors.badGateway502.body);
        }
        return jsonResponse(201, ALGAPAY_V1_FIXTURES.paymentRequests.createSandboxInvoiceResponse);
      },
    });

    const result = await client.createPaymentRequest(
      ALGAPAY_V1_FIXTURES.paymentRequests.createSandboxInvoiceRequest,
    );

    expect(result.request_id).toBe('pr_sandbox_demo_001');
    expect(attempt).toBe(4);
    // Every retry reused the exact same auto-generated Idempotency-Key.
    expect(seenKeys[0]).toBeTruthy();
    expect(new Set(seenKeys).size).toBe(1);
    // Sleeps: 2000ms (delta), 5000ms (HTTP-date), then exponential backoff for attempt 3 (100 * 2^2 * 0.75 = 300ms).
    expect(sleeps).toEqual([2000, 5000, 300]);
  });

  it('never retries 400, 401, 403, 404, 409, 410, or 422 and throws typed errors', async () => {
    const cases = [
      { fixture: ALGAPAY_V1_FIXTURES.errors.badRequest400, ctor: AlgaPayValidationError },
      { fixture: ALGAPAY_V1_FIXTURES.errors.validation422, ctor: AlgaPayValidationError },
      { fixture: ALGAPAY_V1_FIXTURES.errors.unauthorized401InvalidCredentials, ctor: AlgaPayAuthError },
      { fixture: ALGAPAY_V1_FIXTURES.errors.forbidden403StaleWriterGeneration, ctor: AlgaPayAuthError },
      { fixture: ALGAPAY_V1_FIXTURES.errors.notFound404, ctor: AlgaPayNotFoundError },
      { fixture: ALGAPAY_V1_FIXTURES.errors.conflict409StaleRevision, ctor: AlgaPayConflictError },
      { fixture: ALGAPAY_V1_FIXTURES.errors.gone410CursorExpired, ctor: AlgaPayCursorExpiredError },
    ];

    for (const testCase of cases) {
      let calls = 0;
      const client = new AlgaPayClient({
        environment: 'sandbox',
        baseUrl: 'http://127.0.0.1:4130/v1',
        accessToken: 'ap_sandbox_tok_123456',
        sleep: async () => {},
        fetch: async () => {
          calls += 1;
          return jsonResponse(testCase.fixture.status, testCase.fixture.body, testCase.fixture.headers);
        },
      });

      let caught: unknown;
      try {
        await client.getCurrentConnection();
      } catch (err) {
        caught = err;
      }

      expect(calls).toBe(1);
      expect(caught).toBeInstanceOf(testCase.ctor);
      if (caught instanceof AlgaPayConflictError) {
        expect(caught.currentState).toEqual(testCase.fixture.body.error.current_state);
      }
    }
  });

  it('exhausts retries on transport errors, 429, and 5xx and surfaces typed errors', async () => {
    let transportCalls = 0;
    const transportClient = new AlgaPayClient({
      environment: 'sandbox',
      baseUrl: 'http://127.0.0.1:4130/v1',
      accessToken: 'ap_sandbox_tok_123456',
      sleep: async () => {},
      retry: { maxAttempts: 3, initialDelayMs: 10 },
      fetch: async () => {
        transportCalls += 1;
        throw new TypeError('socket hang up');
      },
    });
    await expect(transportClient.getCurrentConnection()).rejects.toBeInstanceOf(AlgaPayTransportError);
    expect(transportCalls).toBe(3);

    let rateCalls = 0;
    const rateClient = new AlgaPayClient({
      environment: 'sandbox',
      baseUrl: 'http://127.0.0.1:4130/v1',
      accessToken: 'ap_sandbox_tok_123456',
      sleep: async () => {},
      retry: { maxAttempts: 2, initialDelayMs: 10 },
      fetch: async () => {
        rateCalls += 1;
        return jsonResponse(
          429,
          ALGAPAY_V1_FIXTURES.errors.rateLimited429DeltaSeconds.body,
          ALGAPAY_V1_FIXTURES.errors.rateLimited429DeltaSeconds.headers,
        );
      },
    });
    await expect(rateClient.getCurrentConnection()).rejects.toBeInstanceOf(AlgaPayRateLimitError);
    expect(rateCalls).toBe(2);

    let serverCalls = 0;
    const serverClient = new AlgaPayClient({
      environment: 'sandbox',
      baseUrl: 'http://127.0.0.1:4130/v1',
      accessToken: 'ap_sandbox_tok_123456',
      sleep: async () => {},
      retry: { maxAttempts: 2, initialDelayMs: 10 },
      fetch: async () => {
        serverCalls += 1;
        return jsonResponse(503, ALGAPAY_V1_FIXTURES.errors.serviceUnavailable503.body);
      },
    });
    await expect(serverClient.getCurrentConnection()).rejects.toBeInstanceOf(AlgaPayServerError);
    expect(serverCalls).toBe(2);
  });
});

describe('evaluateEventBatch', () => {
  const evt1 = ALGAPAY_V1_FIXTURES.events.listResponse.data[0];
  const evt2 = ALGAPAY_V1_FIXTURES.events.listResponse.data[1];

  it('accepts contiguous sequences and skips duplicate event_ids safely', () => {
    const result = evaluateEventBatch([evt1, evt1, evt2], {
      lastSequence: 0,
      seenEventIds: new Set(),
    });
    expect(result.action).toBe('continue');
    expect(result.accepted.map((e) => e.event_id)).toEqual([evt1.event_id, evt2.event_id]);
    expect(result.duplicates.map((e) => e.event_id)).toEqual([evt1.event_id]);
    expect(result.lastAcceptedSequence).toBe(2);
    expect(result.nextCursor).toBe('evt_seq_2');
  });

  it('detects sequence gaps and stops advancing cursor for snapshot repair', () => {
    const gapEvent = { ...evt2, event_id: 'evt_seq_4', sequence: 4 };
    const result = evaluateEventBatch([evt1, gapEvent], {
      lastSequence: 0,
      seenEventIds: new Set(),
    });
    expect(result.action).toBe('stop_and_snapshot_repair');
    expect(result.accepted).toHaveLength(1);
    expect(result.lastAcceptedSequence).toBe(1);
    expect(result.anomalies).toEqual([
      {
        kind: 'sequence_gap',
        event: gapEvent,
        expectedSequence: 2,
        actualSequence: 4,
      },
    ]);
  });

  it('detects out-of-order sequences with unseen event_id', () => {
    const outOfOrder = { ...evt1, event_id: 'evt_out_of_order', sequence: 1 };
    const result = evaluateEventBatch([outOfOrder], {
      lastSequence: 2,
      seenEventIds: new Set([evt1.event_id, evt2.event_id]),
    });
    expect(result.action).toBe('stop_and_snapshot_repair');
    expect(result.anomalies[0].kind).toBe('out_of_order');
  });

  it('detects unknown financial schema_version and triggers snapshot repair', () => {
    const unknown = {
      ...ALGAPAY_V1_FIXTURES.events.unknownFinancialSchemaVersion,
      sequence: 2,
    };
    const result = evaluateEventBatch([evt1, unknown], {
      lastSequence: 0,
      seenEventIds: new Set(),
    });
    expect(result.action).toBe('stop_and_snapshot_repair');
    expect(result.accepted).toHaveLength(1);
    expect(result.anomalies).toEqual([
      {
        kind: 'unknown_financial_schema_version',
        event: unknown,
        schemaVersion: '2.0',
      },
    ]);
  });
});
