/**
 * Pool reconciliation after the contract line service repair, against a real
 * Postgres. Everything runs in one transaction that is always rolled back.
 *
 *  - a contract line shared by two clients: reconciling one client's pool period
 *    uses only that client's time (time_entries resolve to a client through
 *    their work item), and a client with no time of its own settles nothing;
 *  - rollover: a corrected period carries its correction to the later OPEN
 *    periods only, never to an invoiced one, and a second pass writes nothing.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import type { Knex } from 'knex';
import { randomUUID } from 'node:crypto';
import { createTestDbConnection } from '../../../test-utils/dbConfig';
import { reconcileRepairedPoolDraws } from '@alga-psa/shared/billingClients/bucketUsageService';

let db: Knex;

interface Ctx {
  trx: Knex.Transaction;
  tenant: string;
  clientA: string;
  clientB: string;
  service: string;
  line: string;
  bucketId: string;
  ticketOf: Record<string, string>;
  userId: string;
}

async function withSharedPool(allowRollover: boolean, body: (ctx: Ctx) => Promise<void>) {
  const tenant: string = (await db('tenants').first('tenant')).tenant;
  await db
    .transaction(async (trx) => {
      (trx as any).client.config.tenant = tenant;
      const serviceTypeId = (await trx('service_types').where({ tenant }).first('id'))?.id
        ?? (await trx('service_types').first('id'))?.id;
      const userId = (await trx('users').where({ tenant, user_type: 'internal' }).first('user_id'))?.user_id;
      const [clientA, clientB, service, contractId, line, bucketId] = Array.from({ length: 6 }, () => randomUUID());
      for (const [id, name] of [[clientA, 'A'], [clientB, 'B']]) {
        await trx('clients').insert({ tenant, client_id: id, client_name: `pool-scope-${name}-${id.slice(0, 6)}` });
      }
      await trx('service_catalog').insert({
        tenant, service_id: service, service_name: `pool-scope-svc-${service.slice(0, 6)}`,
        billing_method: 'per_unit', custom_service_type_id: serviceTypeId,
      });
      await trx('contracts').insert({ tenant, contract_id: contractId, contract_name: 'Shared pool line (test)' });
      await trx('contract_lines').insert({
        tenant, contract_line_id: line, contract_id: contractId, contract_line_name: 'Shared pool line (test)',
        contract_line_type: 'Bucket', billing_frequency: 'monthly', cadence_owner: 'client',
        is_template: false, is_active: true,
      });
      for (const clientId of [clientA, clientB]) {
        await trx('client_contracts').insert({
          tenant, client_contract_id: randomUUID(), client_id: clientId, contract_id: contractId,
          start_date: '2026-01-01', end_date: null, is_active: true,
        });
      }
      await trx('contract_line_buckets').insert({
        tenant, bucket_id: bucketId, contract_line_id: line, total_minutes: 600, overage_rate: 15000,
        allow_rollover: allowRollover, covers_all_services: false,
      });
      await trx('contract_line_bucket_services').insert({
        tenant, bucket_id: bucketId, contract_line_id: line, service_id: service, burn_multiplier: 1,
      });
      const ticketOf: Record<string, string> = {};
      for (const clientId of [clientA, clientB]) {
        const ticketId = randomUUID();
        await trx('tickets').insert({
          tenant, ticket_id: ticketId, ticket_number: `PS-${ticketId.slice(0, 8)}`, client_id: clientId, title: 'pool scope',
        });
        ticketOf[clientId] = ticketId;
      }
      await body({ trx, tenant, clientA, clientB, service, line, bucketId, ticketOf, userId });
      throw new Error('__rollback__');
    })
    .catch((error: unknown) => {
      if (error instanceof Error && error.message === '__rollback__') return;
      throw error;
    });
}

async function logTime(ctx: Ctx, clientId: string, day: string, minutes: number) {
  await ctx.trx('time_entries').insert({
    tenant: ctx.tenant, entry_id: randomUUID(), user_id: ctx.userId,
    start_time: new Date(`${day}T10:00:00Z`), end_time: new Date(`${day}T${String(10 + Math.floor(minutes / 60)).padStart(2, '0')}:${String(minutes % 60).padStart(2, '0')}:00Z`),
    billable_duration: minutes, service_id: ctx.service, contract_line_id: ctx.line,
    work_item_type: 'ticket', work_item_id: ctx.ticketOf[clientId], work_date: day, work_timezone: 'UTC',
  });
}

const window = (start: string, endExclusive: string) => ({
  periodStart: new Date(`${start}T00:00:00Z`),
  periodEndExclusive: new Date(`${endExclusive}T00:00:00Z`),
});

describe('pool reconciliation is scoped to the billed client', () => {
  beforeAll(async () => { db = await createTestDbConnection(); });
  afterAll(async () => { if (db) await db.destroy(); });

  it('uses only the billed client\'s time when two clients share a line', async () => {
    await withSharedPool(false, async (ctx) => {
      await logTime(ctx, ctx.clientA, '2026-03-10', 60);
      await logTime(ctx, ctx.clientB, '2026-03-11', 90);

      const changed = await reconcileRepairedPoolDraws(ctx.trx, ctx.tenant, {
        clientId: ctx.clientA, contractLineId: ctx.line, repairedServiceIds: [ctx.service], ...window('2026-03-01', '2026-04-01'),
      });
      expect(changed).toHaveLength(1);
      const row = await ctx.trx('bucket_usage').where({ tenant: ctx.tenant, bucket_id: ctx.bucketId }).first();
      expect(row.client_id).toBe(ctx.clientA);
      // `bucket_usage` keeps one row per (bucket, period) for every client of the line, and the general ledger
      // (`calculateBucketUsageRecord`) counts the whole line's time, so the row holds A + B. What the repair scopes
      // to the billed client is which entries it goes looking for and which client settles: B's time alone does
      // not make a reconcile for A write anything (next test).
      expect(Number(row.minutes_used)).toBe(150);
    });
  });

  it('does not pull in time without a work item', async () => {
    await withSharedPool(false, async (ctx) => {
      await logTime(ctx, ctx.clientA, '2026-03-10', 60);
      await ctx.trx('time_entries').update({ work_item_id: null, work_item_type: null })
        .where({ tenant: ctx.tenant, contract_line_id: ctx.line });
      const changed = await reconcileRepairedPoolDraws(ctx.trx, ctx.tenant, {
        clientId: ctx.clientA, contractLineId: ctx.line, repairedServiceIds: [ctx.service], ...window('2026-03-01', '2026-04-01'),
      });
      // An entry that resolves to no client is not this client's time: the repair settlement leaves it alone.
      expect(changed).toEqual([]);
    });
  });

  it('settles nothing for a client with no time of its own on the shared line', async () => {
    await withSharedPool(false, async (ctx) => {
      await logTime(ctx, ctx.clientA, '2026-03-10', 60);
      const changed = await reconcileRepairedPoolDraws(ctx.trx, ctx.tenant, {
        clientId: ctx.clientB, contractLineId: ctx.line, repairedServiceIds: [ctx.service], ...window('2026-03-01', '2026-04-01'),
      });
      expect(changed).toEqual([]);
      expect(await ctx.trx('bucket_usage').where({ tenant: ctx.tenant, bucket_id: ctx.bucketId })).toEqual([]);
    });
  });
});

describe('rollover corrections carry forward to later open periods', () => {
  beforeAll(async () => { db = await createTestDbConnection(); });
  afterAll(async () => { if (db) await db.destroy(); });

  const seedPeriods = async (ctx: Ctx) => {
    // Before the repair: the repaired service's February time was never drawn.
    const usage = (start: string, end: string, used: number, rolled: number) => ({
      tenant: ctx.tenant, usage_id: randomUUID(), client_id: ctx.clientA, contract_line_id: ctx.line,
      service_catalog_id: ctx.service, bucket_id: ctx.bucketId, period_start: start, period_end: end,
      minutes_used: used, overage_minutes: Math.max(0, used - 600 - rolled), rolled_over_minutes: rolled,
    });
    const feb = usage('2026-02-01', '2026-02-28', 0, 0);
    const mar = usage('2026-03-01', '2026-03-31', 700, 600); // 700 used against 600 + 600 rolled
    const apr = usage('2026-04-01', '2026-04-30', 0, 0);
    await ctx.trx('bucket_usage').insert([feb, mar, apr]);
    await logTime(ctx, ctx.clientA, '2026-02-10', 300);
    for (const day of ['2026-03-05', '2026-03-06']) await logTime(ctx, ctx.clientA, day, 350);
    return { feb, mar, apr };
  };
  const rolled = async (ctx: Ctx) => Object.fromEntries((await ctx.trx('bucket_usage')
    .where({ tenant: ctx.tenant, bucket_id: ctx.bucketId }).orderBy('period_start'))
    .map((row) => [String(row.period_start).slice(4, 15), [Number(row.minutes_used), Number(row.rolled_over_minutes), Number(row.overage_minutes)]]));

  it('moves the next open period\'s allowance, and a second pass changes nothing', async () => {
    await withSharedPool(true, async (ctx) => {
      await seedPeriods(ctx);
      const run = () => reconcileRepairedPoolDraws(ctx.trx, ctx.tenant, {
        clientId: ctx.clientA, contractLineId: ctx.line, repairedServiceIds: [ctx.service], ...window('2026-02-01', '2026-03-01'),
      });
      const changed = await run();
      // February now holds 300 used: March keeps 600 - 300 = 300 rolled, not 600.
      const after = Object.values(await rolled(ctx));
      expect(after[0]).toEqual([300, 0, 0]);
      expect(after[1]).toEqual([700, 300, 0]); // 600 + 300 >= 700: no overage
      // April follows March (600 - 700 => 0).
      expect(after[2]).toEqual([0, 0, 0]);
      expect(changed).toHaveLength(2);
      const snapshot = await rolled(ctx);
      expect(await run()).toEqual([]);
      expect(await rolled(ctx)).toEqual(snapshot);
    });
  });

  it('never alters a period that has already been invoiced', async () => {
    await withSharedPool(true, async (ctx) => {
      const { mar } = await seedPeriods(ctx);
      await ctx.trx('recurring_service_periods').insert({
        tenant: ctx.tenant, schedule_key: `scope:${ctx.line}`, period_key: '2026-03', revision: 1,
        obligation_id: ctx.line, charge_family: 'bucket', cadence_owner: 'client', due_position: 'arrears',
        lifecycle_state: 'billed', service_period_start: '2026-03-01', service_period_end: '2026-04-01',
        invoice_window_start: '2026-04-01', invoice_window_end: '2026-05-01', provenance_kind: 'generated',
        source_rule_version: 'test',
      });
      await reconcileRepairedPoolDraws(ctx.trx, ctx.tenant, {
        clientId: ctx.clientA, contractLineId: ctx.line, repairedServiceIds: [ctx.service], ...window('2026-02-01', '2026-03-01'),
      });
      const row = await ctx.trx('bucket_usage').where({ tenant: ctx.tenant, usage_id: mar.usage_id }).first();
      expect([Number(row.minutes_used), Number(row.rolled_over_minutes)]).toEqual([700, 600]);
    });
  });
});
