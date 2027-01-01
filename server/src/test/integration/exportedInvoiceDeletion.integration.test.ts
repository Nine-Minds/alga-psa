import { randomUUID } from 'node:crypto';
import type { Knex } from 'knex';
import { NextRequest } from 'next/server';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { tenantDb } from '@alga-psa/db';
import { publishWorkflowEvent } from '@alga-psa/event-bus/publishers';
import {
  deleteDraftInvoice,
  deleteInvoiceWithKnex,
  finalizeInvoice,
  hardDeleteInvoice,
  unfinalizeInvoice,
  updateDraftInvoiceProperties,
} from '@alga-psa/billing/actions/invoiceModification';
import { reverseRecurringInvoice } from '@alga-psa/billing/actions/billingCycleActions';
import { changeInvoiceTaxSourceInternal, validateInvoiceFinalization } from '@alga-psa/billing/actions/taxSourceActions';
import { getEnrichedInvoiceViewModel } from '@alga-psa/billing/actions/invoiceQueries';
import { voidInvoice } from '@alga-psa/billing/actions/voidInvoiceActions';
import { ExpectedInvoiceActionError } from '@alga-psa/billing/lib/invoiceDeletionErrors';
import { AccountingExportRepository } from '@alga-psa/billing/repositories/accountingExportRepository';
import { notifyInvoiceTerminalStatus } from '@alga-psa/billing/services/accountingSync/invoiceTerminalStatusHandlers';
import { ApiBaseController } from '../../lib/api/controllers/ApiBaseController';
import { FinancialService } from '../../lib/api/services/FinancialService';
import { InvoiceService } from '../../lib/api/services/InvoiceService';
import { POST } from '../../app/api/v1/financial/bulk/invoices/route';
import { DELETE } from '../../app/api/v1/invoices/[id]/route';
import { createTestDbConnection, wireLocalTestDbEnv } from '../../../test-utils/dbConfig';
import { createClient, createTenant, createUser } from '../../../test-utils/testDataFactory';

const auth = vi.hoisted(() => ({
  tenant: '',
  userId: '',
  canDelete: true,
  canVoid: true,
}));

vi.mock('@alga-psa/auth', async (importOriginal) => ({
  ...await importOriginal<typeof import('@alga-psa/auth')>(),
  withAuth: (action: (...args: unknown[]) => unknown) => (...args: unknown[]) =>
    action({ user_id: auth.userId, user_type: 'internal', tenant: auth.tenant }, { tenant: auth.tenant }, ...args),
}));

vi.mock('@alga-psa/auth/rbac', async (importOriginal) => ({
  ...await importOriginal<typeof import('@alga-psa/auth/rbac')>(),
  hasPermission: async (_user: unknown, _resource: string, action: string) =>
    action === 'delete' ? auth.canDelete : action === 'void' ? auth.canVoid : action !== 'remote_mutate',
}));

vi.mock('../../lib/auth/rbac', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../lib/auth/rbac')>(),
  hasPermission: async (_user: unknown, _resource: string, action: string) =>
    action === 'delete' ? auth.canDelete : action === 'void' ? auth.canVoid : action !== 'remote_mutate',
}));

vi.mock('@alga-psa/db', async (importOriginal) => ({
  ...await importOriginal<typeof import('@alga-psa/db')>(),
  createTenantKnex: async () => ({ knex: trx, tenant: auth.tenant }),
}));

vi.mock('../../lib/db/db', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../lib/db/db')>(),
  getConnection: async () => trx,
}));

vi.mock('@alga-psa/event-bus/publishers', async (importOriginal) => ({
  ...await importOriginal<typeof import('@alga-psa/event-bus/publishers')>(),
  publishWorkflowEvent: vi.fn(async () => undefined),
}));

