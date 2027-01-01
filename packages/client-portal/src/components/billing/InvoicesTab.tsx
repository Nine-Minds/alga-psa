'use client';

/* eslint-disable custom-rules/no-feature-to-feature-imports -- Client portal invoices intentionally read the billing feature's auto-pay context for each invoice row. */

import React, { useState, useEffect, useMemo, useRef } from 'react';
import { DataTable } from '@alga-psa/ui/components/DataTable';
import { ColumnDefinition } from '@alga-psa/types';
import type { ClientPortalInvoiceViewModel } from '../../actions/client-portal-actions/client-billing';
import { isOfflinePaymentMethod } from '@alga-psa/shared/billingClients/paymentPreferences';
import { invoiceDisplayStatus, isVoidedInvoice } from '@alga-psa/shared/billingClients/invoiceDisplayStatus';
import { Skeleton } from '@alga-psa/ui/components/Skeleton';
import { Badge } from '@alga-psa/ui/components/Badge';
import { Button } from '@alga-psa/ui/components/Button';
import { MoreVertical, Download, Eye, Mail, CreditCard, X, CheckCircle2 } from 'lucide-react';
import {
  getClientInvoices,
  downloadClientInvoicePdf,
  sendClientInvoiceEmail,
  getClientPortalAlgaPayInvoiceContextsAction,
  approveClientPortalAlgaPayInvoiceAction,
} from '@alga-psa/client-portal/actions';
import { Alert, AlertDescription } from '@alga-psa/ui/components/Alert';
import { useFeatureFlag } from '@alga-psa/ui/hooks/useFeatureFlag';
import type { AlgaPayPortalInvoiceContext } from '@alga-psa/billing/services/algapay';
import InvoiceCreditHistory from './InvoiceCreditHistory';
import ClientInvoicePreview from './ClientInvoicePreview';
import { triggerInvoicePdfDownload } from './invoicePdfDownload';
import {
  DropdownMenu,
  DropdownMenuTrigger,
  DropdownMenuContent,
  DropdownMenuItem,
} from '@alga-psa/ui/components/DropdownMenu';
import { useRouter, useSearchParams } from 'next/navigation';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import toast from 'react-hot-toast';
import { getErrorMessage, handleError, isActionMessageError, isActionPermissionError } from '@alga-psa/ui/lib/errorHandling';
import { getRecurringServicePeriodSummary } from './recurringServicePeriodSummary';
import { getInvoiceAutopayContexts } from '@alga-psa/billing/actions/paymentActions';

const INVOICE_CONTEXT_BATCH_SIZE = 200;

interface InvoicesTabProps {
  formatCurrency: (amount: number, currencyCode?: string) => string;
  formatDate: (date: string | { toString(): string } | undefined | null) => string;
}

const isBillingActionError = (
  value: unknown
): value is { readonly actionError: string } | { readonly permissionError: string } =>
  isActionMessageError(value) || isActionPermissionError(value);

