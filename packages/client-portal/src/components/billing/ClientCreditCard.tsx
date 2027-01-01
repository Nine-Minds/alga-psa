'use client';

import React, { useEffect, useState } from 'react';
import { History, Wallet } from 'lucide-react';
import { Badge } from '@alga-psa/ui/components/Badge';
import { Button } from '@alga-psa/ui/components/Button';
import { Card } from '@alga-psa/ui/components/Card';
import { Dialog, DialogContent } from '@alga-psa/ui/components/Dialog';
import Pagination from '@alga-psa/ui/components/Pagination';
import { Skeleton } from '@alga-psa/ui/components/Skeleton';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import type {
  ClientCreditBalance,
  ClientCreditEventPage,
  ClientCreditOverview,
} from '@alga-psa/shared/billingClients/clientCreditProjection';
import ClientCreditEventList, { InvoiceRefs, type CreditFormatters } from './ClientCreditEventList';

const PAGE_SIZE = 10;

function Balance({
  balance,
  showProfileName,
  formatCurrency,
  formatDate,
}: CreditFormatters & { balance: ClientCreditBalance; showProfileName: boolean }) {
  const { t } = useTranslation('features/billing');
  const money = (amount: number) => formatCurrency(amount, balance.currencyCode);
  const heading = showProfileName && balance.billingProfileName
    ? `${balance.billingProfileName} · ${balance.currencyCode}`
    : balance.currencyCode;

  return (
    <div className="border-t border-border pt-block">
      <h4 className="text-sm font-medium">{heading}</h4>
      {balance.refundCredits.length > 0 && (
        <div className="mt-tile-head">
          <p className="text-xs font-medium text-foreground">
            {t('credits.client.refundCredit', 'Refund credit (never expires)')}
          </p>
          <p className="text-2xl font-semibold">{money(balance.refundAvailableMinor)}</p>
          {balance.refundHeldMinor > 0 && (
            <p className="text-sm text-muted-foreground">
              {t('credits.client.held', {
                amount: money(balance.refundHeldMinor),
                defaultValue: '{{amount}} on hold, not available to use right now',
              })}
            </p>
          )}
          <ul className="mt-fact space-y-fact">
            {balance.refundCredits.map((credit) => (
              <li key={credit.creditId} className="text-sm text-muted-foreground">
                <span className="flex justify-between gap-toolbar">
                  <span>{money(credit.remainingMinor)}</span>
                  {credit.held && <Badge variant="secondary">{t('credits.client.onHold', 'On hold')}</Badge>}
                </span>
                <InvoiceRefs label={t('credits.client.fromInvoice', 'From invoice')} refs={credit.sourceInvoices} />
                <InvoiceRefs
                  label={t('credits.client.creditNote', 'Credit note')}
                  refs={credit.creditNote ? [credit.creditNote] : []}
                />
              </li>
            ))}
          </ul>
        </div>
      )}
      {balance.ordinaryCredits.length > 0 && (
        <div className="mt-tile-head">
          <p className="text-xs font-medium text-foreground">
            {t('credits.availableCredit', 'Available credit')}
          </p>
          <p className="text-2xl font-semibold">{money(balance.ordinaryAvailableMinor)}</p>
          <ul className="mt-fact space-y-fact">
            {balance.ordinaryCredits.map((credit) => (
              <li key={credit.creditId} className="text-sm text-muted-foreground">
                <span className="flex flex-wrap items-center justify-between gap-toolbar">
                  <span className="min-w-0 grow basis-32 truncate">{credit.description || t('credits.credit', 'Credit')}</span>
                  <span className="inline-flex shrink-0 items-center gap-toolbar">
                    {money(credit.remainingMinor)}
                    {credit.expirationDate && (
                      <Badge variant="secondary">
                        {t('credits.expires', { date: formatDate(credit.expirationDate), defaultValue: 'Expires {{date}}' })}
                      </Badge>
                    )}
                  </span>
                </span>
                <InvoiceRefs label={t('credits.client.fromInvoice', 'From invoice')} refs={credit.sourceInvoices} />
                <InvoiceRefs
                  label={t('credits.client.creditNote', 'Credit note')}
                  refs={credit.creditNote ? [credit.creditNote] : []}
                />
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}

/** Read-only refund and credit card shown while `alga-pay` is on. */
export default function ClientCreditCard({ formatCurrency, formatDate }: CreditFormatters) {
  const { t } = useTranslation('features/billing');
  const [overview, setOverview] = useState<ClientCreditOverview | null>(null);
  const [unavailable, setUnavailable] = useState(false);
  const [isHistoryOpen, setIsHistoryOpen] = useState(false);
  const [page, setPage] = useState(1);
  const [history, setHistory] = useState<ClientCreditEventPage | null>(null);
  const [historyFailed, setHistoryFailed] = useState(false);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const { getClientRefundCreditOverview } = await import(
          '../../actions/client-portal-actions/clientCreditActions'
        );
        const result = await getClientRefundCreditOverview();
        if (cancelled) return;
        if ('balances' in result) setOverview(result);
        else setUnavailable(true);
      } catch (error) {
        console.error('Error loading credit overview:', error);
        if (!cancelled) setUnavailable(true);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    if (!isHistoryOpen) return;
    let cancelled = false;
    setHistory(null);
    setHistoryFailed(false);
    (async () => {
      try {
        const { getClientRefundCreditHistory } = await import(
          '../../actions/client-portal-actions/clientCreditActions'
        );
        const result = await getClientRefundCreditHistory({ page, pageSize: PAGE_SIZE });
        if (cancelled) return;
        if ('events' in result) setHistory(result);
        else setHistoryFailed(true);
      } catch (error) {
        console.error('Error loading refund and credit history:', error);
        if (!cancelled) setHistoryFailed(true);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [isHistoryOpen, page]);

  if (unavailable) return null;

  return (
    <Card id="client-credit-card" className="min-w-0 p-card">
      <div className="flex items-start justify-between">
        <h3 className="text-sm font-medium text-muted-foreground">
          {overview?.hasRefundRecords
            ? t('credits.client.title', 'Credit and refunds')
            : t('credits.credit', 'Credit')}
        </h3>
        <Wallet className="h-5 w-5 text-muted-foreground" aria-hidden="true" />
      </div>
      {!overview ? (
        <>
          <Skeleton className="mt-card-head h-control w-3/4" />
          <Skeleton className="mt-fact h-4 w-1/2" />
        </>
      ) : (
        <div className="mt-card-head space-y-block">
          <p className="text-sm text-muted-foreground">
            {overview.autoApplyEnabled
              ? t('credits.client.policyAutomatic', 'Credit is used automatically on eligible invoices.')
              : t('credits.client.policyStaff', "Your provider's staff apply your credit to invoices.")}
          </p>
          {overview.repaymentsDue.length > 0 && (
            <div id="client-credit-repayments-due" className="rounded-md bg-muted p-tile">
              <p className="text-sm font-medium">{t('credits.client.repaymentDue', 'New payment due')}</p>
              {overview.repaymentsDue.map((repayment) => (
                <div key={repayment.invoice.invoiceId} className="flex items-center justify-between gap-toolbar">
                  <InvoiceRefs label={t('credits.client.fromInvoice', 'From invoice')} refs={[repayment.invoice]} />
                  <span className="text-sm font-semibold">
                    {formatCurrency(repayment.amountDueMinor, repayment.currencyCode)}
                  </span>
                </div>
              ))}
            </div>
          )}
          {overview.balances.length === 0 ? (
            <p className="text-lg text-muted-foreground">{t('credits.client.none', 'No available credit')}</p>
          ) : (
            overview.balances.map((balance) => (
              <Balance
                key={`${balance.billingProfileId}:${balance.currencyCode}`}
                balance={balance}
                showProfileName={overview.showProfileNames}
                formatCurrency={formatCurrency}
                formatDate={formatDate}
              />
            ))
          )}
          <Button
            id="client-credit-view-history-button"
            className="w-full"
            variant="outline"
            onClick={() => {
              setPage(1);
              setIsHistoryOpen(true);
            }}
          >
            <History className="mr-toolbar h-4 w-4" aria-hidden="true" />
            {t('credits.history.viewHistory', 'View history')}
          </Button>
        </div>
      )}

      <Dialog
        isOpen={isHistoryOpen}
        onClose={() => setIsHistoryOpen(false)}
        title={t('credits.history.title', 'Credit history')}
        id="client-credit-history-dialog"
      >
        <DialogContent>
          <div aria-live="polite">
            {historyFailed ? (
              <p role="alert" className="py-empty text-sm text-muted-foreground">
                {t('credits.client.historyFailed', 'Credit history could not be loaded.')}
              </p>
            ) : !history ? (
              <Skeleton className="h-24 w-full" />
            ) : history.total === 0 ? (
              <p className="py-empty text-center text-sm text-muted-foreground">
                {t('credits.history.empty', 'No credit activity yet')}
              </p>
            ) : (
              <ClientCreditEventList
                events={history.events}
                showProfileNames={overview?.showProfileNames}
                formatCurrency={formatCurrency}
                formatDate={formatDate}
              />
            )}
          </div>
          {history && history.total > PAGE_SIZE && (
            <Pagination
              id="client-credit-history-pagination"
              totalItems={history.total}
              itemsPerPage={PAGE_SIZE}
              currentPage={page}
              onPageChange={setPage}
              showItemsPerPage={false}
            />
          )}
        </DialogContent>
      </Dialog>
    </Card>
  );
}