vi.mock('@alga-psa/billing/services/accountingSync/invoiceTerminalStatusHandlers', async (importOriginal) => ({
  ...await importOriginal<typeof import('@alga-psa/billing/services/accountingSync/invoiceTerminalStatusHandlers')>(),
  notifyInvoiceTerminalStatus: vi.fn(async () => undefined),
}));

vi.mock('@alga-psa/billing/services/autopayBridge', async (importOriginal) => ({
  ...await importOriginal<typeof import('@alga-psa/billing/services/autopayBridge')>(),
  signalAutopayInvoiceSettled: vi.fn(async () => undefined),
}));

const exportedRefusal = {
  actionError: 'This invoice is synced to an accounting system — void it instead of deleting.',
  messageKey: 'msp/invoicing:errors.invoice.syncedVoidInstead',
};
const exportingRefusal = {
  actionError: 'An accounting export is being prepared for this invoice. Wait for it to finish before changing the invoice.',
  messageKey: 'msp/invoicing:draftInvoiceAdjustments.blocked.exporting',
};

let db: Knex;
let trx: Knex.Transaction;
let clientId: string;
let invoiceId: string;
const table = (name: string, tenant = auth.tenant) => tenantDb(trx, tenant).table(name);
const invoice = () => table('invoices').where({ invoice_id: invoiceId });
const deleteAudit = () => table('audit_logs').where({ record_id: invoiceId, operation: 'invoice_deleted' });
const deleteFromDb = () => deleteInvoiceWithKnex(trx, auth.tenant, invoiceId, auth.userId, { requireDraft: true });

async function addMapping(integrationType: string, tenant = auth.tenant, deletedAt: string | null = null) {
  const [mapping] = await table('tenant_external_entity_mappings', tenant).insert({
    tenant,
    integration_type: integrationType,
    alga_entity_type: 'invoice',
    alga_entity_id: invoiceId,
    external_entity_id: randomUUID(),
    sync_status: 'synced',
    deleted_at: deletedAt,
  }).returning('*');
  return { mapping, read: () => table('tenant_external_entity_mappings', tenant).where({ id: mapping.id }).first() };
}

async function addExportLine(adapterType: string, batchStatus: string, lineStatus: string, tenant = auth.tenant) {
  const [batch] = await table('accounting_export_batches', tenant).insert({
    tenant,
    adapter_type: adapterType,
    status: batchStatus,
  }).returning('*');
  const [line] = await table('accounting_export_lines', tenant).insert({
    tenant,
    batch_id: batch.batch_id,
    document_id: invoiceId,
    amount_cents: 1000,
    currency_code: 'USD',
    status: lineStatus,
  }).returning('*');
  return {
    batch, line,
    readBatch: () => table('accounting_export_batches', tenant).where({ batch_id: batch.batch_id }).first(),
    readLine: () => table('accounting_export_lines', tenant).where({ line_id: line.line_id }).first(),
  };
}

async function expectDbRefusal(refusal = exportedRefusal) {
  const before = await invoice().first();
  const error = await deleteFromDb().catch((error: unknown) => error);
  expect(error).toBeInstanceOf(ExpectedInvoiceActionError);
  expect(error).toMatchObject({ message: refusal.actionError, i18nKey: refusal.messageKey });
  expect(await invoice().first()).toEqual(before);
  expect(await deleteAudit()).toEqual([]);
}

const deleteThroughRoute = (id = invoiceId) =>
  DELETE(new NextRequest(`http://test.local/api/v1/invoices/${id}`), { params: Promise.resolve({ id }) });

const voidThroughRoute = () =>
  POST(new NextRequest('http://test.local/api/v1/financial/bulk/invoices', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      operation: 'cancel',
      invoice_ids: [invoiceId],
      parameters: { reason: 'Duplicate invoice' },
    }),
  }));

beforeAll(async () => {
  wireLocalTestDbEnv();
  db = await createTestDbConnection({ runSeeds: false, recreate: false });
});

afterAll(async () => {
  await db?.destroy();
});

