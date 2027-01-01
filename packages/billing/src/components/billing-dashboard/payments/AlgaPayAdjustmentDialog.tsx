'use client';

import { formatExactCurrencyFromMinorUnits } from '@alga-psa/core/formatters';
import { useContext, useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Alert, AlertDescription } from '@alga-psa/ui/components/Alert';
import { Button } from '@alga-psa/ui/components/Button';
import CustomSelect from '@alga-psa/ui/components/CustomSelect';
import { Dialog, DialogContent, DialogDescription } from '@alga-psa/ui/components/Dialog';
import { DialogPinnedSlotContext } from '@alga-psa/ui/components/FormContext';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { getActionErrorMessageKey } from '@alga-psa/ui/lib/errorHandling';
import {
  type quoteAlgaPayAdjustmentAction,
  type submitAlgaPayAdjustmentAction,
} from '../../../actions/algapayAdjustmentActions';
import { adjustmentSubmissionInput } from '../../../services/algapay/adjustmentActionInput';
import { AlgaPayAdjustmentEditor, type ReviewedAdjustment } from './AlgaPayAdjustmentEditor';
import { AlgaPayAdjustmentReceipt, ReceiptRefreshWarning, type AdjustmentReceipt } from './AlgaPayAdjustmentReceipt';
import {
  useAdjustmentEligibility, type AdjustmentAdmission, type AdjustmentDiscovery, type DiscoveryFailure,
} from './algaPayAdjustmentAdmission';
import { useAdjustmentReceipts, type AdjustmentReceipts } from './algaPayAdjustmentReceipts';
import {
  activeAdjustment, adjustmentSlot, retireRejectedAdjustment, saveActiveAdjustment, submissionDraftLocation,
} from './algaPayAdjustmentLocators';
import { formatAlgaPayTimestamp, resolveAlgaPayActionError } from './algaPayFormatting';

export type AdjustmentSettlement = AdjustmentDiscovery['settlements'][number];
export type AdjustmentQuoteResult = Extract<
  Awaited<ReturnType<typeof quoteAlgaPayAdjustmentAction>>, { kind: 'quoted' }
>;
type SettlementSource = AdjustmentSettlement['source'];

function sameInvoiceScope(left: SettlementSource, right: SettlementSource) {
  return left.invoiceId === right.invoiceId && left.clientId === right.clientId
    && left.billingProfileId === right.billingProfileId && left.currency === right.currency;
}

function sameSettlement(left: SettlementSource, right: SettlementSource) {
  return sameInvoiceScope(left, right) && left.paymentId === right.paymentId
    && left.allocationId === right.allocationId && left.connectionId === right.connectionId;
}

type Submission = Parameters<typeof submitAlgaPayAdjustmentAction>[0];
type StoredSubmission = { payload: Submission; currency: string; repaymentDue?: number };
type Reservation = Extract<Awaited<ReturnType<typeof submitAlgaPayAdjustmentAction>>, { kind: 'reserved' }>;

const namespace = 'payments.adjustments';

function paymentMethod(settlement: AdjustmentSettlement, label: (key: string) => string) {
  if (settlement.maskedMethodLabel) return settlement.maskedMethodLabel;
  const unavailable = label('maskedMethodUnavailable');
  return settlement.method ? `${label(settlement.method)} · ${unavailable}` : unavailable;
}

interface Props {
  isOpen: boolean;
  onClose: () => void;
  discovery?: AdjustmentDiscovery;
  eligibilityRefresh?: unknown;
  transactionReference?: string;
  locale: string;
  onReserved: () => void;
  admission?: AdjustmentAdmission;
  receipts?: AdjustmentReceipts;
}

export function AlgaPayAdjustmentDialog({ isOpen, onClose, discovery, receipts, admission, ...props }: Props) {
  const id = useId();
  const { t } = useTranslation('msp/billing');
  return (
    <Dialog id={`adjustment-${id}`} isOpen={isOpen} onClose={onClose}
      title={t(`${namespace}.title`)} className="max-w-3xl" forceModal>
      {isOpen && discovery && receipts && admission && (
        <AdjustmentDialogSession id={id} discovery={discovery} receipts={receipts} admission={admission} {...props} />
      )}
    </Dialog>
  );
}

