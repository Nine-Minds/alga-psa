'use client'

import React, { useEffect, useMemo, useState } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import toast from 'react-hot-toast';
import { Card } from '@alga-psa/ui/components/Card';
import CustomSelect from '@alga-psa/ui/components/CustomSelect';
import LoadingIndicator from '@alga-psa/ui/components/LoadingIndicator';
import { FileText, Settings } from 'lucide-react';
import type { IInvoiceAnnotation, IInvoiceTemplate, IQuote, TaxSource, InvoiceViewModel as DbInvoiceViewModel } from '@alga-psa/types';
import type { DraftInvoicePropertiesUpdateResult } from '@alga-psa/billing/actions/invoiceModification';
import {
  getEnrichedInvoiceViewModel,
  getInvoicePurchaseOrderSummary,
  type EnrichedInvoiceViewModel,
  getResolvedInvoiceTemplateId,
  type InvoicePurchaseOrderSummary
} from '@alga-psa/billing/actions/invoiceQueries';
import { getInvoiceAnnotations } from '@alga-psa/billing/actions/invoiceTemplates';
import { getQuoteByConvertedInvoiceId } from '@alga-psa/billing/actions/quoteActions';
import InvoiceHistorySection from './InvoiceHistorySection';
import { PurchaseOrderSummaryBanner } from './PurchaseOrderSummaryBanner';
import { TemplateRenderer } from '../TemplateRenderer';
import PaperInvoice from '../PaperInvoice';
import CreditExpirationInfo from '../CreditExpirationInfo';
import CreditApplicationUI from '../CreditApplicationUI';
import { Button } from '@alga-psa/ui/components/Button';
import { Input } from '@alga-psa/ui/components/Input';
import { Alert, AlertDescription } from '@alga-psa/ui/components/Alert';
import { Dialog, DialogFooter } from '@alga-psa/ui/components/Dialog';
import { ConfirmationDialog } from '@alga-psa/ui/components/ConfirmationDialog';
import { useRecordCrumb } from '@alga-psa/ui/components/RecordCrumb';
import { useCurrencyFormat } from '@alga-psa/ui/lib';
import { useFeatureFlag } from '@alga-psa/ui/hooks/useFeatureFlag';
import {
  getInvoicePaymentLinkAction,
  retryAlgaPayInvoicePaymentLinkAction,
} from '../../../actions/invoicePaymentLinkActions';
import { voidInvoice, voidInvoiceInAlgaOnly } from '../../../actions/voidInvoiceActions';
import { useAccountingCapabilities } from '@alga-psa/auth/hooks/useAccountingCapabilities';
import { getEffectiveTaxSourceForClient, updateInvoiceTaxSource } from '@alga-psa/billing/actions/taxSourceActions';
import { InvoiceTaxSourceBadge } from '../../invoices/InvoiceTaxSourceBadge';
import { InvoiceNumberPendingBadge } from '../../invoices/InvoiceNumberPendingBadge';
import { InvoiceSyncBadge, qboInvoiceDeepLink, xeroInvoiceDeepLink } from '../../invoices/InvoiceSyncBadge';
import { useInvoiceSyncStatuses } from '../../invoices/useInvoiceSyncStatuses';
import { resolveTemplatePrintSettingsFromAst } from '../../../lib/invoice-template-ast/printSettings';
import DraftInvoiceDetailsCard, { type DraftInvoiceDetailsSummary } from './DraftInvoiceDetailsCard';
import DraftInvoiceAdjustmentsCard from './DraftInvoiceAdjustmentsCard';
import DraftInvoicePaymentsNotice from './DraftInvoicePaymentsNotice';
import AlgaPayDelegationStatusBanner from './AlgaPayDelegationStatusBanner';
import AlgaPayInvoiceTimelinePanel from './AlgaPayInvoiceTimelinePanel';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import {
  getErrorMessage,
  isActionMessageError,
  isActionPermissionError,
} from '@alga-psa/ui/lib/errorHandling';
import { Checkbox } from '@alga-psa/ui/components/Checkbox';
import {
  queueInvoiceSync,
  runAccountingSyncNow,
  getInvoiceSyncOutcome,
  resolveAccountingDriftReExport,
  resolveAccountingDriftAccept,
  resolveAccountingDriftAcceptTax,
  type InvoiceSyncStatus,
} from '../../../actions/accountingSyncActions';
import { isInvoiceSyncBlockedStatus } from '../../../lib/invoiceSyncEligibility';

const XERO_TAX_MAPPINGS_HREF =
  '/msp/settings/integrations?category=accounting&accounting_integration=xero&xeroMappingTab=xero-live-tax-code-mappings';

function formatUnmappedTaxRegions(
  regions: Array<{ code: string; name?: string | null }> | undefined
): string {
  if (!regions || regions.length === 0) return '';
  return regions
    .map((region) => {
      const code = region.code.trim();
      const name = region.name?.trim() ?? '';
      return name && name !== code ? `${name} (${code})` : code;
    })
    .filter(Boolean)
    .join(', ');
}

function isXeroTaxMappingFailure(
  status: Pick<InvoiceSyncStatus, 'provider' | 'errorCode' | 'unmappedTaxRegions' | 'error'> | undefined,
  message?: string | null
): boolean {
  if (status?.provider !== 'xero') return false;
  if (status.errorCode === 'missing_tax_mapping') return true;
  if (status.unmappedTaxRegions && status.unmappedTaxRegions.length > 0) return true;
  const text = `${status.error ?? ''} ${message ?? ''}`;
  return (
    /not mapped to a Xero tax type/i.test(text) ||
    /no tax type is configured/i.test(text) ||
    /no tax region or Xero tax type is configured/i.test(text) ||
    /Settings\s*→\s*Integrations\s*→\s*Accounting\s*→\s*Xero\s*→\s*Tax codes/i.test(text)
  );
}

interface InvoicePreviewPanelProps {
  invoiceId: string | null;
  invoiceDataRefreshVersion?: number;
  templates: IInvoiceTemplate[];
  selectedTemplateId: string | null;
  onTemplateChange: (templateId: string) => void;
  onFinalize?: () => Promise<void>;
  onDownload?: () => Promise<void>;
  onReverse?: () => Promise<void>;
  onEmail?: () => Promise<void>;
  onEdit?: () => void;
  onUnfinalize?: () => Promise<void>;
  onDraftInvoiceUpdated?: (updated?: DraftInvoicePropertiesUpdateResult) => Promise<void> | void;
  isFinalized: boolean;
  /** Suppress mutation controls when embedded as cross-feature invoice detail. */
  readOnly?: boolean;
  creditApplied?: number;
  draftInvoiceSummary?: DbInvoiceViewModel | null;
  /**
   * Listing row for the selected invoice. A finalized invoice can no longer be
   * re-pointed, so the profile it bills is stated here rather than edited —
   * without it a finalized invoice gives no hint why it was addressed the way
   * it was.
   */
  invoiceSummary?: DbInvoiceViewModel | null;
  /** Client owning the invoice; enables the manual Apply Credit action. */
  clientId?: string | null;
  /** Invoice total in minor units; caps the manual credit application. */
  invoiceTotal?: number;
  /** Called after a credit is applied so the parent can refresh its list. */
  onCreditApplied?: () => Promise<void> | void;
  /** Called after the invoice is voided here so the parent can refresh its list. */
  onInvoiceVoided?: () => Promise<void> | void;
}

