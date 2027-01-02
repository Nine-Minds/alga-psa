import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Knex } from 'knex';
import { v4 as uuidv4 } from 'uuid';

import { createTestDbConnection, wireLocalTestDbEnv } from '../../../../test-utils/dbConfig';
import {
  createTestService,
  setupClientTaxConfiguration,
  type BillingFixtureContext,
} from '../../../../test-utils/billingTestHelpers';

/**
 * Slice S9 integration tests: voiding or deleting a provider invoice voids it
 * in the provider asynchronously through `tax_provider_operations`, strictly
 * ordered behind any earlier `commit`.
 */

const state = vi.hoisted(() => ({
  db: null as any,
  tenant: '',
  userId: '',
}));

vi.mock('../../../lib/eventBus/publishers', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  publishEvent: vi.fn().mockResolvedValue(undefined),
  publishWorkflowEvent: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('@alga-psa/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@alga-psa/auth')>()),
  withAuth: (fn: any) => (...args: any[]) =>
    fn({ user_id: state.userId, user_type: 'internal', roles: [] }, { tenant: state.tenant }, ...args),
  getSession: async () => ({ user: { id: state.userId, tenant: state.tenant } }),
}));
vi.mock('@alga-psa/auth/withAuth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@alga-psa/auth/withAuth')>()),
  withAuth: (fn: any) => (...args: any[]) =>
    fn({ user_id: state.userId, user_type: 'internal', roles: [] }, { tenant: state.tenant }, ...args),
}));
vi.mock('@alga-psa/auth/rbac', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@alga-psa/auth/rbac')>()),
  hasPermission: async () => true,
}));
vi.mock('@/lib/auth/rbac', () => ({ hasPermission: async () => true }));
vi.mock('@alga-psa/db', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@alga-psa/db')>()),
  createTenantKnex: async () => ({ knex: state.db, tenant: state.tenant }),
}));
vi.mock('@/lib/db/db', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  getConnection: async () => state.db,
}));
vi.mock('@alga-psa/core/features', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@alga-psa/core/features')>()),
  isFeatureFlagEnabled: async () => true,
}));

import { tenantDb, withTransaction } from '@alga-psa/db';
import { deleteInvoiceWithKnex, finalizeInvoiceWithKnex } from '@alga-psa/billing/actions/invoiceModification';
import { generateManualInvoice } from '@alga-psa/billing/actions/manualInvoiceActions';
import { voidInvoice } from '@alga-psa/billing/actions/voidInvoiceActions';
import { InvoiceNotDraftError } from '@alga-psa/billing/lib/invoiceDeletionErrors';
import { voidInvoiceLocally } from '@alga-psa/billing/lib/invoiceVoidCore';
import { listTaxProviderOperationsNeedingAttention } from '@alga-psa/billing/lib/tax-provider/listOperationsNeedingAttention';
import {
  runTaxProviderOperations,
  tenantsWithDueTaxProviderOperations,
} from '@alga-psa/billing/lib/tax-provider/operationWorker';
import { registerTaxProviderCalculateHandler } from '@alga-psa/billing/lib/tax-provider/registerCalculateHandler';
import { registerTaxProviderCommitHandler } from '@alga-psa/billing/lib/tax-provider/registerCommitHandler';
import { registerTaxProviderVoidHandler } from '@alga-psa/billing/lib/tax-provider/registerVoidHandler';
import { registerTaxProvider } from '@alga-psa/billing/lib/tax-provider/registry';
import type { TaxProvider, TaxProviderVoidInput } from '@alga-psa/billing/lib/tax-provider/types';
import { getTaxProviderDocument } from '@alga-psa/billing/repositories/taxProviderDocumentRepository';
import {
  claimTaxProviderOperation,
  enqueueTaxProviderOperation,
  listTaxProviderOperationsForInvoice,
} from '@alga-psa/billing/repositories/taxProviderOperationRepository';
import { applyExternalVoidToInvoice } from '@alga-psa/billing/services/accountingSync/externalVoidApplier';
import { createFakeTaxProvider } from '@alga-psa/billing/test-utils/fakeTaxProvider';
import { InvoiceService } from '@/lib/api/services/InvoiceService';

