'use client';

import { useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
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
  eligibilityRefresh?: unknown;
}

type SavedReceipt = { key: string; receipt: AdjustmentReceipt };
type DiscoveryState = AdjustmentDiscovery | 'closed' | 'unavailable' | 'failed';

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

function AdjustmentEntry({
  invoiceId, transactionReference, legacy, locale, onReserved, onOpen, receiptRefresh, eligibilityRefresh,
}: Props) {
  const { t } = useTranslation('msp/billing');
  const id = useId();
  const [discovery, setDiscovery] = useState<DiscoveryState>();
  const [wasOffered, setWasOffered] = useState(false);
  const [checkingDiscovery, setCheckingDiscovery] = useState(false);
  const [receipts, setReceipts] = useState<SavedReceipt[]>([]);
  const [failedKeys, setFailedKeys] = useState<string[]>([]);
  const [retryingReceipts, setRetryingReceipts] = useState(false);
  const [openedDiscovery, setOpenedDiscovery] = useState<AdjustmentDiscovery>();
  const [localRefresh, setLocalRefresh] = useState(0);
  const discoveryVersion = useRef(0);
  const receiptVersion = useRef(0);

  useLayoutEffect(() => () => { discoveryVersion.current++; }, [eligibilityRefresh]);
  useLayoutEffect(() => () => { receiptVersion.current++; }, [localRefresh, receiptRefresh]);

  async function refreshDiscovery(openAfter?: (result: AdjustmentDiscovery) => void) {
    const version = ++discoveryVersion.current;
    setCheckingDiscovery(true);
    try {
      const result = await discoverAdjustmentSettlements(invoiceId, transactionReference);
      if (discoveryVersion.current !== version) return;
      const messageKey = getActionErrorMessageKey(result);
      if ('kind' in result && result.kind === 'settlements' && result.settlements.length) {
        setDiscovery(result);
        setWasOffered(true);
        openAfter?.(result);
      } else if (messageKey === 'msp/billing:payments.adjustments.disabled') {
        setDiscovery('closed');
      } else if (messageKey === 'msp/billing:payments.adjustments.sourceUnavailable') {
        setDiscovery('failed');
      } else {
        setDiscovery('unavailable');
      }
    } catch {
      if (discoveryVersion.current === version) setDiscovery('failed');
    } finally {
      if (discoveryVersion.current === version) setCheckingDiscovery(false);
    }
  }

  useEffect(() => {
    // Opening always performs its own check. Avoid replacing the open dialog's
    // recovery state when its parent refreshes after a reservation.
    if (!openedDiscovery) void refreshDiscovery();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [eligibilityRefresh]);

  async function loadSavedReceipts(keys: string[], version: number) {
    // Resolve each locator independently so a slow or unavailable read
    // cannot delay a different receipt.
    await Promise.all(keys.map(async key => {
      let result: Awaited<ReturnType<typeof readAlgaPayAdjustmentAction>> | undefined;
      try {
        result = await readAlgaPayAdjustmentAction({ invoiceId, submissionKey: key, transactionReference });
      } catch {
        // Transport failures and typed source failures are both retryable.
      }
      if (receiptVersion.current !== version) return;
      const failed = !result || ('code' in result && result.code === 'source_unavailable');
      setFailedKeys(previous => failed ? [...new Set([...previous, key])] : previous.filter(item => item !== key));
      if (failed) return;
      setReceipts(previous => {
        const other = previous.filter(item => item.key !== key);
        if (result && matchesInvoicePayment(result, invoiceId, transactionReference)) {
          return [...other.filter(item => item.receipt.adjustmentId !== result.adjustmentId), { key, receipt: result }];
        }
        return other;
      });
    }));
  }

  useEffect(() => {
    const version = ++receiptVersion.current;
    setRetryingReceipts(false);
    const keys = savedAdjustmentKeys(invoiceId);
    setReceipts(previous => previous.filter(item => keys.includes(item.key)));
    setFailedKeys(previous => previous.filter(key => keys.includes(key)));
    void loadSavedReceipts(keys, version);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [localRefresh, receiptRefresh]);

  async function retrySavedReceipts() {
    if (retryingReceipts) return;
    const version = receiptVersion.current;
    setRetryingReceipts(true);
    await loadSavedReceipts(failedKeys, version);
    if (receiptVersion.current === version) setRetryingReceipts(false);
  }

  function removeReceipt(adjustmentId: string) {
    setReceipts(previous => previous.filter(item => item.receipt.adjustmentId !== adjustmentId));
  }

  return (
    <>
      {discovery === 'closed' && !checkingDiscovery && legacy}
      {checkingDiscovery && <p role="status" className="text-sm">{t('payments.adjustments.checkingEligibility')}</p>}
      {(discovery === 'failed' || (discovery === 'unavailable' && wasOffered)) && (
        <div className="space-y-1">
          {discovery === 'failed' && !checkingDiscovery
            && <p role="alert" className="text-sm">{t('payments.adjustments.discoveryFailed')}</p>}
          <Button id={`retry-adjustment-discovery-${id}`} variant="outline" size="sm" disabled={checkingDiscovery}
            onClick={() => void refreshDiscovery()}>
            {t('payments.adjustments.retryDiscovery')}
          </Button>
        </div>
      )}
      {typeof discovery === 'object' && (
        <Button id={`algapay-adjustment-open-${id}`} variant="outline" size="sm" aria-disabled={checkingDiscovery}
          onClick={() => {
            if (!checkingDiscovery) void refreshDiscovery(onOpen ?? setOpenedDiscovery);
          }}>
          {t('payments.adjustments.title', { defaultValue: 'Refund or issue credit' })}
        </Button>
      )}
      {!onOpen && <AlgaPayAdjustmentDialog
        isOpen={Boolean(openedDiscovery)}
        onClose={() => setOpenedDiscovery(undefined)}
        discovery={openedDiscovery}
        transactionReference={transactionReference}
        eligibilityRefresh={eligibilityRefresh}
        locale={locale}
        onReserved={() => {
          setLocalRefresh(value => value + 1);
          onReserved();
        }}
      />}
      {failedKeys.length > 0 && (
        <div className="space-y-1">
          {retryingReceipts
            ? <p role="status" className="text-sm">{t('payments.adjustments.checkingSubmission')}</p>
            : <p role="alert" className="text-sm">{t('payments.adjustments.savedReceiptsFailed')}</p>}
          <Button id={`retry-saved-adjustment-receipts-${id}`} variant="outline" size="sm" disabled={retryingReceipts}
            onClick={() => void retrySavedReceipts()}>
            {t('payments.adjustments.retrySavedReceipts')}
          </Button>
        </div>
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
  const refreshVersion = useRef(0);
  useLayoutEffect(() => () => { refreshVersion.current++; }, []);
  useLayoutEffect(() => {
    refreshVersion.current++;
    setRefreshing(false);
    setFailed(false);
  }, [initialReceipt]);

  async function refresh() {
    const version = ++refreshVersion.current;
    const { invoiceId } = receipt.source;
    setRefreshing(true);
    setFailed(false);
    try {
      const result = await readAlgaPayAdjustmentAction({ invoiceId, submissionKey, transactionReference });
      if (refreshVersion.current !== version) return;
      if (matchesInvoicePayment(result, invoiceId, transactionReference) && result.adjustmentId === receipt.adjustmentId
        && result.source.paymentId === receipt.source.paymentId && result.source.allocationId === receipt.source.allocationId) {
        setUpdated({ initial: initialReceipt, value: result });
      } else if ('code' in result && result.code === 'source_unavailable') {
        setFailed(true);
      } else {
        onUnavailable();
      }
    } catch {
      if (refreshVersion.current === version) setFailed(true);
    } finally {
      if (refreshVersion.current === version) setRefreshing(false);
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
