'use client';

import React, { useEffect, useMemo, useState } from 'react';
import { useRouter } from 'next/navigation';
import { useFormatters, useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { useFormatBillingFrequency } from '@alga-psa/billing/hooks/useBillingEnumOptions';
import { quoteBillingMethodLabel } from './quoteBillingMethodLabel';
import { Card } from '@alga-psa/ui/components/Card';
import { Alert, AlertDescription, AlertTitle } from '@alga-psa/ui/components/Alert';
import { TextArea } from '@alga-psa/ui/components/TextArea';
import BackNav, { type BackToKey } from '@alga-psa/ui/components/BackNav';
import { useRecordCrumb } from '@alga-psa/ui/components/RecordCrumb';
import { Button } from '@alga-psa/ui/components/Button';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@alga-psa/ui/components/Dialog';
import LoadingIndicator from '@alga-psa/ui/components/LoadingIndicator';
import type { IContact, IQuote, QuoteConversionPreview } from '@alga-psa/types';
import { isActionMessageError, isActionPermissionError, getErrorMessage } from '@alga-psa/ui/lib/errorHandling';
import { useBillingClient } from '../../../hooks/useBillingClient';
import { getActiveClientLocationsForBilling, type BillingLocationSummary } from '../../../actions/billingClientLocationActions';
import LocationAddress from '../locations/LocationAddress';
import { buildLocationGroups, shouldShowLocationGroups } from '../locations/locationGrouping';
import CustomSelect from '@alga-psa/ui/components/CustomSelect';
import { DEFAULT_SENDER_SELECTION } from '@alga-psa/email/senderSelection';
import { listSelectableSenders } from '@alga-psa/email/senderActions';
import type { IQuoteDocumentTemplate } from '@alga-psa/types';
import { QuoteDecisionLine, signedDecisionForActivity } from './QuoteDecisionLine';
import { QuoteExternalSourceLine } from './QuoteExternalSourceLine';
import { approveQuote, convertQuoteToContract, convertQuoteToInvoice, convertQuoteToSalesOrder, createQuoteRevision, deleteQuote, downloadQuotePdf, duplicateQuote, getQuote, getQuoteApprovalSettings, getQuoteConversionPreview, listQuoteVersions, markQuoteAccepted, renderQuotePreview, requestQuoteApprovalChanges, resendQuote, saveQuoteAsTemplate, sendQuote, sendQuoteReminder, submitQuoteForApproval, updateQuote } from '../../../actions/quoteActions';
import { warnAboutImagesLeftOut } from './quoteImagesLeftOut';
import { getQuoteDocumentTemplates } from '../../../actions/quoteDocumentTemplates';
import { PreviewSheetFrame } from '../../invoice-designer/preview/PreviewSheetFrame';
import { getSalesOrderForQuote, type SalesOrderQuoteLink } from '@alga-psa/inventory/actions/salesOrderLinkActions';
import { getProductAvailability, type ProductAvailability } from '@alga-psa/inventory/actions/availabilityActions';
import { getContactsForPicker } from '@alga-psa/user-composition/actions/contactQueryActions';
import QuoteMarkAcceptedDialog from './QuoteMarkAcceptedDialog';
import QuoteSoleApproverNotice from './QuoteSoleApproverNotice';
import QuoteStatusBadge from './QuoteStatusBadge';
import { QuoteTermsContent } from '@alga-psa/ui/editor';
import { QuoteSendDialog, type QuoteSendDialogPayload } from './QuoteSendDialog';
import { isQuoteItemIncluded } from '../../../lib/quoteItemInclusion';

interface QuoteDetailProps {
  quoteId: string;
  onBack: () => void;
  /** Where onBack leads; the quote list unless the caller says otherwise. */
  backTo?: BackToKey;
  onEdit?: () => void;
  onSelectVersion?: (quoteId: string) => void;
}

function formatQuoteNumber(quote: IQuote, templateQuoteLabel: string): string {
  const baseNumber = quote.quote_number || templateQuoteLabel;
  return quote.version > 1 ? `${baseNumber} v${quote.version}` : baseNumber;
}

function hasConvertibleRecurringItems(quote: IQuote | null): boolean {
  return Boolean((quote?.quote_items || []).some((item) => item.is_recurring && !item.is_discount && isQuoteItemIncluded(item)));
}

function hasConvertibleOneTimeItems(quote: IQuote | null): boolean {
  const oneTimeItems = (quote?.quote_items || []).filter((item) => !item.is_recurring && isQuoteItemIncluded(item));
  if (oneTimeItems.some((item) => !item.is_discount)) {
    return true;
  }

  const oneTimeItemIds = new Set(oneTimeItems.filter((item) => !item.is_discount).map((item) => item.quote_item_id));
  const oneTimeServiceIds = new Set(oneTimeItems.filter((item) => !item.is_discount && item.service_id).map((item) => item.service_id));

  return oneTimeItems.some((item) => item.is_discount && (!item.applies_to_item_id || oneTimeItemIds.has(item.applies_to_item_id) || (item.applies_to_service_id ? oneTimeServiceIds.has(item.applies_to_service_id) : true)));
}

type ConversionMode = 'contract' | 'invoice' | 'sales_order';

// Product one-time lines are what convert to a sales order (F002/D2): a product-kind
// service, not recurring, not a discount, and either non-optional or an accepted option.
function hasConvertibleProductOneTimeItems(quote: IQuote | null): boolean {
  return Boolean(
    (quote?.quote_items || []).some(
      (item) =>
        item.service_item_kind === 'product' &&
        !item.is_recurring &&
        !item.is_discount &&
        isQuoteItemIncluded(item),
    ),
  );
}

const isReturnedActionError = (value: unknown) =>
  isActionMessageError(value) || isActionPermissionError(value);

// Advisory on-hand chip for tracked product lines (F006): red at zero, amber at/below the
// reorder point, plain otherwise. Nothing for untracked products or missing availability.
function renderAvailabilityChip(
  availability: ProductAvailability | null | undefined,
  t: (key: string, options?: Record<string, unknown>) => string,
) {
  if (!availability || !availability.track_stock) return null;
  const onHand = availability.on_hand_total;
  const tone =
    onHand <= 0
      ? 'bg-red-100 text-red-800'
      : availability.reorder_point != null && onHand <= availability.reorder_point
        ? 'bg-amber-100 text-amber-800'
        : 'bg-[rgb(var(--color-border-100))] text-[rgb(var(--color-text-700))]';
  return (
    <div className={`mt-2 inline-flex rounded-full px-2 py-1 text-xs font-medium ${tone}`}>
      {t('quoteDetail.availability.onHand', { defaultValue: 'On hand: {{count}}', count: onHand })}
    </div>
  );
}

function renderQuoteDetailRow(
  quote: IQuote,
  item: NonNullable<IQuote['quote_items']>[number],
  formatCurrencyFn: (amount: number, currencyCode: string) => string,
  t: (key: string, options?: Record<string, unknown>) => string,
  formatBillingFrequency: (frequency: string) => string,
  availability?: ProductAvailability | null,
) {
  const showClientSelection = quote.status === 'accepted' && item.is_optional;
  const clientSelected = isQuoteItemIncluded(item);

  return (
    <tr
      key={item.quote_item_id}
      className={showClientSelection ? (clientSelected ? 'bg-emerald-50/60' : 'bg-amber-50/70') : undefined}
    >
      <td className="px-3 py-3 align-top">
        <div className="font-medium text-foreground">{item.description}</div>
        <div className="text-xs text-muted-foreground">
          {item.service_name || t('quoteDetail.labels.customItem', { defaultValue: 'Custom item' })}
          {item.service_sku ? ` • ${item.service_sku}` : ''}
          {item.phase ? ` • ${t('msp/quotes:quoteDetail.labels.phase', { defaultValue: 'Phase: {{phase}}', phase: item.phase })}` : ''}
          {item.is_optional ? ` • ${t('quoteDetail.labels.optional', { defaultValue: 'Optional' })}` : ''}
          {item.is_recurring ? ` • ${t('quoteDetail.labels.recurring', { defaultValue: 'Recurring' })}${item.billing_frequency ? ` (${formatBillingFrequency(item.billing_frequency)})` : ''}` : ''}
        </div>
        {item.service_item_kind === 'product' ? renderAvailabilityChip(availability, t) : null}
        {showClientSelection ? (
          <div className={`mt-2 inline-flex rounded-full px-2 py-1 text-xs font-medium ${clientSelected ? 'bg-emerald-100 text-emerald-800' : 'bg-amber-100 text-amber-800'}`}>
            {clientSelected
              ? t('quoteDetail.clientSelections.selectedOptionalItem', { defaultValue: 'Client selected this optional item' })
              : t('quoteDetail.clientSelections.declinedOptionalItem', { defaultValue: 'Client declined this optional item' })}
          </div>
        ) : null}
      </td>
      <td className="px-3 py-3 align-top text-muted-foreground">{quoteBillingMethodLabel(item.billing_method, t) ?? '—'}</td>
      <td className="px-3 py-3 align-top text-muted-foreground">{item.quantity}</td>
      <td className="px-3 py-3 align-top text-muted-foreground">
        {formatCurrencyFn(item.unit_price, quote.currency_code || 'USD')}
      </td>
      <td className="px-3 py-3 align-top font-medium text-foreground">
        {formatCurrencyFn(item.total_price, quote.currency_code || 'USD')}
      </td>
    </tr>
  );
}


/** Recipient email from activity metadata; tolerates missing, null, array or JSON-string metadata. */
function viewedViaEmailLinkRecipient(metadata: unknown): string | null {
  let value = metadata;
  if (typeof value === 'string') {
    try {
      value = JSON.parse(value);
    } catch {
      return null;
    }
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const email = (value as Record<string, unknown>).recipient_email;
  return typeof email === 'string' && email.trim() ? email.trim() : null;
}

const QuoteDetail: React.FC<QuoteDetailProps> = ({ quoteId, onBack, backTo = 'quotes', onEdit, onSelectVersion }) => {
  const { t } = useTranslation('msp/quotes');
  const activityTypeLabels: Record<string, string> = {
    created: t('quoteDetail.activity.types.created', { defaultValue: 'Created' }),
    updated: t('quoteDetail.activity.types.updated', { defaultValue: 'Updated' }),
    created_revision: t('quoteDetail.activity.types.createdRevision', { defaultValue: 'Revision created' }),
    created_from_quote: t('quoteDetail.activity.types.createdFromQuote', { defaultValue: 'Created from a quote' }),
    duplicated: t('quoteDetail.activity.types.duplicated', { defaultValue: 'Duplicated' }),
    status_changed: t('quoteDetail.activity.types.statusChanged', { defaultValue: 'Status changed' }),
    superseded: t('quoteDetail.activity.types.superseded', { defaultValue: 'Superseded' }),
    sent: t('quoteDetail.activity.types.sent', { defaultValue: 'Sent' }),
    resent: t('quoteDetail.activity.types.resent', { defaultValue: 'Sent again' }),
    reminder_sent: t('quoteDetail.activity.types.reminderSent', { defaultValue: 'Reminder sent' }),
    approval_submitted: t('quoteDetail.activity.types.approvalSubmitted', { defaultValue: 'Submitted for approval' }),
    approved: t('quoteDetail.activity.types.approved', { defaultValue: 'Approved' }),
    approval_changes_requested: t('quoteDetail.activity.types.changesRequested', { defaultValue: 'Changes requested' }),
    changes_requested: t('quoteDetail.activity.types.changesRequested', { defaultValue: 'Changes requested' }),
    accepted: t('quoteDetail.activity.types.accepted', { defaultValue: 'Accepted' }),
    rejected: t('quoteDetail.activity.types.rejected', { defaultValue: 'Rejected' }),
    cancelled: t('quoteDetail.activity.types.cancelled', { defaultValue: 'Cancelled' }),
    expired: t('quoteDetail.activity.types.expired', { defaultValue: 'Expired' }),
    converted: t('quoteDetail.activity.types.converted', { defaultValue: 'Converted' }),
    converted_to_contract: t('quoteDetail.activity.types.convertedToContract', { defaultValue: 'Converted to contract' }),
    converted_to_invoice: t('quoteDetail.activity.types.convertedToInvoice', { defaultValue: 'Converted to invoice' }),
    converted_to_sales_order: t('quoteDetail.activity.types.convertedToSalesOrder', { defaultValue: 'Converted to sales order' }),
    converted_invoice_deleted: t('quoteDetail.activity.types.convertedInvoiceDeleted', { defaultValue: 'Converted invoice deleted' }),
    added_as_materials: t('quoteDetail.activity.types.addedAsMaterials', { defaultValue: 'Added as materials' }),
    signer_confirmation_claimed: t('quoteDetail.activity.types.signerConfirmationClaimed', { defaultValue: 'Signer confirmation in progress' }),
    signer_confirmation_sent: t('quoteDetail.activity.types.signerConfirmationSent', { defaultValue: 'Signer confirmation sent' }),
    signer_confirmation_failed: t('quoteDetail.activity.types.signerConfirmationFailed', { defaultValue: 'Signer confirmation failed' }),
    images_left_out: t('quoteDetail.activity.types.imagesLeftOut', { defaultValue: 'Images left out' }),
    viewed_via_email_link: t('quoteDetail.activity.viewedViaEmailLink.type', { defaultValue: 'Viewed via email link' }),
  };
  const { formatCurrency, formatDate, formatCalendarDate } = useFormatters();
  const formatBillingFrequency = useFormatBillingFrequency();
  const router = useRouter();
  const [quote, setQuote] = useState<IQuote | null>(null);
  useRecordCrumb(quote && (quote.is_template ? quote.title : formatQuoteNumber(quote, quote.title)), {
    under: quote?.is_template ? '/msp/billing?tab=quote-business-templates' : undefined,
  });
  const [clientLocations, setClientLocations] = useState<BillingLocationSummary[]>([]);
  const [versions, setVersions] = useState<IQuote[]>([]);
  const [contacts, setContacts] = useState<IContact[]>([]);
  const [isLoading, setIsLoading] = useState(true);
  const [isWorking, setIsWorking] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [conversionPreview, setConversionPreview] = useState<QuoteConversionPreview | null>(null);
  const [isConversionDialogOpen, setIsConversionDialogOpen] = useState(false);
  const [isPreviewLoading, setIsPreviewLoading] = useState(false);
  const [approvalRequired, setApprovalRequired] = useState(false);
  // Current user is the tenant's only possible approver (may approve own quotes).
  const [isSoleApprover, setIsSoleApprover] = useState(false);
  const [isMarkAcceptedOpen, setIsMarkAcceptedOpen] = useState(false);
  const [markAcceptedNote, setMarkAcceptedNote] = useState('');
  const [approvalDialogMode, setApprovalDialogMode] = useState<'approve' | 'changes' | null>(null);
  const [approvalComment, setApprovalComment] = useState('');
  const [isSendDialogOpen, setIsSendDialogOpen] = useState(false);
  const [quoteSenders, setQuoteSenders] = useState<Array<{ sender_id: string; email_address: string }>>([]);
  const [quoteEffectiveSenderAddress, setQuoteEffectiveSenderAddress] = useState('');
  const [quoteSenderId, setQuoteSenderId] = useState(DEFAULT_SENDER_SELECTION);
  const [isPreviewOpen, setIsPreviewOpen] = useState(false);
  const [previewHtml, setPreviewHtml] = useState<{ html: string; css: string; documentHtml?: string } | null>(null);
  const [isPreviewLoading2, setIsPreviewLoading2] = useState(false);
  const [documentTemplates, setDocumentTemplates] = useState<IQuoteDocumentTemplate[]>([]);
  const [isGeneratingPdf, setIsGeneratingPdf] = useState(false);
  // Sales order converted from this quote (F010) — also set right after an SO conversion (F002).
  const [convertedSo, setConvertedSo] = useState<SalesOrderQuoteLink | null>(null);
  // On-hand advisory for product lines, keyed by service_id (F006).
  const [productAvailability, setProductAvailability] = useState<Map<string, ProductAvailability>>(new Map());

  useEffect(() => {
    void loadQuote();
  }, [quoteId]);

  const loadQuote = async () => {
    try {
      setIsLoading(true);
      const [loadedQuote, loadedContacts, approvalSettings, loadedTemplates] = await Promise.all([
        getQuote(quoteId),
        getContactsForPicker('active'),
        getQuoteApprovalSettings(),
        getQuoteDocumentTemplates(),
      ]);

      if (!loadedQuote || isActionPermissionError(loadedQuote)) {
        throw new Error(
          !loadedQuote
            ? t('quoteDetail.errors.notFound', { defaultValue: 'Quote not found' })
            : getErrorMessage(loadedQuote),
        );
      }
      if (isActionPermissionError(loadedContacts) || isActionMessageError(loadedContacts)) {
        throw new Error(getErrorMessage(loadedContacts));
      }

      setQuote(loadedQuote);
      setContacts(loadedContacts);
      setApprovalRequired(!isActionPermissionError(approvalSettings) && approvalSettings.approvalRequired === true);
      setIsSoleApprover(!isActionPermissionError(approvalSettings) && approvalSettings.currentUserIsSoleApprover === true);
      setDocumentTemplates(Array.isArray(loadedTemplates) ? loadedTemplates : []);

      const loadedVersions = await listQuoteVersions(quoteId);
      setVersions(Array.isArray(loadedVersions) ? loadedVersions : []);
      setError(null);
    } catch (loadError) {
      console.error('Error loading quote detail:', loadError);
      setError(
        loadError instanceof Error
          ? loadError.message
          : t('quoteDetail.errors.load', { defaultValue: 'Failed to load quote detail' }),
      );
    } finally {
      setIsLoading(false);
    }
  };

  const { client } = useBillingClient(quote?.client_id);
  const contact = useMemo(() => contacts.find((entry) => entry.contact_name_id === quote?.contact_id) ?? null, [contacts, quote?.contact_id]);
  const acceptedOptionalItems = useMemo(
    () => (quote?.quote_items || []).filter((item) => item.is_optional),
    [quote?.quote_items]
  );

  // Location-grouped rendering: 1 distinct location ⇒ flat; ≥2 ⇒ grouped.
  const quoteItems = useMemo(() => quote?.quote_items ?? [], [quote?.quote_items]);
  const showLocationGroupedItems = useMemo(() => shouldShowLocationGroups(quoteItems), [quoteItems]);
  const locationGroups = useMemo(
    () => buildLocationGroups(quoteItems, clientLocations),
    [quoteItems, clientLocations]
  );

  useEffect(() => {
    let cancelled = false;
    const run = async () => {
      if (!quote?.client_id) {
        setClientLocations([]);
        return;
      }
      try {
        const locations = await getActiveClientLocationsForBilling(quote.client_id);
        if (isActionPermissionError(locations) || isActionMessageError(locations)) {
          if (!cancelled) setClientLocations([]);
          return;
        }
        if (!cancelled) setClientLocations(locations);
      } catch (locationError) {
        console.error('Failed to load client locations:', locationError);
        if (!cancelled) setClientLocations([]);
      }
    };
    void run();
    return () => { cancelled = true; };
  }, [quote?.client_id]);
  const canConvertToContract = useMemo(() => hasConvertibleRecurringItems(quote), [quote]);
  const canConvertToInvoice = useMemo(() => hasConvertibleOneTimeItems(quote), [quote]);
  const canConvertToSalesOrder = useMemo(() => hasConvertibleProductOneTimeItems(quote), [quote]);

  // Backlink to the sales order this quote produced, if any (F010). Advisory — a failure
  // (e.g. the link action unavailable) simply hides the link.
  useEffect(() => {
    let cancelled = false;
    void (async () => {
      if (!quote?.quote_id) {
        setConvertedSo(null);
        return;
      }
      try {
        const so = await getSalesOrderForQuote(quote.quote_id);
        if (!cancelled) setConvertedSo(so);
      } catch {
        if (!cancelled) setConvertedSo(null);
      }
    })();
    return () => { cancelled = true; };
  }, [quote?.quote_id]);

  // On-hand advisory for the quote's product lines (F006). Batched; failures render nothing.
  useEffect(() => {
    let cancelled = false;
    const productServiceIds = Array.from(
      new Set(
        (quote?.quote_items || [])
          .filter((item) => item.service_item_kind === 'product' && item.service_id)
          .map((item) => item.service_id as string),
      ),
    );
    void (async () => {
      if (productServiceIds.length === 0) {
        setProductAvailability(new Map());
        return;
      }
      try {
        const rows = await getProductAvailability(productServiceIds);
        if (!cancelled) setProductAvailability(new Map(rows.map((r) => [r.service_id, r])));
      } catch {
        if (!cancelled) setProductAvailability(new Map());
      }
    })();
    return () => { cancelled = true; };
  }, [quote?.quote_items]);

  const handleDelete = async () => {
    if (!quote) {
      return;
    }

    try {
      setIsWorking(true);
      setError(null);
      setNotice(null);
      const result = await deleteQuote(quote.quote_id);

      if (isReturnedActionError(result)) {
        throw new Error(getErrorMessage(result));
      }

      if (!result.deleted) {
        throw new Error(
          result.message
            || t('quoteDetail.errors.deleteUnavailable', {
              defaultValue: 'Quote could not be deleted',
            }),
        );
      }

      onBack();
    } catch (actionError) {
      setError(
        actionError instanceof Error
          ? actionError.message
          : t('quoteDetail.errors.delete', { defaultValue: 'Failed to delete quote' }),
      );
    } finally {
      setIsWorking(false);
    }
  };

  const handleCancelQuote = async () => {
    if (!quote) {
      return;
    }

    try {
      setIsWorking(true);
      setError(null);
      setNotice(null);
      const result = await updateQuote(quote.quote_id, { status: 'cancelled' });

      if (isReturnedActionError(result)) {
        throw new Error(getErrorMessage(result));
      }

      setQuote(result);
    } catch (actionError) {
      setError(
        actionError instanceof Error
          ? actionError.message
          : t('quoteDetail.errors.cancel', { defaultValue: 'Failed to cancel quote' }),
      );
    } finally {
      setIsWorking(false);
    }
  };

  const handleSubmitForApproval = async () => {
    if (!quote) {
      return;
    }

    try {
      setIsWorking(true);
      setError(null);
      setNotice(null);
      const result = await submitQuoteForApproval(quote.quote_id);

      if (isReturnedActionError(result)) {
        throw new Error(getErrorMessage(result));
      }

      setQuote(result);
      setNotice(
        t('quoteDetail.notices.submittedForApproval', {
          defaultValue: 'Quote submitted for internal approval.',
        }),
      );
    } catch (actionError) {
      setError(
        actionError instanceof Error
          ? actionError.message
          : t('quoteDetail.errors.submitForApproval', {
            defaultValue: 'Failed to submit quote for approval',
          }),
      );
    } finally {
      setIsWorking(false);
    }
  };

  const handleApproveQuote = async () => {
    if (!quote) {
      return;
    }

    try {
      setIsWorking(true);
      setError(null);
      setNotice(null);
      const result = await approveQuote(quote.quote_id, approvalComment);

      if (isReturnedActionError(result)) {
        throw new Error(getErrorMessage(result));
      }

      setQuote(result);
      setApprovalDialogMode(null);
      setApprovalComment('');
      setNotice(
        t('quoteDetail.notices.approved', {
          defaultValue: 'Quote approved and is ready to send.',
        }),
      );
    } catch (actionError) {
      setError(
        actionError instanceof Error
          ? actionError.message
          : t('quoteDetail.errors.approve', {
            defaultValue: 'Failed to approve quote',
          }),
      );
    } finally {
      setIsWorking(false);
    }
  };

  const handleRequestChanges = async () => {
    if (!quote) {
      return;
    }

    try {
      setIsWorking(true);
      setError(null);
      setNotice(null);
      const result = await requestQuoteApprovalChanges(quote.quote_id, approvalComment);

      if (isReturnedActionError(result)) {
        throw new Error(getErrorMessage(result));
      }

      setQuote(result);
      setApprovalDialogMode(null);
      setApprovalComment('');
      setNotice(
        t('quoteDetail.notices.requestedChanges', {
          defaultValue: 'Quote returned to draft with requested changes.',
        }),
      );
    } catch (actionError) {
      setError(
        actionError instanceof Error
          ? actionError.message
          : t('quoteDetail.errors.requestChanges', {
            defaultValue: 'Failed to request quote changes',
          }),
      );
    } finally {
      setIsWorking(false);
    }
  };

  // LEVERAGE: pattern quote-workflow-action-handlers — QuoteDetail and QuoteForm each re-implement the approve/request-changes/mark-accepted handlers, dialogs and notices; a shared quote-workflow hook/component layer is missing.
  const handleMarkAccepted = async () => {
    if (!quote) {
      return;
    }

    try {
      setIsWorking(true);
      setError(null);
      setNotice(null);
      const result = await markQuoteAccepted(quote.quote_id, markAcceptedNote);

      if (isReturnedActionError(result)) {
        throw new Error(getErrorMessage(result));
      }

      setQuote(result);
      setIsMarkAcceptedOpen(false);
      setMarkAcceptedNote('');
      setNotice(
        t('quoteDetail.notices.markedAccepted', {
          defaultValue: 'Quote marked as accepted.',
        }),
      );
    } catch (actionError) {
      setError(
        actionError instanceof Error
          ? actionError.message
          : t('quoteDetail.errors.markAccepted', {
            defaultValue: 'Failed to mark quote as accepted',
          }),
      );
    } finally {
      setIsWorking(false);
    }
  };

  const handleResendQuote = async () => {
    if (!quote) {
      return;
    }

    try {
      setIsWorking(true);
      setError(null);
      setNotice(null);
      const result = await resendQuote(quote.quote_id);

      if (isReturnedActionError(result)) {
        throw new Error(getErrorMessage(result));
      }

      setQuote(result);
      setNotice(
        t('quoteDetail.notices.resent', {
          defaultValue: 'Quote resent to the configured billing recipients.',
        }),
      );
    } catch (actionError) {
      setError(
        actionError instanceof Error
          ? actionError.message
          : t('quoteDetail.errors.resend', { defaultValue: 'Failed to resend quote' }),
      );
    } finally {
      setIsWorking(false);
    }
  };

  const handleSendReminder = async () => {
    if (!quote) {
      return;
    }

    try {
      setIsWorking(true);
      setError(null);
      setNotice(null);
      const result = await sendQuoteReminder(quote.quote_id);

      if (isReturnedActionError(result)) {
        throw new Error(getErrorMessage(result));
      }

      setQuote(result);
      setNotice(
        t('quoteDetail.notices.reminderSent', {
          defaultValue: 'Quote reminder sent to the configured billing recipients.',
        }),
      );
    } catch (actionError) {
      setError(
        actionError instanceof Error
          ? actionError.message
          : t('quoteDetail.errors.sendReminder', {
            defaultValue: 'Failed to send quote reminder',
          }),
      );
    } finally {
      setIsWorking(false);
    }
  };

  const handleDuplicateQuote = async () => {
    if (!quote) {
      return;
    }

    try {
      setIsWorking(true);
      setError(null);
      setNotice(null);
      const result = await duplicateQuote(quote.quote_id);

      if (isReturnedActionError(result)) {
        throw new Error(getErrorMessage(result));
      }

      router.push(`/msp/billing?tab=quotes&quoteId=${result.quote_id}&mode=edit`);
    } catch (actionError) {
      setError(
        actionError instanceof Error
          ? actionError.message
          : t('quoteDetail.errors.duplicate', { defaultValue: 'Failed to duplicate quote' }),
      );
    } finally {
      setIsWorking(false);
    }
  };

  const handleSaveAsTemplate = async () => {
    if (!quote) {
      return;
    }

    try {
      setIsWorking(true);
      setError(null);
      setNotice(null);
      const result = await saveQuoteAsTemplate(quote.quote_id);

      if (isReturnedActionError(result)) {
        throw new Error(getErrorMessage(result));
      }

      router.push(`/msp/billing?tab=quotes&quoteId=${result.quote_id}&mode=edit`);
    } catch (actionError) {
      setError(
        actionError instanceof Error
          ? actionError.message
          : t('quoteDetail.errors.saveAsTemplate', {
            defaultValue: 'Failed to save quote as template',
          }),
      );
    } finally {
      setIsWorking(false);
    }
  };

  const handleSendQuote = async (payload: QuoteSendDialogPayload) => {
    if (!quote) {
      return;
    }

    try {
      setIsWorking(true);
      setError(null);
      setNotice(null);
      const result = await sendQuote(quote.quote_id, payload);

      if (isReturnedActionError(result)) {
        throw new Error(getErrorMessage(result));
      }

      setQuote(result);
      setIsSendDialogOpen(false);
      setNotice(
        t('quoteDetail.notices.sent', { defaultValue: 'Quote sent to the client.' }),
      );
      warnAboutImagesLeftOut(result, t);
    } catch (actionError) {
      setError(
        actionError instanceof Error
          ? actionError.message
          : t('quoteDetail.errors.send', { defaultValue: 'Failed to send quote' }),
      );
    } finally {
      setIsWorking(false);
    }
  };

  useEffect(() => {
    if (!isSendDialogOpen) return;
    void listSelectableSenders({ mailClass: 'sales' }).then((result) => {
      setQuoteSenders(result.senders);
      setQuoteEffectiveSenderAddress(result.effectiveSenderAddress);
      setQuoteSenderId(DEFAULT_SENDER_SELECTION);
    }).catch((reason) => setError(reason instanceof Error ? reason.message : t('quoteForm.errors.loadSenders', {
      defaultValue: 'Could not load sender addresses.',
    })));
  }, [isSendDialogOpen]);

  const handleReviseQuote = async () => {
    if (!quote) {
      return;
    }

    try {
      setIsWorking(true);
      setError(null);
      setNotice(null);
      const result = await createQuoteRevision(quote.quote_id);

      if (isReturnedActionError(result)) {
        throw new Error(getErrorMessage(result));
      }

      router.push(`/msp/billing?tab=quotes&quoteId=${result.quote_id}&mode=edit`);
    } catch (actionError) {
      setError(
        actionError instanceof Error
          ? actionError.message
          : t('quoteDetail.errors.revise', {
            defaultValue: 'Failed to create quote revision',
          }),
      );
    } finally {
      setIsWorking(false);
    }
  };

  const handleDownloadPdf = async () => {
    if (!quote) {
      return;
    }

    try {
      setIsGeneratingPdf(true);
      setError(null);

      const result = await downloadQuotePdf(quote.quote_id);
      if (isReturnedActionError(result)) {
        throw new Error(getErrorMessage(result));
      }

      const { pdfData, fileName } = result as { pdfData: number[]; fileName: string };
      // LEVERAGE: pattern pdf-blob-download — keep this established download flow aligned with the other quote screens.
      const blob = new Blob([new Uint8Array(pdfData)], { type: 'application/pdf' });
      const blobUrl = window.URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = blobUrl;
      link.setAttribute('download', fileName);
      document.body.appendChild(link);
      link.click();
      document.body.removeChild(link);
      window.URL.revokeObjectURL(blobUrl);
    } catch (actionError) {
      setError(
        actionError instanceof Error
          ? actionError.message
          : t('quoteDetail.errors.downloadPdf', {
            defaultValue: 'Failed to generate quote PDF',
          }),
      );
    } finally {
      setIsGeneratingPdf(false);
    }
  };

  const handleAssignTemplate = async (templateId: string | null) => {
    if (!quote) {
      return;
    }

    try {
      setIsWorking(true);
      setError(null);
      setNotice(null);
      const result = await updateQuote(quote.quote_id, { template_id: templateId } as any);

      if (isReturnedActionError(result)) {
        throw new Error(getErrorMessage(result));
      }

      setQuote(result);
      setNotice(
        templateId
          ? t('quoteDetail.notices.templateAssigned', {
            defaultValue: 'Document template assigned.',
          })
          : t('quoteDetail.notices.templateCleared', {
            defaultValue: 'Document template cleared (using default).',
          }),
      );
    } catch (actionError) {
      setError(
        actionError instanceof Error
          ? actionError.message
          : t('quoteDetail.errors.assignTemplate', {
            defaultValue: 'Failed to assign template',
          }),
      );
    } finally {
      setIsWorking(false);
    }
  };

  const handlePreviewPdf = async () => {
    if (!quote) {
      return;
    }

    try {
      setIsPreviewLoading2(true);
      setError(null);
      // Drawn as the pages it prints as, so a layout with page breaks is read as sheets.
      const result = await renderQuotePreview(quote.quote_id, undefined, { paginate: true });

      if (isReturnedActionError(result)) {
        throw new Error(getErrorMessage(result));
      }

      setPreviewHtml(result as { html: string; css: string; documentHtml?: string });
      setIsPreviewOpen(true);
    } catch (actionError) {
      setError(
        actionError instanceof Error
          ? actionError.message
          : t('quoteDetail.errors.preview', {
            defaultValue: 'Failed to generate quote preview',
          }),
      );
    } finally {
      setIsPreviewLoading2(false);
    }
  };

  const handleOpenConversionDialog = async () => {
    if (!quote) {
      return;
    }

    try {
      setIsPreviewLoading(true);
      setError(null);
      setNotice(null);
      const preview = await getQuoteConversionPreview(quote.quote_id);

      if (isActionMessageError(preview) || isActionPermissionError(preview)) {
        throw new Error(getErrorMessage(preview));
      }

      setConversionPreview(preview);
      setIsConversionDialogOpen(true);
    } catch (previewError) {
      setError(
        previewError instanceof Error
          ? previewError.message
          : t('quoteDetail.errors.loadConversionPreview', {
            defaultValue: 'Failed to load conversion preview',
          }),
      );
    } finally {
      setIsPreviewLoading(false);
    }
  };

  const handleConfirmConversion = async (mode: ConversionMode) => {
    if (!quote) {
      return;
    }

    try {
      setIsWorking(true);
      setError(null);
      setNotice(null);

      if (mode === 'contract') {
        const result = await convertQuoteToContract(quote.quote_id);
        if (isActionMessageError(result) || isActionPermissionError(result)) {
          throw new Error(getErrorMessage(result));
        }
        setQuote(result.quote);
        setNotice(
          t('quoteForm.notices.createdDraftContract', {
            defaultValue: 'Created draft contract {{name}}.',
            name: result.contract.contract_name,
          }),
        );
      } else if (mode === 'invoice') {
        const result = await convertQuoteToInvoice(quote.quote_id);
        if (isActionMessageError(result) || isActionPermissionError(result)) {
          throw new Error(getErrorMessage(result));
        }
        setQuote(result.quote);
        setNotice(
          t('quoteForm.notices.createdDraftInvoice', {
            defaultValue: 'Created draft invoice {{name}}.',
            name: result.invoice.invoice_number,
          }),
        );
      } else if (mode === 'sales_order') {
        const result = await convertQuoteToSalesOrder(quote.quote_id);
        if (isActionMessageError(result) || isActionPermissionError(result)) {
          throw new Error(getErrorMessage(result));
        }
        setQuote(result.quote);
        setConvertedSo({ so_id: result.so_id, so_number: result.so_number, status: 'draft' });
        setNotice(
          t('quoteDetail.notices.createdSalesOrder', {
            defaultValue: 'Created draft sales order {{number}}. Product lines will bill on fulfillment.',
            number: result.so_number,
          }),
        );
      }

      setIsConversionDialogOpen(false);
      setConversionPreview(null);
    } catch (conversionError) {
      setError(
        conversionError instanceof Error
          ? conversionError.message
          : t('quoteDetail.errors.convert', { defaultValue: 'Failed to convert quote' }),
      );
    } finally {
      setIsWorking(false);
    }
  };

  const renderPrimaryActions = () => {
    if (!quote) {
      return null;
    }

    const status = quote.status || 'draft';

    switch (status) {
      case 'draft':
        return (
          <>
            {onEdit ? <Button id="quote-detail-edit" onClick={onEdit} disabled={isWorking}>{t('common.actions.edit', { defaultValue: 'Edit' })}</Button> : null}
            {approvalRequired ? (
              <Button id="quote-detail-submit-approval" onClick={() => void handleSubmitForApproval()} disabled={isWorking}>{t('common.actions.submitForApproval', { defaultValue: 'Submit for approval' })}</Button>
            ) : (
              <Button id="quote-detail-send" onClick={() => setIsSendDialogOpen(true)} disabled={isWorking}>{t('common.actions.sendToClient', { defaultValue: 'Send to client' })}</Button>
            )}
            <Button id="quote-detail-delete" variant="outline" onClick={() => void handleDelete()} disabled={isWorking}>{t('common.actions.delete', { defaultValue: 'Delete' })}</Button>
          </>
        );
      case 'pending_approval':
        return (
          <>
            <Button id="quote-detail-approve" onClick={() => setApprovalDialogMode('approve')} disabled={isWorking}>{t('common.actions.approve', { defaultValue: 'Approve' })}</Button>
            <Button id="quote-detail-request-changes" variant="outline" onClick={() => setApprovalDialogMode('changes')} disabled={isWorking}>{t('common.actions.requestChanges', { defaultValue: 'Request changes' })}</Button>
          </>
        );
      case 'sent':
        return (
          <>
            <Button id="quote-detail-revise" onClick={() => void handleReviseQuote()} disabled={isWorking}>{t('common.actions.revise', { defaultValue: 'Revise' })}</Button>
            <Button id="quote-detail-resend" variant="outline" onClick={() => void handleResendQuote()} disabled={isWorking}>{t('common.actions.resend', { defaultValue: 'Resend' })}</Button>
            <Button id="quote-detail-reminder" variant="outline" onClick={() => void handleSendReminder()} disabled={isWorking}>{t('common.actions.sendReminder', { defaultValue: 'Send reminder' })}</Button>
            <Button id="quote-detail-mark-accepted" variant="outline" onClick={() => setIsMarkAcceptedOpen(true)} disabled={isWorking}>{t('common.actions.markAccepted', { defaultValue: 'Mark as accepted' })}</Button>
            <Button id="quote-detail-cancel" variant="outline" onClick={() => void handleCancelQuote()} disabled={isWorking}>{t('common.actions.cancel', { defaultValue: 'Cancel' })}</Button>
          </>
        );
      case 'rejected':
      case 'expired':
      case 'cancelled':
        return <Button id="quote-detail-revise" onClick={() => void handleReviseQuote()} disabled={isWorking}>{t('common.actions.revise', { defaultValue: 'Revise' })}</Button>;
      case 'accepted':
        return (
          <>
            {(canConvertToContract || canConvertToInvoice || canConvertToSalesOrder) && (
              <Button id="quote-detail-convert" onClick={() => void handleOpenConversionDialog()} disabled={isWorking || isPreviewLoading}>
                {t('quoteForm.actions.convert', { defaultValue: 'Convert to…' })}
              </Button>
            )}
            <Button id="quote-detail-revise" variant="outline" onClick={() => void handleReviseQuote()} disabled={isWorking}>{t('common.actions.revise', { defaultValue: 'Revise' })}</Button>
          </>
        );
      case 'approved':
        return <Button id="quote-detail-send-approved" onClick={() => setIsSendDialogOpen(true)} disabled={isWorking}>{t('common.actions.sendToClient', { defaultValue: 'Send to client' })}</Button>;
      default:
        return onEdit ? <Button id="quote-detail-edit" onClick={onEdit} disabled={isWorking}>{t('common.actions.edit', { defaultValue: 'Edit' })}</Button> : null;
    }
  };

  if (isLoading) {
    return (
      <Card>
        <div className="p-4">
          <LoadingIndicator
            className="py-12 text-muted-foreground"
            layout="stacked"
            spinnerProps={{ size: 'md' }}
            text={t('quoteDetail.loading', { defaultValue: 'Loading quote details...' })}
            textClassName="text-muted-foreground"
          />
        </div>
      </Card>
    );
  }

  if (error || !quote) {
    return (
      <Card>
        <div className="flex items-start gap-3 p-4">
          <BackNav id="quote-detail-back-error" onBack={onBack} backTo={backTo} />
          <Alert variant="destructive" className="min-w-0 flex-1">
            <AlertTitle>{t('quoteDetail.title', { defaultValue: 'Quote detail' })}</AlertTitle>
            <AlertDescription>{error || t('quoteDetail.errors.notFound', { defaultValue: 'Quote not found' })}</AlertDescription>
          </Alert>
        </div>
      </Card>
    );
  }

  // Quote summary amounts are persisted in minor units; the major-unit
  // formatter would inflate them 100x if passed directly, so convert once here.
  const formatSummaryAmount = (minorUnits: number | null | undefined): string =>
    formatCurrency((Number(minorUnits) || 0) / 100, quote.currency_code || 'USD');

  return (
    <Card>
      <div className="p-4 space-y-6">
        <div className="flex flex-col gap-3 md:flex-row md:items-start md:justify-between">
          <div className="space-y-1">
            <div className="text-sm text-muted-foreground">{formatQuoteNumber(quote, t('quoteDetail.labels.templateQuote', { defaultValue: 'Template quote' }))}</div>
            <div className="flex items-start gap-3">
              <BackNav id="quote-detail-back" onBack={onBack} backTo={backTo} />
              <h2 className="min-w-0 text-2xl font-semibold text-foreground">{quote.title}</h2>
            </div>
            <div>
              <QuoteStatusBadge status={quote.status || 'draft'} />
            </div>
          </div>
          <div className="flex flex-wrap gap-2">
            {renderPrimaryActions()}
            {!quote.is_template ? (
              <>
                <Button id="quote-detail-duplicate" variant="outline" onClick={() => void handleDuplicateQuote()} disabled={isWorking}>{t('common.actions.duplicate', { defaultValue: 'Duplicate' })}</Button>
                <Button id="quote-detail-save-template" variant="outline" onClick={() => void handleSaveAsTemplate()} disabled={isWorking}>{t('quoteDetail.actions.saveAsTemplate', { defaultValue: 'Save as template' })}</Button>
              </>
            ) : null}
            <Button id="quote-detail-preview-pdf" variant="outline" onClick={() => void handlePreviewPdf()} disabled={isWorking || isPreviewLoading2}>
              {isPreviewLoading2
                ? t('common.states.loading', { defaultValue: 'Loading...' })
                : t('quoteDetail.actions.preview', { defaultValue: 'Preview' })}
            </Button>
            <Button id="quote-detail-view-pdf" variant="outline" onClick={() => void handleDownloadPdf()} disabled={isWorking || isGeneratingPdf}>
              {isGeneratingPdf
                ? t('common.states.generating', { defaultValue: 'Generating...' })
                : t('common.actions.downloadPdf', { defaultValue: 'Download PDF' })}
            </Button>
          </div>
        </div>

        {approvalRequired && isSoleApprover && (quote.status === 'pending_approval' || quote.status === 'draft') ? (
          <QuoteSoleApproverNotice
            id="quote-detail-sole-approver-notice"
            context={quote.status === 'pending_approval' ? 'pending' : 'draft'}
          />
        ) : null}

        {notice ? (
          <Alert>
            <AlertTitle>{t('quoteDetail.alerts.update', { defaultValue: 'Quote update' })}</AlertTitle>
            <AlertDescription>{notice}</AlertDescription>
          </Alert>
        ) : null}

        {quote.external_source ? <QuoteExternalSourceLine source={quote.external_source} /> : null}

        {quote.converted_contract_id || quote.converted_invoice_id || convertedSo ? (
          <section className="flex flex-wrap gap-2 rounded-lg border border-border p-4">
            {quote.converted_contract_id ? (
              <Button
                id="quote-detail-open-converted-contract"
                variant="outline"
                onClick={() => router.push(`/msp/billing?tab=client-contracts&contractId=${quote.converted_contract_id}`)}
              >
                {t('quoteDetail.actions.openConvertedContract', { defaultValue: 'Open converted contract' })}
              </Button>
            ) : null}
            {quote.converted_invoice_id ? (
              <Button
                id="quote-detail-open-converted-invoice"
                variant="outline"
                onClick={() => router.push(`/msp/billing?tab=invoicing&subtab=drafts&invoiceId=${quote.converted_invoice_id}`)}
              >
                {t('quoteDetail.actions.openConvertedInvoice', { defaultValue: 'Open converted invoice' })}
              </Button>
            ) : null}
            {convertedSo ? (
              <Button
                id="quote-detail-open-converted-sales-order"
                variant="outline"
                onClick={() => router.push('/msp/inventory/sales-orders')}
              >
                {t('quoteDetail.actions.openConvertedSalesOrder', {
                  defaultValue: 'Converted to {{number}}',
                  number: convertedSo.so_number,
                })}
              </Button>
            ) : null}
          </section>
        ) : null}

        <section className="grid gap-4 rounded-lg border border-border p-4 md:grid-cols-2 xl:grid-cols-3">
          <div>
            <div className="text-xs uppercase tracking-wide text-muted-foreground">{t('common.labels.client', { defaultValue: 'Client' })}</div>
            <div className="mt-1 font-medium">{client?.client_name || quote.client_id || '—'}</div>
          </div>
          <div>
            <div className="text-xs uppercase tracking-wide text-muted-foreground">{t('common.labels.contact', { defaultValue: 'Contact' })}</div>
            <div className="mt-1 font-medium">{contact?.full_name || quote.contact_id || '—'}</div>
          </div>
          <div>
            <div className="text-xs uppercase tracking-wide text-muted-foreground">{t('common.labels.quoteDate', { defaultValue: 'Quote date' })}</div>
            <div className="mt-1 font-medium">{quote.quote_date ? formatCalendarDate(quote.quote_date) : '—'}</div>
          </div>
          <div>
            <div className="text-xs uppercase tracking-wide text-muted-foreground">{t('common.labels.validUntil', { defaultValue: 'Valid until' })}</div>
            <div className="mt-1 font-medium">{quote.valid_until ? formatCalendarDate(quote.valid_until) : '—'}</div>
          </div>
          <div>
            <div className="text-xs uppercase tracking-wide text-muted-foreground">{t('common.labels.poNumber', { defaultValue: 'PO number' })}</div>
            <div className="mt-1 font-medium">{quote.po_number || '—'}</div>
          </div>
          <div>
            <div className="text-xs uppercase tracking-wide text-muted-foreground">{t('common.labels.total', { defaultValue: 'Total' })}</div>
            <div className="mt-1 font-medium">{formatSummaryAmount(quote.total_amount)}</div>
          </div>
        </section>

        <section className="grid gap-3 rounded-lg border border-border p-4 md:grid-cols-2 xl:grid-cols-4">
          <div>
            <div className="text-xs uppercase tracking-wide text-muted-foreground">{t('common.labels.subtotal', { defaultValue: 'Subtotal' })}</div>
            <div className="mt-1 text-lg font-semibold">{formatSummaryAmount(quote.subtotal)}</div>
          </div>
          <div>
            <div className="text-xs uppercase tracking-wide text-muted-foreground">{t('common.labels.discounts', { defaultValue: 'Discounts' })}</div>
            <div className="mt-1 text-lg font-semibold">{formatSummaryAmount(quote.discount_total)}</div>
          </div>
          <div>
            <div className="text-xs uppercase tracking-wide text-muted-foreground">{t('common.labels.tax', { defaultValue: 'Tax' })}</div>
            <div className="mt-1 text-lg font-semibold">{formatSummaryAmount(quote.tax)}</div>
          </div>
          <div>
            <div className="text-xs uppercase tracking-wide text-muted-foreground">{t('common.labels.total', { defaultValue: 'Total' })}</div>
            <div className="mt-1 text-lg font-semibold">{formatSummaryAmount(quote.total_amount)}</div>
          </div>
        </section>

        <section className="rounded-lg border border-border p-4">
          <div className="flex flex-col gap-3 md:flex-row md:items-end md:justify-between">
            <div>
              <h3 className="text-base font-semibold">{t('quoteDetail.sections.quoteLayout', { defaultValue: 'Quote layout' })}</h3>
              <p className="text-sm text-muted-foreground">
                {t('quoteForm.fields.quoteLayoutHelp', {
                  defaultValue: "Choose which layout to use for this quote's PDF. Leave empty to use the default.",
                })}
              </p>
            </div>
            <div className="w-full md:w-72">
              <CustomSelect
                id="quote-detail-template-select"
                value={quote.template_id || undefined}
                onValueChange={(value) => void handleAssignTemplate(value || null)}
                placeholder={t('quoteForm.placeholders.useDefaultLayout', { defaultValue: 'Use default layout' })}
                allowClear
                options={documentTemplates.map((template) => ({
                  value: template.template_id,
                  label: `${template.name}${template.isStandard ? ` (${t('common.badges.standard', { defaultValue: 'Standard' })})` : ''}`,
                }))}
              />
            </div>
          </div>
        </section>

        <section className="space-y-3 rounded-lg border border-border p-4">
          <h3 className="text-base font-semibold">{t('quoteDetail.sections.versionHistory', { defaultValue: 'Version history' })}</h3>
          {versions.length > 0 ? (
            <div className="flex flex-wrap gap-2">
              {versions.map((version) => (
                <Button
                  key={version.quote_id}
                  id={`quote-version-${version.quote_id}`}
                  type="button"
                  variant={version.quote_id === quote.quote_id ? 'default' : 'outline'}
                  onClick={() => onSelectVersion?.(version.quote_id)}
                  disabled={version.quote_id === quote.quote_id}
                >
                  {formatQuoteNumber(version, t('quoteDetail.labels.templateQuote', { defaultValue: 'Template quote' }))}
                </Button>
              ))}
            </div>
          ) : (
            <p className="text-sm text-muted-foreground">{t('quoteDetail.empty.revisions', { defaultValue: 'No prior revisions for this quote yet.' })}</p>
          )}
        </section>

        <section className="space-y-2 rounded-lg border border-border p-4">
          <h3 className="text-base font-semibold">{t('quoteDetail.sections.scopeOfWork', { defaultValue: 'Scope of work' })}</h3>
          <p className="whitespace-pre-wrap text-sm text-foreground">{quote.description || '—'}</p>
        </section>

        {quote.status === 'accepted' && (
          <section className="space-y-2 rounded-lg border border-emerald-300 dark:border-emerald-700 bg-emerald-50 dark:bg-emerald-950/30 p-4">
            <h3 className="text-base font-semibold text-emerald-800 dark:text-emerald-300">{t('quoteForm.alerts.accepted', { defaultValue: 'Quote accepted' })}</h3>
            <div className="text-sm text-emerald-700 dark:text-emerald-400 space-y-1">
              {quote.decisions?.[0]?.decision === 'accepted'
                ? <p data-testid="quote-accepted-by"><QuoteDecisionLine decision={quote.decisions[0]} /></p>
                : quote.accepted_by_name && <p><span className="font-medium">{t('quoteDetail.status.acceptedBy', { defaultValue: 'Accepted by:' })}</span> {quote.accepted_by_name}</p>}
              {quote.accepted_at && <p><span className="font-medium">{t('quoteDetail.status.acceptedOn', { defaultValue: 'Accepted on:' })}</span> {formatDate(quote.accepted_at)}</p>}
            </div>
          </section>
        )}

        {quote.status === 'rejected' && (
          <section className="space-y-2 rounded-lg border border-red-300 dark:border-red-700 bg-red-50 dark:bg-red-950/30 p-4">
            <h3 className="text-base font-semibold text-red-800 dark:text-red-300">{t('quoteForm.alerts.rejected', { defaultValue: 'Quote rejected' })}</h3>
            <div className="text-sm text-red-700 dark:text-red-400 space-y-1">
              {quote.decisions?.[0]?.decision === 'rejected' && <p data-testid="quote-rejected-by"><QuoteDecisionLine decision={quote.decisions[0]} /></p>}
              {quote.rejected_at && <p><span className="font-medium">{t('quoteDetail.status.rejectedOn', { defaultValue: 'Rejected on:' })}</span> {formatDate(quote.rejected_at)}</p>}
              {quote.rejection_reason && <p><span className="font-medium">{t('quoteDetail.status.reason', { defaultValue: 'Reason:' })}</span> {quote.rejection_reason}</p>}
            </div>
          </section>
        )}

        <section className="space-y-3 rounded-lg border border-border p-4">
          <h3 className="text-base font-semibold">{t('quoteDetail.sections.lineItems', { defaultValue: 'Line items' })}</h3>
          {quote.status === 'accepted' && acceptedOptionalItems.length > 0 ? (
            <Alert>
              <AlertTitle>{t('quoteDetail.alerts.clientConfigurationSubmitted', { defaultValue: 'Client configuration submitted' })}</AlertTitle>
              <AlertDescription>
                {t('quoteDetail.alerts.clientConfigurationSubmittedDescription', {
                  defaultValue:
                    'Review the optional line items below before converting this quote. Selected items are marked as included, and declined items are highlighted for follow-up.',
                })}
              </AlertDescription>
            </Alert>
          ) : null}
          {quoteItems.length ? (
            showLocationGroupedItems ? (
              <div className="space-y-4">
                {locationGroups.map((group) => {
                  const subtotal = group.items
                    .filter((item) => !item.is_discount && isQuoteItemIncluded(item))
                    .reduce((sum, item) => sum + (Number(item.total_price) || 0), 0);
                  return (
                    <div key={group.key} className="overflow-hidden rounded-md border border-border">
                      <div className="flex flex-col gap-2 border-b border-border bg-muted/40 px-4 py-3 md:flex-row md:items-start md:justify-between">
                        <div>
                          <div className="text-xs font-medium uppercase tracking-wide text-muted-foreground">
                            {t('quoteDetail.locations.groupHeading', { defaultValue: 'Location' })}
                          </div>
                          <div className="mt-1">
                            <LocationAddress
                              location={group.location}
                              showName
                              emptyText={t('quoteDetail.locations.unassigned', { defaultValue: 'Items without a location' })}
                            />
                          </div>
                        </div>
                        <div className="text-sm">
                          <div className="text-xs uppercase tracking-wide text-muted-foreground">
                            {t('quoteDetail.locations.subtotal', { defaultValue: 'Location subtotal' })}
                          </div>
                          <div className="mt-1 font-semibold">{formatCurrency(subtotal, quote.currency_code || 'USD')}</div>
                        </div>
                      </div>
                      <div className="overflow-x-auto">
                        <table className="min-w-full divide-y divide-border text-sm">
                          <thead className="bg-background text-left">
                            <tr>
                              <th className="px-3 py-2 font-medium">{t('quoteDetail.table.description', { defaultValue: 'Description' })}</th>
                              <th className="px-3 py-2 font-medium">{t('quoteDetail.table.billing', { defaultValue: 'Billing' })}</th>
                              <th className="px-3 py-2 font-medium">{t('quoteDetail.table.quantity', { defaultValue: 'Qty' })}</th>
                              <th className="px-3 py-2 font-medium">{t('quoteDetail.table.unitPrice', { defaultValue: 'Unit price' })}</th>
                              <th className="px-3 py-2 font-medium">{t('quoteDetail.table.total', { defaultValue: 'Total' })}</th>
                            </tr>
                          </thead>
                          <tbody className="divide-y divide-border bg-background">
                            {group.items.map((item) => renderQuoteDetailRow(quote, item, formatCurrency, t, formatBillingFrequency, item.service_id ? productAvailability.get(item.service_id) : null))}
                          </tbody>
                        </table>
                      </div>
                    </div>
                  );
                })}
              </div>
            ) : (
              <div className="overflow-x-auto rounded-md border border-border">
                <table className="min-w-full divide-y divide-border text-sm">
                  <thead className="bg-muted/40 text-left">
                    <tr>
                      <th className="px-3 py-2 font-medium">{t('quoteDetail.table.description', { defaultValue: 'Description' })}</th>
                      <th className="px-3 py-2 font-medium">{t('quoteDetail.table.billing', { defaultValue: 'Billing' })}</th>
                      <th className="px-3 py-2 font-medium">{t('quoteDetail.table.quantity', { defaultValue: 'Qty' })}</th>
                      <th className="px-3 py-2 font-medium">{t('quoteDetail.table.unitPrice', { defaultValue: 'Unit price' })}</th>
                      <th className="px-3 py-2 font-medium">{t('quoteDetail.table.total', { defaultValue: 'Total' })}</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-border bg-background">
                    {quoteItems.map((item) => renderQuoteDetailRow(quote, item, formatCurrency, t, formatBillingFrequency, item.service_id ? productAvailability.get(item.service_id) : null))}
                  </tbody>
                </table>
              </div>
            )
          ) : (
            <p className="text-sm text-muted-foreground">{t('quoteDetail.empty.lineItems', { defaultValue: 'No line items on this quote yet.' })}</p>
          )}
        </section>

        <section className="grid gap-4 lg:grid-cols-2">
          <div className="space-y-2 rounded-lg border border-border p-4">
            <h3 className="text-base font-semibold">{t('quoteDetail.sections.clientNotes', { defaultValue: 'Client notes' })}</h3>
            <p className="whitespace-pre-wrap text-sm text-foreground">{quote.client_notes || '—'}</p>
          </div>
          <div className="space-y-2 rounded-lg border border-border p-4">
            <h3 className="text-base font-semibold">{t('quoteDetail.sections.internalNotes', { defaultValue: 'Internal notes' })}</h3>
            <p className="whitespace-pre-wrap text-sm text-foreground">{quote.internal_notes || '—'}</p>
          </div>
        </section>

        <section className="space-y-2 rounded-lg border border-border p-4">
          <h3 className="text-base font-semibold">{t('quoteDetail.sections.termsAndConditions', { defaultValue: 'Terms & conditions' })}</h3>
          <QuoteTermsContent
            id="quote-detail-terms-content"
            block={quote.terms_and_conditions_block}
            text={quote.terms_and_conditions}
            textClassName="text-sm text-foreground"
            richClassName="text-sm text-foreground"
            emptyFallback="—"
          />
        </section>

        <section className="space-y-3 rounded-lg border border-border p-4">
          <h3 className="text-base font-semibold">{t('quoteDetail.sections.activityLog', { defaultValue: 'Activity log' })}</h3>
          {quote.quote_activities?.length ? (
            <div className="space-y-3">
              {quote.quote_activities.map((activity) => (
                <div key={activity.activity_id} className="rounded-md border border-border p-3">
                  <div className="flex flex-col gap-1 md:flex-row md:items-center md:justify-between">
                    <div className="font-medium text-foreground">
                      {(() => {
                        const linked = signedDecisionForActivity(quote.decisions, activity);
                        if (linked) return <QuoteDecisionLine decision={linked} />;
                        if (activity.activity_type === 'viewed_via_email_link') {
                          const recipient = viewedViaEmailLinkRecipient(activity.metadata);
                          return recipient
                            ? t('quoteDetail.activity.viewedViaEmailLink.descriptionWithRecipient', {
                              defaultValue: 'Quote viewed via email link by {{email}}',
                              email: recipient,
                            })
                            : t('quoteDetail.activity.viewedViaEmailLink.description', { defaultValue: 'Quote viewed via email link' });
                        }
                        return activity.description;
                      })()}
                    </div>
                    <div className="text-xs text-muted-foreground">{activity.created_at ? formatDate(activity.created_at) : '—'}</div>
                  </div>
                  <div className="mt-1 text-xs uppercase tracking-wide text-muted-foreground">
                    {activityTypeLabels[activity.activity_type] ?? activity.activity_type.replace(/_/g, ' ')}
                  </div>
                </div>
              ))}
            </div>
          ) : (
            <p className="text-sm text-muted-foreground">{t('quoteDetail.empty.activity', { defaultValue: 'No quote activity recorded yet.' })}</p>
          )}
        </section>
      </div>
      <Dialog
        id="quote-conversion-preview"
        isOpen={isConversionDialogOpen}
        onClose={() => setIsConversionDialogOpen(false)}
        footer={(
          <div className="flex flex-wrap justify-end gap-2">
            <Button id="quote-conversion-cancel" variant="outline" onClick={() => setIsConversionDialogOpen(false)} disabled={isWorking}>{t('common.actions.cancel', { defaultValue: 'Cancel' })}</Button>
            {conversionPreview && conversionPreview.sales_order_items.length > 0 && !conversionPreview.existing_sales_order && (
              <Button id="quote-conversion-sales-order" onClick={() => void handleConfirmConversion('sales_order')} disabled={isWorking}>
                {t('quoteConversion.actions.salesOrder', { defaultValue: 'Create sales order' })}
              </Button>
            )}
            {conversionPreview && conversionPreview.contract_items.length > 0 && !conversionPreview.contract_blocked_reason && (
              <Button id="quote-conversion-contract" onClick={() => void handleConfirmConversion('contract')} disabled={isWorking}>
                {t('quoteConversion.actions.contract', { defaultValue: 'Create draft contract' })}
              </Button>
            )}
            {conversionPreview && conversionPreview.invoice_items.length > 0 && (
              <Button
                id="quote-conversion-invoice"
                // Secondary while it competes with the sales-order path: both
                // would bill the same product lines, so only one reads as the
                // default action.
                variant={conversionPreview.sales_order_items.length > 0 && !conversionPreview.existing_sales_order ? 'outline' : 'default'}
                onClick={() => void handleConfirmConversion('invoice')}
                disabled={isWorking || Boolean(conversionPreview.invoice_error)}
              >
                {t('quoteConversion.actions.invoice', { defaultValue: 'Create draft invoice' })}
              </Button>
            )}
          </div>
        )}
      >
        <DialogContent className="sm:max-w-3xl">
          <DialogHeader>
            <DialogTitle>{t('quoteForm.dialogs.conversion.title', { defaultValue: 'Conversion preview' })}</DialogTitle>
            <DialogDescription>
              {t('quoteForm.dialogs.conversion.description', {
                defaultValue: 'Review what this quote conversion will create before confirming.',
              })}
            </DialogDescription>
          </DialogHeader>

          {conversionPreview ? (
            <div className="space-y-4">
              {conversionPreview.invoice_error && (
                <Alert variant="destructive">
                  <AlertDescription>{conversionPreview.invoice_error}</AlertDescription>
                </Alert>
              )}
              {conversionPreview.contract_blocked_reason && (
                <Alert variant="destructive" id="quote-conversion-contract-blocked">
                  <AlertDescription>
                    {conversionPreview.contract_blocked_item_description != null
                      ? t('quoteConversion.contractBlockedServiceless', {
                          defaultValue: conversionPreview.contract_blocked_reason,
                          description: conversionPreview.contract_blocked_item_description,
                        })
                      : conversionPreview.contract_blocked_reason}
                  </AlertDescription>
                </Alert>
              )}
              {conversionPreview.sales_order_items.length > 0 ? (
                <div className="rounded-lg border border-border bg-muted/40 p-3 text-sm text-muted-foreground">
                  {conversionPreview.existing_sales_order
                    ? t('quoteConversion.salesOrder.existingNote', {
                        defaultValue: 'This quote was already converted to sales order {{soNumber}}.',
                        soNumber: conversionPreview.existing_sales_order.so_number ?? '',
                      })
                    : t('quoteConversion.salesOrder.note', {
                        defaultValue:
                          'Product lines can be billed one of two ways: create a sales order to bill them on fulfillment, or invoice them directly. Creating the sales order removes them from invoice conversion, so nothing double-bills.',
                      })}
                </div>
              ) : null}
              <div className="grid gap-3 md:grid-cols-4">
                <div className="rounded-lg border border-border p-3">
                  <div className="text-xs uppercase tracking-wide text-muted-foreground">{t('quoteConversion.sections.contractItems', { defaultValue: 'Contract items' })}</div>
                  <div className="mt-1 text-lg font-semibold">{conversionPreview.contract_items.length}</div>
                </div>
                <div className="rounded-lg border border-border p-3">
                  <div className="text-xs uppercase tracking-wide text-muted-foreground">{t('quoteConversion.sections.invoiceItems', { defaultValue: 'Invoice items' })}</div>
                  <div className="mt-1 text-lg font-semibold">{conversionPreview.invoice_items.length}</div>
                </div>
                <div className="rounded-lg border border-border p-3">
                  <div className="text-xs uppercase tracking-wide text-muted-foreground">{t('quoteConversion.sections.salesOrderItems', { defaultValue: 'Sales order lines' })}</div>
                  <div className="mt-1 text-lg font-semibold">{conversionPreview.sales_order_items.length}</div>
                </div>
                <div className="rounded-lg border border-border p-3">
                  <div className="text-xs uppercase tracking-wide text-muted-foreground">{t('quoteConversion.sections.excludedItems', { defaultValue: 'Excluded items' })}</div>
                  <div className="mt-1 text-lg font-semibold">{conversionPreview.excluded_items.length}</div>
                </div>
              </div>

              {conversionPreview.sales_order_items.length > 0 && (
                <section className="space-y-2 rounded-lg border border-border p-4">
                  <h3 className="text-base font-semibold">
                    {conversionPreview.existing_sales_order
                      ? t('quoteConversion.sections.onSalesOrder', {
                          defaultValue: 'On sales order {{soNumber}}',
                          soNumber: conversionPreview.existing_sales_order.so_number ?? '',
                        })
                      : t('quoteConversion.sections.willBecomeSalesOrderLines', { defaultValue: 'Will become sales order lines' })}
                  </h3>
                  {conversionPreview.sales_order_items.length ? (
                    <div className="space-y-2">
                      {conversionPreview.sales_order_items.map((item) => (
                        <div key={item.quote_item_id} className="rounded-md border border-border p-3">
                          <div className="font-medium text-foreground">{item.description}</div>
                          <div className="text-sm text-muted-foreground">
                            {quoteBillingMethodLabel(item.billing_method, t) ?? t('quoteConversion.summary.fixed', { defaultValue: 'fixed' })} • {t('quoteLineItems.columns.quantity', { defaultValue: 'Qty' })} {item.quantity} • {formatCurrency(item.total_price, quote.currency_code || 'USD')}
                          </div>
                          {conversionPreview.existing_sales_order ? (
                            <div className="text-sm text-muted-foreground">
                              {t('quoteConversion.summary.billedViaSalesOrder', {
                                defaultValue: 'Billed from sales order {{soNumber}} on fulfillment',
                                soNumber: conversionPreview.existing_sales_order.so_number ?? '',
                              })}
                            </div>
                          ) : null}
                        </div>
                      ))}
                    </div>
                  ) : (
                    <p className="text-sm text-muted-foreground">{t('quoteConversion.empty.salesOrderItems', { defaultValue: 'No product lines will move to a sales order.' })}</p>
                  )}
                </section>
              )}

              <section className="space-y-2 rounded-lg border border-border p-4">
                <h3 className="text-base font-semibold">{t('quoteConversion.sections.willBecomeContractLines', { defaultValue: 'Will become contract lines' })}</h3>
                {conversionPreview.contract_items.length ? (
                  <div className="space-y-2">
                    {conversionPreview.contract_items.map((item) => (
                      <div key={item.quote_item_id} className="rounded-md border border-border p-3">
                        <div className="font-medium text-foreground">{item.description}</div>
                        <div className="text-sm text-muted-foreground">
                          {quoteBillingMethodLabel(item.billing_method, t) ?? t('quoteConversion.summary.fixed', { defaultValue: 'fixed' })} • {t('quoteLineItems.columns.quantity', { defaultValue: 'Qty' })} {item.quantity} • {formatCurrency(item.total_price, quote.currency_code || 'USD')}
                        </div>
                      </div>
                    ))}
                  </div>
                ) : (
                  <p className="text-sm text-muted-foreground">{t('quoteConversion.empty.contractItems', { defaultValue: 'No recurring items will convert to a contract.' })}</p>
                )}
                {conversionPreview.contract_discounts.length > 0 && (
                  <div className="space-y-2" data-testid="quote-conversion-contract-discounts">
                    <h4 className="text-sm font-semibold">{t('quoteConversion.sections.carriedDiscounts', { defaultValue: 'Discounts carried onto contract lines' })}</h4>
                    {conversionPreview.contract_discounts.map((discount) => (
                      <div key={`${discount.quote_item_id}:${discount.line_quote_item_id}`} className="rounded-md border border-border p-3">
                        <div className="font-medium text-foreground">{discount.description}</div>
                        <div className="text-sm text-muted-foreground">
                          {discount.line_description} {'\u2022'} {discount.discount_type === 'percentage' && discount.percentage !== null
                            ? `${discount.percentage}%`
                            : `-${formatCurrency(discount.amount, quote.currency_code || 'USD')}`}
                        </div>
                      </div>
                    ))}
                  </div>
                )}
                {conversionPreview.contract_items.length > 0 && (
                  <div className="text-sm font-medium text-foreground" data-testid="quote-conversion-contract-monthly-total">
                    {t('quoteConversion.summary.monthlyTotal', { defaultValue: 'Monthly total after discounts' })}: {formatCurrency(conversionPreview.contract_monthly_total, quote.currency_code || 'USD')}
                  </div>
                )}
              </section>

              <section className="space-y-2 rounded-lg border border-border p-4">
                <h3 className="text-base font-semibold">{t('quoteConversion.sections.willBecomeInvoiceCharges', { defaultValue: 'Will become invoice charges' })}</h3>
                {conversionPreview.invoice_items.length ? (
                  <div className="space-y-2">
                    {conversionPreview.invoice_items.map((item) => (
                      <div key={item.quote_item_id} className="rounded-md border border-border p-3">
                        <div className="font-medium text-foreground">{item.description}</div>
                        <div className="text-sm text-muted-foreground">
                          {item.is_discount
                            ? t('quoteConversion.summary.discount', { defaultValue: 'Discount' })
                            : (quoteBillingMethodLabel(item.billing_method, t) ?? t('quoteConversion.summary.fixed', { defaultValue: 'fixed' }))} • {t('quoteLineItems.columns.quantity', { defaultValue: 'Qty' })} {item.quantity} • {formatCurrency(item.total_price, quote.currency_code || 'USD')}
                        </div>
                      </div>
                    ))}
                  </div>
                ) : (
                  <p className="text-sm text-muted-foreground">
                    {conversionPreview.existing_sales_order
                      ? t('quoteConversion.empty.invoiceItemsOnSalesOrder', {
                          defaultValue: 'All one-time lines are on sales order {{soNumber}} and will be invoiced from there on fulfillment.',
                          soNumber: conversionPreview.existing_sales_order.so_number ?? '',
                        })
                      : t('quoteConversion.empty.invoiceItems', { defaultValue: 'No one-time items will convert to an invoice.' })}
                  </p>
                )}
              </section>

              {conversionPreview.excluded_items.length ? (
                <section className="space-y-2 rounded-lg border border-border p-4">
                  <h3 className="text-base font-semibold">{t('quoteConversion.sections.excludedFromConversion', { defaultValue: 'Excluded from conversion' })}</h3>
                  <div className="space-y-2">
                    {conversionPreview.excluded_items.map((item) => (
                      <div key={item.quote_item_id} className="rounded-md border border-border p-3">
                        <div className="font-medium text-foreground">{item.description}</div>
                        <div className="text-sm text-muted-foreground">{item.reason || t('quoteConversion.summary.notConverted', { defaultValue: 'Not converted' })}</div>
                      </div>
                    ))}
                  </div>
                </section>
              ) : null}
            </div>
          ) : (
            <div className="flex items-center justify-center py-10">
              <LoadingIndicator text={t('quoteConversion.loading', { defaultValue: 'Loading conversion preview...' })} spinnerProps={{ size: 'sm' }} />
            </div>
          )}

        </DialogContent>
      </Dialog>
      <Dialog
        id="quote-preview-dialog"
        isOpen={isPreviewOpen}
        onClose={() => setIsPreviewOpen(false)}
        title={t('quotePreview.title', { defaultValue: 'Quote preview' })}
        className="max-w-4xl"
        footer={(
          <div className="flex justify-end space-x-2">
            <Button id="quote-preview-close" variant="outline" onClick={() => setIsPreviewOpen(false)}>{t('common.actions.close', { defaultValue: 'Close' })}</Button>
          </div>
        )}
      >
        <DialogContent>
          {previewHtml?.documentHtml ? (
            <PreviewSheetFrame
              html={previewHtml.documentHtml}
              title={t('quotePreview.title', { defaultValue: 'Quote preview' })}
              zoomMode="fit"
              automationId="quote-detail-preview-pages"
            />
          ) : previewHtml ? (
            // A single roll beats no preview when the chunking pass could not run.
            <div className="rounded border border-border p-4 bg-white text-black" style={{ colorScheme: 'light' }}>
              <style dangerouslySetInnerHTML={{ __html: previewHtml.css }} />
              <div dangerouslySetInnerHTML={{ __html: previewHtml.html }} />
            </div>
          ) : (
            <div className="p-8 text-center text-sm text-muted-foreground">{t('quoteDetail.preview.loading', { defaultValue: 'Loading preview...' })}</div>
          )}
        </DialogContent>
      </Dialog>
      <QuoteSendDialog
        idPrefix="quote-send"
        isOpen={isSendDialogOpen}
        clientId={quote.client_id}
        isSending={isWorking}
        senders={quoteSenders}
        effectiveSenderAddress={quoteEffectiveSenderAddress}
        senderId={quoteSenderId}
        onSenderChange={setQuoteSenderId}
        onClose={() => setIsSendDialogOpen(false)}
        onConfirm={(payload) => void handleSendQuote(payload)}
      />
      <QuoteMarkAcceptedDialog
        isOpen={isMarkAcceptedOpen}
        isWorking={isWorking}
        note={markAcceptedNote}
        onNoteChange={setMarkAcceptedNote}
        onConfirm={() => void handleMarkAccepted()}
        onClose={() => { setIsMarkAcceptedOpen(false); setMarkAcceptedNote(''); }}
      />
      <Dialog
        id="quote-approval-dialog"
        isOpen={approvalDialogMode !== null}
        onClose={() => { setApprovalDialogMode(null); setApprovalComment(''); }}
        title={approvalDialogMode === 'approve'
          ? t('quoteForm.dialogs.approval.approveTitle', { defaultValue: 'Approve quote' })
          : t('quoteForm.dialogs.approval.changesTitle', { defaultValue: 'Request changes' })}
        footer={(
          <div className="flex justify-end space-x-2">
            <Button
              id="quote-approval-cancel"
              variant="outline"
              onClick={() => { setApprovalDialogMode(null); setApprovalComment(''); }}
              disabled={isWorking}
            >
              {t('common.actions.cancel', { defaultValue: 'Cancel' })}
            </Button>
            <Button
              id="quote-approval-confirm"
              onClick={() => void (approvalDialogMode === 'approve' ? handleApproveQuote() : handleRequestChanges())}
              disabled={isWorking || (approvalDialogMode === 'changes' && !approvalComment.trim())}
            >
              {isWorking
                ? t('quoteForm.dialogs.approval.processing', { defaultValue: 'Processing...' })
                : approvalDialogMode === 'approve'
                  ? t('common.actions.approve', { defaultValue: 'Approve' })
                  : t('common.actions.requestChanges', { defaultValue: 'Request changes' })}
            </Button>
          </div>
        )}
      >
        <DialogContent>
          <DialogDescription>
            {approvalDialogMode === 'approve'
              ? t('quoteDetail.dialogs.approval.approveDescription', {
                defaultValue: 'Approve this quote so it can be sent to the client. You may add an optional comment.',
              })
              : t('quoteDetail.dialogs.approval.changesDescription', {
                defaultValue: 'Return this quote to draft with requested changes. Please describe what needs to be revised.',
              })}
          </DialogDescription>
          {approvalDialogMode === 'approve' && isSoleApprover ? (
            <p id="quote-approval-dialog-sole-approver-note" className="text-sm text-muted-foreground">
              {t('quoteApproval.soleApprover.dialogNote', {
                defaultValue: 'You are the only approver, so approving your own quote is allowed. The approval is recorded as a self-approval.',
              })}
            </p>
          ) : null}
          <div className="space-y-3 py-2">
            <label className="flex flex-col gap-1 text-sm font-medium">
              {approvalDialogMode === 'approve'
                ? t('quoteForm.dialogs.approval.approveComment', { defaultValue: 'Comment (optional)' })
                : t('quoteForm.dialogs.approval.changesComment', { defaultValue: 'Requested changes' })}
              <TextArea
                value={approvalComment}
                onChange={(event) => setApprovalComment(event.target.value)}
                rows={3}
                placeholder={approvalDialogMode === 'approve'
                  ? t('quoteForm.dialogs.approval.approveCommentPlaceholder', { defaultValue: 'Add an optional note...' })
                  : t('quoteForm.dialogs.approval.changesCommentPlaceholder', { defaultValue: 'Describe the changes needed...' })}
              />
            </label>
          </div>
        </DialogContent>
      </Dialog>
    </Card>
  );
};

export default QuoteDetail;
