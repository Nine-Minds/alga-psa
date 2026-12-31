'use client';

import { ActionTrigger } from '@alga-psa/ui/components/ActionSurface';
import React, { useEffect, useMemo, useRef, useState } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { toast } from 'react-hot-toast';
import { Receipt, ExternalLink } from 'lucide-react';
import { Button } from '@alga-psa/ui/components/Button';
import { Checkbox } from '@alga-psa/ui/components/Checkbox';
import { Dialog } from '@alga-psa/ui/components/Dialog';
import { Alert, AlertDescription } from '@alga-psa/ui/components/Alert';
import { Form } from '@alga-psa/ui/components/Form';
import { FormActions } from '@alga-psa/ui/components/FormActions';
import { FormField } from '@alga-psa/ui/components/FormField';
import { FormSection } from '@alga-psa/ui/components/FormSection';
import { useFormatters, useTranslation } from '@alga-psa/ui/lib/i18n/client';
import {
  getErrorMessage,
  isActionMessageError,
  isActionPermissionError,
  type ActionMessageError,
  type ActionPermissionError,
} from '@alga-psa/ui/lib/errorHandling';
import {
  generateTicketInvoice,
  getTicketBillableItems,
  getTicketInvoices,
  type TicketBillableItems,
  type TicketInvoiceSummary,
} from '../../actions/ticketInvoiceActions';
import { translateManualInvoiceFailure } from '../billing-dashboard/manualInvoiceErrorTranslation';

type QuickInvoiceTicket = {
  ticket_id?: string;
  ticket_number?: string | null;
  title?: string | null;
};

interface QuickInvoiceTicketDialogProps {
  ticket: QuickInvoiceTicket;
  id?: string;
  disabled?: boolean;
}

const isReturnedActionError = (
  value: unknown,
): value is ActionMessageError | ActionPermissionError =>
  isActionMessageError(value) || isActionPermissionError(value);

