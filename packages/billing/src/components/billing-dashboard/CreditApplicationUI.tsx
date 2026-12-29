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

function wholeMinorUnits(amount: number | string): number {
  const whole = Math.floor(Number(amount));
  return Number.isSafeInteger(whole) && whole > 0 ? whole : 0;
}

const CreditApplicationUI: React.FC<CreditApplicationUIProps> = ({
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
  const [applicationAmount, setApplicationAmount] = useState<number>(0);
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
  const canApply = protectedListing
    ? !loading && Boolean(selectedCredit) && Number.isSafeInteger(applicationAmount) &&
      applicationAmount > 0 && applicationAmount <= protectedMaxAmount
    : Boolean(selectedCreditId) && applicationAmount > 0;

  const handleCreditSelection = (credit: ICreditTracking) => {
    setSelectedCreditId(credit.credit_id);
    setApplicationAmount(protectedListing
      ? Math.min(invoiceLimit, wholeMinorUnits(credit.remaining_amount))
      : Math.min(invoiceAmount || credit.remaining_amount, credit.remaining_amount));
  };

  const handleAmountChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    if (protectedListing) {
      const value = e.target.valueAsNumber;
      setApplicationAmount(Number.isSafeInteger(value) && value > 0 ? Math.min(value, protectedMaxAmount) : 0);
      return;
    }

    const value = parseFloat(e.target.value);
    if (isNaN(value)) {
      setApplicationAmount(0);
    } else if (selectedCredit) {
      const maxAmount = invoiceAmount
        ? Math.min(invoiceAmount, selectedCredit.remaining_amount)
        : selectedCredit.remaining_amount;
      setApplicationAmount(Math.min(value, maxAmount));
    }
  };

  const handleApplyCredit = async () => {
    if (protectedListing && (!canApply || applying)) return;
    if (!selectedCreditId || applicationAmount <= 0) {
      setError(t('application.selectCreditError', { defaultValue: 'Please select a credit and enter a valid amount' }));
      return;
    }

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
      title: t('columns.amountAvailable', { defaultValue: 'Amount available' }),
      dataIndex: 'remaining_amount',
      render: (value: number, record: ICreditTracking) =>
        money(protectedListing ? wholeMinorUnits(value) : value, record.currency_code || currencyCode)
    },
    {
      title: t('columns.created', { defaultValue: 'Created' }),
      dataIndex: 'created_at',
      keep: 2,
      render: (value: string) => formatDateOnly(new Date(value))
    },
    {
      title: t('columns.expiration', { defaultValue: 'Expiration' }),
      dataIndex: 'expiration_date',
      keep: 1,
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
    <Card className="w-full max-w-lg">
      <CardHeader>
        <CardTitle>{t('application.title', { defaultValue: 'Apply credit' })}</CardTitle>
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
        ) : (protectedListing ? totalCredits === 0 : availableCredits.length === 0) ? (
          <div className="text-muted-foreground">
            {t('application.noCreditsAvailable', { defaultValue: 'No credits available for this client' })}
          </div>
        ) : (
          <div className="space-y-4">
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
            
            <div className="space-y-2">
              <Label htmlFor="credit-select">
                {t('application.selectCreditToApply', { defaultValue: 'Select credit to apply' })}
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
                {t('application.amountToApply', { defaultValue: 'Amount to apply' })}
              </Label>
              <Input
                id="amount-input"
                type="number"
                min={protectedListing ? 1 : 0}
                max={protectedListing ? protectedMaxAmount : undefined}
                step={protectedListing ? 1 : 0.01}
                value={applicationAmount}
                onChange={handleAmountChange}
                disabled={protectedListing ? loading || applying || protectedMaxAmount === 0 : !selectedCreditId}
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
            : t('actions.applyCredit', { defaultValue: 'Apply credit' })}
        </Button>
      </CardFooter>
    </Card>
  );
};

export default CreditApplicationUI;
