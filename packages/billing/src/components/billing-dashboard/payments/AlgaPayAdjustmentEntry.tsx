'use client';

import { useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { formatExactCurrencyFromMinorUnits } from '@alga-psa/core/formatters';
import { Dialog, DialogContent } from '@alga-psa/ui/components/Dialog';
import { Button } from '@alga-psa/ui/components/Button';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import {
  createAdjustmentAdmission, useAdjustmentEligibility, type AdjustmentAdmission, type AdjustmentDiscovery,
} from './algaPayAdjustmentAdmission';
import { createAdjustmentReceipts, useAdjustmentReceipts, type AdjustmentReceipts } from './algaPayAdjustmentReceipts';
import { AlgaPayAdjustmentDialog } from './AlgaPayAdjustmentDialog';
import { savedAdjustmentKeys } from './algaPayAdjustmentLocators';
import { AlgaPayAdjustmentReceipt, ReceiptRefreshWarning, type AdjustmentReceipt } from './AlgaPayAdjustmentReceipt';
import { formatAlgaPayTimestamp } from './algaPayFormatting';

interface Props {
  enabled: boolean;
  invoiceId: string;
  transactionReference?: string;
  legacy: ReactNode;
  locale: string;
  onReserved: () => void;
  onOpen?: (discovery: AdjustmentDiscovery, receipts: AdjustmentReceipts, admission: AdjustmentAdmission) => void;
  eligibilityRefresh?: unknown;
}

export function AlgaPayAdjustmentEntry(props: Props) {
  if (!props.enabled) return props.legacy;
  return <AdjustmentEntry key={JSON.stringify([props.invoiceId, props.transactionReference])} {...props} />;
}

function AdjustmentEntry({
  invoiceId, transactionReference, legacy, locale, onReserved, onOpen, eligibilityRefresh,
}: Props) {
  const { t } = useTranslation('msp/billing');
  const id = useId();
  const wasOffered = useRef(false);
  const [store] = useState(() => createAdjustmentReceipts(invoiceId, transactionReference));
  const { entries: receipts, failedKeys } = useAdjustmentReceipts(store);
  useLayoutEffect(() => store.activate(), [store]);
  const [retryingReceipts, setRetryingReceipts] = useState(false);
  const [openedDiscovery, setOpenedDiscovery] = useState<AdjustmentDiscovery>();
  const [admission] = useState(() => createAdjustmentAdmission(invoiceId, transactionReference));
  const { closed: admissionClosed, checking: checkingDiscovery, discovery, failure } = useAdjustmentEligibility(admission);
  const discoveryFailed = failure === 'previewUnavailable' || failure === 'sourceUnavailable';
  const canOpen = !failure && Boolean(discovery?.settlements.length);
  const discoveryLifetime = useRef<AbortController>(null);
  const receiptVersion = useRef(0);

  useLayoutEffect(() => {
    const controller = new AbortController();
    discoveryLifetime.current = controller;
    void admission.refresh(controller.signal);
    return () => controller.abort();
  }, [admission, eligibilityRefresh]);
  useLayoutEffect(() => () => { receiptVersion.current++; }, []);
  useLayoutEffect(() => {
    if (canOpen) wasOffered.current = true;
  }, [canOpen]);

  async function refreshDiscovery(openAfter?: (result: AdjustmentDiscovery) => void) {
    const signal = discoveryLifetime.current?.signal;
    if (!signal || admission.getEligibility().checking) return;
    const failure = await admission.refresh(signal);
    const current = admission.getEligibility();
    if (!failure && !signal.aborted && !current.closed && !current.checking && !current.failure
      && current.discovery?.settlements.length) openAfter?.(current.discovery);
  }

  useEffect(() => {
    ++receiptVersion.current;
    setRetryingReceipts(false);
    for (const key of savedAdjustmentKeys(invoiceId)) void store.read(key);
  }, [invoiceId, store]);

  async function retrySavedReceipts() {
    if (retryingReceipts) return;
    const version = receiptVersion.current;
    setRetryingReceipts(true);
    await Promise.all([...failedKeys.keys()].map(key => store.read(key)));
    if (receiptVersion.current === version) setRetryingReceipts(false);
  }

  return (
    <>
      {admissionClosed && legacy}
      {!admissionClosed && checkingDiscovery && <p role="status" className="text-sm">{t('payments.adjustments.checkingEligibility')}</p>}
      {!admissionClosed && (discoveryFailed || (!canOpen && wasOffered.current)) && (
        <div className="space-y-help">
          {discoveryFailed && !checkingDiscovery
            && <p role="alert" className="text-sm">{t('payments.adjustments.discoveryFailed')}</p>}
          <Button id={`retry-adjustment-discovery-${id}`} variant="outline" size="sm" disabled={checkingDiscovery}
            onClick={() => void refreshDiscovery()}>
            {t('payments.adjustments.retryDiscovery')}
          </Button>
        </div>
      )}
      {!admissionClosed && canOpen && (
        <Button id={`algapay-adjustment-open-${id}`} variant="outline" size="sm" aria-disabled={checkingDiscovery}
          onClick={() => {
            if (!checkingDiscovery) {
              void refreshDiscovery(result => onOpen ? onOpen(result, store, admission) : setOpenedDiscovery(result));
            }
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
        admission={admission}
      />}
      {failedKeys.size > 0 && (
        <div className="space-y-help">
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
          failed={failedKeys.has(item.key)} store={store} locale={locale} />
      ))}
    </>
  );
}

function SavedReceiptButton({ receipt, submissionKey, failed, store, locale }: {
  receipt: AdjustmentReceipt;
  submissionKey: string;
  failed: boolean;
  store: AdjustmentReceipts;
  locale: string;
}) {
  const id = useId();
  const { t } = useTranslation('msp/billing');
  const label = (key: string) => t(`payments.adjustments.${key}`);
  const [open, setOpen] = useState(false);
  const [opening, setOpening] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const refreshVersion = useRef(0);
  useLayoutEffect(() => () => { refreshVersion.current++; }, []);

  async function refresh() {
    const version = ++refreshVersion.current;
    setRefreshing(true);
    await store.read(submissionKey);
    if (refreshVersion.current !== version) return;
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
        <DialogContent className="space-y-field">
          <div role="status" aria-atomic="true">
            {!opening && <AlgaPayAdjustmentReceipt receipt={receipt} locale={locale} />}
            {refreshing && <p>{label('checkingSubmission')}</p>}
          </div>
          {failed && !refreshing && <ReceiptRefreshWarning receipt={receipt} />}
          <Button id={`refresh-recovered-adjustment-${id}`} variant="outline" disabled={refreshing} onClick={() => void refresh()}>
            {label('refreshReceipt')}
          </Button>
        </DialogContent>
      </Dialog>
    </>
  );
}
