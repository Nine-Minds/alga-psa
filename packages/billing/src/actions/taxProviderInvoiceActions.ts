'use server';

/**
 * Per-draft tax provider actions (PRD §8 decision 3): turning a provider on
 * leaves existing drafts alone, and each can be moved across by hand. No screen
 * calls these yet.
 */
import type { Knex } from 'knex';
import { withAuth } from '@alga-psa/auth';
import { hasPermission } from '@alga-psa/auth/rbac';
import { isFeatureFlagEnabled } from '@alga-psa/core/features';
import { createTenantKnex, tenantDb, withTransaction } from '@alga-psa/db';
import { lockTenantBilling } from '@alga-psa/shared/billingClients/billingMutationLock';
import { resolveEffectiveTaxProvider } from '@alga-psa/shared/billingClients/taxProvider/resolveEffectiveTaxProvider';
import { isTaxProviderInvoice } from '@alga-psa/shared/billingClients/taxProvider/invoiceTaxPending';
import {
  actionError,
  permissionError,
  type ActionMessageError,
  type ActionPermissionError,
} from '@alga-psa/ui/lib/errorHandling';
import { calculateTaxAfterCommit, type TaxAfterCommitResult } from '../lib/tax-provider/calculateAfterCommit';
import { TAX_PROVIDER_FEATURE_FLAG } from '../lib/tax-provider/featureFlag';
import { applyProviderLineTaxIntent } from '../lib/tax-provider/providerLineTaxIntent';
import { restateProviderDraftPending } from '../lib/tax-provider/remarkInvoiceTax';
import {
  findInvoiceAccountingMapping,
  findInvoiceExportInProgress,
} from '../services/accountingSync/invoiceExportGuards';

/** The change is saved; `tax` says how the calculation that followed it went. */
export type TaxProviderInvoiceActionResult =
  | { success: true; tax: TaxAfterCommitResult | null }
  | ActionMessageError
  | ActionPermissionError;

/**
 * Runs `change` on an unfinalized, unexported draft under the billing and row
 * locks. `change` returns why it refused, or null. Returns the refusal, or null
 * once the change has committed.
 */
async function changeDraft(
  user: any,
  tenant: string,
  invoiceId: string,
  change: (trx: Knex.Transaction, invoice: any) => Promise<string | null>,
): Promise<ActionMessageError | ActionPermissionError | null> {
  if (user.user_type === 'client') {
    return permissionError('Permission denied: operation not available in client portal', 'msp/billing:errors.permissions.clientPortalUnavailable');
  }
  if (!await hasPermission(user, 'billing', 'update')) {
    return permissionError('Permission denied: billing update required', 'msp/billing:errors.permissions.billingUpdate');
  }
  if (!await isFeatureFlagEnabled(TAX_PROVIDER_FEATURE_FLAG, { tenantId: tenant })) {
    return actionError('Tax providers are not enabled.');
  }

  const { knex } = await createTenantKnex();
  const refusal = await withTransaction(knex, async (trx: Knex.Transaction) => {
    await lockTenantBilling(trx, tenant);
    const invoice = await tenantDb(trx, tenant).table('invoices')
      .where({ invoice_id: invoiceId })
      .forUpdate()
      .first();
    if (!invoice) return 'Invoice not found.';
    if (invoice.status !== 'draft' || invoice.finalized_at) return 'Only an unfinalized draft invoice can be changed.';
    if ((invoice.tax_source || 'internal') !== 'internal') {
      return "This invoice's tax belongs to the accounting package.";
    }
    if (await findInvoiceExportInProgress(trx, tenant, invoiceId)) return 'The invoice is being exported to accounting.';
    if (await findInvoiceAccountingMapping(trx, tenant, invoiceId)) {
      return 'The invoice has already been exported to accounting.';
    }
    return change(trx, invoice);
  });
  return refusal ? actionError(refusal) : null;
}

/**
 * Moves a draft taxed with Alga's rates onto the client's tax provider. A draft
 * that already has a provider is refused: the same one only needs
 * recalculating, and another one keeps the provider it was created with.
 */
export const moveDraftInvoiceToTaxProvider = withAuth(async (
  user,
  { tenant },
  invoiceId: string,
): Promise<TaxProviderInvoiceActionResult> => {
  const refused = await changeDraft(user, tenant, invoiceId, async (trx, invoice) => {
    const { providerId } = await resolveEffectiveTaxProvider(trx, tenant, invoice.client_id);
    if (!providerId) return 'No tax provider is chosen for this client.';
    if (invoice.tax_provider === providerId) {
      return 'The invoice already uses this tax provider. Recalculate it instead.';
    }
    if (invoice.tax_provider) return 'The invoice already belongs to another tax provider.';

    await applyProviderLineTaxIntent(trx, tenant, invoiceId);
    await tenantDb(trx, tenant).table('invoices')
      .where({ invoice_id: invoiceId })
      .update({ tax_provider: providerId, updated_at: trx.fn.now() });
    await restateProviderDraftPending(trx, tenant, { ...invoice, tax_provider: providerId });
    return null;
  });
  if (refused) return refused;

  const { knex } = await createTenantKnex();
  return { success: true, tax: await calculateTaxAfterCommit(knex, tenant, invoiceId) };
});

/**
 * Asks the provider again, even if the tax is current: a changed address,
 * exemption or tax code does not mark the draft by itself.
 */
export const recalculateDraftInvoiceProviderTax = withAuth(async (
  user,
  { tenant },
  invoiceId: string,
): Promise<TaxProviderInvoiceActionResult> => {
  const refused = await changeDraft(user, tenant, invoiceId, async (trx, invoice) => {
    if (!isTaxProviderInvoice(invoice)) return 'The invoice has no tax provider.';
    await restateProviderDraftPending(trx, tenant, invoice);
    return null;
  });
  if (refused) return refused;

  const { knex } = await createTenantKnex();
  return { success: true, tax: await calculateTaxAfterCommit(knex, tenant, invoiceId) };
});
