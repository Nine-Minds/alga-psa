import { z } from 'zod';
import type { ControlRegistry } from '@alga-psa/emulator-host';
import { ControlError } from '@alga-psa/emulator-host';
import { SalesbuildrWireError } from './core';
import { SALESBUILDR_EVENTS, SALESBUILDR_RESOURCES } from './core';
import type { SalesbuildrConfig, SalesbuildrEmulatorCore, SalesbuildrResource, SalesbuildrWebhookEndpoint } from './core';
import { deliver, flushDueRetries, sendEvent } from './webhooks';

async function control<T>(fn: () => T | Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (error) {
    if (error instanceof SalesbuildrWireError) throw new ControlError(error.status, error.message);
    throw error;
  }
}

const maskHeaders = (webhook: SalesbuildrWebhookEndpoint) => ({
  ...webhook, headers: Object.fromEntries(Object.keys(webhook.headers).map((name) => [name, '••••'])),
});

const resourceParam = z.enum(SALESBUILDR_RESOURCES);

export function register(reg: ControlRegistry, core: SalesbuildrEmulatorCore): void {
  reg.action({
    name: 'configure',
    description:
      'Set the accepted api-key, the rate limit (requestsPerWindow, 0 disables it; windowSeconds), maxPageSize — the largest page served whatever size was asked for — and the readings of the spec a consumer must survive: companyListShape (array|object), contactWritesReturnBody, opportunityWritesClearOmitted, closedOpportunityWinLose (refuse|accept) and orderedStatus',
    params: z.object({
      apiKey: z.string().min(8).optional(),
      requestsPerWindow: z.number().int().min(0).max(100_000).optional(),
      windowSeconds: z.number().int().min(1).max(3600).optional(),
      maxPageSize: z.number().int().min(0).max(1000).optional(),
      companyListShape: z.enum(['array', 'object']).optional(),
      contactWritesReturnBody: z.boolean().optional(),
      opportunityWritesClearOmitted: z.boolean().optional(),
      closedOpportunityWinLose: z.enum(['refuse', 'accept']).optional(),
      orderedStatus: z.string().min(1).optional(),
    }),
    run: (patch) => ({ ...core.configure(patch as Partial<SalesbuildrConfig>), apiKey: '••••' }),
  });

  reg.action({
    name: 'clear-records',
    description: 'Remove every record, category, inventory and pipeline stage, keeping the configuration and the webhooks',
    params: z.object({}),
    run: () => { core.clear(); return { cleared: true }; },
  });

  for (const resource of SALESBUILDR_RESOURCES) {
    reg.seeder({
      name: resource,
      description: `Put a ${resource} in place as another system would have left it; externalIdentifiers is an object keyed by integration name. ${
        resource === 'quote' ? 'companyId, contactId, opportunityId and an item\'s productId are returned as the records they name. ' : ''}\`count\` seeds that many numbered copies`,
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

  reg.seeder({
    name: 'pipeline-stage',
    description: 'Create an opportunity stage. The API has no list of stages; callers only see the ones opportunities are in',
    params: z.object({ id: z.string().optional(), name: z.string().min(1) }),
    run: (input) => ({ stage: core.createStage(input as { id?: string; name: string }) }),
  });

  reg.action({
    name: 'patch-record',
    description: 'Change fields of a record directly, as someone working in Salesbuildr would (statusId closes or reopens an opportunity), and send the matching webhook event',
    params: z.object({ resource: resourceParam, id: z.string().min(1), patch: z.record(z.string(), z.unknown()) }),
    run: ({ resource, id, patch }) => control(async () => {
      const changed = core.patch(resource as SalesbuildrResource, id as string, patch as Record<string, unknown>);
      return { record: changed.record, deliveries: await sendEvent(core, changed.event, resource as SalesbuildrResource, changed.record, changed.metadata) };
    }),
  });

  reg.action({
    name: 'remove-record',
    description: 'Delete a record, so the next write by its id answers 404',
    params: z.object({ resource: resourceParam, id: z.string().min(1) }),
    run: ({ resource, id }) => ({ removed: core.records[resource as SalesbuildrResource].delete(id as string) }),
  });

  // ── Quotes and webhooks ─────────────────────────────────────────────────

  reg.action({
    name: 'order-quote',
    description: 'The customer orders a quote: it becomes approved and ordered, and quote.ordered is sent',
    params: z.object({ id: z.string().min(1), approverName: z.string().optional(), approverEmail: z.string().optional() }),
    run: ({ id, approverName, approverEmail }) => control(async () => {
      const quote = core.orderQuote(id as string, { name: approverName as string | undefined, email: approverEmail as string | undefined });
      return { quote, deliveries: await sendEvent(core, 'quote.ordered', 'quote', quote) };
    }),
  });

  reg.action({
    name: 'set-webhook',
    description: 'Create or replace a webhook endpoint, as Settings → Webhooks in the portal does; there is no API for it. Headers are sent as given and nothing is signed',
    params: z.object({
      id: z.string().optional(), name: z.string().optional(), url: z.string().url(),
      subscribedEvents: z.array(z.enum(SALESBUILDR_EVENTS)).optional(), headers: z.record(z.string(), z.string()).optional(),
      timeout: z.number().int().min(1000).max(300_000).optional(), retryAttempts: z.number().int().min(0).max(10).optional(), isActive: z.boolean().optional(),
    }),
    run: (input) => ({ webhook: maskHeaders(core.setWebhook(input as Pick<SalesbuildrWebhookEndpoint, 'url'>)) }),
  });

  reg.action({
    name: 'remove-webhook',
    description: 'Delete a webhook endpoint; its waiting retries are dropped',
    params: z.object({ id: z.string().min(1) }),
    run: ({ id }) => ({ removed: core.webhooks.delete(id as string) }),
  });

  reg.action({
    name: 'redeliver',
    description: 'Send a recorded event again with the same eventId, which a consumer must recognise as a duplicate',
    params: z.object({ eventId: z.string().min(1) }),
    run: ({ eventId }) => control(async () => {
      const event = core.events.get(eventId as string);
      if (!event) throw new SalesbuildrWireError(404, 'Unknown eventId');
      return { deliveries: await deliver(core, event) };
    }),
  });

  reg.action({
    name: 'flush-retries',
    description: 'Send every retry that is due at the current (virtual) time; they also go out by themselves',
    params: z.object({}),
    run: async () => ({ deliveries: await flushDueRetries(core) }),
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

  reg.fault({
    name: 'drop-deliveries',
    description: 'The next N webhook deliveries never leave Salesbuildr and are not repeated, so only polling can find the change',
    params: z.object({ remaining: z.number().int().positive().default(1) }),
    arm: ({ remaining }) => { core.dropDeliveries = remaining ?? 1; },
    disarm: () => { core.dropDeliveries = 0; },
  });

  // ── State views ────────────────────────────────────────────────────────

  reg.stateView({ name: 'config', description: 'Rate limit, paging and response-shape settings (key masked)', get: () => ({ ...core.config, apiKey: '••••' }) });
  reg.stateView({ name: 'companies', description: 'Companies, including the number the API never returns', get: () => [...core.records.company.values()] });
  reg.stateView({ name: 'contacts', description: 'Contacts; `deleted` is set when isActive was last written false', get: () => [...core.records.contact.values()] });
  reg.stateView({ name: 'products', description: 'Products', get: () => [...core.records.product.values()] });
  reg.stateView({ name: 'categories', description: 'Product categories', get: () => [...core.categories.values()] });
  reg.stateView({ name: 'inventories', description: 'Inventories per product id', get: () => Object.fromEntries(core.inventories) });
  reg.stateView({ name: 'opportunities', description: 'Opportunities', get: () => [...core.records.opportunity.values()] });
  reg.stateView({ name: 'pipeline-stages', description: 'Opportunity stages', get: () => [...core.stages.values()] });
  reg.stateView({ name: 'quotes', description: 'Quotes with the ids they refer to', get: () => [...core.records.quote.values()] });
  reg.stateView({ name: 'sync-states', description: 'What was reported per record: ok, or the error Salesbuildr shows on it', get: () => Object.fromEntries(core.syncStates) });
  reg.stateView({ name: 'webhooks', description: 'Webhook endpoints (header values masked)', get: () => [...core.webhooks.values()].map(maskHeaders) });
  reg.stateView({ name: 'deliveries', description: 'Webhook deliveries, oldest first, with the answer each one got', get: () => core.deliveries });
  reg.stateView({ name: 'pending-retries', description: 'Refused deliveries waiting to be repeated', get: () => core.pendingRetries });
  reg.stateView({ name: 'requests', description: 'Authenticated requests received, oldest first', get: () => core.requests });
  reg.stateView({ name: 'faults', description: 'Armed faults', get: () => core.faults });
}
