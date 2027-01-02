import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { Knex } from 'knex';
import { v4 as uuidv4 } from 'uuid';

import { createTestDbConnection, wireLocalTestDbEnv } from '../../../../test-utils/dbConfig';

/**
 * REST and extension-host invoice creation with a tax provider resolved, and the
 * REST header edit. Commits for real: the calculation refuses to run inside a
 * transaction.
 */

const state = vi.hoisted(() => ({ db: null as any, tenant: '', userId: '' }));

vi.mock('../../../lib/eventBus/publishers', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  publishEvent: vi.fn().mockResolvedValue(undefined),
  publishWorkflowEvent: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('@alga-psa/auth', async () => {
  const { createAuthModuleMock } = await import('../../../../test-utils/authModuleMock');
  return createAuthModuleMock();
});
vi.mock('@alga-psa/auth/rbac', () => ({ hasPermission: async () => true }));
vi.mock('@/lib/auth/rbac', () => ({ hasPermission: async () => true }));
vi.mock('@alga-psa/db', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@alga-psa/db')>()),
  createTenantKnex: async () => ({ knex: state.db, tenant: state.tenant }),
}));
vi.mock('@alga-psa/core/features', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@alga-psa/core/features')>()),
  isFeatureFlagEnabled: async () => true,
}));
vi.mock('@/lib/db/db', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  getConnection: async () => state.db,
}));

import { createFakeTaxProvider } from '@alga-psa/billing/test-utils/fakeTaxProvider';
import { registerTaxProvider } from '@alga-psa/billing/lib/tax-provider/registry';
import { validateInvoiceFinalizationInternal } from '@alga-psa/billing/actions/taxSourceActions';
import { createManualInvoice } from '../../../../../ee/server/src/lib/extensions/invoicingHostApi';
import { InvoiceService } from '@/lib/api/services/InvoiceService';
import { manualInvoiceRequestSchema } from '@/lib/api/schemas/invoiceSchemas';

let db: Knex;
const tenant = uuidv4();
const userId = uuidv4();
const nyRateId = uuidv4();
const serviceId = uuidv4();
const serviceTypeId = uuidv4();
const unregister = registerTaxProvider(createFakeTaxProvider().definition);

async function insertClient() {
  const clientId = uuidv4();
  const profileId = uuidv4();
  const otherProfileId = uuidv4();
  await db('clients').insert({ tenant, client_id: clientId, client_name: `C ${clientId.slice(0, 8)}` });
  await db('client_billing_profiles').insert([
    { tenant, billing_profile_id: profileId, client_id: clientId, name: 'Default', is_default: true },
    { tenant, billing_profile_id: otherProfileId, client_id: clientId, name: 'Other', is_default: false },
  ]);
  await db('client_tax_rates').insert({
    tenant, client_tax_rates_id: uuidv4(), client_id: clientId, tax_rate_id: nyRateId, is_default: true,
  });
  return { clientId, profileId, otherProfileId };
}

function service() {
  const invoices = new InvoiceService();
  vi.spyOn(invoices as any, 'getKnex').mockResolvedValue({ knex: db, tenant });
  vi.spyOn(invoices as any, 'validatePermissions').mockResolvedValue(undefined);
  return invoices;
}
const context = () => ({ tenant, userId, user: { user_id: userId, tenant, user_type: 'internal' } } as any);

async function createViaRest(clientId: string, items: unknown[]) {
  const request = {
    client_id: clientId, invoice_date: '2026-03-01', due_date: '2026-03-31', ...(items.length ? { items } : {}),
  };
  const created = await service().create(request as any, context());
  return (created as any).invoice_id as string;
}

async function manualViaRest(clientId: string) {
  const request = manualInvoiceRequestSchema.parse({
    clientId, items: [{ service_id: serviceId, quantity: 1, description: 'Work', rate: 10000 }],
  });
  const created = await service().generateManualInvoice(request, context());
  return (created as any).invoice_id as string;
}