let db: Knex;
const tenant = uuidv4();
const userId = uuidv4();
let taxRateId: string;
let ratedService: string;

const fake = createFakeTaxProvider();
let events: Array<{ op: 'commit' | 'void'; documentCode: string; reason?: TaxProviderVoidInput['reason'] }> = [];
let commitGate: Promise<void> | null = null;
let onCommitStarted: (() => void) | null = null;

const unregisterProvider = registerTaxProvider({
  id: 'fake',
  async forTenant(forTenant): Promise<TaxProvider> {
    const provider = await fake.definition.forTenant(forTenant);
    return {
      ...provider,
      async commit(ref) {
        onCommitStarted?.();
        const gate = commitGate;
        if (gate) await gate;
        const result = await provider.commit(ref);
        events.push({ op: 'commit', documentCode: ref.documentCode });
        return result;
      },
      async void(input) {
        const result = await provider.void(input);
        events.push({ op: 'void', documentCode: input.documentCode, reason: input.reason });
        return result;
      },
    };
  },
});

const fixtures = (clientId: string) => ({
  db,
  tenantId: tenant,
  clientId,
  createEntity: async () => { throw new Error('not used'); },
}) as unknown as BillingFixtureContext;

async function insertClient() {
  const clientId = uuidv4();
  const profileId = uuidv4();
  await db('clients').insert({ tenant, client_id: clientId, client_name: `Client ${clientId.slice(0, 8)}` });
  await db('client_billing_profiles').insert({
    tenant, billing_profile_id: profileId, client_id: clientId, name: 'Default', is_default: true,
  });
  await setupClientTaxConfiguration(fixtures(clientId), { clientId });
  await db('client_locations').insert({
    tenant, location_id: uuidv4(), client_id: clientId, address_line1: '1 Main St', city: 'Albany',
    country_code: 'US', country_name: 'United States', is_billing_address: true, is_default: true,
    email: 'billing@example.invalid',
  });
  return { clientId, profileId };
}

async function createDraft(clientId: string) {
  const result = await generateManualInvoice({
    clientId,
    items: [{ service_id: ratedService, rate: 10000, quantity: 1, description: 'Work' }] as any,
  });
  if (!result.success) throw new Error((result as { message: string }).message);
  return result.invoice;
}

async function createFinalizedProviderInvoice() {
  const { clientId } = await insertClient();
  const invoice = await createDraft(clientId);
  await finalizeInvoiceWithKnex(invoice.invoice_id, db, tenant, userId, {
    internalValidation: true,
    skipAutoApply: true,
  });
  return { clientId, invoiceId: invoice.invoice_id as string, invoiceNumber: invoice.invoice_number as string };
}

async function createInternalInvoice(finalized: boolean) {
  const { clientId } = await insertClient();
  await db('tenant_settings').where({ tenant }).update({ default_tax_provider: null });
  try {
    const invoice = await createDraft(clientId);
    if (finalized) {
      await finalizeInvoiceWithKnex(invoice.invoice_id, db, tenant, userId, {
        internalValidation: true,
        skipAutoApply: true,
      });
    }
    return { clientId, invoiceId: invoice.invoice_id as string };
  } finally {
    await db('tenant_settings').where({ tenant }).update({ default_tax_provider: 'fake' });
  }
}

function restInvoiceService() {
  const invoices = new InvoiceService();
  vi.spyOn(invoices as any, 'getKnex').mockResolvedValue({ knex: db, tenant });
  vi.spyOn(invoices as any, 'validatePermissions').mockResolvedValue(undefined);
  return invoices;
}

const restContext = () => ({
  tenant,
  userId,
  user: { user_id: userId, tenant, user_type: 'internal' },
} as any);

const opsFor = (invoiceId: string) => listTaxProviderOperationsForInvoice(db, tenant, invoiceId);
const makeDue = () => db('tax_provider_operations')
  .where({ tenant, status: 'pending' })
  .update({ next_attempt_at: db.fn.now() });
