import express from 'express';
import type { NextFunction, Request, Response, Router } from 'express';
import { route } from '@alga-psa/emulator-host';
import { ALGAPAY_HEADERS, parseIfMatchRevision } from '@alga-psa/shared/lib/algapay';
import { ALGAPAY_API_PREFIX, AlgaPayWireError } from './core';
import type { AlgaPayEmulatorCore, AuthContext } from './core';
import { wireHostedOnboarding } from './hostedOnboarding';

function headerStr(req: Request, name: string): string | undefined {
  const value = req.headers[name.toLowerCase()];
  if (Array.isArray(value)) return value[0];
  return typeof value === 'string' ? value : undefined;
}

function queryStr(req: Request, name: string): string | undefined {
  const raw = req.query[name];
  if (typeof raw === 'string' && raw !== '') return raw;
  return undefined;
}

function queryInt(req: Request, name: string): number | undefined {
  const raw = queryStr(req, name);
  if (raw === undefined) return undefined;
  if (!/^\d+$/.test(raw)) {
    throw new AlgaPayWireError({
      status: 400,
      code: 'validation_error',
      message: `Query parameter "${name}" must be a non-negative integer.`,
    });
  }
  return Number.parseInt(raw, 10);
}

interface AuthedRequest extends Request {
  algaPayAuth?: AuthContext;
}

function requireAuth(req: AuthedRequest): AuthContext {
  if (!req.algaPayAuth) {
    throw new AlgaPayWireError({
      status: 401,
      code: 'invalid_credentials',
      message: 'Authentication required.',
    });
  }
  return req.algaPayAuth;
}