async function saved(invoiceId: string) {
  const invoice = await db('invoices').where({ tenant, invoice_id: invoiceId }).first();
  const document = await db('tax_provider_documents').where({ tenant, invoice_id: invoiceId }).first();
  const operations = await db('tax_provider_operations').where({ tenant, invoice_id: invoiceId });
  const ledger = await db('transactions').where({ tenant, invoice_id: invoiceId });
  return {
    invoice,
    document,
    operations,
    version: Number(document?.input_version),
    header: [Number(invoice.tax), Number(invoice.total_amount)],
    ledger: ledger.reduce((sum, row) => sum + Number(row.amount), 0),
  };
}

async function expectStamped(invoiceId: string) {
  const { invoice, document, operations } = await saved(invoiceId);
  expect(invoice).toMatchObject({ tax_provider: 'fake', tax_source: 'internal' });
  expect(document).toMatchObject({ status: 'calculated', provider: 'fake' });
  expect(operations.map((op) => op.operation)).toEqual(['calculate']);
}

beforeAll(async () => {
  wireLocalTestDbEnv();
  db = await createTestDbConnection();
  Object.assign(state, { db, tenant, userId });
  const { currentUserRef } = await import('../../../../test-utils/authModuleMock');
  currentUserRef.user = { ...currentUserRef.user, user_id: userId, tenant };
  await db('tenants').insert({
    tenant, client_name: 'Tax provider REST', email: `rest-${tenant.slice(0, 8)}@example.invalid`,
    created_at: db.fn.now(), updated_at: db.fn.now(),
  });
  await db('users').insert({
    tenant, user_id: userId, username: `rest-${userId.slice(0, 8)}`,
    email: `rest-${userId.slice(0, 8)}@example.invalid`, hashed_password: 'x', user_type: 'internal',
  });
  await db('next_number').insert({ tenant, entity_type: 'INVOICE', prefix: 'INV-' });
  await db('tenant_settings').insert({ tenant, default_tax_provider: 'fake' }).onConflict('tenant').merge();
  await db('service_types').insert({ tenant, id: serviceTypeId, name: 'Managed', order_number: 1 });
  await db('tax_regions').insert({ tenant, region_code: 'US-NY', region_name: 'US-NY' });
  await db('tax_rates').insert({
    tenant, tax_rate_id: nyRateId, region_code: 'US-NY', tax_percentage: 8, start_date: '2020-01-01',
  });
  await db('service_catalog').insert({
    tenant, service_id: serviceId, service_name: 'Monitoring', tax_rate_id: nyRateId,
    billing_method: 'fixed', custom_service_type_id: serviceTypeId,
  });
}, 600_000);

afterAll(async () => {
  unregister();
  await db?.destroy();
});

describe('creation paths stamp the provider', () => {
  it('REST create with items', async () => {
    const { clientId } = await insertClient();
    const invoiceId = await createViaRest(clientId, [
      { service_id: serviceId, description: 'Work', quantity: 1, unit_price: 10000 },
    ]);
    await expectStamped(invoiceId);
    // REST create posts no ledger charge, so there is none for the tax to adjust.
    const after = await saved(invoiceId);
    expect([after.header, after.ledger]).toEqual([[1000, 11000], 0]);
  });

  it('REST create without items', async () => {
    const { clientId } = await insertClient();
    await expectStamped(await createViaRest(clientId, []));
  });

  it('REST manual invoice', async () => {
    const { clientId } = await insertClient();
    await expectStamped(await manualViaRest(clientId));
  });

  it('extension host', async () => {
    const { clientId } = await insertClient();
    const result = await createManualInvoice(
      { tenantId: tenant, installId: uuidv4(), versionId: uuidv4(), registryId: uuidv4() },
      { clientId, items: [{ serviceId, quantity: 1, description: 'Work', rate: 10000 }] },
    );
    expect(result).toMatchObject({ success: true });
    await expectStamped((result as { invoice: { invoiceId: string } }).invoice.invoiceId);
  });
});

