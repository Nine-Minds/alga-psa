'use client'

import React, { useState, useEffect } from 'react';
import { Form } from '@alga-psa/ui/components/Form';
import { FormActions } from '@alga-psa/ui/components/FormActions';
import { Dialog } from '@alga-psa/ui/components/Dialog';
import { Button } from '@alga-psa/ui/components/Button';
import { NumericInput } from '@alga-psa/ui/components/NumericInput';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { useCurrencyFormat } from '@alga-psa/ui/lib';
import { type ColumnDefinition, ICreditTracking } from '@alga-psa/types';
import CreditExpirationBadge from '@alga-psa/ui/components/CreditExpirationBadge';
import { formatDateOnly } from '@alga-psa/core';
import { listClientCredits, applyCreditToInvoice, getResolvedCreditDrawdownPolicy } from '@alga-psa/billing/actions/creditActions';
import { DataTable } from '@alga-psa/ui/components/DataTable';
import { FormField } from '@alga-psa/ui/components/FormField';

interface CreditApplicationUIProps {
  title: string;
  clientId: string;
  invoiceId?: string;
  /** Minor units of the invoice currency. */
  invoiceAmount?: number;
  currencyCode?: string;
  onApplyCredit: (creditId: string, amount: number) => Promise<void>;
  onCancel: () => void;
}

function getReturnedActionError(value: unknown): string | null {
  if (typeof value !== 'object' || value === null) {
    return null;
  }
  const candidate = value as { actionError?: unknown; permissionError?: unknown };
  return typeof candidate.permissionError === 'string'
    ? candidate.permissionError
    : typeof candidate.actionError === 'string'
      ? candidate.actionError
      : null;
}

function wholeMinorUnits(amount: number | string): number {
  const whole = Math.floor(Number(amount));
  return Number.isSafeInteger(whole) && whole > 0 ? whole : 0;
}

