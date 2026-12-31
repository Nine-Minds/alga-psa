import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Knex } from 'knex';
import { v4 as uuidv4 } from 'uuid';
import { tenantDb } from '@alga-psa/db';
import { createTestDbConnection, wireLocalTestDbEnv } from '../../actions/_dbTestUtils';
import { getTaxProviderDocument } from '../../repositories/taxProviderDocumentRepository';
import {
  claimTaxProviderOperation,
  enqueueTaxProviderOperation,
  listTaxProviderOperationsForInvoice,
  transitionTaxProviderOperation,
  type TaxProviderOperation,
  type TaxProviderOperationType,
} from '../../repositories/taxProviderOperationRepository';
import {
  calculateAndDistributeTax,
  getClientDetails,
  persistManualInvoiceCharges,
  updateInvoiceTotalsAndRecordTransaction,
} from '../../services/invoiceService';
import { TaxService } from '../../services/taxService';
import { createFakeTaxProvider } from '../../test-utils/fakeTaxProvider';
import { TaxProviderError } from './errors';
import { listTaxProviderOperationsNeedingAttention } from './listOperationsNeedingAttention';
import { registerTaxProviderOperationHandler, type TaxProviderOperationHandler } from './operationHandlers';
import {
  runTaxProviderOperations,
  taxProviderRetryDelayMs,
  tenantsWithDueTaxProviderOperations,
} from './operationWorker';
import { registerTaxProviderCalculateHandler } from './registerCalculateHandler';
import { getTaxProvider, registerTaxProvider } from './registry';

// Real Postgres and the fake provider. Set TEST_DB_PORT and a private TEST_DB_NAME (test_*).

let db: Knex;
const tenantA = uuidv4();
const tenantB = uuidv4();
const userId = uuidv4();

interface Seed { clientId: string; serviceId: string }
const seeds = new Map<string, Seed>();

const fake = createFakeTaxProvider();
/** Which tenant's provider each calculated document code was sent to. */
let sent: Array<{ providerTenant: string; documentCode: string }> = [];
const unregisterProvider = registerTaxProvider({
  id: 'fake',
  async forTenant(tenant) {
    const provider = await fake.definition.forTenant(tenant);
    return {
      ...provider,
      calculate(input) {
        sent.push({ providerTenant: tenant, documentCode: input.documentCode });
        return provider.calculate(input);
      },
    };
  },
});

let removers: Array<() => void> = [];
const handle = (operation: TaxProviderOperationType, handler: TaxProviderOperationHandler) =>
  removers.push(registerTaxProviderOperationHandler(operation, handler));

async function seedTenant(tenant: string) {
  const [serviceTypeId, rateId, serviceId, clientId] = [uuidv4(), uuidv4(), uuidv4(), uuidv4()];
  await db('tenants').insert({
    tenant, client_name: 'Tax worker', email: `worker-${tenant.slice(0, 8)}@example.invalid`,
    created_at: db.fn.now(), updated_at: db.fn.now(),
  });
  await db('service_types').insert({ tenant, id: serviceTypeId, name: 'Managed', order_number: 1 });
  await db('tax_regions').insert({ tenant, region_code: 'US-NY', region_name: 'US-NY' });
  await db('tax_rates').insert({
    tenant, tax_rate_id: rateId, region_code: 'US-NY', tax_percentage: 8, start_date: '2020-01-01',
  });
  await db('service_catalog').insert({
    tenant, service_id: serviceId, service_name: 'Monitoring', billing_method: 'fixed',
    custom_service_type_id: serviceTypeId, tax_rate_id: rateId,
  });
  await db('clients').insert({ tenant, client_id: clientId, client_name: `Client ${tenant.slice(0, 8)}` });
  await db('client_billing_profiles').insert({
    tenant, billing_profile_id: uuidv4(), client_id: clientId, name: 'Default', is_default: true,
  });
  await db('client_tax_rates').insert({
    tenant, client_tax_rates_id: uuidv4(), client_id: clientId, tax_rate_id: rateId, is_default: true,
  });
  seeds.set(tenant, { clientId, serviceId });
}

