'use client';

import React from 'react';
import Link from 'next/link';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import type {
  ClientCreditEvent,
  ClientInvoiceRef,
  ClientPaymentMethodKind,
} from '@alga-psa/shared/billingClients/clientCreditProjection';

export interface CreditFormatters {
  formatCurrency: (amount: number, currencyCode?: string) => string;
  formatDate: (date: string | { toString(): string } | undefined | null) => string;
}

type TranslateFn = ReturnType<typeof useTranslation>['t'];

function methodName(t: TranslateFn, method: ClientPaymentMethodKind | null): string {
  if (method === 'card') return t('credits.client.method.card', 'original card');
  if (method === 'bank_account') return t('credits.client.method.bankAccount', 'original bank account');
  return t('credits.client.method.original', 'original payment method');
}

function eventLabel(t: TranslateFn, event: ClientCreditEvent): string {
  const method = methodName(t, event.method);
  switch (event.kind) {
    case 'cash_returned':
      return t('credits.client.event.cashReturned', { method, defaultValue: 'Returned to the {{method}}' });
    case 'repayment':
      return t('credits.client.event.repayment', { method, defaultValue: 'Repayment: returned to the {{method}}' });
    case 'cash_in_progress':
      return t('credits.client.event.cashInProgress', { method, defaultValue: 'Refund to the {{method}} in progress' });
    case 'cash_not_completed':
      return t('credits.client.event.cashNotCompleted', { method, defaultValue: 'Refund to the {{method}} not completed' });
    case 'credit_issued':
      return event.nonExpiringMinor > 0
        ? t('credits.client.event.refundCreditIssued', 'Refund credit issued')
        : t('credits.client.event.creditIssued', 'Credit issued');
    case 'credit_applied':
      return t('credits.client.event.creditApplied', 'Credit used');
    case 'credit_restored':
      return t('credits.client.event.creditRestored', 'Credit restored');
    case 'credit_expired':
      return t('credits.history.expired', 'Expired');
    case 'credit_transferred':
      return t('credits.history.transferred', 'Transferred');
    default:
      return t('credits.history.adjusted', 'Adjusted');
  }
}

/** "Label: #A, #B" with a portal link on each invoice the contact may open. */
export function InvoiceRefs({ label, refs }: { label: string; refs: ClientInvoiceRef[] }) {
  if (!refs.length) return null;
  return (
    <p className="text-xs text-muted-foreground">
      {label}{' '}
      {refs.map((ref, index) => (
        <React.Fragment key={ref.invoiceId}>
          {index > 0 && ', '}
          <Link href={ref.href} className="underline">{ref.invoiceNumber}</Link>
        </React.Fragment>
      ))}
    </p>
  );
}

export default function ClientCreditEventList({
  events,
  showProfileNames = false,
  formatCurrency,
  formatDate,
}: CreditFormatters & { events: ClientCreditEvent[]; showProfileNames?: boolean }) {
  const { t } = useTranslation('features/billing');

  return (
    <ul className="divide-y divide-border">
      {events.map((event) => {
        const money = (amount: number) => formatCurrency(amount, event.currencyCode);
        const usedOrRestored = event.kind === 'credit_applied' || event.kind === 'credit_restored';
        return (
          <li key={event.eventId} className="flex items-start justify-between gap-block py-list-row">
            <div className="min-w-0 flex-1">
              <p className="text-sm font-medium text-foreground">{eventLabel(t, event)}</p>
              <p className="text-xs text-muted-foreground">
                {formatDate(event.occurredAt)}
                {showProfileNames && event.billingProfileName ? ` · ${event.billingProfileName}` : ''}
              </p>
              {event.description && <p className="text-xs text-muted-foreground">{event.description}</p>}
              <InvoiceRefs
                label={t('credits.client.fromInvoice', 'From invoice')}
                refs={event.sourceInvoices}
              />
              <InvoiceRefs
                label={event.kind === 'credit_restored'
                  ? t('credits.client.restoredFromInvoice', 'Restored from invoice')
                  : t('credits.client.usedOnInvoice', 'Used on invoice')}
                refs={usedOrRestored && event.invoice ? [event.invoice] : []}
              />
              <InvoiceRefs
                label={t('credits.client.creditNote', 'Credit note')}
                refs={event.creditNote ? [event.creditNote] : []}
              />
              {event.nonExpiringMinor > 0 && (
                <p className="text-xs text-muted-foreground">
                  {usedOrRestored
                    ? t('credits.client.includesNeverExpires', {
                        amount: money(event.nonExpiringMinor),
                        defaultValue: 'Includes {{amount}} of credit that never expires',
                      })
                    : t('credits.client.neverExpires', 'Never expires')}
                </p>
              )}
              {event.remainingMinor != null && (
                <p className="text-xs text-muted-foreground">
                  {event.held
                    ? t('credits.client.remainingHeld', {
                        amount: money(event.remainingMinor),
                        defaultValue: '{{amount}} remaining, on hold',
                      })
                    : t('credits.client.remaining', {
                        amount: money(event.remainingMinor),
                        defaultValue: '{{amount}} remaining',
                      })}
                </p>
              )}
              {event.amountDueMinor != null && (
                <p className="text-sm font-medium text-foreground">
                  {t('credits.client.amountDue', {
                    amount: money(event.amountDueMinor),
                    defaultValue: 'Amount now due: {{amount}}',
                  })}
                </p>
              )}
              {event.clientSafeText && <p className="mt-fact text-sm text-foreground">{event.clientSafeText}</p>}
            </div>
            {event.amountMinor != null && (
              <p className="shrink-0 text-sm font-semibold">{money(event.amountMinor)}</p>
            )}
          </li>
        );
      })}
    </ul>
  );
}
