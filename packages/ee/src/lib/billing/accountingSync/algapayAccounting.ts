import type { Knex } from 'knex';
import type {
  AdjustmentAccountingConnections,
  AdjustmentAccountingResult,
  ConfirmedAdjustmentPosting,
} from '@alga-psa/db';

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

export async function planAdjustmentDelivery(_scope: unknown, _schedule?: boolean): Promise<undefined> {
  return undefined;
}

export async function filterConfirmedAdjustmentEchoes<T>(_scope: unknown, changes: T[], _adapter?: unknown): Promise<T[]> {
  return changes;
}

export async function reconcileAdjustmentDelivery(_scope: unknown, _adapter: unknown): Promise<void> {
  // Accounting reconciliation is an Enterprise extension.
}

export async function findAdjustmentInvoiceVoidHold(_scope: unknown, _invoiceId: string): Promise<string | undefined> {
  return undefined;
}

export async function hasAdjustmentCreditInAccounting(
  _trx: unknown, _tenant: string, _invoiceId: string,
): Promise<boolean> {
  return false;
}
