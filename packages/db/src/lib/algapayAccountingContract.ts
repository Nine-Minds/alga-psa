import type { AlgapayAdjustmentEffectRow, AlgapayAdjustmentRow } from './algapayAdjustmentLedger';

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