describe('REST header edit', () => {
  async function calculatedDraft() {
    const client = await insertClient();
    const invoiceId = await manualViaRest(client.clientId);
    await db('invoices').where({ tenant, invoice_id: invoiceId })
      .update({ invoice_date: '2026-03-01', billing_profile_id: client.profileId });
    const before = await saved(invoiceId);
    expect([before.header, before.ledger]).toEqual([[1000, 11000], 11000]);
    return { ...client, invoiceId, before };
  }
  const gate = (invoiceId: string) => validateInvoiceFinalizationInternal(db, tenant, invoiceId);

  it.each(['invoice date', 'billing profile'])('recalculates when the %s changes', async (what) => {
    const { invoiceId, otherProfileId, before } = await calculatedDraft();

    await service().update(invoiceId, what === 'invoice date'
      ? { invoice_date: '2026-03-02' }
      : { billing_profile_id: otherProfileId }, context());

    const after = await saved(invoiceId);
    expect([after.document.status, after.version]).toEqual(['calculated', before.version + 1]);
    expect([after.header, after.ledger]).toEqual([[1000, 11000], 11000]);
    expect(await gate(invoiceId)).toEqual({ canFinalize: true });
  });

  it('leaves the document calculated when neither changes', async () => {
    const { invoiceId, profileId, before } = await calculatedDraft();

    await service().update(invoiceId, { invoice_date: '2026-03-01' }, context());
    await service().update(invoiceId, { billing_profile_id: profileId }, context());
    await service().update(invoiceId, { due_date: '2026-04-15' }, context());

    const after = await saved(invoiceId);
    expect([after.document.status, after.version, after.operations.length])
      .toEqual(['calculated', before.version, before.operations.length]);
    expect([after.header, after.ledger]).toEqual([[1000, 11000], 11000]);
  });
});

describe('REST send', () => {
  const items = () => [{ service_id: serviceId, description: 'Work', quantity: 1, unit_price: 10000 }];
  const send = (invoiceId: string) => service().sendInvoice({ invoice_id: invoiceId } as any, context());
  const bulkSend = (invoiceId: string) =>
    service().bulkSendInvoices({ invoice_ids: [invoiceId] } as any, context());
  const audits = (invoiceId: string) => db('audit_logs').where({ tenant, record_id: invoiceId });
  const NOT_CALCULATED = 'Cannot finalize: tax has not been calculated for this invoice yet.';

  it.each([
    ['missing', (id: string) => db('tax_provider_documents').where({ tenant, invoice_id: id }).del(), NOT_CALCULATED],
    ['pending or stale', (id: string) => db('tax_provider_documents').where({ tenant, invoice_id: id })
      .update({ status: 'pending' }), NOT_CALCULATED],
    ['failed', (id: string) => db('tax_provider_documents').where({ tenant, invoice_id: id })
      .update({ status: 'failed', last_error: 'Bad address.' }),
    'Cannot finalize: tax calculation failed. Bad address.'],
  ])('refuses a provider draft whose tax is %s, alone and in bulk', async (_name, spoil, reason) => {
    const { clientId } = await insertClient();
    const invoiceId = await createViaRest(clientId, items());
    await spoil(invoiceId);
    const before = (await audits(invoiceId)).length;

    await expect(send(invoiceId)).rejects.toMatchObject({ statusCode: 409, message: reason });
    expect(await bulkSend(invoiceId)).toEqual({ sent_count: 0, errors: [`${invoiceId}: ${reason}`] });

    const { invoice } = await saved(invoiceId);
    expect([invoice.status, invoice.finalized_at]).toEqual(['draft', null]);
    expect(await audits(invoiceId)).toHaveLength(before);
  });

  // Sending does not finalize, so nothing is committed: a known gap.
  it('sends a provider draft with current tax as before', async () => {
    const { clientId } = await insertClient();
    const invoiceId = await createViaRest(clientId, items());

    await send(invoiceId);

    const after = await saved(invoiceId);
    expect([after.invoice.status, after.invoice.finalized_at]).toEqual(['sent', null]);
    expect(after.operations.map((op) => op.operation)).toEqual(['calculate']);
  });

  it('sends a draft without a provider as before', async () => {
    await db('tenant_settings').where({ tenant }).update({ default_tax_provider: null });
    try {
      const { clientId } = await insertClient();
      const invoiceId = await createViaRest(clientId, items());

      expect(await bulkSend(invoiceId)).toEqual({ sent_count: 1, errors: [] });
      expect((await db('invoices').where({ tenant, invoice_id: invoiceId }).first()).status).toBe('sent');
    } finally {
      await db('tenant_settings').where({ tenant }).update({ default_tax_provider: 'fake' });
    }
  });
});
