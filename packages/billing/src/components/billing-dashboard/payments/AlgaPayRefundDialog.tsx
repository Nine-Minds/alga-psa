'use client';

import React, { useEffect, useRef, useMemo, useState } from 'react';
import { Dialog } from '@alga-psa/ui/components/Dialog';
import { Button } from '@alga-psa/ui/components/Button';
import { CurrencyInput } from '@alga-psa/ui/components/CurrencyInput';
import { numberToText, textToNumber } from '@alga-psa/ui/lib/numberText';
import { TextArea } from '@alga-psa/ui/components/TextArea';
import CustomSelect from '@alga-psa/ui/components/CustomSelect';
import { Form } from '@alga-psa/ui/components/Form';
import { FormField } from '@alga-psa/ui/components/FormField';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { refundAlgaPayPaymentAction } from '../../../actions/algapayOperationsActions';
import type { AlgaPayRefundablePaymentView } from '../../../services/algapay/operationsReadModel';
import {
  formatMinorAmount,
  formatMinorToMajorInput,
  isAlgaPayActionFailure,
  parseMajorUnitsToMinor,
  resolveAlgaPayActionError,
} from './algaPayFormatting';

export interface AlgaPayRefundDialogProps {
  isOpen: boolean;
  onClose: () => void;
  invoiceId: string;
  invoiceNumber: string;
  clientName?: string | null;
  payments: AlgaPayRefundablePaymentView[];
  initialPaymentId?: string | null;
  locale?: string;
  idPrefix?: string;
  onRefunded?: () => void;
}

/**
 * Shared staff Refund dialog (full or partial refund with required reason).
 * Uses Dialog's sticky `footer` prop and formats/parses amounts using each payment's currency.
 */