beforeEach(async () => {
  vi.clearAllMocks();
  trx = await db.transaction();
  auth.canDelete = true;
  auth.canVoid = true;
  auth.tenant = await createTenant(trx);
  auth.userId = await createUser(trx, auth.tenant);
  clientId = await createClient(trx, auth.tenant);
  invoiceId = randomUUID();
  await table('invoices').insert({
    tenant: auth.tenant,
    invoice_id: invoiceId,
    client_id: clientId,
    invoice_number: 'EXPORT-1',
    invoice_date: '2026-01-01',
    due_date: '2026-01-31',
    status: 'draft',
    total_amount: 1000,
  });

  // Give the route an authenticated API-key context and point its service at
  // the test transaction. The controller, permission check, error middleware,
  // invoice engine, export guard, and database queries all run in-process.
  vi.spyOn(ApiBaseController.prototype as unknown as {
    authenticate: (request: NextRequest) => Promise<unknown>;
  }, 'authenticate').mockImplementation(async (request) => Object.assign(request, {
    context: {
      tenant: auth.tenant,
      userId: auth.userId,
      user: { tenant: auth.tenant, user_id: auth.userId, user_type: 'internal' },
    },
  }));
  vi.spyOn(InvoiceService.prototype as unknown as {
    getKnex: () => Promise<{ knex: Knex; tenant: string }>;
  }, 'getKnex').mockResolvedValue({ knex: trx, tenant: auth.tenant });
  vi.spyOn(FinancialService.prototype as unknown as {
    getKnex: () => Promise<{ knex: Knex; tenant: string }>;
  }, 'getKnex').mockResolvedValue({ knex: trx, tenant: auth.tenant });
});

afterEach(async () => {
  vi.restoreAllMocks();
  await trx?.rollback();
});

