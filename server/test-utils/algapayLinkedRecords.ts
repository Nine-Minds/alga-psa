/**
 * T002 helpers shared by the AlgaPay suites. Callers mock `@alga-psa/auth`
 * (withAuth, getSession), rbac and `createTenantKnex` so the real actions and
 * services run against the suite database.
 */
import { randomUUID } from 'node:crypto';
import type { Knex } from 'knex';
import { expect, vi } from 'vitest';
import { tenantDb, type ServiceContext } from '@alga-psa/db';
import { applyCreditToInvoice } from '@alga-psa/billing/actions/creditActions';
import {
  addManualItemsToInvoice,
  finalizeInvoiceWithKnex,
  hardDeleteInvoice,
  unfinalizeInvoice,
  updateInvoiceManualItems,
} from '@alga-psa/billing/actions/invoiceModification';
import { updateManualInvoice } from '@alga-psa/billing/actions/manualInvoiceActions';
import { updateInvoiceTaxSource } from '@alga-psa/billing/actions/taxSourceActions';
import { voidInvoice, voidInvoiceInAlgaOnly } from '@alga-psa/billing/actions/voidInvoiceActions';
import { invoiceInboundActions } from '@alga-psa/billing/actions/inboundActions';
import { voidInvoiceLocally } from '@alga-psa/billing/lib/invoiceVoidCore';
import { applyExternalVoidToInvoice } from '@alga-psa/billing/services/accountingSync/externalVoidApplier';
import { ApiInvoiceController } from '../src/lib/api/controllers/ApiInvoiceController';
import { handleApiError } from '../src/lib/api/middleware/apiMiddleware';
import { FinancialService } from '../src/lib/api/services/FinancialService';
import { InvoiceService } from '../src/lib/api/services/InvoiceService';

export function linkedRecordServices(knex: Knex, tenant: string, actor: string) {
  const financial = new FinancialService();
  const invoices = new InvoiceService();
  for (const service of [financial, invoices]) {
    vi.spyOn(service as any, 'validatePermissions').mockResolvedValue(undefined);
    vi.spyOn(service as any, 'getKnex').mockResolvedValue({ knex, tenant });
  }
  const ctx = {
    tenant, userId: actor,
    user: { user_id: actor, tenant, user_type: 'internal' },
  } as ServiceContext;
  return { financial, invoices, ctx };
}

/** `POST /invoices/bulk/credit` through its controller, which words the per-invoice errors. */
export async function bulkApplyCredit(
  invoices: InvoiceService, ctx: ServiceContext, invoiceIds: string[], amount: number,
): Promise<{ results: Array<{ invoice_id: string }>; errors: string[] }> {
  const controller = new ApiInvoiceController();
  (controller as any).invoiceService = invoices;
  vi.spyOn(controller as any, 'authenticate').mockResolvedValue({ context: ctx });
  vi.spyOn(controller as any, 'checkPermission').mockResolvedValue(undefined);
  const response = await controller.bulkApplyCredit()({
    json: async () => ({ invoice_ids: invoiceIds, credit_amount_per_invoice: amount }),
  } as any);
  return (await response.json()).data;
}

/** No REST path or UI action records a payment or applies credit against a refund note. */
async function expectSettlementRefused(knex: Knex, tenant: string, actor: string, noteId: string) {
  const { financial, invoices, ctx } = linkedRecordServices(knex, tenant, actor);
  const db = tenantDb(knex, tenant);
  const { client_id } = await db.table('invoices').where({ invoice_id: noteId }).first('client_id');
  const row = { client_id, invoice_id: noteId, amount: 100, balance_after: 0, tenant };
  const [unrelated] = await db.table('transactions')
    .insert({ tenant, client_id, type: 'service_adjustment', status: 'completed', amount: 100 })
    .returning('transaction_id');
  const before = await tenantBooks(knex, tenant);
  const reason = /records an AlgaPay refund correction/;

  const calls: Array<() => Promise<unknown>> = [
    () => invoices.recordPayment({ invoice_id: noteId, payment_amount: 100, payment_method: 'check' } as any, ctx),
    () => invoices.recordRefund({ invoice_id: noteId, refund_amount: 100, reason: 'T002' } as any, ctx),
    () => invoices.applyCredit({ invoice_id: noteId, credit_amount: 100 }, ctx),
    () => financial.applyCreditToInvoice({ client_id, invoice_id: noteId, requested_amount: 100 }, ctx),
    ...['payment', 'partial_payment', 'credit_application'].flatMap((type) => [
      () => financial.createTransaction({ ...row, type } as any, ctx),
      () => financial.update(unrelated.transaction_id, { type, invoice_id: noteId } as any, ctx),
    ]),
  ];
  for (const call of calls) {
    const error: any = await call().then(() => null, (failure) => failure);
    expect(error?.message).toMatch(reason);
    expect(handleApiError(error).status).toBe(409);
  }
  expect(await bulkApplyCredit(invoices, ctx, [noteId], 100)).toEqual({
    results: [], errors: [expect.stringMatching(reason)],
  });
  expect(await applyCreditToInvoice(client_id, noteId, 100))
    .toMatchObject({
      actionError: expect.stringMatching(reason),
      messageKey: 'msp/invoicing:errors.void.linkedRefundNote',
    });

  expect(await tenantBooks(knex, tenant)).toEqual(before);
  await db.table('transactions').where(unrelated).delete();
}

