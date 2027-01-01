'use client';

import React, { useEffect, useState } from 'react';
import { Dialog, DialogContent } from '@alga-psa/ui/components/Dialog';
import { Button } from '@alga-psa/ui/components/Button';
import { Input } from '@alga-psa/ui/components/Input';
import { TextArea } from '@alga-psa/ui/components/TextArea';
import { CurrencyInput } from '@alga-psa/ui/components/CurrencyInput';
import { Checkbox } from '@alga-psa/ui/components/Checkbox';
import { DatePicker } from '@alga-psa/ui/components/DatePicker';
import CustomSelect from '@alga-psa/ui/components/CustomSelect';
import { Alert, AlertDescription } from '@alga-psa/ui/components/Alert';
import LoadingIndicator from '@alga-psa/ui/components/LoadingIndicator';
import { Loader2 } from 'lucide-react';
import toast from 'react-hot-toast';
import { useFormatters, useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { useFormatInvoiceStatus } from '@alga-psa/ui/hooks/useInvoiceEnumOptions';
import {
  getErrorMessage,
  isActionMessageError,
  isActionPermissionError,
} from '@alga-psa/ui/lib/errorHandling';
import { formatCurrencyFromMinorUnits, fromMinorUnits, toMinorUnits } from '@alga-psa/core';
import {
  getInvoicePaymentSummary,
  recordManualInvoicePayment,
  type InvoicePaymentSummary,
} from '@alga-psa/billing/actions/invoicePaymentActions';
import {
  MANUAL_PAYMENT_METHODS,
  type ManualPaymentMethod,
} from '@alga-psa/billing/lib/payments/manualPaymentMethods';

interface RecordPaymentDialogProps {
  isOpen: boolean;
  onClose: () => void;
  invoiceId: string | null;
  invoiceNumber?: string;
  onSuccess?: () => void;
}

const METHOD_LABEL_DEFAULTS: Record<ManualPaymentMethod, string> = {
  manual: 'Manual',
  check: 'Check',
  bank_transfer: 'Bank transfer',
  cash: 'Cash',
  other: 'Other',
};

/** Local calendar day as yyyy-mm-dd, so "today" is the operator's today. */
function toCalendarDate(date: Date): string {
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${date.getFullYear()}-${month}-${day}`;
}

export const RecordPaymentDialog: React.FC<RecordPaymentDialogProps> = ({
  isOpen,
  onClose,
  invoiceId,
  invoiceNumber,
  onSuccess,
}) => {
  const { t } = useTranslation('msp/invoicing');
  const { locale } = useFormatters();
  const formatInvoiceStatus = useFormatInvoiceStatus();

  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [summary, setSummary] = useState<InvoicePaymentSummary | null>(null);
  const [amount, setAmount] = useState<number | undefined>(undefined);
  const [paymentDate, setPaymentDate] = useState<Date>(() => new Date());
  const [method, setMethod] = useState<ManualPaymentMethod>('manual');
  const [reference, setReference] = useState('');
  const [notes, setNotes] = useState('');
  const [confirmOverpayment, setConfirmOverpayment] = useState(false);

  useEffect(() => {
    if (!isOpen || !invoiceId) return;
    let cancelled = false;

    setLoading(true);
    setError(null);
    setSummary(null);
    setAmount(undefined);
    setPaymentDate(new Date());
    setMethod('manual');
    setReference('');
    setNotes('');
    setConfirmOverpayment(false);

    void (async () => {
      try {
        const result = await getInvoicePaymentSummary(invoiceId);
        if (cancelled) return;
        if (isActionMessageError(result) || isActionPermissionError(result)) {
          setError(getErrorMessage(result));
          return;
        }
        setSummary(result);
        setAmount(fromMinorUnits(Math.max(result.balanceDue, 0), locale, result.currencyCode));
      } catch (loadError) {
        if (cancelled) return;
        setError(getErrorMessage(loadError));
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();

    return () => { cancelled = true; };
  }, [isOpen, invoiceId, locale]);

  const currencyCode = summary?.currencyCode ?? 'USD';
  const amountMinorUnits = amount === undefined || Number.isNaN(amount)
    ? 0
    : toMinorUnits(amount, locale, currencyCode);
  const canRecord = Boolean(summary?.canRecordPayment);
  // More than is owed is almost always a mistyped amount, so it is called out
  // and has to be acknowledged; the action refuses it otherwise.
  const overpaymentMinorUnits = summary
    ? Math.max(amountMinorUnits - summary.balanceDue, 0)
    : 0;
  const isOverpayment = overpaymentMinorUnits > 0;
  const canSubmit = Boolean(invoiceId)
    && !loading
    && !saving
    && amountMinorUnits > 0
    && canRecord
    && (!isOverpayment || confirmOverpayment);

  // A disabled form with no explanation is a dead end: whenever the invoice
  // cannot take a payment the dialog says why instead of swallowing input.
  const blockedMessage = summary && !summary.canRecordPayment
    ? summary.blockedReason === 'no_balance_due'
      ? t('errors.recordPayment.noBalanceDue', {
        defaultValue: 'This invoice has no balance due.',
      })
      : t('errors.recordPayment.statusNotPayable', {
        defaultValue: 'Cannot record a payment for an invoice with status: {{status}}.',
        status: formatInvoiceStatus(summary.status),
      })
    : null;

  const methodOptions = MANUAL_PAYMENT_METHODS.map((value) => ({
    value,
    label: t(`recordPayment.methods.${value}`, { defaultValue: METHOD_LABEL_DEFAULTS[value] }),
  }));

  // Editing the amount withdraws the acknowledgement: it was given for a
  // figure that no longer stands.
  const handleAmountChange = (value: number | undefined) => {
    setAmount(value);
    setConfirmOverpayment(false);
  };

  const handleSubmit = async () => {
    if (!invoiceId || !canSubmit) return;
    setSaving(true);
    setError(null);
    try {
      const result = await recordManualInvoicePayment({
        invoiceId,
        amount: amountMinorUnits,
        method,
        paymentDate: toCalendarDate(paymentDate),
        referenceNumber: reference.trim() || undefined,
        notes: notes.trim() || undefined,
        allowOverpayment: isOverpayment || undefined,
      });
      if (isActionMessageError(result) || isActionPermissionError(result)) {
        setError(getErrorMessage(result));
        return;
      }
      toast.success(t('recordPayment.toasts.recorded', {
        defaultValue: 'Payment recorded',
      }));
      onSuccess?.();
      onClose();
    } catch (submitError) {
      setError(getErrorMessage(submitError));
    } finally {
      setSaving(false);
    }
  };

  return (
    <Dialog
      isOpen={isOpen}
      onClose={onClose}
      title={invoiceNumber
        ? t('recordPayment.titleForInvoice', {
          defaultValue: 'Record payment — {{invoiceNumber}}',
          invoiceNumber,
        })
        : t('recordPayment.title', { defaultValue: 'Record payment' })}
      id="record-payment-dialog"
      className="max-w-lg"
      footer={(
        <div className="flex justify-end space-x-toolbar">
          <Button
            id="record-payment-cancel"
            variant="outline"
            onClick={onClose}
            disabled={saving}
          >
            {t('recordPayment.actions.cancel', { defaultValue: 'Cancel' })}
          </Button>
          <Button
            id="record-payment-submit"
            onClick={() => { void handleSubmit(); }}
            disabled={!canSubmit}
          >
            {saving && <Loader2 className="h-4 w-4 mr-toolbar animate-spin" />}
            {t('recordPayment.actions.record', { defaultValue: 'Record payment' })}
          </Button>
        </div>
      )}
    >
      <DialogContent>
        {loading ? (
          <div className="py-empty flex items-center justify-center">
            <LoadingIndicator
              text={t('recordPayment.loading', { defaultValue: 'Loading invoice balance...' })}
              spinnerProps={{ size: 'md' }}
              layout="stacked"
              textClassName="text-muted-foreground"
            />
          </div>
        ) : (
          <div className="space-y-field">
            {error && (
              <Alert variant="destructive" id="record-payment-error">
                <AlertDescription>{error}</AlertDescription>
              </Alert>
            )}

            {blockedMessage && (
              <Alert variant="warning" id="record-payment-blocked">
                <AlertDescription>{blockedMessage}</AlertDescription>
              </Alert>
            )}

            {summary && (
              <div className="rounded-lg bg-muted p-tile text-sm">
                <div className="flex justify-between">
                  <span className="text-muted-foreground">
                    {t('recordPayment.summary.balanceDue', { defaultValue: 'Balance due' })}
                  </span>
                  <span className="font-medium" id="record-payment-balance-due">
                    {formatCurrencyFromMinorUnits(summary.balanceDue, locale, summary.currencyCode)}
                  </span>
                </div>
                <div className="flex justify-between">
                  <span className="text-muted-foreground">
                    {t('recordPayment.summary.alreadyPaid', { defaultValue: 'Already paid' })}
                  </span>
                  <span id="record-payment-already-paid">
                    {formatCurrencyFromMinorUnits(summary.totalPaid, locale, summary.currencyCode)}
                  </span>
                </div>
              </div>
            )}

            {/* No form at all when nothing can be recorded — the reason above
                stands on its own rather than fronting a row of dead fields. */}
            {canRecord && (
              <>
                <CurrencyInput
                  id="record-payment-amount"
                  label={t('recordPayment.fields.amount', { defaultValue: 'Amount' })}
                  value={amount}
                  onChange={handleAmountChange}
                  currencyCode={currencyCode}
                  disabled={saving}
                  required
                />

                {isOverpayment && summary && (
                  <Alert variant="warning" id="record-payment-overpayment-warning">
                    <AlertDescription>
                      <div className="space-y-head">
                        <p>
                          {t('recordPayment.overpayment.warning', {
                            defaultValue: 'This payment is {{excess}} more than the balance due of {{balanceDue}}.',
                            excess: formatCurrencyFromMinorUnits(overpaymentMinorUnits, locale, summary.currencyCode),
                            balanceDue: formatCurrencyFromMinorUnits(summary.balanceDue, locale, summary.currencyCode),
                          })}
                        </p>
                        <Checkbox
                          id="record-payment-confirm-overpayment"
                          checked={confirmOverpayment}
                          onChange={(event) => setConfirmOverpayment(event.target.checked)}
                          disabled={saving}
                          label={t('recordPayment.overpayment.confirm', {
                            defaultValue: 'Record this overpayment anyway',
                          })}
                        />
                      </div>
                    </AlertDescription>
                  </Alert>
                )}

                <div className="space-y-label">
                  <label htmlFor="record-payment-date" className="block text-sm font-medium">
                    {t('recordPayment.fields.paymentDate', { defaultValue: 'Payment date' })}
                  </label>
                  <DatePicker
                    id="record-payment-date"
                    label={t('recordPayment.fields.paymentDate', { defaultValue: 'Payment date' })}
                    value={paymentDate}
                    onChange={(date: Date) => setPaymentDate(date)}
                    disabled={saving}
                  />
                </div>

                <div className="space-y-label">
                  <label htmlFor="record-payment-method" className="block text-sm font-medium">
                    {t('recordPayment.fields.method', { defaultValue: 'Payment method' })}
                  </label>
                  <CustomSelect
                    id="record-payment-method"
                    value={method}
                    onValueChange={(value: string) => setMethod(value as ManualPaymentMethod)}
                    options={methodOptions}
                    disabled={saving}
                  />
                </div>

                <Input
                  id="record-payment-reference"
                  label={t('recordPayment.fields.reference', { defaultValue: 'Reference' })}
                  value={reference}
                  onChange={(event) => setReference(event.target.value)}
                  placeholder={t('recordPayment.placeholders.reference', { defaultValue: 'Check or transaction number' })}
                  disabled={saving}
                />

                <TextArea
                  id="record-payment-notes"
                  label={t('recordPayment.fields.notes', { defaultValue: 'Notes' })}
                  value={notes}
                  onChange={(event) => setNotes(event.target.value)}
                  rows={3}
                  disabled={saving}
                />
              </>
            )}
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
};

export default RecordPaymentDialog;
