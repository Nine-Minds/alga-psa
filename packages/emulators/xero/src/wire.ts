import express from 'express';
import type { NextFunction, Request, Response, Router } from 'express';
import type { HostEnv } from '@alga-psa/emulator-host';
import { XeroWireError } from './core';
import type { XeroEmulatorCore } from './core';
import {
  changedPage, createAllocation, createCreditNote, createPayment, deleteAllocation, matchingWhere,
  presentCreditNote, presentInvoice, validationError, type XeroRecord,
} from './adjustments';

/**
 * Vendor surface mirroring the three Xero hosts on one port: identity
 * authorize (GET /identity/connect/authorize), the token endpoint
 * (POST /connect/token), the connections list (GET /connections), and the
 * accounting API (/api.xro/2.0/...). Point XERO_OAUTH_AUTHORIZE_URL,
 * XERO_OAUTH_TOKEN_URL, XERO_CONNECTIONS_URL, and XERO_API_BASE_URL here.
 */
export function wire(router: Router, core: XeroEmulatorCore, _env: HostEnv): void {
  router.use(express.json());
  router.use(express.urlencoded({ extended: false }));

  router.get('/identity/connect/authorize', (req, res) => {
    const query = Object.fromEntries(
      Object.entries(req.query).map(([key, value]) => [key, String(value)]),
    );
    const { redirectUri, code, state } = core.authorize(query);
    const callback = new URL(redirectUri);
    callback.searchParams.set('code', code);
    if (state) {
      callback.searchParams.set('state', state);
    }
    res.redirect(302, callback.toString());
  });

  // Client credentials arrive either as HTTP Basic or in the form body (the
  // Alga client sends them in the body); the emulator accepts both.
  router.post('/connect/token', (req, res) => {
    const params = { ...(req.body ?? {}) };
    if (req.headers.authorization) {
      const match = /^Basic ([A-Za-z0-9+/]+={0,2})$/i.exec(req.headers.authorization);
      const decoded = match ? Buffer.from(match[1], 'base64').toString('utf8') : '';
      const separator = decoded.indexOf(':');
      const clientId = decoded.slice(0, separator);
      if (separator < 1 || (params.client_id && params.client_id !== clientId)) {
        throw new XeroWireError(401, { error: 'invalid_client' });
      }
      params.client_id = clientId;
      params.client_secret = decoded.slice(separator + 1);
    }
    res.json(core.grantToken(params));
  });

  // Xero revokes refresh tokens using HTTP Basic client authentication and a
  // form body. PKCE clients keep the colon with an empty client secret.
  router.post('/connect/revocation', (req, res) => {
    const match = /^Basic ([A-Za-z0-9+/]+={0,2})$/i.exec(req.headers.authorization ?? '');
    const decoded = match ? Buffer.from(match[1], 'base64').toString('utf8') : '';
    const separator = decoded.indexOf(':');
    if (separator < 1) throw new XeroWireError(401, { error: 'invalid_client' });
    core.revokeRefreshToken({ ...req.body, client_id: decoded.slice(0, separator), client_secret: decoded.slice(separator + 1) });
    res.status(200).end();
  });

  const authenticate = (req: Request, res: Response, next: NextFunction) => {
    const bearer = String(req.headers.authorization ?? '').replace(/^Bearer\s+/i, '');
    res.locals.access = core.authenticate(bearer);
    next();
  };

  router.get('/connections', authenticate, (_req, res) => {
    res.json(core.connections(res.locals.access.clientId));
  });

  const api = express.Router();
  router.use('/api.xro/2.0', api);

  api.use(authenticate);
  api.use((req, res, next) => {
    const xeroTenantId = String(req.headers['xero-tenant-id'] ?? '');
    core.assertConnection(res.locals.access.clientId, xeroTenantId);
    res.locals.xeroTenantId = xeroTenantId;
    // Inspect what Alga actually sent: method/path/query plus the polling
    // header and request body, so tests can prove the TaxType/LineAmountTypes
    // chosen rather than inferring them from DB state.
    core.recordRequest({
      method: req.method,
      path: req.originalUrl,
      query: Object.fromEntries(
        Object.entries(req.query).map(([key, value]) => [key, String(value)]),
      ),
      ifModifiedSince: req.headers['if-modified-since'] == null
        ? null
        : String(req.headers['if-modified-since']),
      body: req.body ?? null,
    });
    next();
  });

  api.get('/Accounts', (_req, res) => res.json({ Accounts: core.accounts() }));
  api.get('/TaxRates', (_req, res) => res.json({ TaxRates: core.taxRates() }));
  api.get('/Items', (_req, res) => res.json({ Items: core.items() }));
  api.get('/TrackingCategories', (_req, res) => res.json({ TrackingCategories: core.trackingCategories() }));

  const upsertInvoices = (req: Request, res: Response) => {
    const payloads = Array.isArray(req.body?.Invoices) ? req.body.Invoices : [];
    if (payloads.length === 0) {
      throw new XeroWireError(400, {
        Type: 'ValidationException',
        Title: 'A validation exception occurred',
        Status: 400,
        Detail: 'Request body must contain an Invoices array',
      });
    }
    const invoices = payloads.map((payload: Record<string, unknown>) =>
      core.upsertInvoice(String(res.locals.xeroTenantId), payload),
    );
    res.json({ Invoices: invoices });
  };
  api.post('/Invoices', upsertInvoices);
  api.put('/Invoices', upsertInvoices);

  // GET /Invoices serves two callers. With `where` it is the Reference lookup the
  // Alga client sends before an unnumbered create, e.g.
  // where=Type=="ACCREC" AND (Reference=="INV-00012"). Without it, it is the
  // changed-invoice poll: Xero filters by If-Modified-Since against
  // UpdatedDateUTC and pages at 100 records (a full page means "there may be more").
  api.get('/Invoices', (req, res) => {
    if (req.query.where !== undefined) {
      res.json({ Invoices: core.queryInvoices(String(res.locals.xeroTenantId), String(req.query.where)) });
      return;
    }
    const page = req.query.page === undefined ? 1 : Number(req.query.page);
    const modifiedAfter = req.headers['if-modified-since'] == null
      ? null
      : String(req.headers['if-modified-since']);
    const { invoices } = core.listChangedInvoices(
      String(res.locals.xeroTenantId),
      modifiedAfter,
      Number.isFinite(page) ? page : 1,
    );
    const store = core.org(String(res.locals.xeroTenantId));
    res.json({ Invoices: invoices.map(invoice => presentInvoice(store, invoice)) });
  });

  api.get('/Invoices/:invoiceId', (req, res) => {
    const tenantId = String(res.locals.xeroTenantId);
    const invoice = core.getInvoice(tenantId, String(req.params.invoiceId));
    res.json({ Invoices: [presentInvoice(core.org(tenantId), invoice)] });
  });

  api.get('/Organisation', (_req, res) => res.json({ Organisations: [{ BaseCurrency: 'USD' }] }));

  const store = (res: Response) => core.org(String(res.locals.xeroTenantId));
  const found = (record: XeroRecord | undefined) => {
    if (!record) throw new XeroWireError(404, { Type: null, Title: 'Not Found', Status: 404, Detail: 'Resource not found' });
    return record;
  };
  const list = (req: Request, records: XeroRecord[], field: string) => req.query.where === undefined
    ? changedPage(records, req.get('if-modified-since') ?? null, Number(req.query.page ?? 1))
    : matchingWhere(records, String(req.query.where), field);

  api.get('/Accounts/:accountId', (req, res) => {
    res.json({ Accounts: [found(core.accounts().find(account => account.AccountID === req.params.accountId))] });
  });
  api.get('/CreditNotes', (req, res) => {
    const data = store(res);
    const notes = [...data.creditNotes.values()].map(note => presentCreditNote(data, note));
    res.json({ CreditNotes: list(req, notes, 'CreditNoteNumber') });
  });
  api.get('/CreditNotes/:creditNoteId', (req, res) => {
    const data = store(res);
    res.json({ CreditNotes: [presentCreditNote(data, found(data.creditNotes.get(String(req.params.creditNoteId))))] });
  });
  api.get('/Payments', (req, res) => {
    res.json({ Payments: list(req, [...store(res).payments.values()], 'Reference') });
  });
  api.get('/Payments/:paymentId', (req, res) => {
    res.json({ Payments: [found(store(res).payments.get(String(req.params.paymentId)))] });
  });

  /** Accounting writes need a granted scope and honour Idempotency-Key and lost-response faults. */
  const write = (scope: string, run: (req: Request, res: Response) => unknown) => (req: Request, res: Response) => {
    const granted = String(res.locals.access.scope).split(/\s+/);
    if (!granted.includes(scope) && !granted.includes('accounting.transactions')) {
      throw new XeroWireError(401, { Type: null, Title: 'Unauthorized', Status: 401, Detail: 'AuthorizationUnsuccessful' });
    }
    const key = req.get('idempotency-key');
    const result = core.withIdempotency(
      key === undefined ? undefined : `${res.locals.xeroTenantId}:${key}`.slice(-128),
      JSON.stringify([req.method, req.path, req.body ?? null]),
      () => run(req, res),
    );
    if (result.status === 200 && core.takeLostResponse(req.method, req.path)) {
      req.socket.destroy();
      return;
    }
    res.status(result.status).json(result.body);
  };
  const single = (body: unknown, key: string): XeroRecord => {
    const records = (body as Record<string, XeroRecord[] | undefined>)?.[key];
    if (records?.length !== 1) throw validationError(`The emulator expects exactly one of ${key}`);
    return records[0];
  };
  api.put('/CreditNotes', write('accounting.invoices', (req, res) => ({
    CreditNotes: [createCreditNote(store(res), core.accountingHost(), single(req.body, 'CreditNotes'))],
  })));
  api.put('/Payments', write('accounting.payments', (req, res) => ({
    Payments: [createPayment(store(res), core.accountingHost(), single(req.body, 'Payments'))],
  })));
  api.put('/CreditNotes/:creditNoteId/Allocations', write('accounting.invoices', (req, res) => ({
    Allocations: [createAllocation(
      store(res), core.accountingHost(), String(req.params.creditNoteId), single(req.body, 'Allocations'),
    )],
  })));
  api.delete('/CreditNotes/:creditNoteId/Allocations/:allocationId', write('accounting.invoices', (req, res) =>
    deleteAllocation(
      store(res), core.accountingHost(), String(req.params.creditNoteId), String(req.params.allocationId),
    )));

  api.get('/Contacts', (req, res) => {
    const where = req.query.where === undefined ? undefined : String(req.query.where);
    res.json({ Contacts: core.queryContacts(String(res.locals.xeroTenantId), where) });
  });

  api.post('/Contacts', (req, res) => {
    const payloads = Array.isArray(req.body?.Contacts) ? req.body.Contacts : [];
    if (payloads.length === 0) {
      throw new XeroWireError(400, {
        Type: 'ValidationException',
        Title: 'A validation exception occurred',
        Status: 400,
        Detail: 'Request body must contain a Contacts array',
      });
    }
    const contacts = payloads.map((payload: Record<string, unknown>) =>
      core.upsertContact(String(res.locals.xeroTenantId), payload),
    );
    res.json({ Contacts: contacts });
  });

  router.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    if (err instanceof XeroWireError) {
      if (err.status === 400 && err.body.Type === 'ValidationException') {
        res.status(400).json({
          ErrorNumber: 10,
          Type: 'ValidationException',
          Message: 'A validation exception occurred',
          Elements: Array.isArray(err.body.Elements) ? err.body.Elements : [{
            ValidationErrors: [{ Message: String(err.body.Detail ?? err.message) }],
          }],
        });
        return;
      }
      res.status(err.status).json(err.body);
      return;
    }
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  });
}
