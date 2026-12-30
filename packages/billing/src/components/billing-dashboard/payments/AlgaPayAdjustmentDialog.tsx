'use client';

import { formatExactCurrencyFromMinorUnits } from '@alga-psa/core/formatters';
import { useEffect, useId, useRef, useState } from 'react';
import { Button } from '@alga-psa/ui/components/Button';
import CustomSelect from '@alga-psa/ui/components/CustomSelect';
import { Dialog, DialogContent, DialogDescription } from '@alga-psa/ui/components/Dialog';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import {
  readAlgaPayAdjustmentAction,
  submitAlgaPayAdjustmentAction,
  discoverAlgaPayInvoiceAdjustmentsAction,
  discoverAlgaPayCollectionsAdjustmentsAction,
} from '../../../actions/algapayAdjustmentActions';
import { AlgaPayAdjustmentEditor, type ReviewedAdjustment } from './AlgaPayAdjustmentEditor';
import { AlgaPayAdjustmentReceipt, type AdjustmentReceipt } from './AlgaPayAdjustmentReceipt';
import { formatAlgaPayTimestamp, resolveAlgaPayActionError } from './algaPayFormatting';

export type AdjustmentDiscovery = Extract<
  Awaited<ReturnType<typeof discoverAlgaPayInvoiceAdjustmentsAction>>, { kind: 'settlements' }
>;
export type AdjustmentSettlement = AdjustmentDiscovery['settlements'][number];
type Submission = Parameters<typeof submitAlgaPayAdjustmentAction>[0];
type Reservation = Extract<Awaited<ReturnType<typeof submitAlgaPayAdjustmentAction>>, { kind: 'reserved' }>;

const namespace = 'payments.adjustments';

function paymentMethod(settlement: AdjustmentSettlement, label: (key: string) => string) {
  if (settlement.maskedMethodLabel) return settlement.maskedMethodLabel;
  const unavailable = label('maskedMethodUnavailable');
  return settlement.method ? `${label(settlement.method)} · ${unavailable}` : unavailable;
}

const receiptPrefix = (invoiceId: string) => `algapay-adjustment:${invoiceId}:`;

function storageKey(actorId: string, { source }: AdjustmentSettlement) {
  return receiptPrefix(source.invoiceId) + JSON.stringify([actorId, source.paymentId, source.allocationId]);
}

function receiptLocation(slot: string, submissionKey: string) {
  return `${slot}:${submissionKey}`;
}

function receiptKeys(prefix: string) {
  try {
    const keys: string[] = [];
    for (let index = localStorage.length - 1; index >= 0; index--) {
      const location = localStorage.key(index);
      const key = location?.startsWith(prefix) ? localStorage.getItem(location) : null;
      if (key) keys.push(key);
    }
    return keys;
  } catch {
    return [];
  }
}

function storedKey(slot: string): string | null {
  return receiptKeys(`${slot}:`)[0] ?? null;
}

export function savedAdjustmentKeys(invoiceId: string) {
  return [...new Set(receiptKeys(receiptPrefix(invoiceId)))];
}

function clearReceipt(slot: string, key: string) {
  const location = receiptLocation(slot, key);
  localStorage.removeItem(location);
  sessionStorage.removeItem(location);
}

interface Props {
  isOpen: boolean;
  onClose: () => void;
  discovery?: AdjustmentDiscovery;
  transactionReference?: string;
  locale: string;
  onReserved: () => void;
}

