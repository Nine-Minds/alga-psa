'use client';

import { useEffect, useId, useState, type ReactNode } from 'react';
import { Dialog, DialogContent } from '@alga-psa/ui/components/Dialog';
import { Button } from '@alga-psa/ui/components/Button';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { getActionErrorMessageKey } from '@alga-psa/ui/lib/errorHandling';
import {
  discoverAlgaPayCollectionsAdjustmentsAction,
  discoverAlgaPayInvoiceAdjustmentsAction,
  readAlgaPayAdjustmentAction,
} from '../../../actions/algapayAdjustmentActions';
import { AlgaPayAdjustmentDialog, savedAdjustmentKeys, type AdjustmentDiscovery } from './AlgaPayAdjustmentDialog';
import { AlgaPayAdjustmentReceipt, type AdjustmentReceipt } from './AlgaPayAdjustmentReceipt';

interface Props {
  enabled: boolean;
  invoiceId: string;
  transactionReference?: string;
  legacy: ReactNode;
  locale: string;
  onReserved: () => void;
  onOpen?: (discovery: AdjustmentDiscovery) => void;
}

export function AlgaPayAdjustmentEntry(props: Props) {
  if (!props.enabled) return props.legacy;
  return <AdmittedEntry key={JSON.stringify([props.invoiceId, props.transactionReference])} {...props} />;
}

function AdmittedEntry({ invoiceId, transactionReference, legacy, locale, onReserved, onOpen }: Props) {
  const { t } = useTranslation('msp/billing');
  const id = useId();
  const [discovery, setDiscovery] = useState<AdjustmentDiscovery>();
  const [closed, setClosed] = useState(false);
  const [previous, setPrevious] = useState<{ key: string; receipt: AdjustmentReceipt }>();
  const [open, setOpen] = useState(false);

  useEffect(() => {
    let active = true;
    const request = transactionReference
      ? discoverAlgaPayCollectionsAdjustmentsAction({ invoiceId, transactionReference })
      : discoverAlgaPayInvoiceAdjustmentsAction({ invoiceId });
    async function loadPreviousReceipt() {
      for (const key of savedAdjustmentKeys(invoiceId)) {
        if (!active) return;
        const result = await readAlgaPayAdjustmentAction({ invoiceId, submissionKey: key });
        if ('kind' in result && result.kind === 'adjustment'
          && (!transactionReference || result.source.transactionId === transactionReference)) {
          if (active) setPrevious({ key, receipt: result });
          return;
        }
      }
    }

    void request.then(result => {
      if (!active) return;
      if ('kind' in result && result.kind === 'settlements' && result.settlements.length) {
        setDiscovery(result);
        return;
      }
      if (getActionErrorMessageKey(result) === 'msp/billing:payments.adjustments.disabled') {
        setClosed(true);
      }
      return loadPreviousReceipt();
    }).catch(() => {
      // An unavailable action cannot establish admission.
    });
    return () => { active = false; };
  }, [invoiceId, transactionReference]);

  if (!discovery?.settlements.length) {
    return (
      <>
        {closed && legacy}
        {previous && (
          <>
            <Button id={`recover-adjustment-${id}`} variant="outline" size="sm" onClick={() => setOpen(true)}>
              {t('payments.adjustments.receipt')}
            </Button>
            <Dialog id={`recovered-adjustment-${id}`} isOpen={open} onClose={() => setOpen(false)}
              title={t('payments.adjustments.receipt')} forceModal>
              <DialogContent className="space-y-3">
                <div role="status"><AlgaPayAdjustmentReceipt receipt={previous.receipt} locale={locale} /></div>
                <Button id={`refresh-recovered-adjustment-${id}`} variant="outline" onClick={async () => {
                  try {
                    const result = await readAlgaPayAdjustmentAction({ invoiceId, submissionKey: previous.key });
                    if ('kind' in result && result.kind === 'adjustment') {
                      setPrevious({ ...previous, receipt: result });
                    } else {
                      setPrevious(undefined);
                      setOpen(false);
                    }
                  } catch {
                    // Preserve the last verified receipt if the read fails.
                  }
                }}>
                  {t('payments.adjustments.refreshReceipt')}
                </Button>
              </DialogContent>
            </Dialog>
          </>
        )}
      </>
    );
  }
  return (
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
        onReserved={onReserved}
      />}
    </>
  );
}
