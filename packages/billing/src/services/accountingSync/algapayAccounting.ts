import type { Knex } from 'knex';
import type { AccountingExportAdapter, AccountingExternalChange } from '@alga-psa/types';
import type { AdjustmentSyncPlan, AdjustmentSyncScope } from './accountingSync.types';
import type {
  AdjustmentAccountingConnections,
  AdjustmentAccountingResult,
  ConfirmedAdjustmentPosting,
} from '@alga-psa/db';

export type {
  AdjustmentAccountingConnections,
  AdjustmentAccountingResult,
  ConfirmedAdjustmentPosting,
} from '@alga-psa/db';

function isEnterpriseBuild() {
  const edition = process.env.EDITION?.toLowerCase();
  if (edition === 'community' || edition === 'ce') return false;
  return edition === 'ee' || edition === 'enterprise' || process.env.NEXT_PUBLIC_EDITION === 'enterprise';
}

/** Read identity before opening a posting transaction. Secret storage can use Vault. */
export async function prepareAdjustmentAccounting(tenant: string): Promise<AdjustmentAccountingConnections | undefined> {
  if (!isEnterpriseBuild()) return;
  const { readAdjustmentAccountingConnections } = await import('@enterprise/lib/billing/accountingSync/algapayAccounting');
  return readAdjustmentAccountingConnections(tenant);
}

/** Called only with confirmed financial records, inside the posting transaction. */
export async function queueAdjustmentAccounting(
  trx: Knex.Transaction,
  posting: ConfirmedAdjustmentPosting,
  connections: AdjustmentAccountingConnections | undefined,
): Promise<AdjustmentAccountingResult> {
  if (!isEnterpriseBuild()) return { status: 'not_configured' };
  const { persistAdjustmentAccounting } = await import('@enterprise/lib/billing/accountingSync/algapayAccounting');
  return persistAdjustmentAccounting(trx, posting, connections);
}

let adjustmentModule: Promise<typeof import('@enterprise/lib/billing/accountingSync/algapayAccounting')> | undefined;

function loadAdjustmentModule() {
  adjustmentModule ??= import('@enterprise/lib/billing/accountingSync/algapayAccounting').catch(error => {
    adjustmentModule = undefined;
    throw error;
  });
  return adjustmentModule;
}

export async function planAdjustmentSync(scope: AdjustmentSyncScope, schedule = true): Promise<AdjustmentSyncPlan | undefined> {
  if (!isEnterpriseBuild()) return undefined;
  const { planAdjustmentDelivery } = await loadAdjustmentModule();
  return planAdjustmentDelivery(scope, schedule);
}

export async function filterAdjustmentEchoes(
  scope: AdjustmentSyncScope,
  changes: AccountingExternalChange[],
  adapter?: AccountingExportAdapter,
) {
  if (!isEnterpriseBuild() || changes.length === 0) return changes;
  const { filterConfirmedAdjustmentEchoes } = await loadAdjustmentModule();
  return filterConfirmedAdjustmentEchoes(scope, changes, adapter);
}

export async function reconcileAdjustmentSync(scope: AdjustmentSyncScope, adapter: AccountingExportAdapter) {
  if (!isEnterpriseBuild()) return;
  const { reconcileAdjustmentDelivery } = await loadAdjustmentModule();
  await reconcileAdjustmentDelivery(scope, adapter);
}

/** Why a provider invoice void has to wait for drawn credit to be returned there first. */
export async function findAdjustmentVoidHold(scope: AdjustmentSyncScope, invoiceId: string): Promise<string | undefined> {
  if (!isEnterpriseBuild()) return;
  const { findAdjustmentInvoiceVoidHold } = await loadAdjustmentModule();
  return findAdjustmentInvoiceVoidHold(scope, invoiceId);
}

/** Whether AlgaPay credit drawn on the invoice is, or may be, recorded in accounting and not returned there. */
export async function hasAdjustmentCreditInAccounting(
  trx: Knex.Transaction, tenant: string, invoiceId: string,
): Promise<boolean> {
  if (!isEnterpriseBuild()) return false;
  const adjustments = await loadAdjustmentModule();
  return adjustments.hasAdjustmentCreditInAccounting(trx, tenant, invoiceId);
}
