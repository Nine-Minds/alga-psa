import { randomUUID } from 'node:crypto';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Event } from '@alga-psa/event-schemas';

/**
 * An auto-renewal announces itself with CONTRACT_UPDATED + CLIENT_CONTRACT_UPDATED. Both have
 * to survive the parse the event bus runs on every publish (`EventSchemas[type].parse`), which
 * sits INSIDE the publish try/catch: a payload the schema rejects is logged and dropped, so the
 * client-contract search index would keep the old end date and no subscriber would ever see the
 * renewal. `CLIENT_CONTRACT_UPDATED.userId` is `z.string().guid().optional()`, so a system
 * actor must OMIT it rather than send null.
 *
 * This test records what the handler publishes, replays it through the real
 * `buildWorkflowPayload` + the real schema, and hands the result to the real search index
 * subscriber. Nothing about the payload is restated here: the publisher's own helpers run.
 */
const mocks = vi.hoisted(() => ({
  createTenantKnex: vi.fn(),
  publishedWorkflow: [] as any[],
  publishedNonCatalog: [] as any[],
  upsertSearchDoc: vi.fn(),
  deleteSearchDoc: vi.fn(),
}));

vi.mock('@alga-psa/event-bus/publishers', () => ({
  publishWorkflowEvent: vi.fn(async (params: any) => {
    mocks.publishedWorkflow.push(params);
  }),
  publishNonCatalogWorkflowEvent: vi.fn(async (params: any) => {
    mocks.publishedNonCatalog.push(params);
  }),
}));

vi.mock('@alga-psa/db', () => ({
  createTenantKnex: mocks.createTenantKnex,
  withTransaction: vi.fn(async (knex: unknown, fn: (trx: unknown) => Promise<unknown>) => fn(knex)),
  resolveEffectiveTimeZone: vi.fn(async () => 'UTC'),
  tenantDb: (conn: any, tenant: string) => ({
    table: (t: string) => conn(t).where({ tenant }),
    unscoped: (t: string) => conn(t),
    tenantJoin: (q: any, t: string, _l?: any, _r?: any, o: any = {}) =>
      o?.type === 'left' ? (q.leftJoin?.(t) ?? q) : (q.join?.(t) ?? q),
  }),
}));