/** No generic edit or delete reaches a ledger row of a linked correction. */
export async function expectTransactionEditsRefused(
  knex: Knex, tenant: string, actor: string, transactionIds: string[],
) {
  const { financial, ctx } = linkedRecordServices(knex, tenant, actor);
  const before = await tenantBooks(knex, tenant);
  for (const transactionId of transactionIds) {
    const calls: Array<() => Promise<unknown>> = [
      ...[{ metadata: {} }, { amount: 1 }, { status: 'rejected' }, { type: 'service_adjustment' }]
        .map((patch) => () => financial.update(transactionId, patch as any, ctx)),
      () => financial.delete(transactionId, ctx),
    ];
    for (const call of calls) {
      const error: any = await call().then(() => null, (failure) => failure);
      expect(error?.message).toMatch(/belongs to an AlgaPay refund correction/);
      expect(handleApiError(error).status).toBe(409);
    }
  }
  expect(await tenantBooks(knex, tenant)).toEqual(before);
}

/** REST `recordRefund` against the source invoice of an adjustment, including its delegation state. */
export async function expectRecordRefundRefused(knex: Knex, tenant: string, actor: string, invoiceId: string) {
  const { invoices, ctx } = linkedRecordServices(knex, tenant, actor);
  const books = async () => [
    await tenantBooks(knex, tenant),
    await tenantDb(knex, tenant).table('algapay_invoice_delegations').orderBy('delegation_id'),
  ];
  const before = await books();
  const error: any = await invoices.recordRefund(
    { invoice_id: invoiceId, refund_amount: 1000, reason: 'T002' } as any, ctx).then(() => null, (failure) => failure);
  expect(error?.message).toMatch(/has an AlgaPay refund or credit on record/);
  expect(handleApiError(error).status).toBe(409);
  expect(await books()).toEqual(before);
}

/** Every financial record a refusal must leave alone. */
export async function tenantBooks(knex: Knex, tenant: string) {
  const db = tenantDb(knex, tenant);
  const tables: Array<[string, string]> = [
    ['invoices', 'invoice_id'],
    ['invoice_charges', 'item_id'],
    ['invoice_payments', 'payment_id'],
    ['transactions', 'transaction_id'],
    ['credit_tracking', 'credit_id'],
    ['credit_allocations', 'allocation_id'],
    ['algapay_adjustment_effects', 'effect_id'],
    ['algapay_adjustment_legs', 'leg_id'],
  ];
  return Object.fromEntries(await Promise.all(tables.map(
    async ([table, key]) => [table, await db.table(table).orderBy(key)] as const,
  )));
}

async function mapInvoice(knex: Knex, tenant: string, invoiceId: string) {
  const externalId = randomUUID();
  await tenantDb(knex, tenant).table('tenant_external_entity_mappings').insert({
    tenant, integration_type: 't002-webhook', alga_entity_type: 'invoice',
    alga_entity_id: invoiceId, external_entity_id: externalId,
  });
  return externalId;
}

export async function setStatusByWebhook(knex: Knex, tenant: string, invoiceId: string, status: string) {
  const externalId = await mapInvoice(knex, tenant, invoiceId);
  const action = invoiceInboundActions.find(({ name }) => name === 'updateInvoiceStatusByExternalId')!;
  try {
    return await action.handle(
      { tenant, webhookSlug: 't002-webhook', deliveryId: randomUUID() } as any,
      { external_id: externalId, status } as any,
    );
  } finally {
    await tenantDb(knex, tenant).table('tenant_external_entity_mappings')
      .where({ external_entity_id: externalId }).delete();
  }
}

/** The authoritative check alone, without the unlocked fast-fail in front of it. */
export async function voidUnderLock(knex: Knex, tenant: string, invoiceId: string) {
  return knex.transaction(async (trx) => {
    const db = tenantDb(trx, tenant);
    const invoice = await db.table('invoices').where({ invoice_id: invoiceId }).forUpdate().first();
    return voidInvoiceLocally(trx, tenant, {
      invoice, lockedInvoice: invoice, reason: 'T002', actorUserId: null, now: new Date().toISOString(),
    });
  });
}