const runWorker = async () => {
  await makeDue();
  return runTaxProviderOperations(db, tenant);
};

let removers: Array<() => void> = [];

beforeAll(async () => {
  wireLocalTestDbEnv();
  db = await createTestDbConnection();
  Object.assign(state, { db, tenant, userId });

  const serviceTypeId = uuidv4();
  taxRateId = uuidv4();
  await db('tenants').insert({
    tenant, client_name: 'Tax void/delete', email: `tvd-${tenant.slice(0, 8)}@example.invalid`,
    created_at: db.fn.now(), updated_at: db.fn.now(),
  });
  await db('users').insert({
    tenant, user_id: userId, username: `tvd-${userId.slice(0, 8)}`,
    email: `tvd-${userId.slice(0, 8)}@example.invalid`, hashed_password: 'x', user_type: 'internal',
  });
  await db('next_number').insert({ tenant, entity_type: 'INVOICE', prefix: 'INV-' });
  await db('tenant_settings').insert({ tenant, default_tax_provider: 'fake' }).onConflict('tenant').merge();
  await db('service_types').insert({ tenant, id: serviceTypeId, name: 'Managed', order_number: 1 });
  await db('tax_regions').insert({ tenant, region_code: 'US-NY', region_name: 'US-NY' });
  await db('tax_rates').insert({
    tenant, tax_rate_id: taxRateId, region_code: 'US-NY', tax_percentage: 8, start_date: '2020-01-01',
  });
  ratedService = await createTestService(fixtures(''), {
    service_name: `Rated ${uuidv4().slice(0, 6)}`,
    billing_method: 'fixed',
    default_rate: 10000,
    tax_rate_id: taxRateId,
  });

  removers = [
    registerTaxProviderCalculateHandler(),
    registerTaxProviderCommitHandler(),
    registerTaxProviderVoidHandler(),
  ];
}, 600_000);

beforeEach(async () => {
  events = [];
  commitGate = null;
  onCommitStarted = null;
  fake.setFault(null);
  await db('tax_provider_operations').where({ tenant }).del();
});

afterAll(async () => {
  removers.forEach((remove) => remove());
  unregisterProvider();
  await db?.destroy();
});

