'use client';

import { useCatalogRateNotifier } from '@alga-psa/ui/lib/catalogRateNotifications';

import React from 'react';
import dynamic from 'next/dynamic';
import { Dialog, DialogFooter } from '@alga-psa/ui/components/Dialog';
import { Button } from '@alga-psa/ui/components/Button';
import { Input } from '@alga-psa/ui/components/Input';
import { Label } from '@alga-psa/ui/components/Label';
import { Alert, AlertDescription } from '@alga-psa/ui/components/Alert';
import { Badge, type BadgeVariant } from '@alga-psa/ui/components/Badge';
import { DataTable } from '@alga-psa/ui/components/DataTable';
import CustomSelect from '@alga-psa/ui/components/CustomSelect';
import CurrencyPicker from '@alga-psa/ui/components/CurrencyPicker';
import { DatePicker } from '@alga-psa/ui/components/DatePicker';
import { CsvFileFormatControls } from '@alga-psa/ui/components/csvFile/CsvFileFormatControls';
import { SpreadsheetColumnMappingStep } from '@alga-psa/ui/components/SpreadsheetColumnMappingStep';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { useCurrencyFormat } from '@alga-psa/ui/lib/currency/useCurrencyFormat';
import { CURRENCY_OPTIONS } from '@alga-psa/core';
import type { CsvFormat } from '@alga-psa/core/csvFile';
import type { ColumnDefinition } from '@alga-psa/types';
import { getMigrationConfigurationOptions } from '@/lib/migrations/migrationActions';
import { getTenantDefaultCurrencyCode } from '@alga-psa/billing/actions/billingCurrencyActions';
import {
  applyPriceBookImport,
  getPriceBookImportReport,
  getPriceBookImportReportCsv,
  previewPriceBookImport,
  resumePriceBookImport,
  updatePriceBookJobConfiguration,
  updatePriceBookMarketplaceAuthorityPolicy,
  type PriceBookImpactLine,
  type PriceBookImportPreview,
  type PriceBookImportReport,
  type PriceBookPreviewRow,
} from '@/lib/migrations/priceBookImportActions';
import { csvFormatHeader } from '@/lib/migrations/csvFormatHeader';
import { MAX_PRICE_BOOK_UPLOAD_BYTES } from '@/lib/migrations/priceBookUploadLimits';
import { migrationUploadErrorCopy } from '@/components/settings/migrations/migrationUi';
import type { CatalogPriceOutcome } from '@/lib/migrations/types';
import type { MarketplaceCostSourceKind } from '@enterprise/lib/integrations/marketplace/catalogMappingContracts';
import type {
  MarketplaceMonetaryDestinationsBannerProps,
  MarketplacePriceBookPreviewPanelProps,
  MarketplaceSpreadsheetMonetaryDestination,
} from '@enterprise/components/marketplace/MarketplacePriceBookPreviewPanel';

const MarketplaceMonetaryDestinationsBanner = dynamic<MarketplaceMonetaryDestinationsBannerProps>(
  () =>
    import('@enterprise/components/marketplace/MarketplacePriceBookPreviewPanel').then(
      (mod) => mod.MarketplaceMonetaryDestinationsBanner
    ),
  { ssr: false }
);
const MarketplacePriceBookPreviewPanel = dynamic<MarketplacePriceBookPreviewPanelProps>(
  () =>
    import('@enterprise/components/marketplace/MarketplacePriceBookPreviewPanel').then(
      (mod) => mod.default
    ),
  { ssr: false }
);

type Step = 'upload' | 'map' | 'preview' | 'applying' | 'result';

interface Props {
  isOpen: boolean;
  onClose: () => void;
  /** Called after an apply so the list of price books refreshes. */
  onApplied: () => void;
  savedJobId?: string | null;
  /** Enabled when `marketplace-subscriptions` feature flag is active (off by default). */
  marketplaceSubscriptionsEnabled?: boolean;
}

const TARGET_KEYS = ['item_kind', 'item_ref', 'sku', 'name', 'service_type', 'price', 'currency', 'cost', 'cost_currency', 'unit_of_measure', 'description', 'category', 'is_active'] as const;
const MARKETPLACE_TARGET_KEYS = [
  'wholesale_cost',
  'wholesale_currency',
  'suggested_retail',
  'suggested_retail_currency',
  'supplier_vendor',
  'supplier_offer_code',
  'supplier_offer_name',
  'billing_term',
  'commitment_term',
  'cost_effective_date',
] as const;
const OUTCOME_VARIANT: Record<CatalogPriceOutcome, BadgeVariant> = {
  create: 'success', update: 'info', unchanged: 'default-muted', unmatched: 'warning', ambiguous: 'warning', conflict: 'error', invalid: 'error',
};
const OUTCOMES: CatalogPriceOutcome[] = ['create', 'update', 'unchanged', 'unmatched', 'ambiguous', 'conflict', 'invalid'];