export function AlgaPayAdjustmentDialog({ isOpen, onClose, discovery: initialDiscovery, transactionReference, locale, onReserved }: Props) {
  const id = useId();
  const { t } = useTranslation('msp/billing');
  const [selected, setSelected] = useState<string>();
  const [refreshed, setRefreshed] = useState<{ initial: AdjustmentDiscovery; result: AdjustmentDiscovery }>();
  const discovery = refreshed && refreshed.initial === initialDiscovery ? refreshed.result : initialDiscovery;
  const settlements = discovery?.settlements ?? [];
  const keyFor = (settlement: AdjustmentSettlement) => storageKey(discovery?.actorId ?? '', settlement);
  const settlement = settlements.find(item => keyFor(item) === selected)
    ?? settlements.find(item => storedKey(keyFor(item)))
    ?? settlements[0];

  return (
    <Dialog id={`adjustment-${id}`} isOpen={isOpen} onClose={() => {
      onClose();
      setSelected(undefined);
    }} title={t(`${namespace}.title`)} className="max-w-3xl" forceModal>
      {isOpen && discovery && settlement && (
        <DialogContent className="space-y-4">
          <DialogDescription>
            {t(`${namespace}.sourceDescription`, {
              invoice: discovery.invoiceNumber ?? t(`${namespace}.invoice`),
              client: discovery.clientName,
            })}
          </DialogDescription>
          {settlements.length > 1 && (
            <CustomSelect
              id={`adjustment-allocation-${id}`}
              label={t(`${namespace}.allocation`)}
              value={keyFor(settlement)}
              onValueChange={setSelected}
              options={settlements.map((item, index) => {
                const allocation = t(`${namespace}.allocationOption`, {
                  number: index + 1,
                  date: formatAlgaPayTimestamp(item.settledAt, locale) ?? '—',
                  amount: formatExactCurrencyFromMinorUnits(item.source.allocated, item.source.currency, locale),
                });
                const reference = t(`${namespace}.paymentReference`, { reference: item.paymentDisplayReference });
                return {
                  value: keyFor(item),
                  label: [allocation, paymentMethod(item, key => t(`${namespace}.${key}`)), reference].join(' · '),
                };
              })}
            />
          )}
          <AdjustmentAllocation
            key={keyFor(settlement)}
            id={id}
            slot={keyFor(settlement)}
            settlement={settlement}
            locale={locale}
            onReserved={onReserved}
            transactionReference={transactionReference}
            onRefreshDiscovery={async () => {
              const invoiceId = settlement.source.invoiceId;
              const result = await (transactionReference
                ? discoverAlgaPayCollectionsAdjustmentsAction({ invoiceId, transactionReference })
                : discoverAlgaPayInvoiceAdjustmentsAction({ invoiceId }));
              if (!('kind' in result) || result.kind !== 'settlements' || !initialDiscovery
                || result.actorId !== discovery.actorId || !result.settlements.some(item => keyFor(item) === keyFor(settlement))) {
                return false;
              }
              setRefreshed({ initial: initialDiscovery, result });
              return true;
            }}
          />
        </DialogContent>
      )}
    </Dialog>
  );
}

