'use client';

import React, { useEffect, useMemo, useRef, useState } from 'react';
import type { TFunction } from 'i18next';
import { toast } from 'react-hot-toast';
import { useFormatters, useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { Card } from '@alga-psa/ui/components/Card';
import { Alert, AlertDescription, AlertTitle } from '@alga-psa/ui/components/Alert';
import BackNav, { type BackToKey } from '@alga-psa/ui/components/BackNav';
import { useRecordCrumb } from '@alga-psa/ui/components/RecordCrumb';
import { Button } from '@alga-psa/ui/components/Button';
import { CreateButton } from '@alga-psa/ui/components/CreateButton';
import { Input } from '@alga-psa/ui/components/Input';
import { TextArea } from '@alga-psa/ui/components/TextArea';
import { DatePicker } from '@alga-psa/ui/components/DatePicker';
import CustomSelect from '@alga-psa/ui/components/CustomSelect';
import { buildSenderOptions, DEFAULT_SENDER_SELECTION, senderIdForSend } from '@alga-psa/email/senderSelection';
import { listSelectableSenders } from '@alga-psa/email/senderActions';
import CurrencyPicker from '@alga-psa/ui/components/CurrencyPicker';
import { ClientPicker } from '@alga-psa/ui/components/ClientPicker';
import { ContactPicker } from '@alga-psa/ui/components/ContactPicker';
import { useQuickAddClient } from '@alga-psa/ui/context';
import LoadingIndicator from '@alga-psa/ui/components/LoadingIndicator';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@alga-psa/ui/components/DropdownMenu';
import { ChevronDown, ChevronRight, MoreVertical } from 'lucide-react';
import type { IClient, IContact, IQuote, IQuoteDocumentTemplate, IQuoteListItem, QuoteConversionPreview, QuoteStatus } from '@alga-psa/types';
import { isActionMessageError, isActionPermissionError, getErrorMessage } from '@alga-psa/ui/lib/errorHandling';
import { getDefaultBillingSettings } from '@alga-psa/billing/actions/billingSettingsActions';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@alga-psa/ui/components/Dialog';
import { ConfirmationDialog } from '@alga-psa/ui/components/ConfirmationDialog';
import { getClientByIdForBilling } from '../../../actions/billingClientsActions';
import { useBillingClient } from '../../../hooks/useBillingClient';
import { getActiveClientLocationsForBilling, type BillingLocationSummary } from '../../../actions/billingClientLocationActions';
import { QuoteDecisionLine } from './QuoteDecisionLine';
import { QuoteExternalSourceLine } from './QuoteExternalSourceLine';
import { getSalesOrderForQuote, type SalesOrderQuoteLink } from '@alga-psa/inventory/actions/salesOrderLinkActions';
import { addQuoteItem, approveQuote, convertQuoteToContract, convertQuoteToInvoice, convertQuoteToSalesOrder, createQuote, createQuoteFromTemplate, createQuoteRevision, downloadQuotePdf, duplicateQuote, getQuote, getQuoteApprovalSettings, getQuoteConversionPreview, getQuoteLineImages, listQuotes, markQuoteAccepted, removeQuoteItem, reorderQuoteItems, requestQuoteApprovalChanges, resendQuote, sendQuote, sendQuoteReminder, submitQuoteForApproval, updateQuote, updateQuoteItem } from '../../../actions/quoteActions';
import { getQuoteDocumentTemplates } from '../../../actions/quoteDocumentTemplates';
import { getContactsForPicker } from '@alga-psa/user-composition/actions/contactQueryActions';
import QuoteLineItemsEditor from './QuoteLineItemsEditor';
import { QuoteTaxUnresolvedNote } from './QuoteTaxUnresolvedNote';
import { useQuoteDraftTax } from './useQuoteDraftTax';
import { getTaxRegions } from '../../../actions/taxSettingsActions';
import {
  pickDefaultLocation,
  collectDistinctLocationIds,
  formatLocationSummaryLabel,
  relocateLocationGroup,
} from '../locations/locationGrouping';
import { QuoteSendRecipientsField, type QuoteRecipient } from './QuoteSendRecipientsField';
import QuoteMarkAcceptedDialog from './QuoteMarkAcceptedDialog';
import QuoteSoleApproverNotice from './QuoteSoleApproverNotice';
import QuoteStatusBadge from './QuoteStatusBadge';
import { quoteBillingMethodLabel } from './quoteBillingMethodLabel';
import { warnAboutImagesLeftOut } from './quoteImagesLeftOut';
import { buildDraftLocalId, calculateDraftCadenceSummary, calculateDraftMonthlyRecurringNet, createDraftQuoteItemFromQuoteItem, formatDraftQuoteMoney, type DraftQuoteItem } from './quoteLineItemDraft';
import { QuoteTermsContent, TextEditor } from '@alga-psa/ui/editor';
import type { PartialBlock } from '@blocknote/core';
import { flattenBlockContentToPlainText } from '@alga-psa/formatting/blocknoteUtils';
import { getQuoteValidityDays } from '../../../constants/billing';
import { isQuoteItemIncluded } from '../../../lib/quoteItemInclusion';

// Cadence key -> the `quoteForm.sidebar.cadence.*` leaf. Unknown cadences fall
// back to the adapter's English `entry.name` so a new cadence never renders a
// raw key.
const CADENCE_SIDEBAR_LABEL_KEYS: Record<string, string> = {
  monthly: 'monthly',
  quarterly: 'quarterly',
  'semi-annually': 'semiAnnually',
  annually: 'annually',
  onetime: 'oneTime',
};

interface QuoteFormProps {
  quoteId?: string | null;
  initialIsTemplate?: boolean;
  initialContext?: {
    clientId?: string;
    contactId?: string;
    opportunityId?: string;
    title?: string;
    /**
     * Business template to instantiate on mount (the "Create Quote from
     * Template" deep link). Distinct from `documentTemplateId`, which is the
     * PDF layout. Consumed once, in create mode only.
     */
    sourceTemplateId?: string;
  };
  onCancel: () => void;
  /** Where `onCancel` leads; defaults to the quote or quote template list. */
  backTo?: BackToKey;
  onSaved: (quoteId: string) => void;
  /**
   * Notifies the owning list that a successful in-form workflow action changed
   * this quote's persisted status (send, resend, approve). Awaited while the
   * action remains busy so the parent snapshot is current before the buttons
   * re-enable; a parent refresh failure never turns the successful mutation
   * into a visible action error.
   */
  onQuoteStatusChanged?: () => void | Promise<void>;
}

interface QuoteFormState {
  client_id: string;
  contact_id: string;
  /** Source business template for a create; never the PDF layout id. */
  source_template_id: string;
  title: string;
  description: string;
  quote_date: string;
  valid_until: string;
  po_number: string;
  recurring_section_title: string;
  onetime_section_title: string;
  client_notes: string;
  terms_and_conditions: string;
  currency_code: string;
}

const EMPTY_FORM: QuoteFormState = {
  client_id: '',
  contact_id: '',
  source_template_id: '',
  title: '',
  description: '',
  quote_date: '',
  valid_until: '',
  po_number: '',
  recurring_section_title: '',
  onetime_section_title: '',
  client_notes: '',
  terms_and_conditions: '',
  currency_code: 'USD',
};

/**
 * Legacy Terms & Conditions are plain text with newlines as paragraph breaks.
 * Seed the editor with one paragraph per line so line breaks survive the
 * structured round-trip (a single paragraph carrying "\n" would collapse in the
 * HTML converter).
 */
const termsBlocksFromLegacyText = (text?: string | null): PartialBlock[] => {
  const value = typeof text === 'string' ? text : '';
  const lines = value.length > 0 ? value.split('\n') : [''];
  return lines.map((line) => ({
    type: 'paragraph',
    props: { textAlignment: 'left', backgroundColor: 'default', textColor: 'default' },
    content: line.length > 0 ? [{ type: 'text', text: line, styles: {} }] : [],
  })) as PartialBlock[];
};

const seedTermsBlocks = (block: unknown, text?: string | null): PartialBlock[] => {
  if (Array.isArray(block) && block.length > 0) {
    return block as PartialBlock[];
  }
  return termsBlocksFromLegacyText(text);
};

const hasTermsContent = (blocks: PartialBlock[]): boolean =>
  flattenBlockContentToPlainText(blocks).trim().length > 0;

const toDateInputValue = (value?: string | Date | null): string => {
  if (!value) return '';
  if (value instanceof Date) return value.toISOString().slice(0, 10);
  return typeof value === 'string' ? value.slice(0, 10) : String(value).slice(0, 10);
};

const formatRelativeMinutes = (
  iso: string | null | undefined,
  t: TFunction,
  formatDate: ReturnType<typeof useFormatters>['formatDate'],
): string | null => {
  if (!iso) return null;
  const when = new Date(iso);
  if (Number.isNaN(when.getTime())) return null;
  const mins = Math.max(0, Math.floor((Date.now() - when.getTime()) / 60000));
  if (mins < 1) return t('quoteForm.footer.justNow', { defaultValue: 'just now' });
  if (mins < 60) return t('quoteForm.footer.minutesAgo', {
    count: mins,
    defaultValue_one: '{{count}} min ago',
    defaultValue_other: '{{count}} min ago',
  });
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return t('quoteForm.footer.hoursAgo', {
    count: hrs,
    defaultValue_one: '{{count}} hr ago',
    defaultValue_other: '{{count}} hr ago',
  });
  return formatDate(when, { dateStyle: 'medium', timeStyle: 'short' });
};

const isReturnedActionError = (value: unknown) =>
  isActionMessageError(value) || isActionPermissionError(value);

/**
 * Fields every persisted item write shares — the per-item create/update calls
 * and the create-from-template item override. `appliesToItemId` is resolved by
 * the caller, which owns the local-id → persisted-id mapping.
 */
const buildQuoteItemWritePayload = (item: DraftQuoteItem, appliesToItemId: string | null) => ({
  description: item.description,
  quantity: item.quantity,
  unit_price: item.unit_price,
  needs_price: item.needs_price,
  unit_of_measure: item.unit_of_measure ?? null,
  unit_code: item.unit_code ?? null,
  phase: item.phase ?? null,
  is_optional: item.is_optional,
  is_selected: item.is_selected,
  is_recurring: item.is_recurring,
  billing_frequency: item.billing_frequency ?? null,
  billing_method: item.billing_method ?? null,
  is_discount: item.is_discount ?? false,
  discount_type: item.discount_type ?? null,
  discount_percentage: item.discount_percentage ?? null,
  applies_to_item_id: appliesToItemId,
  applies_to_service_id: item.applies_to_service_id ?? null,
  // Sent as-is: an omitted value lets the server derive the treatment
  // from the service's tax configuration instead of forcing `true`.
  is_taxable: item.is_taxable,
  tax_region: item.tax_region ?? null,
  tax_rate: item.tax_rate ?? null,
  location_id: item.location_id ?? null,
  cost: item.cost ?? null,
  cost_currency: item.cost_currency ?? null,
  image_choice: item.image_choice,
});

/**
 * Where the currently displayed quote currency came from. This is transient
 * presentation state — `quotes.currency_code` remains authoritative — and the
 * union makes each source explicit instead of inferring it from string
 * comparisons against the tenant/client defaults.
 */
type QuoteCurrencySource = 'tenant' | 'client' | 'template' | 'saved' | 'saved_template' | 'manual';

const QuoteForm: React.FC<QuoteFormProps> = ({
  quoteId,
  initialIsTemplate = false,
  initialContext,
  onCancel,
  backTo,
  onSaved,
  onQuoteStatusChanged,
}) => {
  const { t } = useTranslation('msp/quotes');
  const { formatCurrency: formatLocalizedCurrency, formatDate } = useFormatters();
  const { renderQuickAddClient } = useQuickAddClient();
  const isEditMode = Boolean(quoteId && quoteId !== 'new');
  const [defaultCurrency, setDefaultCurrency] = useState('USD');
  const [currencySource, setCurrencySource] = useState<QuoteCurrencySource>('tenant');
  const [form, setForm] = useState<QuoteFormState>(EMPTY_FORM);
  const [termsBlock, setTermsBlock] = useState<PartialBlock[]>(() => termsBlocksFromLegacyText(''));
  // Bumped only when the editor's content is replaced from outside (quote load,
  // template selection). TextEditor builds its document once from
  // `initialContent`, so a remount is how an external replacement becomes
  // visible; ordinary typing leaves the key alone and keeps cursor/undo.
  const [termsEditorKey, setTermsEditorKey] = useState(0);
  const [clientLocations, setClientLocations] = useState<BillingLocationSummary[]>([]);
  /**
   * Client the loaded `clientLocations` belong to, or null while a lookup is in
   * flight. Loading them is asynchronous, so without this marker the editor
   * would keep offering — and stamping — the previous client's sites during the
   * fetch window, which is how item locations ended up foreign after a client
   * switch.
   */
  const [locationsClientId, setLocationsClientId] = useState<string | null>(null);
  /**
   * Set when the user picks a different client, cleared once that client's
   * locations have been applied. Only a switch may discard an item location id
   * the loaded list does not contain: a saved quote can legitimately cite a
   * location that is no longer active, and rewriting that would quietly change
   * persisted data on the next save.
   */
  const pendingClientSwitchRef = useRef(false);
  /**
   * True once the user has explicitly clicked "+ Add location" OR loaded a quote
   * that already spans multiple locations. False ⇒ render the editor flat with
   * a single header-level location. This state is the sole toggle the editor
   * uses — it falls back to flat automatically once only one distinct location
   * remains.
   */
  const [multiLocationMode, setMultiLocationMode] = useState(false);
  /**
   * Locations that should appear as empty groups even though no items have
   * been added to them yet. Populated by "+ Add location" so the user can
   * choose the second location before adding items.
   */
  const [extraGroupLocationIds, setExtraGroupLocationIds] = useState<string[]>([]);
  /**
   * Location group the user asked to remove while it still held items. Opens
   * the move-or-delete confirmation; "Remove location" never silently drops
   * line items.
   */
  const [locationRemovalGroupId, setLocationRemovalGroupId] = useState<string | null>(null);

  const [isTemplate, setIsTemplate] = useState(initialIsTemplate);
  // Latest create-mode currency lookup; an older response for a previously picked client is dropped.
  const currencyLookupRef = useRef(0);
  const [contacts, setContacts] = useState<IContact[]>([]);
  const [businessTemplates, setBusinessTemplates] = useState<IQuoteListItem[]>([]);
  const [documentTemplates, setDocumentTemplates] = useState<IQuoteDocumentTemplate[]>([]);
  const [documentTemplateId, setDocumentTemplateId] = useState<string>('');
  // Guards the deep-link source-template seed so it runs exactly once per mount
  // and never re-clobbers edits on subsequent renders.
  const hasSeededSourceTemplateRef = useRef(false);
  const [lineItems, setLineItems] = useState<DraftQuoteItem[]>([]);
  const [lineImages, setLineImages] = useState<Record<string, string>>({});
  const [persistedQuoteItemIds, setPersistedQuoteItemIds] = useState<string[]>([]);
  const [clientFilterState, setClientFilterState] = useState<'all' | 'active' | 'inactive'>('active');
  const [clientTypeFilter, setClientTypeFilter] = useState<'all' | 'company' | 'individual'>('all');
  const [isLoading, setIsLoading] = useState(true);
  const [isSaving, setIsSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [lastSavedAt, setLastSavedAt] = useState<string | null>(null);
  const [isMoreDetailsOpen, setIsMoreDetailsOpen] = useState(false);
  const [isQuickAddClientOpen, setIsQuickAddClientOpen] = useState(false);

  // Workflow state — sourced from the persisted quote for status-based actions
  const [quote, setQuote] = useState<IQuote | null>(null);
  const newRecordCrumb = isTemplate
    ? t('quoteForm.breadcrumb.newQuoteTemplate', { defaultValue: 'New quote template' })
    : t('quoteForm.breadcrumb.newQuote', { defaultValue: 'New quote' });
  const savedRecordCrumb = quote && (quote.is_template ? quote.title : quote.quote_number);
  // A template opens on the Quotes address, so it names its own list.
  useRecordCrumb(savedRecordCrumb ?? (isEditMode ? null : newRecordCrumb), {
    under: isTemplate ? '/msp/billing?tab=quote-business-templates' : undefined,
  });
  const [isWorking, setIsWorking] = useState(false);
  const [approvalRequired, setApprovalRequired] = useState(false);
  // Current user is the tenant's only possible approver (may approve own quotes).
  const [isSoleApprover, setIsSoleApprover] = useState(false);
  const [isMarkAcceptedOpen, setIsMarkAcceptedOpen] = useState(false);
  const [markAcceptedNote, setMarkAcceptedNote] = useState('');
  const [isSendDialogOpen, setIsSendDialogOpen] = useState(false);
  const [quoteSenders, setQuoteSenders] = useState<Array<{ sender_id: string; email_address: string }>>([]);
  const [quoteEffectiveSenderAddress, setQuoteEffectiveSenderAddress] = useState('');
  const [quoteSenderId, setQuoteSenderId] = useState(DEFAULT_SENDER_SELECTION);
  const [sendRecipients, setSendRecipients] = useState<QuoteRecipient[]>([]);
  const [sendAdditionalEmails, setSendAdditionalEmails] = useState('');
  const [sendMessage, setSendMessage] = useState('');
  const [approvalDialogMode, setApprovalDialogMode] = useState<'approve' | 'changes' | null>(null);
  const [approvalComment, setApprovalComment] = useState('');
  const [conversionPreview, setConversionPreview] = useState<QuoteConversionPreview | null>(null);
  const [isConversionDialogOpen, setIsConversionDialogOpen] = useState(false);
  const [isPreviewLoading, setIsPreviewLoading] = useState(false);
  const [convertedSo, setConvertedSo] = useState<SalesOrderQuoteLink | null>(null);

  // Sales order this quote produced, if any. Advisory: a failure hides the link.
  useEffect(() => {
    let cancelled = false;
    void (async () => {
      if (!quote?.quote_id || quote.is_template) {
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
  }, [quote?.quote_id, quote?.is_template]);

  useEffect(() => {
    void loadFormData();
  }, [quoteId]);

  // Region names for the "No tax rate for <region>" badge: a line stores its
  // region code, the badge shows the region's name.
  const [taxRegionNames, setTaxRegionNames] = useState<Record<string, string>>({});
  useEffect(() => {
    let cancelled = false;
    const run = async () => {
      try {
        const regions = await getTaxRegions();
        if (cancelled || !Array.isArray(regions)) return;
        setTaxRegionNames(Object.fromEntries(regions.map((region) => [region.region_code, region.region_name])));
      } catch (regionError) {
        console.error('Failed to load tax regions:', regionError);
      }
    };
    void run();
    return () => {
      cancelled = true;
    };
  }, []);

  // Load locations whenever the selected client changes so the picker is fresh.
  // The previous client's list is dropped first: until the new one arrives the
  // pickers and "+ Add location" must offer nothing rather than a foreign site.
  useEffect(() => {
    let cancelled = false;
    setClientLocations([]);
    setLocationsClientId(null);
    const run = async () => {
      if (!form.client_id) {
        return;
      }
      try {
        const locations = await getActiveClientLocationsForBilling(form.client_id);
        if (isActionPermissionError(locations) || isActionMessageError(locations)) {
          return;
        }
        if (cancelled) return;
        setClientLocations(locations);
        setLocationsClientId(form.client_id);
      } catch (locationError) {
        console.error('Failed to load client locations:', locationError);
      }
    };
    void run();
    return () => {
      cancelled = true;
    };
  }, [form.client_id]);

  /** Locations currently loaded match the selected client (not mid-switch). */
  const locationsReady = Boolean(form.client_id) && locationsClientId === form.client_id;

  // Derived: whether the quote currently spans ≥2 locations. Combined with
  // `multiLocationMode` this drives the editor's flat-vs-grouped layout.
  const distinctLocationIds = useMemo(() => collectDistinctLocationIds(lineItems), [lineItems]);
  // Editor renders groups when the user explicitly entered multi-location
  // mode (via "+ Add location"), regardless of whether the seeded empty
  // second group has items yet.
  const showLocationGroups = multiLocationMode;

  /**
   * Every location band the editor currently shows: the sited items' locations
   * plus the user-seeded empty ones. The quote-wide (discount) band is not one
   * of these — it has no location and cannot be removed.
   */
  const locationGroupIds = useMemo(() => {
    const ids = new Set<string>(distinctLocationIds);
    for (const id of extraGroupLocationIds) ids.add(id);
    return Array.from(ids);
  }, [distinctLocationIds, extraGroupLocationIds]);

  // Only leave grouped mode when nothing is left to group. Collapsing as soon
  // as one location remains tore down the surviving band too, which read as
  // "removing the second location removed both of them".
  useEffect(() => {
    if (!multiLocationMode) return;
    if (locationGroupIds.length === 0) {
      setMultiLocationMode(false);
    }
  }, [multiLocationMode, locationGroupIds.length]);

  // An extra group is "realized" once items land on it — drop it from the
  // placeholder list so `buildLocationGroups` doesn't double-count it.
  useEffect(() => {
    if (extraGroupLocationIds.length === 0) return;
    const stillEmpty = extraGroupLocationIds.filter((id) => !distinctLocationIds.includes(id));
    if (stillEmpty.length !== extraGroupLocationIds.length) {
      setExtraGroupLocationIds(stillEmpty);
    }
  }, [distinctLocationIds, extraGroupLocationIds]);

  // How many non-discount rows still lack a location. Drives the siting effect
  // below: a plain `lineItems.length` dep misses the case where rows are
  // un-sited in place (a client switch clearing foreign ids).
  const unsitedItemCount = useMemo(
    () => lineItems.filter((item) => !item.is_discount && !item.location_id).length,
    [lineItems],
  );

  // On first render (or client change), make sure every line item carries a
  // location_id. Default to the client's primary location. Discount rows are
  // skipped: they reduce the quote (or a targeted item), they are not sited —
  // the same rule "+ Add location" applies.
  //
  // Right after a client switch this also re-sites anything still pointing at
  // the previous client's locations: the switch nulls them, but a click that
  // lands inside the lookup window (above all "+ Add location") can stamp one
  // back on, and such an id renders as a group with no resolvable address and
  // would be saved verbatim.
  useEffect(() => {
    if (clientLocations.length === 0) return;
    if (!locationsReady) return;
    const primary = pickDefaultLocation(clientLocations);
    if (!primary) return;

    const afterClientSwitch = pendingClientSwitchRef.current;
    pendingClientSwitchRef.current = false;
    const ownedLocationIds = new Set(clientLocations.map((location) => location.location_id));
    const isForeign = (locationId?: string | null): boolean =>
      afterClientSwitch && Boolean(locationId) && !ownedLocationIds.has(locationId as string);

    if (afterClientSwitch) {
      setExtraGroupLocationIds((current) => current.filter((id) => ownedLocationIds.has(id)));
    }

    const needsSiting = lineItems.some((item) => item.is_discount
      ? isForeign(item.location_id)
      : (!item.location_id || isForeign(item.location_id)));
    if (!needsSiting) return;

    setLineItems((current) => current.map((item) => {
      // A discount that carried a foreign location is cleared, never re-sited.
      if (item.is_discount) {
        return isForeign(item.location_id) ? { ...item, location_id: null } : item;
      }
      return !item.location_id || isForeign(item.location_id)
        ? { ...item, location_id: primary.location_id }
        : item;
    }));
  }, [clientLocations, locationsReady, unsitedItemCount]); // eslint-disable-line react-hooks/exhaustive-deps

  // Enter multi-location mode automatically when loading a quote that already
  // spans ≥2 locations (e.g. editing an existing multi-site quote).
  useEffect(() => {
    if (distinctLocationIds.length >= 2 && !multiLocationMode) {
      setMultiLocationMode(true);
    }
  }, [distinctLocationIds.length, multiLocationMode]);

  const loadFormData = async () => {
    try {
      setIsLoading(true);

      const [fetchedContacts, fetchedTemplates, fetchedDocTemplates, approvalSettings, billingSettingsResult] = await Promise.all([
        getContactsForPicker('active'),
        listQuotes({ is_template: true, pageSize: 200 }),
        getQuoteDocumentTemplates(),
        getQuoteApprovalSettings(),
        // Quote creation must remain available to users who cannot read billing settings.
        // A rejected request and a returned permission/action error both use legacy defaults.
        getDefaultBillingSettings().catch(() => null),
      ]);

      // Resolve the tenant default in the same load as the clients so a late
      // tenant-settings response can never overwrite a client or template
      // choice (the previous separate effect raced the client seed).
      const billingSettings = billingSettingsResult && !isReturnedActionError(billingSettingsResult)
        ? billingSettingsResult
        : null;
      const validityDays = getQuoteValidityDays(billingSettings?.defaultQuoteValidityDays);
      const tenantCurrency = billingSettings?.defaultCurrencyCode || 'USD';
      setDefaultCurrency(tenantCurrency);

      setApprovalRequired(!isActionPermissionError(approvalSettings) && approvalSettings.approvalRequired === true);
      setIsSoleApprover(!isActionPermissionError(approvalSettings) && approvalSettings.currentUserIsSoleApprover === true);
      if (isActionPermissionError(fetchedContacts) || isActionMessageError(fetchedContacts)) {
        throw new Error(getErrorMessage(fetchedContacts));
      }

      setContacts(fetchedContacts);
      setBusinessTemplates(isActionPermissionError(fetchedTemplates) ? [] : fetchedTemplates.data);
      setDocumentTemplates(Array.isArray(fetchedDocTemplates) ? fetchedDocTemplates : []);

      if (isEditMode && quoteId) {
        const quote = await getQuote(quoteId);
        if (!quote || isActionPermissionError(quote)) {
          throw new Error(
            !quote
              ? t('quoteForm.errors.notFound', { defaultValue: 'Quote not found' })
              : getErrorMessage(quote),
          );
        }

        setQuote(quote);
        setIsTemplate(quote.is_template === true);
        setDocumentTemplateId(quote.template_id || '');
        setForm({
          client_id: quote.client_id || '',
          contact_id: quote.contact_id || '',
          // A quote has no column recording its source business template, so in
          // edit mode this stays empty. The layout id travels in
          // `documentTemplateId` instead.
          source_template_id: '',
          title: quote.title || '',
          description: quote.description || '',
          quote_date: toDateInputValue(quote.quote_date),
          valid_until: toDateInputValue(quote.valid_until),
          po_number: quote.po_number || '',
          recurring_section_title: quote.recurring_section_title || '',
          onetime_section_title: quote.onetime_section_title || '',
          client_notes: quote.client_notes || '',
          terms_and_conditions: quote.terms_and_conditions || '',
          currency_code: quote.currency_code || tenantCurrency,
        });
        // Edit mode never re-defaults: the persisted currency is authoritative
        // and is labeled as saved (on the quote or on the template).
        setCurrencySource(quote.is_template === true ? 'saved_template' : 'saved');
        setTermsBlock(seedTermsBlocks(quote.terms_and_conditions_block, quote.terms_and_conditions));
        setTermsEditorKey((key) => key + 1);
        setLineItems((quote.quote_items || []).map(createDraftQuoteItemFromQuoteItem));
        setPersistedQuoteItemIds((quote.quote_items || []).map((item) => item.quote_item_id));
        setLastSavedAt(quote.updated_at || quote.created_at || null);
      } else {
        const today = new Date();
        const validUntil = new Date(today);
        validUntil.setDate(validUntil.getDate() + validityDays);

        // Seed create-mode currency from the initial client when one is
        // supplied (deep link / opportunity), otherwise from the tenant default.
        const initialClientId = initialContext?.clientId ?? '';
        let initialClient: IClient | undefined;
        if (initialClientId) {
          const lookedUp = await getClientByIdForBilling(initialClientId).catch(() => null);
          if (lookedUp && !isActionMessageError(lookedUp) && !isActionPermissionError(lookedUp)) {
            initialClient = lookedUp;
          }
        }
        const initialCurrency = initialClient
          ? (initialClient.default_currency_code || tenantCurrency)
          : tenantCurrency;

        setForm({
          ...EMPTY_FORM,
          client_id: initialClientId,
          contact_id: initialContext?.contactId ?? '',
          title: initialContext?.title ?? '',
          currency_code: initialCurrency,
          quote_date: today.toISOString().slice(0, 10),
          valid_until: validUntil.toISOString().slice(0, 10),
        });
        setCurrencySource(initialClient ? 'client' : 'tenant');
        setTermsBlock(termsBlocksFromLegacyText(''));
        setLineItems([]);
        setPersistedQuoteItemIds([]);
        setLastSavedAt(null);

        // "Create Quote from Template" deep link: the business template list
        // has now loaded, so seed through the same routine the "+ From
        // template" picker uses. The ref keeps this to a single application per
        // mount; without it a re-render would clobber the user's edits.
        const sourceTemplateId = initialContext?.sourceTemplateId;
        if (sourceTemplateId && !hasSeededSourceTemplateRef.current) {
          hasSeededSourceTemplateRef.current = true;
          await handleTemplateChange(sourceTemplateId);
        }
      }

      setError(null);
    } catch (loadError) {
      console.error('Error loading quote form:', loadError);
      setError(
        loadError instanceof Error
          ? loadError.message
          : t('quoteForm.errors.load', { defaultValue: 'Failed to load quote form' }),
      );
    } finally {
      setIsLoading(false);
    }
  };

  const availableContacts = useMemo(() => {
    if (!form.client_id) {
      return contacts;
    }

    return contacts.filter((contact) => contact.client_id === form.client_id);
  }, [contacts, form.client_id]);

  // Tax and totals come from the server's tax engine (caps, brackets, composite
  // rates, unresolved regions), debounced on every line-item change. The browser
  // computes no tax: while a request is in flight the last engine result stays
  // on screen (dimmed), and before the first one arrives a placeholder shows.
  const draftTax = useQuoteDraftTax({
    items: lineItems,
    clientId: form.client_id || null,
    quoteId: isEditMode ? quoteId : null,
    quoteDate: form.quote_date || null,
    currencyCode: form.currency_code || null,
    enabled: !isLoading,
  });
  // A failed engine call leaves the previous result in the hook. The screen must
  // not read it: every engine-backed figure (totals, optional total, per-row tax
  // for badges and the totals note) derives from this one usable result.
  const draftTaxFailed = Boolean(draftTax.error);
  const usableDraftTax = draftTax.result && !draftTaxFailed ? draftTax.result : null;
  const draftTotals = usableDraftTax?.totals ?? null;
  const draftRowTaxById = usableDraftTax?.rows ?? null;

  // Derived: recurring per-month figure after the shared discount allocation,
  // expressed in the quote's minor currency units. Used for the sidebar "$X
  // recurring / month" hint. Discounts aimed at monthly recurring services
  // reduce the figure; mixed billing frequencies reduce only their own
  // monthly rows through the allocation.
  const recurringMonthlySubtotal = useMemo(
    () => calculateDraftMonthlyRecurringNet(lineItems),
    [lineItems],
  );

  // Per-cadence required nets and optional add-on totals, so the editor
  // summary shows the same cadence bands the grouped PDF renders.
  const cadenceSummary = useMemo(
    () => calculateDraftCadenceSummary(lineItems),
    [lineItems],
  );

  const { client: selectedClient, prime: primeSelectedClient } = useBillingClient(form.client_id || null);

  const selectedDocTemplate = useMemo(
    () => documentTemplates.find((dt) => dt.template_id === documentTemplateId) ?? null,
    [documentTemplates, documentTemplateId],
  );

  // Title of the source business template, when one is applied, so the currency
  // source label can name it.
  const selectedSourceTemplate = useMemo(
    () => businessTemplates.find((template) => template.quote_id === form.source_template_id) ?? null,
    [businessTemplates, form.source_template_id],
  );

  const currencySourceLabel = useMemo(() => {
    switch (currencySource) {
      case 'client':
        return t('quoteForm.essentials.currencySource.client', {
          defaultValue: 'Client default for {{clientName}}',
          clientName: selectedClient?.client_name ?? '',
        });
      case 'template':
        return t('quoteForm.essentials.currencySource.template', {
          defaultValue: 'From quote template {{templateTitle}}',
          templateTitle: selectedSourceTemplate?.title ?? '',
        });
      case 'saved':
        return t('quoteForm.essentials.currencySource.saved', { defaultValue: 'Saved on this quote' });
      case 'saved_template':
        return t('quoteForm.essentials.currencySource.savedTemplate', { defaultValue: 'Saved on this template' });
      case 'manual':
        return t('quoteForm.essentials.currencySource.manual', { defaultValue: 'Selected manually' });
      case 'tenant':
      default:
        return t('quoteForm.essentials.currencySource.tenant', { defaultValue: 'Tenant default' });
    }
  }, [currencySource, selectedClient, selectedSourceTemplate, t]);

  const lineItemCount = lineItems.filter((i) => !i.is_discount).length;
  const hasRecurring = lineItems.some((i) => i.is_recurring && !i.is_discount);
  const hasOneTime = lineItems.some((i) => !i.is_recurring && !i.is_discount);

  const handleChange = (field: keyof QuoteFormState, value: string) => {
    setForm((current) => ({ ...current, [field]: value }));
  };

  // Create-mode currency re-resolution: a selected client owns the default, an
  // empty client falls back to the tenant default. Never called in edit mode so
  // a saved quote's currency is not silently relabeled.
  const applyClientCurrency = async (clientId: string) => {
    const lookupId = ++currencyLookupRef.current;
    let client: IClient | undefined;
    if (clientId) {
      const lookedUp = await getClientByIdForBilling(clientId).catch(() => null);
      if (lookupId !== currencyLookupRef.current) return;
      if (lookedUp && !isActionMessageError(lookedUp) && !isActionPermissionError(lookedUp)) {
        client = lookedUp;
      }
    }
    handleChange('currency_code', client ? (client.default_currency_code || defaultCurrency) : defaultCurrency);
    setCurrencySource(client ? 'client' : 'tenant');
  };

  const handleTemplateChange = async (templateId: string) => {
    handleChange('source_template_id', templateId);

    if (!templateId) {
      setLineItems([]);
      // Clearing the template re-resolves to the client/tenant default rather
      // than leaving a template label on a currency the template no longer owns.
      if (!isEditMode) {
        void applyClientCurrency(form.client_id);
      }
      return;
    }

    try {
      const template = await getQuote(templateId);
      if (!template || isActionPermissionError(template)) {
        // A source template that cannot be loaded (deleted, or no longer
        // visible) must not leave a dangling id: clear it so submit falls back
        // to a plain createQuote and the user still gets a blank quote.
        handleChange('source_template_id', '');
        return;
      }

      const templateCurrency = template.currency_code || '';
      setForm((current) => ({
        ...current,
        source_template_id: templateId,
        title: current.title || template.title || '',
        description: current.description || template.description || '',
        client_notes: current.client_notes || template.client_notes || '',
        terms_and_conditions: current.terms_and_conditions || template.terms_and_conditions || '',
        // The template owns the currency; a blank/absent value falls back to the
        // form's existing choice, then the tenant default.
        currency_code: templateCurrency || current.currency_code || defaultCurrency,
        po_number: current.po_number || template.po_number || '',
      }));
      if (templateCurrency) {
        setCurrencySource('template');
      }

      setTermsBlock((currentBlock) =>
        hasTermsContent(currentBlock)
          ? currentBlock
          : seedTermsBlocks(template.terms_and_conditions_block, template.terms_and_conditions),
      );
      setTermsEditorKey((key) => key + 1);

      if (template.quote_items?.length) {
        // Fresh local ids, because these drafts are new rows. An item-targeted
        // discount must follow its base row onto the new id: the drafts are
        // submitted as the create-from-template item override, so a target
        // left pointing at the template's row id would dangle.
        const localIdByTemplateItemId = new Map<string, string>(
          template.quote_items.map((item) => [item.quote_item_id, buildDraftLocalId()]),
        );
        setLineItems(template.quote_items.map((item) => ({
          ...createDraftQuoteItemFromQuoteItem(item),
          local_id: localIdByTemplateItemId.get(item.quote_item_id) ?? buildDraftLocalId(),
          quote_item_id: undefined,
          // A new line follows its product, so only the choice to show no picture is passed on.
          image_choice: item.image_hidden ? 'none' as const : undefined,
          // An unmatched target keeps its original id so the discount stays
          // item-scoped (resolving to zero) rather than widening to the quote.
          applies_to_item_id: item.applies_to_item_id
            ? (localIdByTemplateItemId.get(item.applies_to_item_id) ?? item.applies_to_item_id)
            : null,
          // Templates may originate from a different client — drop the
          // template's location_id so the primary-location auto-assign
          // effect can pick the correct one for the new client.
          location_id: null,
        })));
      }
    } catch (err) {
      console.error('Failed to load template:', err);
      handleChange('source_template_id', '');
    }
  };

  const handleSubmit = async () => {
    setError(null);

    const unresolvedPrice = lineItems.find((item) => !item.is_discount && item.needs_price === true);
    if (unresolvedPrice) {
      setError(t('quoteForm.validation.priceRequired', {
        defaultValue: 'Set an explicit price for {{item}} in the quote currency before saving. Enter 0 if zero is intentional.',
        item: unresolvedPrice.service_name ?? t('quoteForm.validation.unnamedItem', { defaultValue: 'this item' }),
      }));
      return;
    }

    if (!isTemplate && !form.client_id) {
      setError(t('quoteForm.validation.clientRequired', { defaultValue: 'Client is required' }));
      return;
    }

    if (!form.title && !form.source_template_id) {
      setError(
        t('quoteForm.validation.titleRequired', {
          defaultValue: 'Title is required unless creating from template',
        }),
      );
      return;
    }

    try {
      setIsSaving(true);

      const payload = {
        client_id: form.client_id || null,
        contact_id: form.contact_id || null,
        title: form.title,
        description: form.description || null,
        quote_date: form.quote_date || null,
        valid_until: form.valid_until || null,
        po_number: form.po_number || null,
        recurring_section_title: form.recurring_section_title.trim() || null,
        onetime_section_title: form.onetime_section_title.trim() || null,
        client_notes: form.client_notes || null,
        terms_and_conditions: form.terms_and_conditions || null,
        terms_and_conditions_block: hasTermsContent(termsBlock) ? termsBlock : null,
        subtotal: 0,
        discount_total: 0,
        tax: 0,
        total_amount: 0,
        currency_code: form.currency_code,
        opportunity_id: initialContext?.opportunityId ?? quote?.opportunity_id ?? null,
        is_template: isTemplate,
        template_id: documentTemplateId || null,
      };

      let result: IQuote | { permissionError: string } | null;

      if (isEditMode && quoteId) {
        result = await updateQuote(quoteId, payload as Partial<IQuote>);
      } else if (form.source_template_id) {
        // Send the editor's current drafts as the item override so pre-save
        // edits — above all the per-item location choices — are what gets
        // created, instead of the template's own rows (whose locations may
        // belong to an entirely different client).
        result = await createQuoteFromTemplate(form.source_template_id, {
          ...payload,
          items: lineItems.map((item) => ({
            ...buildQuoteItemWritePayload(item, item.applies_to_item_id ?? null),
            service_id: item.service_id ?? null,
            local_id: item.local_id,
          })),
        } as any);
      } else {
        result = await createQuote(payload as any);
      }

      if (!result || isReturnedActionError(result)) {
        throw new Error(
          result
            ? getErrorMessage(result)
            : t('quoteForm.errors.saveFailed', { defaultValue: 'Quote save failed' }),
        );
      }

      // When creating from a template, the server already created all line items.
      // Skip client-side item persistence to avoid duplicates.
      const createdFromTemplate = !isEditMode && Boolean(form.source_template_id);

      let nextLineItems = createdFromTemplate
        ? (result.quote_items || []).map(createDraftQuoteItemFromQuoteItem)
        : lineItems;

      if (!createdFromTemplate) {
        const quoteItemIdMap = new Map<string, string>(
          lineItems
            .filter((item) => Boolean(item.quote_item_id))
            .map((item) => [item.local_id, item.quote_item_id as string])
        );

        const persistItem = async (item: DraftQuoteItem) => {
          const sharedPayload = buildQuoteItemWritePayload(
            item,
            item.applies_to_item_id ? (quoteItemIdMap.get(item.applies_to_item_id) ?? item.applies_to_item_id) : null,
          );

          if (item.quote_item_id) {
            const updatedItem = await updateQuoteItem(item.quote_item_id, sharedPayload);
            if (isReturnedActionError(updatedItem)) {
              throw new Error(getErrorMessage(updatedItem));
            }

            nextLineItems = nextLineItems.map((draftItem) => draftItem.local_id === item.local_id ? {
              ...draftItem,
              ...createDraftQuoteItemFromQuoteItem(updatedItem),
            } : draftItem);
            quoteItemIdMap.set(item.local_id, updatedItem.quote_item_id);
            return;
          }

          const createdItem = await addQuoteItem({
            quote_id: result.quote_id,
            service_id: item.service_id ?? null,
            ...sharedPayload,
          });

          if (isReturnedActionError(createdItem)) {
            throw new Error(getErrorMessage(createdItem));
          }

          nextLineItems = nextLineItems.map((draftItem) => {
            if (draftItem.local_id !== item.local_id) {
              return draftItem;
            }

            return {
              ...draftItem,
              local_id: createdItem.quote_item_id,
              quote_item_id: createdItem.quote_item_id,
            };
          });
          quoteItemIdMap.set(item.local_id, createdItem.quote_item_id);
        };

        const nonDiscountItems = lineItems.filter((item) => !item.is_discount);
        const discountItems = lineItems.filter((item) => item.is_discount);

        for (const item of nonDiscountItems) {
          await persistItem(item);
        }

        for (const item of discountItems) {
          await persistItem(item);
        }

        const currentQuoteItemIds = nextLineItems
          .map((item) => item.quote_item_id)
          .filter((value): value is string => Boolean(value));

        const removedQuoteItemIds = persistedQuoteItemIds.filter((itemId) => !currentQuoteItemIds.includes(itemId));
        for (const removedQuoteItemId of removedQuoteItemIds) {
          const removalResult = await removeQuoteItem(removedQuoteItemId);
          if (isReturnedActionError(removalResult)) {
            throw new Error(getErrorMessage(removalResult));
          }
          if (typeof removalResult !== 'boolean') {
            throw new Error(t('quoteForm.errors.removeItem', { defaultValue: 'Failed to remove quote item' }));
          }
        }

        if (currentQuoteItemIds.length > 0) {
          const reorderedItems = await reorderQuoteItems(result.quote_id, currentQuoteItemIds);
          if (isReturnedActionError(reorderedItems)) {
            throw new Error(getErrorMessage(reorderedItems));
          }
          nextLineItems = reorderedItems.map(createDraftQuoteItemFromQuoteItem);
        }
      }

      setLineItems(nextLineItems);
      setPersistedQuoteItemIds(nextLineItems.map((item) => item.quote_item_id).filter((value): value is string => Boolean(value)));
      setLastSavedAt(new Date().toISOString());

      onSaved(result.quote_id);
    } catch (submitError) {
      console.error('Error saving quote:', submitError);
      setError(
        submitError instanceof Error
          ? submitError.message
          : t('quoteForm.errors.save', { defaultValue: 'Failed to save quote' }),
      );
    } finally {
      setIsSaving(false);
    }
  };

  // Pictures of the saved lines, again after each save. The editor works without them.
  useEffect(() => {
    if (!isEditMode || !quoteId || !lastSavedAt) return;
    let cancelled = false;
    (async () => {
      try {
        const images = await getQuoteLineImages(quoteId);
        if (!cancelled && !isReturnedActionError(images)) setLineImages(images as Record<string, string>);
      } catch (imageError) {
        console.error('Error loading quote line images:', imageError);
      }
    })();
    return () => { cancelled = true; };
  }, [isEditMode, quoteId, lastSavedAt]);

  // ---------------------------------------------------------------------------
  // Workflow action helpers (ported from QuoteDetail)
  // ---------------------------------------------------------------------------

  const quoteStatus = (quote?.status ?? 'draft') as QuoteStatus;
  // Who accepted and when; shown on accepted and converted quotes alike.
  const latestDecision = quote?.decisions?.[0];
  const acceptanceDetails = quote && (latestDecision?.decision === 'accepted' || quote.accepted_by_name || quote.accepted_at) ? (
    <>
      {latestDecision?.decision === 'accepted' && <><QuoteDecisionLine decision={latestDecision} /><br /></>}
      {latestDecision?.decision !== 'accepted' && quote.accepted_by_name && <>{t('quoteForm.banners.acceptedBy', { defaultValue: 'Accepted by: {{name}}', name: quote.accepted_by_name })}<br /></>}
      {quote.accepted_at && <>{t('quoteForm.banners.acceptedOn', { defaultValue: 'Accepted on: {{date}}', date: formatDate(quote.accepted_at) })}</>}
    </>
  ) : null;

  const runWorkflowAction = async (
    label: string,
    action: () => Promise<IQuote | { permissionError: string }>,
    options?: { notifyStatusChanged?: boolean },
  ) => {
    try {
      setIsWorking(true);
      setError(null);
      setNotice(null);
      const result = await action();
      if (isReturnedActionError(result)) {
        throw new Error(getErrorMessage(result));
      }
      setQuote(result as IQuote);
      if (options?.notifyStatusChanged) {
        // Isolate a parent-refresh failure: the status mutation already
        // succeeded, so a list refetch error must not render as a failed
        // send/resend/approve. The callback owns its own error reporting.
        try {
          await onQuoteStatusChanged?.();
        } catch (refreshError) {
          console.error('Quote status change refresh failed:', refreshError);
        }
      }
      return result;
    } catch (actionError) {
      setError(
        actionError instanceof Error
          ? actionError.message
          : t('quoteForm.errors.workflowAction', {
            defaultValue: 'Failed to {{action}}',
            action: label,
          }),
      );
      return null;
    } finally {
      setIsWorking(false);
    }
  };

  const handleSendQuote = async () => {
    if (!quote) return;
    const typedEmails = sendAdditionalEmails.split(',').map((e) => e.trim()).filter(Boolean);
    const pickedEmails = sendRecipients.map((r) => r.email);
    const seen = new Set<string>();
    const combined: string[] = [];
    for (const email of [...pickedEmails, ...typedEmails]) {
      const key = email.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      combined.push(email);
    }
    const result = await runWorkflowAction(
      t('quoteForm.errorActions.sendQuote', { defaultValue: 'send quote' }),
      () => sendQuote(quote.quote_id, {
        message: sendMessage.trim() || undefined,
        email_addresses: combined.length > 0 ? combined : undefined,
        senderId: senderIdForSend(quoteSenderId),
      }),
      { notifyStatusChanged: true },
    );
    if (result) {
      setIsSendDialogOpen(false);
      setSendMessage('');
      setSendRecipients([]);
      setSendAdditionalEmails('');
      setNotice(
        t('quoteForm.notices.sent', { defaultValue: 'Quote sent to the client.' }),
      );
      warnAboutImagesLeftOut(result as IQuote, t);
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

  const handleResendQuote = async () => {
    if (!quote) return;
    const result = await runWorkflowAction(
      t('quoteForm.errorActions.resendQuote', { defaultValue: 'resend quote' }),
      () => resendQuote(quote.quote_id),
      { notifyStatusChanged: true },
    );
    if (result) {
      setNotice(t('quoteForm.notices.resent', { defaultValue: 'Quote resent.' }));
    }
  };

  // LEVERAGE: pattern quote-workflow-action-handlers — QuoteDetail and QuoteForm each re-implement the approve/request-changes/mark-accepted handlers, dialogs and notices; a shared quote-workflow hook/component layer is missing.
  const handleMarkAccepted = async () => {
    if (!quote) return;
    const result = await runWorkflowAction(
      t('quoteForm.errorActions.markAccepted', { defaultValue: 'mark quote as accepted' }),
      () => markQuoteAccepted(quote.quote_id, markAcceptedNote),
      { notifyStatusChanged: true },
    );
    if (result) {
      setIsMarkAcceptedOpen(false);
      setMarkAcceptedNote('');
      setNotice(t('quoteForm.notices.markedAccepted', { defaultValue: 'Quote marked as accepted.' }));
    }
  };

  const handleSendReminder = async () => {
    if (!quote) return;
    const result = await runWorkflowAction(
      t('quoteForm.errorActions.sendReminder', { defaultValue: 'send reminder' }),
      () => sendQuoteReminder(quote.quote_id),
    );
    if (result) {
      setNotice(
        t('quoteForm.notices.reminderSent', { defaultValue: 'Quote reminder sent.' }),
      );
    }
  };

  const handleSubmitForApproval = async () => {
    if (!quote) return;
    const result = await runWorkflowAction(
      t('quoteForm.errorActions.submitForApproval', {
        defaultValue: 'submit for approval',
      }),
      () => submitQuoteForApproval(quote.quote_id),
    );
    if (result) {
      setNotice(
        t('quoteForm.notices.submittedForApproval', {
          defaultValue: 'Quote submitted for internal approval.',
        }),
      );
    }
  };

  const handleApproveQuote = async () => {
    if (!quote) return;
    const result = await runWorkflowAction(
      t('quoteForm.errorActions.approveQuote', { defaultValue: 'approve quote' }),
      () => approveQuote(quote.quote_id, approvalComment),
      { notifyStatusChanged: true },
    );
    if (result) {
      setApprovalDialogMode(null);
      setApprovalComment('');
      setNotice(
        t('quoteForm.notices.approved', {
          defaultValue: 'Quote approved and is ready to send.',
        }),
      );
    }
  };

  const handleRequestChanges = async () => {
    if (!quote) return;
    const result = await runWorkflowAction(
      t('quoteForm.errorActions.requestChanges', { defaultValue: 'request changes' }),
      () => requestQuoteApprovalChanges(quote.quote_id, approvalComment),
    );
    if (result) {
      setApprovalDialogMode(null);
      setApprovalComment('');
      setNotice(
        t('quoteForm.notices.requestedChanges', {
          defaultValue: 'Quote returned to draft with requested changes.',
        }),
      );
    }
  };

  const handleCancelQuote = async () => {
    if (!quote) return;
    const result = await runWorkflowAction(
      t('quoteForm.errorActions.cancelQuote', { defaultValue: 'cancel quote' }),
      () => updateQuote(quote.quote_id, { status: 'cancelled' }),
    );
    if (result) {
      setNotice(t('quoteForm.notices.cancelled', { defaultValue: 'Quote cancelled.' }));
    }
  };

  const handleReviseQuote = async () => {
    if (!quote) return;
    try {
      setIsWorking(true);
      setError(null);
      const result = await createQuoteRevision(quote.quote_id);
      if (isReturnedActionError(result)) throw new Error(getErrorMessage(result));
      onSaved(result.quote_id);
    } catch (actionError) {
      setError(
        actionError instanceof Error
          ? actionError.message
          : t('quoteForm.errors.createRevision', {
            defaultValue: 'Failed to create revision',
          }),
      );
    } finally {
      setIsWorking(false);
    }
  };

  const handleDuplicateQuote = async () => {
    if (!quote) return;
    try {
      setIsWorking(true);
      setError(null);
      const result = await duplicateQuote(quote.quote_id);
      if (isReturnedActionError(result)) throw new Error(getErrorMessage(result));
      onSaved(result.quote_id);
    } catch (actionError) {
      setError(
        actionError instanceof Error
          ? actionError.message
          : t('quoteForm.errors.duplicate', { defaultValue: 'Failed to duplicate quote' }),
      );
    } finally {
      setIsWorking(false);
    }
  };

  const handleDownloadPdf = async () => {
    if (!quote) return;
    try {
      setIsWorking(true);
      setError(null);
      const result = await downloadQuotePdf(quote.quote_id);
      if (isReturnedActionError(result)) throw new Error(getErrorMessage(result));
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
          : t('quoteForm.errors.downloadPdf', {
            defaultValue: 'Failed to download PDF',
          }),
      );
    } finally {
      setIsWorking(false);
    }
  };

  const canConvertToContract = useMemo(() => {
    return Boolean((quote?.quote_items || []).some((item) => item.is_recurring && !item.is_discount && isQuoteItemIncluded(item)));
  }, [quote]);
  const canConvertToInvoice = useMemo(() => {
    if (quote?.converted_invoice_id) return false;
    const oneTimeItems = (quote?.quote_items || []).filter((item) => !item.is_recurring && isQuoteItemIncluded(item));
    return oneTimeItems.some((item) => !item.is_discount);
  }, [quote]);
  // Product one-time lines are what convert to a sales order (F002/D2).
  const canConvertToSalesOrder = useMemo(
    () =>
      Boolean(
        !quote?.converted_invoice_id && (quote?.quote_items || []).some(
          (item) =>
            item.service_item_kind === 'product' &&
            !item.is_recurring &&
            !item.is_discount &&
            isQuoteItemIncluded(item),
        ),
      ),
    [quote],
  );

  const handleOpenConversionDialog = async () => {
    if (!quote) return;
    try {
      setIsPreviewLoading(true);
      setError(null);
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
          : t('quoteForm.errors.loadConversionPreview', {
            defaultValue: 'Failed to load conversion preview',
          }),
      );
    } finally {
      setIsPreviewLoading(false);
    }
  };

  const handleConfirmConversion = async (mode: 'contract' | 'invoice' | 'sales_order') => {
    if (!quote) return;
    try {
      setIsWorking(true);
      setError(null);
      if (mode === 'contract') {
        const result = await convertQuoteToContract(quote.quote_id);
        if (isActionMessageError(result) || isActionPermissionError(result)) throw new Error(getErrorMessage(result));
        setQuote(result.quote);
        setNotice(
          t('quoteForm.notices.createdDraftContract', {
            defaultValue: 'Created draft contract {{name}}.',
            name: result.contract.contract_name,
          }),
        );
      } else if (mode === 'invoice') {
        const result = await convertQuoteToInvoice(quote.quote_id);
        if (isActionMessageError(result) || isActionPermissionError(result)) throw new Error(getErrorMessage(result));
        setQuote(result.quote);
        const message = t('quoteForm.notices.createdDraftInvoice', {
          defaultValue: 'Created draft invoice {{name}}.',
          name: result.invoice.invoice_number,
        });
        setNotice(message);
        toast.success(message);
      } else if (mode === 'sales_order') {
        const result = await convertQuoteToSalesOrder(quote.quote_id);
        if (isActionMessageError(result) || isActionPermissionError(result)) throw new Error(getErrorMessage(result));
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
      const message = conversionError instanceof Error
        ? conversionError.message
        : t('quoteForm.errors.convert', { defaultValue: 'Failed to convert quote' });
      setError(message);
      toast.error(message);
    } finally {
      setIsWorking(false);
    }
  };

  const formatCurrency = (minorUnits: number) =>
    formatLocalizedCurrency((minorUnits || 0) / 100, form.currency_code || 'USD');

  const isReadOnly = isEditMode && !isTemplate && quoteStatus !== 'draft';

  // +Add-location handler moved into the line-items toolbar. Seed an empty
  // second group so the user can pick a location before adding any items.
  const handleAddLocationGroup = () => {
    // Mid-switch the loaded list still belongs to the previous client (or to
    // nobody yet), and stamping one of its sites here is exactly how items
    // ended up pinned to another client's address.
    if (!locationsReady || clientLocations.length === 0) return;
    const primary = pickDefaultLocation(clientLocations)?.location_id ?? null;
    const hasUnsited = lineItems.some((item) => !item.is_discount && !item.location_id);
    setLineItems((current) => current.map((item) =>
      item.is_discount || item.location_id ? item : { ...item, location_id: primary }
    ));
    setMultiLocationMode(true);
    const used = new Set<string>(lineItems.map((item) => item.location_id).filter((id): id is string => Boolean(id)));
    // The primary is only taken when an un-sited row was just stamped with it.
    // Otherwise it is still free — the sole group may have been re-pointed at
    // another site — and must stay a candidate for the group being added.
    if (primary && hasUnsited) used.add(primary);
    for (const seededId of extraGroupLocationIds) used.add(seededId);
    const candidate = clientLocations.find((loc) => !used.has(loc.location_id));
    if (candidate) {
      setExtraGroupLocationIds((current) => current.includes(candidate.location_id) ? current : [...current, candidate.location_id]);
    }
  };

  /**
   * Re-point a band at another location. Picking a location that another band
   * already owns swaps the two bands rather than merging them, so the choice
   * always changes *this* section — and an item-less band (a seeded
   * placeholder) follows the picker instead of ignoring it.
   */
  const handleChangeLocationGroup = (fromLocationId: string | null, toLocationId: string) => {
    if (!toLocationId || toLocationId === fromLocationId) return;
    // Mid-client-switch the loaded list still belongs to the previous client.
    if (!locationsReady) return;
    if (!clientLocations.some((location) => location.location_id === toLocationId)) return;

    const targetIsAnotherBand = locationGroupIds.includes(toLocationId);
    const swapWithTarget = targetIsAnotherBand && fromLocationId !== null;

    setLineItems((current) => relocateLocationGroup(current, fromLocationId, toLocationId, swapWithTarget));
    setExtraGroupLocationIds((current) => current.map((id) => {
      if (id === fromLocationId) return toLocationId;
      if (swapWithTarget && id === toLocationId) return fromLocationId;
      return id;
    }));
  };

  /**
   * Where "move items" sends a removed group's items: another band on this
   * quote — the client's primary when it still has one, else the first band
   * that remains. Never a location the quote does not use.
   */
  const locationRemovalTarget = useMemo(() => {
    if (!locationRemovalGroupId) return null;
    const remainingIds = locationGroupIds.filter((id) => id !== locationRemovalGroupId);
    if (remainingIds.length === 0) return null;
    const primary = pickDefaultLocation(clientLocations);
    const targetId = primary && remainingIds.includes(primary.location_id)
      ? primary.location_id
      : remainingIds[0];
    return clientLocations.find((location) => location.location_id === targetId) ?? null;
  }, [locationRemovalGroupId, clientLocations, locationGroupIds]);

  const dropLocationGroupPlaceholder = (removedLocationId: string) => {
    setExtraGroupLocationIds((current) => current.filter((id) => id !== removedLocationId));
  };

  /** True when `locationId` is the only band left on the quote. */
  const isOnlyLocationGroup = (locationId: string): boolean =>
    locationGroupIds.every((id) => id === locationId);

  const handleRemoveLocationGroup = (
    removedLocationId: string | null,
    source: 'user' | 'empty-group' = 'user',
  ) => {
    if (!removedLocationId) return;
    // The editor's last-item cleanup has nothing to move or delete, so the
    // placeholder group just goes away — prompting there would ask the user
    // about items that no longer exist. Sibling bands stay on screen: only the
    // band that was asked for goes.
    if (source === 'empty-group' || !lineItems.some((item) => item.location_id === removedLocationId)) {
      dropLocationGroupPlaceholder(removedLocationId);
      if (isOnlyLocationGroup(removedLocationId)) setMultiLocationMode(false);
      return;
    }
    setLocationRemovalGroupId(removedLocationId);
  };

  const handleConfirmLocationRemoval = (choice?: string) => {
    const removedLocationId = locationRemovalGroupId;
    if (!removedLocationId) return;
    if (choice === 'delete') {
      setLineItems((current) => current.filter((item) => item.location_id !== removedLocationId));
    } else if (locationRemovalTarget) {
      const targetLocationId = locationRemovalTarget.location_id;
      setLineItems((current) => current.map((item) =>
        item.location_id === removedLocationId ? { ...item, location_id: targetLocationId } : item
      ));
    }
    // "ungroup" (the last band) keeps the items exactly where they are and
    // simply stops showing the quote by location.
    dropLocationGroupPlaceholder(removedLocationId);
    if (choice === 'delete' || !locationRemovalTarget) {
      if (isOnlyLocationGroup(removedLocationId)) setMultiLocationMode(false);
    }
    setLocationRemovalGroupId(null);
  };

  const locationRemovalOptions = useMemo(() => {
    const options: Array<{ value: string; label: string }> = [];
    if (locationRemovalTarget) {
      options.push({
        value: 'move',
        label: t('quoteForm.locations.removeGroup.moveOption', {
          defaultValue: 'Move these items to {{location}}',
          location: formatLocationSummaryLabel(locationRemovalTarget),
        }),
      });
    } else {
      // Last band on the quote: there is nowhere to move the items, so the
      // non-destructive choice is to keep them and stop grouping.
      options.push({
        value: 'ungroup',
        label: t('quoteForm.locations.removeGroup.ungroupOption', {
          defaultValue: 'Keep these items and stop grouping by location',
        }),
      });
    }
    options.push({
      value: 'delete',
      label: t('quoteForm.locations.removeGroup.deleteOption', {
        defaultValue: 'Delete these items',
      }),
    });
    return options;
  }, [locationRemovalTarget, t]);

  // Scroll into view + expand helper wired to the sidebar "Change" link.
  const openMoreDetails = () => {
    setIsMoreDetailsOpen(true);
    // Defer scroll until after expansion so the target is measured.
    requestAnimationFrame(() => {
      const el = document.getElementById('quote-form-more-details');
      if (el) el.scrollIntoView({ behavior: 'smooth', block: 'start' });
    });
  };

  // ---------------------------------------------------------------------------
  // Primary action: a single state-driven descriptor used in both the top
  // header bar and the footer row. Keeps label/handler/id consistent and
  // avoids two code paths drifting.
  // ---------------------------------------------------------------------------
  type PrimaryAction = { id: string; label: string; onClick: () => void; disabled?: boolean } | null;

  const resolvePrimaryAction = (): PrimaryAction => {
    if (isTemplate) {
      return {
        id: 'quote-form-save',
        label: isSaving
          ? t('common:actions.saving')
          : t('quoteForm.actions.saveTemplate', { defaultValue: 'Save template' }),
        onClick: () => void handleSubmit(),
        disabled: isSaving,
      };
    }

    if (!isEditMode || !quote) {
      return {
        id: 'quote-form-save',
        label: isSaving
          ? t('common:actions.saving')
          : t('quoteForm.actions.saveQuote', { defaultValue: 'Save quote' }),
        onClick: () => void handleSubmit(),
        disabled: isSaving,
      };
    }

    switch (quoteStatus) {
      case 'draft':
        return approvalRequired
          ? {
              id: 'quote-form-submit-approval',
              label: t('common.actions.submitForApproval', { defaultValue: 'Submit for approval' }),
              onClick: () => void handleSubmitForApproval(),
              disabled: isWorking,
            }
          : {
              id: 'quote-form-send',
              label: t('quoteForm.actions.sendToClient', { defaultValue: 'Send to client' }),
              onClick: () => setIsSendDialogOpen(true),
              disabled: isWorking,
            };
      case 'pending_approval':
        return {
          id: 'quote-form-approve',
          label: t('quoteForm.actions.approve', { defaultValue: 'Approve' }),
          onClick: () => setApprovalDialogMode('approve'),
          disabled: isWorking,
        };
      case 'approved':
        return {
          id: 'quote-form-send-approved',
          label: t('quoteForm.actions.sendToClient', { defaultValue: 'Send to client' }),
          onClick: () => setIsSendDialogOpen(true),
          disabled: isWorking,
        };
      case 'sent':
        return {
          id: 'quote-form-revise',
          label: t('quoteForm.actions.revise', { defaultValue: 'Revise' }),
          onClick: () => void handleReviseQuote(),
          disabled: isWorking,
        };
      case 'accepted':
        // Conversion moved to the single "Convert to…" menu rendered beside
        // the primary slot, so the same actions stop appearing twice.
        return null;
      case 'rejected':
      case 'expired':
      case 'cancelled':
        return {
          id: 'quote-form-revise',
          label: t('quoteForm.actions.revise', { defaultValue: 'Revise' }),
          onClick: () => void handleReviseQuote(),
          disabled: isWorking,
        };
      default:
        return null;
    }
  };

  const primaryAction = resolvePrimaryAction();

  // Secondary inline button (e.g. "Request changes" pairs with "Approve",
  // "Save quote" pairs with "Send to client" on drafts).
  const resolveSecondaryAction = (): PrimaryAction => {
    if (!isEditMode || isTemplate || !quote) return null;
    if (quoteStatus === 'draft') {
      return {
        id: 'quote-form-save',
        label: isSaving
          ? t('common:actions.saving')
          : t('quoteForm.actions.saveQuote', { defaultValue: 'Save quote' }),
        onClick: () => void handleSubmit(),
        disabled: isSaving,
      };
    }
    if (quoteStatus === 'pending_approval') {
      return {
        id: 'quote-form-request-changes',
        label: t('quoteForm.actions.requestChanges', { defaultValue: 'Request changes' }),
        onClick: () => setApprovalDialogMode('changes'),
        disabled: isWorking,
      };
    }
    return null;
  };

  const secondaryAction = resolveSecondaryAction();

  // Overflow items for workflow statuses with secondary actions.
  type OverflowItem = { id: string; label: string; onClick: () => void; disabled?: boolean };
  const resolveOverflowItems = (): OverflowItem[] => {
    if (!isEditMode || isTemplate || !quote) return [];
    if (quoteStatus === 'sent') {
      return [
        { id: 'quote-form-resend', label: t('quoteForm.actions.resend', { defaultValue: 'Resend' }), onClick: () => void handleResendQuote(), disabled: isWorking },
        { id: 'quote-form-reminder', label: t('quoteForm.actions.sendReminder', { defaultValue: 'Send reminder' }), onClick: () => void handleSendReminder(), disabled: isWorking },
        { id: 'quote-form-mark-accepted', label: t('quoteForm.actions.markAccepted', { defaultValue: 'Mark as accepted' }), onClick: () => setIsMarkAcceptedOpen(true), disabled: isWorking },
        { id: 'quote-form-cancel-quote', label: t('quoteForm.actions.cancelQuote', { defaultValue: 'Cancel quote' }), onClick: () => void handleCancelQuote(), disabled: isWorking },
      ];
    }
    if (quoteStatus === 'accepted') {
      // Conversions live in the "Convert to…" menu; only workflow actions here.
      return [
        { id: 'quote-form-revise', label: t('quoteForm.actions.revise', { defaultValue: 'Revise' }), onClick: () => void handleReviseQuote(), disabled: isWorking },
      ];
    }
    return [];
  };

  const overflowItems = resolveOverflowItems();

  if (isLoading) {
    return (
      <Card>
        <div className="p-4">
          <LoadingIndicator
            className="py-12 text-muted-foreground"
            layout="stacked"
            spinnerProps={{ size: 'md' }}
            text={t('quoteForm.loading', { defaultValue: 'Loading quote form...' })}
            textClassName="text-muted-foreground"
          />
        </div>
      </Card>
    );
  }

  // ---------------------------------------------------------------------------
  // Render helpers
  // ---------------------------------------------------------------------------

  const PENDING_TAX_PLACEHOLDER = '—';
  // Until there is a usable engine result (none yet, or the last call failed)
  // engine figures show the placeholder; a failure also shows an alert.
  const formatEngineMoney = (minorUnits: number | undefined, prefix = ''): string =>
    draftTotals && minorUnits !== undefined
      ? `${prefix}${formatDraftQuoteMoney(minorUnits, form.currency_code)}`
      : PENDING_TAX_PLACEHOLDER;
  const formattedTotal = formatEngineMoney(draftTotals?.total_amount);
  const formattedSubtotal = formatEngineMoney(draftTotals?.subtotal);
  const formattedDiscount = formatEngineMoney(
    draftTotals?.discount_total,
    draftTotals && draftTotals.discount_total > 0 ? '−' : '',
  );
  const formattedTax = formatEngineMoney(draftTotals?.tax);
  const formattedRecurringMonthly = recurringMonthlySubtotal > 0
    ? formatDraftQuoteMoney(recurringMonthlySubtotal, form.currency_code)
    : null;
  // No row at all (rather than a placeholder) without a usable result or optional total.
  const formattedOptionalTotal = draftTotals && draftTotals.optional_total > 0
    ? formatEngineMoney(draftTotals.optional_total)
    : null;
  const formattedCadenceSummary = cadenceSummary
    .filter((entry) => entry.net > 0)
    .map((entry) => ({
      cadence_key: entry.cadence_key,
      name: entry.name,
      labelKey: CADENCE_SIDEBAR_LABEL_KEYS[entry.cadence_key] ?? null,
      amount: formatDraftQuoteMoney(entry.net, form.currency_code),
    }));

  const headerTitle = isTemplate
    ? (isEditMode
        ? t('quoteForm.headings.editTemplate', { defaultValue: 'Edit quote template' })
        : t('quoteForm.headings.newTemplate', { defaultValue: 'New quote template' }))
    : (form.title || (isEditMode
        ? t('quoteForm.headings.editQuote', { defaultValue: 'Edit quote' })
        : t('quoteForm.headings.newQuote', { defaultValue: 'New quote' })));

  const subtitleLine = isTemplate
    ? t('quoteForm.subtitle.template', { defaultValue: 'Template · {{description}}', description: form.description || '' })
    : (() => {
        const parts: string[] = [];
        if (quote?.quote_number) parts.push(quote.quote_number);
        if (selectedClient?.client_name) parts.push(t('quoteForm.subtitle.forClient', { defaultValue: 'For {{clientName}}', clientName: selectedClient.client_name }));
        if (form.valid_until) {
          parts.push(t('quoteForm.subtitle.expires', { defaultValue: 'Expires {{date}}', date: formatDate(form.valid_until + 'T00:00:00') }));
        }
        return parts.join(' · ');
      })();

  return (
    <Card>
      <div className="p-4 space-y-6">
        {/* ============ TOP HEADER BAR ============ */}
        <header className="flex flex-col gap-3 border-b border-border pb-4 md:flex-row md:items-start md:justify-between">
          <div className="min-w-0 flex-1 space-y-2">
            <div className="flex items-start gap-3">
              <BackNav
                id="quote-form-back-to-list"
                onBack={onCancel}
                backTo={backTo ?? (isTemplate ? 'quoteTemplates' : 'quotes')}
              />
              <div className="flex min-h-control min-w-0 flex-1 flex-wrap items-center gap-2">
                <h2 className="min-w-0 text-xl font-semibold text-foreground">{headerTitle}</h2>
                {isEditMode && quote && !isTemplate && (
                  <>
                    <QuoteStatusBadge status={quoteStatus} />
                    {quote.version > 1 && (
                      <span className="text-xs text-muted-foreground">
                        {t('quoteForm.header.version', { defaultValue: 'v{{version}}', version: quote.version })}
                      </span>
                    )}
                  </>
                )}
              </div>
            </div>
            {subtitleLine && (
              <p className="text-sm text-muted-foreground">{subtitleLine}</p>
            )}
            {isReadOnly && (
              <p className="text-xs text-muted-foreground">
                {t('quoteForm.readOnlyNotice', { defaultValue: 'This quote is read-only. To make changes, create a new revision.' })}
              </p>
            )}
          </div>

          <div className="flex flex-col items-stretch gap-2 md:items-end">
            {!isTemplate && (
              <div className="text-right">
                <div className="text-[10px] font-semibold uppercase tracking-wider text-muted-foreground">
                  {t('quoteForm.header.quoteTotalLabel', { defaultValue: 'Quote total' })}
                </div>
                <div
                  id="quote-form-header-total"
                  className={`text-2xl font-semibold text-foreground${draftTax.isLoading ? ' opacity-60' : ''}`}
                  aria-busy={draftTax.isLoading}
                >
                  {formattedTotal}
                </div>
                {draftTaxFailed && (
                  <p id="quote-form-header-total-error" role="alert" className="mt-1 max-w-xs text-xs text-destructive">
                    {t('quoteForm.header.totalsError', {
                      defaultValue: 'Tax and total are not current — try editing the line items again or reload.',
                    })}
                  </p>
                )}
              </div>
            )}
            <div className="flex flex-wrap items-center justify-end gap-2">
              {isEditMode && quote && !isTemplate && (
                <>
                  <Button id="quote-form-download-pdf" variant="outline" onClick={() => void handleDownloadPdf()} disabled={isWorking}>
                    {t('quoteForm.actions.pdf', { defaultValue: 'PDF' })}
                  </Button>
                  <Button id="quote-form-duplicate" variant="outline" onClick={() => void handleDuplicateQuote()} disabled={isWorking}>
                    {t('quoteForm.actions.duplicate', { defaultValue: 'Duplicate' })}
                  </Button>
                </>
              )}
              {secondaryAction && (
                <Button id={secondaryAction.id} variant="outline" onClick={secondaryAction.onClick} disabled={secondaryAction.disabled}>
                  {secondaryAction.label}
                </Button>
              )}
              {isEditMode && quote && !isTemplate && quoteStatus === 'accepted' && (canConvertToContract || canConvertToInvoice || canConvertToSalesOrder) && (
                <Button id="quote-form-convert" onClick={() => void handleOpenConversionDialog()} disabled={isWorking || isPreviewLoading}>
                  {t('quoteForm.actions.convert', { defaultValue: 'Convert to…' })}
                </Button>
              )}
              {primaryAction && (
                <Button id={primaryAction.id} onClick={primaryAction.onClick} disabled={primaryAction.disabled}>
                  {primaryAction.label}
                </Button>
              )}
              {overflowItems.length > 0 && (
                <DropdownMenu>
                  <DropdownMenuTrigger asChild>
                    <Button
                      id="quote-form-overflow"
                      variant="outline"
                      className="h-control w-control p-0"
                      aria-label={t('quoteForm.actions.moreActions', { defaultValue: 'More actions' })}
                    >
                      <MoreVertical className="h-4 w-4" />
                    </Button>
                  </DropdownMenuTrigger>
                  <DropdownMenuContent align="end">
                    {overflowItems.map((item) => (
                      <DropdownMenuItem key={item.id} id={`${item.id}-menu-item`} onClick={item.onClick} disabled={item.disabled}>
                        {item.label}
                      </DropdownMenuItem>
                    ))}
                  </DropdownMenuContent>
                </DropdownMenu>
              )}
            </div>
          </div>
        </header>

        {/* ============ STATUS BANNERS ============ */}
        {isEditMode && quote && !isTemplate && quoteStatus === 'accepted' && (
          <Alert>
            <AlertTitle>{t('quoteForm.banners.acceptedTitle', { defaultValue: 'Quote accepted' })}</AlertTitle>
            <AlertDescription>{acceptanceDetails}</AlertDescription>
          </Alert>
        )}
        {isEditMode && quote && !isTemplate && quoteStatus === 'rejected' && (
          <Alert variant="destructive">
            <AlertTitle>{t('quoteForm.banners.rejectedTitle', { defaultValue: 'Quote rejected' })}</AlertTitle>
            <AlertDescription>
              {quote.rejected_at && <>{t('quoteForm.banners.rejectedOn', { defaultValue: 'Rejected on: {{date}}', date: formatDate(quote.rejected_at as string) })}<br /></>}
              {quote.rejection_reason && <>{t('quoteForm.banners.rejectedReason', { defaultValue: 'Reason: {{reason}}', reason: quote.rejection_reason })}</>}
            </AlertDescription>
          </Alert>
        )}
        {isEditMode && quote && !isTemplate && quoteStatus === 'converted' && (
          <Alert>
            <AlertTitle>{t('quoteForm.banners.convertedTitle', { defaultValue: 'Quote converted' })}</AlertTitle>
            <AlertDescription>
              {t('quoteForm.banners.convertedDescription', { defaultValue: 'This quote has been converted to a contract and/or invoice.' })}
              {acceptanceDetails ? <><br />{acceptanceDetails}</> : null}
            </AlertDescription>
          </Alert>
        )}

        {isEditMode && quote && !isTemplate && quote.external_source ? (
          <QuoteExternalSourceLine source={quote.external_source} />
        ) : null}

        {quote && !isTemplate && (quote.converted_contract_id || quote.converted_invoice_id || convertedSo) && (
          <Alert>
            <AlertTitle>{t('quoteForm.noticeTitle', { defaultValue: 'Quote' })}</AlertTitle>
            <AlertDescription className="flex flex-wrap gap-x-4 gap-y-1">
              {quote.converted_contract_id && (
                <a
                  id="quote-form-open-converted-contract"
                  className="text-primary-600 underline"
                  href={`/msp/billing?tab=client-contracts&contractId=${quote.converted_contract_id}`}
                >
                  {t('quoteDetail.actions.openConvertedContract', { defaultValue: 'Open converted contract' })}
                </a>
              )}
              {quote.converted_invoice_id && (
                <a
                  id="quote-form-open-converted-invoice"
                  className="text-primary-600 underline"
                  href={`/msp/billing?tab=invoicing&subtab=drafts&invoiceId=${quote.converted_invoice_id}`}
                >
                  {t('quoteDetail.actions.openConvertedInvoice', { defaultValue: 'Open converted invoice' })}
                </a>
              )}
              {convertedSo && (
                <a
                  id="quote-form-open-converted-sales-order"
                  className="text-primary-600 underline"
                  href="/msp/inventory/sales-orders"
                >
                  {t('quoteDetail.actions.openConvertedSalesOrder', { defaultValue: 'Converted to {{number}}', number: convertedSo.so_number })}
                </a>
              )}
            </AlertDescription>
          </Alert>
        )}

        {/* Notice / error alerts */}
        {notice && (
          <Alert>
            <AlertTitle>{t('quoteForm.noticeTitle', { defaultValue: 'Quote' })}</AlertTitle>
            <AlertDescription>{notice}</AlertDescription>
          </Alert>
        )}
        {error && (
          <Alert variant="destructive">
            <AlertTitle>{t('quoteForm.noticeTitle', { defaultValue: 'Quote' })}</AlertTitle>
            <AlertDescription>{error}</AlertDescription>
          </Alert>
        )}

        {/* ============ TWO-COLUMN LAYOUT ============ */}
        <div className={isTemplate ? '' : 'grid gap-6 lg:grid-cols-3'}>
          {/* MAIN COLUMN */}
          <div className={isTemplate ? 'space-y-6' : 'space-y-6 lg:col-span-2'}>
            {/* --- Essentials card --- */}
            <section className="rounded-lg border border-border bg-background p-5 shadow-sm">
              <header className="mb-4 space-y-1">
                <h3 className="text-base font-semibold">{t('quoteForm.essentials.title', { defaultValue: 'Essentials' })}</h3>
                <p className="text-xs text-muted-foreground">
                  {t('quoteForm.essentials.subtitle', { defaultValue: 'Shown to the client on the quote document.' })}
                </p>
              </header>

              <div className="grid gap-4 md:grid-cols-3">
                <label className="flex flex-col gap-1 text-sm font-medium md:col-span-3">
                  {t('quoteForm.essentials.titleField', { defaultValue: 'Title' })}
                  <Input value={form.title} onChange={(event) => handleChange('title', event.target.value)} disabled={isReadOnly} />
                </label>

                <label className="flex flex-col gap-1 text-sm font-medium md:col-span-3">
                  {t('quoteForm.essentials.descriptionField', { defaultValue: 'Description / scope' })}
                  <TextArea value={form.description} onChange={(event) => handleChange('description', event.target.value)} rows={4} disabled={isReadOnly} />
                  <span className="text-xs font-normal text-muted-foreground">
                    {t('quoteForm.essentials.descriptionHelp', { defaultValue: 'A short paragraph that appears just under the title on the PDF.' })}
                  </span>
                </label>

                {!isTemplate && (
                  <div className="flex flex-col gap-1 text-sm font-medium md:col-span-2">
                    <label htmlFor="quote-client">{t('quoteForm.essentials.client', { defaultValue: 'Client' })}</label>
                    <ClientPicker
                      id="quote-client"
                      selectedClientId={form.client_id || null}
                      onSelect={(clientId) => {
                        if (isReadOnly) return;
                        const nextClientId = clientId || '';
                        const clientChanged = nextClientId !== form.client_id;
                        handleChange('client_id', nextClientId);
                        if (clientChanged) {
                          handleChange('contact_id', '');
                          // Locations belong to a client, so every id the items
                          // still carry is foreign to the new one. Clear them
                          // (and any seeded empty groups) and let the
                          // auto-assign effect stamp the new client's primary
                          // location once its locations load; keeping them
                          // would render groups with no resolvable address.
                          // The marker lets that effect also discard any
                          // foreign id re-stamped while the lookup was in
                          // flight.
                          pendingClientSwitchRef.current = true;
                          setLineItems((current) => current.map((item) =>
                            item.location_id ? { ...item, location_id: null } : item
                          ));
                          setExtraGroupLocationIds([]);
                          // Grouping belonged to the previous client's sites;
                          // the new client starts flat until asked otherwise.
                          setMultiLocationMode(false);
                          // A new quote re-defaults from the client, but a
                          // source template still owns the currency (create
                          // precedence: template, then client, then tenant).
                          // Editing keeps the saved currency.
                          if (!isEditMode && !form.source_template_id) {
                            void applyClientCurrency(nextClientId);
                          }
                        }
                      }}
                      filterState={clientFilterState}
                      onFilterStateChange={setClientFilterState}
                      clientTypeFilter={clientTypeFilter}
                      onClientTypeFilterChange={setClientTypeFilter}
                      placeholder={t('quoteForm.essentials.clientPlaceholder', { defaultValue: 'Select client' })}
                      disabled={isReadOnly}
                      onAddNew={!isReadOnly ? () => setIsQuickAddClientOpen(true) : undefined}
                    />
                  </div>
                )}

                {!isTemplate && (
                  <div className="flex flex-col gap-1 text-sm font-medium">
                    <label htmlFor="quote-contact">{t('quoteForm.essentials.contact', { defaultValue: 'Contact' })}</label>
                    <ContactPicker
                      id="quote-contact"
                      contacts={availableContacts}
                      value={form.contact_id || ''}
                      onValueChange={(value) => { if (!isReadOnly) handleChange('contact_id', value); }}
                      clientId={form.client_id || undefined}
                      placeholder={t('quoteForm.essentials.contactPlaceholder', { defaultValue: 'Select contact' })}
                      buttonWidth="full"
                      disabled={isReadOnly}
                    />
                  </div>
                )}

                <div className="flex flex-col gap-1 text-sm font-medium">
                  <label htmlFor="quote-currency">{t('quoteForm.essentials.currency', { defaultValue: 'Currency' })}</label>
                  <CurrencyPicker
                    id="quote-currency"
                    value={form.currency_code}
                    onValueChange={(value) => {
                      if (isReadOnly) return;
                      handleChange('currency_code', value);
                      setCurrencySource('manual');
                    }}
                    placeholder={t('quoteForm.essentials.currencyPlaceholder', { defaultValue: 'Select currency' })}
                    disabled={isReadOnly}
                  />
                  <span
                    id="quote-currency-source"
                    className="text-xs font-normal text-muted-foreground"
                  >
                    {currencySourceLabel}
                  </span>
                </div>

                {!isTemplate && (
                  <div className="flex flex-col gap-1 text-sm font-medium">
                    <label htmlFor="quote-date">{t('quoteForm.essentials.quoteDate', { defaultValue: 'Quote date' })}</label>
                    <DatePicker
                      id="quote-date"
                      value={form.quote_date ? new Date(form.quote_date + 'T00:00:00') : undefined}
                      onChange={(date) => { if (!isReadOnly) handleChange('quote_date', date ? date.toISOString().slice(0, 10) : ''); }}
                      className="w-full"
                      disabled={isReadOnly}
                    />
                  </div>
                )}

                {!isTemplate && (
                  <div className="flex flex-col gap-1 text-sm font-medium">
                    <label htmlFor="quote-valid-until">{t('quoteForm.essentials.validUntil', { defaultValue: 'Valid until' })}</label>
                    <DatePicker
                      id="quote-valid-until"
                      value={form.valid_until ? new Date(form.valid_until + 'T00:00:00') : undefined}
                      onChange={(date) => { if (!isReadOnly) handleChange('valid_until', date ? date.toISOString().slice(0, 10) : ''); }}
                      className="w-full"
                      disabled={isReadOnly}
                    />
                    <span className="text-xs font-normal text-muted-foreground">
                      {t('quoteForm.essentials.validUntilHelp', { defaultValue: 'Quote auto-expires on this date.' })}
                    </span>
                  </div>
                )}
              </div>
            </section>

            {/* --- Line items card --- */}
            <section className="rounded-lg border border-border bg-background p-5 shadow-sm">
              <header className="mb-4 flex flex-col gap-3 md:flex-row md:items-start md:justify-between">
                <div className="space-y-1">
                  <h3 className="text-base font-semibold">{t('quoteForm.lineItems.title', { defaultValue: 'Line items' })}</h3>
                  <p className="text-xs text-muted-foreground">
                    {lineItemCount === 0
                      ? t('quoteForm.lineItems.subtitleEmpty', { defaultValue: 'No items yet.' })
                      : t('quoteForm.lineItems.subtitleCount', {
                          defaultValue: '{{count}} items · {{mix}}',
                          count: lineItemCount,
                          mix: hasRecurring && hasOneTime
                            ? t('quoteForm.lineItems.mixBoth', { defaultValue: 'recurring and one-time' })
                            : hasRecurring
                              ? t('quoteForm.lineItems.mixRecurring', { defaultValue: 'recurring' })
                              : t('quoteForm.lineItems.mixOneTime', { defaultValue: 'one-time' }),
                        })}
                  </p>
                </div>
                {!isReadOnly && (
                  <div className="flex flex-wrap items-center gap-2">
                    {!isTemplate && clientLocations.length >= 2 && !showLocationGroups && (
                      <CreateButton
                        id="quote-form-add-location"
                        type="button"
                        variant="outline"
                        size="sm"
                        onClick={handleAddLocationGroup}
                        disabled={isSaving}
                        label={t('quoteForm.lineItems.addLocation', { defaultValue: 'Add location' })}
                      />
                    )}
                    {!isEditMode && businessTemplates.length > 0 && (
                      <CustomSelect
                        id="quote-form-template-picker"
                        value={form.source_template_id || undefined}
                        onValueChange={(value) => void handleTemplateChange(value)}
                        placeholder={t('quoteForm.fields.createFromTemplate', { defaultValue: 'Create from template' })}
                        allowClear
                        options={businessTemplates.map((template) => ({
                          value: template.quote_id,
                          label: template.title,
                        }))}
                      />
                    )}
                  </div>
                )}
              </header>

              <QuoteLineItemsEditor
                items={lineItems}
                currencyCode={form.currency_code}
                taxRegionNames={taxRegionNames}
                rowTaxById={draftRowTaxById}
                onChange={setLineItems}
                lineImages={lineImages}
                disabled={isSaving || isReadOnly}
                locations={clientLocations}
                showLocationGroups={showLocationGroups}
                extraGroupLocationIds={extraGroupLocationIds}
                onAddLocationGroup={
                  !isTemplate && !isReadOnly ? handleAddLocationGroup : undefined
                }
                onChangeLocationGroup={handleChangeLocationGroup}
                onRemoveLocationGroup={handleRemoveLocationGroup}
              />
            </section>

            <section className="rounded-lg border border-border bg-background p-5 shadow-sm">
              <header className="mb-4 space-y-1">
                <h3 className="text-base font-semibold">{t('quoteForm.sectionTitles.title', { defaultValue: 'Grouped quote section titles' })}</h3>
                <p className="text-xs text-muted-foreground">{t('quoteForm.sectionTitles.description', { defaultValue: 'Optional headings used by the Standard Quote Grouped layout.' })}</p>
              </header>
              <div className="grid gap-4 sm:grid-cols-2">
                <label className="flex flex-col gap-1 text-sm font-medium">
                  {t('quoteForm.sectionTitles.monthlyLabel', { defaultValue: 'Monthly section title' })}
                  <Input id="quote-monthly-section-title" value={form.recurring_section_title} maxLength={255} placeholder={t('quoteForm.sectionTitles.monthlyPlaceholder')} onChange={(event) => handleChange('recurring_section_title', event.target.value)} disabled={isReadOnly} />
                </label>
                <label className="flex flex-col gap-1 text-sm font-medium">
                  {t('quoteForm.sectionTitles.oneTimeLabel', { defaultValue: 'One-time section title' })}
                  <Input id="quote-onetime-section-title" value={form.onetime_section_title} maxLength={255} placeholder={t('quoteForm.sectionTitles.oneTimePlaceholder')} onChange={(event) => handleChange('onetime_section_title', event.target.value)} disabled={isReadOnly} />
                </label>
              </div>
            </section>

            {/* --- Client-facing text card --- */}
            <section className="rounded-lg border border-border bg-background p-5 shadow-sm">
              <header className="mb-4 space-y-1">
                <h3 className="text-base font-semibold">{t('quoteForm.clientFacing.title', { defaultValue: 'Client-facing text' })}</h3>
                <p className="text-xs text-muted-foreground">
                  {t('quoteForm.clientFacing.subtitle', { defaultValue: 'Appears on the PDF, below the totals.' })}
                </p>
              </header>

              <div className="grid gap-4">
                <label className="flex flex-col gap-1 text-sm font-medium">
                  {t('quoteForm.clientFacing.notes', { defaultValue: 'Notes to client (optional)' })}
                  <TextArea value={form.client_notes} onChange={(event) => handleChange('client_notes', event.target.value)} rows={3} disabled={isReadOnly} />
                </label>

                <div className="flex flex-col gap-1 text-sm font-medium">
                  <label htmlFor="quote-terms-editor">{t('quoteForm.clientFacing.terms', { defaultValue: 'Terms & conditions (optional)' })}</label>
                  {isReadOnly ? (
                    <QuoteTermsContent
                      id="quote-terms-readonly"
                      block={hasTermsContent(termsBlock) ? termsBlock : null}
                      text={form.terms_and_conditions}
                      textClassName="text-sm text-foreground"
                      richClassName="text-sm text-foreground"
                      emptyFallback="—"
                    />
                  ) : (
                    <div id="quote-terms-editor" className="rounded-md border border-border bg-background">
                      <TextEditor
                        key={`quote-terms-editor-${termsEditorKey}`}
                        id="quote-terms-editor-input"
                        initialContent={termsBlock}
                        onContentChange={(blocks) => {
                          setTermsBlock(blocks);
                          setForm((current) => ({
                            ...current,
                            terms_and_conditions: flattenBlockContentToPlainText(blocks),
                          }));
                        }}
                        placeholder={t('quoteForm.clientFacing.termsPlaceholder', {
                          defaultValue: 'Add terms, links and paragraphs…',
                        })}
                      />
                    </div>
                  )}
                </div>
              </div>
            </section>

            {/* --- More details (collapsible) --- */}
            {!isTemplate && (
              <section id="quote-form-more-details" className="rounded-lg border border-border bg-background shadow-sm">
                <button
                  id="quote-form-more-details-toggle"
                  type="button"
                  onClick={() => setIsMoreDetailsOpen((open) => !open)}
                  className="flex w-full items-center justify-between gap-3 p-5 text-left"
                  aria-expanded={isMoreDetailsOpen}
                >
                  <div className="space-y-1">
                    <h3 className="text-base font-semibold">{t('quoteForm.moreDetails.title', { defaultValue: 'More details' })}</h3>
                    <p className="text-xs text-muted-foreground">
                      {t('quoteForm.moreDetails.subtitle', { defaultValue: 'PO number, opportunity, PDF layout' })}
                    </p>
                  </div>
                  {isMoreDetailsOpen ? <ChevronDown className="h-4 w-4" /> : <ChevronRight className="h-4 w-4" />}
                </button>
                {isMoreDetailsOpen && (
                  <div className="grid gap-4 border-t border-border p-5 md:grid-cols-2">
                    <label className="flex flex-col gap-1 text-sm font-medium">
                      {t('quoteForm.moreDetails.poNumber', { defaultValue: 'PO number' })}
                      <Input value={form.po_number} onChange={(event) => handleChange('po_number', event.target.value)} disabled={isReadOnly} />
                    </label>

                    <div className="flex flex-col gap-1 text-sm font-medium">
                      <label htmlFor="quote-document-layout">{t('quoteForm.moreDetails.pdfLayout', { defaultValue: 'PDF layout' })}</label>
                      <CustomSelect
                        id="quote-document-layout"
                        value={documentTemplateId || undefined}
                        onValueChange={(value) => setDocumentTemplateId(value || '')}
                        placeholder={t('quoteForm.moreDetails.pdfLayoutPlaceholder', { defaultValue: 'Use default layout' })}
                        allowClear
                        options={documentTemplates.map((dt) => ({
                          value: dt.template_id,
                          label: dt.isStandard
                            ? `${dt.name} (${t('quoteForm.sidebar.standardLayout', { defaultValue: 'Standard' })})`
                            : dt.name,
                        }))}
                        disabled={isReadOnly}
                      />
                      <span className="text-xs font-normal text-muted-foreground">
                        {t('quoteForm.moreDetails.pdfLayoutHelp', { defaultValue: 'Choose which layout the client will see. Leave default to use tenant default.' })}
                      </span>
                    </div>
                  </div>
                )}
              </section>
            )}

            {/* --- Footer row --- */}
            <div className="flex flex-col gap-3 border-t border-border pt-4 md:flex-row md:items-center md:justify-between">
              <div className="text-xs text-muted-foreground" id="quote-form-autosave-indicator">
                {lastSavedAt
                  ? t('quoteForm.footer.savedAgo', { defaultValue: 'Changes saved · {{ago}}', ago: formatRelativeMinutes(lastSavedAt, t, formatDate) ?? '' })
                  : isSaving
                    ? t('common:actions.saving')
                    : t('quoteForm.footer.unsaved', { defaultValue: 'Unsaved changes' })}
              </div>
              <div className="flex flex-wrap items-center justify-end gap-2">
                <Button id="quote-form-cancel-bottom" variant="outline" onClick={onCancel}>
                  {t('quoteForm.actions.cancel', { defaultValue: 'Cancel' })}
                </Button>
                {isEditMode && quote && !isTemplate && (
                  <Button id="quote-form-preview-pdf" variant="outline" onClick={() => void handleDownloadPdf()} disabled={isWorking}>
                    {t('quoteForm.actions.previewPdf', { defaultValue: 'Preview PDF' })}
                  </Button>
                )}
                {isEditMode && quote && !isTemplate && quoteStatus === 'accepted' && (canConvertToContract || canConvertToInvoice || canConvertToSalesOrder) && (
                  <Button id="quote-form-convert-footer" onClick={() => void handleOpenConversionDialog()} disabled={isWorking || isPreviewLoading}>
                    {t('quoteForm.actions.convert', { defaultValue: 'Convert to…' })}
                  </Button>
                )}
                {primaryAction && (
                  <Button id={`${primaryAction.id}-footer`} onClick={primaryAction.onClick} disabled={primaryAction.disabled}>
                    {primaryAction.label}
                  </Button>
                )}
              </div>
            </div>
          </div>

          {/* RIGHT SIDEBAR */}
          {!isTemplate && (
            <aside className="space-y-4 lg:sticky lg:top-4 lg:h-fit lg:self-start">
              {/* Quote Total card */}
              <section className="rounded-lg border border-border bg-background p-5 shadow-sm">
                <div className="text-[10px] font-semibold uppercase tracking-wider text-muted-foreground">
                  {t('quoteForm.sidebar.quoteTotal', { defaultValue: 'Quote total' })}
                </div>
                <div
                  id="quote-form-sidebar-total"
                  className={`mt-1 text-2xl font-semibold${draftTax.isLoading ? ' opacity-60' : ''}`}
                  aria-busy={draftTax.isLoading}
                >
                  {formattedTotal}
                </div>
                {draftTaxFailed && (
                  <Alert id="quote-form-sidebar-total-error" variant="destructive" className="mt-3">
                    <AlertDescription>
                      {t('quoteForm.sidebar.totalsError', {
                        defaultValue: 'Tax and totals could not be calculated and are hidden until the next successful update — try editing the line items again or reload.',
                      })}
                    </AlertDescription>
                  </Alert>
                )}
                {formattedRecurringMonthly && (
                  <div className="mt-1 text-sm text-muted-foreground">
                    {t('quoteForm.sidebar.recurringPerMonth', { defaultValue: '{{amount}} recurring / month', amount: formattedRecurringMonthly })}
                  </div>
                )}
                <dl className="mt-4 space-y-1.5 text-sm">
                  <div className="flex items-center justify-between">
                    <dt className="text-muted-foreground">{t('quoteForm.sidebar.subtotal', { defaultValue: 'Subtotal' })}</dt>
                    <dd>{formattedSubtotal}</dd>
                  </div>
                  <div className="flex items-center justify-between">
                    <dt className="text-muted-foreground">{t('quoteForm.sidebar.discounts', { defaultValue: 'Discounts' })}</dt>
                    <dd>{formattedDiscount}</dd>
                  </div>
                  <div className="flex items-center justify-between">
                    <dt className="text-muted-foreground">{t('quoteForm.sidebar.tax', { defaultValue: 'Tax' })}</dt>
                    <dd>{formattedTax}</dd>
                  </div>
                  <QuoteTaxUnresolvedNote items={lineItems} rowTaxById={draftRowTaxById} />
                  {formattedCadenceSummary.map((entry) => (
                    <div key={entry.cadence_key} className="flex items-center justify-between">
                      <dt className="text-muted-foreground">
                        {entry.labelKey
                          ? t(`quoteForm.sidebar.cadence.${entry.labelKey}`, { defaultValue: entry.name })
                          : entry.name}
                      </dt>
                      <dd>{entry.amount}</dd>
                    </div>
                  ))}
                  {formattedOptionalTotal && (
                    <div className="flex items-center justify-between">
                      <dt className="text-muted-foreground">{t('quoteForm.sidebar.optionalIfSelected', { defaultValue: 'Optional if selected' })}</dt>
                      <dd>{formattedOptionalTotal}</dd>
                    </div>
                  )}
                </dl>
              </section>

              {/* Status card */}
              {isEditMode && quote && (
                <section className="rounded-lg border border-border bg-background p-5 shadow-sm">
                  <div className="text-[10px] font-semibold uppercase tracking-wider text-muted-foreground">
                    {t('quoteForm.sidebar.statusLabel', { defaultValue: 'Status' })}
                  </div>
                  <div className="mt-2 flex items-center gap-2">
                    <QuoteStatusBadge status={quoteStatus} />
                    {quote.version > 1 && (
                      <span className="text-xs text-muted-foreground">
                        {t('quoteForm.header.version', { defaultValue: 'v{{version}}', version: quote.version })}
                      </span>
                    )}
                  </div>
                </section>
              )}

              {/* Approval card */}
              {isEditMode && quote && approvalRequired && (quoteStatus === 'draft' || quoteStatus === 'pending_approval') && (
                <section className="rounded-lg border border-border bg-background p-5 shadow-sm">
                  <div className="text-[10px] font-semibold uppercase tracking-wider text-muted-foreground">
                    {t('quoteForm.sidebar.approvalLabel', { defaultValue: 'Approval' })}
                  </div>
                  <p className="mt-2 text-sm text-muted-foreground">
                    {t('quoteForm.sidebar.approvalMessage', { defaultValue: 'Quotes need sales lead approval before sending.' })}
                  </p>
                  {isSoleApprover && (
                    <div className="mt-3">
                      <QuoteSoleApproverNotice
                        id="quote-form-sole-approver-notice"
                        context={quoteStatus === 'pending_approval' ? 'pending' : 'draft'}
                      />
                    </div>
                  )}
                  {quoteStatus === 'draft' && (
                    <Button
                      id="quote-form-sidebar-submit-approval"
                      variant="outline"
                      size="sm"
                      className="mt-3 w-full"
                      onClick={() => void handleSubmitForApproval()}
                      disabled={isWorking}
                    >
                      {t('common.actions.submitForApproval', { defaultValue: 'Submit for approval' })}
                    </Button>
                  )}
                </section>
              )}

              {/* Document Layout card */}
              <section className="rounded-lg border border-border bg-background p-5 shadow-sm">
                <div className="text-[10px] font-semibold uppercase tracking-wider text-muted-foreground">
                  {t('common.labels.quoteLayout', { defaultValue: 'Quote layout' })}
                </div>
                <div className="mt-2">
                  <div className="text-sm font-medium text-foreground">
                    {selectedDocTemplate?.name ?? t('quoteForm.sidebar.defaultLayout', { defaultValue: 'Tenant default' })}
                  </div>
                  <div className="text-xs text-muted-foreground">
                    {selectedDocTemplate
                      ? (selectedDocTemplate.isStandard
                          ? t('quoteForm.sidebar.standardLayout', { defaultValue: 'Standard' })
                          : t('quoteForm.sidebar.customLayout', { defaultValue: 'Custom' }))
                      : t('quoteForm.sidebar.tenantDefault', { defaultValue: 'Tenant default' })}
                  </div>
                  <Button
                    id="quote-form-sidebar-change-layout"
                    variant="outline"
                    size="sm"
                    className="mt-3"
                    onClick={openMoreDetails}
                    disabled={isReadOnly}
                  >
                    {t('quoteForm.sidebar.changeLayout', { defaultValue: 'Change' })}
                  </Button>
                </div>
              </section>
            </aside>
          )}
        </div>
      </div>

      {/* Send dialog */}
      <Dialog
        id="quote-form-send-dialog"
        isOpen={isSendDialogOpen}
        onClose={() => setIsSendDialogOpen(false)}
        title={t('quoteForm.dialogs.send.title', { defaultValue: 'Send quote to client' })}
        footer={(
          <div className="flex justify-end space-x-2">
            <Button id="quote-form-send-cancel" variant="outline" onClick={() => setIsSendDialogOpen(false)} disabled={isWorking}>
              {t('common.actions.cancel', { defaultValue: 'Cancel' })}
            </Button>
            <Button id="quote-form-send-confirm" onClick={() => void handleSendQuote()} disabled={isWorking}>
              {isWorking
                ? t('common.states.sending', { defaultValue: 'Sending...' })
                : t('quoteForm.actions.sendQuote', { defaultValue: 'Send quote' })}
            </Button>
          </div>
        )}
      >
        <DialogContent>
          <DialogDescription>
            {t('quoteForm.dialogs.send.description', {
              defaultValue:
                'This will email the quote to the client\'s billing contacts and change its status to "Sent".',
            })}
          </DialogDescription>
          <div className="space-y-3 py-2">
            {quoteSenders.length > 1 && <div className="space-y-1"><label htmlFor="quote-form-send-sender" className="text-sm font-medium">{t('quoteForm.dialogs.send.from', { defaultValue: 'From' })}</label><CustomSelect id="quote-form-send-sender" value={quoteSenderId} onValueChange={setQuoteSenderId} options={buildSenderOptions(quoteSenders, quoteEffectiveSenderAddress, t('quoteForm.dialogs.send.useDefault', { defaultValue: 'Use default sender' }))} /></div>}
            <label className="flex flex-col gap-1 text-sm font-medium">
              {t('quoteForm.fields.recipients', { defaultValue: 'Recipients' })}
              <QuoteSendRecipientsField
                id="quote-form-send-recipients"
                clientId={form.client_id}
                value={sendRecipients}
                onChange={setSendRecipients}
              />
            </label>
            <label className="flex flex-col gap-1 text-sm font-medium">
              {t('quoteForm.fields.additionalEmails', {
                defaultValue: 'Additional email addresses (comma-separated)',
              })}
              <Input
                id="quote-form-send-emails"
                value={sendAdditionalEmails}
                onChange={(event) => setSendAdditionalEmails(event.target.value)}
                placeholder={t('quoteForm.placeholders.additionalEmails', {
                  defaultValue: 'email@example.com, another@example.com',
                })}
              />
            </label>
            <label className="flex flex-col gap-1 text-sm font-medium">
              {t('quoteForm.fields.messageOptional', { defaultValue: 'Message (optional)' })}
              <TextArea
                id="quote-form-send-message"
                value={sendMessage}
                onChange={(event) => setSendMessage(event.target.value)}
                rows={3}
                placeholder={t('quoteForm.placeholders.message', {
                  defaultValue: 'Add a personal note for the client...',
                })}
              />
            </label>
          </div>
        </DialogContent>
      </Dialog>

      <ConfirmationDialog
        id="quote-location-remove-dialog"
        isOpen={locationRemovalGroupId !== null}
        onClose={() => setLocationRemovalGroupId(null)}
        onConfirm={(choice) => handleConfirmLocationRemoval(choice)}
        title={t('quoteForm.locations.removeGroup.title', { defaultValue: 'Remove this location?' })}
        message={t('quoteForm.locations.removeGroup.message', {
          defaultValue: 'This location still has {{count}} line item(s). Choose what happens to them.',
          count: lineItems.filter((item) => item.location_id === locationRemovalGroupId).length,
        })}
        confirmLabel={t('quoteForm.locations.removeGroup.confirm', { defaultValue: 'Remove location' })}
        options={locationRemovalOptions}
      />

      <QuoteMarkAcceptedDialog
        isOpen={isMarkAcceptedOpen}
        isWorking={isWorking}
        note={markAcceptedNote}
        onNoteChange={setMarkAcceptedNote}
        onConfirm={() => void handleMarkAccepted()}
        onClose={() => { setIsMarkAcceptedOpen(false); setMarkAcceptedNote(''); }}
      />

      {/* Approval dialog */}
      <Dialog
        id="quote-form-approval-dialog"
        isOpen={approvalDialogMode !== null}
        onClose={() => { setApprovalDialogMode(null); setApprovalComment(''); }}
        title={approvalDialogMode === 'approve'
          ? t('quoteForm.dialogs.approval.approveTitle', { defaultValue: 'Approve quote' })
          : t('quoteForm.dialogs.approval.changesTitle', { defaultValue: 'Request changes' })}
        footer={(
          <div className="flex justify-end space-x-2">
            <Button id="quote-form-approval-cancel" variant="outline" onClick={() => { setApprovalDialogMode(null); setApprovalComment(''); }} disabled={isWorking}>
              {t('common.actions.cancel', { defaultValue: 'Cancel' })}
            </Button>
            <Button
              id="quote-form-approval-confirm"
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
              ? t('quoteForm.dialogs.approval.approveDescription', {
                defaultValue: 'Approve this quote so it can be sent to the client.',
              })
              : t('quoteForm.dialogs.approval.changesDescription', {
                defaultValue: 'Return this quote to draft with requested changes.',
              })}
          </DialogDescription>
          {approvalDialogMode === 'approve' && isSoleApprover ? (
            <p id="quote-form-approval-sole-approver-note" className="text-sm text-muted-foreground">
              {t('quoteApproval.soleApprover.dialogNote', {
                defaultValue: 'You are the only approver, so approving your own quote is allowed. The approval is recorded as a self-approval.',
              })}
            </p>
          ) : null}
          <div className="space-y-3 py-2">
            <label className="flex flex-col gap-1 text-sm font-medium">
              {approvalDialogMode === 'approve'
                ? t('quoteForm.dialogs.approval.approveComment', {
                  defaultValue: 'Comment (optional)',
                })
                : t('quoteForm.dialogs.approval.changesComment', {
                  defaultValue: 'Requested changes',
                })}
              <TextArea
                id="quote-form-approval-comment"
                value={approvalComment}
                onChange={(event) => setApprovalComment(event.target.value)}
                rows={3}
                placeholder={approvalDialogMode === 'approve'
                  ? t('quoteForm.dialogs.approval.approveCommentPlaceholder', {
                    defaultValue: 'Add an optional note...',
                  })
                  : t('quoteForm.dialogs.approval.changesCommentPlaceholder', {
                    defaultValue: 'Describe the changes needed...',
                  })}
              />
            </label>
          </div>
        </DialogContent>
      </Dialog>

      {/* Conversion dialog */}
      <Dialog
        id="quote-form-conversion-dialog"
        isOpen={isConversionDialogOpen}
        onClose={() => setIsConversionDialogOpen(false)}
        footer={(
          <div className="flex flex-wrap justify-end gap-2">
            <Button id="quote-form-conversion-cancel" variant="outline" onClick={() => setIsConversionDialogOpen(false)} disabled={isWorking}>
              {t('common.actions.cancel', { defaultValue: 'Cancel' })}
            </Button>
            {conversionPreview && conversionPreview.sales_order_items.length > 0 && !conversionPreview.existing_sales_order && (
              <Button id="quote-form-conversion-sales-order" onClick={() => void handleConfirmConversion('sales_order')} disabled={isWorking}>
                {t('quoteConversion.actions.salesOrder', { defaultValue: 'Create sales order' })}
              </Button>
            )}
            {conversionPreview && conversionPreview.contract_items.length > 0 && !conversionPreview.contract_blocked_reason && (
              <Button id="quote-form-conversion-contract" onClick={() => void handleConfirmConversion('contract')} disabled={isWorking}>
                {t('quoteConversion.actions.contract', { defaultValue: 'Create draft contract' })}
              </Button>
            )}
            {conversionPreview && !quote?.converted_invoice_id && conversionPreview.invoice_items.length > 0 && (
              <Button
                id="quote-form-conversion-invoice"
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
                            {quoteBillingMethodLabel(item.billing_method, t) ?? t('quoteConversion.summary.fixed', { defaultValue: 'fixed' })} &middot; {t('quoteLineItems.columns.quantity', { defaultValue: 'Qty' })} {item.quantity} &middot; {formatCurrency(item.total_price)}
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
                          {quoteBillingMethodLabel(item.billing_method, t) ?? t('quoteConversion.summary.fixed', { defaultValue: 'fixed' })} &middot; {t('quoteLineItems.columns.quantity', { defaultValue: 'Qty' })} {item.quantity} &middot; {formatCurrency(item.total_price)}
                        </div>
                      </div>
                    ))}
                  </div>
                ) : (
                  <p className="text-sm text-muted-foreground">
                    {t('quoteConversion.empty.contractItems', {
                      defaultValue: 'No recurring items will convert to a contract.',
                    })}
                  </p>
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
                            : `-${formatCurrency(discount.amount)}`}
                        </div>
                      </div>
                    ))}
                  </div>
                )}
                {conversionPreview.contract_items.length > 0 && (
                  <div className="text-sm font-medium text-foreground" data-testid="quote-conversion-contract-monthly-total">
                    {t('quoteConversion.summary.monthlyTotal', { defaultValue: 'Monthly total after discounts' })}: {formatCurrency(conversionPreview.contract_monthly_total)}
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
                            : (quoteBillingMethodLabel(item.billing_method, t) ?? t('quoteConversion.summary.fixed', { defaultValue: 'fixed' }))} &middot; {t('quoteLineItems.columns.quantity', { defaultValue: 'Qty' })} {item.quantity} &middot; {formatCurrency(item.total_price)}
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
                      : t('quoteConversion.empty.invoiceItems', {
                          defaultValue: 'No one-time items will convert to an invoice.',
                        })}
                  </p>
                )}
              </section>
              {conversionPreview.excluded_items.length > 0 && (
                <section className="space-y-2 rounded-lg border border-border p-4">
                  <h3 className="text-base font-semibold">{t('quoteConversion.sections.excludedFromConversion', { defaultValue: 'Excluded from conversion' })}</h3>
                  <div className="space-y-2">
                    {conversionPreview.excluded_items.map((item) => (
                      <div key={item.quote_item_id} className="rounded-md border border-border p-3">
                        <div className="font-medium text-foreground">{item.description}</div>
                        <div className="text-sm text-muted-foreground">
                          {item.reason || t('quoteConversion.summary.notConverted', { defaultValue: 'Not converted' })}
                        </div>
                      </div>
                    ))}
                  </div>
                </section>
              )}
            </div>
          ) : (
            <div className="flex items-center justify-center py-10">
              <LoadingIndicator
                text={t('quoteConversion.loading', { defaultValue: 'Loading conversion preview...' })}
                spinnerProps={{ size: 'sm' }}
              />
            </div>
          )}
        </DialogContent>
      </Dialog>
      {renderQuickAddClient({
        open: isQuickAddClientOpen,
        onOpenChange: setIsQuickAddClientOpen,
        onClientAdded: (newClient) => {
          primeSelectedClient(newClient);
          currencyLookupRef.current += 1;
          setForm((current) => ({
            ...current,
            client_id: newClient.client_id,
            contact_id: '',
            // Only a new quote without a source template adopts the created
            // client's default currency; editing keeps the saved currency and a
            // template keeps its own.
            ...(isEditMode || form.source_template_id
              ? {}
              : { currency_code: newClient.default_currency_code || defaultCurrency }),
          }));
          if (!isEditMode && !form.source_template_id) {
            setCurrencySource('client');
          }
        },
        skipSuccessDialog: true,
      })}
    </Card>
  );
};

export default QuoteForm;
