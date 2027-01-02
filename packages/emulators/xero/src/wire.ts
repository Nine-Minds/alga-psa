import express from 'express';
import type { NextFunction, Request, Response, Router } from 'express';
import type { HostEnv } from '@alga-psa/emulator-host';
import { XeroWireError } from './core';
import type { XeroEmulatorCore } from './core';
import {
  createAllocation, createCreditNote, createPayment, deleteAllocation, presentCreditNote, validationError,
  type XeroRecord,
} from './adjustments';
import {
  modifiedSince, paginate, serializeAllocation, serializeContact, serializeCreditNote, serializeInvoice,
  serializePayment, sortRecords,
} from './present';
import { parseWhere } from './whereClause';

/** Query parameter names are matched regardless of case (`summarizeErrors`, `SummarizeErrors`). */
function param(req: Request, name: string): string | undefined {
  const key = Object.keys(req.query).find(entry => entry.toLowerCase() === name.toLowerCase());
  return key === undefined ? undefined : String(req.query[key]);
}
const flag = (req: Request, name: string) => param(req, name)?.toLowerCase() === 'true';
const csv = (req: Request, name: string) => param(req, name)?.split(',').map(value => value.trim()).filter(Boolean);
const unitdp = (req: Request) => (param(req, 'unitdp') === '4' ? 4 : 2);
const notFound = (detail = 'Resource not found') =>
  new XeroWireError(404, { Type: null, Title: 'Not Found', Status: 404, Detail: detail });

/** https://developer.xero.com/documentation/api/accounting/responsecodes */
function errorBody(err: XeroWireError): Record<string, unknown> {
  if (err.status !== 400 || err.body.Type !== 'ValidationException') return err.body;
  return {
    ErrorNumber: 10,
    Type: 'ValidationException',
    Message: 'A validation exception occurred',
    Elements: Array.isArray(err.body.Elements) ? err.body.Elements : [{
      ValidationErrors: [{ Message: String(err.body.Detail ?? err.message) }],
    }],
  };
}

/**
 * Vendor surface mirroring the three Xero hosts on one port: identity
 * authorize (GET /identity/connect/authorize), the token endpoint
 * (POST /connect/token), the connections list (GET /connections), and the
 * accounting API (/api.xro/2.0/...). Point XERO_OAUTH_AUTHORIZE_URL,
 * XERO_OAUTH_TOKEN_URL, XERO_CONNECTIONS_URL, and XERO_API_BASE_URL here.
 */