describe('PRD §6 test 6 — finalize then immediate void', () => {
  it('queues commit before void, never lets void overtake commit under concurrent workers, and ends voided with committed_at preserved', async () => {
    const { invoiceId, invoiceNumber, clientId } = await createFinalizedProviderInvoice();

    const voidResult = await voidInvoice(invoiceId, 'Customer cancelled');
    expect(voidResult).toEqual({ success: true });

    const queued = await opsFor(invoiceId);
    const commitOp = queued.find((op) => op.operation === 'commit')!;
    const voidOp = queued.find((op) => op.operation === 'void')!;
    expect(commitOp).toMatchObject({ status: 'pending', provider: 'fake', documentCode: invoiceId });
    expect(voidOp).toMatchObject({
      status: 'pending',
      provider: 'fake',
      documentCode: invoiceId,
      payload: { reason: 'voided', invoiceNumber, clientId },
    });
    expect(commitOp.sequenceNumber).toBeLessThan(voidOp.sequenceNumber);
    // No provider calls inside the void transaction.
    expect(events).toEqual([]);

    // Hold commit open while two concurrent workers race: void must NOT overtake commit.
    let releaseCommit!: () => void;
    commitGate = new Promise<void>((resolve) => { releaseCommit = resolve; });
    let commitStarted!: () => void;
    const started = new Promise<void>((resolve) => { commitStarted = resolve; });
    onCommitStarted = commitStarted;

    const worker1 = runTaxProviderOperations(db, tenant);
    await started;
    // Worker 2 runs while commit is actively running; it must not claim void.
    const worker2Result = await runTaxProviderOperations(db, tenant);
    expect(worker2Result.claimed).toBe(0);
    expect(events).toEqual([]);

    releaseCommit();
    await worker1;

    expect(events).toEqual([
      { op: 'commit', documentCode: invoiceId },
      { op: 'void', documentCode: invoiceId, reason: 'voided' },
    ]);

    const afterOps = await opsFor(invoiceId);
    expect(afterOps.filter((op) => op.operation === 'commit' || op.operation === 'void').map((op) => [op.operation, op.status]))
      .toEqual([['commit', 'succeeded'], ['void', 'succeeded']]);
    expect(fake.documents(tenant).get(invoiceId)?.status).toBe('voided');

    const doc = await getTaxProviderDocument(db, tenant, invoiceId);
    expect(doc).toMatchObject({ status: 'voided', lastError: null });
    expect(doc?.committedAt).not.toBeNull();
  }, 120_000);

  it('queues void through REST InvoiceService.voidInvoice and drains to voided', async () => {
    const { invoiceId } = await createFinalizedProviderInvoice();
    await runWorker();
    events = [];

    await restInvoiceService().voidInvoice(invoiceId, restContext(), { reason: 'Voided via REST' });

    const ops = await opsFor(invoiceId);
    expect(ops.at(-1)).toMatchObject({
      operation: 'void',
      status: 'pending',
      payload: expect.objectContaining({ reason: 'voided' }),
    });
    expect(events).toEqual([]);

    await runWorker();
    expect(events).toEqual([{ op: 'void', documentCode: invoiceId, reason: 'voided' }]);
    expect(fake.documents(tenant).get(invoiceId)?.status).toBe('voided');
    expect((await getTaxProviderDocument(db, tenant, invoiceId))?.status).toBe('voided');
  }, 120_000);

  it('queues void through accounting external void (applyExternalVoidToInvoice) and drains to voided', async () => {
    const { invoiceId } = await createFinalizedProviderInvoice();
    await runWorker();
    events = [];

    const outcome = await applyExternalVoidToInvoice({
      knex: db,
      tenantId: tenant,
      invoiceId,
      adapterType: 'quickbooks_online',
      targetRealm: 'realm-1',
    });
    expect(outcome).toEqual({ status: 'applied' });

    const ops = await opsFor(invoiceId);
    expect(ops.at(-1)).toMatchObject({
      operation: 'void',
      status: 'pending',
      payload: expect.objectContaining({ reason: 'voided' }),
    });
    expect(events).toEqual([]);

    await runWorker();
    expect(events).toEqual([{ op: 'void', documentCode: invoiceId, reason: 'voided' }]);
    expect(fake.documents(tenant).get(invoiceId)?.status).toBe('voided');
    expect((await getTaxProviderDocument(db, tenant, invoiceId))?.status).toBe('voided');
  }, 120_000);
});