function AdjustmentAllocation({ id, slot, settlement, locale, onReserved, onRefreshDiscovery, transactionReference }: {
  id: string;
  slot: string;
  onRefreshDiscovery: () => Promise<boolean>;
  settlement: AdjustmentSettlement;
  transactionReference?: string;
  locale: string;
  onReserved: () => void;
}) {
  const { t } = useTranslation('msp/billing');
  const [submissionKey, setSubmissionKey] = useState(() => storedKey(slot));
  const [reservation, setReservation] = useState<Reservation>();
  const [receipt, setReceipt] = useState<AdjustmentReceipt>();
  const [recoveredEarlier, setRecoveredEarlier] = useState(false);
  const [message, setMessage] = useState<string>();
  const [recovery, setRecovery] = useState<{ restore?: ReviewedAdjustment }>();
  const [draft, setDraft] = useState(0);
  const [busy, setBusy] = useState(false);
  const [checkingReceipt, setCheckingReceipt] = useState(Boolean(submissionKey));
  const [receiptRefreshMissed, setReceiptRefreshMissed] = useState(false);
  const inFlight = useRef(false);
  const readVersion = useRef(0);
  const conflicted = useRef(false);
  const notified = useRef(Boolean(submissionKey));
  const phaseHeading = useRef<HTMLHeadingElement>(null);
  const invoiceId = settlement.source.invoiceId;
  const showReceipt = Boolean(submissionKey && !recovery);
  const actionsBusy = busy || checkingReceipt;

  function notifyReservation() {
    if (notified.current) return;
    notified.current = true;
    onReserved();
  }

  async function checkReceipt(key: string, retrying = false) {
    const version = ++readVersion.current;
    setCheckingReceipt(true);
    try {
      const result = await readAlgaPayAdjustmentAction({ invoiceId, submissionKey: key, transactionReference });
      if (readVersion.current !== version) return false;
      if ('kind' in result && result.kind === 'adjustment') {
        sessionStorage.removeItem(receiptLocation(slot, key));
        setRecovery(undefined);
        setMessage(undefined);
        if (retrying || conflicted.current) setRecoveredEarlier(true);
        setReceipt(result);
        notifyReservation();
        return true;
      }
    } catch {
      // Read failures leave the original submission locator in place.
    } finally {
      if (readVersion.current === version) setCheckingReceipt(false);
    }
    return false;
  }

  useEffect(() => {
    if (submissionKey) void checkReceipt(submissionKey);
    // Read the original key when this allocation is opened.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [slot]);

  useEffect(() => {
    if (showReceipt) phaseHeading.current?.focus();
  }, [showReceipt, receipt?.adjustmentId]);

  function getRetry(): Submission | undefined {
    try {
      const saved = submissionKey && sessionStorage.getItem(receiptLocation(slot, submissionKey));
      if (!saved) return;
      const payload = JSON.parse(saved) as Submission;
      if (payload.submissionKey === submissionKey) return payload;
    } catch {
      // The locator can still recover accepted work.
    }
  }

  async function send(payload: Submission, retry: boolean) {
    if (inFlight.current) return;
    inFlight.current = true;
    setBusy(true);
    setMessage(undefined);
    setReceiptRefreshMissed(false);
    const key = payload.submissionKey;
    try {
      if (retry && await checkReceipt(key, true)) return;
      const result = await submitAlgaPayAdjustmentAction(payload);
      if ('kind' in result && result.kind === 'reserved') {
        sessionStorage.removeItem(receiptLocation(slot, key));
        setRecovery(undefined);
        setReservation(result);
        void checkReceipt(key);
        notifyReservation();
        return;
      }
      const errorKey = 'messageKey' in result ? result.messageKey : undefined;
      if (errorKey === 'msp/billing:payments.adjustments.staleQuote') {
        setRecovery({ restore: payload });
        setDraft(value => value + 1);
      } else {
        if (errorKey === 'msp/billing:payments.adjustments.submissionConflict') conflicted.current = true;
        if (await checkReceipt(key)) return;
      }
      setMessage(resolveAlgaPayActionError(result, (name, opts) => t(name, opts), t(`${namespace}.uncertain`)));
    } catch {
      if (!await checkReceipt(key)) setMessage(t(`${namespace}.uncertain`));
    } finally {
      inFlight.current = false;
      setBusy(false);
    }
  }

  function confirm(reviewed: ReviewedAdjustment) {
    if (inFlight.current) return;
    const previousKey = storedKey(slot);
    if (previousKey && (!recovery || previousKey !== submissionKey)) {
      setRecovery(undefined);
      setSubmissionKey(previousKey);
      void checkReceipt(previousKey);
      return;
    }
    const recoveryKey = recovery ? submissionKey : null;
    if (recovery && !recoveryKey) return;
    // An absent read can race a delayed submit. Keep the key even when staff
    // reconstruct the payload or explicitly confirm a refreshed quote.
    const key = recoveryKey ?? `s28-${Array.from(crypto.getRandomValues(new Uint8Array(16)),
      byte => byte.toString(16).padStart(2, '0')).join('x')}`;
    const payload = { ...reviewed, submissionKey: key };
    try {
      // Keep the reviewed payload in this tab only until a definitive response.
      // Other tabs and later sessions store only the opaque receipt locator.
      const location = receiptLocation(slot, key);
      sessionStorage.setItem(location, JSON.stringify(payload));
      localStorage.setItem(location, key);
    } catch {
      setMessage(t(`${namespace}.storageUnavailable`));
      return;
    }
    setSubmissionKey(key);
    setRecovery(undefined);
    void send(payload, Boolean(recoveryKey));
  }

  const retry = submissionKey && !receipt && !reservation ? getRetry() : undefined;
  const label = (key: string) => t(`${namespace}.${key}`);
  const money = (minor: number, currency = settlement.source.currency) => formatExactCurrencyFromMinorUnits(minor, currency, locale);

  return (
    <>
      <dl className="grid grid-cols-2 gap-2 text-sm sm:grid-cols-4">
        <div><dt>{label('profile')}</dt><dd>{settlement.billingProfileName}</dd></div>
        <div><dt>{label('currency')}</dt><dd>{settlement.source.currency}</dd></div>
        <div><dt>{label('paymentDate')}</dt><dd>{formatAlgaPayTimestamp(settlement.settledAt, locale) ?? '—'}</dd></div>
        <div><dt>{label('allocation')}</dt><dd>{money(settlement.source.allocated)}</dd></div>
        <div><dt>{label('paymentMethod')}</dt><dd>{paymentMethod(settlement, label)}</dd></div>
        <div><dt>{label('paymentReferenceLabel')}</dt><dd>{settlement.paymentDisplayReference}</dd></div>
        <div><dt>{label('paymentStatus')}</dt><dd>{label('settled')}</dd></div>
      </dl>
      {message && !checkingReceipt && <p role="alert" className="text-sm text-destructive">{message}</p>}
      <div hidden={showReceipt}>
        <AlgaPayAdjustmentEditor key={draft} id={id} settlement={settlement} locale={locale} restore={recovery?.restore} onConfirm={confirm} />
      </div>
      <section className="space-y-3">
        {showReceipt && <h3 tabIndex={-1} ref={phaseHeading} className="font-semibold">{label('receipt')}</h3>}
        <div role="status" aria-live="polite" aria-atomic="true">
          {receipt ? (
            <>
              {recoveredEarlier && <p>{label('earlierSubmissionAccepted')}</p>}
              <AlgaPayAdjustmentReceipt receipt={receipt} locale={locale} />
            </>
          ) : reservation ? (
            <>
              <p className="font-semibold">{label(`mode.${reservation.mode}`)} · {money(reservation.gross, reservation.currency)}</p>
              <p>{label('reserved')}</p>
              <ul>{reservation.legs.map(leg => (
                <li key={leg.legId}>{label(leg.kind)} · {money(leg.amount, reservation.currency)} · {label('state.reserved')}</li>
              ))}</ul>
              <p>{label('accounting')} · {label('accountingUnavailable')}</p>
            </>
          ) : recovery ? (
            <p>{label('recoveryUsesOriginalKey')}</p>
          ) : showReceipt && (
            actionsBusy ? <p>{label('checkingSubmission')}</p>
              : !message && <p>{label('awaitingReceipt')}</p>
          )}
        </div>
        {submissionKey && showReceipt && <div className="flex flex-wrap gap-2">
          <Button id={`refresh-adjustment-${id}`} variant="outline" disabled={actionsBusy} onClick={async () => {
            setReceiptRefreshMissed(!await checkReceipt(submissionKey));
          }}>
            {label('refreshReceipt')}
          </Button>
          {!receipt && !reservation && (!retry || message || receiptRefreshMissed) && (
            <Button id={`recover-draft-${id}`} disabled={actionsBusy} onClick={() => {
              setMessage(undefined);
              setRecovery({ restore: retry });
              setDraft(value => value + 1);
            }}>
              {label('recoverDraft')}
            </Button>
          )}
          {retry && <Button id={`retry-adjustment-${id}`} disabled={actionsBusy} onClick={() => void send(retry, true)}>
            {label('retrySubmission')}
          </Button>}
          {receipt?.outcome === 'complete' && (
            <Button id={`new-adjustment-${id}`} variant="outline" disabled={actionsBusy} onClick={async () => {
              if (inFlight.current) return;
              inFlight.current = true;
              setBusy(true);
              setMessage(undefined);
              try {
                if (!await onRefreshDiscovery()) {
                  setMessage(label('eligibilityRefreshFailed'));
                  return;
                }
                clearReceipt(slot, submissionKey);
                setSubmissionKey(storedKey(slot));
                setReceipt(undefined);
                setReservation(undefined);
                setRecoveredEarlier(false);
                conflicted.current = false;
                notified.current = false;
                setDraft(value => value + 1);
              } catch {
                setMessage(label('eligibilityRefreshFailed'));
              } finally {
                inFlight.current = false;
                setBusy(false);
              }
            }}>
              {label('newAdjustment')}
            </Button>
          )}
        </div>}
      </section>
    </>
  );
}