export default function QuickInvoiceTicketDialog({
  ticket,
  id = 'ticket-details',
  disabled = false,
}: QuickInvoiceTicketDialogProps) {
  const { t } = useTranslation('msp/invoicing');
  const { formatCurrency } = useFormatters();
  const router = useRouter();

  const [isOpen, setIsOpen] = useState(false);
  const [isLoading, setIsLoading] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [billable, setBillable] = useState<TicketBillableItems | null>(null);
  const [existingInvoices, setExistingInvoices] = useState<TicketInvoiceSummary[]>([]);
  const [selectedKeys, setSelectedKeys] = useState<Set<string>>(new Set());
  const submitting = useRef(false);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [createdInvoiceId, setCreatedInvoiceId] = useState<string | null>(null);

  const ticketId = ticket.ticket_id;

  useEffect(() => {
    if (!isOpen || !ticketId) return;
    let cancelled = false;
    setCreatedInvoiceId(null);
    setSubmitError(null);
    setBillable(null);
    setSelectedKeys(new Set());
    setExistingInvoices([]);
    setIsLoading(true);
    setLoadError(null);
    const load = async () => {
      try {
        const [itemsResult, invoicesResult] = await Promise.all([
          getTicketBillableItems(ticketId),
          getTicketInvoices(ticketId),
        ]);
        if (cancelled) return;

        if (isReturnedActionError(itemsResult)) {
          setLoadError(getErrorMessage(itemsResult));
          setBillable(null);
        } else {
          setBillable(itemsResult);
          const allKeys = new Set<string>([
            ...itemsResult.timeItems.map((item) => `time:${item.id}`),
            ...itemsResult.materialItems.map((item) => `material:${item.id}`),
            ...itemsResult.fixedFeeItems.map((item) => `fixed:${item.id}`),
          ]);
          setSelectedKeys(allKeys);
        }

        setExistingInvoices(isReturnedActionError(invoicesResult) ? [] : invoicesResult);
      } catch (error) {
        if (!cancelled) setLoadError(getErrorMessage(error));
      } finally {
        if (!cancelled) setIsLoading(false);
      }
    };
    void load();
    return () => { cancelled = true; };
  }, [isOpen, ticketId]);

  const timeItems = billable?.timeItems ?? [];
  const materialItems = billable?.materialItems ?? [];
  const fixedFeeItems = billable?.fixedFeeItems ?? [];
  const currencyCode = billable?.currencyCode ?? 'USD';

  const toggle = (key: string) => {
    setSelectedKeys((prev) => {
      const next = new Set(prev);
      if (next.has(key)) {
        next.delete(key);
      } else {
        next.add(key);
      }
      return next;
    });
  };

  const selectedTotal = useMemo(() => {
    let total = 0;
    for (const item of timeItems) {
      if (selectedKeys.has(`time:${item.id}`)) total += item.amount;
    }
    for (const item of materialItems) {
      if (selectedKeys.has(`material:${item.id}`)) total += item.amount;
    }
    for (const item of fixedFeeItems) {
      if (selectedKeys.has(`fixed:${item.id}`)) total += item.amount;
    }
    return total;
  }, [selectedKeys, timeItems, materialItems, fixedFeeItems]);

  const selectedCount = useMemo(() => {
    const timeCount = timeItems.filter((item) => selectedKeys.has(`time:${item.id}`)).length;
    const materialCount = materialItems.filter((item) => selectedKeys.has(`material:${item.id}`)).length;
    return timeCount + materialCount + fixedFeeItems.filter((item) => selectedKeys.has(`fixed:${item.id}`)).length;
  }, [selectedKeys, timeItems, materialItems, fixedFeeItems]);

  const handleCreate = async () => {
    if (!isOpen || !ticketId || isLoading || loadError || !billable || createdInvoiceId || submitting.current) return;
    if (selectedCount === 0) {
      setSubmitError(t('common:form.missing.selectItem', { defaultValue: 'Select at least one item.' }));
      return;
    }
    submitting.current = true;
    setIsSubmitting(true);
    setSubmitError(null);
    try {
      const timeEntryIds = timeItems
        .filter((item) => selectedKeys.has(`time:${item.id}`))
        .map((item) => item.id);
      const materialIds = materialItems
        .filter((item) => selectedKeys.has(`material:${item.id}`))
        .map((item) => item.id);

      const fixedFeeIds = fixedFeeItems.filter((item) => selectedKeys.has(`fixed:${item.id}`)).map((item) => item.id);
      // Send the versions the user reviewed so an entry edited since loading is rejected, not billed.
      const sourceVersions = Object.fromEntries([...materialItems, ...fixedFeeItems]
        .filter((item) => materialIds.includes(item.id) || fixedFeeIds.includes(item.id))
        .map((item) => [item.id, item.version]));
      const result = await generateTicketInvoice({ ticketId, timeEntryIds, materialIds, fixedFeeIds, sourceVersions });

      if (result.success) {
        setCreatedInvoiceId(result.invoice.invoice_id);
        setExistingInvoices((prev) => [
          {
            invoiceId: result.invoice.invoice_id,
            invoiceNumber: result.invoice.invoice_number,
            status: result.invoice.status,
            totalAmount: result.invoice.total_amount,
            currencyCode: result.invoice.currencyCode,
            invoiceDate: '',
          },
          ...prev,
        ]);
        toast.success(t('quickInvoice.created', { defaultValue: 'Invoice created' }));
        // Client-loaded charge cards (fixed-fee services) do not ride the RSC refresh;
        // tell them to reload so billed entries show as billed and locked.
        window.dispatchEvent(new CustomEvent('alga:ticket-charges-changed', { detail: { ticketId } }));
        router.refresh();
      } else {
        setSubmitError(translateManualInvoiceFailure(t, result));
      }
    } catch (error) {
      setSubmitError(getErrorMessage(error));
    } finally {
      submitting.current = false;
      setIsSubmitting(false);
    }
  };

  const hasItems = timeItems.length > 0 || materialItems.length > 0 || fixedFeeItems.length > 0;

  return (
    <>
      <ActionTrigger
        id={`${id}-quick-invoice-button`}
        onClick={() => {
          setIsLoading(true);
          setIsOpen(true);
        }}
        disabled={disabled || !ticketId}
        icon={<Receipt />}
        label={t('quickInvoice.action', { defaultValue: 'Quick invoice' })}
      />

      <Dialog
        isOpen={isOpen}
        onClose={() => setIsOpen(false)}
        title={t('quickInvoice.title', { defaultValue: 'Quick invoice this ticket' })}
        width="sections"
        footer={
          createdInvoiceId ? (
            <>
              <Button id={`${id}-quick-invoice-close-button`} variant="outline" onClick={() => setIsOpen(false)}>
                {t('quickInvoice.done', { defaultValue: 'Done' })}
              </Button>
              <Link href={`/msp/invoices/${createdInvoiceId}`}>
                <Button id={`${id}-quick-invoice-view-button`}>
                  {t('quickInvoice.viewInvoice', { defaultValue: 'View invoice' })}
                  <ExternalLink className="ml-toolbar h-4 w-4" />
                </Button>
              </Link>
            </>
          ) : isLoading || loadError || !hasItems ? undefined : (
            <FormActions
              id="quick-invoice-ticket"
              cancelId={`${id}-quick-invoice-cancel-button`}
              saveId={`${id}-quick-invoice-create-button`}
              mode="create"
              isSaving={isSubmitting}
              onCancel={() => setIsOpen(false)}
              form="quick-invoice-ticket-form"
              extra={
                <p className="text-sm text-[rgb(var(--color-text-600))]">
                  {t('quickInvoice.selectedTotal', { defaultValue: 'Selected total' })}:{' '}
                  <span className="font-semibold text-[rgb(var(--color-text-900))]">
                    {formatCurrency(selectedTotal / 100, currencyCode)}
                  </span>
                </p>
              }
            />
          )
        }
      >
        <Form id="quick-invoice-ticket-form" onSubmit={() => void handleCreate()} error={submitError}>
          {isLoading ? (
            <p className="text-sm text-[rgb(var(--color-text-600))]">
              {t('quickInvoice.loading', { defaultValue: 'Loading billable items…' })}
            </p>
          ) : loadError ? (
            <Alert variant="destructive">
              <AlertDescription>{loadError}</AlertDescription>
            </Alert>
          ) : createdInvoiceId ? (
            <Alert variant="success">
              <AlertDescription>
                {t('quickInvoice.createdDetail', {
                  defaultValue: 'The invoice was created and linked to this ticket.',
                })}
              </AlertDescription>
            </Alert>
          ) : (
            <>
              {(billable?.excludedMaterialCount ?? 0) > 0 ? (
                <Alert variant="warning">
                  <AlertDescription>
                    {t('quickInvoice.currencyExcluded', {
                      count: billable?.excludedMaterialCount ?? 0,
                      currency: currencyCode,
                      defaultValue: '{{count}} product(s) excluded because their currency differs from {{currency}}.',
                    })}
                  </AlertDescription>
                </Alert>
              ) : null}
              {!hasItems ? (
                <p className="text-sm text-[rgb(var(--color-text-600))]">
                  {t('quickInvoice.empty', {
                    defaultValue: 'There are no unbilled items on this ticket.',
                  })}
                </p>
              ) : null}

              {timeItems.length > 0 ? (
                <FormSection
                  title={t('quickInvoice.billableTime', { defaultValue: 'Billable time' })}
                  description={t('quickInvoice.sections.billableTime', { defaultValue: 'Time entries on this ticket that are not on an invoice yet.' })}
                >
                  <div className="divide-y divide-[rgb(var(--color-border-200))] rounded-md border border-[rgb(var(--color-border-200))]">
                    {timeItems.map((item) => (
                      <div key={item.id} className="flex items-center gap-toolbar px-3 py-2">
                        <div className="min-w-0 flex-1">
                          <FormField layout="inline" label={item.serviceName || t('quickInvoice.unknownService', { defaultValue: 'Billable item' })}>
                            <Checkbox
                              id={`quick-invoice-time-${item.id}`}
                              checked={selectedKeys.has(`time:${item.id}`)}
                              onChange={() => toggle(`time:${item.id}`)}
                              skipRegistration
                            />
                          </FormField>
                          <div className="text-xs text-[rgb(var(--color-text-500))]">
                            {item.entryDate
                              ? new Date(item.entryDate).toLocaleDateString()
                              : null}
                          </div>
                        </div>
                        <div className="whitespace-nowrap text-right text-sm text-[rgb(var(--color-text-700))]">
                          {(item.billableMinutes / 60).toFixed(2)} h ×{' '}
                          {formatCurrency(item.rate / 100, currencyCode)}
                        </div>
                        <div className="w-24 whitespace-nowrap text-right text-sm font-medium text-[rgb(var(--color-text-900))]">
                          {formatCurrency(item.amount / 100, currencyCode)}
                        </div>
                      </div>
                    ))}
                  </div>
                </FormSection>
              ) : null}

              {(billable?.excludedFixedFeeCount ?? 0) > 0 && (
                <Alert><AlertDescription>{t('quickInvoice.excludedFixedFees', { count: billable!.excludedFixedFeeCount })}</AlertDescription></Alert>
              )}
              {fixedFeeItems.length > 0 && (
                <FormSection
                  title={t('quickInvoice.fixedFeeServices')}
                  description={t('quickInvoice.sections.fixedFeeServices', { defaultValue: 'Services with one fixed price that were added to this ticket.' })}
                >
                  <div className="divide-y divide-[rgb(var(--color-border-200))] rounded-md border border-[rgb(var(--color-border-200))]">
                    {fixedFeeItems.map((item) => (
                      <div key={item.id} className="flex items-center gap-toolbar px-3 py-2">
                        <div className="min-w-0 flex-1">
                          <FormField layout="inline" label={item.description || item.serviceName || ''}>
                            <Checkbox id={`quick-invoice-fixed-fee-${item.id}`}
                              checked={selectedKeys.has(`fixed:${item.id}`)} onChange={() => toggle(`fixed:${item.id}`)} skipRegistration />
                          </FormField>
                          <div className="text-xs text-[rgb(var(--color-text-500))]">{item.quantity} × {formatCurrency(item.rate / 100, currencyCode)}</div>
                        </div>
                        <div className="text-right text-sm font-medium">{formatCurrency(item.amount / 100, currencyCode)}</div>
                      </div>
                    ))}
                  </div>
                </FormSection>
              )}
              {materialItems.length > 0 ? (
                <FormSection
                  title={t('quickInvoice.products', { defaultValue: 'Products' })}
                  description={t('quickInvoice.sections.products', { defaultValue: 'Products that were added to this ticket and are not on an invoice yet.' })}
                >
                  <div className="divide-y divide-[rgb(var(--color-border-200))] rounded-md border border-[rgb(var(--color-border-200))]">
                    {materialItems.map((item) => (
                      <div key={item.id} className="flex items-center gap-toolbar px-3 py-2">
                        <div className="min-w-0 flex-1">
                          <FormField layout="inline" label={item.description || item.serviceName || t('quickInvoice.unknownService', { defaultValue: 'Billable item' })}>
                            <Checkbox
                              id={`quick-invoice-material-${item.id}`}
                              checked={selectedKeys.has(`material:${item.id}`)}
                              onChange={() => toggle(`material:${item.id}`)}
                              skipRegistration
                            />
                          </FormField>
                          <div className="text-xs text-[rgb(var(--color-text-500))]">
                            {item.quantity} × {formatCurrency(item.rate / 100, currencyCode)}
                          </div>
                        </div>
                        <div className="w-24 whitespace-nowrap text-right text-sm font-medium text-[rgb(var(--color-text-900))]">
                          {formatCurrency(item.amount / 100, currencyCode)}
                        </div>
                      </div>
                    ))}
                  </div>
                </FormSection>
              ) : null}

              {existingInvoices.length > 0 ? (
                <FormSection
                  title={t('quickInvoice.existingInvoices', { defaultValue: 'Invoices for this ticket' })}
                  description={t('quickInvoice.sections.existingInvoices', { defaultValue: 'Invoices that already hold items of this ticket.' })}
                >
                  <ul className="space-y-fact text-sm">
                    {existingInvoices.map((invoice) => (
                      <li key={invoice.invoiceId} className="flex items-center gap-toolbar">
                        <Link
                          href={`/msp/invoices/${invoice.invoiceId}`}
                          className="text-[rgb(var(--color-primary-600))] hover:underline"
                        >
                          {invoice.invoiceNumber}
                        </Link>
                        <span className="text-[rgb(var(--color-text-600))]">
                          {formatCurrency(invoice.totalAmount / 100, invoice.currencyCode)}
                        </span>
                        <span className="text-xs uppercase text-[rgb(var(--color-text-500))]">
                          {invoice.status}
                        </span>
                      </li>
                    ))}
                  </ul>
                </FormSection>
              ) : null}
            </>
          )}
        </Form>
      </Dialog>
    </>
  );
}
