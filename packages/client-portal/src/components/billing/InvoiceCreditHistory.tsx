'use client';

import React, { useEffect, useState } from 'react';
import Pagination from '@alga-psa/ui/components/Pagination';
import { useFeatureFlag } from '@alga-psa/ui/hooks/useFeatureFlag';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import type { ClientCreditEventPage } from '@alga-psa/shared/billingClients/clientCreditProjection';
import ClientCreditEventList, { type CreditFormatters } from './ClientCreditEventList';

const PAGE_SIZE = 10;

/**
 * Refund and credit records related to one invoice. Renders nothing when there
 * are none, which the server also reports when no refund record is in scope.
 */
export default function InvoiceCreditHistory({
  invoiceId,
  className,
  formatCurrency,
  formatDate,
}: CreditFormatters & { invoiceId: string; className?: string }) {
  const { t } = useTranslation('features/billing');
  const flag = useFeatureFlag('alga-pay', { defaultValue: false });
  const enabled = flag.resolved && !flag.error && flag.enabled;
  const [page, setPage] = useState(1);
  const [result, setResult] = useState<{ invoiceId: string; history: ClientCreditEventPage } | null>(null);

  useEffect(() => setPage(1), [invoiceId]);

  useEffect(() => {
    if (!enabled) return;
    let cancelled = false;
    (async () => {
      try {
        const { getClientInvoiceCreditHistory } = await import(
          '../../actions/client-portal-actions/clientCreditActions'
        );
        const history = await getClientInvoiceCreditHistory({ invoiceId, page, pageSize: PAGE_SIZE });
        if (!cancelled) setResult('events' in history ? { invoiceId, history } : null);
      } catch (error) {
        console.error('Error loading invoice credit history:', error);
        if (!cancelled) setResult(null);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [enabled, invoiceId, page]);

  // Never show the previous invoice's records while the next one loads.
  if (!enabled || result?.invoiceId !== invoiceId || result.history.total === 0) return null;
  const { history } = result;

  return (
    <section id="invoice-credit-history" className={className} aria-labelledby="invoice-credit-history-heading">
      <h4 id="invoice-credit-history-heading" className="text-sm font-semibold">
        {t('credits.client.invoiceHistory', 'Refunds and credit for this invoice')}
      </h4>
      <ClientCreditEventList events={history.events} formatCurrency={formatCurrency} formatDate={formatDate} />
      {history.total > PAGE_SIZE && (
        <Pagination
          id="invoice-credit-history-pagination"
          totalItems={history.total}
          itemsPerPage={PAGE_SIZE}
          currentPage={page}
          onPageChange={setPage}
          showItemsPerPage={false}
        />
      )}
    </section>
  );
}
