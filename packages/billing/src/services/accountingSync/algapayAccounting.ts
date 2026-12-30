import type { Knex } from 'knex';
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
