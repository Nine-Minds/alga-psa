import express from 'express';
import type { NextFunction, Request, Response, Router } from 'express';
import { route } from '@alga-psa/emulator-host';
import type { HostEnv } from '@alga-psa/emulator-host';
import { ACTION1_API_PATH, Action1WireError } from './core';
import type { Action1EmulatorCore } from './core';

function query(req: Request): Record<string, unknown> {
  return req.query as Record<string, unknown>;
}

function body(req: Request): Record<string, unknown> {
  return (req.body ?? {}) as Record<string, unknown>;
}

function str(value: unknown): string | undefined {
  return typeof value === 'string' && value !== '' ? value : undefined;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

/**
 * Action1's documented v3 surface as Alga's `Action1ApiClient` uses it: the
 * client-credentials token grant, organizations, managed endpoints (including
 * the `all` pseudo-organization), installed software, remote sessions, and the
 * ETP-protected automation instance endpoint Alga deliberately does not call.
 * Point `ACTION1_API_BASE_URL` at this origin.
 */
export function wire(router: Router, core: Action1EmulatorCore, _env: HostEnv): void {
  router.use(express.json());
  router.use(express.urlencoded({ extended: false }));

  const api = express.Router();
  router.use(ACTION1_API_PATH, api);

  // Action1 counts requests "across all API endpoints" per enterprise, so the
  // ceiling is charged before authentication, token calls included.
  api.use((req, _res, next) => {
    try {
      core.countRequest();
      next();
    } catch (error) {
      next(error);
    }
  });

  const operation = (name: string) => (_req: Request, _res: Response, next: NextFunction) => {
    const fault = core.consumeOperationFault(name);
    if (!fault) return next();
    const headers: Record<string, string> = {};
    const details: Record<string, unknown> = {};
    if (fault.retryAfterSeconds !== null) {
      headers['retry-after'] = String(fault.retryAfterSeconds);
      details.retry_after = fault.retryAfterSeconds;
    }
    next(new Action1WireError(fault.status, fault.message, headers, details));
  };

  // ── Token ───────────────────────────────────────────────────────────────

  // The authentication page shows form encoding and the spec declares JSON;
  // both are accepted because which one a live tenant takes is unverified.
  api.post('/oauth2/token', operation('POST /oauth2/token'), route((req, res) => {
    const input = body(req);
    const token = core.issueToken(str(input.client_id), str(input.client_secret));
    res.json({
      access_token: token.access_token,
      refresh_token: token.refresh_token,
      token_type: 'Bearer',
      expires_in: Math.max(1, Math.round((token.expiresAt - core.now().getTime()) / 1000)),
    });
  }));

  // Everything else needs the bearer. An expired or revoked token answers 401.
  api.use((req, _res, next) => {
    try {
      core.authenticate(req.headers.authorization);
      next();
    } catch (error) {
      next(error);
    }
  });

  const listing = async (res: Response, payload: Record<string, unknown>) => {
    const delay = core.listingFaults.slowListingMs;
    if (delay > 0) await sleep(delay);
    res.json(payload);
  };

  // ── Organizations ───────────────────────────────────────────────────────

  api.get('/organizations', operation('GET /organizations'), route(async (req, res) => {
    const organizations = [...core.organizations.values()].map((organization) => core.presentOrganization(organization));
    await listing(res, core.paginate(organizations, query(req), `${ACTION1_API_PATH}/organizations`));
  }));

  api.get('/organizations/:orgId', operation('GET /organizations/:orgId'), route((req, res) => {
    res.json(core.presentOrganization(core.getOrganization(String(req.params.orgId))));
  }));

  // ── Endpoints ───────────────────────────────────────────────────────────

  // `orgId` may be `all`, which is the single walk Alga's scheduled sync prefers.
  api.get('/endpoints/managed/:orgId', operation('GET /endpoints/managed/:orgId'), route(async (req, res) => {
    const orgId = String(req.params.orgId);
    const fields = core.parseFields(query(req).fields);
    if (orgId !== 'all') core.getOrganization(orgId);
    const endpoints = [...core.endpoints.values()]
      .filter((endpoint) => orgId === 'all' || endpoint.organization_id === orgId)
      .map((endpoint) => core.presentEndpoint(endpoint, fields));
    await listing(res, core.paginate(endpoints, query(req), `${ACTION1_API_PATH}/endpoints/managed/${orgId}`));
  }));

  api.get('/endpoints/managed/:orgId/:endpointId', operation('GET /endpoints/managed/:orgId/:endpointId'), route((req, res) => {
    const orgId = String(req.params.orgId);
    const endpoint = core.getEndpoint(String(req.params.endpointId));
    if (orgId !== 'all' && endpoint.organization_id !== orgId) throw new Action1WireError(404, 'Endpoint not found.');
    res.json(core.presentEndpoint(endpoint, core.parseFields(query(req).fields)));
  }));

  // ── Remote sessions ─────────────────────────────────────────────────────

  api.post(
    '/endpoints/managed/:orgId/:endpointId/remote-sessions',
    operation('POST /endpoints/managed/:orgId/:endpointId/remote-sessions'),
    route((req, res) => {
      const input = body(req);
      const session = core.startRemoteSession(
        String(req.params.orgId),
        String(req.params.endpointId),
        str(input.current_ip) ?? '',
      );
      res.status(201).json(core.presentRemoteSession(session));
    }),
  );

  api.get(
    '/endpoints/managed/:orgId/:endpointId/remote-sessions/:sessionId',
    operation('GET /endpoints/managed/:orgId/:endpointId/remote-sessions/:sessionId'),
    route((req, res) => {
      const session = core.pollRemoteSession(
        String(req.params.orgId),
        String(req.params.endpointId),
        String(req.params.sessionId),
      );
      res.json(core.presentRemoteSession(session));
    }),
  );

  // ── Installed software ──────────────────────────────────────────────────

  api.get(
    '/installed-software/:orgId/data/:endpointId',
    operation('GET /installed-software/:orgId/data/:endpointId'),
    route(async (req, res) => {
      const orgId = String(req.params.orgId);
      const endpoint = core.getEndpoint(String(req.params.endpointId));
      if (orgId !== 'all' && endpoint.organization_id !== orgId) throw new Action1WireError(404, 'Endpoint not found.');
      const rows = core.listSoftware(endpoint.id);
      await listing(res, core.paginate(rows, query(req), `${ACTION1_API_PATH}/installed-software/${orgId}/data/${endpoint.id}`));
    }),
  );

  // ── Automations (ETP; modeled, not called by Alga) ──────────────────────

  api.post('/automations/instances/:orgId', operation('POST /automations/instances/:orgId'), route((req, res) => {
    res.status(201).json(core.createAutomation(String(req.params.orgId), body(req)));
  }));

  // Action1 documents 97 v3 paths; only the ones above are modeled. Say so
  // instead of answering 404, which a client could read as "no such record".
  api.use(() => {
    throw new Action1WireError(
      501,
      'This Action1 operation is not implemented by the emulator.',
      {},
      {},
      'EmulatorUnsupportedOperation',
    );
  });

  router.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    if (err instanceof Action1WireError) {
      for (const [name, value] of Object.entries(err.headers)) res.setHeader(name, value);
      res.status(err.status).json(err.toEnvelope());
      return;
    }
    res.status(500).json({ message: err instanceof Error ? err.message : String(err) });
  });
}