/** A saved provider draft, which queues its own `calculate`. */
async function saveDraft(tenant = tenantA, rate = 10000) {
  const { clientId, serviceId } = seeds.get(tenant)!;
  const invoiceId = uuidv4();
  const number = `W-${invoiceId.slice(0, 8)}`;
  await db('invoices').insert({
    tenant, invoice_id: invoiceId, client_id: clientId, invoice_number: number, invoice_date: '2026-03-01',
    due_date: '2026-03-31', total_amount: 0, status: 'draft', is_manual: true, currency_code: 'USD',
    tax_provider: 'fake',
  });
  await db.transaction(async (trx) => {
    const client = await getClientDetails(trx, tenant, clientId);
    await persistManualInvoiceCharges(
      trx, invoiceId, [{ service_id: serviceId, rate, quantity: 1, description: 'Line' }] as any,
      client, { user: { id: userId } } as any, tenant,
    );
    await calculateAndDistributeTax(trx, invoiceId, client, new TaxService(), tenant);
    await updateInvoiceTotalsAndRecordTransaction(trx, invoiceId, client, tenant, number);
  });
  return invoiceId;
}

/** Queued rows alone: the queue has no foreign key to invoices. */
async function queue(types: TaxProviderOperationType[], tenant = tenantA, invoiceId: string = uuidv4()) {
  for (const operation of types) {
    await db.transaction((trx) => enqueueTaxProviderOperation(trx, tenant, {
      invoiceId, provider: 'fake', documentCode: invoiceId, operation,
    }));
  }
  return invoiceId;
}

const operations = (invoiceId: string, tenant = tenantA) =>
  listTaxProviderOperationsForInvoice(db, tenant, invoiceId);
const statuses = async (invoiceId: string, tenant = tenantA) =>
  (await operations(invoiceId, tenant)).map((op) => op.status);
const run = (tenant = tenantA, options = {}) => runTaxProviderOperations(db, tenant, options);
const makeDue = () => db('tax_provider_operations').where({ status: 'pending' }).update({ next_attempt_at: db.fn.now() });
const age = (operationId: string) => db('tax_provider_operations')
  .where({ operation_id: operationId }).update({ updated_at: db.raw("now() - interval '10 minutes'") });
const wakes = async () =>
  (await tenantsWithDueTaxProviderOperations(tenantDb(db, 'fanout'))).map((row) => row.tenant).sort();
const money = async (invoiceId: string, tenant = tenantA) => {
  const invoice = await db('invoices').where({ tenant, invoice_id: invoiceId }).first();
  const ledger = await db('transactions').where({ tenant, invoice_id: invoiceId });
  return {
    header: [Number(invoice.subtotal), Number(invoice.tax), Number(invoice.total_amount)],
    ledger: ledger.reduce((sum, row) => sum + Number(row.amount), 0),
  };
};
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const gateway = () => {
  let release!: () => void;
  const opened = new Promise<void>((resolve) => { release = resolve; });
  return { opened, release };
};
const until = async (check: () => boolean | Promise<boolean>) => {
  for (let i = 0; i < 500; i += 1) {
    if (await check()) return;
    await sleep(10);
  }
  throw new Error('condition not reached');
};
const rejected = () => new TaxProviderError('Bad address.', { reason: 'invalid_address' });

beforeAll(async () => {
  wireLocalTestDbEnv();
  db = await createTestDbConnection();
  await seedTenant(tenantA);
  await seedTenant(tenantB);
  await db('users').insert({
    tenant: tenantA, user_id: userId, username: `w-${userId.slice(0, 8)}`,
    email: `w-${userId.slice(0, 8)}@example.invalid`, hashed_password: 'x', user_type: 'internal',
  });
}, 600_000);

beforeEach(async () => {
  removers.forEach((remove) => remove());
  removers = [registerTaxProviderCalculateHandler()];
  sent = [];
  fake.setFault(null);
  await db('tax_provider_operations').del();
});

afterAll(async () => {
  removers.forEach((remove) => remove());
  unregisterProvider();
  await db?.destroy();
});

