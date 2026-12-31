'use client';

import React, { useEffect, useMemo, useState } from 'react';
import { DataTable } from '@alga-psa/ui/components/DataTable';
import { Skeleton } from '@alga-psa/ui/components/Skeleton';
import { Badge, type BadgeVariant } from '@alga-psa/ui/components/Badge';
import type { ColumnDefinition, QuoteStatus } from '@alga-psa/types';
import { useFormatQuoteStatus } from '@alga-psa/ui/hooks/useQuoteEnumOptions';
import { getClientQuotes, type ClientQuoteListItem } from '@alga-psa/client-portal/actions';
import { useRouter } from 'next/navigation';
import { getErrorMessage, isActionMessageError, isActionPermissionError } from '@alga-psa/ui/lib/errorHandling';
import { useFormatters, useTranslation } from '@alga-psa/ui/lib/i18n/client';

interface QuotesTabProps {
  formatCurrency: (amount: number, currencyCode?: string) => string;
}

const isBillingActionError = (
  value: unknown
): value is { readonly actionError: string } | { readonly permissionError: string } =>
  isActionMessageError(value) || isActionPermissionError(value);

const STATUS_VARIANTS: Record<QuoteStatus, BadgeVariant> = {
  draft: 'warning',
  pending_approval: 'warning',
  approved: 'secondary',
  sent: 'secondary',
  accepted: 'success',
  rejected: 'error',
  expired: 'outline',
  converted: 'success',
  cancelled: 'outline',
  superseded: 'outline',
  archived: 'outline',
};

const QuotesTab: React.FC<QuotesTabProps> = React.memo(({ formatCurrency }) => {
  const { t } = useTranslation('client-portal');
  // quote_date names a day (stored as midnight UTC): never shift it by timezone.
  const { formatCalendarDate } = useFormatters();
  const router = useRouter();
  const formatQuoteStatus = useFormatQuoteStatus();
  const [quotes, setQuotes] = useState<ClientQuoteListItem[]>([]);
  const [isLoading, setIsLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [currentPage, setCurrentPage] = useState(1);
  const [pageSize, setPageSize] = useState(10);

  useEffect(() => {
    const fetchData = async () => {
      setIsLoading(true);
      setError(null);
      try {
        const fetchedQuotes = await getClientQuotes();
        if (isBillingActionError(fetchedQuotes)) {
          setQuotes([]);
          setError(getErrorMessage(fetchedQuotes));
          return;
        }
        setQuotes(fetchedQuotes);
      } catch (err) {
        console.error('Error loading quotes:', err);
        setError(t('billing.quotes.errors.loadFailed', { defaultValue: 'Failed to load quotes' }));
      } finally {
        setIsLoading(false);
      }
    };

    fetchData();
  }, [t]);

  const quoteColumns: ColumnDefinition<ClientQuoteListItem>[] = useMemo(() => [
    {
      title: t('billing.quotes.columns.quoteNumber', { defaultValue: 'Quote #' }),
      dataIndex: 'quote_number',
      kind: 'identifier',
      render: (value, record) =>
        value || t('billing.quotes.draftQuote', { defaultValue: 'Draft {{quoteId}}', quoteId: record.quote_id }),
    },
    {
      title: t('billing.quotes.columns.title', { defaultValue: 'Title' }),
      dataIndex: 'title',
      kind: 'name',
      keep: 3,
    },
    {
      title: t('billing.quotes.columns.amount', { defaultValue: 'Amount' }),
      dataIndex: 'total_amount',
      kind: 'number',
      keep: 1,
      render: (value, record) => formatCurrency(Number(value) || 0, record.currency_code),
    },
    {
      title: t('billing.quotes.columns.status', { defaultValue: 'Status' }),
      dataIndex: 'status',
      kind: 'status',
      keep: 2,
      render: (value) => {
        const status = (value || 'draft') as QuoteStatus;
        return (
          <Badge variant={STATUS_VARIANTS[status] || 'secondary'}>
            {formatQuoteStatus(status)}
          </Badge>
        );
      },
    },
    {
      title: t('billing.quotes.columns.date', { defaultValue: 'Date' }),
      dataIndex: 'quote_date',
      kind: 'date',
      keep: 4,
      render: (value) => (value ? formatCalendarDate(value) : '—'),
    },
  ], [formatCurrency, formatCalendarDate, formatQuoteStatus, t]);

  if (isLoading) {
    return (
      <div id="quotes-loading" className="py-4">
        <div className="space-y-block">
          <Skeleton className="h-control w-full" />
          {[...Array(5)].map((_, i) => (
            <Skeleton key={i} className="h-16 w-full" />
          ))}
        </div>
      </div>
    );
  }

  return (
    <div id="client-quotes-tab">
      {error && <div className="mb-block text-red-500">{error}</div>}
      <DataTable
        id="client-portal-quotes"
        data={quotes}
        columns={quoteColumns}
        pagination={true}
        currentPage={currentPage}
        onPageChange={setCurrentPage}
        pageSize={pageSize}
        onItemsPerPageChange={(size) => {
          setPageSize(size);
          setCurrentPage(1);
        }}
        onRowClick={(quote) => router.push(`/client-portal/billing/quotes/${quote.quote_id}`)}
      />
      {quotes.length === 0 && (
        <div className="p-card text-center">
          <p className="text-gray-500">{t('billing.quotes.empty', { defaultValue: 'No quotes found' })}</p>
        </div>
      )}
    </div>
  );
});

export default QuotesTab;