const InvoicesTab: React.FC<InvoicesTabProps> = React.memo(({
  formatCurrency,
  formatDate
}) => {
  const { t } = useTranslation('features/billing');
  const { t: tPortal } = useTranslation('client-portal');
  const { t: tCommon } = useTranslation('common');
  const algaPayFlag = useFeatureFlag('alga-pay', { defaultValue: false });
  const algaPayResolved = algaPayFlag.resolved && !algaPayFlag.error;
  const algaPayEnabled = algaPayResolved && algaPayFlag.enabled;
  const router = useRouter();
  const searchParams = useSearchParams();
  
  const [invoices, setInvoices] = useState<ClientPortalInvoiceViewModel[]>([]);
  const [isLoading, setIsLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [currentPage, setCurrentPage] = useState(1);
  const [pageSize, setPageSize] = useState(10);
  const [selectedInvoice, setSelectedInvoice] = useState<ClientPortalInvoiceViewModel | null>(null);
  const [downloadingInvoices, setDownloadingInvoices] = useState<Set<string>>(new Set());
  const [sendingEmails, setSendingEmails] = useState<Set<string>>(new Set());
  const [autopayContexts, setAutopayContexts] = useState<Record<string, { scheduledFor: string; type?: string; brand: string | null; last4: string; status: string }>>({});
  const [algaPayContexts, setAlgaPayContexts] = useState<Partial<Record<string, AlgaPayPortalInvoiceContext>>>({});
  const refreshAlgaPayContexts = useRef<((invoiceIds: string[]) => Promise<void>) | null>(null);
  const [approvingInvoices, setApprovingInvoices] = useState<Set<string>>(new Set());

  const selectedInvoiceId = searchParams?.get('invoiceId');
  const selectedInvoiceAutopay = algaPayEnabled && selectedInvoice && !isVoidedInvoice(selectedInvoice)
    ? algaPayContexts[selectedInvoice.invoice_id]?.autopay
    : null;
  const selectedInvoiceServicePeriodSummary = useMemo(() => {
    if (!selectedInvoice) {
      return null;
    }

    return getRecurringServicePeriodSummary(selectedInvoice, formatDate, t);
  }, [formatDate, selectedInvoice, t]);

  // Function to update URL parameters
  const updateUrlParams = (params: { [key: string]: string | null }) => {
    const newParams = new URLSearchParams(searchParams?.toString() || '');
    Object.entries(params).forEach(([key, value]) => {
      if (value === null) {
        newParams.delete(key);
      } else {
        newParams.set(key, value);
      }
    });
    router.push(`/client-portal/billing?${newParams.toString()}`);
  };

  // Load invoices
  useEffect(() => {
    const fetchData = async () => {
      setIsLoading(true);
      setError(null);
      try {
        const fetchedInvoices = await getClientInvoices();
        if (isBillingActionError(fetchedInvoices)) {
          setInvoices([]);
          setError(getErrorMessage(fetchedInvoices));
          return;
        }
        setInvoices(fetchedInvoices);
        try {
          const contexts = await getInvoiceAutopayContexts(fetchedInvoices.map((invoice) => invoice.invoice_id));
          setAutopayContexts(contexts);
        } catch (contextError) {
          console.warn('Unable to load invoice auto-pay context:', contextError);
          setAutopayContexts({});
        }
      } catch (err) {
        console.error('Error loading invoices:', err);
        setError(t('failedToLoad'));
      } finally {
        setIsLoading(false);
      }
    };
    fetchData();
  }, []);

  useEffect(() => {
    setAlgaPayContexts({});
    if (!algaPayEnabled || invoices.length === 0) return;

    const invoiceIds = invoices.map((invoice) => invoice.invoice_id);
    const pending = new Map<string, symbol>();
    const refresh = async (ids: string[]) => {
      const request = Symbol();
      for (const id of ids) pending.set(id, request);
      setAlgaPayContexts((previous) => {
        const next = { ...previous };
        for (const id of ids) delete next[id];
        return next;
      });

      for (let offset = 0; offset < ids.length; offset += INVOICE_CONTEXT_BATCH_SIZE) {
        const batch = ids.slice(offset, offset + INVOICE_CONTEXT_BATCH_SIZE)
          .filter((id) => pending.get(id) === request);
        if (batch.length === 0) continue;
        try {
          const result = await getClientPortalAlgaPayInvoiceContextsAction({ invoiceIds: batch });
          if (isBillingActionError(result)) continue;
          const verified = batch.filter((id) => pending.get(id) === request && result[id]);
          if (verified.length === 0) continue;
          setAlgaPayContexts((previous) => {
            const next = { ...previous };
            for (const id of verified) {
              if (pending.get(id) === request) next[id] = result[id];
            }
            return next;
          });
        } catch {
          // This batch stays unverified. Keep successful results from other batches.
        }
      }
    };
    refreshAlgaPayContexts.current = refresh;
    const refreshAll = () => { void refresh(invoiceIds); };
    refreshAll();
    window.addEventListener('focus', refreshAll);
    return () => {
      window.removeEventListener('focus', refreshAll);
      pending.clear();
      refreshAlgaPayContexts.current = null;
    };
  }, [algaPayEnabled, invoices]);

  const handleApproveAlgaPayInvoice = async (invoiceId: string) => {
    const presented = algaPayContexts[invoiceId];
    if (!presented?.delegated) return;
    setApprovingInvoices((prev) => new Set(prev).add(invoiceId));
    try {
      const result = await approveClientPortalAlgaPayInvoiceAction({
        invoiceId,
        expectedAmountMinor: presented.balanceDueMinor,
        expectedRevision: presented.revision,
        expectedCurrencyCode: presented.currencyCode,
      });
      if (isBillingActionError(result)) {
        toast.error(getErrorMessage(result));
      } else {
        toast.success(
          tPortal('invoice.algapayApproved', {
            defaultValue: 'Automatic payment approved for this invoice.',
          }),
        );
      }
    } catch (approveErr) {
      handleError(
        approveErr,
        tPortal('invoice.algapayApproveFailed', {
          defaultValue: 'Could not approve automatic payment. Please try again.',
        }),
      );
    } finally {
      await refreshAlgaPayContexts.current?.([invoiceId]);
      setApprovingInvoices((prev) => {
        const next = new Set(prev);
        next.delete(invoiceId);
        return next;
      });
    }
  };

  // Load selected invoice details
  useEffect(() => {
    if (selectedInvoiceId) {
      const invoice = invoices.find(inv => inv.invoice_id === selectedInvoiceId);
      if (invoice) {
        setSelectedInvoice(invoice);
      } else {
        setSelectedInvoice(null);
      }
    } else {
      setSelectedInvoice(null);
    }
  }, [selectedInvoiceId, invoices]);

  const handleInvoiceClick = (invoice: ClientPortalInvoiceViewModel) => {
    updateUrlParams({
      invoiceId: invoice.invoice_id
    });
  };

  const handleDownloadPdf = async (invoiceId: string) => {
    setError(null);
    setDownloadingInvoices(prev => new Set(prev).add(invoiceId));

    try {
      toast.success(t('invoice.downloadStarted', 'Preparing PDF download...'));
      const result = await downloadClientInvoicePdf(invoiceId);

      if (isBillingActionError(result)) {
        toast.error(getErrorMessage(result));
        return;
      }

      if (result.success && triggerInvoicePdfDownload(result)) {
        toast.success(t('invoice.downloadComplete', 'PDF downloaded successfully.'));
      } else {
        toast.error(result.error || t('invoice.downloadFailed', 'Failed to download PDF. Please try again.'));
      }
    } catch (error) {
      handleError(error, t('invoice.downloadFailed', 'Failed to download PDF. Please try again.'));
    } finally {
      setDownloadingInvoices(prev => {
        const next = new Set(prev);
        next.delete(invoiceId);
        return next;
      });
    }
  };

  const handleSendEmail = async (invoiceId: string) => {
    setError(null);
    setSendingEmails(prev => new Set(prev).add(invoiceId));

    try {
      toast.success(t('invoice.emailStarted', 'Sending invoice email...'));
      const result = await sendClientInvoiceEmail(invoiceId);

      if (isBillingActionError(result)) {
        toast.error(getErrorMessage(result));
        return;
      }

      if (result.success) {
        toast.success(t('invoice.emailSent', 'Invoice email sent successfully.'));
      } else {
        toast.error(result.error || t('invoice.sendEmailFailed', 'Failed to send invoice email. Please try again.'));
      }
    } catch (error) {
      handleError(error, t('invoice.sendEmailFailed', 'Failed to send invoice email. Please try again.'));
    } finally {
      setSendingEmails(prev => {
        const next = new Set(prev);
        next.delete(invoiceId);
        return next;
      });
    }
  };

  const handlePayInvoice = (invoiceId: string) => {
    router.push(`/client-portal/billing/invoices/${invoiceId}/pay`);
  };

  // A credit note is money the MSP owes the client — never payable.
  const isCreditNote = (invoice: ClientPortalInvoiceViewModel): boolean =>
    invoice.invoice_type === 'credit_note' || invoice.total < 0;

  const canShowPayAction = (invoice: ClientPortalInvoiceViewModel) =>
    algaPayResolved &&
    !isOfflinePaymentMethod(invoice.payment_method) &&
    (!algaPayEnabled || algaPayContexts[invoice.invoice_id]?.canPay === true);

  const approvalLabel = (invoiceId: string) => {
    const context = algaPayContexts[invoiceId];
    const action = tPortal('invoice.approveAutopayAction', {
      defaultValue: 'Approve automatic payment',
    });
    return context?.delegated
      ? `${action} (${formatCurrency(context.balanceDueMinor, context.currencyCode)})`
      : action;
  };

  // Check if invoice can be paid online (finalized, not a credit note, not
  // fully covered, and not issued for payment by check or bank transfer)
  const canPayInvoice = (invoice: ClientPortalInvoiceViewModel): boolean => {
    if (autopayContexts[invoice.invoice_id]?.status === 'bank_processing') return false;
    // Voided invoices (stored as 'cancelled') are never payable
    if (isVoidedInvoice(invoice)) return false;
    // A recorded settlement or non-positive canonical balance means there is
    // nothing left to pay, even when finalized_at remains set.
    if (invoice.status === 'paid' || invoice.remaining_balance <= 0) return false;
    if (algaPayEnabled) return canShowPayAction(invoice);
    // Must be finalized
    if (!invoice.finalized_at) return false;
    if (isCreditNote(invoice)) return false;
    if (!canShowPayAction(invoice)) return false;
    return true;
  };

  // Memoize the columns to prevent unnecessary re-creation
  const invoiceColumns: ColumnDefinition<ClientPortalInvoiceViewModel>[] = useMemo(() => [
    {
      title: t('invoice.number'),
      dataIndex: 'invoice_number',
      kind: 'identifier',
      render: (value, record) => {
        const algaPayAuto = algaPayEnabled && !isVoidedInvoice(record) ? algaPayContexts[record.invoice_id]?.autopay : null;
        return (
          <span className="inline-flex items-center gap-toolbar">
            <span>
              {value}
              {!isVoidedInvoice(record) && autopayContexts[record.invoice_id] && (
                <span className="block whitespace-normal text-xs text-muted-foreground">
                  {autopayContexts[record.invoice_id].status === 'bank_processing'
                    ? tPortal('invoice.bankPaymentPending', { defaultValue: 'Bank payment processing' })
                    : tPortal('invoice.autopayWillCharge', {
                    date: formatDate(autopayContexts[record.invoice_id].scheduledFor),
                    brand:
                      autopayContexts[record.invoice_id].brand ??
                      tPortal(autopayContexts[record.invoice_id].type === 'bank_account'
                        ? 'account.billing.bankAccount' : 'account.billing.autopay.cardFallback'),
                    last4: autopayContexts[record.invoice_id].last4,
                  })}
                </span>
              )}
              {!isVoidedInvoice(record) && !autopayContexts[record.invoice_id] && algaPayAuto?.active && (
                <span className="block whitespace-normal text-xs text-muted-foreground">
                  {algaPayAuto.exceedsCap && !algaPayAuto.capApproved
                    ? tPortal('invoice.algapayCapApprovalNeeded', {
                        cap:
                          algaPayAuto.maxAmountMinor !== null
                            ? formatCurrency(algaPayAuto.maxAmountMinor, record.currencyCode)
                            : '',
                        defaultValue:
                          'Exceeds auto-pay cap ({{cap}}) — payer approval required',
                      })
                    : tPortal('invoice.algapayScheduledNotice', {
                        date: algaPayAuto.nextAttemptAt
                          ? formatDate(algaPayAuto.nextAttemptAt)
                          : '',
                        method: algaPayAuto.maskedLabel ?? '',
                        defaultValue: 'Auto-pay scheduled for {{date}} via {{method}}',
                      })}
                </span>
              )}
            </span>
            {algaPayAuto?.exceedsCap && !algaPayAuto.capApproved && (
              <Badge variant="warning">
                {tPortal('invoice.approvalRequiredBadge', { defaultValue: 'Approval required' })}
              </Badge>
            )}
            {algaPayAuto?.exceedsCap && algaPayAuto.capApproved && (
              <Badge variant="success">
                {tPortal('invoice.approvedBadge', { defaultValue: 'Auto-pay approved' })}
              </Badge>
            )}
            {isCreditNote(record) && (
              <Badge variant="secondary">{t('invoice.creditNote', 'Credit note')}</Badge>
            )}
            {record.invoice_type === 'prepayment' && (
              <Badge variant="secondary">{t('invoice.prepayment', 'Prepayment')}</Badge>
            )}
          </span>
        );
      }
    },
    {
      title: t('invoice.date'),
      dataIndex: 'invoice_date',
      kind: 'date',
      keep: 3,
      render: (value) => formatDate(value)
    },
    {
      title: t('invoice.amount'),
      dataIndex: 'total',
      kind: 'number',
      keep: 1,
      render: (value, record) => {
        // Convert cents to dollars and handle potential null/undefined
        const amount = typeof value === 'number' ? value : 0;
        return formatCurrency(amount, record.currencyCode);
      }
    },
    {
      title: t('invoice.status'),
      dataIndex: 'finalized_at',
      kind: 'status',
      keep: 2,
      render: (_value, record) => {
        const displayStatus = invoiceDisplayStatus(record);
        return (
          <Badge variant={displayStatus === 'voided' ? 'secondary' : displayStatus === 'finalized' ? 'success' : 'warning'}>
            {displayStatus === 'voided'
              ? t('invoice.voided', 'Voided')
              : record.status === 'paid'
                ? t('invoice.paid', 'Paid')
                : displayStatus === 'finalized'
                ? t('invoice.finalized')
                : t('invoice.draft')}
          </Badge>
        );
      }
    },
    {
      title: tCommon('common.actions'),
      dataIndex: 'invoice_id',
      kind: 'actions',
      keep: 'always',
      render: (value: string, record: ClientPortalInvoiceViewModel) => (
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button
              id={`invoice-${record.invoice_number}-actions-menu`}
              variant="ghost"
              className="h-control w-control p-0"
              onClick={(e) => e.stopPropagation()}
            >
              <span className="sr-only">{tCommon('actions.openMenu', { defaultValue: 'Open menu' })}</span>
              <MoreVertical className="h-4 w-4" />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end">
            {isVoidedInvoice(record) ? (
              <div
                id={`voided-invoice-${record.invoice_number}-note`}
                className="px-2 py-1.5 text-sm text-muted-foreground"
              >
                {t('invoice.voidedNotPayable', 'Voided – not payable')}
              </div>
            ) : canPayInvoice(record) && (
              <DropdownMenuItem
                id={`pay-invoice-${record.invoice_number}-menu-item`}
                onClick={(e) => {
                  e.stopPropagation();
                  if (canPayInvoice(record)) {
                    handlePayInvoice(record.invoice_id);
                  }
                }}
              >
                <CreditCard className="mr-toolbar h-4 w-4" />
                {t('invoice.pay', 'Pay now')}
              </DropdownMenuItem>
            )}
            {algaPayEnabled && !isVoidedInvoice(record) &&
              algaPayContexts[record.invoice_id]?.autopay?.exceedsCap &&
              !algaPayContexts[record.invoice_id]?.autopay?.capApproved && (
                <DropdownMenuItem
                  id={`approve-algapay-invoice-${record.invoice_number}-menu-item`}
                  disabled={approvingInvoices.has(record.invoice_id)}
                  onClick={(e) => {
                    e.stopPropagation();
                    void handleApproveAlgaPayInvoice(record.invoice_id);
                  }}
                >
                  <CheckCircle2 className="mr-toolbar h-4 w-4" />
                  {approvalLabel(record.invoice_id)}
                </DropdownMenuItem>
              )}
            <DropdownMenuItem
              id={`view-invoice-${record.invoice_number}-menu-item`}
              onClick={(e) => {
                e.stopPropagation();
                handleInvoiceClick(record);
              }}
            >
              <Eye className="mr-toolbar h-4 w-4" />
              {t('invoice.view')}
            </DropdownMenuItem>
            <DropdownMenuItem
              id={`download-invoice-${record.invoice_number}-menu-item`}
              onClick={(e) => {
                e.stopPropagation();
                handleDownloadPdf(record.invoice_id);
              }}
            >
              <Download className="mr-toolbar h-4 w-4" />
              {t('invoice.download')}
            </DropdownMenuItem>
            <DropdownMenuItem
              id={`email-invoice-${record.invoice_number}-menu-item`}
              onClick={(e) => {
                e.stopPropagation();
                handleSendEmail(record.invoice_id);
              }}
            >
              <Mail className="mr-toolbar h-4 w-4" />
              {t('invoice.sendEmail')}
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      )
    }
  ], [formatDate, formatCurrency, t, autopayContexts, algaPayResolved, algaPayEnabled, algaPayContexts, approvingInvoices, tPortal]);

  // Loading state with skeleton
  if (isLoading) {
    return (
      <div id="invoices-loading">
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
    <div id="invoices-content">
      {error && (
        <div className="text-red-500 mb-block">{error}</div>
      )}
      <div id="invoices-table-container">
        <DataTable
          id="client-portal-invoices"
          data={invoices}
          columns={invoiceColumns}
          pagination={true}
          currentPage={currentPage}
          onPageChange={(p) => setCurrentPage(p)}
          pageSize={pageSize}
          onItemsPerPageChange={(size) => {
            setPageSize(size);
            setCurrentPage(1);
          }}
          onRowClick={handleInvoiceClick}
        />
        {invoices.length === 0 && (
          <div className="p-card text-center">
            <p className="text-gray-500">{t('messages.noInvoices', 'No invoices found')}</p>
          </div>
        )}
      </div>

      {selectedInvoice && (
        <div className="pt-block">
          <div className="flex items-center justify-between mb-block">
            <h3 className="text-xl font-semibold">
              {t('invoice.details', 'Invoice details')} - {selectedInvoice.invoice_number}
            </h3>
            <Button
              id="close-invoice-details"
              variant="ghost"
              size="sm"
              onClick={() => updateUrlParams({ invoiceId: null })}
            >
              <X className="h-4 w-4" />
            </Button>
          </div>

          <div className="border rounded-lg bg-[rgb(var(--color-card))] card-elevated overflow-hidden">
            {/* Invoice Preview using same renderer as MSP portal */}
            <ClientInvoicePreview
              invoiceId={selectedInvoice.invoice_id}
              className="p-card"
            />

            <div className="mx-card-x mb-block flex flex-wrap gap-x-block gap-y-fact rounded-md border p-card text-sm">
              <p><span className="font-medium">{t('invoice.status', 'Status')}:</span>{' '}
                {selectedInvoice.status === 'paid' ? t('invoice.paid', 'Paid') : t('invoice.finalized', 'Finalized')}
              </p>
              <p><span className="font-medium">{t('invoice.remainingBalance', 'Remaining')}:</span>{' '}
                {formatCurrency(selectedInvoice.remaining_balance, selectedInvoice.currencyCode)}
              </p>
            </div>

            {/* Show credit information if credits were applied */}
            {selectedInvoice.credit_applied > 0 && (
              <div className="mx-card-x mb-block p-card bg-primary/10 rounded-md">
                <p className="text-primary">
                  {t('invoice.creditAppliedAmount', {
                    amount: formatCurrency(selectedInvoice.credit_applied, selectedInvoice.currencyCode),
                    defaultValue: 'Credit applied: {{amount}}',
                  })}
                </p>
              </div>
            )}

            <InvoiceCreditHistory
              invoiceId={selectedInvoice.invoice_id}
              className="mx-card-x mb-block"
              formatCurrency={formatCurrency}
              formatDate={formatDate}
            />

            {selectedInvoiceServicePeriodSummary ? (
              <div className="mx-card-x mb-block rounded-md bg-slate-50 p-card">
                <p className="text-sm font-medium text-slate-900">
                  {t('invoice.servicePeriod', 'Service period')}: {selectedInvoiceServicePeriodSummary}
                </p>
                <p className="mt-label text-sm text-slate-600">
                  {t(
                    'invoice.paymentSummaryServicePeriods',
                    'Payment settles the invoice balance for these recurring service periods. Open the invoice details below for the full line-by-line breakdown.'
                  )}
                </p>
              </div>
            ) : null}

            {selectedInvoiceAutopay?.active && (
              <div className="mx-card-x mb-block">
                <Alert id={`algapay-invoice-notice-${selectedInvoice.invoice_number}`}>
                  <AlertDescription className="flex flex-wrap items-center justify-between gap-block">
                    <span>
                      {selectedInvoiceAutopay.exceedsCap && !selectedInvoiceAutopay.capApproved
                        ? tPortal('invoice.algapayAboveCapDetail', {
                            cap: selectedInvoiceAutopay.maxAmountMinor !== null
                              ? formatCurrency(selectedInvoiceAutopay.maxAmountMinor, selectedInvoice.currencyCode)
                              : '',
                            method: selectedInvoiceAutopay.maskedLabel ?? '',
                            defaultValue:
                              'This invoice exceeds your auto-pay cap of {{cap}} ({{method}}). Approve automatic payment for this invoice or pay now via the hosted link.',
                          })
                        : tPortal('invoice.algapayScheduledDetail', {
                            date: selectedInvoiceAutopay.nextAttemptAt
                              ? formatDate(selectedInvoiceAutopay.nextAttemptAt)
                              : '',
                            method: selectedInvoiceAutopay.maskedLabel ?? '',
                            defaultValue:
                              'Scheduled for automatic payment on {{date}} using {{method}}.',
                          })}
                    </span>
                    {selectedInvoiceAutopay.exceedsCap && !selectedInvoiceAutopay.capApproved && (
                        <Button
                          id={`approve-algapay-invoice-${selectedInvoice.invoice_number}`}
                          size="sm"
                          disabled={approvingInvoices.has(selectedInvoice.invoice_id)}
                          onClick={() => void handleApproveAlgaPayInvoice(selectedInvoice.invoice_id)}
                        >
                          <CheckCircle2 className="mr-toolbar h-4 w-4" />
                          {approvalLabel(selectedInvoice.invoice_id)}
                        </Button>
                      )}
                  </AlertDescription>
                </Alert>
              </div>
            )}

            {/* Action buttons */}
            <div className="p-card border-t bg-gray-50 flex justify-end space-x-toolbar">
              <Button
                id={`send-email-invoice-${selectedInvoice.invoice_number}`}
                variant="outline"
                disabled={sendingEmails.has(selectedInvoice.invoice_id)}
                onClick={() => handleSendEmail(selectedInvoice.invoice_id)}
              >
                <Mail className="mr-toolbar h-4 w-4" />
                {sendingEmails.has(selectedInvoice.invoice_id)
                  ? t('invoice.sending', { defaultValue: 'Sending...' })
                  : t('invoice.sendEmail', { defaultValue: 'Send as email' })}
              </Button>
              <Button
                id={`download-invoice-${selectedInvoice.invoice_number}`}
                variant="outline"
                disabled={downloadingInvoices.has(selectedInvoice.invoice_id)}
                onClick={() => handleDownloadPdf(selectedInvoice.invoice_id)}
              >
                <Download className="mr-toolbar h-4 w-4" />
                {downloadingInvoices.has(selectedInvoice.invoice_id)
                  ? t('invoice.preparing', { defaultValue: 'Preparing...' })
                  : t('invoice.download', { defaultValue: 'Download PDF' })}
              </Button>
              {isVoidedInvoice(selectedInvoice) ? (
                <Badge variant="secondary" id={`voided-invoice-${selectedInvoice.invoice_number}-badge`}>
                  {t('invoice.voidedNotPayable', 'Voided – not payable')}
                </Badge>
              ) : canPayInvoice(selectedInvoice) && (
                <Button
                  id={`pay-invoice-${selectedInvoice.invoice_number}`}
                  onClick={() => handlePayInvoice(selectedInvoice.invoice_id)}
                >
                  <CreditCard className="mr-toolbar h-4 w-4" />
                  {t('invoice.pay', { defaultValue: 'Pay now' })}
                </Button>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
});

// Add display name for debugging
InvoicesTab.displayName = 'InvoicesTab';

export default InvoicesTab;