type SessionProps = Omit<Props, 'isOpen' | 'onClose' | 'discovery' | 'receipts' | 'admission'> & {
  id: string;
  admission: AdjustmentAdmission;
  discovery: AdjustmentDiscovery;
  receipts: AdjustmentReceipts;
};

function AdjustmentDialogSession({
  id, discovery: initialDiscovery, eligibilityRefresh, transactionReference, locale, onReserved, admission, receipts,
}: SessionProps) {
  const { t } = useTranslation('msp/billing');
  const label = (key: string) => t(`${namespace}.${key}`);
  const [selected, setSelected] = useState(() => initialDiscovery.settlements.find(
    item => activeAdjustment(adjustmentSlot(initialDiscovery.actorId, item.source)),
  ) ?? initialDiscovery.settlements[0]);
  const [selectionBlocked, setSelectionBlocked] = useState(false);
  const [switchFailure, setSwitchFailure] = useState<DiscoveryFailure>();
  const switchRequest = useRef<AbortController>(null);
  const eligibility = useAdjustmentEligibility(admission);
  const { closed: admissionClosed, checking: checkingEligibility } = eligibility;
  useLayoutEffect(() => {
    if (admissionClosed) switchRequest.current?.abort();
  }, [admissionClosed]);
  useLayoutEffect(() => () => switchRequest.current?.abort(), []);

  const currentDiscovery = eligibility.discovery?.actorId === initialDiscovery.actorId ? eligibility.discovery : undefined;
  const discovery = currentDiscovery ?? initialDiscovery;
  const authorizedSettlements = currentDiscovery?.settlements ?? [];

  const [snapshot, setSnapshot] = useState<{
    discovery: AdjustmentDiscovery;
    settlements: AdjustmentSettlement[];
    quotedKey: string;
  }>();
  if (!selected) return null;
  const current = snapshot?.discovery === discovery ? snapshot : undefined;
  const settlements = current?.settlements ?? authorizedSettlements;
  const keyFor = (settlement: AdjustmentSettlement) => adjustmentSlot(initialDiscovery.actorId, settlement.source);
  const selectedKey = keyFor(selected);
  const freshSettlement = settlements.find(item => sameSettlement(item.source, selected.source));
  // Keep the open allocation's receipt scope even if discovery stops offering it.
  const settlement = freshSettlement ?? selected;
  const options = freshSettlement ? settlements
    : [...settlements.filter(item => keyFor(item) !== selectedKey), selected];
  const discoveryFailure = eligibility.failure ?? (!freshSettlement ? 'sourceUnavailable' : undefined);
  const needsDiscovery = current !== undefined && current.quotedKey !== selectedKey;

  async function refreshDiscovery(target: AdjustmentSettlement, signal: AbortSignal): Promise<DiscoveryFailure | undefined> {
    const failure = await admission.refresh(signal);
    if (failure) return failure;
    const result = admission.getEligibility().discovery;
    if (result?.actorId !== initialDiscovery.actorId
      || !result.settlements.some(item => sameSettlement(item.source, target.source))) return 'sourceUnavailable';
  }

  function selectAllocation(key: string) {
    if (admission.isClosed()) return;
    const target = options.find(item => keyFor(item) === key);
    if (!target) return;
    setSelected(target);
    switchRequest.current?.abort();
    setSwitchFailure(undefined);
    // Only the quoted settlement has current payment-specific eligibility.
    if (!current || current.quotedKey === key) return;

    const controller = new AbortController();
    switchRequest.current = controller;
    void refreshDiscovery(target, controller.signal).then(failure => {
      if (!controller.signal.aborted && !admission.isClosed()) setSwitchFailure(failure);
    }, () => {
      if (!controller.signal.aborted && !admission.isClosed()) setSwitchFailure('previewUnavailable');
    });
  }

  function applyQuote({ quote, choices }: AdjustmentQuoteResult) {
    const latest = admission.getEligibility();
    if (latest.closed || latest.checking || latest.failure || latest.discovery !== discovery
      || !sameSettlement(quote.source, settlement.source)) return false;
    const limits = new Map(quote.lineLimits.map(line => [line.lineId, line]));
    const refreshed = settlements.map(item => {
      if (!sameInvoiceScope(item.source, quote.source)) return item;
      const lineLimits = item.lineLimits.map(line => ({ ...line, ...limits.get(line.lineId) }));
      return sameSettlement(item.source, quote.source)
        ? { ...item, choices, lineLimits }
        : { ...item, lineLimits };
    });
    setSelected(settlement);
    setSnapshot({ discovery, settlements: refreshed, quotedKey: selectedKey });
    return true;
  }

  return (
    <DialogContent className="space-y-block">
      <DialogDescription>
        {t(`${namespace}.sourceDescription`, {
          invoice: discovery.invoiceNumber ?? label('invoice'),
          client: discovery.clientName,
        })}
      </DialogDescription>
      {options.length > 1 && (
        <CustomSelect
          id={`adjustment-allocation-${id}`}
          label={label('allocation')}
          value={selectedKey}
          disabled={selectionBlocked || admissionClosed}
          onValueChange={selectAllocation}
          options={options.map((item, index) => {
            const allocation = t(`${namespace}.allocationOption`, {
              number: index + 1,
              date: formatAlgaPayTimestamp(item.settledAt, locale) ?? '—',
              amount: formatExactCurrencyFromMinorUnits(item.source.allocated, item.source.currency, locale),
            });
            const reference = t(`${namespace}.paymentReference`, { reference: item.paymentDisplayReference });
            return {
              value: keyFor(item),
              label: [allocation, paymentMethod(item, label), reference].join(' · '),
            };
          })}
        />
      )}
      {needsDiscovery ? (
        admissionClosed ? (
          <Alert variant="destructive"><AlertDescription>{label('disabled')}</AlertDescription></Alert>
        ) : switchFailure ? (
          <div className="space-y-head">
            <Alert variant="destructive">
              <AlertDescription>
                {label(switchFailure === 'previewUnavailable' ? 'discoveryFailed' : switchFailure)}
              </AlertDescription>
            </Alert>
            <Button id={`retry-adjustment-allocation-discovery-${id}`} variant="outline"
              onClick={() => selectAllocation(selectedKey)}>
              {label('retryDiscovery')}
            </Button>
          </div>
        ) : <p role="status">{label('checkingEligibility')}</p>
      ) : (
        <AdjustmentAllocation
          key={JSON.stringify([selectedKey, settlement.source.connectionId, transactionReference])}
          id={id}
          slot={selectedKey}
          settlement={settlement}
          discovered={discovery}
          checkingEligibility={checkingEligibility}
          discoveryFailure={discoveryFailure}
          locale={locale}
          eligibilityRefresh={eligibilityRefresh}
          receipts={receipts}
          onReserved={onReserved}
          admissionClosed={admissionClosed}
          admission={admission}
          onQuote={applyQuote}
          onRefreshDiscovery={async signal => {
            if (admission.isClosed()) return 'disabled';
            setSelected(settlement);
            setSelectionBlocked(true);
            const failure = await refreshDiscovery(settlement, signal);
            if (!signal.aborted && !failure && !admission.isClosed()) setSelectionBlocked(false);
            return failure;
          }}
        />
      )}
    </DialogContent>
  );
}

