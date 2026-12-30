'use client';

import { useEffect, useId, useState, type ReactNode } from 'react';
import { formatExactCurrencyFromMinorUnits } from '@alga-psa/core/formatters';
import { Dialog, DialogContent } from '@alga-psa/ui/components/Dialog';
import { Button } from '@alga-psa/ui/components/Button';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { getActionErrorMessageKey } from '@alga-psa/ui/lib/errorHandling';
import { readAlgaPayAdjustmentAction } from '../../../actions/algapayAdjustmentActions';
import {
  AlgaPayAdjustmentDialog, discoverAdjustmentSettlements, savedAdjustmentKeys, type AdjustmentDiscovery,
} from './AlgaPayAdjustmentDialog';
import { AlgaPayAdjustmentReceipt, type AdjustmentReceipt } from './AlgaPayAdjustmentReceipt';
import { formatAlgaPayTimestamp } from './algaPayFormatting';

interface Props {
  enabled: boolean;
  invoiceId: string;
  transactionReference?: string;
  legacy: ReactNode;
  locale: string;
  onReserved: () => void;
  onOpen?: (discovery: AdjustmentDiscovery) => void;
  receiptRefresh?: number;
}

type SavedReceipt = { key: string; receipt: AdjustmentReceipt };

function matchesInvoicePayment(
  result: Awaited<ReturnType<typeof readAlgaPayAdjustmentAction>>,
  invoiceId: string,
  transactionReference?: string,
): result is AdjustmentReceipt {
  return 'kind' in result && result.kind === 'adjustment' && result.source.invoiceId === invoiceId
    && (!transactionReference || result.source.transactionId === transactionReference);
}

export function AlgaPayAdjustmentEntry(props: Props) {
  if (!props.enabled) return props.legacy;
  return <AdjustmentEntry key={JSON.stringify([props.invoiceId, props.transactionReference])} {...props} />;
}

function AdjustmentEntry({ invoiceId, transactionReference, legacy, locale, onReserved, onOpen, receiptRefresh }: Props) {
  const { t } = useTranslation('msp/billing');
  const id = useId();
  const [discovery, setDiscovery] = useState<AdjustmentDiscovery | 'closed' | 'unavailable' | 'failed'>();
  const [attempt, setAttempt] = useState(0);
  const [receipts, setReceipts] = useState<SavedReceipt[]>([]);
  const [open, setOpen] = useState(false);
  const [localRefresh, setLocalRefresh] = useState(0);

  useEffect(() => {
    let active = true;
    void discoverAdjustmentSettlements(invoiceId, transactionReference).then(result => {
      if (!active) return;
      if ('kind' in result && result.kind === 'settlements' && result.settlements.length) {
        setDiscovery(result);
      } else if (getActionErrorMessageKey(result) === 'msp/billing:payments.adjustments.disabled') {
        setDiscovery('closed');
      } else {
        setDiscovery('unavailable');
      }
    }).catch(() => {
      if (active) setDiscovery('failed');
    });
    return () => { active = false; };
  }, [invoiceId, transactionReference, attempt]);

  useEffect(() => {
    let active = true;
    async function loadSavedReceipts() {
      const readable = new Map<string, SavedReceipt>();
      for (const key of savedAdjustmentKeys(invoiceId)) {
        if (!active) return;
        try {
          const result = await readAlgaPayAdjustmentAction({ invoiceId, submissionKey: key, transactionReference });
          if (matchesInvoicePayment(result, invoiceId, transactionReference)) {
            readable.set(result.adjustmentId, { key, receipt: result });
          }
        } catch {
          // A failed locator must not block reads for the other payments.
        }
      }
      if (active) setReceipts([...readable.values()]);
    }

    void loadSavedReceipts();
    return () => { active = false; };
  }, [invoiceId, transactionReference, localRefresh, receiptRefresh]);

  function removeReceipt(adjustmentId: string) {
    setReceipts(previous => previous.filter(item => item.receipt.adjustmentId !== adjustmentId));
  }

  return (
    <>
      {discovery === 'closed' && legacy}
      {(discovery === 'failed' || (!discovery && attempt > 0)) && (
        <div className="space-y-1">
          {discovery === 'failed'
            ? <p role="alert" className="text-sm">{t('payments.adjustments.discoveryFailed')}</p>
            : <p role="status" className="text-sm">{t('payments.adjustments.checkingEligibility')}</p>}
          <Button id={`retry-adjustment-discovery-${id}`} variant="outline" size="sm" disabled={discovery !== 'failed'}
            onClick={() => {
              setDiscovery(undefined);
              setAttempt(value => value + 1);
            }}>
            {t('payments.adjustments.retryDiscovery')}
          </Button>
        </div>
      )}
      {typeof discovery === 'object' && (
        <>
          <Button id={`algapay-adjustment-open-${id}`} variant="outline" size="sm"
            onClick={() => onOpen ? onOpen(discovery) : setOpen(true)}>
            {t('payments.adjustments.title', { defaultValue: 'Refund or Issue Credit' })}
          </Button>
          {!onOpen && <AlgaPayAdjustmentDialog
            isOpen={open}
            onClose={() => setOpen(false)}
            discovery={discovery}
            transactionReference={transactionReference}
            locale={locale}
            onReserved={() => {
              setLocalRefresh(value => value + 1);
              onReserved();
            }}
          />}
        </>
      )}
      {receipts.map(item => (
        <SavedReceiptButton key={item.receipt.adjustmentId} receipt={item.receipt} submissionKey={item.key}
          transactionReference={transactionReference} locale={locale}
          onUnavailable={() => removeReceipt(item.receipt.adjustmentId)} />
      ))}
    </>
  );
}

