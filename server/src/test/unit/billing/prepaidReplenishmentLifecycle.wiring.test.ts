import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const repoRoot = resolve(__dirname, '../../../../../');

function source(relativePath: string): string {
  return readFileSync(resolve(repoRoot, relativePath), 'utf8');
}

describe('prepaid replenishment pending-state lifecycle wiring', () => {
  it('clears the pending state when the authenticated void path cancels an invoice', () => {
    // The void body lives in the shared primitive; both the authenticated
    // action and the accounting-sync external-void applier go through it.
    const voidSource = source('packages/billing/src/actions/voidInvoiceActions.ts');
    expect(voidSource).toContain('voidInvoiceLocally(trx, tenant, {');
    const voidCoreSource = source('packages/billing/src/lib/invoiceVoidCore.ts');
    expect(voidCoreSource).toContain('suppressPrepaidReplenishmentForVoidedInvoice(trx, tenant, invoiceId)');
    const externalVoidSource = source('packages/billing/src/services/accountingSync/externalVoidApplier.ts');
    expect(externalVoidSource).toContain('voidInvoiceLocally(trx, tenantId, {');
  });

  it('clears the pending state before hard deletion and on API invoice deletion', () => {
    const modificationSource = source('packages/billing/src/actions/invoiceModification.ts');
    const invoiceServiceSource = source('server/src/lib/api/services/InvoiceService.ts');
    const inboundSource = source('packages/billing/src/actions/inboundActions.ts');
    expect(modificationSource).toContain('clearPrepaidReplenishmentForInvoice(trx, tenant, invoiceId)');
    // API deletion delegates to the shared engine, which owns the clear call.
    expect(invoiceServiceSource).toContain('deleteInvoiceWithKnex(knex, context.tenant, id');
    expect(inboundSource).toContain('settlePrepaidReplenishmentInvoice(trx, tenant, lookup.algaEntityId)');
  });

  it('settles entitlements and clears the pending state when payment settles the invoice', () => {
    const invoiceServiceSource = source('server/src/lib/api/services/InvoiceService.ts');
    const externalPaymentSource = source('packages/billing/src/services/accountingSync/recordExternalPayment.ts');
    expect(invoiceServiceSource).toContain("if (newStatus === 'paid')");
    expect(invoiceServiceSource).toContain('settlePrepaidReplenishmentInvoice(trx, context.tenant, data.invoice_id)');
    expect(invoiceServiceSource).toContain('settlePrepaidReplenishmentInvoice(trx, context.tenant, id)');
    expect(externalPaymentSource).toContain("if (status === 'paid')");
    expect(externalPaymentSource).toContain('settlePrepaidReplenishmentInvoice(trx, tenantId, input.invoiceId)');
  });

  it('keeps hourly replenishment on the additive hour-block purchase core', () => {
    const replenishmentSource = source('packages/billing/src/lib/prepaidAutoReplenishment.ts');
    const actionSource = source('packages/billing/src/actions/hourBlockActions.ts');
    const hourBlockSource = source('packages/billing/src/services/hourBlockPurchaseInvoice.ts');
    expect(actionSource).toContain("from '../services/hourBlockPurchaseInvoice'");
    expect(replenishmentSource).toContain("from '../services/hourBlockPurchaseInvoice'");
    expect(replenishmentSource).toContain('createHourBlockPurchaseInvoiceInternal');
    expect(replenishmentSource).toContain('hours: input.amount / 60');
    const pendingBlockSource = source('packages/billing/src/services/pendingHourBlockService.ts');
    expect(hourBlockSource).toContain('createPendingHourBlockForInvoiceCharge');
    expect(hourBlockSource).toContain('invoiceId,');
    expect(pendingBlockSource).toContain('source_invoice_id: input.invoiceId');
  });
});