describe('shared invoice deletion engine', () => {
  it.each([
    ['xero', null],
    ['quickbooks_online', null],
    ['xero', '2026-01-02T00:00:00Z'],
  ] as const)('T001 refuses a %s invoice mapping (tombstone at %s)', async (adapter, deletedAt) => {
    const evidence = await addMapping(adapter, auth.tenant, deletedAt);
    await expectDbRefusal();
    expect(await evidence.read()).toEqual(evidence.mapping);
  });

  it.each([
    ['quickbooks_csv', 'ready', 'delivered'],
    ['quickbooks_desktop', 'ready', 'posted'],
    ['xero_csv', 'delivered', 'ready'],
    ['xero_csv', 'posted', 'ready'],
  ])('T001 refuses file-only %s evidence (batch %s, line %s)', async (adapter, batchStatus, lineStatus) => {
    const evidence = await addExportLine(adapter, batchStatus, lineStatus);
    expect(await table('tenant_external_entity_mappings').where({ alga_entity_id: invoiceId })).toEqual([]);
    await expectDbRefusal();
    expect(await evidence.readBatch()).toEqual(evidence.batch);
    expect(await evidence.readLine()).toEqual(evidence.line);
  });

  it('T002 refuses a validating export and preserves the reservation', async () => {
    const evidence = await addExportLine('quickbooks_csv', 'pending', 'pending');
    const executionId = randomUUID();
    await new AccountingExportRepository(trx, auth.tenant).reserveInvoicesForExport(
      evidence.batch.batch_id, [invoiceId], 'pending', '2026-01-03T00:00:00Z', executionId,
    );
    const reservation = await evidence.readBatch();
    expect(reservation).toMatchObject({ status: 'validating', execution_id: executionId });
    await expectDbRefusal(exportingRefusal);
    expect(await evidence.readBatch()).toEqual(reservation);
    expect(await evidence.readLine()).toEqual(evidence.line);
  });

  it('T002 deletes a never-exported draft and writes its deletion audit', async () => {
    await expect(deleteFromDb()).resolves.toEqual({ deleted: true });
    expect(await invoice().first()).toBeUndefined();
    expect(await deleteAudit()).toHaveLength(1);
  });

  it.each(['failed', 'cancelled'])('allows deletion when file export membership is only %s', async (status) => {
    await addExportLine('quickbooks_csv', status, 'pending');
    await expect(deleteFromDb()).resolves.toEqual({ deleted: true });
    expect(await invoice().first()).toBeUndefined();
  });

  it('ignores another tenant’s mapping and export evidence for the same document ID', async () => {
    const foreignTenant = await createTenant(trx);
    const mapping = await addMapping('xero', foreignTenant);
    const exported = await addExportLine('xero_csv', 'posted', 'posted', foreignTenant);
    const validating = await addExportLine('xero_csv', 'validating', 'pending', foreignTenant);
    await expect(deleteFromDb()).resolves.toEqual({ deleted: true });
    expect(await mapping.read()).toEqual(mapping.mapping);
    expect(await exported.readLine()).toEqual(exported.line);
    expect(await validating.readLine()).toEqual(validating.line);
  });

  it('preserves invoice children, credit, recurring periods and usage when export blocks deletion', async () => {
    await addMapping('xero');
    const link = { tenant: auth.tenant, invoice_id: invoiceId };
    await table('invoice_charges').insert({
      ...link, description: 'Usage', quantity: 1, unit_price: 1000, total_price: 1000,
    });
    await table('invoice_annotations').insert({
      ...link, user_id: auth.userId, content: 'Invoice note', is_internal: true,
    });
    const [{ transaction_id }] = await table('transactions').insert({
      ...link, client_id: clientId, type: 'credit_issuance_from_negative_invoice', amount: 100,
    }).returning('transaction_id');
    await table('credit_tracking').insert({
      tenant: auth.tenant, client_id: clientId, transaction_id, amount: 100, remaining_amount: 100,
    });
    await table('recurring_service_periods').insert({
      ...link,
      schedule_key: 'exported-invoice-schedule',
      period_key: '2026-01-01..2026-02-01',
      obligation_id: randomUUID(),
      charge_family: 'usage',
      cadence_owner: 'client',
      due_position: 'arrears',
      lifecycle_state: 'billed',
      service_period_start: '2026-01-01',
      service_period_end: '2026-02-01',
      invoice_window_start: '2026-02-01',
      invoice_window_end: '2026-03-01',
      invoice_linked_at: '2026-02-01T00:00:00Z',
      provenance_kind: 'generated',
      source_rule_version: 'v1',
    });
    const [{ id: serviceTypeId }] = await table('service_types').insert({
      tenant: auth.tenant, name: 'Usage',
    }).returning('id');
    const [{ service_id }] = await table('service_catalog').insert({
      tenant: auth.tenant, service_name: 'Usage', billing_method: 'usage', custom_service_type_id: serviceTypeId,
    }).returning('service_id');
    const [{ usage_id }] = await table('usage_tracking').insert({
      tenant: auth.tenant, client_id: clientId, service_id, usage_date: '2026-01-01', quantity: 1, invoiced: true,
    }).returning('usage_id');
    await table('invoice_usage_records').insert({ ...link, invoice_usage_record_id: randomUUID(), usage_id });

    const readChildren = () => Promise.all([
      table('invoice_charges').where({ invoice_id: invoiceId }).first(),
      table('invoice_annotations').where({ invoice_id: invoiceId }).first(),
      table('transactions').where({ transaction_id }).first(),
      table('credit_tracking').where({ transaction_id }).first(),
      table('recurring_service_periods').where({ invoice_id: invoiceId }).first(),
      table('usage_tracking').where({ usage_id }).first(),
      table('invoice_usage_records').where({ invoice_id: invoiceId }).first(),
    ]);
    const before = await readChildren();
    await expectDbRefusal();
    expect(await readChildren()).toEqual(before);
    expect(publishWorkflowEvent).not.toHaveBeenCalled();
    expect(notifyInvoiceTerminalStatus).not.toHaveBeenCalled();
  });
});

