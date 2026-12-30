import type { Knex } from 'knex';
import type {
  AdjustmentAccountingResult,
  ConfirmedAdjustmentPosting,
} from '@alga-psa/billing/services/accountingSync/algapayAccounting';

export async function persistAdjustmentAccounting(
  _trx: Knex.Transaction,
  _posting: ConfirmedAdjustmentPosting,
): Promise<AdjustmentAccountingResult> {
  return { status: 'not_configured' };
}