describe('a provider outage', () => {
  it('leaves the draft pending, then gives it its tax once the provider returns', async () => {
    const invoiceId = await saveDraft();
    fake.setFault('down');

    expect(await run()).toMatchObject({ claimed: 1, retrying: 1 });
    expect(await operations(invoiceId)).toMatchObject([
      { status: 'pending', attempts: 1, lastError: 'The fake provider is down.' },
    ]);
    // Not due yet: nothing spins.
    expect(await wakes()).toEqual([]);
    expect(await run()).toMatchObject({ claimed: 0 });

    fake.setFault(null);
    await makeDue();
    expect(await wakes()).toEqual([tenantA]);
    expect(await run()).toMatchObject({ claimed: 1, succeeded: 1 });
    expect(await operations(invoiceId)).toMatchObject([{ status: 'succeeded', attempts: 2, lastError: null }]);
    expect(await money(invoiceId)).toEqual({ header: [10000, 1000, 11000], ledger: 11000 });
  });

  it('ends in one correct result after a lost answer', async () => {
    const invoiceId = await saveDraft();
    fake.setFault('lost_response', { times: 1 });

    expect(await run()).toMatchObject({ retrying: 1 });
    await makeDue();
    expect(await run()).toMatchObject({ succeeded: 1 });

    expect(sent).toHaveLength(2);
    expect(fake.documents(tenantA).get(invoiceId)).toMatchObject({ status: 'calculated' });
    expect(await money(invoiceId)).toEqual({ header: [10000, 1000, 11000], ledger: 11000 });
  });

  it('stops for a person when the provider refuses, keeping the error', async () => {
    const invoiceId = await queue(['commit']);
    handle('commit', async () => { throw rejected(); });

    expect(await run()).toMatchObject({ needsAttention: 1 });
    expect(await operations(invoiceId)).toMatchObject([{ status: 'needs_attention', lastError: 'Bad address.' }]);
    await makeDue();
    expect(await run()).toMatchObject({ claimed: 0 });
  });
});

describe('retry delays', () => {
  it('doubles from 30 seconds to a 15 minute cap, never under retryAfterMs', () => {
    expect([1, 2, 3, 4, 5, 6, 7, 500].map((attempts) => taxProviderRetryDelayMs(attempts) / 1000))
      .toEqual([30, 60, 120, 240, 480, 900, 900, 900]);
    expect(taxProviderRetryDelayMs(1, 3_600_000)).toBe(3_600_000);
    expect(taxProviderRetryDelayMs(3, 5_000)).toBe(120_000);
  });

  it('writes the delay by the database clock, treating an unexpected throw as unknown', async () => {
    const invoiceId = await queue(['commit']);
    let error: Error = new Error('socket hang up');
    handle('commit', async () => { throw error; });
    const delaySeconds = async () => Number((await db('tax_provider_operations')
      .where({ invoice_id: invoiceId })
      .first(db.raw('extract(epoch from next_attempt_at - updated_at) as delay'))).delay);

    for (const expected of [30, 60, 120]) {
      await makeDue();
      expect(await run()).toMatchObject({ retrying: 1 });
      expect(await delaySeconds()).toBeCloseTo(expected, 0);
    }
    error = new TaxProviderError('Slow down.', { reason: 'unavailable', retryable: true, retryAfterMs: 7_200_000 });
    await makeDue();
    await run();
    expect(await delaySeconds()).toBeCloseTo(7200, 0);
  });
});

describe('order and limits', () => {
  it('runs each invoice in order under racing workers', async () => {
    const invoices = await Promise.all(Array.from({ length: 6 }, () => queue(['commit', 'reopen', 'void'])));
    const events: string[] = [];
    const busy = new Set<string>();
    let overlapped = false;
    const record: TaxProviderOperationHandler = async ({ operation }) => {
      if (busy.has(operation.invoiceId)) overlapped = true;
      busy.add(operation.invoiceId);
      await sleep(5 + Math.random() * 20);
      events.push(`${operation.invoiceId}:${operation.operation}`);
      busy.delete(operation.invoiceId);
    };
    for (const type of ['commit', 'reopen', 'void'] as const) handle(type, record);

    await Promise.all(Array.from({ length: 5 }, () => run()));
    await run();

    expect(overlapped).toBe(false);
    expect(events).toHaveLength(18);
    for (const invoiceId of invoices) {
      expect(events.filter((event) => event.startsWith(invoiceId)).map((event) => event.split(':')[1]))
        .toEqual(['commit', 'reopen', 'void']);
    }
  });

  it('runs different invoices in parallel up to the cap', async () => {
    for (let i = 0; i < 7; i += 1) await queue(['commit']);
    let running = 0;
    let peak = 0;
    handle('commit', async () => {
      peak = Math.max(peak, ++running);
      await sleep(40);
      running -= 1;
    });

    expect(await run(tenantA, { concurrency: 3 })).toMatchObject({ claimed: 7, succeeded: 7 });
    expect(peak).toBe(3);
  });

  it('starts nothing after its budget, and stops waiting after the drain timeout', async () => {
    const first = await queue(['commit']);
    const second = await queue(['commit']);
    const held = gateway();
    handle('commit', () => held.opened);

    expect(await run(tenantA, { claimBudgetMs: 0 })).toMatchObject({ claimed: 0 });
    expect(await run(tenantA, { concurrency: 1, drainTimeoutMs: 100 })).toMatchObject({ claimed: 1, succeeded: 0 });
    // The one still going keeps its place under the cap.
    expect(await run(tenantA, { concurrency: 1 })).toMatchObject({ claimed: 0 });

    held.release();
    await until(async () => (await statuses(first))[0] === 'succeeded' || (await statuses(second))[0] === 'succeeded');
  });
});

