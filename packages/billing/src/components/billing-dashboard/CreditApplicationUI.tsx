'use client'

import React, { useState, useEffect } from 'react';
import { Card, CardContent, CardDescription, CardFooter, CardHeader, CardTitle } from '@alga-psa/ui/components/Card';
import { Button } from '@alga-psa/ui/components/Button';
import { Label } from '@alga-psa/ui/components/Label';
import { Input } from '@alga-psa/ui/components/Input';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { useCurrencyFormat } from '@alga-psa/ui/lib';
import { ICreditTracking } from '@alga-psa/types';
import CreditExpirationBadge from '@alga-psa/ui/components/CreditExpirationBadge';
import { formatDateOnly } from '@alga-psa/core';
import { listClientCredits, applyCreditToInvoice, getResolvedCreditDrawdownPolicy } from '@alga-psa/billing/actions/creditActions';
import { DataTable } from '@alga-psa/ui/components/DataTable';

interface CreditApplicationUIProps {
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

type SpendableCredit = ICreditTracking & { spendableAmount: number };

function wholeMinorUnits(amount: number | string): number {
  const whole = Math.floor(Number(amount));
  return Number.isSafeInteger(whole) && whole > 0 ? whole : 0;
}

const CreditApplicationUI: React.FC<CreditApplicationUIProps> = ({
  clientId,
  invoiceId,
  invoiceAmount,
  currencyCode,
  onApplyCredit,
  onCancel
}) => {
  const { t } = useTranslation('msp/credits');
  const { money } = useCurrencyFormat();
  const failedToLoadCredits = t('application.failedToLoadCredits', { defaultValue: 'Failed to load available credits' });
  const [availableCredits, setAvailableCredits] = useState<SpendableCredit[]>([]);
  const [selectedCreditId, setSelectedCreditId] = useState<string>('');
  const [applicationAmount, setApplicationAmount] = useState<number>(0);
  const [loading, setLoading] = useState<boolean>(true);
  const [applying, setApplying] = useState<boolean>(false);
  const [error, setError] = useState<string | null>(null);
  const [page, setPage] = useState<number>(1);
  const [pageSize, setPageSize] = useState<number>(10);
  const [remainingInvoiceAmount, setRemainingInvoiceAmount] = useState<number>();
  const [totalAvailableCredit, setTotalAvailableCredit] = useState(0);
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

  useEffect(() => {
    let cancelled = false;

    const fetchCredits = async () => {
      setLoading(true);
      setError(null);
      setSelectedCreditId('');
      setApplicationAmount(0);
      let clampingPage = false;
      try {
        const result = await listClientCredits(clientId, false, page, pageSize, undefined, invoiceId, true);
        if (cancelled) return;

        if (!('credits' in result)) {
          setError(getReturnedActionError(result));
          setAvailableCredits([]);
          setTotalCredits(0);
          setTotalAvailableCredit(0);
          return;
        }

        setTotalCredits(result.total);
        setTotalAvailableCredit(result.spendableTotal ?? 0);
        setRemainingInvoiceAmount(result.remainingInvoiceAmount);
        if (result.total > 0 && page > result.totalPages) {
          clampingPage = true;
          setPage(result.totalPages);
          return;
        }

        // PostgreSQL returns NUMERIC tracking amounts as strings. Ordinary
        // fractions stay on their own rows and cannot fund a whole-unit draw.
        const spendableCredits = result.credits
          .map(credit => ({ ...credit, spendableAmount: wholeMinorUnits(credit.remaining_amount) }))
          .filter(credit => credit.spendableAmount > 0);
        setAvailableCredits(spendableCredits);

        const firstCredit = spendableCredits[0];
        const headroom = result.remainingInvoiceAmount ?? invoiceAmount;
        const limit = headroom === undefined ? Infinity : wholeMinorUnits(headroom);
        setSelectedCreditId(firstCredit?.credit_id ?? '');
        setApplicationAmount(Math.min(firstCredit?.spendableAmount ?? 0, limit));
      } catch (error) {
        if (cancelled) return;
        console.error('Error fetching credits:', error);
        setAvailableCredits([]);
        setTotalCredits(0);
        setTotalAvailableCredit(0);
        setError(failedToLoadCredits);
      } finally {
        if (!cancelled && !clampingPage) setLoading(false);
      }
    };

    fetchCredits();
    return () => { cancelled = true; };
  }, [clientId, invoiceId, invoiceAmount, page, pageSize, failedToLoadCredits]);

  const headroom = remainingInvoiceAmount ?? invoiceAmount;
  const invoiceLimit = headroom === undefined ? Infinity : wholeMinorUnits(headroom);
  const selectedCredit = availableCredits.find(credit => credit.credit_id === selectedCreditId);
  const maxAmount = Math.min(invoiceLimit, selectedCredit?.spendableAmount ?? 0);
  const canApply = !loading && Boolean(selectedCredit) &&
    Number.isSafeInteger(applicationAmount) && applicationAmount > 0 && applicationAmount <= maxAmount;

  const handleCreditSelection = (credit: SpendableCredit) => {
    setSelectedCreditId(credit.credit_id);
    setApplicationAmount(Math.min(invoiceLimit, credit.spendableAmount));
  };

  const handleAmountChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const value = e.target.valueAsNumber;
    setApplicationAmount(Number.isSafeInteger(value) && value > 0 ? Math.min(value, maxAmount) : 0);
  };

