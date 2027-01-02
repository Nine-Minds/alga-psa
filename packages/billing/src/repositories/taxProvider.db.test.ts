import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { knex, type Knex } from 'knex';
import { v4 as uuidv4 } from 'uuid';
import { registerFeatureFlagChecker } from '@alga-psa/core/features';
import { getSecret } from '@alga-psa/core/secrets';
import { createTestDbConnection, wireLocalTestDbEnv } from '../actions/_dbTestUtils';
import { resolveEffectiveTaxProvider } from '../lib/billing/resolveEffectiveTaxProvider';
import { TAX_PROVIDER_FEATURE_FLAG } from '../lib/tax-provider/featureFlag';
import {
  getTaxProviderDocument,
  markTaxProviderDocumentPending,
  prepareTaxProviderRefundDocument,
  recordTaxProviderCalculation,
  recordTaxProviderRefund,
  transitionTaxProviderDocument,
} from './taxProviderDocumentRepository';
import {
  cancelTaxProviderOperationsForInvoice,
  enqueueTaxProviderOperation,
  getTaxProviderOperation,
  listTaxProviderOperationsForInvoice,
  TAX_PROVIDER_OPERATION_STATUS,
  TAX_PROVIDER_OPERATION_TRANSITIONS,
  transitionTaxProviderOperation,
} from './taxProviderOperationRepository';

// Real Postgres. Set TEST_DB_PORT and a private TEST_DB_NAME (test_*).

// This suite alters the schema, so it takes a database of its own: other suites
// in the lane reuse the shared one without rebuilding it. Set before the
// harness module reads the name.
const scratch = vi.hoisted(() => {
  const previous = { TEST_DB_NAME: process.env.TEST_DB_NAME, DB_NAME_SERVER: process.env.DB_NAME_SERVER };
  const name = `${previous.TEST_DB_NAME || 'test_database'}_tax_provider`;
  process.env.TEST_DB_NAME = name;
  return { name, previous };
});

let db: Knex;
const tenantA = uuidv4();
const tenantB = uuidv4();
const clientId = uuidv4();
const clientB = uuidv4(); // client ids are unique across tenants.
const clientOf = (tenant: string) => (tenant === tenantA ? clientId : clientB);
const defaultProfileOf = new Map<string, string>();
let flagOn = true;

async function createProfile(tenant: string, name: string, isDefault: boolean) {
  const billingProfileId = uuidv4();
  await db('client_billing_profiles').insert({
    tenant,
    billing_profile_id: billingProfileId,
    client_id: clientOf(tenant),
    name,
    is_default: isDefault,
  });
  return billingProfileId;
}

async function createInvoice(invoiceId = uuidv4(), tenants = [tenantA]) {
  for (const tenant of tenants) {
    await db('invoices').insert({
      tenant,
      invoice_id: invoiceId,
      client_id: clientOf(tenant),
      invoice_number: `TP-${uuidv4().slice(0, 8)}`,
      invoice_date: '2026-12-30',
      due_date: '2026-12-30',
      total_amount: 0,
      status: 'draft',
    });
  }
  return invoiceId;
}

const deleteInvoice = (tenant: string, invoiceId: string) =>
  db('invoices').where({ tenant, invoice_id: invoiceId }).del();

const enqueue = (tenant: string, invoiceId: string, operation: 'calculate' | 'commit' | 'void' = 'calculate') =>
  db.transaction((trx) =>
    enqueueTaxProviderOperation(trx, tenant, {
      invoiceId,
      provider: 'fake',
      documentCode: invoiceId,
      operation,
    }));

