import { z } from 'zod';
import type { ControlRegistry } from '@alga-psa/emulator-host';
import { ControlError } from '@alga-psa/emulator-host';
import { SalesbuildrWireError } from './core';
import type { SalesbuildrConfig, SalesbuildrEmulatorCore, SalesbuildrResource } from './core';

async function control<T>(fn: () => T): Promise<T> {
  try {
    return fn();
  } catch (error) {
    if (error instanceof SalesbuildrWireError) throw new ControlError(error.status, error.message);
    throw error;
  }
}

const resourceParam = z.enum(['company', 'contact', 'product']);

export function register(reg: ControlRegistry, core: SalesbuildrEmulatorCore): void {
  reg.action({
    name: 'configure',
    description:
      'Set the accepted api-key, the rate limit (requestsPerWindow, 0 disables it; windowSeconds), maxPageSize — the largest page served whatever size was asked for — and the two readings of the spec a consumer must survive: companyListShape (array|object) and contactWritesReturnBody',
    params: z.object({
      apiKey: z.string().min(8).optional(),
      requestsPerWindow: z.number().int().min(0).max(100_000).optional(),
      windowSeconds: z.number().int().min(1).max(3600).optional(),
      maxPageSize: z.number().int().min(0).max(1000).optional(),
      companyListShape: z.enum(['array', 'object']).optional(),
      contactWritesReturnBody: z.boolean().optional(),
    }),
    run: (patch) => ({ ...core.configure(patch as Partial<SalesbuildrConfig>), apiKey: '••••' }),
  });

  reg.action({
    name: 'clear-records',
    description: 'Remove every company, contact, product, category and inventory, keeping the configuration',
    params: z.object({}),
    run: () => { core.clear(); return { cleared: true }; },
  });

  for (const resource of ['company', 'contact', 'product'] as const) {
    reg.seeder({
      name: resource,
      description: `Put a ${resource} in place as another system would have left it; externalIdentifiers is an object keyed by integration name. \`count\` seeds that many numbered copies`,
      params: z.object({ count: z.number().int().min(1).max(20_000).optional() }).passthrough(),
      run: (raw) => {
        const { count = 1, ...input } = raw as { count?: number } & Record<string, unknown>;
        const label = typeof input.name === 'string' ? input.name : resource;
        const records = Array.from({ length: count }, (_, index) =>
          core.seed(resource, count === 1 ? input : { ...input, id: undefined, name: `${label} ${index + 1}` }));
        return { created: records.length, records: records.slice(0, 50) };
      },
    });
  }

  reg.seeder({
    name: 'category',
    description: 'Create a product category (GET /category is read only for API callers)',
    params: z.object({ id: z.string().optional(), name: z.string().min(1), parentCategoryId: z.string().nullable().optional() }),
    run: (input) => ({ category: core.createCategory(input as { id?: string; name: string }) }),
  });

  reg.action({
    name: 'patch-record',
    description: 'Change fields of a record directly, as someone working in Salesbuildr would',
    params: z.object({ resource: resourceParam, id: z.string().min(1), patch: z.record(z.string(), z.unknown()) }),
    run: ({ resource, id, patch }) => control(() => Object.assign(core.get(resource as SalesbuildrResource, id as string), patch)),
  });

  reg.action({
    name: 'remove-record',
    description: 'Delete a record, so the next write by its id answers 404',
    params: z.object({ resource: resourceParam, id: z.string().min(1) }),
    run: ({ resource, id }) => ({ removed: core.records[resource as SalesbuildrResource].delete(id as string) }),
  });

  reg.action({
    name: 'clear-requests',
    description: 'Forget the request log, so a test can count what one sync sends',
    params: z.object({}),
    run: () => { core.requests.length = 0; return { cleared: true }; },
  });

  // ── Faults ─────────────────────────────────────────────────────────────

  reg.fault({
    name: 'operation-fault',
    description: 'Fail one operation ("PUT /company/:id", "POST /product/batch", a trailing-* prefix, or "*") N times with a status',
    params: z.object({
      operation: z.string(),
      status: z.number().int().min(400).max(599).default(500),
      message: z.string().default('Internal server error'),
      retryAfterSeconds: z.number().int().min(0).nullable().optional(),
      remaining: z.number().int().positive().default(1),
    }),
    arm: ({ operation, status, message, retryAfterSeconds, remaining }) => core.armFault({
      operation: operation ?? '*', status: status ?? 500, message: message ?? 'Internal server error',
      retryAfterSeconds: retryAfterSeconds ?? null, loseResponse: false, remaining: remaining ?? 1,
    }),
    disarm: () => { core.faults.length = 0; },
  });

  reg.fault({
    name: 'rate-limit',
    description: 'Answer the next N requests with 429 and Retry-After',
    params: z.object({ remaining: z.number().int().positive().default(1), retryAfterSeconds: z.number().int().min(0).default(1) }),
    arm: ({ remaining, retryAfterSeconds }) => core.armFault({
      operation: '*', status: 429, message: 'ThrottlerException: Too Many Requests',
      retryAfterSeconds: retryAfterSeconds ?? 1, loseResponse: false, remaining: remaining ?? 1,
    }),
    disarm: () => { core.faults.length = 0; },
  });

  reg.fault({
    name: 'lost-response',
    description: 'Perform the next N matching writes, then drop the connection before answering, so the caller cannot know they happened',
    params: z.object({ operation: z.string(), remaining: z.number().int().positive().default(1) }),
    arm: ({ operation, remaining }) => core.armFault({
      operation: operation ?? '*', status: 0, message: '', retryAfterSeconds: null, loseResponse: true, remaining: remaining ?? 1,
    }),
    disarm: () => { core.faults.length = 0; },
  });

  // ── State views ────────────────────────────────────────────────────────

  reg.stateView({ name: 'config', description: 'Rate limit, paging and response-shape settings (key masked)', get: () => ({ ...core.config, apiKey: '••••' }) });
  reg.stateView({ name: 'companies', description: 'Companies, including the number the API never returns', get: () => [...core.records.company.values()] });
  reg.stateView({ name: 'contacts', description: 'Contacts; `deleted` is set when isActive was last written false', get: () => [...core.records.contact.values()] });
  reg.stateView({ name: 'products', description: 'Products', get: () => [...core.records.product.values()] });
  reg.stateView({ name: 'categories', description: 'Product categories', get: () => [...core.categories.values()] });
  reg.stateView({ name: 'inventories', description: 'Inventories per product id', get: () => Object.fromEntries(core.inventories) });
  reg.stateView({ name: 'requests', description: 'Authenticated requests received, oldest first', get: () => core.requests });
  reg.stateView({ name: 'faults', description: 'Armed faults', get: () => core.faults });
}