describe('PRD §6 test 7 — deleting a finalized provider invoice', () => {
  it('deletes invoice and document rows while surviving void operation voids the document in the provider (after commit)', async () => {
    const { invoiceId, invoiceNumber, clientId } = await createFinalizedProviderInvoice();
    await runWorker();
    expect(fake.documents(tenant).get(invoiceId)?.status).toBe('committed');
    events = [];

    const result = await deleteInvoiceWithKnex(db, tenant, invoiceId, userId);
    expect(result).toEqual({ deleted: true });

    // Invoice and cascading document row are gone.
    expect(await db('invoices').where({ tenant, invoice_id: invoiceId }).first()).toBeUndefined();
    expect(await getTaxProviderDocument(db, tenant, invoiceId)).toBeNull();

    // Self-contained void operation survives with provider, document_code, and payload.
    const ops = await opsFor(invoiceId);
    const voidOp = ops.find((op) => op.operation === 'void');
    expect(voidOp).toMatchObject({
      status: 'pending',
      provider: 'fake',
      documentCode: invoiceId,
      payload: { reason: 'deleted', invoiceNumber, clientId },
    });
    expect(events).toEqual([]);

    await runWorker();
    expect(events).toEqual([{ op: 'void', documentCode: invoiceId, reason: 'deleted' }]);
    expect((await opsFor(invoiceId)).find((op) => op.operation === 'void')?.status).toBe('succeeded');
    expect(fake.documents(tenant).get(invoiceId)?.status).toBe('voided');
  }, 120_000);

  it('sequences void behind a still-pending commit when a finalized invoice is deleted immediately', async () => {
    const { invoiceId } = await createFinalizedProviderInvoice();

    const result = await deleteInvoiceWithKnex(db, tenant, invoiceId, userId);
    expect(result).toEqual({ deleted: true });

    expect(await db('invoices').where({ tenant, invoice_id: invoiceId }).first()).toBeUndefined();
    expect(await getTaxProviderDocument(db, tenant, invoiceId)).toBeNull();

    const ops = await opsFor(invoiceId);
    const commitOp = ops.find((op) => op.operation === 'commit')!;
    const voidOp = ops.find((op) => op.operation === 'void')!;
    expect(commitOp.sequenceNumber).toBeLessThan(voidOp.sequenceNumber);
    expect(voidOp.payload).toMatchObject({ reason: 'deleted' });

    await runWorker();

    expect(events).toEqual([
      { op: 'commit', documentCode: invoiceId },
      { op: 'void', documentCode: invoiceId, reason: 'deleted' },
    ]);
    expect(ops.map((op) => op.operation)).toContain('commit');
    expect((await opsFor(invoiceId)).filter((op) => op.operation !== 'calculate').map((op) => [op.operation, op.status]))
      .toEqual([['commit', 'succeeded'], ['void', 'succeeded']]);
    expect(fake.documents(tenant).get(invoiceId)?.status).toBe('voided');
  }, 120_000);
});

describe('deleting a draft provider invoice', () => {
  it('cancels pending and needs_attention operations, leaves running operations untouched, and queues no void', async () => {
    const { clientId } = await insertClient();
    const draft = await createDraft(clientId);
    const invoiceId = draft.invoice_id as string;

    // Seed one needs_attention calculate and one pending calculate on the draft.
    await db('tax_provider_operations').where({ tenant, invoice_id: invoiceId }).del();
    const stopped = await db.transaction((trx) => enqueueTaxProviderOperation(trx, tenant, {
      invoiceId, provider: 'fake', documentCode: invoiceId, operation: 'calculate',
    }));
    await db('tax_provider_operations').where({ operation_id: stopped.operationId }).update({
      status: 'needs_attention', last_error: 'Bad address.',
    });
    await db.transaction((trx) => enqueueTaxProviderOperation(trx, tenant, {
      invoiceId, provider: 'fake', documentCode: invoiceId, operation: 'calculate',
    }));

    const result = await deleteInvoiceWithKnex(db, tenant, invoiceId, userId, { requireDraft: true });
    expect(result).toEqual({ deleted: true });

    const ops = await opsFor(invoiceId);
    expect(ops.map((op) => [op.operation, op.status])).toEqual([
      ['calculate', 'cancelled'],
      ['calculate', 'cancelled'],
    ]);
    expect(ops.some((op) => op.operation === 'void')).toBe(false);

    await runWorker();
    expect(events).toEqual([]);
  }, 120_000);

  it('leaves an actively running draft operation untouched while cancelling pending ones', async () => {
    const { clientId } = await insertClient();
    const draft = await createDraft(clientId);
    const invoiceId = draft.invoice_id as string;

    await db('tax_provider_operations').where({ tenant, invoice_id: invoiceId }).del();
    const first = await db.transaction((trx) => enqueueTaxProviderOperation(trx, tenant, {
      invoiceId, provider: 'fake', documentCode: invoiceId, operation: 'calculate',
    }));
    await claimTaxProviderOperation(db, tenant, first);
    await db.transaction((trx) => enqueueTaxProviderOperation(trx, tenant, {
      invoiceId, provider: 'fake', documentCode: invoiceId, operation: 'calculate',
    }));

    await deleteInvoiceWithKnex(db, tenant, invoiceId, userId, { requireDraft: true });

    expect((await opsFor(invoiceId)).map((op) => [op.operation, op.status])).toEqual([
      ['calculate', 'running'],
      ['calculate', 'cancelled'],
    ]);
  }, 120_000);
});

