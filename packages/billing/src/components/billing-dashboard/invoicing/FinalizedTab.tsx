'use client'

import { invoiceDisplayStatus } from '@alga-psa/shared/billingClients/invoiceDisplayStatus';
import React, { useState, useEffect, useRef } from 'react';
import { useRouter, useSearchParams } from 'next/navigation';
import { Panel, PanelGroup, PanelResizeHandle } from 'react-resizable-panels';
import { Card } from '@alga-psa/ui/components/Card';
import { Button } from '@alga-psa/ui/components/Button';
import { BulkActionBar } from '@alga-psa/ui/components/BulkActionBar';
import { SearchInput } from '@alga-psa/ui/components/SearchInput';
import { Checkbox } from '@alga-psa/ui/components/Checkbox';
import { DataTable } from '@alga-psa/ui/components/DataTable';
import { Badge } from '@alga-psa/ui/components/Badge';
import { Alert, AlertDescription } from '@alga-psa/ui/components/Alert';
import { MoreVertical, CheckCircle, GripVertical, Download, Mail, RotateCcw, ArrowRight, Banknote, Receipt } from 'lucide-react';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@alga-psa/ui/components/DropdownMenu';
import type { ColumnDefinition, InvoiceViewModel as DbInvoiceViewModel, IInvoiceTemplate } from '@alga-psa/types';
import { fetchInvoicesPaginated } from '@alga-psa/billing/actions/invoiceQueries';
import { getInvoiceTemplates } from '@alga-psa/billing/actions/invoiceTemplates';
import {
  unfinalizeInvoice,
  type InvoiceMutationActionResult,
} from '@alga-psa/billing/actions/invoiceModification';
import { downloadInvoicePDF } from '@alga-psa/billing/actions/invoiceGeneration';
import { scheduleInvoiceZipAction } from '@alga-psa/billing/actions/invoiceJobActions';
import { SendInvoiceEmailDialog } from './SendInvoiceEmailDialog';
import { RecordPaymentDialog } from './RecordPaymentDialog';
import { InvoicePaymentsDialog } from './InvoicePaymentsDialog';
import { formatCurrencyFromMinorUnits, toPlainDate } from '@alga-psa/core';
import InvoicePreviewPanel from './InvoicePreviewPanel';
import LoadingIndicator from '@alga-psa/ui/components/LoadingIndicator';
import { useFormatters, useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { useFormatInvoiceStatus } from '@alga-psa/ui/hooks/useInvoiceEnumOptions';
import {
  getErrorMessage,
  getActionErrorMessageKey,
  isActionMessageError,
  isActionPermissionError,
} from '@alga-psa/ui/lib/errorHandling';
import { useRangeSelection } from '@alga-psa/ui/hooks';
import { InvoiceSyncBadge } from '../../invoices/InvoiceSyncBadge';
import { useInvoiceSyncStatuses } from '../../invoices/useInvoiceSyncStatuses';
import { InvoiceSyncColumnHeader } from '../../invoices/InvoiceSyncColumnHeader';
import { getInvoiceAutopayContexts } from '@alga-psa/billing/actions/paymentActions';

interface FinalizedTabProps {
  onRefreshNeeded: () => void;
  refreshTrigger: number;
}

export const FINALIZED_AUTOPAY_DATA_INDEX = 'autopay_status';

type BadgeVariant = React.ComponentProps<typeof Badge>['variant'];

/** Badge colour per real invoice status; anything unexpected stays muted. */
export function invoiceStatusBadgeVariant(status: string | null | undefined): BadgeVariant {
  switch (status) {
    case 'paid':
      return 'success';
    case 'partially_applied':
    case 'pending':
      return 'warning';
    case 'overdue':
      return 'error';
    case 'cancelled':
      return 'secondary';
    default:
      return 'default-muted';
  }
}

/** Statuses a manual payment can still be recorded against. */
export function canRecordPaymentForStatus(status: string | null | undefined): boolean {
  return status !== 'draft' && status !== 'paid' && status !== 'cancelled' && status !== 'void';
}

/**
 * Row-level gate for the Record Payment action. Mirrors what the server action
 * answers (`getInvoicePaymentSummary`) as closely as a list row can: the same
 * non-payable statuses, plus the part of the balance this row already knows —
 * an invoice fully covered by credit owes nothing and must not offer the
 * action. Prior payments are not in the row, so a row that slips through still
 * meets an explained refusal in the dialog rather than a dead form.
 */
export function canRecordPaymentForInvoice(invoice: Pick<DbInvoiceViewModel, 'status' | 'total_amount' | 'credit_applied'>): boolean {
  if (!canRecordPaymentForStatus(invoice.status)) return false;
  return Number(invoice.total_amount ?? 0) - Number(invoice.credit_applied ?? 0) > 0;
}

const isInvoiceMutationError = (
  result: InvoiceMutationActionResult,
): result is Exclude<InvoiceMutationActionResult, { success: true }> => (
  isActionMessageError(result) || isActionPermissionError(result)
);

const isReturnedActionError = (result: unknown) => (
  isActionMessageError(result) || isActionPermissionError(result)
);

const FinalizedTab: React.FC<FinalizedTabProps> = ({
  onRefreshNeeded,
  refreshTrigger
}) => {
  const { t } = useTranslation('msp/invoicing');
  const { formatDate, locale } = useFormatters();
  const formatInvoiceStatus = useFormatInvoiceStatus();
  const router = useRouter();
  const searchParams = useSearchParams();

  const [invoices, setInvoices] = useState<DbInvoiceViewModel[]>([]);
  const [templates, setTemplates] = useState<IInvoiceTemplate[]>([]);
  const [selectedInvoices, setSelectedInvoices] = useState<Set<string>>(new Set());
  const [searchTerm, setSearchTerm] = useState('');
  const [debouncedSearchTerm, setDebouncedSearchTerm] = useState('');
  const [isLoading, setIsLoading] = useState(false);
  const [error, setErrorState] = useState<string | null>(null);
  const [explainBlockUsage, setExplainBlockUsage] = useState(false);
  const [showBlockExplanation, setShowBlockExplanation] = useState(false);
  const setError = (message: string | null) => {
    setErrorState(message);
    setExplainBlockUsage(false);
    setShowBlockExplanation(false);
  };
  const setUnfinalizeError = (result: unknown, message = getErrorMessage(result)) => {
    setError(message);
    setExplainBlockUsage(getActionErrorMessageKey(result) === 'msp/invoicing:errors.invoice.usedHourBlockUnfinalize');
  };
  const [tableKey, setTableKey] = useState(0);

  // Pagination state - server-side
  const [currentPage, setCurrentPage] = useState(1);
  const [pageSize, setPageSize] = useState(10);
  const [totalInvoices, setTotalInvoices] = useState(0);

  // Email dialog state
  const [emailDialogOpen, setEmailDialogOpen] = useState(false);
  const [emailDialogInvoiceIds, setEmailDialogInvoiceIds] = useState<string[]>([]);

  // Record-payment dialog state
  const [paymentDialogOpen, setPaymentDialogOpen] = useState(false);
  const [paymentDialogInvoice, setPaymentDialogInvoice] = useState<{ id: string; number: string } | null>(null);
  const [paymentsDialogOpen, setPaymentsDialogOpen] = useState(false);
  const [paymentsDialogInvoice, setPaymentsDialogInvoice] = useState<{ id: string; number: string; currencyCode?: string } | null>(null);

  // Ref to track if initial load has happened
  const initialLoadDone = useRef(false);

  const selectedInvoiceId = searchParams?.get('invoiceId') ?? null;
  const selectedTemplateId = searchParams?.get('templateId') ?? null;

  // Debounce search term
  useEffect(() => {
    const timer = setTimeout(() => {
      setDebouncedSearchTerm(searchTerm);
      // Reset to page 1 and clear selection when search changes
      if (initialLoadDone.current) {
        setCurrentPage(1);
        setSelectedInvoices(new Set());
      }
    }, 300);

    return () => clearTimeout(timer);
  }, [searchTerm]);

  // Handle page size change - reset to page 1 and clear selection
  const handlePageSizeChange = (newPageSize: number) => {
    setPageSize(newPageSize);
    setCurrentPage(1);
    setSelectedInvoices(new Set());
  };

  // Handle page change - clear selection (server-side pagination means selected items may not be visible)
  const handlePageChange = (newPage: number) => {
    setCurrentPage(newPage);
    setSelectedInvoices(new Set());
  };

  // For server-side pagination, filteredInvoices is just invoices (already filtered server-side)
  const filteredInvoices = invoices;

  const invoiceIds = filteredInvoices.map((inv) => inv.invoice_id);
  const { statuses: syncStatuses, loading: syncLoading, hidden: syncHidden } = useInvoiceSyncStatuses(invoiceIds);
  const [autopayStatuses, setAutopayStatuses] = useState<Record<string, { scheduledFor: string; brand: string | null; last4: string; status: string }>>({});
  const invoiceIdsKey = invoiceIds.join('|');
  const [autopayLoadedKey, setAutopayLoadedKey] = useState('');

  useEffect(() => {
    let active = true;
    if (invoiceIds.length === 0) { setAutopayStatuses({}); return; }
    void getInvoiceAutopayContexts(invoiceIds).then((result) => { if (active) setAutopayStatuses(result); }).catch(() => { if (active) setAutopayStatuses({}); })
      .finally(() => { if (active) setAutopayLoadedKey(invoiceIdsKey); });
    return () => { active = false; };
  }, [invoiceIdsKey]);

  const selectedInvoice = selectedInvoiceId ? invoices.find(inv => inv.invoice_id === selectedInvoiceId) || null : null;

  // Load data when pagination, search, or refresh changes
  useEffect(() => {
    loadData();
  }, [currentPage, pageSize, debouncedSearchTerm, refreshTrigger]);

  const loadData = async () => {
    setIsLoading(true);
    setError(null);
    try {
      const [paginatedResult, fetchedTemplates] = await Promise.all([
        fetchInvoicesPaginated({
          page: currentPage,
          pageSize: pageSize,
          searchTerm: debouncedSearchTerm,
          status: 'finalized',
          sortBy: 'finalized_at',
          sortOrder: 'desc'
        }),
        getInvoiceTemplates()
      ]);

      if (isReturnedActionError(paginatedResult)) {
        setError(getErrorMessage(paginatedResult));
        setInvoices([]);
        setTotalInvoices(0);
        return;
      }
      if (isReturnedActionError(fetchedTemplates)) {
        setError(getErrorMessage(fetchedTemplates));
        setTemplates([]);
        return;
      }

      setInvoices(paginatedResult.invoices);
      setTotalInvoices(paginatedResult.total);
      setTemplates(fetchedTemplates);
      initialLoadDone.current = true;

      // Clamp page if current page is beyond available pages (e.g., after delete/filter)
      const maxPage = Math.max(1, Math.ceil(paginatedResult.total / pageSize));
      if (currentPage > maxPage) {
        setCurrentPage(maxPage);
        setSelectedInvoices(new Set()); // Clear selection since visible rows changed
      }
    } catch (error) {
      console.error('Error fetching data:', error);
      setError(t('finalizedTab.errors.loadFailed', {
        defaultValue: 'Failed to load invoices. Please try again.',
      }));
    } finally {
      setIsLoading(false);
    }
  };

  const updateUrlParams = (params: { [key: string]: string | null }) => {
    const newParams = new URLSearchParams(window.location.search);

    // Ensure we keep the main tabs
    if (!newParams.has('tab')) newParams.set('tab', 'invoicing');
    if (!newParams.has('subtab')) newParams.set('subtab', 'finalized');

    Object.entries(params).forEach(([key, value]) => {
      if (value === null) {
        newParams.delete(key);
      } else {
        newParams.set(key, value);
      }
    });

    const newUrl = `${window.location.pathname}?${newParams.toString()}`;

    // Only update the URL without triggering navigation
    window.history.pushState(null, '', newUrl);
  };

  const handleInvoiceSelect = (invoice: DbInvoiceViewModel) => {
    if (selectedInvoiceId === invoice.invoice_id) {
      updateUrlParams({ invoiceId: null, templateId: null });
    } else {
      updateUrlParams({
        invoiceId: invoice.invoice_id,
        templateId: selectedTemplateId
      });
    }
  };

  const handleSelectAll = (checked: boolean) => {
    if (checked) {
      setSelectedInvoices(new Set(filteredInvoices.map(inv => inv.invoice_id)));
    } else {
      setSelectedInvoices(new Set());
    }
  };

  const rangeSelect = useRangeSelection<DbInvoiceViewModel>({
    items: filteredInvoices,
    getId: (invoice) => invoice.invoice_id,
    selectedIds: selectedInvoices,
    onSelectedIdsChange: setSelectedInvoices,
  });

  const handleDownload = async () => {
    if (!selectedInvoice) return;
    setError(null);
    try {
      // Call server action to get PDF data as plain array
      const result = await downloadInvoicePDF(selectedInvoice.invoice_id, selectedTemplateId);
      if (isReturnedActionError(result)) {
        setError(getErrorMessage(result));
        return;
      }
      const { pdfData, invoiceNumber } = result;

      // Convert plain array to Uint8Array and create blob
      const blob = new Blob([new Uint8Array(pdfData)], { type: 'application/pdf' });

      // Create a blob URL and trigger download
      const blobUrl = window.URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = blobUrl;
      link.setAttribute('download', `${invoiceNumber}.pdf`);
      document.body.appendChild(link);
      link.click();
      document.body.removeChild(link);

      // Clean up the blob URL
      window.URL.revokeObjectURL(blobUrl);
    } catch (error) {
      console.error('Failed to generate PDF:', error);
      setError(t('finalizedTab.errors.pdfFailed', {
        defaultValue: 'Failed to generate PDF. Please try again.',
      }));
    }
  };

  const handleEmail = async () => {
    // The detail pane can be opened from a deep link while server-side
    // pagination leaves its invoice outside the currently displayed page.
    // The URL is the source of truth for the invoice shown in that pane.
    if (!selectedInvoiceId) return;
    setEmailDialogInvoiceIds([selectedInvoiceId]);
    setEmailDialogOpen(true);
  };

  const handleUnfinalize = async () => {
    if (!selectedInvoice) return;
    setError(null);
    try {
      const result = await unfinalizeInvoice(selectedInvoice.invoice_id);
      if (isInvoiceMutationError(result)) {
        setUnfinalizeError(result);
        return;
      }
      await loadData();
      onRefreshNeeded();
      updateUrlParams({ invoiceId: null, templateId: null });
    } catch (error) {
      console.error('Failed to unfinalize invoice:', error);
      setError(getErrorMessage(error));
    }
  };

  const handleBulkDownload = async () => {
    setError(null);
    try {
      const result = await scheduleInvoiceZipAction(Array.from(selectedInvoices));
      if (isReturnedActionError(result)) {
        setError(getErrorMessage(result));
        return;
      }
      setSelectedInvoices(new Set());
    } catch (error) {
      console.error('Failed to generate PDFs:', error);
      setError(t('finalizedTab.errors.bulkPdfFailed', {
        defaultValue: 'Failed to generate PDFs. Please try again.',
      }));
    }
  };

  const handleBulkEmail = () => {
    if (selectedInvoices.size === 0) return;
    setEmailDialogInvoiceIds(Array.from(selectedInvoices));
    setEmailDialogOpen(true);
  };

  const handleEmailDialogSuccess = () => {
    // Clear selection after successful send
    setSelectedInvoices(new Set());
  };

  const handleBulkUnfinalize = async () => {
    setError(null);
    try {
      for (const invoiceId of selectedInvoices) {
        const result = await unfinalizeInvoice(invoiceId);
        if (isInvoiceMutationError(result)) {
          const invoiceNumber = invoices.find((invoice) => invoice.invoice_id === invoiceId)?.invoice_number;
          const message = invoiceNumber
            ? t('finalizedTab.errors.bulkUnfinalizeInvoiceFailed', {
                defaultValue: 'Could not unfinalize {{invoiceNumber}}: {{reason}}',
                invoiceNumber,
                reason: getErrorMessage(result),
              })
            : getErrorMessage(result);
          // Earlier invoices in the batch were already unfinalized and committed.
          await loadData();
          onRefreshNeeded();
          setUnfinalizeError(result, message);
          return;
        }
      }
      setSelectedInvoices(new Set());
      await loadData();
      onRefreshNeeded();
    } catch (error) {
      console.error('Failed to unfinalize invoices:', error);
      setError(getErrorMessage(error));
    }
  };

  const openRecordPaymentDialog = (invoice: DbInvoiceViewModel) => {
    setPaymentDialogInvoice({ id: invoice.invoice_id, number: invoice.invoice_number });
    setPaymentDialogOpen(true);
  };

  const openPaymentsDialog = (invoice: DbInvoiceViewModel) => {
    setPaymentsDialogInvoice({
      id: invoice.invoice_id,
      number: invoice.invoice_number,
      currencyCode: invoice.currencyCode || 'USD',
    });
    setPaymentsDialogOpen(true);
  };

  const columns: ColumnDefinition<DbInvoiceViewModel>[] = [
    {
      title: (
        <div className="flex items-center">
          <Checkbox
            id="select-all-finalized"
            checked={selectedInvoices.size > 0 && selectedInvoices.size === filteredInvoices.length}
            onChange={(e) => handleSelectAll((e.target as HTMLInputElement).checked)}
          />
        </div>
      ),
      dataIndex: 'invoice_id',
      kind: 'selection',
      keep: 'always',
      render: (_, record) => (
        <div className="flex items-center" onClick={(e) => e.stopPropagation()}>
          <Checkbox
            id={`invoice-${record.invoice_id}`}
            checked={rangeSelect.isSelected(record.invoice_id)}
            onClick={(event: React.MouseEvent<HTMLInputElement>) => {
              event.stopPropagation();
              const isChecked = rangeSelect.isSelected(record.invoice_id);
              rangeSelect.handleSelect(record.invoice_id, {
                shiftKey: event.shiftKey,
                selected: !isChecked,
              });
            }}
            onChange={() => { /* controlled via onClick for shift-range support */ }}
          />
        </div>
      ),
    },
    {
      title: t('finalizedTab.columns.invoiceNumber', { defaultValue: 'Invoice number' }),
      dataIndex: 'invoice_number',
      kind: 'identifier',
      keep: 'always',
    },
    {
      title: t('finalizedTab.columns.client', { defaultValue: 'Client' }),
      dataIndex: ['client', 'name'],
      kind: 'text',
      keep: 1,
    },
	    {
	      title: t('finalizedTab.columns.amount', { defaultValue: 'Amount' }),
	      dataIndex: 'total_amount',
	      kind: 'number',
	      keep: 2,
	      // Minor units formatted with the currency's own exponent, so this column
	      // matches the invoice as rendered (JPY 200 is ¥200, not ¥2.00).
	      render: (value, record) => formatCurrencyFromMinorUnits(Number(value), locale, record.currencyCode || 'USD'),
	    },
    {
      title: t('finalizedTab.columns.finalizedDate', { defaultValue: 'Finalized date' }),
      dataIndex: 'finalized_at',
      kind: 'date',
      keep: 4,
      render: (value) => value ? formatDate(toPlainDate(value).toString()) : '',
    },
    {
      title: t('finalizedTab.columns.status', { defaultValue: 'Status' }),
      id: 'finalized_status',
      dataIndex: 'status',
      kind: 'status',
      keep: 3,
      sortable: false,
      render: (_: unknown, record: DbInvoiceViewModel) => (
        invoiceDisplayStatus(record) === 'voided' ? (
          <Badge variant="secondary">
            {t('finalizedTab.status.voided', { defaultValue: 'Voided' })}
          </Badge>
        ) : (
          // The real invoice status, not a hard-coded "Finalized": a Stripe- or
          // manually-paid invoice has to read as Paid here, otherwise the MSP
          // concludes nothing synced (alga-2026-0003329).
          <Badge variant={invoiceStatusBadgeVariant(record.status)}>
            {record.status
              ? formatInvoiceStatus(record.status)
              : t('finalizedTab.status.finalized', { defaultValue: 'Finalized' })}
          </Badge>
        )
      ),
    },
    {
      title: t('finalizedTab.columns.autopay', { defaultValue: 'Auto-pay' }),
      dataIndex: FINALIZED_AUTOPAY_DATA_INDEX,
      kind: 'status',
      keep: 6,
      render: (_: unknown, record: DbInvoiceViewModel) => {
        const attempt = autopayStatuses[record.invoice_id];
        return attempt ? <Badge variant="warning">{t('finalizedTab.autopay.scheduled', { defaultValue: 'Auto-pay {{status}}', status: attempt.status === 'bank_processing' ? 'processing' : attempt.status })}</Badge> : null;
      },
    },
    ...(syncHidden ? [] : [{
      title: <InvoiceSyncColumnHeader statuses={syncStatuses} tab="finalizedTab" />,
      id: 'quickbooks_sync',
      dataIndex: 'invoice_id' as const,
      kind: 'status' as const,
      keep: 5,
      sortable: false,
      render: (_: unknown, record: DbInvoiceViewModel) => {
        const syncStatus = syncStatuses[record.invoice_id];
        if (!syncStatus) return null;
        return <InvoiceSyncBadge status={syncStatus} environment={syncStatus.environment} />;
      },
    }]),
    {
      title: t('finalizedTab.columns.actions', { defaultValue: 'Actions' }),
      id: 'actions',
      dataIndex: 'invoice_id',
      kind: 'actions',
      keep: 'always',
      sortable: false,
      render: (_, record) => (
        <div onClick={(e) => e.stopPropagation()}>
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button
                id={`finalized-row-actions-${record.invoice_id}`}
                variant="ghost"
                className="h-8 w-8 p-0"
                aria-label={t('common.actions.openMenu', { defaultValue: 'Open menu' })}
              >
                <MoreVertical className="h-4 w-4" />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end">
              <DropdownMenuItem
                onClick={async () => {
                  try {
                    const result = await scheduleInvoiceZipAction([record.invoice_id]);
                    if (isReturnedActionError(result)) {
                      setError(getErrorMessage(result));
                    }
                  } catch (error) {
                    setError(t('finalizedTab.errors.pdfFailed', {
                      defaultValue: 'Failed to generate PDF. Please try again.',
                    }));
                  }
                }}
                className="flex items-center gap-2"
              >
                <Download className="h-4 w-4" />
                {t('finalizedTab.actions.downloadPdf', { defaultValue: 'Download PDF' })}
              </DropdownMenuItem>
              <DropdownMenuItem
                onClick={() => {
                  setEmailDialogInvoiceIds([record.invoice_id]);
                  setEmailDialogOpen(true);
                }}
                className="flex items-center gap-2"
              >
                <Mail className="h-4 w-4" />
                {t('finalizedTab.actions.sendEmail', { defaultValue: 'Send email' })}
              </DropdownMenuItem>
              {canRecordPaymentForInvoice(record) && (
                <DropdownMenuItem
                  id={`finalized-record-payment-${record.invoice_id}`}
                  onClick={() => openRecordPaymentDialog(record)}
                  className="flex items-center gap-2"
                >
                  <Banknote className="h-4 w-4" />
                  {t('finalizedTab.actions.recordPayment', { defaultValue: 'Record payment' })}
                </DropdownMenuItem>
              )}
              <DropdownMenuItem
                id={`finalized-view-payments-${record.invoice_id}`}
                onClick={() => openPaymentsDialog(record)}
                className="flex items-center gap-2"
              >
                <Receipt className="h-4 w-4" />
                {t('finalizedTab.actions.viewPayments', { defaultValue: 'Payments' })}
              </DropdownMenuItem>
              <DropdownMenuItem
                onClick={async () => {
                  setError(null);
                  try {
                    const result = await unfinalizeInvoice(record.invoice_id);
                    if (isInvoiceMutationError(result)) {
                      setUnfinalizeError(result);
                      return;
                    }
                    await loadData();
                    onRefreshNeeded();
                  } catch (error) {
                    setError(getErrorMessage(error));
                  }
                }}
                className="flex items-center gap-2"
              >
                <RotateCcw className="h-4 w-4" />
                {t('finalizedTab.actions.unfinalize', { defaultValue: 'Unfinalize' })}
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        </div>
      ),
    },
  ];

  return (
    <div className="space-y-4">
      <div className="flex justify-between items-center">
        <div className="flex items-center gap-4 flex-1 max-w-md">
          <div className="relative flex-1">
            <SearchInput
              placeholder={t('finalizedTab.searchPlaceholder', { defaultValue: 'Search invoices...' })}
              value={searchTerm}
              onChange={(e) => setSearchTerm(e.target.value)}
              onClear={() => setSearchTerm('')}
              className="w-full h-9 text-sm"
              aria-label={t('finalizedTab.searchPlaceholder', { defaultValue: 'Search invoices...' })}
            />
          </div>
        </div>
      </div>

      <BulkActionBar
        idPrefix="finalized-bulk-action-bar"
        count={selectedInvoices.size}
        selectedLabel={t('finalizedTab.bulk.actionBar.selectedCount', {
          defaultValue: '{{count}} selected',
          count: selectedInvoices.size,
        })}
        actions={[
          {
            id: 'download',
            label: t('finalizedTab.actions.downloadPdfs', { defaultValue: 'Download PDFs' }),
            icon: <Download className="h-4 w-4" />,
            onClick: () => { void handleBulkDownload(); },
          },
          {
            id: 'email',
            label: t('finalizedTab.actions.sendEmails', { defaultValue: 'Send emails' }),
            icon: <Mail className="h-4 w-4" />,
            onClick: handleBulkEmail,
          },
          {
            id: 'unfinalize',
            label: t('finalizedTab.actions.unfinalizeSelected', { defaultValue: 'Unfinalize selected' }),
            icon: <RotateCcw className="h-4 w-4" />,
            onClick: () => { void handleBulkUnfinalize(); },
            destructive: true,
          },
        ]}
        onClear={() => setSelectedInvoices(new Set())}
        clearLabel={t('finalizedTab.bulk.actionBar.clear', { defaultValue: 'Clear' })}
      />

      {error && (
        <Alert variant="destructive" className="mb-4">
          <AlertDescription>
            {error}
            {explainBlockUsage && (
              <div className="mt-2">
                <Button id="explain-used-hour-block-unfinalize" variant="link" className="h-auto p-0" aria-expanded={showBlockExplanation} aria-controls="used-hour-block-explanation" onClick={() => setShowBlockExplanation(!showBlockExplanation)}>
                  {t('finalizedTab.errors.explainThis', { defaultValue: 'Explain this' })}
                </Button>
                {showBlockExplanation && (
                  <p id="used-hour-block-explanation" className="mt-2">
                    {t('finalizedTab.errors.usedHourBlockExplanation', { defaultValue: 'Finalizing this invoice made its prepaid hours available for time entries. Time has since been allocated to the block. Reopening the invoice would undo the block while those allocations and any later charges could still depend on it. To keep billing consistent, invoices for blocks that have ever been used cannot be unfinalized, even if the time was later reversed. Consider a separate adjustment or credit note to correct the invoice.' })}
                  </p>
                )}
              </div>
            )}
          </AlertDescription>
        </Alert>
      )}

      {isLoading ? (
        <Card>
          <div className="p-12 flex items-center justify-center">
            <LoadingIndicator
              text={t('finalizedTab.loading', { defaultValue: 'Loading invoices...' })}
              spinnerProps={{ size: 'md' }}
              layout="stacked"
              textClassName="text-muted-foreground"
            />
          </div>
        </Card>
      ) : filteredInvoices.length === 0 ? (
        <Card>
          <div className="p-12 text-center">
            <CheckCircle className="h-12 w-12 mx-auto mb-4 text-muted-foreground" />
            <h3 className="text-lg font-semibold text-[rgb(var(--color-text-900))] mb-2">
              {t('finalizedTab.empty.title', { defaultValue: 'No finalized invoices' })}
            </h3>
            <p className="text-muted-foreground mb-4">
              {t('finalizedTab.empty.description', {
                defaultValue: "Finalize draft invoices to see them here.",
              })}
            </p>
            <Button id="finalized-empty-view-drafts" onClick={() => router.push('/msp/billing?tab=invoicing&subtab=drafts')} className="flex items-center gap-2">
              {t('finalizedTab.empty.viewDrafts', { defaultValue: 'View drafts' })}
              <ArrowRight className="h-4 w-4" />
            </Button>
          </div>
        </Card>
      ) : (
        <PanelGroup direction="horizontal" className="min-h-[600px]">
          <Panel defaultSize={60} minSize={30} onResize={() => setTableKey(prev => prev + 1)}>
            <div className="pr-2">
              <DataTable
                id="invoices-finalized-table"
                key={`${tableKey}-${currentPage}-${pageSize}`}
                data={filteredInvoices}
                columns={columns}
                cellsLoading={syncLoading || autopayLoadedKey !== invoiceIdsKey}
                pagination={true}
                currentPage={currentPage}
                onPageChange={handlePageChange}
                pageSize={pageSize}
                onItemsPerPageChange={handlePageSizeChange}
                totalItems={totalInvoices}
                onRowClick={handleInvoiceSelect}
                rowClassName={(record) =>
                  selectedInvoiceId === record.invoice_id ? "bg-table-selected" : ""
                }
              />
            </div>
          </Panel>

          <PanelResizeHandle className="w-2 hover:bg-[rgb(var(--color-primary-50))] transition-colors relative flex items-center justify-center group">
            <div className="absolute inset-y-0 w-1 bg-[rgb(var(--color-border-200))] group-hover:bg-[rgb(var(--color-primary-400))] transition-colors"></div>
            <GripVertical className="h-4 w-4 text-[rgb(var(--color-text-400))] group-hover:text-[rgb(var(--color-primary-600))] relative z-10" />
          </PanelResizeHandle>

          <Panel defaultSize={40} minSize={30}>
            <div className="pl-2">
              <InvoicePreviewPanel
                key={`finalized-${selectedInvoiceId}`}
                invoiceId={selectedInvoiceId}
                templates={templates}
                selectedTemplateId={selectedTemplateId}
                onTemplateChange={(templateId) => updateUrlParams({ templateId })}
                onDownload={handleDownload}
                onEmail={handleEmail}
                onUnfinalize={handleUnfinalize}
                isFinalized={true}
                invoiceSummary={selectedInvoice}
                creditApplied={selectedInvoice?.credit_applied || 0}
                clientId={selectedInvoice?.client_id ?? null}
                invoiceTotal={selectedInvoice?.total_amount ?? 0}
                onCreditApplied={async () => {
                  await loadData();
                  onRefreshNeeded();
                }}
                // LEVERAGE: pattern invoice-changed-refresh — onCreditApplied/onInvoiceVoided are the same
                // "invoice changed here, reload the list" callback; one onInvoiceChanged would cover both.
                onInvoiceVoided={async () => {
                  await loadData();
                  onRefreshNeeded();
                }}
              />
            </div>
          </Panel>
        </PanelGroup>
      )}

      <SendInvoiceEmailDialog
        isOpen={emailDialogOpen}
        onClose={() => setEmailDialogOpen(false)}
        invoiceIds={emailDialogInvoiceIds}
        onSuccess={handleEmailDialogSuccess}
      />

      <RecordPaymentDialog
        isOpen={paymentDialogOpen}
        onClose={() => setPaymentDialogOpen(false)}
        invoiceId={paymentDialogInvoice?.id ?? null}
        invoiceNumber={paymentDialogInvoice?.number}
        onSuccess={async () => {
          await loadData();
          onRefreshNeeded();
        }}
      />

      <InvoicePaymentsDialog
        isOpen={paymentsDialogOpen}
        onClose={() => setPaymentsDialogOpen(false)}
        invoiceId={paymentsDialogInvoice?.id ?? null}
        invoiceNumber={paymentsDialogInvoice?.number}
        currencyCode={paymentsDialogInvoice?.currencyCode}
        onChanged={async () => {
          await loadData();
          onRefreshNeeded();
        }}
      />
    </div>
  );
};

export default FinalizedTab;