beforeAll(async () => {
  wireLocalTestDbEnv();
  db = await createTestDbConnection();
  for (const [tenant, label] of [[tenantA, 'a'], [tenantB, 'b']]) {
    await db('tenants').insert({
      tenant,
      client_name: `Tax provider ${label}`,
      email: `tax-provider-${label}-${tenant.slice(0, 8)}@example.invalid`,
      created_at: db.fn.now(),
      updated_at: db.fn.now(),
    });
    await db('clients').insert({ tenant, client_id: clientOf(tenant), client_name: `Client ${label}` });
    defaultProfileOf.set(tenant, await createProfile(tenant, 'Default', true));
  }
  // invoices.invoice_id is also globally unique on plain Postgres. The hosted
  // (Citus) schema drops that, leaving the (tenant, invoice_id) primary key, so
  // drop it here to let both tenants hold the same id.
  await db.raw('ALTER TABLE invoices DROP CONSTRAINT IF EXISTS invoices_invoice_id_unique CASCADE');
}, 600_000);

beforeEach(() => {
  vi.stubEnv('NEXT_PUBLIC_DISABLE_FEATURE_FLAGS', '');
  vi.stubEnv('DISABLE_FEATURE_FLAGS', '');
  flagOn = true;
  registerFeatureFlagChecker(async (flag, context) =>
    flag === TAX_PROVIDER_FEATURE_FLAG && Boolean(context.tenantId) && flagOn);
});

