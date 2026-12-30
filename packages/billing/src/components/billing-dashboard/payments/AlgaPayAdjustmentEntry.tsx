'use client';

import { useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { formatExactCurrencyFromMinorUnits } from '@alga-psa/core/formatters';
import { Dialog, DialogContent } from '@alga-psa/ui/components/Dialog';
import { Button } from '@alga-psa/ui/components/Button';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { getActionErrorMessageKey } from '@alga-psa/ui/lib/errorHandling';
import { createAdjustmentReceipts, useAdjustmentReceipts, type AdjustmentReceipts } from './algaPayAdjustmentReceipts';
import {
  AlgaPayAdjustmentDialog, discoverAdjustmentSettlements, savedAdjustmentKeys, type AdjustmentDiscovery,
} from './AlgaPayAdjustmentDialog';
import { AlgaPayAdjustmentReceipt, ReceiptRefreshWarning, type AdjustmentReceipt } from './AlgaPayAdjustmentReceipt';
import { formatAlgaPayTimestamp } from './algaPayFormatting';

interface Props {
  enabled: boolean;
  invoiceId: string;
  transactionReference?: string;
  legacy: ReactNode;
  locale: string;
  onReserved: () => void;
  onOpen?: (discovery: AdjustmentDiscovery, receipts: AdjustmentReceipts) => void;
  eligibilityRefresh?: unknown;
}

type DiscoveryState = AdjustmentDiscovery | 'closed' | 'unavailable' | 'failed';

export function AlgaPayAdjustmentEntry(props: Props) {
  if (!props.enabled) return props.legacy;
  return <AdjustmentEntry key={JSON.stringify([props.invoiceId, props.transactionReference])} {...props} />;
}

function AdjustmentEntry({
  invoiceId, transactionReference, legacy, locale, onReserved, onOpen, eligibilityRefresh,
}: Props) {
  const { t } = useTranslation('msp/billing');
  const id = useId();
  const [discovery, setDiscovery] = useState<DiscoveryState>();
  const [wasOffered, setWasOffered] = useState(false);
  const [checkingDiscovery, setCheckingDiscovery] = useState(false);
  const [store] = useState(() => createAdjustmentReceipts(invoiceId, transactionReference));
  const receipts = useAdjustmentReceipts(store);
  useLayoutEffect(() => store.activate(), [store]);
  const [failedKeys, setFailedKeys] = useState<string[]>([]);
  const [retryingReceipts, setRetryingReceipts] = useState(false);
  const [openedDiscovery, setOpenedDiscovery] = useState<AdjustmentDiscovery>();
  const discoveryVersion = useRef(0);
  const receiptVersion = useRef(0);

  useLayoutEffect(() => () => { discoveryVersion.current++; }, [eligibilityRefresh]);
  useLayoutEffect(() => () => { receiptVersion.current++; }, []);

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
      const result = await store.read(key);
      if (receiptVersion.current !== version) return;
      setFailedKeys(previous => result.kind === 'unavailable'
        ? [...new Set([...previous, key])]
        : previous.filter(item => item !== key));
    }));
  }

  useEffect(() => {
    const version = ++receiptVersion.current;
    setRetryingReceipts(false);
    const keys = savedAdjustmentKeys(invoiceId);
    setFailedKeys(previous => previous.filter(key => keys.includes(key)));
    void loadSavedReceipts(keys, version);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  async function retrySavedReceipts() {
    if (retryingReceipts) return;
    const version = receiptVersion.current;
    setRetryingReceipts(true);
    await loadSavedReceipts(failedKeys, version);
    if (receiptVersion.current === version) setRetryingReceipts(false);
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
            if (!checkingDiscovery) void refreshDiscovery(result => onOpen ? onOpen(result, store) : setOpenedDiscovery(result));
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
        receipts={store}
        onReserved={onReserved}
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
      {[...receipts.values()].map(item => (
        <SavedReceiptButton key={item.receipt.adjustmentId} receipt={item.receipt} submissionKey={item.key}
          store={store} locale={locale} />
      ))}
    </>
  );
}

function SavedReceiptButton({ receipt, submissionKey, store, locale }: {
  receipt: AdjustmentReceipt;
  submissionKey: string;
  store: AdjustmentReceipts;
  locale: string;
}) {
  const id = useId();
  const { t } = useTranslation('msp/billing');
  const label = (key: string) => t(`payments.adjustments.${key}`);
  const [open, setOpen] = useState(false);
  const [opening, setOpening] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [failed, setFailed] = useState(false);
  const refreshVersion = useRef(0);
  useLayoutEffect(() => () => { refreshVersion.current++; }, []);

  async function refresh() {
    const version = ++refreshVersion.current;
    setRefreshing(true);
    setFailed(false);
    const result = await store.read(submissionKey);
    if (refreshVersion.current !== version) return;
    setFailed(result.kind === 'unavailable');
    setRefreshing(false);
    setOpening(false);
  }

  return (
    <>
      <Button id={`recover-adjustment-${id}`} variant="outline" size="sm" className="h-auto whitespace-normal"
        onClick={() => { setOpening(true); setOpen(true); void refresh(); }}>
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
            {!opening && <AlgaPayAdjustmentReceipt receipt={receipt} locale={locale} />}
            {refreshing && <p>{label('checkingSubmission')}</p>}
          </div>
          {failed && <ReceiptRefreshWarning receipt={receipt} />}
          <Button id={`refresh-recovered-adjustment-${id}`} variant="outline" disabled={refreshing} onClick={() => void refresh()}>
            {label('refreshReceipt')}
          </Button>
        </DialogContent>
      </Dialog>
    </>
  );
}