export function wire(router: Router, core: AlgaPayEmulatorCore): void {
  wireHostedOnboarding(router, core);
  router.use(express.json({ limit: '5mb' }));

  const api = express.Router();
  router.use(ALGAPAY_API_PREFIX, api);

  api.use((req, _res, next) => {
    try {
      core.checkEnvironmentHeader(headerStr(req, ALGAPAY_HEADERS.environment));
      next();
    } catch (error) {
      next(error);
    }
  });

  const operation = (name: string) => (_req: Request, _res: Response, next: NextFunction) => {
    const fault = core.consumeOperationFault(name);
    if (!fault) return next();
    const headers: Record<string, string> = {};
    let retryAfterSeconds: number | undefined;
    if (fault.retryAfter !== undefined && fault.retryAfter !== null) {
      headers[ALGAPAY_HEADERS.retryAfter] = String(fault.retryAfter);
      if (typeof fault.retryAfter === 'number') {
        retryAfterSeconds = fault.retryAfter;
      }
    }
    next(
      new AlgaPayWireError({
        status: fault.status,
        code: fault.code,
        message: fault.message,
        headers,
        retryAfterSeconds,
        currentState: fault.currentState ?? undefined,
      }),
    );
  };

  const sendOrLoseResponse = (operationName: string, res: Response, status: number, payload: unknown): void => {
    const lost = core.consumeLostResponse(operationName);
    if (lost) {
      if (lost.mode === '502') {
        const err = new AlgaPayWireError({
          status: 502,
          code: 'bad_gateway',
          message: `Simulated lost response (502) after committing ${operationName}.`,
        });
        res.status(err.status).json(err.toEnvelope());
        return;
      }
      // Server state is already committed; abruptly drop the TCP connection so
      // the caller experiences an ambiguous write failure.
      res.socket?.destroy();
      return;
    }
    res.status(status).json(payload);
  };

  // ── Unauthenticated Onboarding & Token Refresh Routes ────────────────────

  api.post('/connections', operation('POST /connections'), route((req, res) => {
    const result = core.createConnection(req.body);
    sendOrLoseResponse('POST /connections', res, 201, result);
  }));

  api.post('/connections/exchange', operation('POST /connections/exchange'), route((req, res) => {
    const result = core.exchangeConnection(req.body);
    sendOrLoseResponse('POST /connections/exchange', res, 200, result);
  }));

  api.post(
    '/connections/credentials/refresh',
    operation('POST /connections/credentials/refresh'),
    route((req, res) => {
      const result = core.refreshCredentials(req.body);
      sendOrLoseResponse('POST /connections/credentials/refresh', res, 200, result);
    }),
  );

  // ── Authenticated Connection-Scoped Routes ───────────────────────────────

  api.use((req: AuthedRequest, _res, next) => {
    try {
      req.algaPayAuth = core.authenticate(
        headerStr(req, ALGAPAY_HEADERS.authorization),
        headerStr(req, ALGAPAY_HEADERS.writerGeneration),
      );
      next();
    } catch (error) {
      next(error);
    }
  });

  api.get('/connections/current', operation('GET /connections/current'), route((req: AuthedRequest, res) => {
    res.status(200).json(core.getCurrentConnection(requireAuth(req)));
  }));

  api.post(
    '/connections/current/revoke',
    operation('POST /connections/current/revoke'),
    route((req: AuthedRequest, res) => {
      const result = core.revokeConnection(
        requireAuth(req),
        req.body,
        headerStr(req, ALGAPAY_HEADERS.idempotencyKey),
      );
      sendOrLoseResponse('POST /connections/current/revoke', res, result.status, core.applyRevokeAnomaly(result.body));
    }),
  );

  api.post(
    '/connections/current/reauthorize',
    operation('POST /connections/current/reauthorize'),
    route((req: AuthedRequest, res) => {
      const result = core.reauthorizeConnection(
        requireAuth(req),
        req.body,
        headerStr(req, ALGAPAY_HEADERS.idempotencyKey),
      );
      sendOrLoseResponse('POST /connections/current/reauthorize', res, result.status, result.body);
    }),
  );

  // ── Customers ────────────────────────────────────────────────────────────

  api.post('/customers', operation('POST /customers'), route((req: AuthedRequest, res) => {
    const result = core.upsertCustomer(
      requireAuth(req),
      req.body,
      headerStr(req, ALGAPAY_HEADERS.idempotencyKey),
    );
    sendOrLoseResponse('POST /customers', res, result.status, result.body);
  }));

  // ── Payer Sessions & Authorizations (S13) ────────────────────────────────

  api.post('/payer-sessions', operation('POST /payer-sessions'), route((req: AuthedRequest, res) => {
    const result = core.createPayerSession(
      requireAuth(req),
      req.body,
      headerStr(req, ALGAPAY_HEADERS.idempotencyKey),
    );
    sendOrLoseResponse('POST /payer-sessions', res, result.status, result.body);
  }));

  api.post(
    '/authorizations/:reference/revoke',
    operation('POST /authorizations/:reference/revoke'),
    route((req: AuthedRequest, res) => {
      const result = core.revokeAuthorization(
        requireAuth(req),
        String(req.params.reference),
        req.body,
        headerStr(req, ALGAPAY_HEADERS.idempotencyKey),
      );
      sendOrLoseResponse('POST /authorizations/:reference/revoke', res, result.status, result.body);
    }),
  );

  // ── Payment Requests ─────────────────────────────────────────────────────

  api.post('/payment-requests', operation('POST /payment-requests'), route((req: AuthedRequest, res) => {
    const result = core.createPaymentRequest(
      requireAuth(req),
      req.body,
      headerStr(req, ALGAPAY_HEADERS.idempotencyKey),
    );
    sendOrLoseResponse('POST /payment-requests', res, result.status, result.body);
  }));

  api.get('/payment-requests/:id', operation('GET /payment-requests/:id'), route((req: AuthedRequest, res) => {
    res.status(200).json(core.getPaymentRequest(requireAuth(req), String(req.params.id)));
  }));

  api.patch(
    '/payment-requests/:id',
    operation('PATCH /payment-requests/:id'),
    route((req: AuthedRequest, res) => {
      const ifMatch = parseIfMatchRevision(headerStr(req, ALGAPAY_HEADERS.ifMatch));
      const result = core.patchPaymentRequest(
        requireAuth(req),
        String(req.params.id),
        req.body,
        ifMatch,
        headerStr(req, ALGAPAY_HEADERS.idempotencyKey),
      );
      sendOrLoseResponse('PATCH /payment-requests/:id', res, result.status, result.body);
    }),
  );

  api.post(
    '/payment-requests/:id/renew',
    operation('POST /payment-requests/:id/renew'),
    route((req: AuthedRequest, res) => {
      const ifMatch = parseIfMatchRevision(headerStr(req, ALGAPAY_HEADERS.ifMatch));
      const result = core.renewPaymentRequest(
        requireAuth(req),
        String(req.params.id),
        req.body,
        ifMatch,
        headerStr(req, ALGAPAY_HEADERS.idempotencyKey),
      );
      sendOrLoseResponse('POST /payment-requests/:id/renew', res, result.status, result.body);
    }),
  );

  api.post(
    '/payment-requests/:id/withdraw',
    operation('POST /payment-requests/:id/withdraw'),
    route((req: AuthedRequest, res) => {
      const ifMatch = parseIfMatchRevision(headerStr(req, ALGAPAY_HEADERS.ifMatch));
      const result = core.withdrawPaymentRequest(
        requireAuth(req),
        String(req.params.id),
        req.body,
        ifMatch,
        headerStr(req, ALGAPAY_HEADERS.idempotencyKey),
      );
      sendOrLoseResponse('POST /payment-requests/:id/withdraw', res, result.status, result.body);
    }),
  );

  // ── Deliveries ───────────────────────────────────────────────────────────

  api.post(
    '/payment-requests/:id/deliveries',
    operation('POST /payment-requests/:id/deliveries'),
    route((req: AuthedRequest, res) => {
      const result = core.createDelivery(
        requireAuth(req),
        String(req.params.id),
        req.body,
        headerStr(req, ALGAPAY_HEADERS.idempotencyKey),
      );
      sendOrLoseResponse('POST /payment-requests/:id/deliveries', res, result.status, result.body);
    }),
  );

  api.get(
    '/deliveries/:sendReference',
    operation('GET /deliveries/:sendReference'),
    route((req: AuthedRequest, res) => {
      res.status(200).json(core.getDelivery(requireAuth(req), String(req.params.sendReference)));
    }),
  );

  api.patch(
    '/deliveries/:sendReference',
    operation('PATCH /deliveries/:sendReference'),
    route((req: AuthedRequest, res) => {
      const result = core.updateDeliveryStatus(
        requireAuth(req),
        String(req.params.sendReference),
        req.body,
        headerStr(req, ALGAPAY_HEADERS.idempotencyKey),
      );
      sendOrLoseResponse('PATCH /deliveries/:sendReference', res, result.status, result.body);
    }),
  );

  // ── Confirmations ────────────────────────────────────────────────────────

  api.post('/confirmations', operation('POST /confirmations'), route((req: AuthedRequest, res) => {
    const result = core.submitConfirmation(
      requireAuth(req),
      req.body,
      headerStr(req, ALGAPAY_HEADERS.idempotencyKey),
    );
    sendOrLoseResponse('POST /confirmations', res, result.status, result.body);
  }));

  // ── Events & Snapshot ────────────────────────────────────────────────────

  api.get('/events', operation('GET /events'), route(async (req: AuthedRequest, res) => {
    const auth = requireAuth(req);
    const after = queryStr(req, 'after');
    const limit = queryInt(req, 'limit');
    const waitSeconds = queryInt(req, 'wait_seconds') ?? 0;

    let result = core.listEvents(auth, { after, limit });
    if (result.data.length === 0 && waitSeconds > 0) {
      const boundedMs = Math.min(waitSeconds * 1000, 30_000);
      await core.waitForEvents(auth.connectionId, boundedMs);
      result = core.listEvents(auth, { after, limit });
    }
    res.status(200).json(result);
  }));

  api.get('/snapshot', operation('GET /snapshot'), route((req: AuthedRequest, res) => {
    const result = core.getSnapshotPage(requireAuth(req), {
      pageToken: queryStr(req, 'page_token'),
      limit: queryInt(req, 'limit'),
    });
    res.status(200).json(result);
  }));

  // ── Payments, Payouts, Refunds ───────────────────────────────────────────

  api.get('/payments', operation('GET /payments'), route((req: AuthedRequest, res) => {
    const result = core.listPayments(requireAuth(req), {
      requestId: queryStr(req, 'request_id'),
      externalReference: queryStr(req, 'external_reference'),
      pageToken: queryStr(req, 'page_token'),
      limit: queryInt(req, 'limit'),
    });
    res.status(200).json(result);
  }));

  api.get('/payments/:id', operation('GET /payments/:id'), route((req: AuthedRequest, res) => {
    res.status(200).json(core.getPayment(requireAuth(req), String(req.params.id)));
  }));

  api.get('/payouts', operation('GET /payouts'), route((req: AuthedRequest, res) => {
    const result = core.listPayouts(requireAuth(req), {
      pageToken: queryStr(req, 'page_token'),
      limit: queryInt(req, 'limit'),
    });
    res.status(200).json(result);
  }));

  api.get('/payouts/:id', operation('GET /payouts/:id'), route((req: AuthedRequest, res) => {
    res.status(200).json(core.getPayout(requireAuth(req), String(req.params.id)));
  }));

  api.post('/refunds', operation('POST /refunds'), route((req: AuthedRequest, res) => {
    const result = core.createRefund(
      requireAuth(req),
      req.body,
      headerStr(req, ALGAPAY_HEADERS.idempotencyKey),
    );
    sendOrLoseResponse('POST /refunds', res, result.status, result.body);
  }));

  // ── Unmatched v1 Route & Error Serializer ────────────────────────────────

  api.use(() => {
    throw new AlgaPayWireError({
      status: 404,
      code: 'not_found',
      message: 'AlgaPay v1 route not found.',
    });
  });

  router.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    void _next;
    if (err instanceof AlgaPayWireError) {
      for (const [name, value] of Object.entries(err.headers)) {
        res.setHeader(name, value);
      }
      res.status(err.status).json(err.toEnvelope());
      return;
    }
    const fallback = new AlgaPayWireError({
      status: 500,
      code: 'internal_error',
      message: err instanceof Error ? err.message : String(err),
    });
    res.status(500).json(fallback.toEnvelope());
  });
}