function AdjustmentAllocation({
  id, slot, settlement, discovered, locale, eligibilityRefresh, onReserved, onQuote, onRefreshDiscovery, receipts,
  admissionClosed, admission, checkingEligibility, discoveryFailure,
}: {
  id: string;
  slot: string;
  eligibilityRefresh?: unknown;
  discovered: AdjustmentDiscovery;
  admissionClosed: boolean;
  checkingEligibility: boolean;
  discoveryFailure?: DiscoveryFailure;
  admission: AdjustmentAdmission;
  onQuote: (result: AdjustmentQuoteResult) => boolean;
  onRefreshDiscovery: (signal: AbortSignal) => Promise<DiscoveryFailure | undefined>;
  settlement: AdjustmentSettlement;
  receipts: AdjustmentReceipts;
  locale: string;
  onReserved: () => void;
}) {
  const { t } = useTranslation('msp/billing');
  // A completed receipt stays in view after the store retires its active locator.
  const [viewedKey, setViewedKey] = useState(() => activeAdjustment(slot)?.key ?? null);
  const [reservation, setReservation] = useState<Reservation>();
  const { entries, failedKeys } = useAdjustmentReceipts(receipts);
  const receiptId = viewedKey ? receipts.idFor(viewedKey) : undefined;
  function matchesSettlement(value: AdjustmentReceipt) {
    const { source } = settlement;
    return value.source.paymentId === source.paymentId && value.source.allocationId === source.allocationId
      && value.source.connectionId === source.connectionId && value.currency === source.currency;
  }
  const candidate = receiptId ? entries.get(receiptId)?.receipt : undefined;
  const [openingReceipt, setOpeningReceipt] = useState(Boolean(viewedKey));
  const [receiptDenied, setReceiptDenied] = useState(false);
  const receipt = !openingReceipt && !receiptDenied && candidate && matchesSettlement(candidate) ? candidate : undefined;
  const [recoveredEarlier, setRecoveredEarlier] = useState(false);
  const [message, setMessage] = useState<string>();
  const [blockedAttempt, setBlockedAttempt] = useState(0);
  const pinnedSlot = useContext(DialogPinnedSlotContext);
  const [recovery, setRecovery] = useState<{ phase: 'refreshing' | 'blocked' | 'ready'; restore?: ReviewedAdjustment }>();
  const lifetime = useRef<AbortController>(null);
  const [busy, setBusy] = useState(false);
  const [checkingReceipt, setCheckingReceipt] = useState(Boolean(viewedKey));
  const receiptRefreshMissed = viewedKey !== null && failedKeys.has(viewedKey);
  const [draftLookupMissed, setDraftLookupMissed] = useState(false);
  const inFlight = useRef(false);
  const readVersion = useRef(0);
  const conflicted = useRef(false);
  const phaseHeading = useRef<HTMLHeadingElement>(null);
  const invoiceId = settlement.source.invoiceId;
  const showReceipt = Boolean(viewedKey && (receipt || admissionClosed || !recovery || recovery.phase === 'blocked'));
  const actionsBusy = busy || checkingReceipt || (!admissionClosed && recovery?.phase === 'refreshing');

  // Closing the dialog or changing allocations retires dialog-local updates.
  useLayoutEffect(() => {
    const controller = new AbortController();
    lifetime.current = controller;
    return () => controller.abort();
  }, []);

  async function refreshRecovery(restore?: ReviewedAdjustment, staleMessage?: string) {
    const signal = lifetime.current?.signal;
    if (!signal || signal.aborted || admission.isClosed()) return;
    setRecovery({ phase: 'refreshing', restore });
    let failure: DiscoveryFailure | undefined;
    try {
      failure = await onRefreshDiscovery(signal);
    } catch {
      failure = 'previewUnavailable';
    }
    if (signal.aborted || admission.isClosed()) return;
    setMessage(failure ? t(`${namespace}.${failure}`) : staleMessage);
    setRecovery({ phase: failure ? 'blocked' : 'ready', restore });
  }

  function onAccepted(key: string) {
    return () => {
      sessionStorage.removeItem(submissionDraftLocation(slot, key));
      onReserved();
    };
  }

  async function checkReceipt(key: string, retrying = false, recoveryRead?: ReturnType<AdjustmentReceipts['read']>) {
    const signal = lifetime.current?.signal;
    if (!signal || signal.aborted) return 'superseded';
    const version = ++readVersion.current;
    setCheckingReceipt(true);
    const result = await (recoveryRead ?? receipts.recover(key, matchesSettlement, onAccepted(key)));
    if (signal.aborted || readVersion.current !== version) return 'superseded';
    setOpeningReceipt(false);
    setCheckingReceipt(false);
    if (result.kind === 'authorized') {
      sessionStorage.removeItem(submissionDraftLocation(slot, key));
      setRecovery(undefined);
      setMessage(undefined);
      setReceiptDenied(false);
      if (retrying || conflicted.current) setRecoveredEarlier(true);
    } else if (result.kind === 'mismatched' || (result.kind === 'denied' && receipts.idFor(key))) {
      setReceiptDenied(true);
      setReservation(undefined);
      return 'mismatched';
    }
    return result.kind;
  }

  useEffect(() => {
    if (viewedKey) void checkReceipt(viewedKey);
    // Read the original key when this allocation is opened.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [slot]);

  useEffect(() => {
    if (showReceipt) phaseHeading.current?.focus();
  }, [showReceipt, receipt?.adjustmentId]);

  function getRetry(key: string | null): StoredSubmission | undefined {
    try {
      const saved = key && sessionStorage.getItem(submissionDraftLocation(slot, key));
      if (!saved) return;
      const stored = JSON.parse(saved) as StoredSubmission | Submission;
      const retry = 'payload' in stored ? stored : { payload: stored, currency: settlement.source.currency };
      const { payload, currency } = retry;
      const { source } = settlement;
      if (!adjustmentSubmissionInput.safeParse(payload).success || payload.submissionKey !== key
        || payload.source.invoiceId !== source.invoiceId || payload.source.paymentId !== source.paymentId
        || payload.source.allocationId !== source.allocationId || payload.source.connectionId !== source.connectionId
        || currency !== source.currency) return;
      return retry;
    } catch {
      // The locator can still recover accepted work.
    }
  }

  function submissionIssue(payload: Pick<ReviewedAdjustment, 'mode'> & Partial<Pick<ReviewedAdjustment, 'gross' | 'source'>>) {
    const latest = admission.getEligibility();
    if (latest.closed) return `${namespace}.disabled`;
    if (latest.checking) return `${namespace}.checkingEligibility`;
    if (latest.failure) return `${namespace}.${latest.failure}`;
    const target = latest.discovery?.actorId === discovered.actorId
      && latest.discovery.settlements.find(item => sameSettlement(item.source, settlement.source));
    if (!target || (payload.source && (
      payload.source.invoiceId !== target.source.invoiceId || payload.source.paymentId !== target.source.paymentId
      || payload.source.allocationId !== target.source.allocationId || payload.source.connectionId !== target.source.connectionId
    ))) return `${namespace}.sourceUnavailable`;

    const choices = latest.discovery === discovered ? settlement.choices : target.choices;
    const choice = choices.find(item => item.mode === payload.mode);
    if (!choice) return `${namespace}.requestPermission`;
    if (choice.unavailableMessageKey) return choice.unavailableMessageKey;
    if (payload.gross !== undefined && payload.gross > choice.maximumGross) return `${namespace}.capacityExceeded`;
  }

  function matchesActiveRoute(active: NonNullable<ReturnType<typeof activeAdjustment>>) {
    return !active.route || (active.route.connectionId === settlement.source.connectionId
      && active.route.currency === settlement.source.currency);
  }

  async function send(payload: Submission, retry: boolean) {
    if (inFlight.current || submissionIssue(payload)) return;
    inFlight.current = true;
    setBusy(true);
    setMessage(undefined);
    const key = payload.submissionKey;
    const signal = lifetime.current?.signal;
    try {
      if (retry && await checkReceipt(key, true) !== 'denied') return;
      // A denied lookup may mean the original request is still unrecorded.
      // Only current discovery can establish whether this payload may be retried.
      const active = activeAdjustment(slot);
      if (!signal || signal.aborted || !active || active.key !== key || receipts.isComplete(key)
        || !matchesActiveRoute(active) || (active.mode && active.mode !== payload.mode)
        || getRetry(key)?.payload.mode !== payload.mode
        || submissionIssue(payload)) return;
      const outcome = await receipts.submit(payload, active, retry, matchesSettlement, onAccepted(key));
      if (outcome.kind === 'superseded') return;
      if (outcome.kind === 'storageUnavailable') {
        if (!signal.aborted) setMessage(t(`${namespace}.storageUnavailable`));
        return;
      }
      if (outcome.kind === 'rejected' && getActionErrorMessageKey(outcome.result) === `msp/billing:${namespace}.disabled`) {
        admission.close();
        // The store can finish the scoped lookup even if the dialog is dismissed.
        if (!signal.aborted) await checkReceipt(key, false, outcome.recovery);
        return;
      }
      if (signal.aborted) return;
      if (outcome.kind === 'reserved') {
        setRecovery(undefined);
        setReservation(outcome.result);
        void checkReceipt(key, false, outcome.recovery);
        return;
      }
      if (outcome.kind === 'lost') {
        if (await checkReceipt(key, false, outcome.recovery) !== 'authorized' && !signal.aborted) {
          setMessage(t(`${namespace}.uncertain`));
        }
        return;
      }
      const error = resolveAlgaPayActionError(outcome.result, (name, opts) => t(name, opts), t(`${namespace}.uncertain`));
      if (outcome.kind === 'stale') {
        await refreshRecovery(payload, error);
        return;
      }
      const errorKey = getActionErrorMessageKey(outcome.result);
      if (errorKey === 'msp/billing:payments.adjustments.submissionConflict') conflicted.current = true;
      const result = await checkReceipt(key, false, outcome.recovery);
      if (result === 'authorized' || signal.aborted) return;
      await admission.refresh(signal);
      if (!signal.aborted) setMessage(error);
    } finally {
      inFlight.current = false;
      if (!signal?.aborted) setBusy(false);
    }
  }

  function confirm(reviewed: ReviewedAdjustment, projectedAmountDue: number) {
    if (inFlight.current || submissionIssue(reviewed) || (recovery && recovery.phase !== 'ready')) return;
    const active = activeAdjustment(slot);
    const previousKey = active?.key;
    if (previousKey && (!recovery || previousKey !== viewedKey)) {
      setRecovery(undefined);
      setViewedKey(previousKey);
      void checkReceipt(previousKey);
      return;
    }
    if (recovery && !active) return;
    if (active && !matchesActiveRoute(active)) {
      setMessage(t(`${namespace}.sourceUnavailable`));
      return;
    }

    const draft = active && getRetry(active.key);
    const originalMode = active?.mode ?? draft?.payload.mode;
    const modeChanged = originalMode && originalMode !== reviewed.mode;
    const replaceRejected = Boolean(modeChanged && active?.rejected && !receipts.idFor(active.key));
    if (originalMode && modeChanged && !replaceRejected) {
      const issue = submissionIssue({ mode: originalMode });
      setMessage(`${t(`${namespace}.mode.${originalMode}`)} · ${t(issue ?? `${namespace}.recoveryUsesOriginalKey`)}`);
      // A repeated attempt remounts the alert, so the same explanation is announced again.
      setBlockedAttempt(attempt => attempt + 1);
      return;
    }
    // A missing receipt can race a delayed submit. Reconfirm under the same
    // key and mode unless the active locator records a definitive rejection.
    const recoveryKey = replaceRejected ? undefined : previousKey;
    const key = recoveryKey ?? `s28-${Array.from(crypto.getRandomValues(new Uint8Array(16)),
      byte => byte.toString(16).padStart(2, '0')).join('x')}`;
    const payload = { ...reviewed, submissionKey: key };
    try {
      // Keep the reviewed payload in this tab only until a definitive response.
      // Other tabs can recover through the saved locator and its routing metadata.
      const location = submissionDraftLocation(slot, key);
      const saved: StoredSubmission = {
        payload,
        currency: settlement.source.currency,
        ...(payload.mode === 'repayment' && { repaymentDue: projectedAmountDue }),
      };
      sessionStorage.setItem(location, JSON.stringify(saved));
      if (active && replaceRejected && !retireRejectedAdjustment(invoiceId, active)) return;
      if (!active || replaceRejected) saveActiveAdjustment(slot, key, payload.mode, settlement.source);
    } catch {
      setMessage(t(`${namespace}.storageUnavailable`));
      return;
    }
    ++readVersion.current;
    setViewedKey(key);
    setRecovery(undefined);
    void send(payload, Boolean(recoveryKey));
  }

  const saved = viewedKey && !receiptId && !receiptDenied && !reservation ? getRetry(viewedKey) : undefined;
  const active = viewedKey && !receiptId && !receiptDenied && !reservation ? activeAdjustment(slot) : undefined;
  const savedMode = active?.key === viewedKey ? active.mode ?? saved?.payload.mode : undefined;
  const compatibleDraft = saved?.payload.mode === savedMode ? saved : undefined;
  const savedIssue = savedMode && (active && !matchesActiveRoute(active) ? `${namespace}.sourceUnavailable`
    : submissionIssue(compatibleDraft?.payload ?? { mode: savedMode }));
  const retry = compatibleDraft && !savedIssue && !recovery ? compatibleDraft : undefined;
  const repaymentRetry = retry?.payload.mode === 'repayment';
  const retryHeading = `retry-request-${id}`;
  const retryDetails = `retry-details-${id}`;
  const retryWarning = `retry-warning-${id}`;
  const label = (key: string) => t(`${namespace}.${key}`);
  const money = (minor: number, currency = settlement.source.currency) => formatExactCurrencyFromMinorUnits(minor, currency, locale);

  const savedRemedy = savedMode && savedIssue && showReceipt && !admissionClosed && !checkingEligibility && !checkingReceipt
    ? `${label(`mode.${savedMode}`)} · ${t(savedIssue)}` : undefined;
  const visibleMessage = admissionClosed && !receipt ? label('disabled')
    : !checkingReceipt ? [message, savedRemedy].filter(Boolean).join(' ') : undefined;
  const accessLost = receiptDenied || Boolean(viewedKey && receipts.isRevoked(viewedKey));
  if (accessLost) return <p role="alert">{label('permissionDenied')}</p>;
  const alert = visibleMessage
    && <Alert key={blockedAttempt} variant="destructive"><AlertDescription>{visibleMessage}</AlertDescription></Alert>;

  return (
    <>
      <dl className="grid grid-cols-2 gap-toolbar text-sm sm:grid-cols-4">
        <div><dt>{label('profile')}</dt><dd>{settlement.billingProfileName}</dd></div>
        <div><dt>{label('currency')}</dt><dd>{settlement.source.currency}</dd></div>
        <div><dt>{label('paymentDate')}</dt><dd>{formatAlgaPayTimestamp(settlement.settledAt, locale) ?? '—'}</dd></div>
        <div><dt>{label('allocation')}</dt><dd>{money(settlement.source.allocated)}</dd></div>
        <div><dt>{label('paymentMethod')}</dt><dd>{paymentMethod(settlement, label)}</dd></div>
        <div><dt>{label('paymentReferenceLabel')}</dt><dd>{settlement.paymentDisplayReference}</dd></div>
        <div><dt>{label('paymentStatus')}</dt><dd>{label('settled')}</dd></div>
      </dl>
      {/* Pinned under the title: confirmation happens far down the scrolling body. */}
      {alert && pinnedSlot && !admissionClosed
        ? createPortal(<div className="px-dialog-x pt-dialog-y">{alert}</div>, pinnedSlot)
        : alert}
      {!admissionClosed && !showReceipt && (!recovery || recovery.phase === 'ready') && (
        <AlgaPayAdjustmentEditor id={id} settlement={settlement} locale={locale} restore={recovery?.restore}
          discovered={discovered} eligibilityRefresh={eligibilityRefresh} onQuote={onQuote}
          checkingEligibility={checkingEligibility} discoveryFailure={discoveryFailure}
          onRefreshDiscovery={onRefreshDiscovery} onAdmissionClosed={admission.close} onConfirm={confirm} />
      )}
      <section className="space-y-block">
        {showReceipt && <h3 tabIndex={-1} ref={phaseHeading} className="font-semibold">{label('receipt')}</h3>}
        <div role="status" aria-live="polite" aria-atomic="true">
          {receipt ? (
            <>
              {recoveredEarlier && <p>{label('earlierSubmissionAccepted')}</p>}
              <AlgaPayAdjustmentReceipt receipt={receipt} locale={locale} />
              {checkingReceipt && <p>{label('checkingSubmission')}</p>}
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
          ) : !admissionClosed && recovery ? (
            <p>{label(recovery.phase === 'refreshing' ? 'checkingSubmission' : 'recoveryUsesOriginalKey')}</p>
          ) : showReceipt && (
            actionsBusy ? <p>{label('checkingSubmission')}</p>
              : !visibleMessage && <p>{label('awaitingReceipt')}</p>
          )}
        </div>
        {receipt && receiptRefreshMissed && !actionsBusy && <ReceiptRefreshWarning receipt={receipt} />}
        {!receipt && receiptRefreshMissed && !actionsBusy && !visibleMessage
          && <p role="alert">{label('receiptRefreshFailed')}</p>}
        {showReceipt && !admissionClosed && checkingEligibility && <p role="status">{label('checkingEligibility')}</p>}
        {retry && !checkingReceipt && (
          <section aria-labelledby={retryHeading} className="space-y-head rounded border p-tile">
            <h4 id={retryHeading} className="font-semibold">{label('retryRequest')}</h4>
            <div id={retryDetails}>
              <p>{t(`${namespace}.paymentReference`, { reference: settlement.paymentDisplayReference })}</p>
              <p className="font-medium">{label(`mode.${retry.payload.mode}`)}</p>
              <dl className="grid grid-cols-2 gap-toolbar text-sm sm:grid-cols-3">
                <div><dt>{label('gross')}</dt><dd>{money(retry.payload.gross, retry.currency)}</dd></div>
                {retry.payload.cash > 0 && <div><dt>{label('cash')}</dt><dd>{money(retry.payload.cash, retry.currency)}</dd></div>}
                {retry.payload.futureCredit > 0 && <div><dt>{label('futureCredit')}</dt><dd>{money(retry.payload.futureCredit, retry.currency)}</dd></div>}
              </dl>
            </div>
            {repaymentRetry && (
              <div id={retryWarning} className="space-y-fact border-l-4 border-destructive pl-block font-medium">
                <p>{label('repaymentWarning')}</p>
                {retry.repaymentDue !== undefined && Number.isSafeInteger(retry.repaymentDue) && retry.repaymentDue >= 0 && (
                  <p>{t(`${namespace}.repaymentDue`, { due: money(retry.repaymentDue, retry.currency), currency: retry.currency })}</p>
                )}
              </div>
            )}
          </section>
        )}
        {viewedKey && (showReceipt || savedIssue) && <div className="flex flex-wrap gap-toolbar">
          <Button id={`refresh-adjustment-${id}`} variant="outline" disabled={actionsBusy} onClick={async () => {
            const result = await checkReceipt(viewedKey);
            setDraftLookupMissed(result === 'unavailable' || result === 'denied');
          }}>
            {label('refreshReceipt')}
          </Button>
          {showReceipt && !admissionClosed && !receipt && !reservation && (!retry || message || draftLookupMissed) && (
            <Button id={`recover-draft-${id}`} disabled={actionsBusy || checkingEligibility} onClick={async () => {
              if (inFlight.current || admission.isClosed()) return;
              inFlight.current = true;
              setMessage(undefined);
              try {
                await refreshRecovery(recovery?.restore ?? saved?.payload);
              } finally {
                inFlight.current = false;
              }
            }}>
              {label('recoverDraft')}
            </Button>
          )}
          {retry && <Button id={`retry-adjustment-${id}`} disabled={actionsBusy}
            aria-describedby={!checkingReceipt ? [retryHeading, retryDetails, ...(repaymentRetry ? [retryWarning] : [])].join(' ') : undefined}
            onClick={() => void send(retry.payload, true)}>
            {label(repaymentRetry ? 'retryRepayment' : 'retrySubmission')}
          </Button>}
          {!admissionClosed && receipt?.outcome === 'complete' && (
            <Button id={`new-adjustment-${id}`} variant="outline" disabled={actionsBusy || checkingEligibility} onClick={async () => {
              if (inFlight.current || admission.isClosed()) return;
              inFlight.current = true;
              setBusy(true);
              setMessage(undefined);
              try {
                const signal = lifetime.current?.signal;
                if (!signal || signal.aborted) return;
                const failure = await onRefreshDiscovery(signal);
                if (signal.aborted) return;
                if (failure || admission.isClosed()) {
                  setMessage(label(failure ?? 'disabled'));
                  return;
                }
                const activeKey = activeAdjustment(slot)?.key ?? null;
                ++readVersion.current;
                setViewedKey(activeKey);
                setDraftLookupMissed(false);
                setRecovery(undefined);
                setReservation(undefined);
                setRecoveredEarlier(false);
                conflicted.current = false;
                if (activeKey) void checkReceipt(activeKey);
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