export function wire(router: Router, core: XeroEmulatorCore, _env: HostEnv): void {
  // "The maximum request size limit for all APIs is 10MB."
  router.use(express.json({ limit: '10mb' }));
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

  router.get('/connections', authenticate, (req, res) => {
    res.json(core.connectionSummaries(res.locals.access.clientId, param(req, 'authEventId')));
  });
  // https://developer.xero.com/documentation/guides/oauth2/auth-flow#removing-connections
  router.delete('/connections/:connectionId', authenticate, (req, res) => {
    core.disconnect(res.locals.access.clientId, String(req.params.connectionId));
    res.status(204).end();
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
  // Limits come after authentication and before idempotency and validation.
  api.use((_req, res, next) => {
    const outcome = core.rateLimiter.acquire(res.locals.access.clientId, res.locals.xeroTenantId);
    res.set(outcome.headers);
    if (!outcome.allowed) {
      res.status(429).json({ Title: 'Too Many Requests', Status: 429, Detail: `Rate limit exceeded: ${outcome.problem}` });
      return;
    }
    res.once('close', outcome.release);
    const delay = core.rateLimiter.limits.responseDelayMs;
    if (delay > 0) setTimeout(next, delay);
    else next();
  });

  const tenant = (res: Response) => String(res.locals.xeroTenantId);
  const store = (res: Response) => core.org(tenant(res));
  const found = <T>(record: T | undefined): T => {
    if (record === undefined) throw notFound();
    return record;
  };

  /**
   * Filtering, ordering, paging and If-Modified-Since for a collection.
   * https://developer.xero.com/documentation/api/accounting/requests-and-responses
   */
  const sendList = (req: Request, res: Response, options: {
    key: string;
    idField: string;
    records: XeroRecord[];
    /** Some parameters enforce paging even without `page`. */
    paged?: boolean;
    serialize: (record: XeroRecord, paged: boolean) => XeroRecord;
  }) => {
    const since = req.get('if-modified-since');
    const changed = modifiedSince(options.records, since);
    // https://developer.xero.com/documentation/best-practices/api-call-efficiencies/filtering
    if (since && changed.length === 0 && core.notModifiedStatus === 304) {
      res.status(304).end();
      return;
    }
    const sorted = sortRecords(changed, param(req, 'order'), options.idField);
    const paged = options.paged || param(req, 'page') !== undefined;
    if (!paged) {
      res.json({ [options.key]: sorted.map(record => options.serialize(record, false)) });
      return;
    }
    const pageSize = param(req, 'pageSize');
    const { items, pagination } = paginate(
      sorted, Number(param(req, 'page') ?? 1), pageSize === undefined ? undefined : Number(pageSize),
    );
    res.json({ pagination, [options.key]: items.map(record => options.serialize(record, true)) });
  };

  const filtered = (req: Request, records: XeroRecord[]) => {
    const where = param(req, 'where');
    return where === undefined ? records : records.filter(parseWhere(where));
  };

  /**
   * POST, PUT and DELETE. Idempotency covers POST and PUT: "The idempotency key
   * header will be ignored for all other HTTP methods."
   */
  const write = (run: (req: Request, res: Response) => unknown, scope?: string) => (req: Request, res: Response) => {
    const granted = String(res.locals.access.scope).split(/\s+/);
    if (scope && !granted.includes(scope) && !granted.includes('accounting.transactions')) {
      throw new XeroWireError(401, { Type: null, Title: 'Unauthorized', Status: 401, Detail: 'AuthorizationUnsuccessful' });
    }
    const result = core.idempotency.run({
      clientId: res.locals.access.clientId,
      tenantId: tenant(res),
      key: req.method === 'DELETE' ? undefined : req.get('idempotency-key'),
      fingerprint: JSON.stringify([req.method, req.originalUrl, req.body ?? null]),
    }, () => {
      try {
        return { status: 200, body: run(req, res) };
      } catch (error) {
        if (error instanceof XeroWireError) return { status: error.status, body: errorBody(error) };
        // Internal errors are cached too, so a retry cannot run the work twice.
        return { status: 500, body: { error: error instanceof Error ? error.message : String(error) } };
      }
    });
    if (result.status === 200 && core.takeLostResponse(req.method, req.path)) {
      req.socket.destroy();
      return;
    }
    res.status(result.status).json(result.body);
  };

  /** A collection, or a single bare object as the documented examples send it. */
  const payloads = (req: Request, key: string): XeroRecord[] => {
    const body = req.body as XeroRecord | undefined;
    const records = Array.isArray(body?.[key]) ? body[key]
      : body && typeof body === 'object' && !(key in body) && Object.keys(body).length ? [body] : [];
    if (records.length === 0) throw validationError(`Request body must contain an ${key} array`);
    return records;
  };

  const collection = (req: Request, res: Response, key: 'Accounts' | 'TaxRates' | 'Items', records: XeroRecord[]) =>
    res.json({ [key]: filtered(req, records) });
  api.get('/Accounts', (req, res) => collection(req, res, 'Accounts', core.accounts()));
  api.get('/TaxRates', (req, res) => collection(req, res, 'TaxRates', core.taxRates()));
  api.get('/Items', (req, res) => collection(req, res, 'Items', core.items()));
  api.get('/Accounts/:accountId', (req, res) => {
    res.json({ Accounts: [found(core.accounts().find(account => account.AccountID === req.params.accountId))] });
  });
  api.get('/TrackingCategories', (_req, res) => res.json({ TrackingCategories: core.trackingCategories() }));
  api.get('/Organisation', (_req, res) => res.json({ Organisations: [{ BaseCurrency: 'USD' }] }));

  // --- Invoices: https://developer.xero.com/documentation/api/accounting/invoices ---

  const writeInvoices = (createOnly: boolean) => write((req, res) => {
    const summarizeErrors = param(req, 'summarizeErrors')?.toLowerCase() !== 'false';
    const results = core.submitInvoices(tenant(res), payloads(req, 'Invoices'), {
      createOnly,
      target: req.params.invoiceId === undefined ? undefined : String(req.params.invoiceId),
      unitdp: unitdp(req),
      summarizeErrors,
    });
    return {
      Invoices: results.map(({ invoice, errors }) => {
        if (errors) return { ...invoice, HasErrors: true, StatusAttributeString: 'ERROR', ValidationErrors: errors };
        const saved = serializeInvoice(store(res), core.invoiceView(tenant(res), invoice), {
          detail: true, unitdp: unitdp(req),
        });
        return summarizeErrors ? saved : { ...saved, StatusAttributeString: 'OK' };
      }),
    };
  });
  api.post('/Invoices', writeInvoices(false));
  api.post('/Invoices/:invoiceId', writeInvoices(false));
  api.put('/Invoices', writeInvoices(true));

  api.get('/Invoices', (req, res) => {
    const ids = csv(req, 'IDs');
    const numbers = csv(req, 'InvoiceNumbers');
    const contactIds = csv(req, 'ContactIDs');
    const statuses = csv(req, 'Statuses');
    const search = param(req, 'searchTerm')?.toLowerCase();
    const summaryOnly = flag(req, 'summaryOnly');
    const records = filtered(req, [...store(res).invoices.values()].map(invoice => core.invoiceView(tenant(res), invoice)))
      .filter(invoice => (!ids || ids.includes(invoice.InvoiceID))
        && (!numbers || numbers.includes(invoice.InvoiceNumber))
        && (!contactIds || contactIds.includes(invoice.Contact?.ContactID))
        && (!statuses || statuses.includes(invoice.Status))
        && (!search || [invoice.InvoiceNumber, invoice.Reference]
          .some(value => String(value ?? '').toLowerCase().includes(search))));
    sendList(req, res, {
      key: 'Invoices',
      idField: 'InvoiceID',
      records,
      paged: summaryOnly || statuses !== undefined,
      // Lines come with a paged read or `Statuses`, never with the plain list.
      serialize: (invoice, paged) => serializeInvoice(store(res), invoice, {
        detail: paged && !summaryOnly, unitdp: unitdp(req),
      }),
    });
  });

  api.get('/Invoices/:invoiceId', (req, res) => {
    const invoice = core.invoiceByIdOrNumber(tenant(res), String(req.params.invoiceId));
    res.json({
      Invoices: [serializeInvoice(store(res), core.invoiceView(tenant(res), invoice), { detail: true, unitdp: unitdp(req) })],
    });
  });

  // --- Credit notes, payments, allocations ---

  const creditNote = (res: Response, identifier: string) => found(store(res).creditNotes.get(identifier)
    ?? [...store(res).creditNotes.values()].find(note => note.CreditNoteNumber === identifier));
  api.get('/CreditNotes', (req, res) => {
    const data = store(res);
    sendList(req, res, {
      key: 'CreditNotes',
      idField: 'CreditNoteID',
      records: filtered(req, [...data.creditNotes.values()].map(note => presentCreditNote(data, note))),
      serialize: note => serializeCreditNote(data, data.creditNotes.get(note.CreditNoteID)!, unitdp(req)),
    });
  });
  api.get('/CreditNotes/:creditNoteId', (req, res) => {
    const note = creditNote(res, String(req.params.creditNoteId));
    res.json({ CreditNotes: [serializeCreditNote(store(res), note, unitdp(req))] });
  });
  api.get('/Payments', (req, res) => {
    const data = store(res);
    sendList(req, res, {
      key: 'Payments',
      idField: 'PaymentID',
      records: filtered(req, [...data.payments.values()]),
      serialize: payment => serializePayment(data, payment),
    });
  });
  api.get('/Payments/:paymentId', (req, res) => {
    res.json({ Payments: [serializePayment(store(res), found(store(res).payments.get(String(req.params.paymentId))))] });
  });

  const single = (req: Request, key: string): XeroRecord => {
    const records = payloads(req, key);
    if (records.length !== 1) throw validationError(`The emulator expects exactly one of ${key}`);
    return records[0];
  };
  api.put('/CreditNotes', write((req, res) => {
    const note = createCreditNote(store(res), core.accountingHost(), single(req, 'CreditNotes'));
    return { CreditNotes: [serializeCreditNote(store(res), store(res).creditNotes.get(note.CreditNoteID)!, unitdp(req))] };
  }, 'accounting.invoices'));
  api.put('/Payments', write((req, res) => ({
    Payments: [serializePayment(store(res), createPayment(store(res), core.accountingHost(), single(req, 'Payments')))],
  }), 'accounting.payments'));
  api.put('/CreditNotes/:creditNoteId/Allocations', write((req, res) => ({
    Allocations: [serializeAllocation(createAllocation(
      store(res), core.accountingHost(), String(req.params.creditNoteId), single(req, 'Allocations'),
    ))],
  }), 'accounting.invoices'));
  api.delete('/CreditNotes/:creditNoteId/Allocations/:allocationId', write((req, res) =>
    serializeAllocation(deleteAllocation(
      store(res), core.accountingHost(), String(req.params.creditNoteId), String(req.params.allocationId),
    )), 'accounting.invoices'));

  // --- Contacts: https://developer.xero.com/documentation/api/accounting/contacts ---

  api.get('/Contacts', (req, res) => {
    const where = param(req, 'where');
    const ids = csv(req, 'IDs');
    const search = param(req, 'searchTerm')?.toLowerCase();
    // Archived contacts need includeArchived on a plain list. Whether a `where`
    // or `IDs` request hides them too is not documented; those return them.
    const hideArchived = !flag(req, 'includeArchived') && where === undefined && !ids;
    const records = core.queryContacts(tenant(res), where)
      .filter(contact => (!hideArchived || contact.ContactStatus !== 'ARCHIVED')
        && (!ids || ids.includes(String(contact.ContactID)))
        && (!search || ['Name', 'FirstName', 'LastName', 'ContactNumber', 'CompanyNumber', 'EmailAddress']
          .some(field => String(contact[field] ?? '').toLowerCase().includes(search))));
    sendList(req, res, {
      key: 'Contacts', idField: 'ContactID', records,
      paged: flag(req, 'summaryOnly'),
      serialize: serializeContact,
    });
  });
  api.get('/Contacts/:contactId', (req, res) => {
    res.json({ Contacts: [serializeContact(core.contactByIdOrNumber(tenant(res), String(req.params.contactId)))] });
  });

  const writeContacts = (createOnly: boolean) => write((req, res) => {
    const summarizeErrors = param(req, 'summarizeErrors')?.toLowerCase() !== 'false';
    const results = core.submitContacts(tenant(res), payloads(req, 'Contacts'), {
      createOnly,
      target: req.params.contactId === undefined ? undefined : String(req.params.contactId),
      summarizeErrors,
    });
    return {
      Contacts: results.map(({ contact, errors }) => {
        if (errors) return { ...contact, HasValidationErrors: true, StatusAttributeString: 'ERROR', ValidationErrors: errors };
        return summarizeErrors ? serializeContact(contact) : { ...serializeContact(contact), StatusAttributeString: 'OK' };
      }),
    };
  });
  api.post('/Contacts', writeContacts(false));
  api.post('/Contacts/:contactId', writeContacts(false));
  api.put('/Contacts', writeContacts(true));

  router.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    if (err instanceof XeroWireError) {
      res.status(err.status).json(errorBody(err));
      return;
    }
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  });
}
