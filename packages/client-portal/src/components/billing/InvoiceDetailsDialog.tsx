'use client';

/* eslint-disable custom-rules/no-feature-to-feature-imports -- Client portal invoice details intentionally reuses billing feature presentation helpers for the shared location-grouped layout. */

import React, { useState, useEffect, useMemo } from 'react';
import { Button } from '@alga-psa/ui/components/Button';
import { Dialog, DialogContent } from '@alga-psa/ui/components/Dialog';
import type { InvoiceViewModel, IInvoiceTemplate, IInvoiceCharge } from '@alga-psa/types';
import { Skeleton } from '@alga-psa/ui/components/Skeleton';
import { Badge } from '@alga-psa/ui/components/Badge';
import { Download, X, Mail } from 'lucide-react';
import {
  getClientInvoiceById,
  getClientInvoiceLicenceBreakdown,
  downloadClientInvoicePdf,
  sendClientInvoiceEmail,
  type ClientInvoiceLicenceBreakdown,
} from '@alga-psa/client-portal/actions';
import { useFeatureFlag } from '@alga-psa/ui/hooks/useFeatureFlag';
import { getActiveClientLocationsForBilling, type BillingLocationSummary } from '@alga-psa/billing/actions/billingClientLocationActions';
import { buildBundleComponents } from '@alga-psa/billing/lib/invoiceBundleComponents/components';
import {
  isBundleParentRoleBlank,
  resolveBundleRowCells,
  type BundleCellFormatters,
  type BundleRowRole,
  type ResolvedBundleCell,
} from '@alga-psa/billing/lib/invoiceBundleComponents/layoutCells';
import { invoiceDisplayStatus, isVoidedInvoice } from '@alga-psa/shared/billingClients/invoiceDisplayStatus';
import { triggerInvoicePdfDownload } from './invoicePdfDownload';
import InvoiceCreditHistory from './InvoiceCreditHistory';
import {
  LocationAddress,
  buildLocationGroups,
  shouldShowLocationGroups,
  type LocationGroupEntry,
} from '@alga-psa/billing/components/billing-dashboard/locations';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import toast from 'react-hot-toast';
import { getErrorMessage, handleError, isActionMessageError, isActionPermissionError } from '@alga-psa/ui/lib/errorHandling';

interface InvoiceDetailsDialogProps {
  invoiceId: string | null;
  isOpen: boolean;
  onClose: () => void;
  formatCurrency: (amount: number, currencyCode?: string) => string;
  formatDate: (date: string | { toString(): string } | undefined | null) => string;
};

const isBillingActionError = (
  value: unknown
): value is { readonly actionError: string } | { readonly permissionError: string } =>
  isActionMessageError(value) || isActionPermissionError(value);

const formatLicenceQuantity = (quantity: string | number): string => {
  const trimmed = String(quantity ?? '').trim();
  if (!trimmed) return '0';
  if (!/^-?\d+(?:\.\d+)?$/.test(trimmed)) return trimmed;
  if (!trimmed.includes('.')) return trimmed === '-0' ? '0' : trimmed;
  const normalized = trimmed.replace(/(\.\d*?[1-9])0+$/, '$1').replace(/\.0+$/, '');
  return normalized === '-0' ? '0' : normalized;
};