/** Every generic void path, each refusing with the linked-record reason and writing nothing. */
export async function expectVoidRefused(
  knex: Knex, tenant: string, actor: string, invoiceId: string,
  code: 'linked_refund_note' | 'linked_adjustment_source',
) {
  const before = await tenantBooks(knex, tenant);
  const reason = code === 'linked_refund_note' ? /refund correction\. It cannot/ : /refund correction that is posted/;
  const { invoices, ctx } = linkedRecordServices(knex, tenant, actor);

  expect(await voidInvoice(invoiceId, 'T002')).toMatchObject({ success: false, error: expect.stringMatching(reason) });
  expect(await voidInvoiceInAlgaOnly(invoiceId, 'T002'))
    .toMatchObject({ success: false, error: expect.stringMatching(reason) });
  await expect(invoices.voidInvoice(invoiceId, ctx)).rejects.toThrow(reason);
  expect(await applyExternalVoidToInvoice({
    knex, tenantId: tenant, invoiceId, adapterType: 'quickbooks_online', targetRealm: 'realm',
  })).toMatchObject({ status: 'blocked', reasonCode: code });
  expect(await voidUnderLock(knex, tenant, invoiceId)).toMatchObject({ ok: false, code });
  expect(await setStatusByWebhook(knex, tenant, invoiceId, 'cancelled')).toMatchObject({ success: false });

  expect(await tenantBooks(knex, tenant)).toEqual(before);
}

export async function expectReopenRefused(knex: Knex, tenant: string, actor: string, invoiceId: string) {
  const before = await tenantBooks(knex, tenant);
  const reason = /cannot be (voided, deleted, unfinalized|unfinalized or deleted)/i;
  const { invoices, ctx } = linkedRecordServices(knex, tenant, actor);

  expect(await unfinalizeInvoice(invoiceId)).toMatchObject({ actionError: expect.stringMatching(reason) });
  expect(await hardDeleteInvoice(invoiceId)).toMatchObject({ actionError: expect.stringMatching(reason) });
  await expect(invoices.delete(invoiceId, ctx)).rejects.toThrow(reason);
  expect(await setStatusByWebhook(knex, tenant, invoiceId, 'draft')).toMatchObject({ success: false });

  expect(await tenantBooks(knex, tenant)).toEqual(before);
}

/** Each "Refuse" cell for an issued or consumed refund note. */
export async function expectRefundNoteProtected(
  knex: Knex, tenant: string, actor: string, noteId: string, otherProfileId: string,
) {
  await expectVoidRefused(knex, tenant, actor, noteId, 'linked_refund_note');
  await expectReopenRefused(knex, tenant, actor, noteId);
  await expectSettlementRefused(knex, tenant, actor, noteId);

  const db = tenantDb(knex, tenant);
  const before = await tenantBooks(knex, tenant);
  const { invoices, ctx } = linkedRecordServices(knex, tenant, actor);
  const [line] = await db.table('invoice_charges').where({ invoice_id: noteId });
  const note = await db.table('invoices').where({ invoice_id: noteId }).first();

  await expect(finalizeInvoiceWithKnex(noteId, knex, tenant, null, { internalValidation: true }))
    .rejects.toThrow('already finalized');
  expect(await updateInvoiceManualItems(noteId, {
    newItems: [], updatedItems: [], removedItemIds: [line.item_id],
  })).not.toHaveProperty('invoice_id');
  expect(await addManualItemsToInvoice(noteId, [{
    description: 'Extra line', quantity: 1, rate: -100,
  } as any])).not.toHaveProperty('invoice_id');
  expect(await updateManualInvoice(noteId, { clientId: note.client_id, items: [] } as any))
    .toMatchObject({ success: false, error: expect.stringContaining('AlgaPay refund correction') });
  await expect(invoices.update(noteId, { billing_profile_id: otherProfileId } as any, ctx))
    .rejects.toThrow('AlgaPay refund correction');
  await expect(invoices.update(noteId, { billing_profile_id: null } as any, ctx))
    .rejects.toThrow('AlgaPay refund correction');
  expect(await updateInvoiceTaxSource(noteId, 'pending_external')).not.toMatchObject({ success: true });
  for (const status of ['draft', 'cancelled'] as const) {
    expect(await invoices.bulkUpdateStatus({ invoice_ids: [noteId], status } as any, ctx))
      .toMatchObject({ updated_count: 0 });
  }
  expect(await tenantBooks(knex, tenant)).toEqual(before);
}
