'use client'

import React from 'react';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@alga-psa/ui/components/Card';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { useCurrencyFormat } from '@alga-psa/ui/lib';
import { ICreditTracking } from '@alga-psa/types';
import CreditExpirationBadge from '@alga-psa/ui/components/CreditExpirationBadge';
import { formatDateOnly } from '@alga-psa/core';
import { getCreditDetails } from '@alga-psa/billing/actions/creditActions';

interface CreditExpirationInfoProps {
  /** Minor units of the invoice currency. */
  creditApplied: number;
  invoiceId: string;
  currencyCode?: string;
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

const CreditExpirationInfo: React.FC<CreditExpirationInfoProps> = ({ creditApplied, invoiceId, currencyCode }) => {
  const { t } = useTranslation('msp/credits');
  const { money } = useCurrencyFormat();
  const [creditDetails, setCreditDetails] = React.useState<ICreditTracking[]>([]);
  const [loading, setLoading] = React.useState(true);
  const [error, setError] = React.useState<string | null>(null);

  React.useEffect(() => {
    const fetchCreditDetails = async () => {
      try {
        setLoading(true);
        
        // Get credit allocations for this invoice
        // In a real implementation, we would have a dedicated server action for this
        // For now, we'll use the existing getCreditDetails action and adapt it
        
        // This would be replaced with a proper server action like getInvoiceCreditAllocations
        const result = await fetch(`/api/invoices/${invoiceId}/credit-allocations`);
        
        if (!result.ok) {
          throw new Error('Failed to fetch credit allocations');
        }
        
        const allocations = await result.json();
        
        // Fetch details for each credit
        const creditDetailsPromises = allocations.map(async (allocation: { credit_id: string, amount: number }) => {
          const creditDetail = await getCreditDetails(allocation.credit_id);
          const returnedError = getReturnedActionError(creditDetail);
          if (returnedError) {
            throw new Error(returnedError);
          }
          return creditDetail.credit;
        });
        
        const fetchedCreditDetails = await Promise.all(creditDetailsPromises);
        setCreditDetails(fetchedCreditDetails);
        setLoading(false);
      } catch (error) {
        console.error('Error fetching credit details:', error);
        setError(t('expiration.failedToLoad', { defaultValue: 'Failed to load credit details' }));
        setLoading(false);
      }
    };
    
    if (creditApplied > 0) {
      fetchCreditDetails();
    } else {
      setCreditDetails([]);
      setLoading(false);
    }
  }, [creditApplied, invoiceId]);

  if (creditApplied <= 0) {
    return null;
  }

  return (
    <Card className="mt-block">
      <CardHeader>
        <CardTitle>{t('expiration.appliedCredits', { defaultValue: 'Applied credits' })}</CardTitle>
        <CardDescription>
          {t('expiration.creditsAppliedToInvoice', {
            amount: money(creditApplied, currencyCode),
            defaultValue: 'Credits applied to this invoice: {{amount}}',
          })}
        </CardDescription>
      </CardHeader>
      <CardContent>
        {loading ? (
          <div className="animate-pulse space-y-head">
            <div className="h-4 bg-[rgb(var(--color-border-200))] rounded w-3/4"></div>
            <div className="h-4 bg-[rgb(var(--color-border-200))] rounded w-1/2"></div>
          </div>
        ) : error ? (
          <div className="text-red-500">{error}</div>
        ) : creditDetails.length === 0 ? (
          <div className="text-muted-foreground">
            {t('expiration.noDetails', { defaultValue: 'No credit details available' })}
          </div>
        ) : (
          <div className="space-y-block">
            {creditDetails.map((credit) => (
              <div key={credit.credit_id} className="border p-tile rounded-md">
                <div className="flex justify-between mb-fact">
                  <span className="font-medium">
                    {t('expiration.creditAmount', { defaultValue: 'Credit amount:' })}
                  </span>
                  <span>{money(credit.amount, credit.currency_code || currencyCode)}</span>
                </div>
                <div className="flex justify-between mb-fact">
                  <span className="font-medium">
                    {t('expiration.created', { defaultValue: 'Created:' })}
                  </span>
                  <span>{new Date(credit.created_at).toLocaleDateString()}</span>
                </div>
                <div className="flex justify-between items-center">
                  <span className="font-medium">
                    {t('expiration.expiration', { defaultValue: 'Expiration:' })}
                  </span>
                  <div className="flex items-center">
                    {credit.expiration_date
                      ? (
                        <>
                          <span className="mr-toolbar">
                            {new Date(credit.expiration_date).toLocaleDateString()}
                          </span>
                          <CreditExpirationBadge
                            expirationDate={credit.expiration_date}
                            isExpired={credit.is_expired}
                            size="sm"
                          />
                        </>
                      )
                      : <span>{t('expiration.never', { defaultValue: 'Never' })}</span>
                    }
                  </div>
                </div>
              </div>
            ))}
            <div className="mt-head text-sm text-muted-foreground">
              {t('expiration.creditOrderNote', {
                defaultValue: 'Credits are applied in order of expiration date (oldest first)',
              })}
            </div>
          </div>
        )}
      </CardContent>
    </Card>
  );
};

export default CreditExpirationInfo;