const InvoiceDetailsDialog: React.FC<InvoiceDetailsDialogProps> = React.memo(({
  invoiceId,
  isOpen,
  onClose,
  formatCurrency,
  formatDate
}) => {
  const [invoice, setInvoice] = useState<InvoiceViewModel | null>(null);
  const [isLoading, setIsLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [isDownloading, setIsDownloading] = useState(false);
  const [isSendingEmail, setIsSendingEmail] = useState(false);
  const [clientLocations, setClientLocations] = useState<BillingLocationSummary[]>([]);
  const [licenceBreakdown, setLicenceBreakdown] = useState<ClientInvoiceLicenceBreakdown | null>(null);
  const { t } = useTranslation('features/billing');
  const { t: tCommon } = useTranslation('common');
  const {
    enabled: marketplaceCoreFlagEnabled,
    loading: marketplaceCoreFlagLoading,
    error: marketplaceCoreFlagError,
  } = useFeatureFlag('marketplace-core', { defaultValue: false });
  const licenceBreakdownFeatureEnabled =
    marketplaceCoreFlagEnabled && !marketplaceCoreFlagLoading && !marketplaceCoreFlagError;

  const formatServicePeriodRange = (
    start: string | null | undefined,
    end: string | null | undefined
  ): string | null => {
    if (!start || !end) {
      return null;
    }

    return `${formatDate(start)} - ${formatDate(end)}`;
  };

  const renderRecurringDetailPeriods = (
    periods: Array<{
      service_period_start?: string | null;
      service_period_end?: string | null;
      billing_timing?: 'arrears' | 'advance' | null;
    }> | undefined
  ) => {
    if (!periods || periods.length === 0) {
      return null;
    }

    const renderedPeriods = periods
      .map((period) => ({
        start: period.service_period_start ?? null,
        end: period.service_period_end ?? null,
        label: formatServicePeriodRange(period.service_period_start, period.service_period_end),
        timing: period.billing_timing,
      }))
      .filter((period): period is {
        start: string | null;
        end: string | null;
        label: string;
        timing: 'arrears' | 'advance' | null | undefined;
      } => Boolean(period.label))
      .sort((left, right) => {
        if (left.start !== right.start) {
          return String(left.start ?? '').localeCompare(String(right.start ?? ''));
        }
        return String(left.end ?? '').localeCompare(String(right.end ?? ''));
      });

    if (renderedPeriods.length === 0) {
      return null;
    }

    // Portal policy:
    // - multi-detail recurring rows render the canonical detail list
    // - single-detail recurring rows render one "Service Period" line
    // - rows with no canonical detail list fall back to parent summary fields elsewhere below
    if (renderedPeriods.length === 1) {
      return (
        <div className="text-xs text-muted-foreground">
          {t('invoice.servicePeriod', 'Service period')}: {renderedPeriods[0].label}
        </div>
      );
    }

    return (
      <div className="text-xs text-muted-foreground">
        <div>{t('invoice.servicePeriods', 'Service periods')}:</div>
          <ul className="list-disc pl-indent">
            {renderedPeriods.map((period) => (
              <li key={`${period.label}:${period.timing ?? 'none'}`}>{period.label}</li>
            ))}
        </ul>
      </div>
    );
  };

  const renderFinancialArtifactNote = (item: InvoiceViewModel['invoice_charges'][number]) => {
    const hasSummaryRange = Boolean(
      formatServicePeriodRange(item.service_period_start, item.service_period_end)
    );
    const hasRecurringDetails = Boolean(item.recurring_detail_periods?.length);

    if (hasSummaryRange || hasRecurringDetails) {
      return null;
    }

    if (item.is_manual) {
      return (
        <div className="text-xs text-muted-foreground">
          {t('invoice.financialOnlyLine', 'Financial-only line. No recurring service period.')}
        </div>
      );
    }

    return null;
  };

  // Fetch invoice details when dialog opens
  useEffect(() => {
    const fetchInvoiceDetails = async () => {
      if (!isOpen || !invoiceId) {
        setInvoice(null);
        return;
      }

      setIsLoading(true);
      setError(null);
      try {
        const invoiceData = await getClientInvoiceById(invoiceId);
        if (isBillingActionError(invoiceData)) {
          setInvoice(null);
          setError(getErrorMessage(invoiceData));
          return;
        }
        setInvoice(invoiceData);
      } catch (err) {
        console.error('Error fetching invoice details:', err);
        setError(t('invoice.loadFailed', 'Failed to load invoice details. Please try again.'));
      } finally {
        setIsLoading(false);
      }
    };

    fetchInvoiceDetails();
  }, [isOpen, invoiceId]);

  // Hydrate client_locations lookup so we can render a grouped layout when
  // the invoice's items span ≥2 distinct locations. Scoped to the invoice's
  // client — tenant filtering is enforced inside the server action.
  useEffect(() => {
    let cancelled = false;
    const run = async () => {
      const clientId = invoice?.client_id;
      if (!clientId) {
        setClientLocations([]);
        return;
      }
      try {
        const locations = await getActiveClientLocationsForBilling(clientId);
        if (isActionPermissionError(locations) || isActionMessageError(locations)) {
          if (!cancelled) setClientLocations([]);
          return;
        }
        if (!cancelled) setClientLocations(locations);
      } catch (locationError) {
        console.error('Failed to load client locations for invoice details:', locationError);
        if (!cancelled) setClientLocations([]);
      }
    };
    void run();
    return () => {
      cancelled = true;
    };
  }, [invoice?.client_id]);

  // Load optional customer-safe marketplace licence breakdown strictly from
  // the saved S12 snapshot when `marketplace-core` is enabled.
  useEffect(() => {
    let cancelled = false;
    const loadLicenceBreakdown = async () => {
      if (!isOpen || !invoiceId || !invoice || !licenceBreakdownFeatureEnabled) {
        setLicenceBreakdown(null);
        return;
      }

      try {
        const result = await getClientInvoiceLicenceBreakdown(invoiceId);
        if (cancelled) return;
        if (
          isBillingActionError(result) ||
          !result ||
          !Array.isArray(result.segments) ||
          result.segments.length === 0
        ) {
          setLicenceBreakdown(null);
          return;
        }
        setLicenceBreakdown(result);
      } catch (breakdownError) {
        console.error('Failed to load invoice licence breakdown:', breakdownError);
        if (!cancelled) {
          setLicenceBreakdown(null);
        }
      }
    };

    void loadLicenceBreakdown();
    return () => {
      cancelled = true;
    };
  }, [isOpen, invoiceId, invoice, licenceBreakdownFeatureEnabled]);

  const handleDownloadPdf = async () => {
    if (!invoiceId) return;

    setError(null);
    setIsDownloading(true);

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
      setIsDownloading(false);
    }
  };

  const handleSendEmail = async () => {
    if (!invoiceId) return;

    setError(null);
    setIsSendingEmail(true);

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
      setIsSendingEmail(false);
    }
  };

  // Memoize the invoice details content to prevent unnecessary re-renders
  const invoiceContent = useMemo(() => {
    if (!invoice) return null;

    const charges = invoice.invoice_charges ?? [];
    const useLocationGrouping = shouldShowLocationGroups(charges);
    const locationGroups: LocationGroupEntry<IInvoiceCharge>[] = useLocationGrouping
      ? buildLocationGroups(charges, clientLocations)
      : [];

    // Bundle component rows, drawn the way the client's resolved template draws
    // them: its childRows cells decide what each column shows, and its
    // parentBlankColumns decide which bundle-row cells go blank. The server
    // sends bundle data (and the layout) only when that template renders
    // component rows, and amounts only when it binds a component price.
    const layout = invoice.bundle_rows_layout ?? null;
    const bundleOf = (item: IInvoiceCharge) => {
      if (!layout) return null;
      const bundle = buildBundleComponents(item.bundle_presentation ?? null, {
        includePricing: Boolean(item.bundle_component_amounts),
        amounts: item.bundle_component_amounts ?? null,
      });
      return bundle?.hasComponents ? bundle : null;
    };
    const parentBlank = (item: IInvoiceCharge, role: BundleRowRole) =>
      isBundleParentRoleBlank(layout, role) && Boolean(bundleOf(item));
    const cellFormatters: BundleCellFormatters = {
      currency: (amount) => formatCurrency(amount, invoice.currencyCode),
      number: (value) => String(value),
      date: (value) => formatDate(value),
      dateRange: (start, end) => (end ? formatServicePeriodRange(start, end) ?? formatDate(start) : formatDate(start)),
    };
    const renderBundleCell = (cell: ResolvedBundleCell | null, lead: boolean) => {
      if (!cell) return lead ? '\u2022' : null;
      return (
        <>
          {cell.change ? (
            <span className={cell.change > 0 ? 'mr-toolbar font-semibold text-green-700' : 'mr-toolbar font-semibold text-red-700'}>
              {cell.change > 0 ? '+' : '\u2212'}{Math.abs(cell.change)}
            </span>
          ) : null}
          {cell.lines.length === 0 && lead ? '\u2022' : null}
          {cell.lines.map((line, lineIdx) => {
            const text = `${lead && lineIdx === 0 ? '\u2022 ' : ''}${line.text}`;
            if (cell.change) return <span key={lineIdx} className={lineIdx > 0 ? 'ml-toolbar text-xs' : undefined}>{text}</span>;
            return <div key={lineIdx} className={lineIdx > 0 || line.supplemental ? 'text-xs' : undefined}>{text}</div>;
          })}
        </>
      );
    };
    const renderBundleRows = (item: IInvoiceCharge, idx: number, keyPrefix: string) => {
      const bundle = bundleOf(item);
      if (!bundle || !layout) return null;
      return bundle.components.map((component, componentIdx) => {
        const cells = resolveBundleRowCells(layout, component, item as unknown as Record<string, unknown>, cellFormatters);
        return (
          <tr
            key={`${keyPrefix}-${idx}-component-${componentIdx}`}
            data-automation-id={`invoice-line-item-${keyPrefix}-${idx}-component-${componentIdx}`}
            className="text-sm text-muted-foreground"
          >
            <td className="px-cell-x py-list-row"><div className="pl-indent">{renderBundleCell(cells.description, true)}</div></td>
            <td className="px-cell-x py-list-row">{renderBundleCell(cells.quantity, false)}</td>
            <td className="px-cell-x py-list-row">{renderBundleCell(cells.unitPrice, false)}</td>
            <td className="px-cell-x py-list-row">{renderBundleCell(cells.total, false)}</td>
          </tr>
        );
      });
    };

    // One consistent row renderer so both the flat layout and the per-location
    // tables agree on column formatting / service-period badging.
    const renderChargeRow = (item: IInvoiceCharge, idx: number, keyPrefix: string) => {
      const bundle = bundleOf(item);
      return (
      <tr key={`${keyPrefix}-${idx}`} data-automation-id={`invoice-line-item-${keyPrefix}-${idx}`}>
        <td className="px-cell-x py-list-row">
          <div className="space-y-fact">
            <div className="flex items-center gap-toolbar">
              <span>{item.description}</span>
              {item.service_item_kind === 'product' ? (
                <Badge variant="secondary">{t('invoice.productBadge', { defaultValue: 'Product' })}</Badge>
              ) : null}
              {item.billing_timing ? (
                <Badge variant="outline">
                  {item.billing_timing === 'advance'
                    ? t('invoice.advanceTiming', 'Advance')
                    : t('invoice.arrearsTiming', 'Arrears')}
                </Badge>
              ) : null}
              {item.service_item_kind === 'product' && item.service_sku ? (
                <span className="text-xs text-muted-foreground">{item.service_sku}</span>
              ) : null}
            </div>
            {bundle?.subtitle ? (
              <div className="text-xs text-muted-foreground">{bundle.subtitle}</div>
            ) : null}
            {item.recurring_detail_periods && item.recurring_detail_periods.length > 0
              ? renderRecurringDetailPeriods(item.recurring_detail_periods)
              : formatServicePeriodRange(item.service_period_start, item.service_period_end) ? (
                  <div className="text-xs text-muted-foreground">
                    {t('invoice.servicePeriod', 'Service period')}: {formatServicePeriodRange(item.service_period_start, item.service_period_end)}
                  </div>
                ) : renderFinancialArtifactNote(item)}
          </div>
        </td>
        <td className="px-cell-x py-list-row">{parentBlank(item, 'quantity') ? null : item.quantity}</td>
        <td className="px-cell-x py-list-row">{parentBlank(item, 'unitPrice') ? null : formatCurrency(item.unit_price, invoice.currencyCode)}</td>
        <td className="px-cell-x py-list-row">{parentBlank(item, 'total') ? null : formatCurrency(item.net_amount ?? item.total_price, invoice.currencyCode)}</td>
      </tr>
      );
    };

    const renderChargesTable = (rows: IInvoiceCharge[], keyPrefix: string) => (
      <table className="min-w-full divide-y divide-gray-200 mt-head">
        <thead>
          <tr>
            <th className="px-cell-x py-list-row text-left text-xs font-medium text-gray-500 uppercase">{t('invoice.description', 'Description')}</th>
            <th className="px-cell-x py-list-row text-left text-xs font-medium text-gray-500 uppercase">{t('invoice.quantity', 'Quantity')}</th>
            <th className="px-cell-x py-list-row text-left text-xs font-medium text-gray-500 uppercase">{t('invoice.unitPrice', 'Unit price')}</th>
            <th className="px-cell-x py-list-row text-left text-xs font-medium text-gray-500 uppercase">{t('invoice.total', 'Total')}</th>
          </tr>
        </thead>
        <tbody className="divide-y divide-gray-200">
          {rows.length > 0
            ? rows.map((item, idx) => (
                <React.Fragment key={`${keyPrefix}-${idx}`}>
                  {renderChargeRow(item, idx, keyPrefix)}
                  {renderBundleRows(item, idx, keyPrefix)}
                </React.Fragment>
              ))
            : (
                <tr>
                  <td colSpan={4} className="px-cell-x py-list-row text-center text-gray-500">
                    {t('invoice.noLineItems', 'No line items available')}
                  </td>
                </tr>
              )}
        </tbody>
      </table>
    );

    return (
      <>
        <div className="space-y-block">
          <div className="grid grid-cols-2 gap-block">
            <div>
              <p className="text-sm font-medium text-gray-500">{t('invoice.number', 'Invoice #')}</p>
              <p className="mt-fact inline-flex items-center gap-toolbar">
                {invoice.invoice_number}
                {(invoice.invoice_type === 'credit_note' || invoice.total < 0) && (
                  <Badge variant="secondary">{t('invoice.creditNote', 'Credit note')}</Badge>
                )}
                {invoice.invoice_type === 'prepayment' && (
                  <Badge variant="secondary">{t('invoice.prepayment', 'Prepayment')}</Badge>
                )}
              </p>
            </div>
            <div>
              <p className="text-sm font-medium text-gray-500">{t('invoice.date', 'Invoice date')}</p>
              <p className="mt-fact">{formatDate(invoice.invoice_date)}</p>
            </div>
            <div>
              <p className="text-sm font-medium text-gray-500">{t('invoice.amount', 'Amount')}</p>
              <p className="mt-fact">{formatCurrency(invoice.total, invoice.currencyCode)}</p>
            </div>
            <div>
              <p className="text-sm font-medium text-gray-500">{t('invoice.currency', 'Currency')}</p>
              <p className="mt-fact">{invoice.currencyCode}</p>
            </div>
            <div>
              <p className="text-sm font-medium text-gray-500">{t('invoice.status', 'Status')}</p>
              {(() => {
                const displayStatus = invoiceDisplayStatus(invoice);
                return (
                  <Badge
                    variant={displayStatus === 'voided' ? 'secondary' : displayStatus === 'finalized' ? 'success' : 'warning'}
                    className="mt-fact"
                  >
                    {displayStatus === 'voided'
                      ? t('invoice.voided', 'Voided')
                      : displayStatus === 'finalized'
                        ? t('invoice.finalized', 'Finalized')
                        : t('invoice.draft', 'Draft')}
                  </Badge>
                );
              })()}
              {isVoidedInvoice(invoice) && (
                <p className="mt-title text-sm text-muted-foreground">{t('invoice.voidedNotPayable', 'Voided – not payable')}</p>
              )}
            </div>
            <div>
              <p className="text-sm font-medium text-gray-500">{t('invoice.manualInvoice', 'Manual invoice')}</p>
              <p className="mt-fact">{invoice.is_manual ? tCommon('common.yes', 'Yes') : tCommon('common.no', 'No')}</p>
            </div>
            <div>
              <p className="text-sm font-medium text-gray-500">{t('invoice.credits', 'Credits')}</p>
              <p className="mt-fact">{formatCurrency(invoice.credit_applied, invoice.currencyCode)}</p>
            </div>
          </div>

          <div>
            <h4 className="font-semibold mt-block">{t('invoice.lineItems', 'Line items')}</h4>

            {/*
              Auto-flip: items spanning ≥2 distinct locations render the
              per-location grouped layout with address header + subtotal;
              otherwise render the original flat table.
            */}
            {useLocationGrouping ? (
              <div className="space-y-block mt-head" id="client-invoice-items-by-location">
                {locationGroups.map((group) => {
                  const subtotal = group.items.reduce(
                    (sum, item) => sum + (Number(item.net_amount ?? item.total_price) || 0),
                    0,
                  );
                  return (
                    <div
                      key={group.key}
                      id={`client-invoice-items-location-group-${group.key}`}
                      className="overflow-hidden rounded-md border border-gray-200"
                    >
                      <div className="flex flex-col gap-toolbar border-b border-gray-200 bg-gray-50 px-tile-x py-tile-y md:flex-row md:items-start md:justify-between">
                        <div>
                          <div className="text-xs font-medium uppercase tracking-wide text-gray-500">
                            {t('invoices.locations.groupHeading', { defaultValue: 'Location' })}
                          </div>
                          <div className="mt-title">
                            <LocationAddress
                              location={group.location}
                              showName
                              emptyText={t('invoices.locations.unassigned', {
                                defaultValue: 'Items without a location',
                              })}
                            />
                          </div>
                        </div>
                        <div className="text-sm">
                          <div className="text-xs uppercase tracking-wide text-gray-500">
                            {t('invoices.locations.subtotal', { defaultValue: 'Location subtotal' })}
                          </div>
                          <div className="mt-label font-semibold">
                            {formatCurrency(subtotal, invoice.currencyCode)}
                          </div>
                        </div>
                      </div>
                      <div className="overflow-x-auto">
                        {renderChargesTable(group.items, `group-${group.key}`)}
                      </div>
                    </div>
                  );
                })}
              </div>
            ) : (
              renderChargesTable(charges, 'flat')
            )}
          </div>

          {licenceBreakdownFeatureEnabled && licenceBreakdown && licenceBreakdown.segments.length > 0 ? (
            <div
              id="client-invoice-licence-breakdown-section"
              data-automation-id="invoice-licence-breakdown-section"
              className="mt-block overflow-hidden rounded-md border border-[rgb(var(--color-border-200))] bg-[rgb(var(--color-card))]"
            >
              <div className="flex flex-col gap-fact border-b border-[rgb(var(--color-border-200))] p-tile sm:flex-row sm:items-center sm:justify-between">
                <h4 className="font-semibold text-[rgb(var(--color-text-700))]">
                  {t('invoice.licenceBreakdown.title', 'Licence breakdown')}
                </h4>
                {formatServicePeriodRange(
                  licenceBreakdown.billingPeriodStart,
                  licenceBreakdown.billingPeriodEnd
                ) ? (
                  <span className="text-xs text-[rgb(var(--color-text-500))]">
                    {t('invoice.licenceBreakdown.billingPeriod', 'Billing period')}:{' '}
                    {formatServicePeriodRange(
                      licenceBreakdown.billingPeriodStart,
                      licenceBreakdown.billingPeriodEnd
                    )}
                  </span>
                ) : null}
              </div>
              <div className="overflow-x-auto">
                <table className="min-w-full divide-y divide-[rgb(var(--color-border-200))]">
                  <thead>
                    <tr>
                      <th className="px-cell-x py-list-row text-left text-xs font-medium uppercase text-[rgb(var(--color-text-500))]">
                        {t('invoice.licenceBreakdown.product', 'Product')}
                      </th>
                      <th className="px-cell-x py-list-row text-left text-xs font-medium uppercase text-[rgb(var(--color-text-500))]">
                        {t('invoice.licenceBreakdown.serviceDates', 'Service dates')}
                      </th>
                      <th className="px-cell-x py-list-row text-left text-xs font-medium uppercase text-[rgb(var(--color-text-500))]">
                        {t('invoice.licenceBreakdown.quantity', 'Quantity')}
                      </th>
                      <th className="px-cell-x py-list-row text-right text-xs font-medium uppercase text-[rgb(var(--color-text-500))]">
                        {t('invoice.licenceBreakdown.unitPrice', 'Unit price')}
                      </th>
                      <th className="px-cell-x py-list-row text-right text-xs font-medium uppercase text-[rgb(var(--color-text-500))]">
                        {t('invoice.licenceBreakdown.total', 'Total')}
                      </th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[rgb(var(--color-border-200))]">
                    {licenceBreakdown.segments.map((segment, idx) => {
                      const segmentCurrency = segment.currencyCode || licenceBreakdown.currencyCode;
                      const formattedQty = formatLicenceQuantity(segment.quantity);
                      const quantityLabel = segment.unitOfMeasure
                        ? `${formattedQty} ${segment.unitOfMeasure}`
                        : formattedQty;
                      const showDistinctDescription =
                        segment.lineDescription.trim().length > 0 &&
                        segment.lineDescription.trim().toLowerCase() !==
                          segment.productName.trim().toLowerCase();
                      const prorationText = segment.isProrated
                        ? segment.coveredDays != null && segment.periodDays != null
                          ? t(
                              'invoice.licenceBreakdown.proratedDays',
                              `Prorated · ${segment.coveredDays}/${segment.periodDays} days`,
                              {
                                coveredDays: segment.coveredDays,
                                periodDays: segment.periodDays,
                              }
                            )
                          : t('invoice.licenceBreakdown.prorated', 'Prorated')
                        : null;

                      return (
                        <tr
                          key={`${segment.productName}-${segment.segmentStart}-${segment.segmentEnd}-${idx}`}
                          data-automation-id={`invoice-licence-breakdown-row-${idx}`}
                          className="text-sm text-[rgb(var(--color-text-700))]"
                        >
                          <td className="px-cell-x py-list-row">
                            <div className="space-y-title">
                              <div className="flex flex-wrap items-center gap-toolbar">
                                <span className="font-medium">{segment.productName}</span>
                                {segment.productSku ? (
                                  <span className="text-xs text-[rgb(var(--color-text-500))]">
                                    {segment.productSku}
                                  </span>
                                ) : null}
                                {segment.segmentKind === 'contract_change' ? (
                                  <Badge variant="secondary">
                                    {t('invoice.licenceBreakdown.adjustment', 'Adjustment')}
                                  </Badge>
                                ) : null}
                              </div>
                              {showDistinctDescription ? (
                                <div className="text-xs text-[rgb(var(--color-text-500))]">
                                  {segment.lineDescription}
                                </div>
                              ) : null}
                            </div>
                          </td>
                          <td className="px-cell-x py-list-row whitespace-nowrap text-xs text-[rgb(var(--color-text-700))]">
                            {formatServicePeriodRange(segment.segmentStart, segment.segmentEnd) ??
                              formatDate(segment.segmentStart)}
                          </td>
                          <td className="px-cell-x py-list-row">
                            <div>{quantityLabel}</div>
                            {prorationText ? (
                              <div className="text-xs text-[rgb(var(--color-text-500))]">
                                {prorationText}
                              </div>
                            ) : null}
                          </td>
                          <td className="px-cell-x py-list-row text-right whitespace-nowrap">
                            {formatCurrency(segment.sellUnitRateMinorUnits, segmentCurrency)}
                          </td>
                          <td className="px-cell-x py-list-row text-right whitespace-nowrap font-medium">
                            {formatCurrency(segment.sellNetAmountMinorUnits, segmentCurrency)}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            </div>
          ) : null}

          <div>
            <h4 className="font-semibold mt-block">{t('invoice.taxBreakdown', 'Tax breakdown')}</h4>
            <ul className="mt-head space-y-fact">
              <li className="flex justify-between">
                <span>{t('invoice.tax', 'Tax')}</span>
                <span>{formatCurrency(invoice.tax, invoice.currencyCode)}</span>
              </li>
            </ul>
          </div>

          <InvoiceCreditHistory
            invoiceId={invoice.invoice_id}
            formatCurrency={formatCurrency}
            formatDate={formatDate}
          />
        </div>
      </>
    );
  }, [invoice, clientLocations, licenceBreakdown, licenceBreakdownFeatureEnabled, formatDate, formatCurrency, t, tCommon]);

  // Loading skeleton for when invoice is being fetched
  const loadingSkeleton = (
    <div className="space-y-block">
      <div className="grid grid-cols-2 gap-block">
        {[...Array(6)].map((_, i) => (
          <div key={i}>
            <Skeleton className="h-4 w-24 mb-fact" />
            <Skeleton className="h-6 w-32" />
          </div>
        ))}
      </div>
      
      <div>
        <Skeleton className="h-6 w-32 mb-head" />
        <Skeleton className="h-32 w-full" />
      </div>
      
      <div>
        <Skeleton className="h-6 w-32 mb-head" />
        <Skeleton className="h-control w-full" />
      </div>
    </div>
  );
  
  const footer = (
    <div className="flex justify-end space-x-toolbar">
      <Button id="close-invoice-dialog-button" variant="outline" onClick={onClose}>
        <X className="h-4 w-4" />
        {tCommon('actions.close', { defaultValue: 'Close' })}
      </Button>
      <Button
        id="email-invoice-button"
        variant="outline"
        disabled={!invoice || isSendingEmail}
        onClick={handleSendEmail}
      >
        <Mail className="h-4 w-4" />
        {isSendingEmail ? t('invoice.sending', { defaultValue: 'Sending...' }) : t('invoice.sendEmailShort', { defaultValue: 'Send email' })}
      </Button>
      <Button
        id="download-invoice-button"
        disabled={!invoice || isDownloading}
        onClick={handleDownloadPdf}
      >
        <Download className="h-4 w-4" />
        {isDownloading ? t('invoice.preparing', { defaultValue: 'Preparing...' }) : tCommon('actions.download', { defaultValue: 'Download' })}
      </Button>
    </div>
  );

  return (
    <Dialog
      isOpen={isOpen}
      onClose={onClose}
      title={t('invoice.details', 'Invoice details')}
      data-automation-id="invoice-details-dialog"
      footer={footer}
    >
      <DialogContent>
        {error && (
          <div className="text-red-500 mb-block">{error}</div>
        )}
        <div data-automation-id="invoice-details-content">
          {isLoading ? loadingSkeleton : invoiceContent}
        </div>
      </DialogContent>
    </Dialog>
  );
});

// Add display name for debugging
InvoiceDetailsDialog.displayName = 'InvoiceDetailsDialog';

export default InvoiceDetailsDialog;