function SavedReceiptButton({ receipt: initialReceipt, submissionKey, transactionReference, locale, onUnavailable }: {
  receipt: AdjustmentReceipt;
  submissionKey: string;
  transactionReference?: string;
  locale: string;
  onUnavailable: () => void;
}) {
  const id = useId();
  const { t } = useTranslation('msp/billing');
  const label = (key: string) => t(`payments.adjustments.${key}`);
  const [open, setOpen] = useState(false);
  const [updated, setUpdated] = useState<{ initial: AdjustmentReceipt; value: AdjustmentReceipt }>();
  const [refreshing, setRefreshing] = useState(false);
  const [failed, setFailed] = useState(false);
  const receipt = updated?.initial === initialReceipt ? updated.value : initialReceipt;

  async function refresh() {
    const { invoiceId } = receipt.source;
    setRefreshing(true);
    setFailed(false);
    try {
      const result = await readAlgaPayAdjustmentAction({ invoiceId, submissionKey, transactionReference });
      if (matchesInvoicePayment(result, invoiceId, transactionReference) && result.adjustmentId === receipt.adjustmentId) {
        setUpdated({ initial: initialReceipt, value: result });
      } else if ('code' in result && result.code === 'source_unavailable') {
        setFailed(true);
      } else {
        onUnavailable();
      }
    } catch {
      setFailed(true);
    } finally {
      setRefreshing(false);
    }
  }

  return (
    <>
      <Button id={`recover-adjustment-${id}`} variant="outline" size="sm" className="h-auto whitespace-normal"
        onClick={() => { setFailed(false); setOpen(true); }}>
        {t('payments.adjustments.savedReceipt', {
          reference: receipt.paymentDisplayReference,
          mode: label(`mode.${receipt.mode}`),
          amount: formatExactCurrencyFromMinorUnits(receipt.gross, receipt.currency, locale),
          date: formatAlgaPayTimestamp(receipt.createdAt, locale),
        })}
      </Button>
      <Dialog id={`recovered-adjustment-${id}`} isOpen={open} onClose={() => setOpen(false)}
        title={label('receipt')} forceModal>
        <DialogContent className="space-y-3">
          <div role="status" aria-atomic="true">
            <AlgaPayAdjustmentReceipt receipt={receipt} locale={locale} />
          </div>
          {refreshing && <p role="status">{label('checkingSubmission')}</p>}
          {failed && <p role="alert">{label('receiptRefreshFailed')}</p>}
          <Button id={`refresh-recovered-adjustment-${id}`} variant="outline" disabled={refreshing} onClick={() => void refresh()}>
            {label('refreshReceipt')}
          </Button>
        </DialogContent>
      </Dialog>
    </>
  );
}