describe('invoice deletion actions and REST', () => {
  it.each(['exported', 'validating'])('T003 returns the %s refusal and translation key through all deletion actions', async (state) => {
    const refusal = state === 'exported' ? exportedRefusal : exportingRefusal;
    if (state === 'exported') await addMapping('xero');
    else await addExportLine('quickbooks_csv', 'validating', 'pending');

    await expect(hardDeleteInvoice(invoiceId)).resolves.toEqual(refusal);
    await expect(deleteDraftInvoice(invoiceId)).resolves.toEqual(refusal);
    await expect(reverseRecurringInvoice({ invoiceId })).resolves.toEqual(refusal);
    expect(await invoice().first()).toBeDefined();
    expect(await deleteAudit()).toEqual([]);
    expect(publishWorkflowEvent).not.toHaveBeenCalled();
  });

  it.each(['exported', 'validating'])('T004 responds with HTTP 409 for %s invoices', async (state) => {
    const refusal = state === 'exported' ? exportedRefusal : exportingRefusal;
    if (state === 'exported') await addMapping('xero');
    else await addExportLine('quickbooks_csv', 'validating', 'pending');

    const response = await deleteThroughRoute();
    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toMatchObject({
      error: { code: 'CONFLICT', message: refusal.actionError },
    });
    expect(await invoice().first()).toBeDefined();
    expect(await deleteAudit()).toEqual([]);
    expect(publishWorkflowEvent).not.toHaveBeenCalled();
    expect(notifyInvoiceTerminalStatus).not.toHaveBeenCalled();
  });

  it('keeps the REST not-found and permission outcomes', async () => {
    expect((await deleteThroughRoute(randomUUID())).status).toBe(404);
    auth.canDelete = false;
    expect((await deleteThroughRoute()).status).toBe(403);
    await expect(deleteDraftInvoice(invoiceId)).resolves.toMatchObject({
      permissionError: 'Permission denied: invoice delete required',
    });
    expect(await invoice().first()).toBeDefined();
  });

  it('keeps the finalized and recorded-payment safeguards for draft deletion', async () => {
    await invoice().update({ finalized_at: '2026-01-01T00:00:00Z' });
    await expect(deleteDraftInvoice(invoiceId)).resolves.toMatchObject({
      actionError: 'Only draft invoices can be deleted; void the invoice instead.',
    });
    expect((await deleteThroughRoute()).status).toBe(409);
    await invoice().update({ finalized_at: null });
    await table('invoice_payments').insert({ tenant: auth.tenant, invoice_id: invoiceId, amount: 100 });
    await expect(deleteDraftInvoice(invoiceId)).resolves.toMatchObject({
      actionError: 'Invoices with recorded payments cannot be deleted',
    });
    expect((await deleteThroughRoute()).status).toBe(409);
    expect(await deleteAudit()).toEqual([]);
    expect(await invoice().first()).toBeDefined();
    expect(notifyInvoiceTerminalStatus).not.toHaveBeenCalled();
  });

  it('deletes an eligible draft through REST and notifies after successful deletion', async () => {
    expect((await deleteThroughRoute()).status).toBe(204);
    expect(await invoice().first()).toBeUndefined();
    expect(await deleteAudit()).toHaveLength(1);
    expect(notifyInvoiceTerminalStatus).toHaveBeenCalledWith(expect.objectContaining({ invoiceId, newStatus: 'cancelled' }));
  });

  it('preserves the edit, unfinalize and tax-source refusal messages', async () => {
    await addMapping('xero');
    await expect(updateDraftInvoiceProperties(invoiceId, {
      invoiceNumber: 'EXPORT-2',
      invoiceDate: '2026-01-02',
    })).resolves.toEqual({
      actionError: 'This invoice is synced to an accounting system — adjustments are locked. Void it and reissue, or issue a credit note for the difference.',
      messageKey: 'msp/invoicing:errors.invoice.syncedAdjustmentsLocked',
    });
    await invoice().update({ status: 'sent', finalized_at: '2026-01-01T00:00:00Z', tax_source: 'internal' });
    await expect(unfinalizeInvoice(invoiceId)).resolves.toMatchObject({
      actionError: 'This invoice is synced to an accounting system — it cannot be reopened. Void it and reissue, or issue a credit note for the difference.',
    });
    await expect(changeInvoiceTaxSourceInternal(trx, auth.tenant, invoiceId, 'pending_external')).resolves.toEqual({
      success: false,
      error: 'This invoice is synced to an accounting system — its tax source cannot change. Void it and reissue.',
    });
  });

  it('voids the same unfinalized CSV-exported draft after Drafts deletion is refused', async () => {
    const before = await invoice().first();
    expect(before).toMatchObject({ status: 'draft', finalized_at: null });
    expect(await table('tenant_external_entity_mappings').where({ alga_entity_id: invoiceId })).toEqual([]);
    await expect(getEnrichedInvoiceViewModel(invoiceId)).resolves.toMatchObject({ canVoidExportedDraft: false });

    const evidence = await addExportLine('quickbooks_csv', 'delivered', 'delivered');

    await expect(deleteDraftInvoice(invoiceId)).resolves.toEqual(exportedRefusal);
    expect(await invoice().first()).toEqual(before);
    expect(await evidence.readBatch()).toEqual(evidence.batch);
    expect(await evidence.readLine()).toEqual(evidence.line);

    await expect(getEnrichedInvoiceViewModel(invoiceId)).resolves.toMatchObject({ canVoidExportedDraft: true });
    await expect(voidInvoice(invoiceId, 'Duplicate invoice')).resolves.toEqual({ success: true });
    const cancelledInvoice = await invoice().first();
    expect(cancelledInvoice).toMatchObject({ status: 'cancelled', finalized_at: null });
    const cancellationEntries = () => table('transactions').where({ invoice_id: invoiceId, type: 'invoice_cancelled' });
    const cancellation = await cancellationEntries();
    expect(cancellation).toHaveLength(1);

    await expect(validateInvoiceFinalization(invoiceId)).resolves.toEqual({
      canFinalize: false,
      code: 'cancelled',
      error: 'Cancelled invoices cannot be finalized',
    });
    await expect(finalizeInvoice(invoiceId)).resolves.toEqual({
      actionError: 'Cancelled invoices cannot be finalized',
    });
    expect(await invoice().first()).toEqual(cancelledInvoice);
    expect(await cancellationEntries()).toEqual(cancellation);
    expect(await evidence.readBatch()).toEqual(evidence.batch);
    expect(await evidence.readLine()).toEqual(evidence.line);
    expect(await deleteAudit()).toEqual([]);
    expect(await table('audit_logs').where({ record_id: invoiceId, operation: 'invoice_finalized' })).toEqual([]);
    expect(publishWorkflowEvent).not.toHaveBeenCalled();
    expect(await table('accounting_sync_operations').where({ alga_entity_id: invoiceId })).toEqual([]);
  });

  it('still validates and finalizes an ordinary draft', async () => {
    await expect(validateInvoiceFinalization(invoiceId)).resolves.toEqual({ canFinalize: true });
    await expect(finalizeInvoice(invoiceId)).resolves.toMatchObject({ success: true });
    expect(await invoice().first()).toMatchObject({ status: 'sent', finalized_at: expect.anything() });
    expect(await table('audit_logs').where({ record_id: invoiceId, operation: 'invoice_finalized' })).toHaveLength(1);
  });

  it.each([
    ['unexported', 'Drafts must be deleted, not voided.'],
    ['validating', 'An accounting export is being prepared for this invoice. Wait for it to finish before voiding it.'],
  ])('refuses action and API void for a %s draft', async (state, error) => {
    if (state === 'validating') {
      const evidence = await addExportLine('quickbooks_csv', 'pending', 'pending');
      await new AccountingExportRepository(trx, auth.tenant).reserveInvoicesForExport(
        evidence.batch.batch_id, [invoiceId], 'pending', '2026-01-03T00:00:00Z', randomUUID(),
      );
      await expect(deleteDraftInvoice(invoiceId)).resolves.toEqual(exportingRefusal);
    }

    await expect(getEnrichedInvoiceViewModel(invoiceId)).resolves.toMatchObject({ canVoidExportedDraft: false });
    await expect(voidInvoice(invoiceId, 'Duplicate invoice')).resolves.toEqual({ success: false, error });
    const response = await voidThroughRoute();
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      data: { data: { results: [{ id: invoiceId, success: false, error }] } },
    });
    expect(await invoice().first()).toMatchObject({ status: 'draft', finalized_at: null });

    if (state === 'unexported') {
      await expect(deleteDraftInvoice(invoiceId)).resolves.toEqual({ success: true });
      expect(await invoice().first()).toBeUndefined();
    }
  });

  it('requires void permission on both surfaces even with completed export evidence', async () => {
    const evidence = await addExportLine('quickbooks_csv', 'ready', 'delivered');
    auth.canVoid = false;
    await expect(getEnrichedInvoiceViewModel(invoiceId)).resolves.toMatchObject({ canVoidExportedDraft: false });
    await expect(voidInvoice(invoiceId, 'Duplicate invoice')).resolves.toEqual({
      success: false,
      error: 'Permission denied: invoice void required',
    });
    expect((await voidThroughRoute()).status).toBe(403);
    expect(await invoice().first()).toMatchObject({ status: 'draft', finalized_at: null });
    expect(await evidence.readLine()).toEqual(evidence.line);
  });

  it('keeps the recorded-payment safeguard for an exported draft', async () => {
    const evidence = await addExportLine('quickbooks_csv', 'ready', 'delivered');
    await table('invoice_payments').insert({ tenant: auth.tenant, invoice_id: invoiceId, amount: 100 });

    await expect(voidInvoice(invoiceId, 'Duplicate invoice')).resolves.toMatchObject({
      success: false,
      error: expect.stringMatching(/before voiding/),
    });
    expect(await invoice().first()).toMatchObject({ status: 'draft', finalized_at: null });
    expect(await evidence.readLine()).toEqual(evidence.line);
    expect(await table('transactions').where({ invoice_id: invoiceId, type: 'invoice_cancelled' })).toEqual([]);
  });

  it('voids an exported draft through the REST bulk cancel route and retains its mapping', async () => {
    const evidence = await addMapping('xero');
    expect((await deleteThroughRoute()).status).toBe(409);

    const response = await voidThroughRoute();
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      data: { data: { results: [{
        id: invoiceId,
        success: true,
        outcome: 'voided',
        result: { status: 'cancelled', finalized_at: null },
      }] } },
    });
    expect(await invoice().first()).toMatchObject({ status: 'cancelled', finalized_at: null });
    expect(await evidence.read()).toEqual(evidence.mapping);
    expect(await table('accounting_sync_operations').where({ alga_entity_id: invoiceId })).toEqual([]);
  });

  it('T005 voids a finalized Xero-exported invoice locally and retains its mapping', async () => {
    const evidence = await addMapping('xero');
    await invoice().update({ status: 'sent', finalized_at: '2026-01-01T00:00:00Z' });

    await expect(voidInvoice(invoiceId, 'Duplicate invoice')).resolves.toMatchObject({ success: true });
    expect(await invoice().first()).toMatchObject({ status: 'cancelled' });
    expect(await evidence.read()).toEqual(evidence.mapping);
    expect(await deleteAudit()).toEqual([]);
    expect(await table('accounting_sync_operations').where({ alga_entity_id: invoiceId })).toEqual([]);
  });
});
