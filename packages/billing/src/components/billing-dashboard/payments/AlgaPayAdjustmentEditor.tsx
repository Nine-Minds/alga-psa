'use client';

import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { decimalTextToMinorUnits, formatExactCurrencyFromMinorUnits, minorUnitsToDecimalText } from '@alga-psa/core/formatters';
import { Alert, AlertDescription } from '@alga-psa/ui/components/Alert';
import { Button } from '@alga-psa/ui/components/Button';
import { CurrencyTextInput } from '@alga-psa/ui/components/CurrencyInput';
import CustomSelect from '@alga-psa/ui/components/CustomSelect';
import { NumericInput } from '@alga-psa/ui/components/NumericInput';
import { RadioGroup } from '@alga-psa/ui/components/RadioGroup';
import { getActionErrorMessageKey } from '@alga-psa/ui/lib/errorHandling';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { TextArea } from '@alga-psa/ui/components/TextArea';
import { quoteAlgaPayAdjustmentAction, type submitAlgaPayAdjustmentAction } from '../../../actions/algapayAdjustmentActions';
import type { AdjustmentLineSelection } from '../../../lib/invoiceAdjustmentAllocation';
import type { AdjustmentQuoteResult, AdjustmentSettlement } from './AlgaPayAdjustmentDialog';
import type { AdjustmentDiscovery, DiscoveryFailure } from './algaPayAdjustmentAdmission';
import { resolveAlgaPayActionError } from './algaPayFormatting';

type Submission = Parameters<typeof submitAlgaPayAdjustmentAction>[0];
export type ReviewedAdjustment = Omit<Extract<Submission, { mode: 'repayment' }>, 'submissionKey'>
  | Omit<Exclude<Submission, { mode: 'repayment' }>, 'submissionKey'>;
type Preview = Parameters<typeof quoteAlgaPayAdjustmentAction>[0];
type Quote = AdjustmentQuoteResult['quote'];
type Mode = Submission['mode'];
type LineEdit = { kind: 'none' | AdjustmentLineSelection['kind']; quantity?: number; amount?: string };

const namespace = 'payments.adjustments';
const ordinaryModes = ['refund', 'credit', 'split'] as const;
const refreshablePreviewErrors = new Set([
  'capacityExceeded', 'lineSelectionInvalid', 'splitAmountsInvalid', 'sourceUnavailable', 'openDispute',
  'permissionDenied', 'pendingAch', 'achServiceConfirmation', 'unsupportedCashMethod',
  'refundConnectionUnavailable', 'refundsDisabled', 'missingRefundGrant', 'refundWriterUnavailable', 'invalidRefundPayload',
].map(key => `msp/billing:${namespace}.${key}`));

interface Props {
  id: string;
  settlement: AdjustmentSettlement;
  locale: string;
  restore?: ReviewedAdjustment;
  eligibilityRefresh?: unknown;
  checkingEligibility: boolean;
  discoveryFailure?: DiscoveryFailure;
  discovered: AdjustmentDiscovery;
  onQuote: (result: AdjustmentQuoteResult) => boolean;
  onRefreshDiscovery: (signal: AbortSignal) => Promise<DiscoveryFailure | undefined>;
  onAdmissionClosed: () => void;
  onConfirm: (reviewed: ReviewedAdjustment, projectedAmountDue: number) => void;
}

