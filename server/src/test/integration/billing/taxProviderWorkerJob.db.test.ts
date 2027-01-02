/**
 * The scheduled `tax-provider-operations` job end to end: the real registration,
 * fan-out and handlers, a real database and the fake provider.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { Knex } from 'knex';
import { v4 as uuidv4 } from 'uuid';

const state = vi.hoisted(() => ({ db: null as any }));
vi.mock('@alga-psa/db/admin', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@alga-psa/db/admin')>()),
  getAdminConnection: async () => state.db,
}));
vi.mock('server/src/lib/db/db', async (importOriginal) => ({
  ...(await importOriginal<typeof import('server/src/lib/db/db')>()),
  getConnection: async () => state.db,
}));

import { runMaintenanceJob } from '@alga-psa/jobs/fanout';
import { createTestDbConnection, wireLocalTestDbEnv } from '@alga-psa/billing/actions/_dbTestUtils';
import { listTaxProviderOperationsForInvoice, enqueueTaxProviderOperation } from '@alga-psa/billing/repositories/taxProviderOperationRepository';
import { getTaxProviderDocument } from '@alga-psa/billing/repositories/taxProviderDocumentRepository';
import { queueTaxProviderRefund } from '@alga-psa/billing/lib/tax-provider/queueRefund';
import {
  calculateAndDistributeTax,
  getClientDetails,
  persistManualInvoiceCharges,
  updateInvoiceTotalsAndRecordTransaction,
} from '@alga-psa/billing/services/invoiceService';
import { TaxService } from '@alga-psa/billing/services/taxService';
import { createFakeTaxProvider } from '@alga-psa/billing/test-utils/fakeTaxProvider';
import { registerTaxProvider } from '@alga-psa/billing/lib/tax-provider/registry';
import { registerServerMaintenanceJobs } from '../../../lib/jobs/registerServerMaintenanceJobs';
import { SERVER_MAINTENANCE_JOBS } from '../../../lib/jobs/serverMaintenanceJobNames';

let db: Knex;
const tenant = uuidv4();
const clientId = uuidv4();
const serviceId = uuidv4();
const userId = uuidv4();
const fake = createFakeTaxProvider();
const unregister = registerTaxProvider(fake.definition);
const job = () => runMaintenanceJob(SERVER_MAINTENANCE_JOBS.taxProviderOperations);

beforeAll(async () => {
  wireLocalTestDbEnv();
  db = await createTestDbConnection();
  state.db = db;
  const [serviceTypeId, rateId] = [uuidv4(), uuidv4()];
  await db('tenants').insert({
    tenant, client_name: 'Tax job', email: `job-${tenant.slice(0, 8)}@example.invalid`,
    created_at: db.fn.now(), updated_at: db.fn.now(),
  });
  await db('users').insert({
    tenant, user_id: userId, username: `job-${userId.slice(0, 8)}`,
    email: `job-${userId.slice(0, 8)}@example.invalid`, hashed_password: 'x', user_type: 'internal',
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
  await db('clients').insert({ tenant, client_id: clientId, client_name: 'Acme' });
  await db('client_billing_profiles').insert({
    tenant, billing_profile_id: uuidv4(), client_id: clientId, name: 'Default', is_default: true,
  });
  await db('client_tax_rates').insert({
    tenant, client_tax_rates_id: uuidv4(), client_id: clientId, tax_rate_id: rateId, is_default: true,
  });
  registerServerMaintenanceJobs();
}, 600_000);

afterAll(async () => {
  unregister();
  await db?.destroy();
});

describe('the tax provider operations job', () => {
  it('wakes no tenant when nothing is queued, then taxes a draft saved during an outage', async () => {
    expect(await job()).toMatchObject({ total: 0 });

    const invoiceId = uuidv4();
    await db('invoices').insert({
      tenant, invoice_id: invoiceId, client_id: clientId, invoice_number: 'JOB-1', invoice_date: '2026-03-01',
      due_date: '2026-03-31', total_amount: 0, status: 'draft', is_manual: true, currency_code: 'USD',
      tax_provider: 'fake',
    });
    await db.transaction(async (trx) => {
      const client = await getClientDetails(trx, tenant, clientId);
      await persistManualInvoiceCharges(
        trx, invoiceId, [{ service_id: serviceId, rate: 10000, quantity: 1, description: 'Line' }] as any,
        client, { user: { id: userId } } as any, tenant,
      );
      await calculateAndDistributeTax(trx, invoiceId, client, new TaxService(), tenant);
      await updateInvoiceTotalsAndRecordTransaction(trx, invoiceId, client, tenant, 'JOB-1');
    });
    const tax = async () => Number((await db('invoices').where({ tenant, invoice_id: invoiceId }).first()).tax);

    fake.setFault('down');
    expect(await job()).toMatchObject({ total: 1, succeeded: 1 });
    expect(await tax()).toBe(0);

    fake.setFault(null);
    // Stands in for waiting out the retry delay.
    await db('tax_provider_operations').where({ tenant }).update({ next_attempt_at: db.fn.now() });
    await job();

    expect(await tax()).toBe(1000);
    expect((await listTaxProviderOperationsForInvoice(db, tenant, invoiceId)).map((op) => op.status))
      .toEqual(['succeeded']);
    expect(await job()).toMatchObject({ total: 0 });

    // Queued commit followed by queued reopen also drain through the registered maintenance job.
    const doc = await db('tax_provider_documents').where({ tenant, invoice_id: invoiceId }).first();
    await db.transaction(async (trx) => {
      await enqueueTaxProviderOperation(trx, tenant, {
        invoiceId,
        provider: 'fake',
        documentCode: doc.document_code,
        operation: 'commit',
        payload: { inputVersion: doc.input_version },
      });
    });
    expect(await job()).toMatchObject({ total: 1, succeeded: 1 });
    expect((await db('tax_provider_documents').where({ tenant, invoice_id: invoiceId }).first()).status)
      .toBe('committed');
    expect(fake.documents(tenant).get(invoiceId)?.status).toBe('committed');

    await db.transaction(async (trx) => {
      await enqueueTaxProviderOperation(trx, tenant, {
        invoiceId,
        provider: 'fake',
        documentCode: doc.document_code,
        operation: 'reopen',
        payload: { inputVersion: doc.input_version },
      });
    });
    expect(await job()).toMatchObject({ total: 1, succeeded: 1 });
    const reopenedDoc = await db('tax_provider_documents').where({ tenant, invoice_id: invoiceId }).first();
    expect(reopenedDoc.status).toBe('calculated');
    expect(reopenedDoc.committed_at).toBeNull();
    expect(fake.documents(tenant).get(invoiceId)?.status).toBe('calculated');
    expect((await listTaxProviderOperationsForInvoice(db, tenant, invoiceId)).map((op) => [op.operation, op.status]))
      .toEqual([['calculate', 'succeeded'], ['commit', 'succeeded'], ['reopen', 'succeeded']]);
    expect(await job()).toMatchObject({ total: 0 });
  });

  it('drains a queued refund operation via the handler registered by registerServerMaintenanceJobs', async () => {
    const origId = uuidv4();
    const creditNoteId = uuidv4();
    await db('invoices').insert([
      {
        tenant, invoice_id: origId, client_id: clientId, invoice_number: 'JOB-ORIG-1', invoice_date: '2026-06-15',
        due_date: '2026-07-15', total_amount: 10000, subtotal: 10000, status: 'sent', is_manual: true,
        currency_code: 'USD', tax_provider: 'fake',
      },
      {
        tenant, invoice_id: creditNoteId, client_id: clientId, invoice_number: 'CM-JOB-1', invoice_date: '2026-10-20',
        due_date: '2026-10-20', total_amount: -5000, subtotal: -5000, status: 'sent', is_manual: true,
        invoice_type: 'credit_note', finalized_at: '2026-10-20', currency_code: 'USD', tax_provider: 'fake',
      },
    ]);
    await db('invoice_charges').insert({
      tenant, invoice_id: creditNoteId, service_id: serviceId, description: 'Credit line', quantity: 1,
      unit_price: -5000, net_amount: -5000, total_price: -5000, is_manual: true, is_discount: true,
      is_manual_credit: true, is_taxable: false, tax_treatment: 'non_taxable', discount_type: 'fixed',
    });

    await db.transaction((trx) => queueTaxProviderRefund(trx, tenant, creditNoteId, { originalInvoiceId: origId }));

    fake.setFault('down');
    expect(await job()).toMatchObject({ total: 1, succeeded: 1 });
    expect((await getTaxProviderDocument(db, tenant, creditNoteId))?.status).toBe('pending');

    fake.setFault(null);
    await db('tax_provider_operations').where({ tenant, invoice_id: creditNoteId }).update({ next_attempt_at: db.fn.now() });
    await job();

    expect((await listTaxProviderOperationsForInvoice(db, tenant, creditNoteId)).map((op) => [op.operation, op.status]))
      .toEqual([['refund', 'succeeded']]);
    expect(await getTaxProviderDocument(db, tenant, creditNoteId)).toMatchObject({
      status: 'committed',
      documentCode: `${creditNoteId}:refund`,
      totalAmount: -5000,
      taxableAmount: -5000,
      taxAmount: -500,
      taxDate: '2026-06-15',
      taxDateSource: 'original_invoice',
      originalDocumentCode: origId,
    });
    expect(fake.documents(tenant).get(`${creditNoteId}:refund`)).toMatchObject({
      kind: 'refund',
      status: 'committed',
    });
    expect(await job()).toMatchObject({ total: 0 });
  });

  it('drains queued void operations end to end through the registered void handler', async () => {
    const invoiceId = uuidv4();
    await db('invoices').insert({
      tenant, invoice_id: invoiceId, client_id: clientId, invoice_number: 'JOB-VOID-1', invoice_date: '2026-03-01',
      due_date: '2026-03-31', total_amount: 0, status: 'draft', is_manual: true, currency_code: 'USD',
      tax_provider: 'fake',
    });
    await db.transaction(async (trx) => {
      const client = await getClientDetails(trx, tenant, clientId);
      await persistManualInvoiceCharges(
        trx, invoiceId, [{ service_id: serviceId, rate: 10000, quantity: 1, description: 'Line' }] as any,
        client, { user: { id: userId } } as any, tenant,
      );
      await calculateAndDistributeTax(trx, invoiceId, client, new TaxService(), tenant);
      await updateInvoiceTotalsAndRecordTransaction(trx, invoiceId, client, tenant, 'JOB-VOID-1');
    });
    await job();

    await db.transaction(async (trx) => {
      await enqueueTaxProviderOperation(trx, tenant, {
        invoiceId, provider: 'fake', documentCode: invoiceId, operation: 'commit', payload: { inputVersion: 1 },
      });
      await enqueueTaxProviderOperation(trx, tenant, {
        invoiceId, provider: 'fake', documentCode: invoiceId, operation: 'void', payload: { reason: 'voided' },
      });
    });

    expect(await job()).toMatchObject({ total: 1, succeeded: 1 });
    expect((await listTaxProviderOperationsForInvoice(db, tenant, invoiceId)).map((op) => [op.operation, op.status]))
      .toEqual([['calculate', 'succeeded'], ['commit', 'succeeded'], ['void', 'succeeded']]);
    expect(fake.documents(tenant).get(invoiceId)?.status).toBe('voided');
    expect(await getTaxProviderDocument(db, tenant, invoiceId)).toMatchObject({ status: 'voided', lastError: null });
    expect(await job()).toMatchObject({ total: 0 });
  });
});
