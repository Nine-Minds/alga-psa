import express from 'express';
import type { NextFunction, Request, Response, Router } from 'express';
import { route } from '@alga-psa/emulator-host';
import type { HostEnv } from '@alga-psa/emulator-host';
import { AVATAX_API_PATH, AvataxWireError, decodeCode } from './core';
import type { AvataxEmulatorCore, AvataxTransaction, Json } from './core';
import { present } from './present';
import { fetchResult } from './query';

const body = (req: Request) => (typeof req.body === 'object' && req.body !== null && !Array.isArray(req.body) ? req.body : {}) as Json;
const param = (req: Request, name: string) => decodeCode(String(req.params[name]));

/**
 * The slice of AvaTax REST v2 an invoicing integration needs: ping, companies,
 * tax codes, entity use codes, address resolution and transactions.
 */
export function wire(router: Router, core: AvataxEmulatorCore, _env: HostEnv): void {
  const api = express.Router();
  router.use(AVATAX_API_PATH, express.json({ limit: '20mb' }), api);

  /** Register a route that honours armed faults, including "work, then vanish". */
  const on = (method: 'get' | 'post', path: string, handler: (req: Request) => { status?: number; json: unknown }, open = false) => {
    const operation = `${method.toUpperCase()} ${path}`;
    api[method](path, route((req: Request, res: Response) => {
      if (!open) core.authenticate(req.headers.authorization);
      core.requests.push({
        at: core.now(), method: req.method, path: req.path, client: req.get('x-avalara-client') ?? null,
        ...(req.method === 'POST' ? { body: req.body } : {}),
      });
      const fault = core.consumeFault(operation);
      if (fault && !fault.loseResponse) throw new AvataxWireError(fault.status, fault.code, fault.message);
      const result = handler(req);
      if (fault) {
        req.socket.destroy();
        return;
      }
      res.status(result.status ?? 200).json(result.json);
    }));
  };

  // Answers 200 whatever the credentials are; `authenticated` carries the verdict.
  on('get', '/utilities/ping', (req) => ({ json: core.ping(req.headers.authorization) }), true);

  const lists: Array<[string, () => Json[]]> = [
    ['/companies', () => core.companies as unknown as Json[]],
    ['/definitions/taxcodes', () => core.taxCodes as unknown as Json[]],
    ['/definitions/entityusecodes', () => core.entityUseCodes as unknown as Json[]],
  ];
  for (const [path, rows] of lists) {
    on('get', path, (req) => ({ json: fetchResult(rows(), req.query as Json, new URL(req.originalUrl, `http://${req.get('host') ?? 'localhost'}`)) }));
  }

  on('get', '/addresses/resolve', (req) => ({ json: core.resolveAddress(req.query as Json) }));
  on('post', '/addresses/resolve', (req) => ({ json: core.resolveAddress(body(req)) }));

  const show = (req: Request, doc: AvataxTransaction) => present(doc, req.query.$include);
  // Check $include before the write, so a refused request changes nothing.
  const probe = (req: Request) => { present({ lines: [], addresses: [] } as unknown as AvataxTransaction, req.query.$include); };
  on('post', '/transactions/create', (req) => { probe(req); return { status: 201, json: show(req, core.create(body(req))) }; });
  on('post', '/transactions/createoradjust', (req) => { probe(req); return { status: 201, json: show(req, core.createOrAdjust(body(req))) }; });

  const base = '/companies/:companyCode/transactions/:code';
  const find = (req: Request) => core.get(param(req, 'companyCode'), param(req, 'code'), req.query.documentType as string | undefined);
  on('get', base, (req) => ({ json: show(req, find(req)) }));
  const actions: Array<[string, number, (doc: AvataxTransaction, input: Json) => AvataxTransaction]> = [
    ['commit', 200, (doc, input) => core.commit(doc, input)],
    ['uncommit', 200, (doc) => core.uncommit(doc)],
    ['void', 200, (doc, input) => core.void(doc, input)],
    ['adjust', 200, (doc, input) => core.adjust(doc, input)],
    ['refund', 201, (doc, input) => core.refund(doc, input)],
  ];
  for (const [name, status, run] of actions) {
    on('post', `${base}/${name}`, (req) => { probe(req); return { status, json: show(req, run(find(req), body(req))) }; });
  }

  // Say "not modeled" instead of 404, which a client reads as "no such record".
  api.use(() => {
    throw new AvataxWireError(501, 'NotImplemented', 'This AvaTax operation is not implemented by the emulator.');
  });

  router.use((error: unknown, _req: Request, res: Response, _next: NextFunction) => {
    const status = (error as { status?: unknown })?.status;
    const wireError = error instanceof AvataxWireError
      ? error
      : status === 400
        ? new AvataxWireError(400, 'JsonFormatError', 'The request body is not valid JSON.')
        : new AvataxWireError(500, 'ServerError', error instanceof Error ? error.message : String(error));
    res.status(wireError.status).json(wireError.toEnvelope());
  });
}