  const handleApplyCredit = async () => {
    if (!canApply || applying) return;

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
      setApplying(false);
    }
  };

  // Define columns for the DataTable
  const columns = [
    {
      title: t('columns.amountAvailable', { defaultValue: 'Amount Available' }),
      dataIndex: 'spendableAmount',
      render: (value: number, record: SpendableCredit) => money(value, record.currency_code || currencyCode)
    },
    {
      title: t('columns.created', { defaultValue: 'Created' }),
      dataIndex: 'created_at',
      render: (value: string) => formatDateOnly(new Date(value))
    },
    {
      title: t('columns.expiration', { defaultValue: 'Expiration' }),
      dataIndex: 'expiration_date',
      render: (value: string | undefined, record: ICreditTracking) => (
        <div className="flex items-center">
          {value ? (
            <>
              <span className="mr-2">{formatDateOnly(new Date(value))}</span>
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
      render: (value: string, record: SpendableCredit) => (
        <Button
          id={`select-credit-${value}`}
          variant={selectedCreditId === value ? "default" : "outline"}
          size="sm"
          onClick={() => handleCreditSelection(record)}
          disabled={loading || applying || invoiceLimit === 0}
        >
          {selectedCreditId === value
            ? t('actions.selected', { defaultValue: 'Selected' })
            : t('actions.select', { defaultValue: 'Select' })}
        </Button>
      )
    }
  ];

  return (
    <Card className="w-full max-w-lg">
      <CardHeader>
        <CardTitle>{t('application.title', { defaultValue: 'Apply Credit' })}</CardTitle>
        <CardDescription>
          {invoiceId
            ? t('application.applyToInvoice', { defaultValue: 'Apply available credits to this invoice' })
            : t('application.applyToBalance', { defaultValue: 'Apply credits to reduce customer balance' })}
        </CardDescription>
      </CardHeader>
      
      <CardContent>
        {loading && availableCredits.length === 0 ? (
          <div className="animate-pulse space-y-2">
            <div className="h-4 bg-[rgb(var(--color-border-200))] rounded w-3/4"></div>
            <div className="h-4 bg-[rgb(var(--color-border-200))] rounded w-1/2"></div>
          </div>
        ) : error ? (
          <div className="text-red-500">{error}</div>
        ) : totalCredits === 0 ? (
          <div className="text-muted-foreground">
            {t('application.noCreditsAvailable', { defaultValue: 'No credits available for this client' })}
          </div>
        ) : (
          <div className="space-y-4">
            <div className="flex justify-between text-sm">
              <span className="font-medium">
                {t('application.totalAvailableCredit', { defaultValue: 'Total Available Credit:' })}
              </span>
              <span>{money(totalAvailableCredit, currencyCode || availableCredits[0]?.currency_code)}</span>
            </div>
            
            {headroom !== undefined && invoiceLimit > 0 && (
              <div className="flex justify-between text-sm">
                <span className="font-medium">
                  {t('application.invoiceAmount', { defaultValue: 'Invoice Amount:' })}
                </span>
                <span>{money(invoiceLimit, currencyCode)}</span>
              </div>
            )}
            
            <div className="space-y-2">
              <Label htmlFor="credit-select">
                {t('application.selectCreditToApply', { defaultValue: 'Select Credit to Apply' })}
              </Label>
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
            
            <div className="space-y-2">
              <Label htmlFor="amount-input">
                {t('application.amountToApply', { defaultValue: 'Amount to Apply' })}
              </Label>
              <Input
                id="amount-input"
                type="number"
                min={1}
                max={maxAmount}
                step={1}
                value={applicationAmount}
                onChange={handleAmountChange}
                disabled={loading || applying || maxAmount === 0}
                className="w-full"
              />
              <p className="text-xs text-muted-foreground">
                {creditOrder === 'oldest_first'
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
              </p>
            </div>
          </div>
        )}
      </CardContent>
      
      <CardFooter className="flex justify-between">
        <Button
          id="cancel-credit-application"
          type="button"
          variant="secondary"
          onClick={onCancel}
          disabled={applying}
        >
          {t('actions.cancel', { defaultValue: 'Cancel' })}
        </Button>
        <Button
          id="apply-credit-button"
          type="button"
          onClick={handleApplyCredit}
          disabled={applying || !canApply}
        >
          {applying
            ? t('actions.applying', { defaultValue: 'Applying...' })
            : t('actions.applyCredit', { defaultValue: 'Apply Credit' })}
        </Button>
      </CardFooter>
    </Card>
  );
};

export default CreditApplicationUI;