const toIsoDate = (date: Date) => `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
/** The next billing period boundary, the default the price change rollout dialog uses. */
const nextMonthBoundary = (): Date => {
  const now = new Date();
  return new Date(now.getFullYear(), now.getMonth() + 1, 1);
};

export default function PriceBookImportDialog({ isOpen, onClose, onApplied, savedJobId = null, marketplaceSubscriptionsEnabled: marketplaceSubscriptionsEnabledProp = false }: Props): React.JSX.Element {
  const notifyRates = useCatalogRateNotifier();
  const { t } = useTranslation('msp/billing-settings');
  const { t: tImport } = useTranslation('msp/settings');
  const { t: tCommon } = useTranslation('common');
  const format = useCurrencyFormat();
  const [serverMarketplaceEnabled, setServerMarketplaceEnabled] = React.useState(false);
  const marketplaceSubscriptionsEnabled = marketplaceSubscriptionsEnabledProp || serverMarketplaceEnabled;

  const [step, setStep] = React.useState<Step>('upload');
  const [file, setFile] = React.useState<File | null>(null);
  const [currency, setCurrency] = React.useState('');
  const [tenantCurrency, setTenantCurrency] = React.useState('');
  const [name, setName] = React.useState('');
  const [effectiveDate, setEffectiveDate] = React.useState<Date>(nextMonthBoundary());
  const [headers, setHeaders] = React.useState<string[]>([]);
  const [sampleRows, setSampleRows] = React.useState<Array<Record<string, string>>>([]);
  const [mapping, setMapping] = React.useState<Record<string, string>>({});
  /** How the CSV file is read, what was detected at first, and what the user chose instead. A workbook has none of this. */
  const [csvFormat, setCsvFormat] = React.useState<{ current: CsvFormat; detected: CsvFormat; chosen: Partial<CsvFormat> } | null>(null);
  const [jobId, setJobId] = React.useState<string | null>(null);
  const [preview, setPreview] = React.useState<PriceBookImportPreview | null>(null);
  const [report, setReport] = React.useState<PriceBookImportReport | null>(null);
  const [outcomeFilter, setOutcomeFilter] = React.useState<string>('all');
  const [serviceTypeId, setServiceTypeId] = React.useState('');
  const [serviceTypes, setServiceTypes] = React.useState<Array<{ id: string; name: string }>>([]);
  const [billingMethod, setBillingMethod] = React.useState<'fixed' | 'hourly' | 'usage'>('fixed');
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);
  const responseGeneration = React.useRef(0);

  React.useEffect(() => {
    if (!isOpen) return;
    const generation = ++responseGeneration.current;
    void getTenantDefaultCurrencyCode().then((code) => {
      if (generation !== responseGeneration.current) return;
      if (typeof code === 'string') { setTenantCurrency(code); setCurrency((current) => current || code); }
    });
    return () => { responseGeneration.current += 1; };
  }, [isOpen]);

  /** The one refusal of an apply that arrives as a code; the others are sentences. */
  const applyRefusal = (refusal: string): string => {
    if (refusal !== 'TENANT_IMPORT_ACTIVE') return refusal;
    const { key, defaultValue } = migrationUploadErrorCopy(refusal);
    return tImport(key, { defaultValue });
  };

  const reset = () => {
    responseGeneration.current += 1;
    setBusy(false);
    setStep('upload'); setFile(null); setName(''); setHeaders([]); setSampleRows([]); setMapping({}); setCsvFormat(null);
    setJobId(null); setPreview(null); setReport(null); setError(null); setOutcomeFilter('all');
    setServerMarketplaceEnabled(false);
    setEffectiveDate(nextMonthBoundary());
  };
  const close = () => { reset(); onClose(); };

  const headerFor = (extra: Record<string, string> = {}) => ({
    'x-amp-file-name': encodeURIComponent(file!.name),
    'x-amp-file-size': String(file!.size),
    ...extra,
  });

  const targets = React.useMemo(() => [
    ...TARGET_KEYS.map((key) => ({ value: key, label: t(`priceBooks.import.targets.${key}`, { defaultValue: key }) })),
    ...(marketplaceSubscriptionsEnabled
      ? MARKETPLACE_TARGET_KEYS.map((key) => ({
          value: key,
          label: t(`priceBooks.import.targets.${key}`, {
            defaultValue: {
              wholesale_cost: 'Wholesale / buy cost (Supplier offer)',
              wholesale_currency: 'Wholesale currency',
              suggested_retail: 'Suggested retail / MSRP (Reference only)',
              suggested_retail_currency: 'Suggested retail currency',
              supplier_vendor: 'Supplier / vendor name',
              supplier_offer_code: 'Supplier offer SKU / code',
              supplier_offer_name: 'Supplier offer name',
              billing_term: 'Billing term',
              commitment_term: 'Commitment term',
              cost_effective_date: 'Cost effective date',
            }[key],
          }),
        }))
      : []),
    // Mapping choices come from tenant-supported currencies, not only headers
    // the inference recognized or currencies selected in another row.
    ...CURRENCY_OPTIONS.map(({ value }) => ({
      value: `price:${value}`,
      label: t('priceBooks.import.targets.priceIn', { defaultValue: 'Price in {{currency}}', currency: value }),
    })),
  ], [marketplaceSubscriptionsEnabled, t]);

  const uploadErrorText = (body: { error?: string; row?: number; found?: number; expected?: number }): string => {
    const { key, defaultValue } = migrationUploadErrorCopy(body.error ?? 'AMP_SPREADSHEET_FAILED');
    const { row, found, expected } = body;
    return tImport(key, { defaultValue, megabytes: MAX_PRICE_BOOK_UPLOAD_BYTES / 1024 / 1024, row, found, expected });
  };

  /** Reads the header row and sample rows; with `change`, once more the way the user says. Returns why a change failed. */
  const inspect = async (change?: Partial<CsvFormat>): Promise<string | null> => {
    if (!file) return null;
    const failed = (message: string) => {
      if (change) return message;
      setError(message);
      return null;
    };
    const chosen = change ? { ...csvFormat?.chosen, ...change } : {};
    const generation = ++responseGeneration.current;
    setBusy(true); setError(null);
    try {
      const response = await fetch('/api/migrations/price-books/inspect', { method: 'POST', headers: headerFor(csvFormatHeader(chosen)), body: file });
      const body = await response.json();
      if (generation !== responseGeneration.current) return null;
      if (!response.ok) {
        if (!String(body.error).startsWith('AMP_CSV_')) throw new Error(body.error ?? 'AMP_SPREADSHEET_FAILED');
        return failed(uploadErrorText(body));
      }
      setHeaders(body.headers); setSampleRows(body.sampleRows);
      // Columns that are still there keep what the user mapped them to.
      setMapping(change
        ? Object.fromEntries((body.headers as string[])
          .map((header): [string, string | undefined] => [header, headers.includes(header) ? mapping[header] : body.mapping[header]])
          .filter((entry): entry is [string, string] => Boolean(entry[1])))
        : body.mapping);
      setCsvFormat((previous) => body.format
        ? { current: body.format, detected: change && previous ? previous.detected : body.format, chosen }
        : null);
      if (body.marketplaceEnabled === true) setServerMarketplaceEnabled(true);
      setStep('map');
      return null;
    } catch {
      if (generation !== responseGeneration.current) return null;
      return failed(t('priceBooks.import.errors.unreadable', { defaultValue: 'That file could not be read. Check that it is a CSV or XLSX file with a header row.' }));
    } finally { if (generation === responseGeneration.current) setBusy(false); }
  };

  const upload = async () => {
    if (!file) return;
    const generation = ++responseGeneration.current;
    setBusy(true); setError(null);
    try {
      const response = await fetch('/api/migrations/price-books', {
        method: 'POST',
        headers: headerFor({
          'x-amp-import-profile': 'price_book',
          'x-amp-price-book-name': encodeURIComponent(name.trim()),
          'x-amp-price-book-effective-date': toIsoDate(effectiveDate),
          'x-amp-job-currency': currency,
          'x-amp-column-mapping': encodeURIComponent(JSON.stringify(mapping)),
          ...csvFormatHeader(csvFormat?.chosen ?? {}),
        }),
        body: file,
      });
      const body = await response.json();
      if (!response.ok) throw new Error(body.message ?? uploadErrorText(body));
      if (generation !== responseGeneration.current) return;
      setJobId(body.migrationJobId);
      await loadPreview(body.migrationJobId, false, generation);
    } catch (caught) {
      if (generation !== responseGeneration.current) return;
      setError(caught instanceof Error ? caught.message : String(caught));
    } finally { if (generation === responseGeneration.current) setBusy(false); }
  };

  const loadPreview = async (id: string, resume = false, expectedGeneration = responseGeneration.current) => {
    // Upload identity may resolve to an already completed job. Show its
    // persisted report without sending a terminal job back through preflight.
    const persisted = await getPriceBookImportReport(id);
    if (expectedGeneration !== responseGeneration.current) return;
    if (!('error' in persisted)) {
      if (!resume && ['completed', 'completed_with_errors', 'failed', 'cancelled'].includes(persisted.jobState)) {
        setReport(persisted); setStep('result'); onApplied(); return;
      }
      if (['inspecting', 'preflighting', 'queued', 'applying'].includes(persisted.jobState)) {
        setStep('applying'); await recover(id, expectedGeneration); return;
      }
    }
    const result = await previewPriceBookImport(id);
    if (expectedGeneration !== responseGeneration.current) return;
    if ('error' in result) { setError(result.error); return; }
    setPreview(result); setStep('preview');
  };

  React.useEffect(() => {
    if (isOpen && savedJobId) {
      const generation = ++responseGeneration.current;
      setJobId(savedJobId);
      void loadPreview(savedJobId, false, generation);
    }
  // A changed saved job is a new dialog request; loadPreview guards old replies.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isOpen, savedJobId]);

  const needsServiceConfig = Boolean(preview?.issues.some((issue) => issue.code.startsWith('CONFIG_SERVICE_') || issue.code === 'CONFIG_PRODUCT_SERVICE_TYPE_REQUIRED'));
  // LEVERAGE: pattern migration-config-issue — the dialog re-derives which preflight codes are "service config"; the planner could tag them.
  React.useEffect(() => {
    if (step !== 'preview' || !jobId || !needsServiceConfig || serviceTypes.length > 0) return;
    const generation = responseGeneration.current;
    void getMigrationConfigurationOptions(jobId).then((options) => {
      if (generation === responseGeneration.current) setServiceTypes(options.serviceTypes);
    });
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [step, jobId, preview]);

  const saveConfigAndRefresh = async () => {
    if (!jobId) return;
    const generation = responseGeneration.current;
    setBusy(true); setError(null);
    try {
      const saved = await updatePriceBookJobConfiguration(jobId, { services: { serviceTypeId, billingMethod }, products: { serviceTypeId } });
      if (generation !== responseGeneration.current) return;
      if ('error' in saved) setError(saved.error); else await loadPreview(jobId, false, generation);
    } catch (caught) {
      if (generation === responseGeneration.current) setError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      if (generation === responseGeneration.current) setBusy(false);
    }
  };

  const saveMarketplaceAuthorityAndRefresh = async (patch: {
    defaultCostAuthorityPolicy?: MarketplaceCostSourceKind | null;
    rowAuthorityPolicies?: Record<string, MarketplaceCostSourceKind>;
  }) => {
    if (!jobId) return;
    const generation = responseGeneration.current;
    setBusy(true); setError(null);
    try {
      const saved = await updatePriceBookMarketplaceAuthorityPolicy(jobId, patch);
      if (generation !== responseGeneration.current) return;
      if ('error' in saved) setError(saved.error);
      else await loadPreview(jobId, false, generation);
    } catch (caught) {
      if (generation === responseGeneration.current) setError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      if (generation === responseGeneration.current) setBusy(false);
    }
  };

  const apply = async () => {
    if (!jobId) return;
    const generation = responseGeneration.current;
    const returningToResult = step === 'result';
    setBusy(true); setError(null); setStep('applying');
    try {
      const queued = await applyPriceBookImport(jobId, preview?.previewFingerprint);
      if (generation !== responseGeneration.current) return;
      if ('error' in queued) {
        setError(applyRefusal(queued.error));
        setStep(returningToResult ? 'result' : 'preview');
        if (/changed after the preview|fresh preview/i.test(queued.error)) await loadPreview(jobId);
        return;
      }
      // The run is asynchronous; poll the report until every row has an outcome.
      for (let attempt = 0; attempt < 120; attempt += 1) {
        await new Promise((resolve) => setTimeout(resolve, 1500));
        const current = await getPriceBookImportReport(jobId);
        if (generation !== responseGeneration.current) return;
        if ('error' in current) continue;
        if (['completed', 'completed_with_errors', 'failed', 'cancelled'].includes(current.jobState)) {
          if (current.revisionPublished && (current.bookStatus === 'scheduled' || current.bookStatus === 'superseded')) notifyRates();
          setReport(current); setStep('result'); onApplied(); return;
        }
      }
      setError(t('priceBooks.import.errors.slow', { defaultValue: 'The import is still running. Check the price book list in a moment.' })); setStep('preview');
    } catch {
      if (generation !== responseGeneration.current) return;
      // A thrown server action (e.g. the job runner is unavailable) must not leave the dialog on "Applying…".
      setError(t('priceBooks.import.errors.applyFailed', { defaultValue: 'The request did not return a final status. The import may have been saved. Use Check saved import status to reopen this job and see its persisted result.' }));
      setStep(returningToResult ? 'result' : 'preview');
    } finally { if (generation === responseGeneration.current) setBusy(false); }
  };

  const recover = async (recoverJobId: string | null = jobId, expectedGeneration = responseGeneration.current) => {
    if (!recoverJobId) return;
    setBusy(true);
    let resumedOrphan = false;
    try {
      for (let attempt = 0; attempt < 120; attempt += 1) {
        const persisted = await getPriceBookImportReport(recoverJobId);
        if (expectedGeneration !== responseGeneration.current) return;
        if ('error' in persisted) { setError(persisted.error); return; }
        if (persisted.queuedWithoutRunner && !resumedOrphan) {
          // A crash between the queued transition and the runner id leaves
          // nothing to poll. Re-dispatch through the saved reviewed preview.
          resumedOrphan = true;
          const resumed = await resumePriceBookImport(recoverJobId);
          if (expectedGeneration !== responseGeneration.current) return;
          if ('error' in resumed) { setError(applyRefusal(resumed.error)); return; }
          continue;
        }
        if (['completed', 'completed_with_errors', 'failed', 'cancelled'].includes(persisted.jobState)) {
          if (persisted.revisionPublished && (persisted.bookStatus === 'scheduled' || persisted.bookStatus === 'superseded')) notifyRates();
          setReport(persisted); setStep('result'); onApplied(); return;
        }
        if (['needs_configuration', 'ready', 'blocked'].includes(persisted.jobState)) {
          await loadPreview(recoverJobId, false, expectedGeneration);
          return;
        }
        if (!['inspecting', 'preflighting', 'queued', 'applying'].includes(persisted.jobState)) {
          setReport(persisted); setStep('preview');
          setError(t('priceBooks.import.errors.recoveryState', { defaultValue: `Saved job state: ${persisted.jobState}; price book state: ${persisted.bookStatus}. Resume the saved import when ready.`, jobState: persisted.jobState, bookStatus: persisted.bookStatus }));
          return;
        }
        await new Promise((resolve) => setTimeout(resolve, 1500));
      }
      if (expectedGeneration !== responseGeneration.current) return;
      setError(t('priceBooks.import.errors.recoveryPending', { defaultValue: 'The saved import is still queued or applying. Check its status again shortly.' }));
    } catch {
      if (expectedGeneration !== responseGeneration.current) return;
      setError(t('priceBooks.import.errors.recoveryUnavailable', { defaultValue: 'The saved import status could not be reached. Check again shortly; do not upload the same file as a new book.' }));
    } finally { if (expectedGeneration === responseGeneration.current) setBusy(false); }
  };

  const downloadReport = async () => {
    if (!jobId) return;
    const generation = responseGeneration.current;
    const csv = await getPriceBookImportReportCsv(jobId);
    if (generation !== responseGeneration.current) return;
    if (typeof csv !== 'string') return;
    const url = URL.createObjectURL(new Blob([csv], { type: 'text/csv;charset=utf-8' }));
    const link = document.createElement('a');
    link.href = url; link.download = 'price-book-import-report.csv'; link.click();
    URL.revokeObjectURL(url);
  };

  const money = (minor: number | null, rowCurrency: string | null) =>
    minor === null || !rowCurrency ? '—' : format.money(minor, rowCurrency);

  const hasName = name.trim().length > 0;
  const mappedTargets = new Set(Object.values(mapping));
  const hasPriceColumn = [...mappedTargets].some((value) => value === 'price' || value.startsWith('price:'));
  const hasWholesaleColumn = marketplaceSubscriptionsEnabled && (mappedTargets.has('wholesale_cost') || mappedTargets.has('cost'));
  const hasMonetaryColumn = hasPriceColumn || hasWholesaleColumn;
  const hasKeyColumn = ['item_ref', 'sku', 'name'].some((value) => mappedTargets.has(value));
  const mappedMonetaryDestinations = React.useMemo<MarketplaceSpreadsheetMonetaryDestination[]>(() => {
    if (!marketplaceSubscriptionsEnabled) return [];
    const results: MarketplaceSpreadsheetMonetaryDestination[] = [];
    for (const [header, target] of Object.entries(mapping)) {
      if (target === 'price' || target.startsWith('price:')) {
        results.push({
          header,
          target,
          destinationKind: 'catalog_sell_price',
          currencyCode: target.startsWith('price:') ? target.slice(6) : null,
          writesToCatalogSellPrice: true,
          writesToSupplierOfferCost: false,
        });
      } else if (target === 'wholesale_cost' || target === 'cost') {
        results.push({
          header,
          target,
          destinationKind: 'wholesale_cost',
          currencyCode: null,
          writesToCatalogSellPrice: false,
          writesToSupplierOfferCost: true,
        });
      } else if (target === 'suggested_retail') {
        results.push({
          header,
          target,
          destinationKind: 'suggested_retail_reference',
          currencyCode: null,
          writesToCatalogSellPrice: false,
          writesToSupplierOfferCost: false,
        });
      }
    }
    return results;
  }, [mapping, marketplaceSubscriptionsEnabled]);

  /** An amount in the file that is not imported, and why. */
  const refusedAmountText = (column: string, text: string, reason: string): string => reason === 'ambiguous'
    ? tCommon('csvFile.values.ambiguousNumber', {
      defaultValue: '{{column}}: "{{value}}" can mean a decimal number or thousands, so it is not imported. Change the decimal mark, or correct the file.',
      column, value: text,
    })
    : tCommon('csvFile.values.unusableAmount', {
      defaultValue: '{{column}}: "{{value}}" is not an amount that can be used, so it is not imported. Check the decimal mark, or correct the file.',
      column, value: text,
    });
  const refusedCostText = ({ text, reason }: NonNullable<PriceBookPreviewRow['refusedCost']>): string =>
    refusedAmountText(t('priceBooks.import.targets.cost', { defaultValue: 'Cost' }), text, reason);
  // The rows go ahead without these amounts, so they are also listed above the paged tables.
  const refusedAmounts = [
    ...(preview?.rows ?? []).flatMap((row) => row.refusedCost ? [{ sourceRow: row.sourceRow, text: refusedCostText(row.refusedCost) }] : []),
    ...(preview?.marketplacePreview?.rows ?? []).flatMap((row) => row.refusedSuggestedRetail ? [{
      sourceRow: row.sourceRow,
      text: refusedAmountText(
        t('priceBooks.import.marketplace.columns.msrp', { defaultValue: 'Suggested retail (ref only)' }),
        row.refusedSuggestedRetail.text, row.refusedSuggestedRetail.reason,
      ),
    }] : []),
  ].sort((a, b) => a.sourceRow - b.sourceRow);

  const rowColumns: ColumnDefinition<PriceBookPreviewRow>[] = [
    { title: t('priceBooks.import.preview.columns.row', { defaultValue: 'Row' }), dataIndex: 'sourceRow', kind: 'number', keep: 8 },
    { title: t('priceBooks.import.preview.columns.item', { defaultValue: 'Item' }), dataIndex: 'itemName', kind: 'name', keep: 'always', render: (value: string | null) => value ?? '—' },
    { title: t('priceBooks.import.preview.columns.kind', { defaultValue: 'Kind' }), dataIndex: 'itemKind', kind: 'text', keep: 7, render: (value: string | null) => value ? t(`priceBooks.import.kind.${value}`, { defaultValue: value }) : '—' },
    { title: t('priceBooks.import.preview.columns.itemAction', { defaultValue: 'Item action' }), dataIndex: 'itemAction', kind: 'text', keep: 5, render: (value: string | null) => value ? t(`priceBooks.import.itemAction.${value}`, { defaultValue: value }) : '—' },
    { title: t('priceBooks.import.preview.columns.currency', { defaultValue: 'Currency' }), dataIndex: 'currency', kind: 'identifier', keep: 6, render: (value: string | null) => value ?? '—' },
    { title: t('priceBooks.import.preview.columns.current', { defaultValue: 'Current price' }), dataIndex: 'currentRateMinor', kind: 'number', keep: 3, id: 'current', render: (_: number | null, row: PriceBookPreviewRow) => money(row.currentRateMinor, row.currency) },
    { title: t('priceBooks.import.preview.columns.new', { defaultValue: 'New price' }), dataIndex: 'newRateMinor', kind: 'number', keep: 1, id: 'new', render: (_: number | null, row: PriceBookPreviewRow) => money(row.newRateMinor, row.currency) },
    {
      title: t('priceBooks.import.preview.columns.change', { defaultValue: 'Change' }), dataIndex: 'newRateMinor', kind: 'number', keep: 4, id: 'change', sortable: false,
      render: (_: number | null, row: PriceBookPreviewRow) => {
        if (row.currentRateMinor === null || row.newRateMinor === null || !row.currency) return '—';
        const delta = row.newRateMinor - row.currentRateMinor;
        const percent = row.currentRateMinor === 0 ? '' : ` (${delta >= 0 ? '+' : ''}${((delta / row.currentRateMinor) * 100).toFixed(1)}%)`;
        return `${format.moneySigned(delta, row.currency)}${percent}`;
      },
    },
    {
      title: t('priceBooks.import.preview.columns.outcome', { defaultValue: 'Outcome' }), dataIndex: 'outcome', kind: 'longText', keep: 2, id: 'outcome',
      render: (_: string, row: PriceBookPreviewRow) => (
        <div className="space-y-fact">
          <Badge variant={OUTCOME_VARIANT[row.outcome]}>{t(`priceBooks.import.outcome.${row.outcome}`, { defaultValue: row.outcome })}</Badge>
          {row.message && (
            <div className="text-xs text-muted-foreground">
              {row.ambiguousPrice === undefined
                ? row.message
                : refusedAmountText(t('priceBooks.import.targets.price', { defaultValue: 'Price' }), row.ambiguousPrice, 'ambiguous')}
            </div>
          )}
          {row.refusedCost && <div className="text-xs text-muted-foreground">{refusedCostText(row.refusedCost)}</div>}
          {row.candidates.length > 0 && (
            <ul className="list-disc pl-indent text-xs text-muted-foreground">{row.candidates.map((candidate) => <li key={candidate}>{candidate}</li>)}</ul>
          )}
        </div>
      ),
    },
  ];

  // The impact calculation names the rule that governs a rate in English.
  const rateSourceLabel = (source: string): string => {
    switch (source) {
      case 'catalog rate': return t('priceBooks.reactivate.rateSource.catalog', { defaultValue: 'catalog rate' });
      case 'contract override': return t('priceBooks.reactivate.rateSource.contractOverride', { defaultValue: 'contract override' });
      case 'configured usage tiers': return t('priceBooks.reactivate.rateSource.usageTiers', { defaultValue: 'configured usage tiers' });
      default: return source;
    }
  };

  const impactColumns: ColumnDefinition<PriceBookImpactLine>[] = [
    { title: t('priceBooks.import.impact.columns.client', { defaultValue: 'Client' }), dataIndex: 'clientName', kind: 'name', render: (value: string | null) => value ?? '—' },
    { title: t('priceBooks.import.impact.columns.contract', { defaultValue: 'Contract' }), dataIndex: 'contractName', kind: 'text', keep: 2, render: (value: string | null) => value ?? '—' },
    { title: t('priceBooks.import.impact.columns.line', { defaultValue: 'Line' }), dataIndex: 'contractLineName', kind: 'text', keep: 3, render: (value: string | null) => value ?? '—' },
    { title: t('priceBooks.import.impact.columns.basis', { defaultValue: 'Pricing basis' }), dataIndex: 'pricingBasis', kind: 'text', keep: 5, render: (value: string | undefined) => value ? t(`priceBooks.import.basis.${value}`, { defaultValue: value }) : '—' },
    { title: t('priceBooks.import.impact.columns.period', { defaultValue: 'Service period' }), dataIndex: 'servicePeriodStart', kind: 'text', keep: 4, render: (_: string, row: PriceBookImpactLine) => `${row.servicePeriodStart} – ${row.servicePeriodEnd}` },
    { title: t('priceBooks.import.impact.columns.rate', { defaultValue: 'Rate' }), dataIndex: 'currentRateMinor', kind: 'longText', keep: 1, id: 'rate', sortable: false, render: (_: number | null, row: PriceBookImpactLine) => (
      <div className="space-y-fact">{row.rateImpacts?.length ? row.rateImpacts.map((impact) => <div key={`${impact.serviceName}:${impact.rateUnit}`}>
        <div>{t('priceBooks.import.impact.rateLine', {
          defaultValue: '{{service}}: {{current}} → {{next}} / {{unit}}',
          service: impact.serviceName,
          current: money(impact.currentRateMinor, row.currency),
          next: money(impact.newRateMinor, row.currency),
          unit: impact.rateUnit === 'hour'
            ? t('priceBooks.reactivate.rateUnit.hour', { defaultValue: 'hour' })
            : t('priceBooks.reactivate.rateUnit.unit', { defaultValue: 'unit' }),
        })}{impact.rateSource ? ` (${rateSourceLabel(impact.rateSource)})` : ''}</div>
        {impact.userTypeRates?.map((rate) => <div className="pl-inset-x text-xs text-muted-foreground" key={`${impact.serviceName}:${rate.userType}`}>{t('priceBooks.import.impact.userTypeRate', { defaultValue: '{{userType}}: {{rate}} / hour (user-type rate)', userType: rate.userType, rate: money(rate.rateMinor, row.currency) })}</div>)}
        {impact.tierRates?.map((tier) => <div className="pl-inset-x text-xs text-muted-foreground" key={`${impact.serviceName}:${tier.minQuantity}`}>
          {t('priceBooks.import.impact.tierRate', { defaultValue: '{{min}}–{{max}} units: {{rate}} / unit (configured tier)', min: tier.minQuantity, max: tier.maxQuantity ?? '∞', rate: money(tier.rateMinor, row.currency) })}
        </div>)}
      </div>) : `${money(row.currentRateMinor, row.currency)} → ${money(row.newRateMinor, row.currency)}${row.currentRateMinor === null && row.newRateMinor === null ? ` (${row.reason ?? '—'})` : ''}`}
        {row.reason && <div className="text-xs text-muted-foreground">{row.reason}</div>}
        {row.skippedInvoicedPeriods?.map((period) => <div className="text-xs text-muted-foreground" key={`${period.start}/${period.end}`}>{t('priceBooks.import.impact.alreadyInvoiced', { defaultValue: 'Already invoiced: {{start}} – {{end}}', start: period.start, end: period.end })}</div>)}
      </div>
    ) },
  ];

  const visibleRows = (preview?.rows ?? []).filter((row) => outcomeFilter === 'all' || row.outcome === outcomeFilter);
  const isServiceConfigIssue = (code: string) => code.startsWith('CONFIG_SERVICE_') || code === 'CONFIG_PRODUCT_SERVICE_TYPE_REQUIRED';
  const jobBlockers = (preview?.issues ?? []).filter((issue) => issue.severity === 'blocking');
  // The planner's own text for these points at the Migrations "Configure" screen; here the pickers sit just below.
  const blockerMessages = [
    ...(jobBlockers.some((issue) => isServiceConfigIssue(issue.code))
      ? [t('priceBooks.import.config.required', { defaultValue: 'Some rows create new items. Choose a service type (and a billing method for new services) below, then select Update preview.' })]
      : []),
    ...jobBlockers.filter((issue) => !isServiceConfigIssue(issue.code)).map((issue) => issue.message),
  ];

  const impactSections: Array<{ key: 'willChange' | 'custom' | 'unreviewed' | 'excluded'; label: string }> = [
    { key: 'willChange', label: t('priceBooks.import.impact.willChange', { defaultValue: 'Will change' }) },
    { key: 'custom', label: t('priceBooks.import.impact.custom', { defaultValue: 'Keep custom price' }) },
    { key: 'unreviewed', label: t('priceBooks.import.impact.unreviewed', { defaultValue: 'Not yet reviewed' }) },
    { key: 'excluded', label: t('priceBooks.import.impact.excluded', { defaultValue: 'Excluded' }) },
  ];

  return (
    <Dialog id="price-book-import-dialog" isOpen={isOpen} onClose={close} title={t('priceBooks.import.title', { defaultValue: 'New price book from CSV' })} className="max-w-5xl">
      <div className="space-y-field">
        {error && <div className="space-y-head"><Alert id="price-book-import-error" variant="destructive"><AlertDescription>{error}</AlertDescription></Alert>{jobId && <Button id="price-book-check-saved-status" variant="outline" onClick={() => recover(jobId)} disabled={busy}>{t('priceBooks.import.recovery.checkStatus', { defaultValue: 'Check saved import status' })}</Button>}</div>}

        {step === 'upload' && (
          <div className="space-y-field">
            <div>
              <Label htmlFor="price-book-import-file">{t('priceBooks.import.upload.file', { defaultValue: 'CSV or XLSX file' })}</Label>
              <Input id="price-book-import-file" type="file" accept=".csv,.xlsx" onChange={(event) => setFile(event.target.files?.[0] ?? null)} />
            </div>
            <div>
              <Label htmlFor="price-book-import-name">{t('priceBooks.import.upload.name', { defaultValue: 'Price book name' })}</Label>
              <Input id="price-book-import-name" value={name} onChange={(event) => setName(event.target.value)} placeholder={t('priceBooks.import.upload.namePlaceholder', { defaultValue: 'e.g. 2025' })} />
            </div>
            <div className="grid grid-cols-2 gap-field">
              <div>
                <Label htmlFor="price-book-effective-date">{t('priceBooks.import.upload.effectiveDate', { defaultValue: 'Effective date' })}</Label>
                <DatePicker id="price-book-effective-date" value={effectiveDate} onChange={setEffectiveDate} />
              </div>
              <div>
                <Label htmlFor="price-book-import-currency">{t('priceBooks.import.upload.currency', { defaultValue: 'Currency for blank currency cells' })}</Label>
                <CurrencyPicker id="price-book-import-currency" value={currency || tenantCurrency} onValueChange={setCurrency} />
              </div>
            </div>
            <DialogFooter>
              <Button id="price-book-import-cancel" variant="outline" onClick={close}>{t('priceBooks.import.cancel', { defaultValue: 'Cancel' })}</Button>
              <Button id="price-book-import-inspect" onClick={() => inspect()} disabled={!file || !hasName || busy}>{t('priceBooks.import.next', { defaultValue: 'Next' })}</Button>
            </DialogFooter>
          </div>
        )}

        {step === 'map' && (
          <div className="space-y-block">
            <p className="text-sm text-muted-foreground">{t('priceBooks.import.map.help', { defaultValue: 'Check which column holds what. Columns set to "Ignore" are not imported.' })}</p>
            {csvFormat && (
              <CsvFileFormatControls
                id="price-book-import"
                format={csvFormat.current} detected={csvFormat.detected} onChange={inspect}
                sampleRows={sampleRows.map((row) => headers.map((header) => row[header] ?? ''))}
                showDecimalMark disabled={busy}
              />
            )}
            <SpreadsheetColumnMappingStep
              id="price-book-import-mapping"
              headers={headers} sampleRows={sampleRows} targets={targets} mapping={mapping} onMappingChange={setMapping}
              labels={{
                sourceColumn: t('priceBooks.import.map.sourceColumn', { defaultValue: 'Column in file' }),
                sampleValues: t('priceBooks.import.map.sampleValues', { defaultValue: 'Sample values' }),
                mapsTo: t('priceBooks.import.map.mapsTo', { defaultValue: 'Maps to' }),
                ignoreColumn: t('priceBooks.import.map.ignore', { defaultValue: 'Ignore' }),
              }}
            />
            {marketplaceSubscriptionsEnabled && mappedMonetaryDestinations.length > 0 && (
              <MarketplaceMonetaryDestinationsBanner destinations={mappedMonetaryDestinations} />
            )}
            {(!hasMonetaryColumn || !hasKeyColumn) && (
              <Alert id="price-book-import-map-warning" variant="warning"><AlertDescription>{t('priceBooks.import.map.required', { defaultValue: 'Map a price column and at least one of SKU, name or item ref.' })}</AlertDescription></Alert>
            )}
            <DialogFooter className="justify-between">
              <Button id="price-book-import-back-upload" variant="outline" onClick={() => setStep('upload')}>{t('priceBooks.import.back', { defaultValue: 'Back' })}</Button>
              <Button id="price-book-import-upload" onClick={upload} disabled={busy || !hasMonetaryColumn || !hasKeyColumn}>{t('priceBooks.import.map.preview', { defaultValue: 'Preview' })}</Button>
            </DialogFooter>
          </div>
        )}

        {step === 'preview' && preview && (
          <div className="space-y-field">
            <Alert id="price-book-preview-no-writes" variant="info"><AlertDescription>{t('priceBooks.import.preview.noWrites', { defaultValue: 'This is a preview. Nothing has been written to the catalog yet.' })}</AlertDescription></Alert>
            <div id="price-book-preview-counts" className="flex flex-wrap gap-toolbar">
              {OUTCOMES.map((outcome) => (
                <Badge key={outcome} variant={OUTCOME_VARIANT[outcome]}>{t(`priceBooks.import.outcome.${outcome}`, { defaultValue: outcome })}: {preview.counts[outcome]}</Badge>
              ))}
            </div>
            {jobBlockers.length > 0 && (
              <Alert id="price-book-job-blockers" variant="destructive"><AlertDescription><ul className="list-disc pl-indent">{blockerMessages.map((message) => <li key={message}>{message}</li>)}</ul></AlertDescription></Alert>
            )}
            {needsServiceConfig && (
              <div className="grid grid-cols-3 items-end gap-field">
                <div>
                  <Label htmlFor="price-book-service-type">{t('priceBooks.import.config.serviceType', { defaultValue: 'Service type for new items' })}</Label>
                  <CustomSelect
                    id="price-book-service-type" value={serviceTypeId} onValueChange={setServiceTypeId}
                    placeholder={t('priceBooks.import.config.serviceTypePlaceholder', { defaultValue: 'Select a service type' })}
                    options={serviceTypes.map((type) => ({ value: type.id, label: type.name }))}
                  />
                </div>
                <div>
                  <Label htmlFor="price-book-billing-method">{t('priceBooks.import.config.billingMethod', { defaultValue: 'Billing method for new services' })}</Label>
                  <CustomSelect
                    id="price-book-billing-method" value={billingMethod} onValueChange={(value) => setBillingMethod(value as 'fixed' | 'hourly' | 'usage')}
                    options={(['fixed', 'hourly', 'usage'] as const).map((method) => ({ value: method, label: t(`priceBooks.import.config.method.${method}`, { defaultValue: method }) }))}
                  />
                </div>
                <Button id="price-book-save-config" variant="outline" onClick={saveConfigAndRefresh} disabled={busy || !serviceTypeId}>{t('priceBooks.import.config.save', { defaultValue: 'Update preview' })}</Button>
              </div>
            )}
            {preview.blockedRowCount > 0 && (
              <Alert id="price-book-blocked-rows" variant="warning"><AlertDescription>{t('priceBooks.import.preview.blocked', { defaultValue: '{{count}} rows will not be imported. Fix the file and upload it again, or apply the rest.', count: preview.blockedRowCount })}</AlertDescription></Alert>
            )}
            {refusedAmounts.length > 0 && (
              <Alert id="price-book-refused-amounts" variant="warning">
                <AlertDescription>
                  <ul className="max-h-40 overflow-y-auto">
                    {refusedAmounts.map(({ sourceRow, text }, index) => (
                      <li key={index}>{tImport('importExport.migration.conversion.row', { defaultValue: 'Row {{row}}', row: sourceRow })}: {text}</li>
                    ))}
                  </ul>
                </AlertDescription>
              </Alert>
            )}
            <div className="max-w-xs">
              <CustomSelect
                id="price-book-preview-outcome-filter" value={outcomeFilter} onValueChange={setOutcomeFilter}
                options={[{ value: 'all', label: t('priceBooks.import.preview.allOutcomes', { defaultValue: 'All outcomes' }) }, ...OUTCOMES.map((outcome) => ({ value: outcome, label: t(`priceBooks.import.outcome.${outcome}`, { defaultValue: outcome }) }))]}
              />
            </div>
            <DataTable id="price-book-preview-grid" data={visibleRows} columns={rowColumns} pagination pageSize={10} />

            <div id="price-book-contract-impact" className="space-y-block">
              <h3 className="text-base font-semibold">{t('priceBooks.import.impact.title', { defaultValue: 'Contract impact' })}</h3>
              {impactSections.map(({ key, label }) => (
                <details key={key} id={`price-book-impact-${key}`} className="rounded border p-inset">
                  <summary className="cursor-pointer text-sm font-medium">{label} ({preview.impact[key].length})</summary>
                  {preview.impact[key].length > 0 && <DataTable id={`price-book-impact-${key}-table`} data={preview.impact[key]} columns={impactColumns} pagination pageSize={10} />}
                </details>
              ))}
              {Object.entries(preview.impact.totalMonthlyDeltaByCurrency).map(([code, delta]) => (
                <p key={code} className="text-sm">{t('priceBooks.import.impact.monthly', { defaultValue: 'Monthly revenue change ({{currency}}): {{amount}}', currency: code, amount: format.moneySigned(delta, code) })}</p>
              ))}
            </div>

            {marketplaceSubscriptionsEnabled && preview.marketplacePreview && (
              <MarketplacePriceBookPreviewPanel
                preview={preview.marketplacePreview}
                busy={busy}
                onSelectDefaultAuthority={(policy) =>
                  void saveMarketplaceAuthorityAndRefresh({ defaultCostAuthorityPolicy: policy })
                }
                onSelectRowAuthority={(sourceRow, policy) =>
                  void saveMarketplaceAuthorityAndRefresh({
                    rowAuthorityPolicies: { [String(sourceRow)]: policy },
                  })
                }
              />
            )}

            <DialogFooter className="justify-between">
              <Button id="price-book-import-back-map" variant="outline" onClick={() => setStep('map')}>{t('priceBooks.import.back', { defaultValue: 'Back' })}</Button>
              <Button
                id="price-book-apply"
                onClick={apply}
                disabled={
                  busy ||
                  jobBlockers.length > 0 ||
                  Boolean(marketplaceSubscriptionsEnabled && preview.marketplacePreview?.hasUnresolvedAuthorityConflicts)
                }
              >
                {t('priceBooks.import.apply', { defaultValue: 'Apply price book' })}
              </Button>
            </DialogFooter>
          </div>
        )}

        {step === 'applying' && <p id="price-book-applying" className="text-sm">{t('priceBooks.import.applying', { defaultValue: 'Applying the price book…' })}</p>}

        {step === 'result' && report && (
          <div className="space-y-field">
            {report.publicationMessage && <Alert id="price-book-publication-status" variant="warning"><AlertDescription>{report.publicationMessage}</AlertDescription></Alert>}
            {!report.publicationMessage && report.bookStatus !== 'scheduled' && report.bookStatus !== 'superseded' && <Alert id="price-book-publication-status" variant="warning"><AlertDescription>{t('priceBooks.import.result.notPublished', { defaultValue: 'Import state: {{jobState}}; price book state: {{bookStatus}}. Reopen this job or retry after resolving the reported issue.', jobState: report.jobState, bookStatus: report.bookStatus })}</AlertDescription></Alert>}
            {(['failed', 'cancelled'].includes(report.jobState)
              || (report.jobState === 'completed_with_errors' && !report.revisionPublished && report.rows.some((row) => !row.result.startsWith('blocked:'))))
              && report.bookStatus !== 'discarded'
              && <Button id="price-book-resume-import" variant="outline" onClick={() => { if (jobId) void loadPreview(jobId, true); }} disabled={busy}>{t('priceBooks.import.resume', { defaultValue: 'Review and resume saved import' })}</Button>}
            <div id="price-book-result-counts" className="flex flex-wrap gap-toolbar">
              {Object.entries(report.counts).map(([key, count]) => <Badge key={key} variant="secondary">{t(`priceBooks.import.result.${key}`, { defaultValue: key })}: {count}</Badge>)}
            </div>
            <DialogFooter className="justify-between">
              <Button id="price-book-download-report" variant="outline" onClick={downloadReport}>{t('priceBooks.import.result.download', { defaultValue: 'Download report' })}</Button>
              <Button id="price-book-import-done" onClick={close}>{t('priceBooks.import.result.done', { defaultValue: 'Done' })}</Button>
            </DialogFooter>
          </div>
        )}
      </div>
    </Dialog>
  );
}
