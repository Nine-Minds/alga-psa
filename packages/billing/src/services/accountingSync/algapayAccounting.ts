import type { Knex } from 'knex';
import type { AlgapayAdjustmentEffectRow, AlgapayAdjustmentRow } from '@alga-psa/db';

type ConfirmedCash = {
  reversal: {
    transactionId: string;
    allocationId: string;
    refundId: string;
    occurredAt: Date;
  };
};

export type ConfirmedAdjustmentPosting = {
  adjustment: AlgapayAdjustmentRow;
  effect: AlgapayAdjustmentEffectRow;
} & (
  | { kind: 'algapay_cash_correction'; correction: AlgapayAdjustmentEffectRow; noteInvoiceId: string } & ConfirmedCash
  | { kind: 'algapay_repayment_reversal' } & ConfirmedCash
  | { kind: 'algapay_spendable_credit' }
);

export type AccountingProvider = 'quickbooks_online' | 'xero';

export interface AdjustmentAccountingConnections {
  tenant: string;
  observedAt: string;
  candidates: Array<{
    adapterType: AccountingProvider;
    targetRealm: string;
    organisationId: string | null;
  }>;
  unavailableProviders: AccountingProvider[];
}

export type AdjustmentAccountingResult =
  | { status: 'not_configured' }
  | { status: 'queued' | 'blocked'; operationId: string };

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