describe('void handler resilience and failure classification', () => {
  it('retries lost_response and succeeds on repeat, including when already voided or document row is absent', async () => {
    const { invoiceId } = await createFinalizedProviderInvoice();
    await runWorker();
    await voidInvoice(invoiceId, 'Void with lost response');
    events = [];

    fake.setFault('lost_response', { times: 1 });
    expect(await runWorker()).toMatchObject({ claimed: 1, retrying: 1 });
    expect(fake.documents(tenant).get(invoiceId)?.status).toBe('voided');
    expect((await opsFor(invoiceId)).at(-1)?.status).toBe('pending');
    expect((await getTaxProviderDocument(db, tenant, invoiceId))?.status).toBe('committed');

    // Second try repeats void on an already-voided provider document and succeeds.
    expect(await runWorker()).toMatchObject({ claimed: 1, succeeded: 1 });
    expect((await opsFor(invoiceId)).at(-1)?.status).toBe('succeeded');
    expect((await getTaxProviderDocument(db, tenant, invoiceId))?.status).toBe('voided');

    // Repeating another void when tax_provider_documents is already voided also succeeds.
    await db.transaction((trx) => enqueueTaxProviderOperation(trx, tenant, {
      invoiceId, provider: 'fake', documentCode: invoiceId, operation: 'void', payload: { reason: 'voided' },
    }));
    expect(await runWorker()).toMatchObject({ claimed: 1, succeeded: 1 });
    expect((await opsFor(invoiceId)).at(-1)?.status).toBe('succeeded');

    // Repeating a void when tax_provider_documents row is absent also succeeds.
    await db('tax_provider_documents').where({ tenant, invoice_id: invoiceId }).del();
    await db.transaction((trx) => enqueueTaxProviderOperation(trx, tenant, {
      invoiceId, provider: 'fake', documentCode: invoiceId, operation: 'void', payload: { reason: 'deleted' },
    }));
    expect(await runWorker()).toMatchObject({ claimed: 1, succeeded: 1 });
    expect((await opsFor(invoiceId)).at(-1)?.status).toBe('succeeded');
  }, 120_000);

  it('records a locked provider response as needs_attention, preserves committed status, surfaces to operators, and does not spin', async () => {
    const { invoiceId, invoiceNumber, clientId } = await createFinalizedProviderInvoice();
    await runWorker();
    await voidInvoice(invoiceId, 'Void locked period');
    events = [];

    fake.setFault('locked', { times: 1 });
    expect(await runWorker()).toMatchObject({ claimed: 1, needsAttention: 1 });

    const voidOp = (await opsFor(invoiceId)).find((op) => op.operation === 'void')!;
    expect(voidOp.status).toBe('needs_attention');
    expect(voidOp.lastError).toMatch(/locked/i);

    // Document must NOT be marked voided when the provider refused as locked.
    expect((await getTaxProviderDocument(db, tenant, invoiceId))?.status).toBe('committed');
    expect(fake.documents(tenant).get(invoiceId)?.status).toBe('committed');

    // Surfaced in listTaxProviderOperationsNeedingAttention.
    const attention = await listTaxProviderOperationsNeedingAttention(db, tenant);
    expect(attention).toEqual(expect.arrayContaining([
      expect.objectContaining({
        operationId: voidOp.operationId,
        operation: 'void',
        state: 'stopped',
        invoiceId,
        invoiceNumber,
        clientId,
        lastError: expect.stringMatching(/locked/i),
        nextAttemptAt: null,
      }),
    ]));

    // Subsequent worker ticks do not spin or re-claim the stopped operation.
    await makeDue();
    expect(await tenantsWithDueTaxProviderOperations(tenantDb(db, 'fanout'))).toEqual([]);
    expect(await runTaxProviderOperations(db, tenant)).toMatchObject({ claimed: 0 });
    expect(events).toEqual([]);
  }, 120_000);
});

