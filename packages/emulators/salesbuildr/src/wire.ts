import express from 'express';
import type { NextFunction, Request, Response, Router } from 'express';
import { route } from '@alga-psa/emulator-host';
import type { HostEnv } from '@alga-psa/emulator-host';
import { SALESBUILDR_API_PATH, SalesbuildrWireError } from './core';
import type { SalesbuildrEmulatorCore, SalesbuildrRecord, SalesbuildrResource } from './core';

const body = (req: Request) => (req.body ?? {}) as Record<string, unknown>;
const param = (req: Request, name: string) => String(req.params[name]);

/**
 * The slice of Salesbuildr's public API AlgaPSA pushes to: companies, contacts,
 * products (single and batch), inventory and categories. Point
 * `SALESBUILDR_API_BASE_URL` at this origin.
 */
export function wire(router: Router, core: SalesbuildrEmulatorCore, _env: HostEnv): void {
  const api = express.Router();
  router.use(SALESBUILDR_API_PATH, express.json({ limit: '20mb' }), api);

  api.use((req, res, next) => {
    try {
      core.authenticate(req.headers['api-key']);
      core.requests.push({ method: req.method, path: req.path, body: req.method === 'GET' ? undefined : req.body });
      for (const [name, value] of Object.entries(core.charge())) res.setHeader(name, value);
      next();
    } catch (error) {
      next(error);
    }
  });

  /** Register a route that honours armed faults, including "work, then vanish". */
  const on = (
    method: 'get' | 'put' | 'post',
    path: string,
    handler: (req: Request) => { status?: number; json?: unknown },
  ) => {
    const operation = `${method.toUpperCase()} ${path}`;
    api[method](path, route((req: Request, res: Response) => {
      const fault = core.consumeFault(operation);
      if (fault && !fault.loseResponse) {
        throw new SalesbuildrWireError(fault.status, fault.message,
          fault.retryAfterSeconds === null ? {} : { 'retry-after': String(fault.retryAfterSeconds) });
      }
      const result = handler(req);
      if (fault) {
        req.socket.destroy();
        return;
      }
      res.status(result.status ?? 200);
      if (result.json === undefined) res.end();
      else res.json(result.json);
    }));
  };

  const present = (resource: SalesbuildrResource, record: SalesbuildrRecord): Record<string, unknown> => {
    // `number` is accepted on write but absent from the documented response.
    const { number: _number, isActive: _isActive, updatedDate: _updatedDate, ...rest } = record;
    if (resource === 'company') return { deliveryAddresses: [], address: null, ...rest };
    if (resource === 'contact') return { deleted: null, ...rest };
    return rest;
  };

  // Batch before `/product/:id`, so the literal path wins.
  on('post', '/product/batch', (req) => ({
    status: 201,
    json: {
      products: core.batchCreate(body(req).products).map((product) => ({
        id: product.id, name: product.name, productType: product.productType ?? null, mpn: product.mpn ?? null, externalIdentifier: product.externalIdentifier,
      })),
    },
  }));

  const resources: Array<[string, SalesbuildrResource]> = [['/company', 'company'], ['/contact', 'contact'], ['/product', 'product']];
  for (const [path, resource] of resources) {
    on('get', path, (req) => {
      const { results, total } = core.list(resource, req.query as Record<string, unknown>);
      const rows = results.map((record) => present(resource, record));
      const wrapped = resource === 'product' || (resource === 'company' && core.config.companyListShape === 'object');
      return { json: wrapped ? { results: rows, total } : rows };
    });
    const written = (record: SalesbuildrRecord, status: number) => (
      resource === 'contact' && !core.config.contactWritesReturnBody ? { status } : { status, json: present(resource, record) }
    );
    on('post', path, (req) => written(core.create(resource, body(req)), 201));
    on('get', `${path}/ext/:ext`, (req) => {
      const record = core.findByExt(resource, param(req, 'ext'));
      if (!record) throw new SalesbuildrWireError(404, `${resource} not found for provided ID`);
      return { json: present(resource, record) };
    });
    on('put', `${path}/ext/:ext`, (req) => {
      const { record, created } = core.upsertByExt(resource, param(req, 'ext'), body(req));
      return written(record, created && resource !== 'contact' ? 201 : 200);
    });
    on('get', `${path}/:id`, (req) => ({ json: present(resource, core.get(resource, param(req, 'id'))) }));
    on('put', `${path}/:id`, (req) => written(core.update(resource, param(req, 'id'), body(req)), resource === 'product' ? 201 : 200));
  }

  on('put', '/product/:id/inventory', (req) => {
    core.replaceInventory(param(req, 'id'), body(req).inventories);
    return { status: 200 };
  });

  on('get', '/category', () => ({ json: [...core.categories.values()] }));

  // Say "not modeled" instead of 404, which a client reads as "no such record".
  api.use(() => {
    throw new SalesbuildrWireError(501, 'This Salesbuildr operation is not implemented by the emulator.');
  });

  router.use((error: unknown, _req: Request, res: Response, _next: NextFunction) => {
    if (error instanceof SalesbuildrWireError) {
      for (const [name, value] of Object.entries(error.headers)) res.setHeader(name, value);
      res.status(error.status).json(error.toEnvelope());
      return;
    }
    res.status(500).json({ statusCode: 500, message: error instanceof Error ? error.message : String(error) });
  });
}