describe('a worker that died or is slow', () => {
  it('has its operation reclaimed, and cannot record an outcome afterwards', async () => {
    const invoiceId = await queue(['commit']);
    const [queued] = await operations(invoiceId);
    const dead = (await claimTaxProviderOperation(db, tenantA, queued))!;
    let calls = 0;
    handle('commit', async () => { calls += 1; });

    expect(await run()).toMatchObject({ claimed: 0 });
    expect(await wakes()).toEqual([]);

    await age(dead.operationId);
    expect(await wakes()).toEqual([tenantA]);
    expect(await run()).toMatchObject({ claimed: 1, succeeded: 1 });
    expect(calls).toBe(1);
    expect(await operations(invoiceId)).toMatchObject([{ status: 'succeeded', attempts: 2 }]);
    expect(await transitionTaxProviderOperation(db, tenantA, dead.operationId, {
      from: 'running', to: 'needs_attention', attempts: dead.attempts, lastError: 'late',
    })).toBeNull();
  });

  it('is not run alongside while it is still alive', async () => {
    const invoiceId = await queue(['commit']);
    const held = gateway();
    let calls = 0;
    handle('commit', async () => { calls += 1; await held.opened; });
    const timing = { heartbeatMs: 50, staleAfterMs: 500 };

    const slow = run(tenantA, timing);
    await until(() => calls === 1);
    await sleep(1200);
    expect(await run(tenantA, timing)).toMatchObject({ claimed: 0 });

    held.release();
    expect(await slow).toMatchObject({ succeeded: 1 });
    expect(await statuses(invoiceId)).toEqual(['succeeded']);
    expect(calls).toBe(1);
  });

  it('cannot be claimed from a listing that is out of date', async () => {
    const invoiceId = await queue(['commit']);
    const [listed] = await operations(invoiceId);
    handle('commit', async () => { throw new Error('again'); });
    await run();
    await makeDue();

    expect(await claimTaxProviderOperation(db, tenantA, listed)).toBeNull();
  });
});

describe('a stopped calculation', () => {
  async function stoppedThen(later: TaxProviderOperationType[]) {
    const invoiceId = await queue(['calculate']);
    const [first] = await operations(invoiceId);
    const claimed = (await claimTaxProviderOperation(db, tenantA, first))!;
    await transitionTaxProviderOperation(db, tenantA, claimed.operationId, {
      from: 'running', to: 'needs_attention', attempts: claimed.attempts, lastError: 'Bad address.',
    });
    await queue(later, tenantA, invoiceId);
    return invoiceId;
  }

  it('is superseded by a newer one, which gives the corrected draft its tax', async () => {
    const invoiceId = await saveDraft();
    handle('calculate', async () => { throw rejected(); });
    await run();
    expect(await statuses(invoiceId)).toEqual(['needs_attention']);

    removers.push(registerTaxProviderCalculateHandler());
    await queue(['calculate'], tenantA, invoiceId);
    expect(await wakes()).toEqual([tenantA]);
    expect(await run()).toMatchObject({ claimed: 1, succeeded: 1 });

    expect(await statuses(invoiceId)).toEqual(['cancelled', 'succeeded']);
    expect(await getTaxProviderDocument(db, tenantA, invoiceId)).toMatchObject({ status: 'calculated' });
  });

  it.each(['commit', 'void', 'reopen', 'refund'] as const)('is never skipped to reach a %s', async (type) => {
    let calls = 0;
    handle(type, async () => { calls += 1; });
    handle('calculate', async () => { calls += 1; });
    const invoiceId = await stoppedThen([type, 'calculate']);

    expect(await run()).toMatchObject({ claimed: 0 });
    expect(await statuses(invoiceId)).toEqual(['needs_attention', 'pending', 'pending']);
    expect(calls).toBe(0);
  });

  it('leaves a stopped commit blocking everything after it', async () => {
    const invoiceId = await queue(['commit', 'calculate', 'void']);
    let later = 0;
    handle('commit', async () => { throw rejected(); });
    handle('calculate', async () => { later += 1; });
    handle('void', async () => { later += 1; });

    await run();
    await run();

    expect(await statuses(invoiceId)).toEqual(['needs_attention', 'pending', 'pending']);
    expect(later).toBe(0);
    expect(await wakes()).toEqual([]);
  });
});

