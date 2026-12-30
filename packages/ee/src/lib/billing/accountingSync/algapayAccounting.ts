import type { Knex } from 'knex';
import type {
  AdjustmentAccountingConnections,
  AdjustmentAccountingResult,
  ConfirmedAdjustmentPosting,
} from '@alga-psa/billing/services/accountingSync/algapayAccounting';

export async function readAdjustmentAccountingConnections(
  _tenant: string,
): Promise<AdjustmentAccountingConnections | undefined> {
  return undefined;
}

export async function persistAdjustmentAccounting(
  _trx: Knex.Transaction,
  _posting: ConfirmedAdjustmentPosting,
  _connections?: AdjustmentAccountingConnections,
): Promise<AdjustmentAccountingResult> {
  return { status: 'not_configured' };
}