const CreditApplicationUI: React.FC<CreditApplicationUIProps> = ({
  title,
  clientId,
  invoiceId,
  invoiceAmount = 0,
  currencyCode,
  onApplyCredit,
  onCancel
}) => {
  const { t } = useTranslation('msp/credits');
  const { money } = useCurrencyFormat();
  const failedToLoadCredits = t('application.failedToLoadCredits', { defaultValue: 'Failed to load available credits' });
  const [availableCredits, setAvailableCredits] = useState<ICreditTracking[]>([]);
  const [selectedCreditId, setSelectedCreditId] = useState<string>('');
  // In minor units; undefined while the field is empty.
  const [enteredAmount, setApplicationAmount] = useState<number | undefined>();
  const applicationAmount = enteredAmount ?? 0;
  const [loading, setLoading] = useState<boolean>(true);
  const [applying, setApplying] = useState<boolean>(false);
  const [error, setError] = useState<string | null>(null);
  const [page, setPage] = useState<number>(1);
  const [pageSize, setPageSize] = useState<number>(10);
  const [remainingInvoiceAmount, setRemainingInvoiceAmount] = useState<number>();
  const [spendableTotal, setSpendableTotal] = useState<number>();
  const [totalCredits, setTotalCredits] = useState<number>(0);
  const [creditOrder, setCreditOrder] = useState<'expiration_first' | 'oldest_first' | 'newest_first'>('expiration_first');

  // Surface the resolved draw-down order so the note reflects the real policy
  // rather than a hardcoded "expiration date (oldest first)" claim.
  useEffect(() => {
    const fetchOrder = async () => {
      try {
        const result = await getResolvedCreditDrawdownPolicy(clientId);
        const returnedError = getReturnedActionError(result);
        if (returnedError || !('applicationOrder' in result)) {
          return;
        }
        setCreditOrder(result.applicationOrder);
      } catch (error) {
        console.error('Error fetching credit order policy:', error);
      }
    };

    fetchOrder();
  }, [clientId]);

  const protectedListing = spendableTotal !== undefined;
  // Ordinary selection has historically refreshed the page; protected pages
  // carry their own eligible total and select from the current server snapshot.
  const ordinarySelection = protectedListing ? '' : selectedCreditId;
  useEffect(() => {
    let cancelled = false;

    const fetchCredits = async () => {
      setLoading(true);
      let clampingPage = false;
      try {
        const result = await listClientCredits(clientId, false, page, pageSize, undefined, invoiceId, true);
        if (cancelled) return;

        if (!('credits' in result)) {
          setError(getReturnedActionError(result));
          setAvailableCredits([]);
          setTotalCredits(0);
          return;
        }

        setTotalCredits(result.total);
        setSpendableTotal(result.spendableTotal);
        setRemainingInvoiceAmount(result.remainingInvoiceAmount);

        if (result.spendableTotal !== undefined) {
          setError(null);
          if (result.total > 0 && page > result.totalPages) {
            clampingPage = true;
            setPage(result.totalPages);
            return;
          }
          // PostgreSQL returns NUMERIC tracking amounts as strings.
          const credits = result.credits.filter(credit => wholeMinorUnits(credit.remaining_amount) > 0);
          setAvailableCredits(credits);
          const firstCredit = credits[0];
          setSelectedCreditId(firstCredit?.credit_id ?? '');
          setApplicationAmount(Math.min(
            wholeMinorUnits(firstCredit?.remaining_amount ?? 0),
            wholeMinorUnits(result.remainingInvoiceAmount ?? invoiceAmount),
          ));
        } else {
          setAvailableCredits(result.credits);
          const firstCredit = result.credits[0];
          if (firstCredit && invoiceAmount > 0 && !ordinarySelection) {
            setSelectedCreditId(firstCredit.credit_id);
            setApplicationAmount(Math.min(invoiceAmount, firstCredit.remaining_amount));
          }
        }
      } catch (error) {
        if (cancelled) return;
        console.error('Error fetching credits:', error);
        setError(failedToLoadCredits);
      } finally {
        if (!cancelled && !clampingPage) setLoading(false);
      }
    };

    fetchCredits();
    return () => { cancelled = true; };
  }, [clientId, invoiceId, invoiceAmount, page, pageSize, ordinarySelection, failedToLoadCredits]);

  const invoiceLimit = protectedListing ? wholeMinorUnits(remainingInvoiceAmount ?? invoiceAmount) : invoiceAmount;
  const selectedCredit = availableCredits.find(credit => credit.credit_id === selectedCreditId);
  const protectedMaxAmount = Math.min(invoiceLimit, wholeMinorUnits(selectedCredit?.remaining_amount ?? 0));
  const maxAmount = protectedListing
    ? protectedMaxAmount
    : Math.min(invoiceAmount || Infinity, selectedCredit?.remaining_amount ?? Infinity);
  const submitting = React.useRef(false);
  const unavailable = availableCredits.length === 0 || (protectedListing && (loading || invoiceLimit === 0));
  const selectionMissing = protectedListing ? !selectedCredit : !selectedCreditId;
  const validAmount = applicationAmount > 0 && (!protectedListing ||
    (Number.isSafeInteger(applicationAmount) && applicationAmount <= protectedMaxAmount));
  const selectionMessage = t('application.selectCreditError', { defaultValue: 'Please select a credit and enter a valid amount' });

  const handleCreditSelection = (credit: ICreditTracking) => {
    setSelectedCreditId(credit.credit_id);
    setApplicationAmount(protectedListing
      ? Math.min(invoiceLimit, wholeMinorUnits(credit.remaining_amount))
      : Math.min(invoiceAmount || credit.remaining_amount, credit.remaining_amount));
  };

  const handleApplyCredit = async () => {
    if (submitting.current || unavailable || selectionMissing || !validAmount) return;
    submitting.current = true;
    setApplying(true);
    setError(null);
    
    try {
      if (invoiceId) {
        // If we have an invoiceId, use the server action directly
        const result = await applyCreditToInvoice(clientId, invoiceId, applicationAmount);
        const returnedError = getReturnedActionError(result);
        if (returnedError) {
          setError(returnedError);
          return;
        }
        // Call the parent callback to handle UI updates
        await onApplyCredit(selectedCreditId, applicationAmount);
      } else {
        // Otherwise use the callback provided by the parent
        await onApplyCredit(selectedCreditId, applicationAmount);
      }
    } catch (err) {
      console.error('Error applying credit:', err);
      setError(t('application.failedToApply', { defaultValue: 'Failed to apply credit' }));
    } finally {
      submitting.current = false;
      setApplying(false);
    }
  };

  // Define columns for the DataTable
  const columns: ColumnDefinition<ICreditTracking>[] = [
    {
      title: t('columns.amountAvailable', { defaultValue: 'Amount available' }),
      dataIndex: 'remaining_amount',
      kind: 'number',
      render: (value: number, record: ICreditTracking) =>
        money(protectedListing ? wholeMinorUnits(value) : value, record.currency_code || currencyCode)
    },
    {
      title: t('columns.created', { defaultValue: 'Created' }),
      dataIndex: 'created_at',
      kind: 'date',
      keep: 2,
      render: (value: string) => formatDateOnly(new Date(value))
    },
    {
      title: t('columns.expiration', { defaultValue: 'Expiration' }),
      dataIndex: 'expiration_date',
      kind: 'status',
      keep: 1,
      render: (value: string | undefined, record: ICreditTracking) => (
        <div className="flex items-center">
          {value ? (
            <>
              <span className="mr-toolbar">{formatDateOnly(new Date(value))}</span>
              <CreditExpirationBadge
                expirationDate={value}
                isExpired={record.is_expired}
                size="sm"
              />
            </>
          ) : (
            <span>{t('expiration.never', { defaultValue: 'Never' })}</span>
          )}
        </div>
      )
    },
    {
      title: t('columns.select', { defaultValue: 'Select' }),
      dataIndex: 'credit_id',
      kind: 'actions' as const,
      keep: 'always' as const,
      render: (value: string, record: ICreditTracking) => (
        <Button
          id={`select-credit-${value}`}
          variant={selectedCreditId === value ? "default" : "outline"}
          size="sm"
          onClick={() => handleCreditSelection(record)}
          disabled={protectedListing && (loading || applying || invoiceLimit === 0)}
        >
          {selectedCreditId === value
            ? t('actions.selected', { defaultValue: 'Selected' })
            : t('actions.select', { defaultValue: 'Select' })}
        </Button>
      )
    }
  ];

  return (
    <Dialog
      id="apply-credit-dialog"
      isOpen
      onClose={onCancel}
      title={title}
      footer={
        <FormActions
          id="credit-application"
          form="credit-application-form"
          mode="create"
          cancelId="cancel-credit-application"
          saveId="apply-credit-button"
          onCancel={onCancel}
          saveLabel={t('actions.applyCredit', { defaultValue: 'Apply credit' })}
          isSaving={applying}
          saveDisabled={unavailable}
        />
      }
    >
      <Form id="credit-application-form" onSubmit={handleApplyCredit} error={error}>
        <p className="text-sm text-muted-foreground">
          {invoiceId
            ? t('application.applyToInvoice', { defaultValue: 'Apply available credits to this invoice' })
            : t('application.applyToBalance', { defaultValue: 'Apply credits to reduce customer balance' })}
        </p>

        {loading && availableCredits.length === 0 ? (
          <div className="animate-pulse space-y-head">
            <div className="h-4 bg-[rgb(var(--color-border-200))] rounded w-3/4"></div>
            <div className="h-4 bg-[rgb(var(--color-border-200))] rounded w-1/2"></div>
          </div>
        ) : error && !availableCredits.length ? null : (protectedListing ? totalCredits === 0 : availableCredits.length === 0) ? (
          <div className="text-muted-foreground">
            {t('application.noCreditsAvailable', { defaultValue: 'No credits available for this client' })}
          </div>
        ) : (
          <div className="space-y-field">
            <div className="flex justify-between text-sm">
              <span className="font-medium">
                {t('application.totalAvailableCredit', { defaultValue: 'Total available credit:' })}
              </span>
              <span>{money(spendableTotal ?? availableCredits.reduce((sum, credit) => sum + credit.remaining_amount, 0),
                currencyCode || availableCredits[0]?.currency_code)}</span>
            </div>

            {invoiceAmount > 0 && (
              <div className="flex justify-between text-sm">
                <span className="font-medium">
                  {t('application.invoiceAmount', { defaultValue: 'Invoice amount:' })}
                </span>
                <span>{money(invoiceAmount, currencyCode)}</span>
              </div>
            )}

            <FormField
              label={t('application.selectCreditToApply', { defaultValue: 'Select credit to apply' })}
              required
              error={selectionMissing ? selectionMessage : null}
            >
              {/* Pagination uses untyped buttons. Changing a page must never apply credit. */}
              <div onClick={(event) => {
                if (event.target instanceof Element && event.target.closest('button:not([type])')) {
                  event.preventDefault();
                }
              }}>
                <DataTable
                  id="credit-application-table"
                  data={availableCredits}
                  columns={columns}
                  pagination={true}
                  onPageChange={setPage}
                  onItemsPerPageChange={(nextPageSize) => { setPageSize(nextPageSize); setPage(1); }}
                  currentPage={page}
                  totalItems={totalCredits}
                  pageSize={pageSize}
                />
              </div>
            </FormField>

            <FormField
              label={t('application.amountToApply', { defaultValue: 'Amount to apply' })}
              required
              error={!selectionMissing && !validAmount ? selectionMessage : null}
              help={creditOrder === 'oldest_first'
                ? t('application.creditOrderNoteOldestFirst', {
                  defaultValue: 'Credits are applied in order of creation date (oldest first)',
                })
                : creditOrder === 'newest_first'
                  ? t('application.creditOrderNoteNewestFirst', {
                    defaultValue: 'Credits are applied in order of creation date (newest first)',
                  })
                  : t('application.creditOrderNoteExpirationFirst', {
                    defaultValue: 'Credits are applied in order of expiration date (soonest first)',
                  })}
            >
              <NumericInput
                id="amount-input"
                disabled={protectedListing ? loading || applying || protectedMaxAmount === 0 : !selectedCreditId}
                maxDecimals={protectedListing ? 0 : 2}
                max={maxAmount}
                value={enteredAmount}
                onChange={setApplicationAmount}
              />
            </FormField>
          </div>
        )}
      </Form>
    </Dialog>
  );
};

export default CreditApplicationUI;
