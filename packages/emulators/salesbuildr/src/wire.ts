import express from 'express';
import type { NextFunction, Request, Response, Router } from 'express';
import { route } from '@alga-psa/emulator-host';
import type { HostEnv } from '@alga-psa/emulator-host';
import { SALESBUILDR_API_PATH, SalesbuildrWireError } from './core';
import type { SalesbuildrEmulatorCore, SalesbuildrEventType, SalesbuildrRecord, SalesbuildrWritableResource } from './core';
import { present } from './present';
import { sendEvent, startRetryPump } from './webhooks';

const body = (req: Request) => (req.body ?? {}) as Record<string, unknown>;
const param = (req: Request, name: string) => String(req.params[name]);

/**
 * The slice of Salesbuildr's public API AlgaPSA uses: companies, contacts,
 * products (single and batch), inventory, categories, opportunities, approved
 * quotes and the sync state shown on them. Point
 * `SALESBUILDR_API_BASE_URL` at this origin.
 */
export function wire(router: Router, core: SalesbuildrEmulatorCore, _env: HostEnv): void {
  startRetryPump(core);
  const api = express.Router();
  router.use(SALESBUILDR_API_PATH, express.json({ limit: '20mb' }), api);

  api.use((req, res, next) => {
    try {
      core.authenticate(req.headers['api-key']);
      core.requests.push({ method: req.method, path: req.path, body: req.method === 'GET' ? undefined : req.body });
      // Documented as not counted against the limit.
      if (!req.path.startsWith('/sync-state/')) for (const [name, value] of Object.entries(core.charge())) res.setHeader(name, value);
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

  /** Changes made through the API are announced like any other; nobody waits for the delivery. */
  const announce = (type: SalesbuildrEventType, record: SalesbuildrRecord, metadata?: Record<string, unknown>) => {
    if (core.webhooks.size > 0) void sendEvent(core, type, 'opportunity', record, metadata);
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

  // Win and lose exist by external identifier only.
  for (const [path, outcome] of [['win', 'won'], ['lose', 'lost']] as const) {
    on('post', `/opportunity/ext/:ext/${path}`, (req) => {
      const { record, oldStatusId } = core.closeOpportunity(param(req, 'ext'), outcome);
      announce('opportunity.status_changed', record, { oldStatusId, newStatusId: outcome });
      return { status: 201 };
    });
  }

  const resources: Array<[string, SalesbuildrWritableResource]> = [
    ['/company', 'company'], ['/contact', 'contact'], ['/product', 'product'], ['/opportunity', 'opportunity'],
  ];
  for (const [path, resource] of resources) {
    on('get', path, (req) => {
      const { results, total } = core.list(resource, req.query as Record<string, unknown>);
      const rows = results.map((record) => present(core, resource, record));
      const wrapped = resource === 'product' || resource === 'opportunity' || (resource === 'company' && core.config.companyListShape === 'object');
      return { json: wrapped ? { results: rows, total } : rows };
    });
    const written = (record: SalesbuildrRecord, status: number, created = false) => {
      if (resource === 'opportunity') announce(created ? 'opportunity.created' : 'opportunity.updated', record);
      return resource === 'contact' && !core.config.contactWritesReturnBody ? { status } : { status, json: present(core, resource, record) };
    };
    on('post', path, (req) => written(core.create(resource, body(req)), 201, true));
    on('get', `${path}/ext/:ext`, (req) => {
      const record = core.findByExt(resource, param(req, 'ext'));
      if (!record) throw new SalesbuildrWireError(404, `${resource} not found for provided ID`);
      return { json: present(core, resource, record) };
    });
    on('put', `${path}/ext/:ext`, (req) => {
      const { record, created } = core.upsertByExt(resource, param(req, 'ext'), body(req));
      return written(record, created && resource !== 'contact' ? 201 : 200, created);
    });
    on('get', `${path}/:id`, (req) => ({ json: present(core, resource, core.get(resource, param(req, 'id'))) }));
    on('put', `${path}/:id`, (req) => written(core.update(resource, param(req, 'id'), body(req)), resource === 'product' ? 201 : 200));
  }

  on('put', '/product/:id/inventory', (req) => {
    core.replaceInventory(param(req, 'id'), body(req).inventories);
    return { status: 200 };
  });

  // Before `/quote/:id`, so the literal path wins. A bare array, unlike the other lists.
  on('get', '/quote/approved', (req) => ({
    json: core.approvedQuotes(req.query as Record<string, unknown>).map((record) => {
      const { items: _items, ...summary } = present(core, 'quote', record);
      return summary;
    }),
  }));
  on('get', '/quote/:id', (req) => ({ json: present(core, 'quote', core.get('quote', param(req, 'id'))) }));

  on('put', '/sync-state/:entityType/:id', (req) => {
    core.setSyncState(param(req, 'entityType'), param(req, 'id'), body(req));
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