const InvoicePreviewPanel: React.FC<InvoicePreviewPanelProps> = ({
  invoiceId,
  invoiceDataRefreshVersion,
  templates,
  selectedTemplateId,
  onTemplateChange,
  onFinalize,
  onDownload,
  onReverse,
  onEmail,
  onEdit,
  onUnfinalize,
  onDraftInvoiceUpdated,
  isFinalized,
  readOnly = false,
  creditApplied = 0,
  draftInvoiceSummary = null,
  invoiceSummary = null,
  clientId = null,
  invoiceTotal = 0,
  onCreditApplied,
  onInvoiceVoided
}) => {
  const { t } = useTranslation('msp/invoicing');
  const { enabled: algaPayEnabled } = useFeatureFlag('alga-pay', { defaultValue: false });
  const router = useRouter();
  const [detailedInvoiceData, setDetailedInvoiceData] = useState<EnrichedInvoiceViewModel | null>(null);
  const [poSummary, setPoSummary] = useState<InvoicePurchaseOrderSummary | null>(null);
  const [resolvedTemplateId, setResolvedTemplateId] = useState<string | null>(null);
  const [isLoading, setIsLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // The open invoice names the page in the top bar; in a drawer the page under it keeps its name.
  useRecordCrumb(detailedInvoiceData?.invoiceNumber);
  const [previewAuthenticationExpired, setPreviewAuthenticationExpired] = useState(false);
  const [isActionLoading, setIsActionLoading] = useState(false);
  const [containerWidth, setContainerWidth] = useState<number>(0);
  const [taxSource, setTaxSource] = useState<TaxSource>('internal');
  const [invoiceNumberSource, setInvoiceNumberSource] = useState<string | null>(null);
  const [sourceQuote, setSourceQuote] = useState<IQuote | null>(null);
  const [invoiceAnnotations, setInvoiceAnnotations] = useState<IInvoiceAnnotation[]>([]);
  const [previewRefreshCounter, setPreviewRefreshCounter] = useState(0);
  const [draftInvoiceEditorSummary, setDraftInvoiceEditorSummary] = useState<DraftInvoiceDetailsSummary | null>(draftInvoiceSummary);
  const [highlightedAnchor, setHighlightedAnchor] = useState<string | null>(null);
  const [syncActionLoading, setSyncActionLoading] = useState(false);
  const [syncActionFeedback, setSyncActionFeedback] = useState<{ type: 'success' | 'error' | 'warning'; message: string } | null>(null);
  const [syncStatusRefreshKey, setSyncStatusRefreshKey] = useState(0);
  // "Accept <provider> tax" on drift the sync refused because the client already has the invoice.
  const [acceptTaxDialogOpen, setAcceptTaxDialogOpen] = useState(false);
  const [acceptTaxLoading, setAcceptTaxLoading] = useState(false);
  const [externalTaxAccepted, setExternalTaxAccepted] = useState(false);
  const { money } = useCurrencyFormat();
  const [voidDialogOpen, setVoidDialogOpen] = useState(false);
  const [voidReason, setVoidReason] = useState('');
  const [voidError, setVoidError] = useState<string | null>(null);
  const [voidLoading, setVoidLoading] = useState(false);
  // "Void in AlgaPSA only": leaves the accounting system's copy untouched and
  // unlinks this invoice from it.
  const [voidAlgaOnly, setVoidAlgaOnly] = useState(false);
  // Set once this panel voids the invoice: the listing row (invoiceSummary) is
  // the status source and stays stale until the parent reloads it.
  const [voidedHere, setVoidedHere] = useState(false);
  const [paymentLinkBusy, setPaymentLinkBusy] = useState(false);
  const [paymentLinkRefusal, setPaymentLinkRefusal] = useState<{ reason: string | null; message: string } | null>(null);
  // Set when the link was built but the browser refused the clipboard write
  // (permission policy, or no Clipboard API outside a secure context): the
  // link is shown for manual copying instead of being lost behind an error.
  const [paymentLinkToCopy, setPaymentLinkToCopy] = useState<string | null>(null);
  const [applyCreditOpen, setApplyCreditOpen] = useState(false);
  const [clientDelegatesTax, setClientDelegatesTax] = useState(false);
  const [delegateTaxDialogOpen, setDelegateTaxDialogOpen] = useState(false);
  const [delegateTaxError, setDelegateTaxError] = useState<string | null>(null);
  const [delegateTaxLoading, setDelegateTaxLoading] = useState(false);
  const containerRef = React.useRef<HTMLDivElement>(null);
  const previewInvoiceIdentityRef = React.useRef(invoiceId);
  const isReturnedActionError = (value: unknown) =>
    isActionMessageError(value) || isActionPermissionError(value);

  // Whether this client's invoices are meant to take their tax from the
  // accounting system; decides if a finalized internal-tax invoice offers the
  // switch to delegation.
  useEffect(() => {
    let cancelled = false;
    if (!isFinalized || !clientId || readOnly) {
      setClientDelegatesTax(false);
      return () => { cancelled = true; };
    }
    getEffectiveTaxSourceForClient(clientId)
      .then((result) => {
        if (cancelled) return;
        setClientDelegatesTax(!isReturnedActionError(result) && result.taxSource === 'external');
      })
      .catch(() => {
        if (!cancelled) setClientDelegatesTax(false);
      });
    return () => { cancelled = true; };
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [clientId, isFinalized, readOnly]);

  const handleDelegateTaxConfirm = async () => {
    if (!invoiceId) return;
    setDelegateTaxLoading(true);
    setDelegateTaxError(null);
    try {
      const result = await updateInvoiceTaxSource(invoiceId, 'pending_external');
      if (isReturnedActionError(result)) {
        setDelegateTaxError(getErrorMessage(result));
        return;
      }
      if (!result.success) {
        setDelegateTaxError(result.error);
        return;
      }
      setTaxSource('pending_external');
      setDelegateTaxDialogOpen(false);
      setPreviewRefreshCounter((prev) => prev + 1);
      setSyncStatusRefreshKey((prev) => prev + 1);
    } catch (err) {
      setDelegateTaxError(err instanceof Error ? err.message : String(err));
    } finally {
      setDelegateTaxLoading(false);
    }
  };

  const handlePaymentLinkResult = async (
    result: Awaited<ReturnType<typeof getInvoicePaymentLinkAction>>,
  ) => {
    if (isReturnedActionError(result)) {
      setPaymentLinkRefusal({ reason: null, message: getErrorMessage(result) });
      return;
    }
    if ('reason' in result) {
      setPaymentLinkRefusal({ reason: result.reason, message: result.message });
      return;
    }
    try {
      if (!navigator.clipboard?.writeText) throw new Error('Clipboard unavailable');
      await navigator.clipboard.writeText(result.url);
    } catch {
      setPaymentLinkToCopy(result.url);
      return;
    }
    toast.success(t('invoicePreview.paymentLink.copied', { defaultValue: 'Payment link copied' }));
  };

  const handleCopyPaymentLink = async () => {
    if (!invoiceId) return;
    setPaymentLinkBusy(true);
    setPaymentLinkRefusal(null);
    setPaymentLinkToCopy(null);
    try {
      const result = await getInvoicePaymentLinkAction(invoiceId);
      await handlePaymentLinkResult(result);
    } catch (err) {
      setPaymentLinkRefusal({ reason: null, message: getErrorMessage(err) });
    } finally {
      setPaymentLinkBusy(false);
    }
  };

  const handleRetryAlgaPayPaymentLink = async () => {
    if (!invoiceId) return;
    setPaymentLinkBusy(true);
    setPaymentLinkToCopy(null);
    try {
      const result = await retryAlgaPayInvoicePaymentLinkAction(invoiceId);
      setPaymentLinkRefusal(null);
      await handlePaymentLinkResult(result);
    } catch (err) {
      setPaymentLinkRefusal({ reason: null, message: getErrorMessage(err) });
    } finally {
      setPaymentLinkBusy(false);
    }
  };

  const accountingCapabilities = useAccountingCapabilities();

  // Accounting sync status for this invoice
  const syncIds = invoiceId ? [invoiceId] : [];
  const { statuses: syncStatuses, hidden: syncHidden } = useInvoiceSyncStatuses(syncIds, syncStatusRefreshKey);
  const syncStatus = invoiceId ? syncStatuses[invoiceId] : undefined;
  const syncProviderLabel = syncStatus?.provider === 'xero' ? 'Xero' : 'QuickBooks';
  const hasPersistedSyncError = Boolean(!syncHidden && syncStatus?.state === 'error' && syncStatus.error);
  // Deduplicate error banners when Sync Now feedback and refreshed syncStatus report the same failure.
  const showSyncActionFeedback = Boolean(
    syncActionFeedback && !(syncActionFeedback.type === 'error' && hasPersistedSyncError)
  );
  const showXeroTaxMappingLinkForPersisted = hasPersistedSyncError && isXeroTaxMappingFailure(syncStatus);
  const showXeroTaxMappingLinkForFeedback = Boolean(
    showSyncActionFeedback &&
      syncActionFeedback?.type === 'error' &&
      isXeroTaxMappingFailure(syncStatus, syncActionFeedback.message)
  );
  const formattedUnmappedTaxRegions = formatUnmappedTaxRegions(syncStatus?.unmappedTaxRegions);

  useEffect(() => {
    setSyncActionFeedback(null);
  }, [invoiceId]);
  // A remote document exists for this invoice: it carries an external id, so a
  // normal void would be pushed to the provider.
  const isInvoiceMappedToAccounting = Boolean(syncStatus?.externalId);
  const invoiceStatus = voidedHere
    ? 'cancelled'
    : invoiceSummary?.status ?? (detailedInvoiceData as any)?.status ?? null;

  // Match invoice/PDF rendering: honor an explicit URL template selection first,
  // then fall back to the invoice's resolved client/default template.
  const effectiveTemplateId =
    selectedTemplateId && templates.some((t) => t.template_id === selectedTemplateId)
      ? selectedTemplateId
      : resolvedTemplateId && templates.some((t) => t.template_id === resolvedTemplateId)
        ? resolvedTemplateId
      : templates[0]?.template_id ?? null;

  const selectedTemplate = effectiveTemplateId
    ? templates.find((t) => t.template_id === effectiveTemplateId) ?? null
    : null;

  const resolvedPreviewPrintSettings = useMemo(
    () => resolveTemplatePrintSettingsFromAst(selectedTemplate?.templateAst ?? null),
    [selectedTemplate]
  );

  // Track container width for dynamic scaling
  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;

    const resizeObserver = new ResizeObserver((entries) => {
      for (const entry of entries) {
        setContainerWidth(entry.contentRect.width);
      }
    });

    resizeObserver.observe(container);
    return () => resizeObserver.disconnect();
  }, []);

  useEffect(() => {
    if (!invoiceId) {
      setDraftInvoiceEditorSummary(null);
      return;
    }

    if (draftInvoiceSummary?.invoice_id === invoiceId) {
      setDraftInvoiceEditorSummary(draftInvoiceSummary);
    }
  }, [draftInvoiceSummary, invoiceId]);

  useEffect(() => {
    let cancelled = false;
    const loadInvoiceData = async () => {
      if (!invoiceId) {
        setDetailedInvoiceData(null);
        setPoSummary(null);
        setResolvedTemplateId(null);
        setTaxSource('internal');
        setResolvedTemplateId(null);
        setIsLoading(false);
        return;
      }

      if (previewInvoiceIdentityRef.current !== invoiceId) {
        previewInvoiceIdentityRef.current = invoiceId;
        setDetailedInvoiceData(null);
        setPoSummary(null);
        setResolvedTemplateId(null);
      }

      setIsLoading(true);
      setError(null);
      setPreviewAuthenticationExpired(false);

      try {
        const [viewModel, summary, templateId] = await Promise.all([
          getEnrichedInvoiceViewModel(invoiceId),
          getInvoicePurchaseOrderSummary(invoiceId),
          getResolvedInvoiceTemplateId(invoiceId),
        ]);

        if (cancelled) return;

        if (isAuthenticationFailure(viewModel)) throw Object.assign(new Error('AuthenticationError'), { name: 'AuthenticationError' });
        if (!viewModel || isActionPermissionError(viewModel)) setDetailedInvoiceData(null);
        if (isReturnedActionError(viewModel)) {
          throw new Error(getErrorMessage(viewModel));
        }
        if (isAuthenticationFailure(summary)) throw Object.assign(new Error('AuthenticationError'), { name: 'AuthenticationError' });
        if (isReturnedActionError(summary)) {
          throw new Error(getErrorMessage(summary));
        }
        if (isAuthenticationFailure(templateId)) throw Object.assign(new Error('AuthenticationError'), { name: 'AuthenticationError' });
        if (isReturnedActionError(templateId)) throw new Error(getErrorMessage(templateId));
        if (!viewModel) {
          throw new Error(t('invoicePreview.errors.notFound', { defaultValue: 'Invoice not found.' }));
        }

        // Extract tax source from the enriched view model (mapped as taxSource).
        setTaxSource(((viewModel as unknown as { taxSource?: TaxSource }).taxSource) || 'internal');
        setInvoiceNumberSource((viewModel as unknown as { invoice_number_source?: string }).invoice_number_source ?? null);

        setPoSummary(summary);
        setResolvedTemplateId(templateId);

        setDetailedInvoiceData(viewModel);
      } catch (err) {
        if (cancelled) return;
        if (isAuthenticationFailure(err)) {
          setPreviewAuthenticationExpired(true);
          setError(null);
          return;
        }
        console.error(`Error fetching detailed data for invoice ${invoiceId}:`, err);
        const message = err instanceof Error ? err.message : t('invoicePreview.errors.unknown', {
          defaultValue: 'An unknown error occurred.',
        });
        setError(t('invoicePreview.errors.loadFailed', {
          message,
          defaultValue: 'Failed to load preview: {{message}}',
        }));
      } finally {
        if (!cancelled) setIsLoading(false);
      }
    };

    void loadInvoiceData();
    return () => {
      cancelled = true;
    };
  }, [invoiceId, previewRefreshCounter, invoiceDataRefreshVersion]);

  useEffect(() => {
    let isMounted = true;

    const loadSourceQuote = async () => {
      if (!invoiceId) {
        if (isMounted) {
          setSourceQuote(null);
        }
        return;
      }

      try {
        const result = await getQuoteByConvertedInvoiceId(invoiceId);
        if (!isMounted) {
          return;
        }

        if (isAuthenticationFailure(result)) {
          setPreviewAuthenticationExpired(true);
          return;
        }
        if (isReturnedActionError(result)) {
          setError(getErrorMessage(result));
          return;
        }

        if (result && !('permissionError' in result)) {
          setSourceQuote(result);
          return;
        }

        setSourceQuote(null);
      } catch (sourceQuoteError) {
        if (isMounted) {
          if (isAuthenticationFailure(sourceQuoteError)) setPreviewAuthenticationExpired(true);
          else console.error(`Error fetching source quote for invoice ${invoiceId}`);
          setSourceQuote(null);
        }
      }
    };

    void loadSourceQuote();

    return () => {
      isMounted = false;
    };
  }, [invoiceId, previewRefreshCounter]);

  useEffect(() => {
    if (!detailedInvoiceData || typeof window === 'undefined') {
      return;
    }

    const anchorId = window.location.hash.slice(1);
    if (!anchorId.startsWith('item-') && !anchorId.startsWith('annotation-')) {
      return;
    }

    const frame = window.requestAnimationFrame(() => {
      const target = document.getElementById(anchorId);
      target?.scrollIntoView({ behavior: 'smooth', block: 'center' });
      setHighlightedAnchor(anchorId);
    });
    const timeout = window.setTimeout(() => setHighlightedAnchor(null), 2000);

    return () => {
      window.cancelAnimationFrame(frame);
      window.clearTimeout(timeout);
    };
  }, [detailedInvoiceData, invoiceAnnotations]);

  useEffect(() => {
    if (!invoiceId || typeof window === 'undefined') {
      setInvoiceAnnotations([]);
      return;
    }

    const anchorId = window.location.hash.slice(1);
    if (!anchorId.startsWith('annotation-')) {
      setInvoiceAnnotations([]);
      return;
    }

    let isMounted = true;
    getInvoiceAnnotations(invoiceId)
      .then((annotations) => {
        if (!isMounted) return;
        if (isAuthenticationFailure(annotations)) {
          setPreviewAuthenticationExpired(true);
          return;
        }
        if (isReturnedActionError(annotations)) {
          setError(getErrorMessage(annotations));
          return;
        }
        setInvoiceAnnotations(annotations);
      })
      .catch((annotationError) => {
        if (isMounted) {
          if (isAuthenticationFailure(annotationError)) setPreviewAuthenticationExpired(true);
          else console.error(`Error fetching annotations for invoice ${invoiceId}`);
          setInvoiceAnnotations([]);
        }
      });

    return () => {
      isMounted = false;
    };
  }, [invoiceId, previewRefreshCounter]);

  const handleAction = async (action: () => Promise<void>, actionLabel: string) => {
    setIsActionLoading(true);
    setError(null);
    try {
      await action();
    } catch (err) {
      console.error(`Error ${actionLabel}:`, err);
      setError(t('invoicePreview.errors.actionFailed', {
        action: actionLabel,
        defaultValue: 'Failed to {{action}}. Please try again.',
      }));
    } finally {
      setIsActionLoading(false);
    }
  };

  const handleDraftInvoiceUpdated = async (updated: DraftInvoicePropertiesUpdateResult) => {
    setDraftInvoiceEditorSummary((current) => {
      if (!current || current.invoice_id !== updated.invoiceId) {
        return current;
      }

      return {
        ...current,
        invoice_number: updated.invoiceNumber,
        invoice_date: updated.invoiceDate,
        due_date: updated.dueDate,
        billing_profile_id: updated.billingProfileId,
        billing_profile_name: updated.billingProfileName,
      };
    });

    setPreviewRefreshCounter((current) => current + 1);
    setSyncStatusRefreshKey((current) => current + 1);
    await onDraftInvoiceUpdated?.(updated);
  };

  const handleVoidConfirm = async () => {
    if (!invoiceId) return;
    setVoidError(null);
    setVoidLoading(true);
    try {
      const result = voidAlgaOnly
        ? await voidInvoiceInAlgaOnly(invoiceId, voidReason)
        : await voidInvoice(invoiceId, voidReason);
      if (!result.success) {
        // Already in the caller's locale: structured refusals carry a
        // messageKey that withAuth rewrites on the way out.
        setVoidError((result as { error?: string }).error ?? null);
        return;
      }
      setVoidDialogOpen(false);
      setVoidReason('');
      setVoidAlgaOnly(false);
      setVoidedHere(true);
      setSyncActionFeedback(null);
      setPreviewRefreshCounter((c) => c + 1);
      setSyncStatusRefreshKey((c) => c + 1);
      await onInvoiceVoided?.();
    } catch (err) {
      setVoidError(err instanceof Error ? err.message : t('invoicePreview.errors.voidFailed', {
        defaultValue: 'Failed to void invoice.',
      }));
    } finally {
      setVoidLoading(false);
    }
  };

  // Calculate scale based on container width
  const paperShellChromePx = 24;
  const baseInvoiceWidth = resolvedPreviewPrintSettings.pageWidthPx + paperShellChromePx;
  const baseInvoiceHeight = resolvedPreviewPrintSettings.pageHeightPx + paperShellChromePx;
  const scale = containerWidth > 0 ? Math.min(containerWidth / baseInvoiceWidth, 1) : 1;

  if (!invoiceId) {
    return (
      <Card className="h-full">
        <div className="p-card flex items-center justify-center h-64 text-muted-foreground">
          <div className="text-center">
            <FileText className="h-12 w-12 mx-auto mb-head text-muted-foreground" />
            <p>
              {t('invoicePreview.empty', {
                defaultValue: 'Select an invoice to preview',
              })}
            </p>
          </div>
        </div>
      </Card>
    );
  }

  return (
    <Card className="h-full">
      <div className="p-card" ref={containerRef}>
        {previewAuthenticationExpired ? (
          <Alert variant="warning" className="mb-block">
            <AlertDescription>
              {t('invoicePreview.sessionExpired', { defaultValue: 'Your session expired while loading this invoice. Sign in again, then retry the preview.' })}
              <span className="ml-toolbar inline-flex gap-toolbar">
                <a id="invoice-preview-sign-in" href="/auth/msp/signin" target="_blank" rel="noreferrer" className="underline">{t('draftInvoiceAdjustments.signIn', { defaultValue: 'Sign in' })}</a>
                <Button id="invoice-preview-retry" type="button" variant="secondary" onClick={() => setPreviewRefreshCounter((count) => count + 1)}>{t('draftInvoiceAdjustments.retry', { defaultValue: 'Retry loading' })}</Button>
              </span>
            </AlertDescription>
          </Alert>
        ) : null}

        {!readOnly && !isFinalized && draftInvoiceEditorSummary ? (
          <DraftInvoiceDetailsCard
            invoice={draftInvoiceEditorSummary}
            onSaved={handleDraftInvoiceUpdated}
          />
        ) : null}

        {!readOnly && !isFinalized && draftInvoiceSummary && draftInvoiceSummary.status === 'draft' ? (
          <DraftInvoicePaymentsNotice
            invoiceId={draftInvoiceSummary.invoice_id}
            refreshKey={previewRefreshCounter}
          />
        ) : null}

        {!readOnly && !isFinalized && draftInvoiceSummary && draftInvoiceSummary.status === 'draft' ? (
          <DraftInvoiceAdjustmentsCard
            invoice={draftInvoiceSummary}
            refreshKey={previewRefreshCounter}
            blockedReason={
              syncStatus?.state === 'synced'
                ? t('draftInvoiceAdjustments.blocked.exported', {
                    defaultValue:
                      'This invoice is synced to an accounting system. Void it or issue a separate credit instead of editing its lines.',
                  })
                : null
            }
            onUpdated={async () => {
              // Refresh the DraftsTab list row as well as the detailed preview:
              // that row owns the summary passed back into the adjustment editor
              // after the operator deselects and reselects this invoice.
              await onDraftInvoiceUpdated?.();
              setPreviewRefreshCounter((current) => current + 1);
              setSyncStatusRefreshKey((current) => current + 1);
            }}
          />
        ) : null}

        <div className="mb-block">
          <div className="flex items-center justify-between mb-head">
            <h3 className="text-lg font-semibold">
              {t('invoicePreview.title', { defaultValue: 'Invoice preview' })}
            </h3>
            <div className="flex items-center gap-toolbar">
              <InvoiceTaxSourceBadge taxSource={taxSource} />
              <InvoiceNumberPendingBadge
                invoiceNumberSource={invoiceNumberSource ?? invoiceSummary?.invoice_number_source ?? null}
              />
              {!syncHidden && syncStatus && (
                <InvoiceSyncBadge status={syncStatus} environment={syncStatus.environment} />
              )}
            </div>
          </div>
          {/* A finalized invoice states the profile it bills; the draft card
              above already lets a draft's pick be corrected (D6). */}
          {isFinalized && invoiceSummary?.client_has_multiple_billing_profiles ? (
            <p id="invoice-preview-billing-profile" className="mb-head text-sm text-[rgb(var(--color-text-600))]">
              {t('invoicePreview.labels.billingProfile', {
                defaultValue: 'Billing profile: {{name}}',
                name: invoiceSummary.billing_profile_name
                  || t('invoicePreview.labels.billingProfileDefault', {
                    defaultValue: "the client's default profile",
                  }),
              })}
            </p>
          ) : null}
          <CustomSelect
            options={templates.map((template) => ({
              value: template.template_id,
              label: (
                <div className="flex items-center gap-toolbar">
                  {template.isStandard ? (
                    <>
                      <FileText className="w-4 h-4" /> {template.name}
                      {t('invoicePreview.labels.standard', { defaultValue: ' (Standard)' })}
                    </>
                  ) : (
                    <><Settings className="w-4 h-4" /> {template.name}</>
                  )}
                </div>
              )
            }))}
            onValueChange={onTemplateChange}
            value={effectiveTemplateId || ''}
            placeholder={t('invoicePreview.templatePlaceholder', {
              defaultValue: 'Select invoice template...',
            })}
          />
        </div>

        {error && (
          <Alert variant="destructive" className="mb-block">
            <AlertDescription className="text-sm">{error}</AlertDescription>
          </Alert>
        )}

        {showSyncActionFeedback && syncActionFeedback && (
          <Alert
            id="invoice-sync-action-feedback-alert"
            variant={syncActionFeedback.type === 'success' ? 'success' : syncActionFeedback.type === 'warning' ? 'warning' : 'destructive'}
            className="mb-block"
          >
            <AlertDescription className="space-y-fact text-sm">
              <div>{syncActionFeedback.message}</div>
              {showXeroTaxMappingLinkForFeedback ? (
                <div>
                  <Link
                    id="invoice-sync-xero-tax-mappings-link"
                    href={XERO_TAX_MAPPINGS_HREF}
                    className="inline-block font-medium underline underline-offset-4"
                  >
                    {t('invoicePreview.syncFeedback.openXeroTaxMappings', {
                      defaultValue: 'Configure Xero tax-code mappings',
                    })}
                  </Link>
                </div>
              ) : null}
            </AlertDescription>
          </Alert>
        )}

        {hasPersistedSyncError && syncStatus?.error && (
          <Alert id="invoice-sync-failed-alert" variant="destructive" className="mb-block">
            <AlertDescription className="space-y-fact text-sm">
              <div>
                {t('invoicePreview.syncFeedback.failed', { provider: syncProviderLabel, reason: syncStatus.error, defaultValue: '{{provider}} sync failed: {{reason}}' })}
              </div>
              {showXeroTaxMappingLinkForPersisted && formattedUnmappedTaxRegions ? (
                <div className="font-medium">
                  {t('invoicePreview.syncFeedback.unmappedTaxRegionHint', {
                    regions: formattedUnmappedTaxRegions,
                    defaultValue: 'Unmapped tax region(s): {{regions}}',
                  })}
                </div>
              ) : null}
              {showXeroTaxMappingLinkForPersisted ? (
                <div>
                  <Link
                    id="invoice-sync-xero-tax-mappings-link"
                    href={XERO_TAX_MAPPINGS_HREF}
                    className="inline-block font-medium underline underline-offset-4"
                  >
                    {t('invoicePreview.syncFeedback.openXeroTaxMappings', {
                      defaultValue: 'Configure Xero tax-code mappings',
                    })}
                  </Link>
                </div>
              ) : null}
            </AlertDescription>
          </Alert>
        )}

        {!syncHidden && invoiceId && syncStatus && !isInvoiceSyncBlockedStatus(invoiceStatus) && (
          <div className="flex flex-wrap gap-toolbar mb-block">
            <Button
              id="invoice-sync-now-button"
              variant="outline"
              size="sm"
              disabled={syncActionLoading}
              onClick={async () => {
                if (!invoiceId) return;
                setSyncActionLoading(true);
                setSyncActionFeedback(null);
                const provider = syncProviderLabel;
                try {
                  const selection = syncStatus.provider
                    ? { preferredAdapterType: syncStatus.provider === 'xero' ? 'xero' as const : 'quickbooks_online' as const }
                    : undefined;
                  const queued = await queueInvoiceSync(invoiceId, selection);
                  if (isReturnedActionError(queued)) {
                    setSyncActionFeedback({ type: 'error', message: getErrorMessage(queued) });
                    return;
                  }
                  if (!queued.queued || !queued.opId) {
                    const refusal: Record<string, string> = {
                      not_found: t('invoicePreview.syncFeedback.refusedNotFound', { defaultValue: 'Invoice not found.' }),
                      paid: t('invoicePreview.syncFeedback.refusedPaid', { provider, defaultValue: 'Paid invoices are not synced to {{provider}}.' }),
                      cancelled: t('invoicePreview.syncFeedback.refusedCancelled', { provider, defaultValue: 'Voided or cancelled invoices are not synced to {{provider}}.' }),
                    };
                    setSyncActionFeedback({
                      type: 'error',
                      message: (queued.reason && refusal[queued.reason]) ?? queued.error ?? t('invoicePreview.syncFeedback.unknown', { provider, defaultValue: 'Could not determine whether the invoice was synced to {{provider}}.' })
                    });
                    return;
                  }
                  const cycle = await runAccountingSyncNow(selection);
                  if (isReturnedActionError(cycle)) {
                    setSyncActionFeedback({ type: 'error', message: getErrorMessage(cycle) });
                    return;
                  }
                  if (!cycle.ran) {
                    setSyncActionFeedback({
                      type: 'warning',
                      message: cycle.error
                        ? t('invoicePreview.syncFeedback.notRun', { provider, reason: cycle.error, defaultValue: '{{provider}} sync did not run: {{reason}}' })
                        : t('invoicePreview.syncFeedback.notRunNoReason', { provider, defaultValue: '{{provider}} sync did not run.' })
                    });
                    return;
                  }
                  const result = await getInvoiceSyncOutcome(invoiceId, queued.opId);
                  if (isReturnedActionError(result)) {
                    setSyncActionFeedback({ type: 'error', message: getErrorMessage(result) });
                    return;
                  }
                  // The cycle ran but stopped before this invoice was processed
                  // (provider unreachable, auth expired, inbound failure): report
                  // that failure rather than a neutral "not processed yet".
                  if (
                    (result.outcome === 'pending' || result.outcome === 'unknown') &&
                    (cycle.status === 'failed' || cycle.status === 'aborted')
                  ) {
                    setSyncActionFeedback({
                      type: 'error',
                      message: cycle.error
                        ? t('invoicePreview.syncFeedback.cycleFailed', { provider, reason: cycle.error, defaultValue: '{{provider}} sync failed: {{reason}} The invoice was not sent; it stays queued and is retried on the next sync.' })
                        : t('invoicePreview.syncFeedback.cycleFailedNoReason', { provider, defaultValue: '{{provider}} sync failed. The invoice was not sent; it stays queued and is retried on the next sync.' })
                    });
                    return;
                  }
                  switch (result.outcome) {
                    case 'synced':
                      setSyncActionFeedback({ type: 'success', message: t('invoicePreview.syncFeedback.synced', { provider, defaultValue: 'Invoice synced to {{provider}}.' }) });
                      break;
                    case 'failed':
                      setSyncActionFeedback({
                        type: 'error',
                        message: result.reason
                          ? t('invoicePreview.syncFeedback.failed', { provider, reason: result.reason, defaultValue: '{{provider}} sync failed: {{reason}}' })
                          : t('invoicePreview.syncFeedback.failedNoReason', { provider, defaultValue: '{{provider}} sync failed. Check the Errored ops list on the accounting integration page.' })
                      });
                      break;
                    case 'skipped':
                      setSyncActionFeedback({
                        type: 'warning',
                        message: result.reason
                          ? t('invoicePreview.syncFeedback.skipped', { provider, reason: result.reason, defaultValue: 'Invoice was skipped and not sent to {{provider}}: {{reason}}' })
                          : t('invoicePreview.syncFeedback.skippedNoReason', { provider, defaultValue: 'Invoice was skipped and not sent to {{provider}}.' })
                      });
                      break;
                    case 'pending':
                      setSyncActionFeedback({ type: 'warning', message: t('invoicePreview.syncFeedback.pending', { provider, defaultValue: 'Invoice is queued for {{provider}} sync; it has not been processed yet.' }) });
                      break;
                    default:
                      setSyncActionFeedback({ type: 'warning', message: t('invoicePreview.syncFeedback.unknown', { provider, defaultValue: 'Could not determine whether the invoice was synced to {{provider}}.' }) });
                  }
                } catch (err) {
                  setSyncActionFeedback({
                    type: 'error',
                    message: t('invoicePreview.syncFeedback.error', { error: err instanceof Error ? err.message : String(err), defaultValue: 'Sync failed: {{error}}' })
                  });
                } finally {
                  setSyncActionLoading(false);
                  setSyncStatusRefreshKey((prev) => prev + 1);
                }
              }}
            >
              {t('invoicePreview.actions.syncNow', { provider: syncProviderLabel, defaultValue: 'Sync to {{provider}}' })}
            </Button>

            {syncStatus.state === 'drift' && (
              <>
                <Button
                  id="invoice-drift-reexport-button"
                  variant="outline"
                  size="sm"
                  disabled={syncActionLoading}
                  onClick={async () => {
                    if (!invoiceId) return;
                    setSyncActionLoading(true);
                    setSyncActionFeedback(null);
                    try {
                      await resolveAccountingDriftReExport(invoiceId);
                      setSyncActionFeedback({ type: 'success', message: t('invoicePreview.syncFeedback.driftReexportQueued', { provider: syncProviderLabel, defaultValue: 'Re-export to {{provider}} queued.' }) });
                    } catch (err) {
                      setSyncActionFeedback({ type: 'error', message: err instanceof Error ? err.message : t('invoicePreview.syncFeedback.driftReexportFailed', {
                        defaultValue: 'Re-export failed.',
                      }) });
                    } finally {
                      setSyncActionLoading(false);
                      setSyncStatusRefreshKey((prev) => prev + 1);
                    }
                  }}
                >
                  {t('invoicePreview.actions.driftReexport', { provider: syncProviderLabel, defaultValue: 'Re-export to {{provider}}' })}
                </Button>

                {syncStatus.pendingExternalTax != null && !externalTaxAccepted && (
                  <Button
                    id="invoice-drift-accept-tax-button"
                    variant="default"
                    size="sm"
                    disabled={syncActionLoading || acceptTaxLoading}
                    onClick={() => setAcceptTaxDialogOpen(true)}
                  >
                    {t('invoicePreview.actions.driftAcceptTax', { provider: syncProviderLabel, defaultValue: 'Accept {{provider}} tax' })}
                  </Button>
                )}

                <Button
                  id="invoice-drift-accept-button"
                  variant="outline"
                  size="sm"
                  disabled={syncActionLoading}
                  onClick={async () => {
                    if (!invoiceId) return;
                    setSyncActionLoading(true);
                    setSyncActionFeedback(null);
                    try {
                      await resolveAccountingDriftAccept(invoiceId);
                      setSyncActionFeedback({ type: 'success', message: t('invoicePreview.syncFeedback.driftAccepted', { provider: syncProviderLabel, defaultValue: '{{provider}} version accepted.' }) });
                    } catch (err) {
                      setSyncActionFeedback({ type: 'error', message: err instanceof Error ? err.message : t('invoicePreview.syncFeedback.driftAcceptFailed', {
                        defaultValue: 'Accept failed.',
                      }) });
                    } finally {
                      setSyncActionLoading(false);
                      setSyncStatusRefreshKey((prev) => prev + 1);
                    }
                  }}
                >
                  {t('invoicePreview.actions.driftAccept', { provider: syncProviderLabel, defaultValue: 'Accept {{provider}} version' })}
                </Button>

                <ConfirmationDialog
                  id="invoice-drift-accept-tax-dialog"
                  isOpen={acceptTaxDialogOpen}
                  onClose={() => setAcceptTaxDialogOpen(false)}
                  isConfirming={acceptTaxLoading}
                  title={t('invoicePreview.acceptTaxDialog.title', { provider: syncProviderLabel, defaultValue: 'Accept {{provider}} tax' })}
                  message={t('invoicePreview.acceptTaxDialog.message', {
                    provider: syncProviderLabel,
                    tax: money(syncStatus.pendingExternalTax ?? 0, detailedInvoiceData?.currencyCode || undefined),
                    defaultValue: '{{provider}} calculated {{tax}} tax for this invoice. The client has already received it, so applying this tax changes the invoice total. The change is recorded in the invoice history.',
                  })}
                  confirmLabel={t('invoicePreview.acceptTaxDialog.confirm', { provider: syncProviderLabel, defaultValue: 'Apply {{provider}} tax' })}
                  onConfirm={async () => {
                    if (!invoiceId) return;
                    setAcceptTaxLoading(true);
                    setSyncActionFeedback(null);
                    try {
                      const result = await resolveAccountingDriftAcceptTax(invoiceId);
                      if (isReturnedActionError(result)) {
                        setSyncActionFeedback({ type: 'error', message: getErrorMessage(result) });
                        return;
                      }
                      if (!result.applied) {
                        const refusals: Record<string, string> = {
                          payments_recorded: t('invoicePreview.syncFeedback.acceptTaxRefusedPayments', { defaultValue: 'Tax was not changed: a payment has been recorded on this invoice.' }),
                          credit_applied: t('invoicePreview.syncFeedback.acceptTaxRefusedCredit', { defaultValue: 'Tax was not changed: credit has been applied to this invoice.' }),
                          export_in_progress: t('invoicePreview.syncFeedback.acceptTaxRefusedExport', { defaultValue: 'Tax was not changed: an accounting export of this invoice is in progress. Try again when it finishes.' }),
                        };
                        setSyncActionFeedback({
                          type: 'error',
                          message: (result.reason && refusals[result.reason])
                            ?? result.error
                            ?? t('invoicePreview.syncFeedback.acceptTaxRefused', { provider: syncProviderLabel, defaultValue: 'Tax was not changed. Check the invoice in {{provider}} and try again.' }),
                        });
                        return;
                      }
                      setExternalTaxAccepted(true);
                      setSyncActionFeedback({ type: 'success', message: t('invoicePreview.syncFeedback.acceptTaxApplied', { provider: syncProviderLabel, defaultValue: '{{provider}} tax applied to this invoice.' }) });
                      setPreviewRefreshCounter((count) => count + 1);
                    } catch (err) {
                      setSyncActionFeedback({ type: 'error', message: err instanceof Error ? err.message : String(err) });
                    } finally {
                      setAcceptTaxLoading(false);
                      setAcceptTaxDialogOpen(false);
                    }
                  }}
                />
              </>
            )}

            {syncStatus.state === 'synced' && syncStatus.externalId && (
              <Button
                id="invoice-view-in-qbo-button"
                variant="outline"
                size="sm"
                asChild
              >
                <a
                  href={
                    syncStatus.provider === 'xero'
                      ? xeroInvoiceDeepLink(syncStatus.externalId)
                      : qboInvoiceDeepLink(syncStatus.externalId, syncStatus.environment)
                  }
                  target="_blank"
                  rel="noopener noreferrer"
                >
                  {syncStatus.provider === 'xero'
                    ? t('invoicePreview.actions.viewInXero', { defaultValue: 'View in Xero' })
                    : t('invoicePreview.actions.viewInQbo', { defaultValue: 'View in QuickBooks' })}
                </a>
              </Button>
            )}
          </div>
        )}

        {sourceQuote ? (
          <div className="mb-block">
            <Button
              id="invoice-preview-open-source-quote"
              variant="outline"
              onClick={() => router.push(`/msp/billing?tab=quotes&quoteId=${sourceQuote.quote_id}`)}
            >
              {t('invoicePreview.actions.viewSourceQuote', {
                defaultValue: 'View source quote',
              })}{' '}
              {sourceQuote.quote_number ? `(${sourceQuote.quote_number})` : ''}
            </Button>
          </div>
        ) : null}

        {!readOnly && invoiceId ? (
          <InvoiceHistorySection invoiceId={invoiceId} refreshKey={previewRefreshCounter} />
        ) : null}

        {!isLoading && detailedInvoiceData && selectedTemplate && (
          <PurchaseOrderSummaryBanner poSummary={poSummary} currencyCode={detailedInvoiceData.currencyCode} />
        )}

        {algaPayEnabled && isFinalized && detailedInvoiceData && selectedTemplate
          && previewInvoiceIdentityRef.current === invoiceId && !previewAuthenticationExpired && (
          <>
            <AlgaPayDelegationStatusBanner
              invoiceId={invoiceId}
              isFinalized={isFinalized}
              readOnly={readOnly}
              refreshKey={previewRefreshCounter}
              onDelegationUpdated={() => setPreviewRefreshCounter((prev) => prev + 1)}
            />
            <AlgaPayInvoiceTimelinePanel
              invoiceId={invoiceId}
              isFinalized={isFinalized}
              readOnly={readOnly}
              refreshKey={previewRefreshCounter}
              onUpdated={() => setPreviewRefreshCounter((prev) => prev + 1)}
            />
          </>
        )}

        {isLoading ? (
          <div className="flex items-center justify-center h-64">
            <LoadingIndicator
              text={t('invoicePreview.loading', {
                defaultValue: 'Loading preview...',
              })}
              spinnerProps={{ size: "sm" }}
            />
          </div>
        ) : detailedInvoiceData && selectedTemplate ? (
          <>
            {paymentLinkRefusal ? (
              <Alert variant="info" className="mb-block" id="invoice-payment-link-refusal">
                <AlertDescription className="flex flex-wrap items-center justify-between gap-toolbar">
                  <span>
                    {paymentLinkRefusal.reason
                      ? t(`invoicePreview.paymentLink.reasons.${paymentLinkRefusal.reason}`, { defaultValue: paymentLinkRefusal.message })
                      : paymentLinkRefusal.message}
                  </span>
                  {algaPayEnabled && paymentLinkRefusal.reason === 'algapay-provisioning-pending' ? (
                    <Button
                      id="invoice-payment-link-retry"
                      type="button"
                      variant="outline"
                      size="sm"
                      disabled={paymentLinkBusy}
                      onClick={handleRetryAlgaPayPaymentLink}
                    >
                      {t('invoicePreview.paymentLink.retry', { defaultValue: 'Retry' })}
                    </Button>
                  ) : null}
                </AlertDescription>
              </Alert>
            ) : null}

            {paymentLinkToCopy ? (
              <Alert variant="info" className="mb-block" id="invoice-payment-link-manual-copy">
                <AlertDescription>
                  <Input
                    id="invoice-payment-link-url"
                    label={t('invoicePreview.paymentLink.manualCopy', {
                      defaultValue: 'Your browser blocked copying. Copy the payment link from here:',
                    })}
                    value={paymentLinkToCopy}
                    readOnly
                    onFocus={(event) => event.currentTarget.select()}
                  />
                </AlertDescription>
              </Alert>
            ) : null}

            <div className="flex flex-wrap gap-toolbar mb-block">
              {!isFinalized && onFinalize && (
                <Button
                  id="invoice-finalize"
                  onClick={() => handleAction(onFinalize, t('invoicePreview.errors.actionLabels.finalizeInvoice', {
                    defaultValue: 'finalize invoice',
                  }))}
                  disabled={isActionLoading}
                  className="flex-1"
                >
                  {t('invoicePreview.actions.finalizeInvoice', {
                    defaultValue: 'Finalize invoice',
                  })}
                </Button>
              )}

              {!isFinalized && onEdit && (
                <Button
                  id="invoice-edit-items"
                  variant="outline"
                  onClick={onEdit}
                  disabled={isActionLoading}
                  className="flex-1"
                >
                  {t('invoicePreview.actions.editItems', {
                    defaultValue: 'Edit items',
                  })}
                </Button>
              )}

              {onDownload && (
                <Button
                  id="invoice-download-pdf"
                  onClick={() => handleAction(onDownload, t('invoicePreview.errors.actionLabels.downloadPdf', {
                    defaultValue: 'download PDF',
                  }))}
                  disabled={isActionLoading}
                  className="flex-1"
                >
                  {t('invoicePreview.actions.downloadPdf', {
                    defaultValue: 'Download PDF',
                  })}
                </Button>
              )}

              {!isFinalized && onReverse && (
                <Button
                  id="invoice-reverse-draft-button"
                  variant="destructive"
                  onClick={() => handleAction(onReverse, t('invoicePreview.errors.actionLabels.reverseDraft', {
                    defaultValue: 'reverse draft',
                  }))}
                  disabled={isActionLoading}
                  className="flex-1"
                >
                  {t('invoicePreview.actions.reverseDraft', {
                    defaultValue: 'Reverse draft',
                  })}
                </Button>
              )}

              {onEmail && (
                <Button
                  id="invoice-send-email"
                  variant="secondary"
                  onClick={() => handleAction(onEmail, t('invoicePreview.errors.actionLabels.sendEmail', {
                    defaultValue: 'send email',
                  }))}
                  disabled={isActionLoading}
                  className="flex-1"
                >
                  {t('invoicePreview.actions.sendEmail', {
                    defaultValue: 'Send email',
                  })}
                </Button>
              )}

              {isFinalized && invoiceId && (
                <Button
                  id="invoice-copy-payment-link"
                  variant="outline"
                  onClick={handleCopyPaymentLink}
                  disabled={isActionLoading || paymentLinkBusy}
                  className="flex-1 whitespace-nowrap"
                >
                  {t('invoicePreview.paymentLink.copy', { defaultValue: 'Copy payment link' })}
                </Button>
              )}

              {isFinalized && onUnfinalize && (
                <Button
                  id="invoice-unfinalize"
                  variant="destructive"
                  onClick={() => handleAction(onUnfinalize, t('invoicePreview.errors.actionLabels.unfinalize', {
                    defaultValue: 'unfinalize invoice',
                  }))}
                  disabled={isActionLoading}
                  className="flex-1"
                >
                  {t('invoicePreview.actions.unfinalize', {
                    defaultValue: 'Unfinalize',
                  })}
                </Button>
              )}

            {!readOnly && isFinalized && clientId && (detailedInvoiceData as any)?.status !== 'cancelled' && (
                <Button
                  id="invoice-apply-credit-button"
                  variant="secondary"
                  onClick={() => setApplyCreditOpen(true)}
                  disabled={isActionLoading}
                  className="flex-1"
                >
                  {t('invoicePreview.actions.applyCredit', { defaultValue: 'Apply credit' })}
                </Button>
              )}

            {!readOnly && isFinalized && clientDelegatesTax && taxSource === 'internal'
              && syncStatus?.state !== 'synced' && (detailedInvoiceData as any)?.status !== 'cancelled' && (
                <Button
                  id="invoice-delegate-tax-button"
                  variant="secondary"
                  onClick={() => {
                    setDelegateTaxError(null);
                    setDelegateTaxDialogOpen(true);
                  }}
                  disabled={isActionLoading}
                  className="flex-1"
                >
                  {t('invoicePreview.actions.delegateTax', { defaultValue: 'Use accounting system tax' })}
                </Button>
              )}

            {!readOnly && (isFinalized || detailedInvoiceData?.canVoidExportedDraft) && invoiceStatus !== 'cancelled' && (
                <Button
                  id="invoice-void-button"
                  variant="destructive"
                  onClick={() => {
                    setVoidReason('');
                    setVoidError(null);
                    setVoidAlgaOnly(false);
                    setVoidDialogOpen(true);
                  }}
                  disabled={isActionLoading}
                  className="flex-1"
                >
                  {t('invoicePreview.actions.voidInvoice', { defaultValue: 'Void invoice' })}
                </Button>
              )}
            </div>

            {clientId && (
              <Dialog
                id="apply-credit-dialog"
                isOpen={applyCreditOpen}
                onClose={() => setApplyCreditOpen(false)}
                title={t('invoicePreview.applyCreditDialog.title', { defaultValue: 'Apply credit' })}
              >
                <CreditApplicationUI
                  clientId={clientId}
                  invoiceId={invoiceId ?? undefined}
                  currencyCode={detailedInvoiceData?.currencyCode}
                  invoiceAmount={Math.max((invoiceTotal ?? 0) - creditApplied, 0)}
                  onApplyCredit={async () => {
                    setApplyCreditOpen(false);
                    setPreviewRefreshCounter((prev) => prev + 1);
                    await onCreditApplied?.();
                  }}
                  onCancel={() => setApplyCreditOpen(false)}
                />
              </Dialog>
            )}

            <Dialog
              id="delegate-tax-dialog"
              isOpen={delegateTaxDialogOpen}
              onClose={() => setDelegateTaxDialogOpen(false)}
              title={t('invoicePreview.delegateTaxDialog.title', { defaultValue: 'Use accounting system tax' })}
            >
              <div className="space-y-block">
                <p className="text-sm text-muted-foreground">
                  {t('invoicePreview.delegateTaxDialog.description', {
                    defaultValue:
                      'The accounting system will calculate tax for this invoice on its next export, and AlgaPSA will then replace the tax and total with that result. Numbers, lines, prices and recorded payments stay as they are.',
                  })}
                </p>
                {delegateTaxError && (
                  <Alert variant="destructive">
                    <AlertDescription className="text-sm">{delegateTaxError}</AlertDescription>
                  </Alert>
                )}
                <DialogFooter>
                  <Button
                    id="delegate-tax-cancel-button"
                    variant="outline"
                    onClick={() => setDelegateTaxDialogOpen(false)}
                    disabled={delegateTaxLoading}
                  >
                    {t('invoicePreview.delegateTaxDialog.cancel', { defaultValue: 'Cancel' })}
                  </Button>
                  <Button
                    id="delegate-tax-confirm-button"
                    variant="default"
                    onClick={handleDelegateTaxConfirm}
                    disabled={delegateTaxLoading}
                  >
                    {delegateTaxLoading
                      ? t('invoicePreview.delegateTaxDialog.switching', { defaultValue: 'Switching...' })
                      : t('invoicePreview.delegateTaxDialog.confirm', { defaultValue: 'Switch to accounting system tax' })}
                  </Button>
                </DialogFooter>
              </div>
            </Dialog>

            <Dialog
              id="void-invoice-dialog"
              isOpen={voidDialogOpen}
              onClose={() => setVoidDialogOpen(false)}
              title={t('invoicePreview.voidDialog.title', { defaultValue: 'Void invoice' })}
            >
              <div className="space-y-field">
                <p className="text-sm text-muted-foreground">
                  {t('invoicePreview.voidDialog.description', {
                    defaultValue: 'Voiding this invoice is permanent. Please provide a reason.',
                  })}
                </p>
                <textarea
                  id="void-invoice-reason"
                  className="w-full rounded border border-input bg-background px-3 py-2 text-sm placeholder:text-muted-foreground focus:outline-none focus:ring-2 focus:ring-ring"
                  rows={3}
                  placeholder={t('invoicePreview.voidDialog.reasonPlaceholder', { defaultValue: 'Reason for voiding...' })}
                  value={voidReason}
                  onChange={(e) => setVoidReason(e.target.value)}
                  disabled={voidLoading}
                />
                {/* An invoice linked to the accounting system normally carries
                    its void into those books. A test invoice, or one the
                    onboarding wizard matched to the wrong remote document,
                    must not — so unlinking is offered explicitly, to the same
                    admin-level capability that may change remote records. */}
                {isFinalized && isInvoiceMappedToAccounting && accountingCapabilities.remoteMutate && (
                  <div className="space-y-help rounded border border-border p-tile">
                    <label htmlFor="void-invoice-alga-only" className="flex items-start gap-toolbar text-sm">
                      <Checkbox
                        id="void-invoice-alga-only"
                        className="mt-0.5"
                        checked={voidAlgaOnly}
                        onChange={(e) => setVoidAlgaOnly(e.target.checked)}
                        disabled={voidLoading}
                      />
                      <span>
                        {t('invoicePreview.voidDialog.algaOnly', {
                          defaultValue: 'Void in AlgaPSA only (unlink from {{provider}})',
                          provider: syncProviderLabel,
                        })}
                      </span>
                    </label>
                    {voidAlgaOnly && (
                      <p className="text-xs text-muted-foreground" id="void-invoice-alga-only-warning">
                        {t('invoicePreview.voidDialog.algaOnlyWarning', {
                          defaultValue: 'The {{provider}} document is left exactly as it is and this invoice is unlinked from it, so AlgaPSA and {{provider}} will disagree about it.',
                          provider: syncProviderLabel,
                        })}
                      </p>
                    )}
                  </div>
                )}
                {voidError && (
                  <Alert variant="destructive">
                    <AlertDescription className="text-sm">{voidError}</AlertDescription>
                  </Alert>
                )}
                <DialogFooter>
                  <Button
                    id="void-invoice-cancel-button"
                    variant="outline"
                    onClick={() => setVoidDialogOpen(false)}
                    disabled={voidLoading}
                  >
                    {t('invoicePreview.voidDialog.cancel', { defaultValue: 'Cancel' })}
                  </Button>
                  <Button
                    id="void-invoice-confirm-button"
                    variant="destructive"
                    onClick={handleVoidConfirm}
                    disabled={voidLoading || !voidReason.trim()}
                  >
                    {voidLoading
                      ? t('invoicePreview.voidDialog.voiding', { defaultValue: 'Voiding...' })
                      : t('invoicePreview.voidDialog.confirm', { defaultValue: 'Void invoice' })}
                  </Button>
                </DialogFooter>
              </div>
            </Dialog>

            <div className="mb-block max-h-[80vh] overflow-y-auto overflow-x-auto">
              <div className="space-y-fact">
                {detailedInvoiceData.items.map((item) => {
                  const anchorId = `item-${item.id}`;
                  const isHighlighted = highlightedAnchor === anchorId;
                  return (
                    <div
                      key={anchorId}
                      id={anchorId}
                      className={`scroll-mt-24 rounded px-2 py-1 text-xs ${
                        isHighlighted
                          ? 'search-highlight mb-head border border-yellow-400 bg-yellow-50 text-yellow-900'
                          : 'sr-only'
                      }`}
                    >
                      {item.description}
                    </div>
                  );
                })}
                {invoiceAnnotations.map((annotation) => {
                  const anchorId = `annotation-${annotation.annotation_id}`;
                  const isHighlighted = highlightedAnchor === anchorId;
                  return (
                    <div
                      key={anchorId}
                      id={anchorId}
                      className={`scroll-mt-24 rounded px-2 py-1 text-xs ${
                        isHighlighted
                          ? 'search-highlight mb-head border border-yellow-400 bg-yellow-50 text-yellow-900'
                          : 'sr-only'
                      }`}
                    >
                      {annotation.content}
                    </div>
                  );
                })}
              </div>
              {/* The pages this invoice prints as: a layout with page breaks is read as the
                  separate sheets it will be read on. The renderer falls back to the single
                  roll (framed by PaperInvoice below) when the chunking pass cannot run. */}
              <TemplateRenderer
                template={selectedTemplate}
                invoiceData={detailedInvoiceData}
                invoiceId={invoiceId}
                paginated
                fallbackWrapper={(children) => (
                  <div
                    style={{
                      zoom: scale,
                      width: `${baseInvoiceWidth}px`,
                      transition: 'zoom 0.2s ease-out'
                    }}
                  >
                    <PaperInvoice templateAst={selectedTemplate?.templateAst ?? null}>
                      {children}
                    </PaperInvoice>
                  </div>
                )}
              />
            </div>

            {creditApplied > 0 && (
              <div className="mb-block">
                <CreditExpirationInfo
                  creditApplied={creditApplied}
                  invoiceId={invoiceId}
                  currencyCode={detailedInvoiceData?.currencyCode}
                />
              </div>
            )}
          </>
        ) : (
          <div className="text-muted-foreground text-center h-64 flex items-center justify-center">
            {t('invoicePreview.errorDescription', {
              defaultValue: 'Could not display preview. Data might be missing.',
            })}
          </div>
        )}
      </div>
    </Card>
  );
};

export default InvoicePreviewPanel;

function isAuthenticationFailure(value: unknown): value is { success: false; code: 'UNAUTHENTICATED'; message?: string; error?: string; params?: Record<string, unknown> } | { name: 'AuthenticationError'; message?: string; code?: string } {
  if (!value || typeof value !== 'object') return false;
  const error = value as { name?: string; message?: string; code?: string };
  return error.name === 'AuthenticationError' || error.code === 'UNAUTHENTICATED'
    || error.message === 'User not authenticated';
}