describe('an operation with no handler', () => {
  it('stays queued untouched, blocking its own invoice only', async () => {
    const waiting = await queue(['commit', 'calculate']);
    expect(await wakes()).toEqual([]);
    const other = await saveDraft();

    expect(await run()).toMatchObject({ claimed: 1, succeeded: 1 });

    expect(await statuses(other)).toEqual(['succeeded']);
    expect(await operations(waiting)).toMatchObject([
      { status: 'pending', attempts: 0 }, { status: 'pending', attempts: 0 },
    ]);
  });
});

describe('two tenants', () => {
  it('never reach each other’s provider', async () => {
    const mine = await saveDraft(tenantA, 10000);
    const theirs = await saveDraft(tenantB, 20000);
    expect(await wakes()).toEqual([tenantA, tenantB].sort());

    expect(await run(tenantA)).toMatchObject({ claimed: 1, succeeded: 1 });
    expect(await statuses(theirs, tenantB)).toEqual(['pending']);
    expect(await run(tenantB)).toMatchObject({ claimed: 1, succeeded: 1 });

    expect(sent).toEqual([
      { providerTenant: tenantA, documentCode: mine },
      { providerTenant: tenantB, documentCode: theirs },
    ]);
    expect([...fake.documents(tenantA).keys()]).not.toContain(theirs);
    expect([...fake.documents(tenantB).keys()]).toEqual([theirs]);
    await expect(getTaxProvider('fake', '')).rejects.toThrow('tenant');
  });
});

describe('which tenants a run wakes', () => {
  it('is none with nothing queued, or with only finished, stopped or waiting work', async () => {
    expect(await wakes()).toEqual([]);
    handle('commit', async () => {});
    const invoiceId = await queue(['commit']);
    for (const status of ['succeeded', 'cancelled', 'needs_attention']) {
      await db('tax_provider_operations').where({ invoice_id: invoiceId }).update({ status });
      expect(await wakes()).toEqual([]);
    }
    await db('tax_provider_operations').where({ invoice_id: invoiceId })
      .update({ status: 'pending', next_attempt_at: db.raw("now() + interval '1 minute'") });
    // A later operation that is due does not count while the earlier one waits.
    await queue(['commit'], tenantA, invoiceId);
    expect(await wakes()).toEqual([]);
  });
});

describe('operations needing a person', () => {
  it('lists stopped and long-failing ones for one tenant, with what identifies them', async () => {
    const stopped = await saveDraft();
    handle('calculate', async () => { throw rejected(); });
    await run();
    await queue(['commit'], tenantA, stopped);
    const stalled = await queue(['void']);
    const early = await queue(['void']);
    const set = (invoiceId: string, attempts: number) => db('tax_provider_operations')
      .where({ invoice_id: invoiceId }).update({ attempts, last_error: 'Down.' });
    await set(stalled, 8);
    await set(early, 7);
    await queue(['commit'], tenantB);
    await db('tax_provider_operations').where({ tenant: tenantB }).update({ status: 'needs_attention' });

    const { invoice_number } = await db('invoices').where({ tenant: tenantA, invoice_id: stopped }).first();
    const listed = await listTaxProviderOperationsNeedingAttention(db, tenantA);

    expect(listed).toEqual([
      expect.objectContaining({
        invoiceId: stopped, state: 'stopped', operation: 'calculate', invoiceNumber: invoice_number,
        clientId: seeds.get(tenantA)!.clientId, clientName: `Client ${tenantA.slice(0, 8)}`,
        lastError: 'Bad address.', nextAttemptAt: null, waitingBehind: 1,
      }),
      expect.objectContaining({
        invoiceId: stalled, state: 'retrying', invoiceNumber: null, clientName: null, attempts: 8, waitingBehind: 0,
      }),
    ]);
    expect(await listTaxProviderOperationsNeedingAttention(db, tenantA, { limit: 1, offset: 1 }))
      .toEqual([expect.objectContaining({ invoiceId: stalled })]);
  });
});