vi.mock('@alga-psa/core/logger', () => ({
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

vi.mock('@alga-psa/billing/services/prepaidBlockRenewalService', () => ({
  scheduleRenewalIssuancesForRolledCycle: vi.fn(async () => []),
}));

vi.mock('@alga-psa/billing/services/renewalServicePeriodRemainder', () => ({
  materializeRenewalServicePeriodRemainders: vi.fn(async () => undefined),
}));

vi.mock('@alga-psa/billing/actions/recurringServicePeriodSync', () => ({
  syncRecurringServicePeriodsForContract: vi.fn(async () => undefined),
}));

vi.mock('@shared/billingClients/contracts', () => ({
  checkAndReactivateExpiredContract: vi.fn(async () => undefined),
}));

vi.mock('@shared/services/tickets/createTicketWithSideEffects', () => ({
  createTicketWithSideEffects: vi.fn(async () => ({ ticketId: randomUUID(), ticketNumber: 'T-1' })),
}));

vi.mock('@alga-psa/search/upsert', () => ({
  upsertSearchDoc: mocks.upsertSearchDoc,
  deleteSearchDoc: mocks.deleteSearchDoc,
}));

import { buildWorkflowPayload } from '@alga-psa/event-schemas';
import { EventSchemas } from '@alga-psa/event-schemas/schemas/eventBusSchema';
import { clientContractIndexer } from '@alga-psa/search/indexers/client_contract';
import { processRenewalQueueHandler } from '@alga-psa/jobs/handlers/processRenewalQueueHandler';
import { handleSearchIndexEventForTest } from '../../../lib/eventBus/subscribers/searchIndexSubscriber';
import type { SearchDoc } from '@alga-psa/types';

const TENANT = 'd1f0a1b2-0000-4000-8000-000000000011';
const CLIENT_ID = 'd1f0a1b2-0000-4000-8000-0000000000c1';
const CONTRACT_ID = 'd1f0a1b2-0000-4000-8000-0000000000cc';
const CLIENT_CONTRACT_ID = 'd1f0a1b2-0000-4000-8000-0000000000a1';

const shiftDays = (days: number) => {
  const d = new Date();
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
};

/** Minimal knex stand-in: the extension pass scans, locks, updates and audits one row. */
function buildFakeKnex(row: Record<string, unknown>) {
  const makeBuilder = (table: string) => {
    const builder: any = {
      join: () => builder,
      leftJoin: () => builder,
      where: () => builder,
      whereRaw: () => builder,
      whereNotNull: () => builder,
      whereIn: () => builder,
      andWhere: () => builder,
      forUpdate: () => builder,
      forShare: () => builder,
      orderBy: () => builder,
      select: async () => (table === 'client_contracts as cc' ? [row] : []),
      first: async () => {
        if (table === 'client_contracts') return row;
        // The extension rechecks the header and tenant defaults under shared locks.
        if (table === 'contracts') return { status: row.contract_status };
        if (table === 'default_billing_settings') {
          return {
            default_renewal_mode: row.tenant_default_renewal_mode,
            default_notice_period_days: row.tenant_default_notice_period_days,
          };
        }
        throw new Error(`Unexpected first on ${table}`);
      },
      update: async () => undefined,
      insert: async () => undefined,
      then: (resolve: any, reject: any) =>
        Promise.resolve(table === 'client_contracts as cc' ? [row] : []).then(resolve, reject),
      catch: (reject: any) =>
        Promise.resolve(table === 'client_contracts as cc' ? [row] : []).catch(reject),
    };
    return builder;
  };
  const knex: any = (table: string) => makeBuilder(table);
  knex.schema = { hasColumn: async () => true, hasTable: async () => true };
  knex.raw = async () => ({ rows: [] });
  return knex;
}

/** The publish pipeline, with the publisher's own payload builder and the bus's own parse. */
function toWireEvent(params: { eventType: string; payload: Record<string, unknown>; ctx: any; idempotencyKey?: string }): Event {
  const ctx = params.idempotencyKey ? { ...params.ctx, idempotencyKey: params.idempotencyKey } : params.ctx;
  const payload = buildWorkflowPayload(params.payload, ctx);
  const event = {
    id: randomUUID(),
    eventType: params.eventType,
    timestamp: new Date().toISOString(),
    payload,
  } as Event;
  // Exactly the validation EventBus.publish runs before writing to the stream.
  (EventSchemas as any)[params.eventType].parse(event);
  return event;
}

describe('auto-renewal extension events are deliverable', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.publishedWorkflow.length = 0;
    mocks.publishedNonCatalog.length = 0;
    process.env.SEARCH_INDEX_LIVE = 'true';
  });

  it('publishes a CLIENT_CONTRACT_UPDATED the schema accepts, and the search subscriber indexes it', async () => {
    const endDate = shiftDays(0);
    const knex = buildFakeKnex({
      tenant: TENANT,
      client_contract_id: CLIENT_CONTRACT_ID,
      client_id: CLIENT_ID,
      contract_id: CONTRACT_ID,
      contract_name: 'Gold Support',
      client_name: 'Acme Corp',
      is_active: true,
      contract_status: 'active',
      status: 'pending',
      start_date: shiftDays(-364),
      end_date: endDate,
      renewal_mode: 'auto',
      use_tenant_renewal_defaults: false,
      notice_period_days: 0,
      renewal_term_months: 12,
      renewal_cycle_start: null,
      renewal_cycle_end: null,
      renewal_cycle_key: null,
      created_draft_contract_id: null,
      created_ticket_id: null,
      renewal_due_date_action_policy: 'queue_only',
      tenant_default_renewal_mode: 'manual',
      tenant_default_notice_period_days: 0,
      tenant_renewal_due_date_action_policy: 'queue_only',
    });
    mocks.createTenantKnex.mockResolvedValue({ knex, tenant: TENANT });

    await processRenewalQueueHandler({ tenantId: TENANT });

    // Both events the extension announces itself with pass the real schema.
    const contractUpdated = mocks.publishedWorkflow.find((p) => p.eventType === 'CONTRACT_UPDATED');
    expect(contractUpdated).toBeDefined();
    expect(() => toWireEvent(contractUpdated)).not.toThrow();

    const clientContractUpdated = mocks.publishedNonCatalog.find(
      (p) => p.eventType === 'CLIENT_CONTRACT_UPDATED',
    );
    expect(clientContractUpdated).toBeDefined();
    // A system actor identifies itself with actorType, not with a null user id.
    expect(clientContractUpdated.payload).not.toHaveProperty('userId');
    expect(clientContractUpdated.ctx.actor).toEqual({ actorType: 'SYSTEM' });

    const event = toWireEvent(clientContractUpdated);
    expect((event.payload as Record<string, unknown>).actorType).toBe('SYSTEM');

    // ... and the event reaches its subscriber: the client-contract search doc is re-indexed
    // with the renewed term.
    const doc: SearchDoc = {
      tenant: TENANT,
      objectType: 'client_contract',
      objectId: CLIENT_CONTRACT_ID,
      title: 'Acme Corp – Gold Support',
      url: `/msp/clients/${CLIENT_ID}/contracts/${CLIENT_CONTRACT_ID}`,
      acl: { requiredPermission: 'contract:read', clientScopeId: CLIENT_ID },
      sourceUpdatedAt: new Date(),
    };
    vi.spyOn(clientContractIndexer, 'loadOne').mockResolvedValue(doc);

    await handleSearchIndexEventForTest(event);

    expect(clientContractIndexer.loadOne).toHaveBeenCalledWith(knex, TENANT, CLIENT_CONTRACT_ID);
    expect(mocks.upsertSearchDoc).toHaveBeenCalledWith(knex, doc);
  });
});