afterAll(async () => {
  vi.unstubAllEnvs();
  if (db) {
    await db.destroy();
    const admin = knex({
      client: 'pg',
      connection: {
        host: process.env.DB_HOST,
        port: Number(process.env.DB_PORT),
        user: process.env.DB_USER_ADMIN,
        password: await getSecret('postgres_password', 'DB_PASSWORD_ADMIN', 'postpass123'),
        database: 'postgres',
      },
      pool: { min: 0, max: 1 },
    });
    await admin.raw('DROP DATABASE IF EXISTS ?? WITH (FORCE)', [scratch.name]);
    await admin.destroy();
  }
  for (const [key, value] of Object.entries(scratch.previous)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

describe('resolveEffectiveTaxProvider', () => {
  async function settings(tenant: string, tenantDefault: string | null, override: string | null) {
    await db('tenant_settings')
      .insert({ tenant, default_tax_provider: tenantDefault })
      .onConflict('tenant')
      .merge(['default_tax_provider']);
    await setOverride(tenant, defaultProfileOf.get(tenant)!, override);
  }
  async function setOverride(tenant: string, billingProfileId: string, override: string | null) {
    await db('client_tax_settings')
      .insert({
        tenant,
        client_id: clientOf(tenant),
        billing_profile_id: billingProfileId,
        tax_provider_override: override,
      })
      .onConflict(['tenant', 'client_id', 'billing_profile_id'])
      .merge(['tax_provider_override']);
  }
  const resolve = () => resolveEffectiveTaxProvider(db, tenantA, clientId);

  beforeEach(async () => {
    for (const table of ['client_tax_settings', 'tenant_settings']) {
      await db(table).whereIn('tenant', [tenantA, tenantB]).del();
    }
  });

  it('is none when nothing is set', async () => {
    expect(await resolve()).toEqual({ providerId: null, source: 'none' });
    await settings(tenantA, null, null);
    expect(await resolve()).toEqual({ providerId: null, source: 'none' });
  });

  it('uses the client override over the tenant default', async () => {
    await settings(tenantA, 'tenant-choice', 'client-choice');
    expect(await resolve()).toEqual({ providerId: 'client-choice', source: 'client_override' });
  });

  it("treats a client 'none' as an explicit choice", async () => {
    await settings(tenantA, 'tenant-choice', 'none');
    expect(await resolve()).toEqual({ providerId: null, source: 'client_override' });
  });

  it('inherits the tenant default, including a provider this build lacks', async () => {
    await settings(tenantA, 'not-installed', null);
    expect(await resolve()).toEqual({ providerId: 'not-installed', source: 'tenant_default' });
  });

  it("reads the client's default billing profile, not another profile's row", async () => {
    const other = await createProfile(tenantA, `Other ${uuidv4().slice(0, 8)}`, false);
    await setOverride(tenantA, other, 'other-profile');
    await settings(tenantA, 'tenant-choice', null);
    expect(await resolve()).toEqual({ providerId: 'tenant-choice', source: 'tenant_default' });
  });

  it('is none with the flag off whatever the settings say', async () => {
    await settings(tenantA, 'tenant-choice', 'client-choice');
    flagOn = false;
    expect(await resolve()).toEqual({ providerId: null, source: 'none' });
  });

  it("never reads another tenant's settings", async () => {
    await settings(tenantB, 'b-default', 'b-override');
    expect(await resolve()).toEqual({ providerId: null, source: 'none' });
    expect(await resolveEffectiveTaxProvider(db, tenantA, clientB)).toEqual({ providerId: null, source: 'none' });
    await settings(tenantA, 'a-default', null);
    expect(await resolve()).toEqual({ providerId: 'a-default', source: 'tenant_default' });
  });
});

describe('document repository', () => {
  const pending = (tenant: string, invoiceId: string, documentCode = invoiceId) =>
    markTaxProviderDocumentPending(db, tenant, { invoiceId, provider: 'fake', documentCode });
  const totals = { totalAmount: 1000, taxableAmount: 900, taxAmount: 90 };

  it('versions inputs and drops results for an old version', async () => {
    const invoiceId = await createInvoice();
    expect(await pending(tenantA, invoiceId)).toMatchObject({ status: 'pending', inputVersion: 1 });
    expect(await recordTaxProviderCalculation(db, tenantA, invoiceId, 1, totals)).toBe(true);
    expect(await getTaxProviderDocument(db, tenantA, invoiceId)).toMatchObject({ status: 'calculated', ...totals });

    expect(await pending(tenantA, invoiceId)).toMatchObject({ status: 'pending', inputVersion: 2, taxAmount: null });
    expect(await recordTaxProviderCalculation(db, tenantA, invoiceId, 1, totals)).toBe(false);
    expect(await transitionTaxProviderDocument(db, tenantA, invoiceId,
      { from: ['pending'], to: 'failed', inputVersion: 1, lastError: 'old' })).toBe(false);
    expect(await getTaxProviderDocument(db, tenantA, invoiceId))
      .toMatchObject({ status: 'pending', taxAmount: null, lastError: null });
  });

  it('changes status only from an allowed one', async () => {
    const invoiceId = await createInvoice();
    await pending(tenantA, invoiceId);
    const move = (from: 'calculated' | 'committed', to: 'committed' | 'calculated' | 'voided') =>
      transitionTaxProviderDocument(db, tenantA, invoiceId, { from: [from], to });

    expect(await move('calculated', 'committed')).toBe(false);
    await recordTaxProviderCalculation(db, tenantA, invoiceId, 1, totals);
    expect(await move('calculated', 'committed')).toBe(true);
    expect((await getTaxProviderDocument(db, tenantA, invoiceId))?.committedAt).toBeInstanceOf(Date);
    expect(await recordTaxProviderCalculation(db, tenantA, invoiceId, 1, totals)).toBe(false);
    expect(await move('committed', 'calculated')).toBe(true);
    expect((await getTaxProviderDocument(db, tenantA, invoiceId))?.committedAt).toBeNull();
  });

  it('scopes every method to its tenant', async () => {
    const invoiceId = await createInvoice(uuidv4(), [tenantA, tenantB]);
    await pending(tenantA, invoiceId, 'A-DOC');
    expect(await getTaxProviderDocument(db, tenantB, invoiceId)).toBeNull();
    expect(await recordTaxProviderCalculation(db, tenantB, invoiceId, 1, totals)).toBe(false);
    expect(await transitionTaxProviderDocument(db, tenantB, invoiceId, { from: ['pending'], to: 'voided' })).toBe(false);
    const before = await getTaxProviderDocument(db, tenantA, invoiceId);
    expect(before).toMatchObject({ status: 'pending', inputVersion: 1, taxAmount: null });

    expect(await pending(tenantB, invoiceId, 'B-DOC')).toMatchObject({ inputVersion: 1, documentCode: 'B-DOC' });
    await pending(tenantB, invoiceId, 'B-DOC');
    await recordTaxProviderCalculation(db, tenantB, invoiceId, 2, totals);
    await transitionTaxProviderDocument(db, tenantB, invoiceId, { from: ['calculated'], to: 'committed' });
    expect(await getTaxProviderDocument(db, tenantA, invoiceId)).toEqual(before);
  });

  it('prepares and commits refund documents with tax-date provenance and clears them when marked pending again', async () => {
    const directId = await createInvoice();
    const preparedDirect = await prepareTaxProviderRefundDocument(db, tenantA, {
      invoiceId: directId,
      provider: 'fake',
      documentCode: `${directId}:refund`,
      taxDate: '2026-06-15',
      taxDateSource: 'original_invoice',
      originalDocumentCode: 'ORIG-1',
    });
    expect(preparedDirect).toMatchObject({
      status: 'pending',
      inputVersion: 1,
      documentCode: `${directId}:refund`,
      taxDate: '2026-06-15',
      taxDateSource: 'original_invoice',
      originalDocumentCode: 'ORIG-1',
    });

    // Wrong version or wrong tenant does not commit.
    expect(await recordTaxProviderRefund(db, tenantA, directId, {
      documentCode: `${directId}:refund`,
      inputVersion: 2,
      totalAmount: -10000,
      taxableAmount: -10000,
      taxAmount: -600,
      taxDate: '2026-06-15',
      taxDateSource: 'original_invoice',
      originalDocumentCode: 'ORIG-1',
    })).toBe(false);
    expect(await recordTaxProviderRefund(db, tenantB, directId, {
      documentCode: `${directId}:refund`,
      inputVersion: 1,
      totalAmount: -10000,
      taxableAmount: -10000,
      taxAmount: -600,
      taxDate: '2026-06-15',
      taxDateSource: 'original_invoice',
      originalDocumentCode: 'ORIG-1',
    })).toBe(false);

    // Matching version commits and records negative totals + provenance.
    expect(await recordTaxProviderRefund(db, tenantA, directId, {
      documentCode: `${directId}:refund`,
      inputVersion: 1,
      totalAmount: -10000,
      taxableAmount: -10000,
      taxAmount: -600,
      taxDate: '2026-06-15',
      taxDateSource: 'original_invoice',
      originalDocumentCode: 'ORIG-1',
    })).toBe(true);
    const committed = await getTaxProviderDocument(db, tenantA, directId);
    expect(committed).toMatchObject({
      status: 'committed',
      documentCode: `${directId}:refund`,
      totalAmount: -10000,
      taxableAmount: -10000,
      taxAmount: -600,
      taxDate: '2026-06-15',
      taxDateSource: 'original_invoice',
      originalDocumentCode: 'ORIG-1',
      lastError: null,
    });
    expect(committed?.committedAt).toBeInstanceOf(Date);

    // Repeat after commit is a no-op returning false.
    expect(await recordTaxProviderRefund(db, tenantA, directId, {
      documentCode: `${directId}:refund`,
      inputVersion: 1,
      totalAmount: -9999,
      taxableAmount: -9999,
      taxAmount: -999,
      taxDate: '2026-10-01',
      taxDateSource: 'credit_note',
      originalDocumentCode: null,
    })).toBe(false);
    expect(await getTaxProviderDocument(db, tenantA, directId)).toEqual(committed);

    // Existing calculated draft preserves its inputVersion and status when prepared for refund.
    const draftId = await createInvoice();
    await pending(tenantA, draftId);
    await pending(tenantA, draftId);
    await recordTaxProviderCalculation(db, tenantA, draftId, 2, { totalAmount: 0, taxableAmount: 0, taxAmount: 0 });
    const preparedDraft = await prepareTaxProviderRefundDocument(db, tenantA, {
      invoiceId: draftId,
      provider: 'fake',
      documentCode: `${draftId}:refund`,
      taxDate: '2026-10-20',
      taxDateSource: 'credit_note',
      originalDocumentCode: null,
    });
    expect(preparedDraft).toMatchObject({
      status: 'calculated',
      inputVersion: 2,
      documentCode: `${draftId}:refund`,
      taxDate: '2026-10-20',
      taxDateSource: 'credit_note',
      originalDocumentCode: null,
    });

    // Marking pending again clears refund provenance.
    const reset = await pending(tenantA, draftId);
    expect(reset).toMatchObject({
      status: 'pending',
      inputVersion: 3,
      taxDate: null,
      taxDateSource: null,
      originalDocumentCode: null,
    });
  });
});

describe('operation queue', () => {
  const rows = (invoiceId: string, tenant = tenantA) => listTaxProviderOperationsForInvoice(db, tenant, invoiceId);

  it('numbers operations per invoice and keeps the payload', async () => {
    const invoiceId = await createInvoice();
    const first = await db.transaction((trx) => enqueueTaxProviderOperation(trx, tenantA, {
      invoiceId, provider: 'fake', documentCode: 'D-1', operation: 'refund', payload: { taxDate: '2026-11-01' },
    }));
    expect(first).toMatchObject({
      sequenceNumber: 1, status: 'pending', attempts: 0, documentCode: 'D-1', payload: { taxDate: '2026-11-01' },
    });
    expect((await enqueue(tenantA, invoiceId, 'void')).sequenceNumber).toBe(2);
    expect((await rows(invoiceId)).map((row) => row.operation)).toEqual(['refund', 'void']);
  });

  it('requires a transaction', async () => {
    await expect(enqueueTaxProviderOperation(db as Knex.Transaction, tenantA, {
      invoiceId: uuidv4(), provider: 'fake', documentCode: 'x', operation: 'commit',
    })).rejects.toThrow(/transaction/);
  });

  it('gives concurrent enqueues distinct, ordered numbers', async () => {
    const invoiceId = await createInvoice();
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    let queued!: () => void;
    const firstQueued = new Promise<void>((resolve) => { queued = resolve; });
    const input = { invoiceId, provider: 'fake', documentCode: invoiceId };

    const first = db.transaction(async (trx) => {
      const row = await enqueueTaxProviderOperation(trx, tenantA, { ...input, operation: 'commit' });
      queued();
      await held;
      return row;
    });
    await firstQueued;
    let secondDone = false;
    const second = db.transaction(async (trx) => {
      const row = await enqueueTaxProviderOperation(trx, tenantA, { ...input, operation: 'void' });
      secondDone = true;
      // The caller's transaction is still usable.
      await trx.raw('select 1');
      return row;
    });

    // The second is blocked on the first's lock, on its own connection.
    await vi.waitFor(async () => {
      const { rows: waiting } = await db.raw(
        `SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND wait_event = 'advisory'`);
      expect(waiting).toHaveLength(1);
    }, { timeout: 10_000 });
    expect(secondDone).toBe(false);
    release();
    expect([(await first).sequenceNumber, (await second).sequenceNumber]).toEqual([1, 2]);

    await Promise.all(Array.from({ length: 8 }, () => enqueue(tenantA, invoiceId)));
    expect((await rows(invoiceId)).map((row) => row.sequenceNumber)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
  });

  it("rolls back with the caller's transaction", async () => {
    const invoiceId = await createInvoice();
    await expect(db.transaction(async (trx) => {
      await enqueueTaxProviderOperation(trx, tenantA, {
        invoiceId, provider: 'fake', documentCode: invoiceId, operation: 'commit',
      });
      throw new Error('invoice change failed');
    })).rejects.toThrow('invoice change failed');
    expect(await rows(invoiceId)).toEqual([]);
    expect((await enqueue(tenantA, invoiceId)).sequenceNumber).toBe(1);
  });

  it('keeps rows and numbering after the invoice is deleted', async () => {
    const invoiceId = await createInvoice();
    await enqueue(tenantA, invoiceId, 'commit');
    await markTaxProviderDocumentPending(db, tenantA, { invoiceId, provider: 'fake', documentCode: invoiceId });
    await deleteInvoice(tenantA, invoiceId);
    expect(await getTaxProviderDocument(db, tenantA, invoiceId)).toBeNull();
    expect((await enqueue(tenantA, invoiceId, 'void')).sequenceNumber).toBe(2);
    expect(await rows(invoiceId)).toHaveLength(2);
  });

  it('applies allowed status changes and refuses the rest', async () => {
    const invoiceId = await createInvoice();
    const { operationId } = await enqueue(tenantA, invoiceId);
    const move = (change: Parameters<typeof transitionTaxProviderOperation>[3]) =>
      transitionTaxProviderOperation(db, tenantA, operationId, change);

    const claims = await Promise.all([
      move({ from: 'pending', to: 'running' }),
      move({ from: 'pending', to: 'running' }),
    ]);
    expect(claims.filter(Boolean)).toHaveLength(1);
    expect(claims.find(Boolean)).toMatchObject({ status: 'running', attempts: 1 });
    expect(await move({ from: 'pending', to: 'cancelled' })).toBeNull();

    const nextAttemptAt = new Date('2027-01-01T00:00:00Z');
    expect(await move({ from: 'running', to: 'pending', attempts: 1, lastError: 'down', nextAttemptAt }))
      .toMatchObject({ status: 'pending', lastError: 'down', nextAttemptAt });
    expect(await move({ from: 'pending', to: 'running' })).toMatchObject({ attempts: 2 });
    // The first claimant no longer owns it.
    expect(await move({ from: 'running', to: 'succeeded', attempts: 1 })).toBeNull();
    expect(await move({ from: 'running', to: 'needs_attention', attempts: 2 })).not.toBeNull();
    expect(await move({ from: 'needs_attention', to: 'pending' })).not.toBeNull();
    await move({ from: 'pending', to: 'running' });
    expect(await move({ from: 'running', to: 'succeeded', attempts: 3 })).not.toBeNull();
    expect(await move({ from: 'pending', to: 'running' })).toBeNull();
    await expect(move({ from: 'succeeded', to: 'pending' } as never)).rejects.toThrow(/cannot go/);
    expect(TAX_PROVIDER_OPERATION_TRANSITIONS.cancelled).toEqual([]);
    expect(Object.keys(TAX_PROVIDER_OPERATION_TRANSITIONS).sort())
      .toEqual(Object.values(TAX_PROVIDER_OPERATION_STATUS).sort());
  });

  it('cancels waiting and stopped operations but not running or finished ones', async () => {
    const invoiceId = await createInvoice();
    const ids: string[] = [];
    for (let i = 0; i < 4; i += 1) ids.push((await enqueue(tenantA, invoiceId)).operationId);
    for (const id of ids.slice(0, 3)) {
      await transitionTaxProviderOperation(db, tenantA, id, { from: 'pending', to: 'running' });
    }
    await transitionTaxProviderOperation(db, tenantA, ids[1], { from: 'running', to: 'succeeded', attempts: 1 });
    await transitionTaxProviderOperation(db, tenantA, ids[2], { from: 'running', to: 'needs_attention', attempts: 1 });

    const cancelled = await cancelTaxProviderOperationsForInvoice(db, tenantA, invoiceId);
    expect(cancelled.map((row) => row.operationId)).toEqual([ids[2], ids[3]]);
    expect((await rows(invoiceId)).map((row) => row.status))
      .toEqual(['running', 'succeeded', 'cancelled', 'cancelled']);
  });

  it('scopes every method to its tenant', async () => {
    const invoiceId = await createInvoice(uuidv4(), [tenantA, tenantB]);
    const a = await enqueue(tenantA, invoiceId, 'commit');
    expect(await getTaxProviderOperation(db, tenantA, a.operationId)).toEqual(a);
    expect(await getTaxProviderOperation(db, tenantB, a.operationId)).toBeNull();
    expect(await rows(invoiceId, tenantB)).toEqual([]);
    expect(await transitionTaxProviderOperation(db, tenantB, a.operationId, { from: 'pending', to: 'running' })).toBeNull();
    expect(await cancelTaxProviderOperationsForInvoice(db, tenantB, invoiceId)).toEqual([]);
    expect((await enqueue(tenantB, invoiceId)).sequenceNumber).toBe(1);
    expect(await cancelTaxProviderOperationsForInvoice(db, tenantB, invoiceId)).toHaveLength(1);
    expect(await rows(invoiceId)).toEqual([a]);
  });
});