describe('refusal, rollback, and non-provider isolation', () => {
  it('leaves no void operation when a void is refused (recorded payment) or rolls back', async () => {
    const { invoiceId } = await createFinalizedProviderInvoice();
    await runWorker();

    // Recorded payment refuses void.
    await db('invoice_payments').insert({
      tenant, invoice_id: invoiceId, amount: 1000, payment_method: 'check', status: 'completed',
    });
    const refused = await voidInvoice(invoiceId, 'Should fail');
    expect(refused).toMatchObject({ success: false });
    expect((await opsFor(invoiceId)).some((op) => op.operation === 'void')).toBe(false);

    // Remove payment and verify a rolled-back voidInvoiceLocally leaves no void op.
    await db('invoice_payments').where({ tenant, invoice_id: invoiceId }).del();
    const invoice = await db('invoices').where({ tenant, invoice_id: invoiceId }).first();
    await expect(withTransaction(db, async (trx) => {
      const locked = await tenantDb(trx, tenant).table('invoices')
        .where({ invoice_id: invoiceId })
        .forUpdate()
        .first('status', 'credit_applied', 'finalized_at', 'tax_provider', 'tax_source');
      const res = await voidInvoiceLocally(trx, tenant, {
        invoice,
        lockedInvoice: locked,
        reason: 'Will roll back',
        actorUserId: userId,
        now: new Date().toISOString(),
      });
      expect(res).toEqual({ ok: true });
      throw new Error('force rollback');
    })).rejects.toThrow('force rollback');

    expect((await opsFor(invoiceId)).some((op) => op.operation === 'void')).toBe(false);
    expect((await db('invoices').where({ tenant, invoice_id: invoiceId }).first()).status).not.toBe('cancelled');
  }, 120_000);

  it('leaves no void operation and keeps pending work intact when delete is refused or rolls back', async () => {
    const { invoiceId } = await createFinalizedProviderInvoice();

    // Refused delete: requireDraft on a finalized invoice.
    await expect(deleteInvoiceWithKnex(db, tenant, invoiceId, userId, { requireDraft: true }))
      .rejects.toBeInstanceOf(InvoiceNotDraftError);

    const opsAfterRefusal = await opsFor(invoiceId);
    expect(opsAfterRefusal.find((op) => op.operation === 'commit')?.status).toBe('pending');
    expect(opsAfterRefusal.some((op) => op.operation === 'void')).toBe(false);

    // Rolled-back delete via onBeforeCommit failure.
    await expect(deleteInvoiceWithKnex(db, tenant, invoiceId, userId, {
      onBeforeCommit: async () => { throw new Error('abort delete'); },
    })).rejects.toThrow('abort delete');

    expect(await db('invoices').where({ tenant, invoice_id: invoiceId }).first()).toBeDefined();
    expect((await opsFor(invoiceId)).some((op) => op.operation === 'void')).toBe(false);
    expect((await opsFor(invoiceId)).find((op) => op.operation === 'commit')?.status).toBe('pending');
  }, 120_000);

  it('creates no tax_provider_* rows when voiding or deleting an invoice without a tax provider', async () => {
    const { invoiceId: finalizedId } = await createInternalInvoice(true);
    const { invoiceId: draftId } = await createInternalInvoice(false);

    expect(await voidInvoice(finalizedId, 'Plain invoice void')).toEqual({ success: true });
    expect(await deleteInvoiceWithKnex(db, tenant, draftId, userId, { requireDraft: true }))
      .toEqual({ deleted: true });

    for (const invoiceId of [finalizedId, draftId]) {
      expect(await db('tax_provider_operations').where({ tenant, invoice_id: invoiceId })).toHaveLength(0);
      expect(await db('tax_provider_documents').where({ tenant, invoice_id: invoiceId })).toHaveLength(0);
      expect(await db('tax_provider_line_results').where({ tenant, invoice_id: invoiceId })).toHaveLength(0);
    }
    expect(events).toEqual([]);
  }, 120_000);
});
