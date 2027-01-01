'use client';

import { formatExactCurrencyFromMinorUnits } from '@alga-psa/core/formatters';
import Link from 'next/link';
import { Alert, AlertDescription } from '@alga-psa/ui/components/Alert';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import type { readAlgaPayAdjustmentAction } from '../../../actions/algapayAdjustmentActions';
import { formatAlgaPayTimestamp } from './algaPayFormatting';

export type AdjustmentReceipt = Extract<Awaited<ReturnType<typeof readAlgaPayAdjustmentAction>>, { kind: 'adjustment' }>;

export function AlgaPayAdjustmentReceipt({ receipt, locale }: { receipt: AdjustmentReceipt; locale: string }) {
  const { t } = useTranslation('msp/billing');
  const label = (key: string) => t(`payments.adjustments.${key}`);
  const money = (amount: number) => formatExactCurrencyFromMinorUnits(amount, receipt.currency, locale);
  const invoice = `/msp/invoices/${encodeURIComponent(receipt.source.invoiceId)}`;
  return (
    <div className="space-y-head">
      <p>{t('payments.adjustments.paymentReference', { reference: receipt.paymentDisplayReference })}</p>
      <p className="font-semibold">{label(`mode.${receipt.mode}`)} · {money(receipt.gross)}</p>
      <p className="font-medium">{label(`outcome.${receipt.outcome}`)} · {formatAlgaPayTimestamp(receipt.createdAt, locale)}</p>
      <dl className="space-y-head">
        {receipt.legs.map(leg => {
          const effectKind = leg.kind === 'cash' ? 'cash_reversal' : 'credit_issuance';
          const posted = leg.effects.find(effect => effect.kind === effectKind);
          const offset = leg.effects.find(effect => effect.kind === 'consumed_adjustment');
          const postedFully = posted && (leg.kind !== 'cash' || receipt.mode === 'repayment' || offset);
          const state = leg.state === 'succeeded' && !postedFully ? 'unknown' : leg.state;
          return (
            <div key={leg.legId} className="rounded border p-head">
              <dt className="font-medium">{label(leg.kind)}</dt>
              <dd>{money(leg.amount)} · {label(`state.${state}`)}</dd>
              {posted && <dd>{label(leg.kind === 'cash' ? 'returned' : 'issued')} · {money(posted.amount)}</dd>}
              {offset && <dd>{label('immediateOffset')} · {money(offset.amount)}</dd>}
              {posted?.creditNoteInvoiceId && (
                <dd><Link className="underline" href={`/msp/invoices/${encodeURIComponent(posted.creditNoteInvoiceId)}`}>{label('viewCreditNote')}</Link></dd>
              )}
              {leg.effects.map(effect => effect.applicationInvoiceId && (
                <dd key={effect.effectId}>
                  <Link className="underline" href={`/msp/invoices/${encodeURIComponent(effect.applicationInvoiceId)}`}>
                    {label('viewCreditApplication')}
                  </Link>
                  {' · '}{money(effect.amount)}
                </dd>
              ))}
              {leg.repaymentWait && (
                <dd className="mt-1">
                  <Alert variant={leg.repaymentWait.needsAttention ? 'warning' : 'info'}>
                    <AlertDescription>
                      {t(`payments.adjustments.repaymentWait.${leg.repaymentWait.reason}`, {
                        amount: money(leg.repaymentWait.amountMinor),
                      })}
                      {' '}
                      {label(leg.repaymentWait.needsAttention ? 'repaymentWait.actionRequired' : 'repaymentWait.noAction')}
                    </AlertDescription>
                  </Alert>
                </dd>
              )}
              {leg.attempts.at(-1)?.failureCode && <dd>{label(`failure.${leg.attempts.at(-1)?.failureCode}`)}</dd>}
            </div>
          );
        })}
        <div><dt className="font-medium">{label('accounting')}</dt><dd>{label('accountingUnavailable')}</dd></div>
      </dl>
      <div className="flex flex-wrap gap-block">
        <Link className="underline" href={invoice}>{label('viewInvoice')}</Link>
        <Link className="underline" href={`${invoice}#algapay-invoice-timeline-panel`}>{label('viewPaymentActivity')}</Link>
        <Link className="underline" href="/msp/billing?tab=payments">{label('viewPayments')}</Link>
      </div>
    </div>
  );
}

export function ReceiptRefreshWarning({ receipt }: { receipt: AdjustmentReceipt }) {
  const { t } = useTranslation('msp/billing');
  return (
    <Alert variant="destructive">
      <AlertDescription>
        {t('payments.adjustments.receiptRefreshFailed')} {' '}
        {t('payments.adjustments.lastKnownOutcome', { outcome: t(`payments.adjustments.outcome.${receipt.outcome}`) })}
      </AlertDescription>
    </Alert>
  );
}