export function AlgaPayRefundDialog({
  isOpen,
  onClose,
  invoiceId,
  invoiceNumber,
  clientName,
  payments,
  initialPaymentId = null,
  locale,
  idPrefix = 'algapay-refund',
  onRefunded,
}: AlgaPayRefundDialogProps): React.JSX.Element {
  const { t } = useTranslation('msp/billing');
  const eligiblePayments = useMemo(
    () => payments.filter((p) => p.eligible && p.remainingRefundableMinor > 0),
    [payments],
  );

  const [selectedPaymentId, setSelectedPaymentId] = useState<string>('');
  const [amountInput, setAmountInput] = useState<string>('');
  const [reason, setReason] = useState<string>('');
  const [submitting, setSubmitting] = useState(false);
  const [errorText, setErrorText] = useState<string | null>(null);

  const selectedPayment = useMemo(
    () =>
      eligiblePayments.find((p) => p.paymentId === selectedPaymentId) ??
      eligiblePayments[0] ??
      null,
    [eligiblePayments, selectedPaymentId],
  );

  useEffect(() => {
    if (!isOpen) return;
    const preferred =
      (initialPaymentId && eligiblePayments.find((p) => p.paymentId === initialPaymentId)) ||
      eligiblePayments[0] ||
      null;
    setSelectedPaymentId(preferred?.paymentId ?? '');
    setAmountInput(
      preferred
        ? formatMinorToMajorInput(preferred.remainingRefundableMinor, preferred.currencyCode)
        : '',
    );
    setReason('');
    setErrorText(null);
  }, [isOpen, initialPaymentId, eligiblePayments]);

  const handleSelectPayment = (nextId: string) => {
    setSelectedPaymentId(nextId);
    const found = eligiblePayments.find((p) => p.paymentId === nextId);
    if (found) {
      setAmountInput(formatMinorToMajorInput(found.remainingRefundableMinor, found.currencyCode));
    }
    setErrorText(null);
  };

  const parsedMinor = selectedPayment
    ? parseMajorUnitsToMinor(amountInput, selectedPayment.currencyCode)
    : null;
  const amountExceedsRemaining =
    selectedPayment !== null &&
    parsedMinor !== null &&
    parsedMinor > selectedPayment.remainingRefundableMinor;

  const inFlight = useRef(false);
  const handleSubmit = async (event?: React.FormEvent) => {
    event?.preventDefault();
    if (inFlight.current || !selectedPayment || parsedMinor === null) return;
    inFlight.current = true;
    setSubmitting(true);
    setErrorText(null);
    try {
      const result = await refundAlgaPayPaymentAction({
        invoiceId,
        paymentId: selectedPayment.paymentId,
        transactionId: selectedPayment.transactionId,
        amountMinor: parsedMinor,
        reason: reason.trim(),
      });
      if (isAlgaPayActionFailure(result)) {
        setErrorText(
          resolveAlgaPayActionError(
            result,
            (key, opts) => t(key, opts),
            t('payments.refund.error', {
              defaultValue: 'Could not submit refund request.',
            }),
          ),
        );
        return;
      }
      onRefunded?.();
      onClose();
    } catch (err) {
      setErrorText(
        resolveAlgaPayActionError(
          err,
          (key, opts) => t(key, opts),
          t('payments.refund.error', {
            defaultValue: 'Could not submit refund request.',
          }),
        ),
      );
    } finally {
      inFlight.current = false;
      setSubmitting(false);
    }
  };

  const formId = `${idPrefix}-form`;

  return (
    <Dialog
      id={`${idPrefix}-dialog`}
      isOpen={isOpen}
      onClose={() => {
        if (submitting) return;
        onClose();
      }}
      title={t('payments.refund.title', { defaultValue: 'Issue AlgaPay refund' })}
      width="small"
      footer={
        <>
          <Button
            id={`${idPrefix}-cancel-button`}
            type="button"
            variant="outline"
            disabled={submitting}
            onClick={onClose}
          >
            {t('payments.refund.cancel', { defaultValue: 'Cancel' })}
          </Button>
          <Button
            id={`${idPrefix}-confirm-button`}
            disabled={submitting}
            variant="destructive"

            type="submit"
            form={formId}
          >
            {submitting
              ? t('payments.refund.submitting', { defaultValue: 'Submitting refund...' })
              : t('payments.refund.confirm', { defaultValue: 'Confirm refund' })}
          </Button>
        </>
      }
    >
      <Form id={formId} onSubmit={(e) => void handleSubmit(e)} error={errorText}>
        <div className="rounded-md border border-[rgb(var(--color-border-200))] bg-[rgb(var(--color-background))] p-tile text-xs text-[rgb(var(--color-text-600))]">
          <div className="flex flex-wrap items-center justify-between gap-toolbar">
            <span className="font-semibold text-[rgb(var(--color-text-900))]">
              {invoiceNumber}
              {clientName ? ` · ${clientName}` : ''}
            </span>
            {selectedPayment ? (
              <span>
                {t('payments.refund.remainingLabel', { defaultValue: 'Remaining refundable:' })}{' '}
                <strong className="text-[rgb(var(--color-text-900))]">
                  {formatMinorAmount(
                    selectedPayment.remainingRefundableMinor,
                    selectedPayment.currencyCode,
                    locale,
                  )}
                </strong>
              </span>
            ) : null}
          </div>
          {selectedPayment ? (
            <div className="mt-1 flex flex-wrap gap-x-block gap-y-1">
              <span>
                {t('payments.refund.originalGross', { defaultValue: 'Original payment:' })}{' '}
                {formatMinorAmount(
                  selectedPayment.grossAmountMinor,
                  selectedPayment.currencyCode,
                  locale,
                )}
              </span>
              {selectedPayment.alreadyRefundedOrReversedMinor > 0 ? (
                <span>
                  {t('payments.refund.alreadyRefunded', { defaultValue: 'Already refunded/reversed:' })}{' '}
                  {formatMinorAmount(
                    selectedPayment.alreadyRefundedOrReversedMinor,
                    selectedPayment.currencyCode,
                    locale,
                  )}
                </span>
              ) : null}
              {selectedPayment.pendingRefundMinor > 0 ? (
                <span>
                  {t('payments.refund.pendingRefund', { defaultValue: 'Pending refund:' })}{' '}
                  {formatMinorAmount(
                    selectedPayment.pendingRefundMinor,
                    selectedPayment.currencyCode,
                    locale,
                  )}
                </span>
              ) : null}
              <span>
                {t('payments.refund.paymentRef', { defaultValue: 'Reference:' })}{' '}
                {selectedPayment.paymentDisplayReference ?? selectedPayment.paymentId}
              </span>
            </div>
          ) : null}
        </div>

        {eligiblePayments.length > 1 ? (
          <FormField label={t('payments.refund.paymentSelectLabel', { defaultValue: 'Settled payment' })}>
            <CustomSelect
              id={`${idPrefix}-payment-select`}
              value={selectedPayment?.paymentId ?? ''}
              onValueChange={handleSelectPayment}
              options={eligiblePayments.map((p) => ({
                value: p.paymentId,
                label: t('payments.refund.paymentOption', {
                  paymentId: p.paymentDisplayReference ?? p.paymentId,
                  amount: formatMinorAmount(p.remainingRefundableMinor, p.currencyCode, locale),
                  defaultValue: '{{paymentId}} — {{amount}} remaining',
                }),
              }))}
            />
          </FormField>
        ) : null}

        {selectedPayment ? (
          <FormField
            label={t('payments.refund.amountLabel', {
              currency: selectedPayment.currencyCode,
              defaultValue: `Refund amount (${selectedPayment.currencyCode})`,
            })}
            required
            error={parsedMinor === null || parsedMinor <= 0
              ? t('common:form.missing.enterAmount', { defaultValue: 'Enter an amount.' })
              : amountExceedsRemaining
                ? t('payments.refund.exceedsRemaining', { defaultValue: 'Amount exceeds the remaining refundable balance.' })
                : null}
          >
            <div className="flex gap-toolbar">
              <CurrencyInput
                containerClassName="flex-1"
                id={`${idPrefix}-amount-input`}
                currencyCode={selectedPayment.currencyCode}
                min={0}
                value={textToNumber(amountInput)}
                onChange={(amount) => {
                  setAmountInput(numberToText(amount));
                  setErrorText(null);
                }}
              />
              <Button
                id={`${idPrefix}-full-amount-button`}
                type="button"
                variant="outline"
                size="sm"
                onClick={() =>
                  setAmountInput(
                    formatMinorToMajorInput(
                      selectedPayment.remainingRefundableMinor,
                      selectedPayment.currencyCode,
                    ),
                  )
                }
              >
                {t('payments.refund.fullAmount', { defaultValue: 'Full remaining' })}
              </Button>
            </div>
          </FormField>
        ) : null}

        <FormField
          label={t('payments.refund.reasonLabel', { defaultValue: 'Reason (audited)' })}
          required
          error={reason.trim().length === 0
            ? t('common:form.missing.enterReason', { defaultValue: 'Enter a reason.' })
            : null}
        >
          <TextArea
            id={`${idPrefix}-reason-input`}
            value={reason}
            onChange={(e) => {
              setReason(e.target.value);
              setErrorText(null);
            }}
            placeholder={t('payments.refund.reasonPlaceholder', {
              defaultValue: 'e.g. Partial SLA credit approved for client',
            })}
          />
        </FormField>

        <p className="text-xs text-[rgb(var(--color-text-500))]">
          {t('payments.refund.ledgerNotice', {
            defaultValue:
              'Original payment records are preserved. An offsetting refund entry is posted once AlgaPay confirms settlement.',
          })}
        </p>

      </Form>
    </Dialog>
  );
}

export default AlgaPayRefundDialog;