export function AlgaPayAdjustmentEditor({ id, settlement, discovered, locale, restore, eligibilityRefresh, checkingEligibility, discoveryFailure, onQuote, onRefreshDiscovery, onAdmissionClosed, onConfirm }: Props) {
  const { t } = useTranslation('msp/billing');
  const label = (key: string) => t(`${namespace}.${key}`);
  const { currency, invoiceId, paymentId, allocationId, connectionId } = settlement.source;
  const money = (amount: number) => formatExactCurrencyFromMinorUnits(amount, currency, locale);
  function positiveMinor(text: string | undefined) {
    try {
      const value = decimalTextToMinorUnits(text ?? '', currency, locale);
      return value || null;
    } catch {
      return null;
    }
  }
  const available = (mode: Mode) => settlement.choices.find(choice => choice.mode === mode && !choice.unavailableMessageKey);
  const amountText = (minor: number | undefined) =>
    minor === undefined ? '' : minorUnitsToDecimalText(minor, currency, locale);
  const restoredSelection = restore?.mode === 'repayment' ? undefined : restore?.selection;
  const restoredLines = restoredSelection?.kind === 'lines' ? restoredSelection.lines : [];
  const missingRestoredLine = restoredLines.some(edit => !settlement.lineLimits.some(line => line.lineId === edit.lineId));
  const [mode, setMode] = useState<Mode | undefined>(() => restore?.mode ??
    ordinaryModes.find(choice => available(choice)));
  const [selection, setSelection] = useState<'lines' | 'custom'>(restoredSelection?.kind ?? 'lines');
  const [edits, setEdits] = useState<Record<string, LineEdit>>(() => Object.fromEntries(
    restoredLines.filter(edit => settlement.lineLimits.some(line => line.lineId === edit.lineId))
      .map(line => [line.lineId, {
        kind: line.kind,
        quantity: line.kind === 'quantity' ? Number(line.quantity) : undefined,
        amount: line.kind === 'gross' ? amountText(line.gross) : undefined,
      }]),
  ));
  const [gross, setGross] = useState(() => amountText(restore?.gross));
  const [cash, setCash] = useState(() => amountText(restore?.cash));
  const [credit, setCredit] = useState(() => amountText(restore?.futureCredit));
  const [reason, setReason] = useState(restore?.reason ?? '');
  const [staffNotes, setStaffNotes] = useState(restore?.staffNotes ?? '');
  const [clientSafeText, setClientSafeText] = useState(restore?.clientSafeText ?? '');
  const [error, setError] = useState<string>();
  const [loading, setLoading] = useState(false);
  const [review, setReview] = useState<{ quote: Quote; reviewed: ReviewedAdjustment }>();
  const version = useRef(0);
  const parentRevision = useRef(eligibilityRefresh);
  const discoveryRequest = useRef<AbortController | undefined>(undefined);
  const [refreshState, setRefreshState] = useState<'checking' | 'failed'>();
  const restored = useRef(false);
  const heading = useRef<HTMLHeadingElement>(null);

  function change(update: () => void) {
    version.current++;
    setReview(undefined);
    setError(undefined);
    setLoading(false);
    update();
  }

  function buildPreview(): Preview | undefined {
    const choice = mode && available(mode);
    if (!mode || !choice || !reason.trim()) {
      setError(label('invalidInput'));
      return;
    }
    const common = {
      source: { invoiceId, paymentId, allocationId, connectionId },
      reason: reason.trim(),
      staffNotes: staffNotes.trim() || undefined,
      clientSafeText: clientSafeText.trim() || undefined,
    };
    const minorCash = positiveMinor(cash);
    if (mode === 'split' && !minorCash) {
      setError(label('splitAmountsInvalid'));
      return;
    }
    if (mode !== 'repayment' && selection === 'lines') {
      const lines: AdjustmentLineSelection[] = [];
      let remainingGross = choice.maximumGross;
      for (const line of settlement.lineLimits) {
        const edit = edits[line.lineId];
        if (!edit || edit.kind === 'none') continue;
        if (!line.gross) {
          setError(label('lineSelectionInvalid'));
          return;
        }
        if (edit.kind === 'whole') {
          remainingGross -= line.gross;
          lines.push({ kind: 'whole', lineId: line.lineId });
        }
        if (edit.kind === 'quantity') {
          const quantity = edit.quantity;
          if (quantity === undefined || quantity <= 0 || quantity > Number(line.quantity)) {
            setError(label('lineSelectionInvalid'));
            return;
          }
          // Invoice line quantities are numeric(14,6). A valid value round-trips
          // through NumericInput and back to the decimal string the quote expects.
          lines.push({ kind: 'quantity', lineId: line.lineId, quantity: String(quantity) });
        }
        if (edit.kind === 'gross') {
          const amount = positiveMinor(edit.amount);
          if (!amount || amount > line.gross) {
            setError(label('lineSelectionInvalid'));
            return;
          }
          remainingGross -= amount;
          lines.push({ kind: 'gross', lineId: line.lineId, gross: amount });
        }
        if (remainingGross < 0) {
          setError(label('amountInvalid'));
          return;
        }
      }
      if (!lines.length) {
        setError(label('selectLines'));
        return;
      }
      return { ...common, mode, selection: { kind: 'lines', lines }, ...(mode === 'split' && minorCash && { cash: minorCash }) };
    }
    const amount = positiveMinor(gross);
    if (!amount || amount > choice.maximumGross) {
      setError(label('amountInvalid'));
      return;
    }
    if (mode === 'repayment') return { ...common, mode, gross: amount, cash: amount, futureCredit: 0 };
    const cashAmount = mode === 'refund' ? amount : mode === 'credit' ? 0 : minorCash!;
    const creditAmount = mode === 'split' ? positiveMinor(credit) : amount - cashAmount;
    if (creditAmount === null || amount - cashAmount !== creditAmount) {
      setError(label('splitEquality'));
      return;
    }
    return { ...common, mode, gross: amount, cash: cashAmount, futureCredit: creditAmount, selection: { kind: 'custom' } };
  }

  async function refreshEligibility() {
    discoveryRequest.current?.abort();
    const controller = new AbortController();
    discoveryRequest.current = controller;
    version.current++;
    setReview(undefined);
    setLoading(false);
    setRefreshState('checking');
    let failure: DiscoveryFailure | undefined;
    try {
      failure = await onRefreshDiscovery(controller.signal);
    } catch {
      failure = 'previewUnavailable';
    }
    if (controller.signal.aborted) return;
    setRefreshState(failure ? 'failed' : undefined);
    if (failure) setError(label(failure === 'previewUnavailable' ? 'discoveryFailed' : failure));
  }

  useLayoutEffect(() => {
    if (parentRevision.current !== eligibilityRefresh) {
      parentRevision.current = eligibilityRefresh;
      setError(undefined);
      setRefreshState(undefined);
      setReview(undefined);
      setLoading(false);
    }
    return () => {
      discoveryRequest.current?.abort();
      version.current++;
    };
  }, [eligibilityRefresh]);

  useLayoutEffect(() => {
    // Discovery can replace the settlement while a quote is in flight.
    version.current++;
    setReview(undefined);
    setLoading(false);
  }, [discovered]);

  async function preview() {
    if (refreshState || checkingEligibility || discoveryFailure) return;
    const requestVersion = ++version.current;
    setReview(undefined);
    setError(undefined);
    const input = buildPreview();
    if (!input) return;
    setLoading(true);
    try {
      const result = await quoteAlgaPayAdjustmentAction(input);
      if (requestVersion !== version.current) return;
      if (!('kind' in result) || result.kind !== 'quoted') {
        const messageKey = getActionErrorMessageKey(result);
        if (messageKey === `msp/billing:${namespace}.disabled`) {
          onAdmissionClosed();
          return;
        }
        setError(resolveAlgaPayActionError(result, (key, opts) => t(key, opts), label('previewUnavailable')));
        if (refreshablePreviewErrors.has(messageKey ?? '')) void refreshEligibility();
        return;
      }
      if (!onQuote(result)) {
        setError(label('sourceUnavailable'));
        return;
      }
      const { quote } = result;
      const { gross, cash, futureCredit } = quote.amounts;
      setReview({
        quote,
        reviewed: { ...input, gross, cash, futureCredit, expectedQuoteRevision: quote.version },
      });
    } catch {
      if (requestVersion === version.current) setError(label('previewUnavailable'));
    } finally {
      if (requestVersion === version.current) setLoading(false);
    }
  }

  useEffect(() => {
    if (restore && !restored.current) {
      restored.current = true;
      if (missingRestoredLine) setError(label('lineSelectionInvalid'));
      else if (mode && available(mode)) void preview();
    }
    // The recovery editor mounts with the reviewed input before requesting a new quote.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [restore]);

  useEffect(() => {
    if (review) heading.current?.focus();
  }, [review]);

  function option(value: Mode) {
    const choice = settlement.choices.find(item => item.mode === value);
    const reasonKey = choice?.unavailableMessageKey;
    let description = !choice ? label('requestPermission') : reasonKey ? t(reasonKey) : undefined;
    if (value === 'split') {
      // Refund, credit and split share the same compensation capacity. A
      // permitted ordinary choice can also explain the limit when split is denied.
      const maximum = choice?.maximumGross
        ?? settlement.choices.find(item => item.mode === 'refund' || item.mode === 'credit')?.maximumGross;
      if (maximum === 0) description = label('noCapacity');
      if (maximum === 1) {
        const remedy = available('refund') ? label('splitUseRefund') : available('credit') ? label('splitUseCredit') : undefined;
        description = [label('splitMinimum'), remedy].filter(Boolean).join(' ');
      }
    }
    return {
      value,
      label: label(`mode.${value}`),
      disabled: !available(value),
      description,
    };
  }

  if (checkingEligibility || refreshState === 'checking') return <p role="status">{label('checkingEligibility')}</p>;
  if (discoveryFailure || refreshState === 'failed') {
    return (
      <div className="space-y-head">
        <Alert variant="destructive">
          <AlertDescription>
            {discoveryFailure ? label(discoveryFailure === 'previewUnavailable' ? 'discoveryFailed' : discoveryFailure) : error}
          </AlertDescription>
        </Alert>
        <Button id={`retry-adjustment-editor-discovery-${id}`} variant="outline"
          onClick={() => { setError(undefined); void refreshEligibility(); }}>
          {label('retryDiscovery')}
        </Button>
      </div>
    );
  }

  return (
    <form className="space-y-block" onSubmit={event => { event.preventDefault(); void preview(); }}>
      <RadioGroup id={`adjustment-mode-${id}`} name={`adjustment-mode-${id}`} label={label('compensation')}
        options={ordinaryModes.map(option)} value={mode} onChange={value => change(() => setMode(value as Mode))} />
      <section className="space-y-head border-t pt-block" aria-label={label('repaymentSection')}>
        <RadioGroup id={`adjustment-repayment-${id}`} name={`adjustment-mode-${id}`} label={label('repaymentSection')}
          options={[option('repayment')]} value={mode} onChange={() => change(() => setMode('repayment'))} />
        <p className="text-sm">{label('repaymentWarning')}</p>
      </section>

      {mode && (
        <>
          <p className="text-sm">
            {t(`${namespace}.eligibleAmount`, { amount: money(available(mode)?.maximumGross ?? 0) })}
          </p>
          {mode !== 'repayment' && (
            <RadioGroup id={`adjustment-selection-${id}`} name={`adjustment-selection-${id}`}
              label={label('selection')} value={selection}
              options={[{ value: 'lines', label: label('originalLines') }, { value: 'custom', label: label('customGross') }]}
              onChange={value => change(() => setSelection(value as typeof selection))} />
          )}
          {mode !== 'repayment' && selection === 'lines' ? (
            <fieldset className="space-y-field">
              <legend className="font-medium">{label('originalLines')}</legend>
              {settlement.lineLimits.map((line, index) => {
                const edit = edits[line.lineId] ?? { kind: 'none' };
                const name = line.description || t(`${namespace}.lineNumber`, { number: index + 1 });
                const fieldId = `adjustment-line-${id}-${index}`;
                const update = (next: LineEdit) => change(() => setEdits(current => ({ ...current, [line.lineId]: next })));
                return (
                  <div key={line.lineId} className="grid gap-toolbar rounded border p-tile sm:grid-cols-2">
                    <div>
                      <p className="font-medium">{name}</p>
                      <p className="text-sm">{t(`${namespace}.remainingLine`, {
                        amount: money(line.gross), quantity: new Intl.NumberFormat(locale, { maximumFractionDigits: 6 }).format(Number(line.quantity)),
                      })}</p>
                    </div>
                    <CustomSelect id={fieldId} label={t(`${namespace}.lineSelection`, { line: name })}
                      value={edit.kind} disabled={!line.gross && edit.kind === 'none'}
                      onValueChange={kind => update({ kind: kind as LineEdit['kind'] })}
                      options={(['none', 'whole', 'quantity', 'gross'] as const).map(kind => ({
                        value: kind, label: label(`lineKind.${kind}`), disabled: !line.gross && kind !== 'none',
                      }))} />
                    {edit.kind === 'quantity' && <NumericInput id={`${fieldId}-quantity`} label={label('quantity')}
                      value={edit.quantity} min={0} maxDecimals={6} onChange={quantity => update({ ...edit, quantity })} />}
                    {edit.kind === 'gross' && <CurrencyTextInput id={`${fieldId}-amount`} label={label('lineGross')} currencyCode={currency}
                      value={edit.amount ?? ''} onChange={amount => update({ ...edit, amount })} />}
                  </div>
                );
              })}
            </fieldset>
          ) : (
            <CurrencyTextInput id={`adjustment-gross-${id}`} label={label('gross')} currencyCode={currency}
              value={gross} onChange={amount => change(() => setGross(amount))} />
          )}
          {mode === 'split' && (
            <div className="grid gap-toolbar sm:grid-cols-2">
              <CurrencyTextInput id={`adjustment-cash-${id}`} label={label('cash')} currencyCode={currency}
                value={cash} onChange={amount => change(() => setCash(amount))} />
              {selection === 'custom' ? (
                <CurrencyTextInput id={`adjustment-credit-${id}`} label={label('credit')} currencyCode={currency}
                  value={credit} onChange={amount => change(() => setCredit(amount))} />
              ) : <p className="self-end text-sm">{label('splitLineRemainder')}</p>}
            </div>
          )}
          <p className="text-sm">{label('noPaymentDetails')}</p>
          <TextArea id={`adjustment-reason-${id}`} label={label('reason')} maxLength={500} required
            value={reason} onChange={event => change(() => setReason(event.target.value))} />
          <TextArea id={`adjustment-notes-${id}`} label={label('staffNotes')} maxLength={500}
            value={staffNotes} onChange={event => change(() => setStaffNotes(event.target.value))} />
          <TextArea id={`adjustment-customer-text-${id}`} label={label('clientSafeText')} maxLength={500}
            value={clientSafeText} onChange={event => change(() => setClientSafeText(event.target.value))} />
          <Button id={`adjustment-preview-${id}`} type="submit" disabled={loading || !available(mode)}>
            {label(loading ? 'loadingPreview' : 'preview')}
          </Button>
        </>
      )}
      {error && (
        <Alert variant="destructive">
          <AlertDescription>
            {discoveryFailure ? label(discoveryFailure === 'previewUnavailable' ? 'discoveryFailed' : discoveryFailure) : error}
          </AlertDescription>
        </Alert>
      )}
      <div role="status" aria-live="polite">{loading && label('loadingPreview')}</div>
      {review && (
        <section className="space-y-block rounded border p-tile">
          <h3 tabIndex={-1} ref={heading} className="font-semibold">{label('projected')}</h3>
          <AdjustmentPreview quote={review.quote} settlement={settlement} locale={locale} />
          <p id={`adjustment-confirmation-${id}`}>{t(`${namespace}.${mode === 'repayment' ? 'repaymentConfirmation' : 'confirmation'}`, {
            currency, cash: money(review.quote.amounts.cash), credit: money(review.quote.amounts.futureCredit),
            offset: money(review.quote.amounts.immediateCorrection), due: money(review.quote.projected.amountDue),
          })}</p>
          <p id={`adjustment-balance-${id}`} className="font-medium" role={mode === 'repayment' ? 'status' : undefined}>
            {t(`${namespace}.${mode === 'repayment' ? 'repaymentDue' : 'resultingBalance'}`, {
              due: money(review.quote.projected.amountDue), currency,
            })}
          </p>
          <Button id={`adjustment-confirm-${id}`} type="button"
            aria-describedby={`adjustment-confirmation-${id} adjustment-balance-${id}`}
            onClick={() => onConfirm(review.reviewed, review.quote.projected.amountDue)}>
            {label(mode === 'repayment' ? 'confirmRepayment' : 'confirm')}
          </Button>
        </section>
      )}
    </form>
  );
}

function AdjustmentPreview({ quote, settlement, locale }: { quote: Quote; settlement: AdjustmentSettlement; locale: string }) {
  const { t } = useTranslation('msp/billing');
  const { capacity, current, projected, amounts, policy } = quote;
  const money = (minor: number) =>
    (minor < 0 ? '−' : '') + formatExactCurrencyFromMinorUnits(Math.abs(minor), quote.source.currency, locale);
  const rows = [
    ['originalGross', capacity.invoice.original], ['sourcePayment', capacity.payment.original],
    ['priorAdjustments', capacity.allocation.successful], ['pendingReservations', capacity.allocation.pending],
    ['remainingEligibility', settlement.choices.find(choice => choice.mode === quote.mode)?.maximumGross ?? 0],
    ['currentDue', current.amountDue], ['cashReturned', amounts.cash], ['immediateOffset', amounts.immediateCorrection],
    ['futureCredit', amounts.futureCredit], ['availableCredit', projected.availableFutureCredit],
    ['netPaid', projected.netPaid], ['amountDue', projected.amountDue],
  ] as const;
  return (
    <>
      <dl className="grid grid-cols-[1fr_auto] gap-x-block gap-y-fact text-sm">
        {rows.map(([key, minor]) => (
          <div key={key} className="contents"><dt>{t(`${namespace}.${key}`)}</dt><dd className="text-right tabular-nums">{money(minor)}</dd></div>
        ))}
      </dl>
      {quote.lines.length > 0 && (
        <ul className="space-y-head border-t pt-head text-sm" aria-label={t(`${namespace}.quotedLines`)}>
          {quote.lines.map(line => {
            const index = settlement.lineLimits.findIndex(original => original.lineId === line.lineId);
            return (
              <li key={line.lineId}>
                {settlement.lineLimits[index]?.description || t(`${namespace}.lineNumber`, { number: index + 1 })}
                {' · '}{money(line.gross)}
                {Number(line.quantity) > 0 && ` · ${t(`${namespace}.quotedQuantity`, {
                  quantity: new Intl.NumberFormat(locale, { maximumFractionDigits: 6 }).format(Number(line.quantity)),
                })}`}
                <ul className="pl-tile-x">
                  <li>{t(`${namespace}.quotedRevenue`, { amount: money(line.revenue) })}</li>
                  {line.taxes.map((tax, taxIndex) => (
                    <li key={tax.taxId}>{t(`${namespace}.quotedTax`, { number: taxIndex + 1, amount: money(tax.amount) })}</li>
                  ))}
                </ul>
              </li>
            );
          })}
        </ul>
      )}
      <p className="text-sm">{t(`${namespace}.${policy.autoApplyEnabled ? 'autoCredit' : 'manualCredit'}`)}</p>
    </>
  );
}
