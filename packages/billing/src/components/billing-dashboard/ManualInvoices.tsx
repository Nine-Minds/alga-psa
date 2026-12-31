'use client'

import { getInvoiceAdjustmentExportWarnings } from '../../actions/invoiceExportWarnings';
import React, { useState, useEffect, useMemo, useRef } from 'react';
import { Temporal } from '@js-temporal/polyfill';
import {
  generateManualInvoice,
  getClientBillingEmailStatus,
} from '@alga-psa/billing/actions/manualInvoiceActions';
import { generateInvoiceForSalesOrder, type InvoiceableSalesOrderForBilling } from '@alga-psa/billing/actions/salesOrderInvoicingActions';
import {
  updateInvoiceManualItems,
  type InvoiceManualItemsUpdateActionResult,
} from '@alga-psa/billing/actions/invoiceModification';
import { getInvoiceAdjustmentSnapshot, getInvoiceLineItems } from '@alga-psa/billing/actions/invoiceQueries';
import { getActiveClientLocationsForBillingRecoverable } from '@alga-psa/billing/actions/billingClientLocationActions';
import { getTaxRates } from '@alga-psa/billing/actions/taxRateActions';
import { getDelegatedLineTaxContext } from '@alga-psa/billing/actions/taxSourceActions';
import type { ManualInvoiceUpdate } from '@alga-psa/billing/actions/invoiceActions'; // Import the specific type
import type { ManualInvoiceItem as ManualInvoiceItemForAction } from '@alga-psa/billing/actions/manualInvoiceActions'; // Import and alias
import type {
  ManualInvoiceFailure,
} from '../../errors/manualInvoiceErrors';
import { translateManualInvoiceFailure } from './manualInvoiceErrorTranslation';
import { Button } from '@alga-psa/ui/components/Button';
import { CreateButton } from '@alga-psa/ui/components/CreateButton';
import { Checkbox } from '@alga-psa/ui/components/Checkbox';
import { NumericInput } from '@alga-psa/ui/components/NumericInput';
import { numberToText, textToNumber } from '@alga-psa/ui/lib/numberText';
import { Input } from '@alga-psa/ui/components/Input';
import { DatePicker } from '@alga-psa/ui/components/DatePicker';
import { dateFromString, dateToString } from '@alga-psa/ui/lib/dateInput';
import { Card } from '@alga-psa/ui/components/Card';
import { LineItem, ServiceOption, EditableItem as LineItemEditableItem } from './LineItem';
import { resolveInitialManualTaxRateId } from './manualInvoiceTaxResolution';
import { calculateManualInvoiceEditorTotal } from './manualInvoiceTotals';
import { ClientPicker } from '@alga-psa/ui/components/ClientPicker';
import CustomSelect from '@alga-psa/ui/components/CustomSelect';
import SearchableSelect from '@alga-psa/ui/components/SearchableSelect';
import { useBillingClient } from '../../hooks/useBillingClient';
import { useClientBillingProfiles } from '@alga-psa/ui/hooks/useClientBillingProfiles';
import { InvoiceTermPicker } from './invoicing/InvoiceTermPicker';
import { getClientBillingProfilesForBilling } from '@alga-psa/billing/actions/billingProfileActions';
import type { IClient } from '@alga-psa/types';
import { ErrorBoundary } from 'react-error-boundary';
import type { IService } from '@alga-psa/types';
import { InvoiceViewModel, DiscountType, IInvoiceCharge, type ManualLineMetadata } from '@alga-psa/types';
import { hasOverlappingContractChangeAdjustment, resolveSourceDerivedPartialPeriod } from '../../lib/billing/compute/contractInvoiceAdjustments';
import { buildPartialPeriodInvoiceDescription } from '../../lib/billing/partialPeriodInvoiceDescription';
import type { JSX } from 'react';
import { v4 as uuidv4, v5 as uuidv5 } from 'uuid';
import { PlusIcon } from 'lucide-react';
import { Alert, AlertDescription } from '@alga-psa/ui/components/Alert';
import { FormField } from '@alga-psa/ui/components/FormField';
import { formatCurrencyFromMinorUnits } from '@alga-psa/core';
import { useQuickAddClient } from '@alga-psa/ui/context';
import { useFormatters, useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { useRouter } from 'next/navigation';
import {
  getErrorMessage,
  isActionMessageError,
  isActionPermissionError,
} from '@alga-psa/ui/lib/errorHandling';

// Use a constant for environment check since process.env is not available
const IS_DEVELOPMENT = typeof window !== 'undefined' &&
  globalThis.window.location.hostname === 'localhost';

interface SelectOption {
  value: string;
  label: string;
}

/** The subset of a tenant tax rate the per-line tax treatment needs. */
interface TaxRateChoice {
  tax_rate_id: string;
  region_code: string;
  tax_percentage: number;
  name?: string | null;
  description?: string | null;
  is_active?: boolean;
}

interface ManualInvoicesProps {
  /**
   * The invoice's own client when the host already loaded it (draft adjustments). Otherwise
   * the client is looked up by id once an invoice or a picker selection supplies one.
   */
  client?: IClient | null;
  services: IService[];
  onGenerateSuccess: () => void;
  invoice?: InvoiceViewModel;
  invoiceableSalesOrders?: InvoiceableSalesOrderForBilling[];
  sourceSalesOrderId?: string | null;
  /**
   * `standard` keeps the manual-invoice generator. `draftAdjustments` renders
   * the same editor for an existing contract draft: invoice metadata is owned
   * by the details card, so it is hidden here and the generated rows are shown
   * read-only above the operator's manual additions.
   */
  variant?: 'standard' | 'draftAdjustments';
  /** Incremented by the host after external draft updates so line profiles re-fetch in place. */
  refreshKey?: number;
  /** Called after a successful save so the host can refresh authoritative data. */
  onSaved?: () => void | Promise<void>;
}

const isLegacyManualItemsUpdateError = (
  result: InvoiceManualItemsUpdateActionResult,
): result is Exclude<InvoiceManualItemsUpdateActionResult, InvoiceViewModel | ManualInvoiceFailure> => (
  isActionMessageError(result) || isActionPermissionError(result)
);

const loadBillingProfiles = (clientId: string) => getClientBillingProfilesForBilling(clientId);

const isManualInvoiceFailure = (result: unknown): result is ManualInvoiceFailure => (
  Boolean(result) &&
  typeof result === 'object' &&
  (result as Partial<ManualInvoiceFailure>).success === false &&
  typeof (result as Partial<ManualInvoiceFailure>).code === 'string'
);

// This is the primary state type for manual items within this component
// Reverted: Keep is_taxable, remove tax_rate_id
interface EditableInvoiceItem extends Omit<IInvoiceCharge, 'tenant' | 'created_at' | 'updated_at' | 'created_by' | 'updated_by' | 'tax_rate' | 'tax_amount' | 'net_amount' | 'total_price' | 'unit_price'> {
  rate: number; // Represents unit_price for editing (in cents)
  needs_price?: boolean;
  /** Chosen tax treatment for one-time lines; null/empty means non-taxable. */
  tax_rate_id?: string | null;
  is_taxable?: boolean; // Add is_taxable back to the interface
  isExisting?: boolean;
  isRemoved?: boolean;
  is_bundle_header?: boolean;
  adjustment_period_start?: string | null;
  adjustment_period_end?: string | null;
  /** Partial-period inputs and reason for one-time adjustment lines. */
  manual_line_metadata?: ManualLineMetadata | null;
}

const singleCanonicalPeriod = (item: IInvoiceCharge): { start: string; end: string } | null => {
  const dateOnly = (value: unknown) => value instanceof Date
    ? value.toISOString().slice(0, 10)
    : String(value).slice(0, 10);
  const periods = (item.recurring_detail_periods ?? [])
    .filter((period) => period.service_period_start && period.service_period_end)
    .map((period) => `${dateOnly(period.service_period_start)}:${dateOnly(period.service_period_end)}`);
  const unique = [...new Set(periods)];
  if (unique.length !== 1) return null;
  const [start, inclusiveEnd] = unique[0].split(':');
  if (!start || !inclusiveEnd) return null;
  return { start, end: Temporal.PlainDate.from(inclusiveEnd).add({ days: 1 }).toString() };
};

// An untouched default row (no description, amount or adjustment metadata,
// with only its default service selected) is a placeholder, not a financial line. Saving it would persist a
// meaningless zero charge on the invoice.
const isBlankManualItem = (item: EditableInvoiceItem, defaultServiceId?: string): boolean =>
  !item.isExisting
  && !item.isRemoved
  && !item.is_discount
  && (!item.service_id || item.service_id === defaultServiceId)
  && !item.manual_line_metadata
  && !(item.description ?? '').trim()
  && (item.rate ?? 0) === 0;

// Under tax delegation a new service line with no tax choice (undefined) is
// taxed by the accounting system. Record it as taxable so re-resolving the row
// does not turn the absent choice into an explicit Non-taxable, which the
// server would honour and export as untaxed.
const markDelegatedServiceLineTaxable = (
  merged: EditableInvoiceItem,
  edited: LineItemEditableItem,
  delegatesTax: boolean,
): EditableInvoiceItem => (
  delegatesTax
    && !merged.isExisting
    && !merged.is_discount
    && merged.service_id
    && edited.tax_rate_id === undefined
    ? { ...merged, is_taxable: true }
    : merged
);

/** Merge editable fields from a LineItem draft while keeping row identity and
 * lifecycle under the parent editor's ownership. */
const mergeLineItemDraft = (
  item: EditableInvoiceItem,
  draft: LineItemEditableItem,
  delegatesTax: boolean,
): EditableInvoiceItem => markDelegatedServiceLineTaxable({
  ...item,
  ...draft,
  item_id: item.item_id,
  isExisting: item.isExisting,
  isRemoved: item.isRemoved,
}, draft, delegatesTax);

// Base structure for a default item, ensuring required fields for EditableInvoiceItem are present
const baseDefaultItem: Omit<EditableInvoiceItem, 'invoice_id'> = {
  item_id: '', // Will be replaced by uuidv4() when used
  service_id: '',
  quantity: 1,
  description: '',
  rate: 0, // Represents unit_price in cents
  is_discount: false,
  is_manual: true,
  is_manual_credit: false,
  isExisting: false,
  isRemoved: false,
  is_taxable: false, // Default to non-taxable until a service with tax_rate_id is selected
  tax_rate_id: null,
  discount_type: undefined,
  discount_percentage: undefined,
  applies_to_item_id: undefined,
  applies_to_service_id: undefined,
  client_contract_id: undefined,
  contract_name: undefined,
  is_bundle_header: undefined as any,
  parent_item_id: undefined,
  manual_line_metadata: undefined,
  location_id: null,
  billing_profile_id: null,
};


const AutomatedItemsTable: React.FC<{
  items: Array<{
    service_name: string;
    total: number; // Should be total_price from IInvoiceCharge (in cents)
    description?: string;
    contractName?: string | null;
    servicePeriod?: string | null;
    isDiscount?: boolean;
    reason?: string | null;
  }>;
  currencyCode?: string;
}> = ({ items, currencyCode = 'USD' }) => {
  const { t } = useTranslation('msp/invoicing');
  const { locale } = useFormatters();
  console.log('[Render] Rendering automated items table:', {
    count: items.length,
    items: items.map(item => ({
      service: item.service_name,
      total: item.total
    }))
  });

  return (
    <div className="mb-block">
      <h3 className="text-sm font-medium mb-head">
        {t('manualInvoices.automatedItems.title', { defaultValue: 'Automated line items' })}
      </h3>
      <table className="w-full">
        <thead className="text-sm text-muted-foreground">
          <tr>
            <th className="text-left py-list-row">
              {t('manualInvoices.automatedItems.service', { defaultValue: 'Service' })}
            </th>
            <th className="text-left py-list-row">
              {t('manualInvoices.automatedItems.period', { defaultValue: 'Period' })}
            </th>
            <th className="text-right py-list-row">
              {t('manualInvoices.automatedItems.total', { defaultValue: 'Total' })}
            </th>
          </tr>
        </thead>
        <tbody className="text-sm">
          {items.map((item, i) => (
            <tr key={i} className="border-t align-top">
              <td className="py-list-row">
                <div className="text-[rgb(var(--color-text-900))]">{item.service_name}</div>
                {item.description && item.description !== item.service_name ? (
                  <div className="text-xs text-muted-foreground">{item.description}</div>
                ) : null}
                {item.reason ? (
                  <div className="text-xs text-muted-foreground">{item.reason}</div>
                ) : null}
              </td>
              <td className="py-list-row text-xs text-muted-foreground">
                {item.contractName ? <div>{item.contractName}</div> : null}
                {item.servicePeriod ? <div>{item.servicePeriod}</div> : null}
              </td>
              {/* Display total_price */}
              <td className={`text-right ${item.isDiscount ? 'text-[rgb(var(--color-text-600))]' : ''}`}>
                {formatCurrencyFromMinorUnits(item.total, locale, currencyCode)}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
};

function ErrorFallback({ error, resetErrorBoundary }: { error: Error; resetErrorBoundary: () => void }) {
  const { t } = useTranslation('msp/invoicing');

  return (
    <Alert variant="destructive" className="p-tile">
      <AlertDescription>
        <h2 className="text-lg font-semibold">
          {t('manualInvoices.errorFallback.title', { defaultValue: 'Something went wrong' })}:
        </h2>
        <p className="mt-head break-words text-sm">{error.message}</p>
        <Button
          id='try-again-button'
          onClick={resetErrorBoundary}
          className="mt-block"
          variant="secondary"
        >
          {t('manualInvoices.errorFallback.retry', { defaultValue: 'Try again' })}
        </Button>
      </AlertDescription>
    </Alert>
  );
}

const ManualInvoicesContent: React.FC<ManualInvoicesProps> = ({
  client: providedClient = null,
  services,
  onGenerateSuccess,
  invoice, // This is the initial invoice prop
  invoiceableSalesOrders = [],
  sourceSalesOrderId,
  variant = 'standard',
  refreshKey,
  onSaved,
}) => {
  const defaultManualServiceId = services.find(service => service.tenant && service.service_id === uuidv5(`${service.tenant}:manual-charge-service`, uuidv5.DNS))?.service_id;
  const isDraftAdjustments = variant === 'draftAdjustments';
  const { t } = useTranslation('msp/invoicing');
  const router = useRouter();
  // Every amount on this screen — including the partial-period description written onto
  // the invoice line — is in the currency's own minor units.
  const { locale } = useFormatters();
  const { renderQuickAddClient } = useQuickAddClient();
  const [selectedClient, setSelectedClient] = useState<string | null>(
    invoice?.client_id || null
  );
  const [selectedSalesOrderId, setSelectedSalesOrderId] = useState<string>('');
  // State to hold the full invoice data, initialized from prop but updated locally after fetch/changes
  const [currentInvoiceData, setCurrentInvoiceData] = useState<InvoiceViewModel | undefined>(invoice);
  // Currency, region and name of the client this invoice is for: the host-provided client when
  // it matches, otherwise a by-id lookup (the picker no longer carries a tenant client list).
  const activeClientId = currentInvoiceData?.client_id || invoice?.client_id || selectedClient;
  // Whether a null-rate service line is taxed by the connected accounting
  // system. Only an adapter that opts in (Xero) does so; for QuickBooks, CSV or
  // no connection such a line keeps the "Non-Taxable" label, matching the
  // charge the server persists.
  const [lineTaxContext, setLineTaxContext] = useState({
    clientDelegatesTax: false,
    accountingSystemTaxesUnratedLines: false,
  });
  useEffect(() => {
    let cancelled = false;
    const reset = { clientDelegatesTax: false, accountingSystemTaxesUnratedLines: false };
    if (!activeClientId) {
      setLineTaxContext(reset);
      return () => { cancelled = true; };
    }
    getDelegatedLineTaxContext(activeClientId)
      .then((result) => {
        if (!cancelled) {
          setLineTaxContext(result && 'accountingSystemTaxesUnratedLines' in result ? result : reset);
        }
      })
      .catch(() => {
        if (!cancelled) setLineTaxContext(reset);
      });
    return () => { cancelled = true; };
  }, [activeClientId]);
  const invoiceDelegatesTax =
    lineTaxContext.accountingSystemTaxesUnratedLines && (
      lineTaxContext.clientDelegatesTax ||
      (currentInvoiceData as { taxSource?: string } | undefined)?.taxSource === 'pending_external' ||
      (currentInvoiceData as { taxSource?: string } | undefined)?.taxSource === 'external'
    );
  const providedMatches = Boolean(providedClient && providedClient.client_id === activeClientId);
  const { client: lookedUpClient, prime: primeLookedUpClient } = useBillingClient(
    providedMatches ? null : activeClientId,
  );
  const activeClientData = providedMatches ? providedClient : lookedUpClient;
  // State specifically for the manual items being edited
  // Persisted rows become editable only after a coherent snapshot loads. A
  // list projection may be stale and must never become a write payload.
  const [items, setItems] = useState<EditableInvoiceItem[]>(() => [{
    ...baseDefaultItem,
    service_id: defaultManualServiceId,
    item_id: uuidv4(),
    invoice_id: invoice?.invoice_id || '',
  }]);
  // Expanded LineItem editors keep working state locally. Capture their latest
  // values in a ref so Save can synchronously snapshot them without collapsing
  // the row or relying on a just-scheduled React state update.
  const pendingLineItemDraftsRef = useRef(new Map<number, LineItemEditableItem>());
  const invoiceFormRef = useRef<HTMLFormElement>(null);
  const authenticationExpiredRef = useRef(false);
  const reauthenticationRetryRequestedRef = useRef(false);

  const [expandedItems, setExpandedItems] = useState<Set<number>>(new Set());
  const [isGenerating, setIsGenerating] = useState(false);
  const [exportWarnings, setExportWarnings] = useState<string[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [authenticationExpired, setAuthenticationExpired] = useState(false);
  const [readAuthenticationExpired, setReadAuthenticationExpired] = useState(false);
  const [attributionAuthenticationExpired, setAttributionAuthenticationExpired] = useState(false);
  const [readRetry, setReadRetry] = useState(0);
  const initialInvoiceReadRetryRef = useRef(0);
  const lastRefreshKeyRef = useRef(refreshKey);
  const lastInvoiceReadIdRef = useRef<string | null>(null);
  // A list row is a provisional baseline until the authoritative editor read
  // succeeds. Once established, recovery reads must not rebase concurrent edits.
  const invoiceReadBaselineEstablishedRef = useRef(false);
  // Stable per-unsaved-edit idempotency key: a retried save reuses it, so the
  // server returns the already-applied result instead of appending twice.
  const pendingOperationIdRef = useRef<string>(uuidv4());
  const [partialPeriodOpen, setPartialPeriodOpen] = useState(false);
  const [partialDirection, setPartialDirection] = useState<'increase' | 'decrease'>('increase');
  const [partialUnits, setPartialUnits] = useState('');
  const [partialSourceId, setPartialSourceId] = useState('');
  const [partialEffectiveDate, setPartialEffectiveDate] = useState('');
  const [partialDescription, setPartialDescription] = useState('');
  const [partialReason, setPartialReason] = useState('');
  const [partialError, setPartialError] = useState<string | null>(null);
  // Attribution controls for operator-created one-time charges on a contract
  // draft: the client's locations and billing profiles, resolved once per
  // client. The standard manual-invoice generator leaves these undefined.
  const [locationOptions, setLocationOptions] = useState<SelectOption[]>([]);
  const [billingProfileOptions, setBillingProfileOptions] = useState<SelectOption[]>([]);
  const lastAttributionClientIdRef = useRef<string | null>(null);
  // Tenant tax rates for the per-line tax treatment control. Loaded once; an
  // empty list simply hides the control rather than defaulting a line to a
  // taxability the operator did not choose.
  const [taxRates, setTaxRates] = useState<TaxRateChoice[]>([]);
  const [filterState, setFilterState] = useState<'all' | 'active' | 'inactive'>('active');
  const [clientTypeFilter, setClientTypeFilter] = useState<'all' | 'company' | 'individual'>('all');
  const [loading, setLoading] = useState(false);
  const [isPrepayment, setIsPrepayment] = useState(false);
  const [expirationDate, setExpirationDate] = useState<string>('');
  const [isQuickAddClientOpen, setIsQuickAddClientOpen] = useState(false);
  const [hasSelectedClientBillingEmail, setHasSelectedClientBillingEmail] = useState<boolean | null>(null);
  // Which of the client's billing profiles this invoice bills. A client with a
  // single profile never sees the control (D6) and stays NULL — the write path
  // already resolves an unattributed invoice to the client default, so the
  // unsegmented path is byte-identical to before rather than newly stamped.
  const [termId, setTermId] = useState<string | null>(null);
  const [manualDueDate, setManualDueDate] = useState('');
  useEffect(() => { setTermId(null); setManualDueDate(''); }, [selectedClient]);
  const [selectedBillingProfileId, setSelectedBillingProfileId] = useState<string | null>(null);
  const {
    profiles: billingProfiles,
    isSegmented: isBillingProfileSegmented,
    defaultProfile: defaultBillingProfile,
  } = useClientBillingProfiles(
    currentInvoiceData || invoice ? null : selectedClient,
    loadBillingProfiles,
  );
  const translateManualInvoiceError = (result: ManualInvoiceFailure): string => (
    translateManualInvoiceFailure(t, result)
  );
  const translateLegacyManualInvoiceError = (message: string, mode: 'update' | 'generate'): string => {
    if (message === 'Invoice number must be unique') {
      return t('manualInvoices.errors.invoiceNumberUnique', {
        defaultValue: 'This invoice number is already in use.',
      });
    }

    if (message.includes('No active tax rate')) {
      return t('manualInvoices.errors.noTaxRateConfigured', {
        defaultValue: 'No tax rate configured for the region.',
      });
    }

    if (message.includes('Service not found')) {
      return t('manualInvoices.errors.serviceNotFound', {
        defaultValue: 'Selected service not found.',
      });
    }

    if (message.includes('Cannot modify')) {
      return t('manualInvoices.errors.cannotModify', {
        defaultValue: 'Invoice cannot be modified (paid/cancelled).',
      });
    }

    if (message === 'Error loading invoice items') {
      return t('manualInvoices.errors.loadItems', {
        defaultValue: 'Error loading invoice items',
      });
    }

    if (message === 'An error occurred while refreshing invoice data.') {
      return t('manualInvoices.errors.refresh', {
        defaultValue: 'An error occurred while refreshing invoice data.',
      });
    }

    return t(`manualInvoices.errors.${mode === 'update' ? 'updateFailed' : 'generateFailed'}`, {
      defaultValue: message,
    });
  };

  // Pre-select the client's default profile — the operator picks another only
  // when this invoice belongs to a different segment. Only a segmented client
  // gets a pick at all: with one profile there is nothing to choose and
  // stamping it would change what an ordinary client's invoice records.
  useEffect(() => {
    setSelectedBillingProfileId((current) => {
      if (!isBillingProfileSegmented) return null;
      return current && billingProfiles.some((profile) => profile.billing_profile_id === current)
        ? current
        : defaultBillingProfile?.billing_profile_id ?? null;
    });
  }, [billingProfiles, defaultBillingProfile, isBillingProfileSegmented]);

  useEffect(() => {
    if (sourceSalesOrderId && invoiceableSalesOrders.some((so) => so.so_id === sourceSalesOrderId)) {
      setSelectedSalesOrderId(sourceSalesOrderId);
    }
  }, [invoiceableSalesOrders, sourceSalesOrderId]);

  const selectedSalesOrder = useMemo(
    () => invoiceableSalesOrders.find((so) => so.so_id === selectedSalesOrderId) ?? null,
    [invoiceableSalesOrders, selectedSalesOrderId],
  );

  useEffect(() => {
    if (selectedSalesOrder) {
      setSelectedClient(selectedSalesOrder.client_id);
    }
  }, [selectedSalesOrder]);

  useEffect(() => {
    if (currentInvoiceData || selectedSalesOrder || !selectedClient) {
      setHasSelectedClientBillingEmail(null);
      return;
    }

    let active = true;
    setHasSelectedClientBillingEmail(null);
    void getClientBillingEmailStatus(selectedClient, selectedBillingProfileId)
      .then(({ hasBillingEmail }) => {
        if (active) {
          setHasSelectedClientBillingEmail(hasBillingEmail);
        }
      })
      .catch((statusError: unknown) => {
        if (IS_DEVELOPMENT) {
          console.error('Unable to check client billing email status:', statusError);
        }
      });

    return () => {
      active = false;
    };
  }, [currentInvoiceData, selectedClient, selectedBillingProfileId, selectedSalesOrder]);

  const salesOrderOptions = useMemo(
    () =>
      invoiceableSalesOrders.map((so) => ({
        value: so.so_id,
        label: [
          so.so_number,
          so.client_name ?? so.client_id,
          formatCurrencyFromMinorUnits(so.billable_amount, locale, so.currency_code || 'USD'),
        ].join(' · '),
      })),
    [invoiceableSalesOrders, locale],
  );
  const hasSalesOrderSource = !currentInvoiceData && Boolean(selectedSalesOrder);

  // Effect to fetch items when the invoice prop initially changes
  useEffect(() => {
    let active = true;
    const fetchItems = async () => {
      // Use the invoice prop ID for the initial fetch trigger
      const invoiceIdToFetch = invoice?.invoice_id;
      if (invoiceIdToFetch) {
        if (lastInvoiceReadIdRef.current !== invoiceIdToFetch) {
          lastInvoiceReadIdRef.current = invoiceIdToFetch;
          invoiceReadBaselineEstablishedRef.current = false;
          initialInvoiceReadRetryRef.current = readRetry;
          lastRefreshKeyRef.current = refreshKey;
          setReadAuthenticationExpired(false);
          // Switch the editor identity immediately, before any asynchronous
          // fetch can finish. This prevents a late response from the previous
          // selection from being displayed or submitted against the new one.
          setCurrentInvoiceData(invoice);
          pendingLineItemDraftsRef.current.clear();
          setExpandedItems(new Set());
          setItems([{ ...baseDefaultItem, service_id: defaultManualServiceId, item_id: uuidv4(), invoice_id: invoiceIdToFetch }]);
        } else if (refreshKey !== lastRefreshKeyRef.current) {
          lastRefreshKeyRef.current = refreshKey;
          initialInvoiceReadRetryRef.current = readRetry;
        }
        // Recovery requests check access, not the operator's draft. Keep this
        // decision independent of which concurrent read succeeds or fails first.
        const preserveDraft = readRetry !== initialInvoiceReadRetryRef.current;
        try {
          console.log('[Effect] Fetching items for:', invoiceIdToFetch);
          setLoading(true);
          setReadAuthenticationExpired(false);
          // Read the invoice header and its charges together. The list row can
          // be stale after a prior save, so pairing its revision with a fresh
          // line-only read can reject the next legitimate edit as stale.
          const fetchedSnapshot = await getInvoiceAdjustmentSnapshot(invoiceIdToFetch);
          if (!active) return;
          if (isAuthenticationFailure(fetchedSnapshot)) {
            setReadAuthenticationExpired(true);
            return;
          }
          if (isActionMessageError(fetchedSnapshot) || isActionPermissionError(fetchedSnapshot)) {
            setError(getErrorMessage(fetchedSnapshot));
            return;
          }
          if (!fetchedSnapshot) {
            setError(t('manualInvoices.errors.loadItems', { defaultValue: 'Error loading invoice items' }));
            return;
          }
          const fetchedInvoice = fetchedSnapshot as unknown as InvoiceViewModel;
          const fetchedItems = fetchedInvoice.invoice_charges ?? [];
          // Once rows have been exposed for editing, their revision stays
          // fixed across recovery so a concurrent writer still causes conflict.
          if (preserveDraft && invoiceReadBaselineEstablishedRef.current) {
            setReadAuthenticationExpired(false);
            return;
          }
          invoiceReadBaselineEstablishedRef.current = true;
          const LEGACY_HEADER_KEY = ('is_bundle_header') as keyof any;
          const normalizeHeaderAlias = (it: any) => ({
            ...it,
            is_bundle_header: it?.is_bundle_header ?? (it as any)[LEGACY_HEADER_KEY]
          });
          console.log('[Effect] Fetched items:', fetchedItems.length);

          // Update local state with fetched items
          setCurrentInvoiceData(prevData => {
            const baseData = prevData || invoice;
            return baseData ? { ...baseData, ...fetchedInvoice, invoice_charges: fetchedItems } : undefined;
          });
          console.log('[Effect] Updated currentInvoiceData state with fetched items');

          // Also update the manual items state based on the fetched data
          const manualItemsFromFetch = fetchedItems.filter(item => item.is_manual);
          console.log('[Effect] Setting manual items state from fetch:', manualItemsFromFetch.length);
          const mappedManualItems = manualItemsFromFetch.map((item): EditableInvoiceItem => {
            const i = normalizeHeaderAlias(item as any);
            return {
              item_id: item.item_id,
              invoice_id: item.invoice_id,
              service_id: item.service_id || '',
              quantity: item.quantity,
              description: item.description,
              rate: item.unit_price,
              is_discount: !!item.is_discount,
              discount_type: item.is_discount ? (item.discount_type || 'fixed' as DiscountType) : undefined,
              discount_percentage: item.discount_percentage,
              applies_to_item_id: item.applies_to_item_id,
              applies_to_service_id: item.applies_to_service_id,
              client_contract_id: item.client_contract_id,
              contract_name: item.contract_name,
              is_bundle_header: (i as any).is_bundle_header,
              parent_item_id: item.parent_item_id,
              is_manual: true,
              is_taxable: item.is_taxable,
              tax_treatment: item.tax_treatment ?? null,
              tax_region: item.tax_region ?? undefined,
              manual_line_metadata: (item as IInvoiceCharge).manual_line_metadata ?? null,
              location_id: item.location_id ?? null,
              billing_profile_id: item.billing_profile_id ?? null,
              service_period_start: item.service_period_start ?? null,
              service_period_end: item.service_period_end ?? null,
              adjustment_period_start: (item as any).adjustment_period_start ?? null,
              adjustment_period_end: (item as any).adjustment_period_end ?? null,
              is_manual_credit: item.is_manual_credit ?? false,
              isExisting: true,
              isRemoved: false,
            };
          });
          if (preserveDraft) {
            // Before the first snapshot only new local rows are editable.
            // Append persisted rows so expanded draft indices and local row
            // identities stay stable, including invalid and collapsed drafts.
            setItems((pendingItems) => [...pendingItems, ...mappedManualItems]);
          } else {
            setItems(mappedManualItems.length > 0 ? mappedManualItems : [{
              ...baseDefaultItem,
              service_id: defaultManualServiceId,
              item_id: uuidv4(),
              invoice_id: invoiceIdToFetch,
            }]);
          }

        } catch (error) {
          if (!active) return;
          if (isAuthenticationFailure(error)) {
            setReadAuthenticationExpired(true);
            return;
          }
          console.error('Error loading invoice items:', error);
          setError(t('manualInvoices.errors.loadItems', {
            defaultValue: 'Error loading invoice items',
          }));
        } finally {
          if (active) setLoading(false);
        }
      } else {
        // Reset local state if invoice prop becomes null/undefined
        lastInvoiceReadIdRef.current = null;
        setReadAuthenticationExpired(false);
        setCurrentInvoiceData(undefined);
        // Ensure the default item gets a unique ID when resetting
        setItems([{
          ...baseDefaultItem,
          service_id: defaultManualServiceId,
          item_id: uuidv4(), // Add ID here
          invoice_id: ''
        }]);
      }
    };

    fetchItems();
    return () => { active = false; };
    // Keep unsaved row state when the parent refreshes the same invoice object,
    // while allowing an explicit refreshKey bump (e.g. header profile save) to
    // re-fetch updated line profiles in place.
  }, [invoice?.invoice_id, readRetry, refreshKey]);

  // Attribution options for the draft-adjustment editor. Loaded only for an
  // existing contract draft, where the client is fixed and the operator needs
  // to choose a location/billing profile for each one-time charge.
  const attributionClientId = isDraftAdjustments
    ? (currentInvoiceData?.client_id || invoice?.client_id || null)
    : null;
  useEffect(() => {
    if (!attributionClientId) {
      setLocationOptions([]);
      setBillingProfileOptions([]);
      setAttributionAuthenticationExpired(false);
      lastAttributionClientIdRef.current = null;
      return;
    }
    const attributionIdentity = `${invoice?.invoice_id ?? ''}:${attributionClientId}`;
    if (lastAttributionClientIdRef.current !== attributionIdentity) {
      lastAttributionClientIdRef.current = attributionIdentity;
      setLocationOptions([]);
      setBillingProfileOptions([]);
      setAttributionAuthenticationExpired(false);
    }
    let cancelled = false;
    const loadAttributionOptions = async () => {
      try {
        const [locationsResult, profilesResult] = await Promise.all([
          getActiveClientLocationsForBillingRecoverable(attributionClientId),
          getClientBillingProfilesForBilling(attributionClientId),
        ]);
        if (cancelled) return;
        if (isAuthenticationFailure(locationsResult) || isAuthenticationFailure(profilesResult)) {
          setAttributionAuthenticationExpired(true);
          return;
        }
        if (isActionMessageError(locationsResult) || isActionPermissionError(locationsResult)) {
          setAttributionAuthenticationExpired(false);
          setError(getErrorMessage(locationsResult));
          return;
        }
        if (isActionMessageError(profilesResult) || isActionPermissionError(profilesResult)) {
          setAttributionAuthenticationExpired(false);
          setError(getErrorMessage(profilesResult));
          return;
        }
        if (Array.isArray(locationsResult)) {
          setAttributionAuthenticationExpired(false);
          setLocationOptions(locationsResult.map((location) => ({
            value: location.location_id,
            label: location.location_name || location.address_line1 || location.location_id,
          })));
        }
        if (Array.isArray(profilesResult)) {
          setBillingProfileOptions(profilesResult.map((profile) => ({
            value: profile.billing_profile_id,
            label: profile.name,
          })));
        }
      } catch (error) {
        if (!cancelled) {
          if (isAuthenticationFailure(error)) {
            setAttributionAuthenticationExpired(true);
          } else {
            setAttributionAuthenticationExpired(false);
            setError(t('manualInvoices.errors.loadItems', {
              defaultValue: 'Error loading invoice items',
            }));
          }
        }
      }
    };
    void loadAttributionOptions();
    return () => {
      cancelled = true;
    };
  }, [attributionClientId, invoice?.invoice_id, readRetry]);

  // Tax treatments are tenant-wide, so they are loaded once. Only the
  // draft-adjustment editor exposes the control; the manual generator keeps its
  // legacy behavior by leaving taxRateOptions undefined.
  useEffect(() => {
    if (!isDraftAdjustments) return;
    let cancelled = false;
    const loadTaxRates = async () => {
      try {
        const result = await getTaxRates();
        if (cancelled) return;
        if (isActionMessageError(result) || isActionPermissionError(result)) {
          console.warn('[ManualInvoices] Tax rates unavailable for the tax treatment control');
          return;
        }
        setTaxRates((result as TaxRateChoice[]) ?? []);
      } catch (error) {
        if (!cancelled) {
          console.warn('[ManualInvoices] Failed to load tax rates', error);
        }
      }
    };
    void loadTaxRates();
    return () => {
      cancelled = true;
    };
  }, [isDraftAdjustments]);

  const handleAddItem = (isDiscount: boolean = false) => {
    const newItem: EditableInvoiceItem = {
      ...baseDefaultItem,
      invoice_id: currentInvoiceData?.invoice_id || '',
      item_id: uuidv4(), // Generate ID for the new item
      service_id: !isDiscount ? defaultManualServiceId : undefined,
      is_discount: isDiscount,
      discount_type: isDiscount ? ('fixed' as DiscountType) : undefined,
      rate: 0,
      quantity: 1,
      description: isDiscount ? 'Discount' : '',
      isExisting: false, // Mark as new
    };
    const newItems = [...items, newItem];
    setItems(newItems);
    setExpandedItems(new Set([newItems.length - 1]));
  };

  const resetPartialPeriodForm = () => {
    setPartialDirection('increase');
    setPartialUnits('');
    setPartialSourceId('');
    setPartialEffectiveDate('');
    setPartialDescription('');
    setPartialReason('');
    setPartialError(null);
  };

  const handleAddPartialPeriodCharge = () => {
    const units = Number(partialUnits);
    const source = currentInvoiceData?.invoice_charges.find((item) => item.item_id === partialSourceId);
    const sourcePeriod = source ? singleCanonicalPeriod(source) : null;
    if (!source?.service_id || !sourcePeriod) {
      setPartialError(t('manualInvoices.partialPeriod.errors.source', { defaultValue: 'Choose a billed service with an unambiguous service period.' }));
      return;
    }
    const overlap = Boolean(source.contract_line_id && partialEffectiveDate && hasOverlappingContractChangeAdjustment({
      contractLineId: source.contract_line_id,
      effectiveDate: partialEffectiveDate,
      periodEnd: sourcePeriod.end,
      adjustments: currentInvoiceData?.invoice_charges ?? [],
    }));
    if (overlap && !window.confirm(t('manualInvoices.partialPeriod.overlapConfirm', {
      defaultValue: 'An automatic contract change adjustment already overlaps this period. Add this separate manual adjustment anyway?',
    }))) return;
    if (!Number.isFinite(units) || units <= 0) {
      setPartialError(t('manualInvoices.partialPeriod.errors.units', { defaultValue: 'Units must be greater than zero.' }));
      return;
    }
    try {
      if (!partialEffectiveDate) throw new Error('Choose an effective date.');
      const unitPrice = Math.abs(Number(source.unit_price));
      const calculation = resolveSourceDerivedPartialPeriod({
        units,
        unitPrice,
        effectiveDate: partialEffectiveDate,
        servicePeriodStart: sourcePeriod.start,
        servicePeriodEnd: sourcePeriod.end,
        direction: partialDirection,
      });
      const periodStart = sourcePeriod.start;
      const periodEnd = sourcePeriod.end;
      const sourceMetadata = source.manual_line_metadata as ManualLineMetadata | null | undefined;
      const hasStoredTaxChoice = Boolean(sourceMetadata && Object.prototype.hasOwnProperty.call(sourceMetadata, 'tax_rate_id'));
      const sourceServiceTaxRateId = services.find((service) => service.service_id === source.service_id)?.tax_rate_id ?? null;
      const inheritedTaxRateId = hasStoredTaxChoice
        ? (sourceMetadata?.tax_rate_id as string | null)
        : source.is_taxable === false
          ? null
          : taxRateByRegion.get(source.tax_region ?? '') ?? sourceServiceTaxRateId ?? undefined;
      // A decrease is the same proration reversed: it is a signed credit, not a
      // separate calculator. It persists as a negative non-discount rate, which
      // the manual writer already treats as a credit.
      const defaultDescription = buildPartialPeriodInvoiceDescription({
        sourceDescription: source.description || source.service_name || t('manualInvoices.partialPeriod.sourceDescriptionFallback', { defaultValue: 'Service adjustment' }),
        direction: partialDirection,
        units,
        start: partialEffectiveDate,
        exclusiveEnd: periodEnd,
        unitPrice,
        coveredDays: calculation.coveredDays,
        fullPeriodDays: calculation.fullPeriodDays,
        currencyCode,
        formatCurrency: (minorUnits, code) => formatCurrencyFromMinorUnits(minorUnits, locale, code),
        describe: (direction, values) => t(`manualInvoices.partialPeriod.invoiceDescription.${direction}`, {
          ...values,
          defaultValue: direction === 'increase'
            ? '{{description}} — additional {{units}} {{unitLabel}}, {{period}} — {{calculation}}'
            : '{{description}} — credit for {{units}} fewer {{unitLabel}}, {{period}} — {{calculation}}',
        }),
      });
      const newItem: EditableInvoiceItem = {
        ...baseDefaultItem,
        invoice_id: currentInvoiceData?.invoice_id || '',
        item_id: uuidv4(),
        service_id: source.service_id,
        client_contract_id: source.client_contract_id,
        contract_line_id: source.contract_line_id,
        location_id: source.location_id ?? null,
        billing_profile_id: source.billing_profile_id ?? null,
        is_discount: false,
        // The evaluator rounds the prorated per-unit minor-unit rate first,
        // then rounds quantity × stored rate. This keeps row display, totals,
        // reload and export consistent even for fractional-cent proration.
        rate: calculation.unitPrice,
        quantity: units,
        description: partialDescription.trim() || defaultDescription,
        isExisting: false,
        is_taxable: source.is_taxable ?? false,
        tax_rate_id: inheritedTaxRateId,
        tax_region: source.tax_region,
        adjustment_period_start: partialEffectiveDate,
        adjustment_period_end: sourcePeriod.end,
        manual_line_metadata: {
          partialPeriod: { version: 1, source_kind: 'invoice_charge', source_item_id: source.item_id, contract_line_id: source.contract_line_id ?? null, direction: partialDirection, effective_date: partialEffectiveDate, source_period_start: periodStart, source_period_end: periodEnd, units, source_unit_price_minor: unitPrice, covered_days: calculation.coveredDays, full_period_days: calculation.fullPeriodDays, resolved_amount_minor: calculation.amount },
          reason: partialReason.trim() || undefined,
          ...(overlap ? { confirmed_overlap_item_ids: currentInvoiceData?.invoice_charges.filter((row) => row.adjustment_source_kind === 'contract_change' && row.contract_line_id === source.contract_line_id).map((row) => row.item_id) } : {}),
        },
      };
      const newItems = [...items, newItem];
      setItems(newItems);
      setExpandedItems(new Set([newItems.length - 1]));
      setPartialPeriodOpen(false);
      resetPartialPeriodForm();
    } catch (error) {
      setPartialError(error instanceof Error
        ? error.message
        : t('manualInvoices.partialPeriod.errors.invalid', { defaultValue: 'Enter a valid partial period.' }));
    }
  };

  const handleRemoveItem = (index: number) => {
    console.log('Removing/restoring item:', { index, item: items[index] });
    const newItems = [...items];
    if (newItems[index].isExisting) {
      const draft = pendingLineItemDraftsRef.current.get(index);
      const nextItem = draft ? mergeLineItemDraft(newItems[index], draft, invoiceDelegatesTax) : newItems[index];
      nextItem.isRemoved = !newItems[index].isRemoved;
      newItems[index] = nextItem;
      if (draft) {
        pendingLineItemDraftsRef.current.set(index, { ...draft, isRemoved: nextItem.isRemoved });
      }
      setItems(newItems);
    } else {
      const drafts = pendingLineItemDraftsRef.current;
      const shiftedDrafts = new Map<number, LineItemEditableItem>();
      drafts.forEach((draft, draftIndex) => {
        if (draftIndex < index) shiftedDrafts.set(draftIndex, draft);
        else if (draftIndex > index) shiftedDrafts.set(draftIndex - 1, draft);
      });
      pendingLineItemDraftsRef.current = shiftedDrafts;
      newItems.splice(index, 1);
      setItems(newItems);
      const newExpanded = new Set(expandedItems);
      newExpanded.delete(index);
      const adjustedExpanded = new Set<number>();
      newExpanded.forEach(i => {
        if (i < index) adjustedExpanded.add(i);
        else if (i > index) adjustedExpanded.add(i - 1);
      });
      setExpandedItems(adjustedExpanded);
    }
  };

  // Handles changes from the LineItem component OR the invoice number input
  const handleItemChange = (index: number, field: keyof LineItemEditableItem | 'invoice_number', value: string | number | boolean | undefined) => {
    console.log('Changing item/invoice:', { index, field, value });

    if (field === 'invoice_number') {
      setCurrentInvoiceData(prevData => prevData ? { ...prevData, invoice_number: value as string } : undefined);
      return;
    }

    // Handle changes to items array from LineItem's onChange
    const newItems = [...items];
    if (index < 0 || index >= newItems.length) return;

    // Merge the changed fields from LineItemEditableItem into our full EditableInvoiceItem
    // Ensure the field exists on EditableInvoiceItem before assigning
    const fieldName = field as keyof EditableInvoiceItem;
    if (fieldName in newItems[index]) {
        // Create a new object for the updated item
        const updatedItem: EditableInvoiceItem = {
            ...newItems[index],
            [fieldName]: value,
        };

        // Add specific logic if needed based on the field changed
        if (fieldName === 'is_discount') {
            if (value === false) {
                updatedItem.discount_type = undefined;
                updatedItem.discount_percentage = undefined;
                updatedItem.applies_to_item_id = undefined;
            } else if (value === true && !updatedItem.discount_type) {
                updatedItem.discount_type = 'fixed'; // Default to fixed if switching on
            }
        } else if (fieldName === 'discount_type') {
            if (value === 'percentage') {
                updatedItem.rate = 0; // Rate is not directly used for percentage discounts in editor
            } else if (value === 'fixed') {
                updatedItem.discount_percentage = undefined; // Clear percentage if switching to fixed
            }
        }

        newItems[index] = updatedItem;
        setItems(newItems);
    } else {
        console.warn(`Attempted to change unhandled field '${String(field)}' on EditableInvoiceItem`);
    }
  };


  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (authenticationExpiredRef.current) {
      if (!reauthenticationRetryRequestedRef.current) return;
      reauthenticationRetryRequestedRef.current = false;
      authenticationExpiredRef.current = false;
      setAuthenticationExpired(false);
    }
    const itemsForSubmit = items.map((item, index) => {
      const draft = pendingLineItemDraftsRef.current.get(index);
      return draft ? mergeLineItemDraft(item, draft, invoiceDelegatesTax) : item;
    });
    const invalidQuantityItem = itemsForSubmit.find((item) =>
      !item.isRemoved
      && !isBlankManualItem(item, defaultManualServiceId)
      && (Number.isFinite(Number(item.quantity)) === false || Number(item.quantity) <= 0),
    );
    if (invalidQuantityItem) {
      setError(t('manualInvoices.errors.INVALID_QUANTITY', {
        defaultValue: 'Quantity must be greater than zero.',
      }));
      return;
    }
    if (itemsForSubmit.some((item) => !item.isRemoved && !item.is_discount && item.needs_price)) {
      setError(t('manualInvoices.errors.priceRequired', {
        defaultValue: 'This item has no catalog price. Enter a rate before saving.',
      }));
      return;
    }
    if (!currentInvoiceData && selectedClient === null && !selectedSalesOrder) {
      setError(t('manualInvoices.errors.selectClient', {
        defaultValue: 'Please select a client',
      }));
      return;
    }

    setIsGenerating(true);
    setError(null);
    setExportWarnings([]);
    if (currentInvoiceData?.invoice_id) {
      try {
        const warnings = await getInvoiceAdjustmentExportWarnings(currentInvoiceData.invoice_id, itemsForSubmit.filter(item => !item.isRemoved && !isBlankManualItem(item, defaultManualServiceId)));
        setExportWarnings(warnings.map(warning => t(
          warning.code === 'discount' ? 'manualInvoices.exportWarnings.discount' : 'manualInvoices.exportWarnings.service',
          { adapter: warning.adapter, description: warning.description, defaultValue: warning.code === 'discount'
            ? '{{adapter}}: configure the discount mapping before exporting {{description}}.'
            : '{{adapter}}: assign a mapped service to {{description}} before exporting.' },
        )));
      } catch {
        setExportWarnings([t('manualInvoices.exportWarnings.unavailable', { defaultValue: 'Accounting readiness could not be checked. Check mappings before exporting.' })]);
      }
    }

    let saveCommitted = false;
    try {
      if (!currentInvoiceData && selectedSalesOrderId && !selectedSalesOrder) {
        setError(t('manualInvoices.errors.salesOrderNotInvoiceable', {
          defaultValue: 'That sales order is no longer available to invoice.',
        }));
        return;
      }

      if (!currentInvoiceData && selectedSalesOrder) {
        const result = await generateInvoiceForSalesOrder(selectedSalesOrderId);

        if (!result.success) {
          setError(result.error || t('manualInvoices.errors.salesOrderGenerateFailed', {
            defaultValue: 'Could not generate the sales order invoice.',
          }));
          return;
        }

        if (result.invoiced <= 0) {
          setError(t('manualInvoices.errors.salesOrderNothingToInvoice', {
            defaultValue: 'Nothing remains to invoice for this sales order.',
          }));
          return;
        }

        onGenerateSuccess();
        if (result.invoiceId) {
          router.push(`/msp/billing?tab=invoicing&subtab=drafts&invoiceId=${result.invoiceId}`);
        }
        return;
      }

      // Updating an existing invoice
      if (currentInvoiceData) {
        console.log('[Submit] Updating invoice items:', {
            invoiceId: currentInvoiceData.invoice_id,
            newCount: itemsForSubmit.filter(i => !i.isExisting && !i.isRemoved).length,
            updatedCount: itemsForSubmit.filter(i => i.isExisting && !i.isRemoved).length,
            removedCount: itemsForSubmit.filter(i => i.isRemoved).length
        });

        const newItemsToSave = itemsForSubmit.filter(item => !item.isExisting && !item.isRemoved && !isBlankManualItem(item, defaultManualServiceId));
        const updatedItemsToSave = itemsForSubmit.filter(item => item.isExisting && !item.isRemoved && item.item_id);
        const removedItemIds = itemsForSubmit
          .filter(item => item.isExisting && item.isRemoved && item.item_id)
          .map(item => item.item_id!); // item_id is guaranteed here by filter

        // Carries the operator's tax-treatment choice alongside the partial-period
        // inputs. The charge has no tax_rate_id column, so this echo is what lets
        // a reload restore the exact rate (the charge's tax_region alone cannot
        // disambiguate two rates that share a region). The server still resolves
        // and validates tax_rate_id into tax_region/is_taxable independently.
        const withTaxTreatmentMetadata = (
          item: EditableInvoiceItem,
        ): ManualLineMetadata | null => {
          const next: Record<string, unknown> = { ...(item.manual_line_metadata ?? {}) };
          const partial = next.partialPeriod as ManualLineMetadata['partialPeriod'] | undefined;
          if (partial) {
            next.partialPeriod = {
              ...partial,
              units: Number(item.quantity),
              direction: Number(item.rate) < 0 ? 'decrease' : 'increase',
              resolved_amount_minor: Math.round(Number(item.quantity) * Number(item.rate)),
            };
          }
          if (item.tax_rate_id) {
            next.tax_rate_id = item.tax_rate_id;
          } else {
            delete next.tax_rate_id;
          }
          return Object.keys(next).length > 0 ? (next as ManualLineMetadata) : null;
        };

        // The selected tax treatment is authoritative for the persisted charge:
        // a chosen rate is taxable, and an explicit Non-taxable (null) stays
        // non-taxable even when the linked catalog service is taxable. Only an
        // absent choice (undefined) falls back to the item's existing flag, so a
        // legacy caller that never saw the control keeps its prior behavior.
        const resolvePayloadTaxable = (item: EditableInvoiceItem): boolean | undefined => {
          if (item.is_discount) return false;
          if (item.tax_rate_id === undefined) return item.is_taxable;
          return Boolean(item.tax_rate_id);
        };

        // Map EditableInvoiceItem to IInvoiceCharge for newItems. `tax_rate_id`
        // is an authoring override (there is no such column); the server turns it
        // into the charge's tax_region/is_taxable.
        const mapToNewItemSaveFormat = (
          item: EditableInvoiceItem,
        ): IInvoiceCharge & { tax_rate_id?: string | null } => ({
          item_id: item.item_id || uuidv4(), // Ensure ID exists
          invoice_id: item.invoice_id,
          tenant: '', // Backend handles tenant
          service_id: item.service_id || undefined,
          description: item.description,
          quantity: item.quantity,
          unit_price: item.rate,
          total_price: 0, // Calculated backend
          tax_amount: 0, // Calculated backend
          net_amount: 0, // Calculated backend
          is_manual: true,
          is_taxable: resolvePayloadTaxable(item), // Include is_taxable property
          tax_rate_id: item.tax_rate_id,
          is_discount: item.is_discount,
          discount_type: item.discount_type,
          discount_percentage: item.discount_percentage,
          applies_to_item_id: item.applies_to_item_id,
          // Include other potentially relevant fields from IInvoiceCharge if needed by backend logic
          applies_to_service_id: item.applies_to_service_id,
          client_contract_id: item.client_contract_id,
          contract_name: item.contract_name,
          is_bundle_header: item.is_bundle_header as any,
          parent_item_id: item.parent_item_id,
          rate: item.rate, // Add the missing rate property
          manual_line_metadata: withTaxTreatmentMetadata(item),
          location_id: item.location_id ?? null,
          billing_profile_id: item.billing_profile_id ?? null,
          adjustment_period_start: item.adjustment_period_start ?? item.service_period_start ?? null,
          adjustment_period_end: item.adjustment_period_end ?? item.service_period_end ?? null,
          // Omit audit fields
        });

        // Map EditableInvoiceItem to ManualInvoiceUpdate for updatedItems
        const mapToUpdateSaveFormat = (item: EditableInvoiceItem): ManualInvoiceUpdate => ({
          item_id: item.item_id!, // item_id is required
          service_id: item.service_id || undefined,
          description: item.description,
          quantity: item.quantity,
          rate: item.rate, // Pass the rate (unit_price in cents)
          is_discount: item.is_discount,
          discount_type: item.discount_type,
          discount_percentage: item.discount_percentage,
          applies_to_item_id: item.applies_to_item_id,
          is_taxable: resolvePayloadTaxable(item),
          tax_rate_id: item.tax_rate_id,
          manual_line_metadata: withTaxTreatmentMetadata(item),
          location_id: item.location_id ?? null,
          billing_profile_id: item.billing_profile_id ?? null,
          client_contract_id: item.client_contract_id ?? null,
          adjustment_period_start: item.adjustment_period_start ?? item.service_period_start ?? null,
          adjustment_period_end: item.adjustment_period_end ?? item.service_period_end ?? null,
        });

        const changes = {
          invoice_number: currentInvoiceData.invoice_number,
          newItems: newItemsToSave.map(mapToNewItemSaveFormat),
          updatedItems: updatedItemsToSave.map(mapToUpdateSaveFormat),
          removedItemIds,
        };
        const submission = {
          operationId: pendingOperationIdRef.current,
          expectedRevision: currentInvoiceData.draft_adjustment_revision,
        };
        let updateResult = await updateInvoiceManualItems(currentInvoiceData.invoice_id, changes, submission);
        if (isManualInvoiceFailure(updateResult)
          && updateResult.params?.overlapConfirmationRequired === 'true'
          && updateResult.params.overlapItemIds) {
          const overlapIds = updateResult.params.overlapItemIds.split(',').filter(Boolean);
          if (!window.confirm(t('manualInvoices.partialPeriod.overlapConfirm', {
            defaultValue: 'An automatic contract change adjustment already overlaps this period. Add this separate manual adjustment anyway?',
          }))) {
            setError(translateManualInvoiceError(updateResult));
            return;
          }
          const confirmItem = (item: any) => {
            const metadata = item.manual_line_metadata;
            const partial = metadata?.partialPeriod;
            if (partial?.source_kind !== 'invoice_charge') return item;
            return {
              ...item,
              manual_line_metadata: {
                ...metadata,
                confirmed_overlap_item_ids: [...new Set([...(metadata.confirmed_overlap_item_ids ?? []), ...overlapIds])],
              },
            };
          };
          updateResult = await updateInvoiceManualItems(currentInvoiceData.invoice_id, {
            ...changes,
            newItems: changes.newItems.map(confirmItem),
            updatedItems: changes.updatedItems.map(confirmItem),
          }, submission);
        }

        if (isManualInvoiceFailure(updateResult)) {
          if (updateResult.code === 'UNAUTHENTICATED') {
            authenticationExpiredRef.current = true;
            setAuthenticationExpired(true);
            setError(null);
            return;
          }
          setError(translateManualInvoiceError(updateResult));
          return;
        }

        if (isLegacyManualItemsUpdateError(updateResult)) {
          setError(translateLegacyManualInvoiceError(getErrorMessage(updateResult), 'update'));
          return;
        }

        // From this point forward the server confirmed that the write committed.
        // Refresh/callback errors must never be described as an unsaved edit.
        saveCommitted = true;

        // The save succeeded; authoritative refreshed rows now own these values.
        pendingLineItemDraftsRef.current.clear();
        setExpandedItems(new Set());

        if (!currentInvoiceData) {
          console.error('[Submit] Cannot refresh items: currentInvoiceData became undefined after update.');
          setError(t('manualInvoices.errors.saveRefreshFailed', {
            defaultValue: 'Your changes were saved, but the invoice page could not finish refreshing. Reload to view the saved invoice.',
          }));
          setIsGenerating(false);
          return;
        }

        // `updateInvoiceManualItems` returns the full authoritative invoice,
        // including recalculated discounts, tax and totals. Prefer it over the
        // older line-items-only refresh so the editor never displays a
        // manual-only subtotal as the invoice total.
        const authoritativeInvoice = (
          updateResult
          && typeof updateResult === 'object'
          && Array.isArray((updateResult as InvoiceViewModel).invoice_charges)
        )
          ? (updateResult as InvoiceViewModel)
          : null;

        const refreshedItems = authoritativeInvoice?.invoice_charges
          ?? await getInvoiceLineItems(currentInvoiceData.invoice_id);
        if (isActionMessageError(refreshedItems) || isActionPermissionError(refreshedItems)) {
          setError(t('manualInvoices.errors.saveRefreshFailed', {
            defaultValue: 'Your changes were saved, but the invoice page could not finish refreshing. Reload to view the saved invoice.',
          }));
          return;
        }
        if (isAuthenticationFailure(refreshedItems)) {
          setError(t('manualInvoices.errors.saveRefreshFailed', {
            defaultValue: 'Your changes were saved, but the invoice page could not finish refreshing. Reload to view the saved invoice.',
          }));
          return;
        }
        console.log('[Submit] Refreshed items after update:', refreshedItems.length);

        const updatedInvoiceData: InvoiceViewModel = authoritativeInvoice
          ? { ...authoritativeInvoice, invoice_charges: refreshedItems }
          : { ...currentInvoiceData, invoice_charges: refreshedItems };

        // Update the state with the refreshed data
        invoiceReadBaselineEstablishedRef.current = true;
        setCurrentInvoiceData(updatedInvoiceData);
        console.log('[Submit] Updated currentInvoiceData state with refreshed items');

        // Update manual items state from the refreshed items
        const manualItemsFromRefresh = refreshedItems.filter((item: IInvoiceCharge) => item.is_manual);
        console.log('[Submit] Setting manual items state from refreshed items:', manualItemsFromRefresh.length);
        const mappedUpdatedManual = manualItemsFromRefresh.map((item: IInvoiceCharge): EditableInvoiceItem => ({
            item_id: item.item_id,
            invoice_id: item.invoice_id,
            service_id: item.service_id || '',
            quantity: item.quantity,
            description: item.description,
            rate: item.unit_price,
            is_discount: !!item.is_discount,
            discount_type: item.is_discount ? (item.discount_type || 'fixed' as DiscountType) : undefined,
            discount_percentage: item.discount_percentage,
            applies_to_item_id: item.applies_to_item_id,
            applies_to_service_id: item.applies_to_service_id,
            client_contract_id: item.client_contract_id,
            contract_name: item.contract_name,
            is_bundle_header: item.is_bundle_header as any,
            parent_item_id: item.parent_item_id,
            is_manual: true,
            is_taxable: item.is_taxable, // Include is_taxable from the item
            tax_region: item.tax_region ?? undefined,
            manual_line_metadata: (item as IInvoiceCharge).manual_line_metadata ?? null,
            location_id: item.location_id ?? null,
            billing_profile_id: item.billing_profile_id ?? null,
            service_period_start: item.service_period_start ?? null,
            service_period_end: item.service_period_end ?? null,
            adjustment_period_start: (item as any).adjustment_period_start ?? null,
            adjustment_period_end: (item as any).adjustment_period_end ?? null,
            is_manual_credit: item.is_manual_credit ?? false,
            isExisting: true,
            isRemoved: false,
        }));
        setItems(mappedUpdatedManual.length > 0 ? mappedUpdatedManual : [{
            ...baseDefaultItem,
            service_id: defaultManualServiceId,
            item_id: uuidv4(),
            invoice_id: currentInvoiceData.invoice_id
        }]);
        // This edit is committed; the next edit gets a fresh idempotency key.
        pendingOperationIdRef.current = uuidv4();
        await onSaved?.();
        onGenerateSuccess(); // Notify parent about successful update

      } else {
        // Generating a NEW manual invoice
        console.log('[Submit] Generating new manual invoice:', { /* ... */ });

        // Map EditableInvoiceItem to ManualInvoiceItemForAction
        const itemsToSave = items.filter(item => !item.isRemoved).map((item): ManualInvoiceItemForAction => ({
          service_id: item.service_id || '', // Ensure string
          description: item.description,
          quantity: item.quantity,
          rate: item.rate, // Pass rate (unit_price in cents)
          is_discount: item.is_discount,
          discount_type: item.discount_type,
          applies_to_item_id: item.applies_to_item_id,
          // applies_to_service_id is not in ManualInvoiceItemForAction
        }));

        const newInvoiceNumberInput = document.getElementById('new-invoice-number-input') as HTMLInputElement;
        const newInvoiceNumber = newInvoiceNumberInput?.value || undefined;

        const result = await generateManualInvoice({
          clientId: selectedClient || '',
          billingProfileId: selectedBillingProfileId,
          paymentTermId: termId,
          dueDate: manualDueDate || undefined,
          invoiceNumber: newInvoiceNumber,
          isPrepayment,
          expirationDate: isPrepayment && expirationDate ? expirationDate : undefined,
          items: itemsToSave
        });

        // `=== false` (not `!result.success`): the ee/server typecheck compiles
        // this file with strictNullChecks off, where truthiness narrowing does
        // not discriminate the union but literal equality does.
        if (result.success === false) {
          setError(translateManualInvoiceError(result));
          return;
        }

        onGenerateSuccess(); // Callback to parent
      }

    } catch (err: unknown) {
       if (IS_DEVELOPMENT) console.error('Error with invoice:', err);
       if (saveCommitted) {
         setError(t('manualInvoices.errors.saveRefreshFailed', {
           defaultValue: 'Your changes were saved, but the invoice page could not finish refreshing. Reload to view the saved invoice.',
         }));
         return;
       }
       const errorMode = currentInvoiceData ? 'update' : 'generate';
       let errorMessage = t(`manualInvoices.errors.${errorMode === 'update' ? 'updateFailed' : 'generateFailed'}`, {
         defaultValue: `Error ${errorMode === 'update' ? 'updating' : 'generating'} invoice`,
       });
       if (err instanceof Error) {
         errorMessage = translateLegacyManualInvoiceError(err.message, errorMode);
       }
       setError(errorMessage);
    } finally {
      setIsGenerating(false);
    }
  };

  const calculateManualItemsTotal = () => {
    return calculateManualInvoiceEditorTotal(items, currentInvoiceData?.invoice_charges ?? []);
  };

  const getButtonText = () => {
    if (isGenerating) {
      return t('manualInvoices.actions.processing', { defaultValue: 'Processing...' });
    }

    if (!currentInvoiceData && selectedSalesOrder) {
      return t('manualInvoices.actions.generateSalesOrderInvoice', {
        defaultValue: 'Generate sales order invoice',
      });
    }

    return currentInvoiceData
      ? t('common:actions.saveChanges')
      : t('manualInvoices.actions.generate', { defaultValue: 'Generate invoice' });
  };

  const automatedSubtotal = useMemo(() => {
    console.log('[Memo] Recalculating automatedSubtotal. currentInvoiceData:', currentInvoiceData);
    if (!currentInvoiceData || !currentInvoiceData.invoice_charges) return 0;
    const calculatedSubtotal = currentInvoiceData.invoice_charges
      .filter(item => !item.is_manual)
      .reduce((sum, item) => sum + (Number(item.total_price) || 0), 0); // total_price is in cents
    console.log('[Memo] Calculated automatedSubtotal:', calculatedSubtotal);
    return calculatedSubtotal;
  }, [currentInvoiceData?.invoice_charges]);

  // Calculate the total based on the items
  const manualTotal = calculateManualItemsTotal(); // In cents
  console.log('[Render] Calculated manualTotal from items (cents):', manualTotal);
  const calculatedGrandTotal = automatedSubtotal + manualTotal; // Both in cents
  console.log('[Render] Calculated grandTotal from items (cents):', calculatedGrandTotal, '=', automatedSubtotal, '+', manualTotal);
  
  // Log the current invoice data total for comparison
  if (currentInvoiceData) {
    console.log('[Render] Current invoice data total (cents):', currentInvoiceData.total_amount);
    // The difference might help identify discrepancies
    console.log('[Render] Difference between calculated and stored total (cents):', calculatedGrandTotal - currentInvoiceData.total_amount);
  }
  
  console.log('[Render] Rendering ManualInvoicesContent. currentInvoiceData items:', currentInvoiceData?.invoice_charges?.length);

  // Get currency code from invoice data, selected client, or default to USD
  const currencyCode = currentInvoiceData?.currencyCode || activeClientData?.default_currency_code || 'USD';

  const partialPeriodCalculation = (() => {
    try {
      const source = currentInvoiceData?.invoice_charges.find((item) => item.item_id === partialSourceId);
      const sourcePeriod = source ? singleCanonicalPeriod(source) : null;
      if (!source?.service_id || !sourcePeriod || !partialEffectiveDate) return null;
      if (!Number.isFinite(Number(partialUnits)) || Number(partialUnits) <= 0) return null;
      const calculation = resolveSourceDerivedPartialPeriod({
        units: Number(partialUnits),
        unitPrice: Math.abs(Number(source.unit_price)),
        effectiveDate: partialEffectiveDate,
        servicePeriodStart: sourcePeriod.start,
        servicePeriodEnd: sourcePeriod.end,
        direction: partialDirection,
      });
      return calculation;
    } catch {
      return null;
    }
  })();
  const partialPeriodPreview = partialPeriodCalculation?.amount ?? null;

  const partialPeriodSources = (currentInvoiceData?.invoice_charges ?? [])
    .filter((item) => !item.is_discount && item.service_id && singleCanonicalPeriod(item))
    .map((item) => ({ value: item.item_id, label: `${item.description} · ${item.service_period_start} – ${item.service_period_end}` }));
  const partialPeriodSource = currentInvoiceData?.invoice_charges.find((item) => item.item_id === partialSourceId);

  const serviceOptions: ServiceOption[] = services
    .filter((service) => service.is_active !== false)
    .map((service): ServiceOption => {
      const currencyRate = service.prices?.find((p) => p.currency_code === currencyCode)?.rate;
      // `service.default_rate` is the legacy, untagged (effectively USD-only) rate. Only fall
      // back to it when the invoice currency is USD; for any other currency a service without a
      // matching `service_prices` entry has no valid rate — the user enters the correct
      // amount rather than seeing a USD price relabeled in the client's currency.
      // An unpriced service leaves `rate` undefined so the line asks for a price instead of billing 0.
      const rate = currencyRate ?? (currencyCode === 'USD' ? service.default_rate : undefined);
      const label =
        `${service.item_kind === 'product' ? '[Product] ' : ''}${service.service_name}` +
        (service.sku ? ` (${service.sku})` : '');

      return {
        value: service.service_id,
        label,
        rate: rate === null || rate === undefined || !Number.isFinite(Number(rate)) ? undefined : Number(rate),
        tax_rate_id: service.tax_rate_id ?? null,
      };
    });

  const taxRateOptions: SelectOption[] = taxRates.map((rate) => ({
    value: rate.tax_rate_id,
    label: `${rate.name || rate.description || rate.region_code} (${rate.tax_percentage}%)`,
  }));

  const taxRateByRegion = new Map<string, string>();
  for (const rate of taxRates) {
    if (rate.region_code && !taxRateByRegion.has(rate.region_code)) {
      taxRateByRegion.set(rate.region_code, rate.tax_rate_id);
    }
  }

  // Preselects a one-time line's tax treatment: an explicit operator choice
  // wins, otherwise derive from the selected service, otherwise match the
  // stored region. Discounts/credits are never taxed. A taxable row whose rate
  // cannot be reconstructed resolves to `undefined` so opening and saving it
  // preserves the stored treatment instead of stripping it.
  const resolveInitialTaxRateId = (item: EditableInvoiceItem): string | null | undefined => {
    const clientRegion = activeClientData?.region_code ?? null;
    return resolveInitialManualTaxRateId({
      isDiscount: Boolean(item.is_discount),
      explicitTaxRateId: item.tax_rate_id,
      metadataTaxRateId: item.manual_line_metadata?.tax_rate_id,
      isTaxable: item.is_taxable,
      taxTreatment: item.tax_treatment ?? null,
      taxRegion: item.tax_region ?? null,
      serviceId: item.service_id ?? null,
      serviceTaxRateId: services.find((service) => service.service_id === item.service_id)?.tax_rate_id ?? null,
      clientRegion,
      taxRateByRegion,
    });
  };

  // Helper to prepare item prop for LineItem component
  const mapToLineItemEditable = (item: EditableInvoiceItem): LineItemEditableItem => ({
      item_id: item.item_id,
      service_id: item.service_id || '', // Ensure string
      quantity: item.quantity,
      description: item.description,
      rate: item.rate, // Pass rate in cents
      tax_rate_id: resolveInitialTaxRateId(item),
      tax_treatment: item.tax_treatment ?? null,
      isExisting: item.isExisting,
      isRemoved: item.isRemoved,
      is_discount: item.is_discount,
      is_manual_credit: item.is_manual_credit ?? false,
      discount_type: item.discount_type,
      discount_percentage: item.discount_percentage,
      applies_to_item_id: item.applies_to_item_id,
      location_id: item.location_id ?? null,
      billing_profile_id: item.billing_profile_id ?? null,
  });

  // Adapter for LineItem's onChange prop
  const handleLineItemChange = (index: number, updatedLineItem: LineItemEditableItem) => {
      pendingLineItemDraftsRef.current.delete(index);
      const newItems = [...items];
      if (index >= 0 && index < newItems.length) {
          // Merge updated fields back into the full EditableInvoiceItem structure
          // (keep existing fields like invoice_id, is_manual etc.).
          const merged = markDelegatedServiceLineTaxable(
              { ...newItems[index], ...updatedLineItem },
              updatedLineItem,
              invoiceDelegatesTax,
          );
          newItems[index] = merged;
          setItems(newItems);
      }
  };


  return (
    <Card>
      <div className="p-card">
        {loading && !isDraftAdjustments ? (
          <div className="flex items-center justify-center py-empty">
            <div className="animate-spin rounded-full h-control w-control border-b-2 border-[rgb(var(--color-border-900))]"></div>
          </div>
        ) : (
          <>
            <div className="flex items-center gap-toolbar mb-head">
              <div>
                <h2 className="text-lg font-semibold">
                  {isDraftAdjustments
                    ? t('manualInvoices.draftAdjustments.title', { defaultValue: 'Invoice adjustments' })
                    : (currentInvoiceData || invoice)
                      ? t('manualInvoices.detailsTitle', { defaultValue: 'Invoice details' })
                      : t('manualInvoices.title', { defaultValue: 'Generate manual invoice' })}
                </h2>
                <p className="mt-title text-sm text-muted-foreground">
                  {isDraftAdjustments
                    ? t('manualInvoices.draftAdjustments.description', {
                      defaultValue: 'Add one-time charges, discounts or credits. Generated contract charges stay read-only; correct the source contract or add an adjustment.',
                    })
                    : (currentInvoiceData || invoice)
                      ? t('manualInvoices.detailsDescription', {
                        defaultValue: 'Manual edits stay periodless by default, while recurring detail-backed lines keep their canonical service periods.',
                      })
                      : t('manualInvoices.description', {
                        defaultValue: 'Create a manual invoice and optionally include automated recurring items.',
                      })}
                </p>
              </div>
            </div>

            {exportWarnings.length > 0 && <Alert><AlertDescription><ul>{exportWarnings.map((warning, index) => <li key={index}>{warning}</li>)}</ul></AlertDescription></Alert>}

            {currentInvoiceData && !isDraftAdjustments && (
              <div className="mb-field">
                <label className="block text-sm font-medium text-[rgb(var(--color-text-700))] mb-label">
                  {t('manualInvoices.fields.client', { defaultValue: 'Client' })}
                </label>
                <div className="text-[rgb(var(--color-text-900))]">
                  {activeClientData?.client_name
                    || t('common.labels.unknownClient', { defaultValue: 'Unknown client' })}
                </div>
              </div>
            )}

            {currentInvoiceData && !isDraftAdjustments && (
              <div className="mb-field">
                <label htmlFor="invoice-number-input" className="block text-sm font-medium text-[rgb(var(--color-text-700))] mb-label">
                  {t('manualInvoices.fields.invoiceNumber', { defaultValue: 'Invoice number' })}
                </label>
                <input
                  id="invoice-number-input"
                  type="text"
                  value={currentInvoiceData.invoice_number}
                  // Use index -1 to signify changing the invoice number itself
                  onChange={(e) => handleItemChange(-1, 'invoice_number', e.target.value)}
                  className="border rounded-md px-control-x h-control w-full max-w-xs shadow-sm focus:ring-blue-500 focus:border-blue-500"
                />
              </div>
            )}

            {authenticationExpired && (
              <Alert variant="destructive" className="mb-block" role="alert">
                <AlertDescription>
                  <p>{t('manualInvoices.errors.sessionExpired', {
                    defaultValue: 'Your session expired before this save completed. Your edits remain in this editor and were not saved. Sign in again in a new tab, then retry the save here.',
                  })}</p>
                  <a
                    id="manual-invoice-reauthenticate-link"
                    className="mt-fact inline-block underline"
                    href={`/auth/signin?callbackUrl=${encodeURIComponent(typeof window === 'undefined' ? '/msp/billing' : `${window.location.pathname}${window.location.search}`)}`}
                    target="_blank"
                    rel="noreferrer"
                  >
                    {t('manualInvoices.actions.reauthenticate', { defaultValue: 'Sign in again' })}
                  </a>
                  <Button
                    id="manual-invoice-retry-save-button"
                    type="button"
                    className="ml-toolbar"
                    onClick={() => {
                      reauthenticationRetryRequestedRef.current = true;
                      invoiceFormRef.current?.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
                      reauthenticationRetryRequestedRef.current = false;
                    }}
                  >
                    {t('manualInvoices.actions.retrySave', { defaultValue: 'Retry save' })}
                  </Button>
                </AlertDescription>
              </Alert>
            )}

            {error && !authenticationExpired && (
              <Alert variant="destructive" className="mb-block">
                <AlertDescription>{error}</AlertDescription>
              </Alert>
            )}

            {(readAuthenticationExpired || attributionAuthenticationExpired) && (
              <Alert variant="warning" className="mb-block">
                <AlertDescription>
                  {t('draftInvoiceAdjustments.sessionExpired', { defaultValue: 'Your session expired while loading invoice adjustments. Sign in again, then retry loading this invoice.' })}
                  <span className="ml-toolbar inline-flex gap-toolbar">
                    <a id="manual-invoice-read-sign-in" href="/auth/msp/signin" target="_blank" rel="noreferrer" className="underline">{t('draftInvoiceAdjustments.signIn', { defaultValue: 'Sign in' })}</a>
                    <Button id="manual-invoice-read-retry" type="button" variant="secondary" onClick={() => setReadRetry((value) => value + 1)}>{t('draftInvoiceAdjustments.retry', { defaultValue: 'Retry loading' })}</Button>
                  </span>
                </AlertDescription>
              </Alert>
            )}

            <form ref={invoiceFormRef} onSubmit={handleSubmit} className="space-y-field">
              {!invoice && !currentInvoiceData && invoiceableSalesOrders.length > 0 && (
                <div>
                  <label className="block text-sm font-medium text-[rgb(var(--color-text-700))] mb-label">
                    {t('manualInvoices.fields.sourceSalesOrder', { defaultValue: 'Source sales order (optional)' })}
                  </label>
                  <SearchableSelect
                    id="manual-invoice-sales-order-source"
                    options={salesOrderOptions}
                    value={selectedSalesOrderId}
                    onChange={setSelectedSalesOrderId}
                    placeholder={t('manualInvoices.placeholders.sourceSalesOrder', {
                      defaultValue: 'Select a fulfilled or manually billable sales order',
                    })}
                    searchPlaceholder={t('manualInvoices.placeholders.searchSalesOrders', {
                      defaultValue: 'Search sales orders...',
                    })}
                    emptyMessage={t('manualInvoices.placeholders.noInvoiceableSalesOrders', {
                      defaultValue: 'No invoiceable sales orders found.',
                    })}
                    dropdownMode="overlay"
                    maxListHeight="250px"
                  />
                  {selectedSalesOrder && (
                    <div
                      id="manual-invoice-sales-order-context"
                      className="mt-block rounded-md border border-[rgb(var(--color-border-300))] bg-[rgb(var(--color-primary-50))] p-tile text-sm"
                    >
                      <div className="flex flex-wrap items-center justify-between gap-toolbar">
                        <div>
                          <div className="font-medium text-[rgb(var(--color-text-900))]">
                            {selectedSalesOrder.so_number} · {selectedSalesOrder.client_name ?? selectedSalesOrder.client_id}
                          </div>
                          <div className="mt-fact text-[rgb(var(--color-text-600))]">
                            {t('manualInvoices.salesOrderContext.summary', {
                              defaultValue:
                                '{{quantity}} item(s) ready to invoice from {{lineCount}} line(s). This draft will be linked back to the sales order.',
                              quantity: selectedSalesOrder.billable_quantity_total,
                              lineCount: selectedSalesOrder.line_count,
                            })}
                          </div>
                        </div>
                        <div className="text-right font-semibold text-[rgb(var(--color-text-900))]">
                          {formatCurrencyFromMinorUnits(
                            selectedSalesOrder.billable_amount,
                            locale,
                            selectedSalesOrder.currency_code || 'USD',
                          )}
                        </div>
                      </div>
                      <Button
                        id="manual-invoice-clear-sales-order-source"
                        type="button"
                        variant="ghost"
                        size="inline"
                        className="mt-head"
                        onClick={() => setSelectedSalesOrderId('')}
                      >
                        {t('manualInvoices.actions.clearSalesOrderSource', { defaultValue: 'Clear sales order source' })}
                      </Button>
                    </div>
                  )}
                </div>
              )}

              {!invoice && !currentInvoiceData && (
                <div>
                  <label className="block text-sm font-medium text-[rgb(var(--color-text-700))] mb-label">
                    {t('manualInvoices.fields.client', { defaultValue: 'Client' })}
                  </label>
                  {selectedSalesOrder ? (
                    <div
                      id="manual-invoice-sales-order-client"
                      className="rounded-md border border-[rgb(var(--color-border-300))] p-inset text-sm text-[rgb(var(--color-text-900))]"
                    >
                      {selectedSalesOrder.client_name ?? selectedSalesOrder.client_id}
                    </div>
                  ) : (
                    <>
                      <ClientPicker
                        id='client-picker'
                        selectedClientId={selectedClient}
                        onSelect={setSelectedClient}
                        filterState={filterState}
                        onFilterStateChange={setFilterState}
                        clientTypeFilter={clientTypeFilter}
                        onClientTypeFilterChange={setClientTypeFilter}
                        onAddNew={() => setIsQuickAddClientOpen(true)}
                        placeholder={t('manualInvoices.placeholders.selectClient', {
                          defaultValue: 'Select a client',
                        })}
                      />
                      {renderQuickAddClient({
                        open: isQuickAddClientOpen,
                        onOpenChange: setIsQuickAddClientOpen,
                        onClientAdded: (newClient) => {
                          primeLookedUpClient(newClient);
                          setSelectedClient(newClient.client_id);
                        },
                        skipSuccessDialog: true,
                      })}
                    </>
                  )}
                </div>
              )}

              {/* Only a client with more than one billing profile is asked which
                  one to bill; everyone else bills their default (D6). */}
              {!invoice && !currentInvoiceData && !hasSalesOrderSource && isBillingProfileSegmented && (
                <div>
                  <CustomSelect
                    id="manual-invoice-billing-profile"
                    label={t('manualInvoices.fields.billingProfile', { defaultValue: 'Billing profile' })}
                    options={billingProfiles.map((profile) => ({
                      value: profile.billing_profile_id,
                      label: profile.is_default
                        ? t('manualInvoices.labels.defaultBillingProfile', {
                          defaultValue: '{{name}} (default)',
                          name: profile.name,
                        })
                        : profile.name,
                    }))}
                    value={selectedBillingProfileId}
                    onValueChange={(next) => {
                      // Radix echoes an empty value from its hidden native select
                      // whenever the controlled value changes; only a real pick
                      // (never blank — the placeholder entry is non-selectable)
                      // should move the selection.
                      if (next) {
                        setSelectedBillingProfileId(next);
                      }
                    }}
                    placeholder={t('manualInvoices.placeholders.selectBillingProfile', {
                      defaultValue: 'Select a billing profile',
                    })}
                  />
                  <p className="mt-help text-xs text-muted-foreground">
                    {t('manualInvoices.hints.billingProfile', {
                      defaultValue: 'The invoice and its lines are billed to this profile.',
                    })}
                  </p>
                </div>
              )}

              {!invoice && !currentInvoiceData && !hasSalesOrderSource && selectedClient && (
                <InvoiceTermPicker clientId={selectedClient} profileId={selectedBillingProfileId}
                  selection={termId} onChange={setTermId} manualDate={manualDueDate}
                  onManualDate={setManualDueDate} onRestore={() => setManualDueDate('')} />
              )}

              {!invoice && !currentInvoiceData && !hasSalesOrderSource && hasSelectedClientBillingEmail === false && (
                <Alert id="manual-invoice-no-billing-email-warning" variant="warning">
                  <AlertDescription>
                    {t('manualInvoices.warnings.noBillingEmail', {
                      defaultValue: 'This client has no billing email. The invoice can be generated, but it cannot be emailed or paid online until you set a billing contact, a client billing email, or an email on the billing or default location.',
                    })}
                  </AlertDescription>
                </Alert>
              )}

              {!invoice && !currentInvoiceData && !hasSalesOrderSource && (
                <div className="mb-field">
                  <label htmlFor="new-invoice-number-input" className="block text-sm font-medium text-[rgb(var(--color-text-700))] mb-label">
                    {t('manualInvoices.fields.invoiceNumberOptional', {
                      defaultValue: 'Invoice number (optional)',
                    })}
                  </label>
                  <input
                    id="new-invoice-number-input"
                    type="text"
                    // Value is not directly controlled here for new invoices; passed to action on submit
                    // onChange={(e) => { /* No direct state update needed here */ }}
                    placeholder={t('manualInvoices.placeholders.invoiceNumberOptional', {
                      defaultValue: 'Leave blank to auto-generate',
                    })}
                    className="border rounded-md px-control-x h-control w-full max-w-xs shadow-sm focus:ring-blue-500 focus:border-blue-500"
                  />
                </div>
              )}

              {currentInvoiceData && !currentInvoiceData.is_manual && currentInvoiceData.invoice_charges && (
                <AutomatedItemsTable
                  items={currentInvoiceData.invoice_charges
                    .filter(item => !item.is_manual)
                    .map(item => ({
                      service_name:
                        services.find(s => s.service_id === item.service_id)?.service_name
                        || item.description
                        || t('manualInvoices.automatedItems.unknownService', {
                          defaultValue: 'Unknown service',
                        }),
                      total: item.total_price, // Pass total_price (in cents)
                      description: item.description,
                      contractName: item.contract_name,
                      servicePeriod: item.service_period_start && item.service_period_end
                        ? `${String(item.service_period_start).slice(0, 10)} – ${String(item.service_period_end).slice(0, 10)}`
                        : null,
                      isDiscount: Boolean(item.is_discount),
                      reason: item.adjustment_reason ?? null,
                    }))
                  }
                  currencyCode={currencyCode}
                />
              )}

              {!invoice && !currentInvoiceData && !hasSalesOrderSource && (
                <div className="mb-field space-y-field">
                  <div className="flex items-center">
                    <Checkbox
                      id="is-prepayment"
                      label={t('manualInvoices.prepayment.label', {
                        defaultValue: 'This is a prepayment invoice (creates credit)',
                      })}
                      checked={isPrepayment}
                      onChange={(e) => setIsPrepayment((e.target as HTMLInputElement).checked)}
                    />
                  </div>
                  <p className="text-sm text-muted-foreground">
                    {t('manualInvoices.prepayment.description', {
                      defaultValue: 'Mark this only when the manual invoice should create credit for future financial application instead of representing recurring service-period coverage.',
                    })}
                  </p>
                  {isPrepayment && (
                    <div>
                      <label htmlFor="expiration-date-input" className="block text-sm font-medium text-[rgb(var(--color-text-700))] mb-label">
                        {t('manualInvoices.creditExpiration.label', {
                          defaultValue: 'Credit expiration date',
                        })}
                      </label>
                      <div className="flex items-center">
                        <DatePicker
                          id="expiration-date-input"
                          label={t('manualInvoices.creditExpiration.label', {
                            defaultValue: 'Credit expiration date',
                          })}
                          clearable
                          className="w-full max-w-xs"
                          value={dateFromString(expirationDate)}
                          onChange={(date) => setExpirationDate(dateToString(date))}
                        />
                        <div className="ml-toolbar text-sm text-muted-foreground">
                          {t('manualInvoices.creditExpiration.helpText', {
                            defaultValue: 'Leave blank for no expiration or to use default expiration period',
                          })}
                        </div>
                      </div>
                    </div>
                  )}
                </div>
              )}

              {!hasSalesOrderSource && (
                <div>
                <h3 className="text-sm font-medium mb-head">
                  {currentInvoiceData && !currentInvoiceData.is_manual
                    ? t('manualInvoices.lineItems.manual', { defaultValue: 'Manual line items' })
                    : t('manualInvoices.lineItems.all', { defaultValue: 'Line items' })}
                </h3>
                <div className="space-y-board-card">
                  {items.map((item, index) => (
                    <LineItem
                      key={item.item_id || index}
                      item={mapToLineItemEditable(item)} // Map to the type LineItem expects
                      index={index}
                      isExpanded={expandedItems.has(index)}
                      serviceOptions={serviceOptions}
                      invoiceItems={items
                        .filter(i => !i.is_discount && !i.isRemoved)
                        .map(i => ({
                          item_id: i.item_id || '',
                          description: i.description
                        }))}
                      onRemove={() => handleRemoveItem(index)}
                      // Use the adapter function for onChange
                      onChange={(updatedLineItem) => handleLineItemChange(index, updatedLineItem)}
                      onDraftChange={(updatedLineItem) => pendingLineItemDraftsRef.current.set(index, updatedLineItem)}
                      onToggleExpand={() => {
                        const newExpanded = new Set(expandedItems);
                        if (newExpanded.has(index)) newExpanded.delete(index);
                        else newExpanded.add(index);
                        setExpandedItems(newExpanded);
                      }}
                      currencyCode={currencyCode}
                      locationOptions={isDraftAdjustments ? locationOptions : undefined}
                      billingProfileOptions={isDraftAdjustments ? billingProfileOptions : undefined}
                      taxRateOptions={isDraftAdjustments ? taxRateOptions : undefined}
                      delegatesTax={invoiceDelegatesTax}
                    />
                  ))}
                </div>
              </div>
              )}

              {!hasSalesOrderSource && (
                <div className="space-y-field">
                {partialPeriodOpen && (
                  <div
                    id="partial-period-charge-panel"
                    className="rounded-md border border-[rgb(var(--color-border-200))] bg-[rgb(var(--color-background))] p-tile space-y-field"
                  >
                    <div className="flex items-center justify-between">
                      <h4 className="text-sm font-medium text-[rgb(var(--color-text-900))]">
                        {t('manualInvoices.partialPeriod.title', { defaultValue: 'Partial-period charge' })}
                      </h4>
                      <Button
                        id="cancel-partial-period-charge-button"
                        type="button"
                        variant="ghost"
                        size="sm"
                        onClick={() => {
                          setPartialPeriodOpen(false);
                          resetPartialPeriodForm();
                        }}
                      >
                        {t('common.actions.cancel', { defaultValue: 'Cancel' })}
                      </Button>
                    </div>
                    <p className="text-xs text-muted-foreground">
                      {t('manualInvoices.partialPeriod.help', {
                        defaultValue: 'Choose a billed service. Its rate, service period, tax treatment and contract attribution are used to calculate a one-time adjustment.',
                      })}
                    </p>
                    {partialError && (
                      <Alert variant="destructive">
                        <AlertDescription>{partialError}</AlertDescription>
                      </Alert>
                    )}
                    <div className="flex gap-toolbar" role="group" aria-label={t('manualInvoices.partialPeriod.direction', { defaultValue: 'Direction' })}>
                      <Button
                        id="partial-period-direction-increase-button"
                        type="button"
                        size="sm"
                        variant={partialDirection === 'increase' ? 'default' : 'outline'}
                        onClick={() => setPartialDirection('increase')}
                      >
                        {t('manualInvoices.partialPeriod.increase', { defaultValue: 'Increase' })}
                      </Button>
                      <Button
                        id="partial-period-direction-decrease-button"
                        type="button"
                        size="sm"
                        variant={partialDirection === 'decrease' ? 'default' : 'outline'}
                        onClick={() => setPartialDirection('decrease')}
                      >
                        {t('manualInvoices.partialPeriod.decrease', { defaultValue: 'Decrease (credit)' })}
                      </Button>
                    </div>
                    <div className="grid gap-field sm:grid-cols-3">
                      <SearchableSelect
                        id="partial-period-source-select"
                        value={partialSourceId}
                        onChange={(value) => setPartialSourceId(value)}
                        options={partialPeriodSources}
                        placeholder={t('manualInvoices.partialPeriod.source', { defaultValue: 'Select billed service' })}
                      />
                      <NumericInput
                        id="partial-period-units-input"
                        label={t('manualInvoices.partialPeriod.units', { defaultValue: 'Units' })}
                        required
                        min={0}
                        value={textToNumber(partialUnits)}
                        onChange={(value) => setPartialUnits(numberToText(value))}
                      />
                      <FormField label={t('manualInvoices.partialPeriod.effectiveDate', { defaultValue: 'Effective date' })} required>
                        <DatePicker id="partial-period-effective-date" clearable value={dateFromString(partialEffectiveDate)} onChange={(date) => setPartialEffectiveDate(dateToString(date))} />
                      </FormField>
                    </div>
                    {partialPeriodSource && <div className="space-y-fact"><p className="text-xs text-muted-foreground">{partialPeriodSource.description}: {partialPeriodSource.service_period_start} – {partialPeriodSource.service_period_end} · {t('manualInvoices.partialPeriod.sourceRate', { defaultValue: 'Rate {{rate}}', rate: formatCurrencyFromMinorUnits(Number(partialPeriodSource.unit_price), locale, currencyCode) })} · {partialEffectiveDate && partialPeriodPreview !== null ? t('manualInvoices.partialPeriod.calculationPreview', { units: partialUnits, unitPrice: formatCurrencyFromMinorUnits(Math.abs(partialPeriodCalculation?.unitPrice ?? 0), locale, currencyCode), total: formatCurrencyFromMinorUnits(partialPeriodPreview ?? 0, locale, currencyCode), rate: formatCurrencyFromMinorUnits(Math.abs(Number(partialPeriodSource.unit_price)), locale, currencyCode), coveredDays: partialPeriodCalculation?.coveredDays ?? 0, fullPeriodDays: partialPeriodCalculation?.fullPeriodDays ?? 0, defaultValue: '{{units}} × {{unitPrice}} = {{total}} ({{rate}} × {{coveredDays}}/{{fullPeriodDays}}, rounded per unit)' }) : ''}</p>{partialPeriodSource.contract_line_id && partialPeriodSource.client_contract_id && <a className="text-xs text-primary-600 underline" href={`/msp/billing?tab=client-contracts&clientContractId=${encodeURIComponent(partialPeriodSource.client_contract_id)}&contractView=lines&contractLineId=${encodeURIComponent(partialPeriodSource.contract_line_id)}`}>{t('manualInvoices.partialPeriod.permanentChangeNudge', { defaultValue: 'Is this a permanent change? Record it on the contract instead.' })}</a>}</div>}
                    <Input
                      id="partial-period-description-input"
                      label={t('manualInvoices.partialPeriod.description', { defaultValue: 'Description (optional)' })}
                      value={partialDescription}
                      onChange={(event) => setPartialDescription(event.target.value)}
                      placeholder={partialPeriodSource?.description ?? ''}
                    />
                    <Input
                      id="partial-period-reason-input"
                      label={t('manualInvoices.partialPeriod.reason', { defaultValue: 'Reason (optional)' })}
                      value={partialReason}
                      onChange={(event) => setPartialReason(event.target.value)}
                    />
                    <div className="flex items-center justify-between">
                      <span className="text-sm text-[rgb(var(--color-text-700))]">
                        {partialPeriodPreview === null
                          ? t('manualInvoices.partialPeriod.previewUnavailable', { defaultValue: 'Enter a valid calculation.' })
                          : t('manualInvoices.partialPeriod.resolvedAmount', {
                            defaultValue: 'Resolved amount: {{amount}}',
                            amount: formatCurrencyFromMinorUnits(partialPeriodPreview, locale, currencyCode),
                          })}
                      </span>
                      <Button
                        id="add-partial-period-charge-confirm-button"
                        type="button"
                        onClick={handleAddPartialPeriodCharge}
                        disabled={isGenerating || partialPeriodPreview === null}
                      >
                        <PlusIcon className="w-4 h-4" />
                        {t('manualInvoices.partialPeriod.addCharge', { defaultValue: 'Add charge' })}
                      </Button>
                    </div>
                  </div>
                )}
                <div className="flex justify-between items-center">
                <div className="flex gap-toolbar">
                  <CreateButton
                    id='add-line-item-button'
                    type="button"
                    onClick={() => handleAddItem(false)}
                    variant="secondary"
                    disabled={isGenerating || expandedItems.size > 0}
                    label={t('manualInvoices.actions.addCharge', { defaultValue: 'Add charge' })}
                  />
                  <CreateButton
                    id='add-discount-button'
                    type="button"
                    onClick={() => handleAddItem(true)}
                    variant="secondary"
                    disabled={isGenerating || expandedItems.size > 0}
                    label={t('manualInvoices.actions.addDiscount', { defaultValue: 'Add discount' })}
                  />
                  <CreateButton
                    id='add-partial-period-charge-button'
                    type="button"
                    onClick={() => setPartialPeriodOpen(true)}
                    variant="outline"
                    disabled={isGenerating || partialPeriodOpen}
                    label={t('manualInvoices.actions.addPartialPeriodCharge', { defaultValue: 'Add partial-period charge' })}
                  />
                </div>
                <div className="text-lg font-semibold">
                  {/* Always use the calculated total for consistency */}
                  <>
                    {t('manualInvoices.labels.total', { defaultValue: 'Total' })}: {formatCurrencyFromMinorUnits(calculatedGrandTotal, locale, currencyCode)}
                  </>
                </div>
              </div>
              </div>
              )}

              <Button
                id='save-changes-button'
                type="submit"
                disabled={authenticationExpired || isGenerating || (!currentInvoiceData && !selectedClient && !selectedSalesOrder)}
               
              >
                {getButtonText()}
              </Button>
            </form>
          </>
        )}
      </div>
    </Card>
  );
};

const ManualInvoices: React.FC<ManualInvoicesProps> = (props) => {
  return (
    <ErrorBoundary FallbackComponent={ErrorFallback} onReset={() => window.location.reload()}>
      <ManualInvoicesContent {...props} />
    </ErrorBoundary>
  );
};

export default ManualInvoices;

function isAuthenticationFailure(value: unknown): value is { success: false; code: 'UNAUTHENTICATED'; message?: string; error?: string; params?: Record<string, unknown> } | { name: 'AuthenticationError'; message?: string; code?: string } {
  if (!value || typeof value !== 'object') return false;
  const error = value as { name?: string; message?: string; code?: string };
  return error.name === 'AuthenticationError' || error.code === 'UNAUTHENTICATED'
    || error.message === 'User not authenticated';
}
