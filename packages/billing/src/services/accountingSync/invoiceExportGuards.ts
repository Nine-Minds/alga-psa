import type { Knex } from 'knex';
import { ExpectedInvoiceActionError } from '../../lib/invoiceDeletionErrors';

export type ExportedInvoiceAction = 'unfinalize' | 'delete' | 'edit' | 'change_tax_source';

export async function findInvoiceExportInProgress(
  knex: Knex,
  tenant: string,
  invoiceId: string
): Promise<{ id: string } | undefined> {
  return knex('accounting_export_lines as line')
    .join('accounting_export_batches as batch', function joinBatch() {
      this.on('batch.tenant', '=', 'line.tenant').andOn('batch.batch_id', '=', 'line.batch_id');
    })
    .where({ 'line.tenant': tenant, 'batch.tenant': tenant, 'line.document_id': invoiceId, 'batch.status': 'validating' })
    .first('line.line_id as id');
}

const EXPORT_REFUSALS: Record<ExportedInvoiceAction, { message: string; i18nKey: string }> = {
  unfinalize: {
    message: 'This invoice is synced to an accounting system — it cannot be reopened. Void it and reissue, or issue a credit note for the difference.',
    i18nKey: 'msp/invoicing:errors.invoice.syncedCannotReopen',
  },
  delete: {
    message: 'This invoice is synced to an accounting system — void it instead of deleting.',
    i18nKey: 'msp/invoicing:errors.invoice.syncedVoidInstead',
  },
  edit: {
    message: 'This invoice is synced to an accounting system — adjustments are locked. Void it and reissue, or issue a credit note for the difference.',
    i18nKey: 'msp/invoicing:errors.invoice.syncedAdjustmentsLocked',
  },
  change_tax_source: {
    message: 'This invoice is synced to an accounting system — its tax source cannot change. Void it and reissue.',
    i18nKey: 'msp/invoicing:errors.invoice.syncedTaxSourceLocked',
  },
};

export async function findInvoiceAccountingMapping(
  knex: Knex,
  tenant: string,
  invoiceId: string
): Promise<{ id: string } | undefined> {
  const mapped = await knex('tenant_external_entity_mappings')
    .where({
      tenant,
      alga_entity_type: 'invoice',
      alga_entity_id: invoiceId
    })
    .first('id');
  if (mapped) return mapped;

  // File exports don't create a provider mapping in every adapter. A delivered
  // export line is persisted evidence of delivery; batch membership alone is
  // insufficient because failed/cancelled batches may retain their lines.
  return knex('accounting_export_lines as line')
    .join('accounting_export_batches as batch', function joinBatch() {
      this.on('batch.tenant', '=', 'line.tenant')
        .andOn('batch.batch_id', '=', 'line.batch_id');
    })
    .where({ 'line.tenant': tenant, 'batch.tenant': tenant, 'line.document_id': invoiceId })
    .whereIn('batch.adapter_type', ['quickbooks_csv', 'quickbooks_desktop', 'xero_csv'])
    .where((query) => query.whereIn('line.status', ['delivered', 'posted'])
      .orWhereIn('batch.status', ['delivered', 'posted']))
    .first('line.line_id as id');
}

/**
 * Lifecycle and export eligibility for a normal operator void. Writers recheck
 * this after locking the invoice, which also serializes export reservations.
 */
export async function findInvoiceVoidStateRefusal(
  knex: Knex,
  tenant: string,
  invoiceId: string,
  invoice: { status?: string | null; finalized_at?: unknown },
): Promise<string | null> {
  if (invoice.status === 'cancelled') {
    return 'Invoice is already voided.';
  }
  if (await findInvoiceExportInProgress(knex, tenant, invoiceId)) {
    return 'An accounting export is being prepared for this invoice. Wait for it to finish before voiding it.';
  }
  if (invoice.finalized_at) return null;
  if (invoice.status === 'draft' && await findInvoiceAccountingMapping(knex, tenant, invoiceId)) {
    return null;
  }
  return 'Drafts must be deleted, not voided.';
}

/**
 * Guard for actions that would desynchronize an exported document. An invoice
 * with an accounting mapping is posted in the external system's books;
 * unfinalizing or deleting it in Alga leaves the two systems disagreeing about
 * a posted document (and a later re-finalize would export into reconciled
 * history). The supported flows are a void or a credit note
 * for the difference.
 */
export async function assertInvoiceNotExported(
  knex: Knex,
  tenant: string,
  invoiceId: string,
  action: ExportedInvoiceAction
): Promise<void> {
  if (await findInvoiceExportInProgress(knex, tenant, invoiceId)) {
    throw new ExpectedInvoiceActionError(
      'An accounting export is being prepared for this invoice. Wait for it to finish before changing the invoice.',
      'msp/invoicing:draftInvoiceAdjustments.blocked.exporting',
    );
  }
  const mapping = await findInvoiceAccountingMapping(knex, tenant, invoiceId);
  if (mapping) {
    const { message, i18nKey } = EXPORT_REFUSALS[action];
    throw new ExpectedInvoiceActionError(message, i18nKey);
  }
}
