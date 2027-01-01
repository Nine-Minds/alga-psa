'use client';

import { useCatalogRateNotifier } from '@alga-psa/ui/lib/catalogRateNotifications';

import React, { useCallback, useEffect, useMemo, useState } from 'react';
import toast from 'react-hot-toast';
import type { TFunction } from 'i18next';
import { DollarSign, Eye, Link2, Plus, RefreshCw } from 'lucide-react';
import { Button } from '@alga-psa/ui/components/Button';
import { Input } from '@alga-psa/ui/components/Input';
import { Label } from '@alga-psa/ui/components/Label';
import { Badge } from '@alga-psa/ui/components/Badge';
import { Alert, AlertDescription } from '@alga-psa/ui/components/Alert';
import { DataTable } from '@alga-psa/ui/components/DataTable';
import { Dialog, DialogContent } from '@alga-psa/ui/components/Dialog';
import CustomSelect from '@alga-psa/ui/components/CustomSelect';
import CurrencyPicker from '@alga-psa/ui/components/CurrencyPicker';
import { CurrencyInput } from '@alga-psa/ui/components/CurrencyInput';
import LoadingIndicator from '@alga-psa/ui/components/LoadingIndicator';
import { DatePicker } from '@alga-psa/ui/components/DatePicker';
import { dateFromString, dateToString } from '@alga-psa/ui/lib/dateInput';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { useCurrencyFormat } from '@alga-psa/ui/lib/currency/useCurrencyFormat';
import {
  getErrorMessage,
  isActionMessageError,
  isActionPermissionError,
} from '@alga-psa/ui/lib/errorHandling';
import type { ColumnDefinition } from '@alga-psa/types';
import {
  applyProductCatalogPricingAction,
  assignProductPricingPolicyAction,
  deactivatePricingPolicyAssignmentAction,
  getProductMarketplaceOverviewAction,
  linkSupplierOfferToProductAction,
  previewProductCatalogPricingAction,
  recordManualSupplierCostAction,
  setOfferCostAuthorityPolicyAction,
  type ProductMarketplaceOverview,
  type ProductSupplierOfferSummary,
} from '../../lib/actions/marketplace/marketplaceCatalogActions';
import type {
  CatalogPricingPublicationPreview,
  MarketplaceCostSourceKind,
  MarketplaceRepricingTiming,
} from '../../lib/integrations/marketplace';
import { formatDecimalMoney, formatIsoDateShort, formatRatePercent } from './marketplaceFormatting';
import { costSourceLabel } from './marketplaceLabels';

export interface ProductMarketplacePanelProps {
  serviceId: string;
  onCatalogPriceApplied?: () => void;
}

const NONE_VALUE = '__none__';
const isReturnedError = (value: unknown) =>
  isActionMessageError(value) || isActionPermissionError(value);

// Stored codes stay untouched; an unknown code is shown as it is.
function costStatusLabel(t: TFunction, value: string): string {
  switch (value) {
    case 'missing':
      return t('marketplace.product.costStatus.missing', { defaultValue: 'Missing' });
    case 'authority_conflict':
      return t('marketplace.product.costStatus.authority_conflict', {
        defaultValue: 'Authority conflict',
      });
    case 'currency_conflict':
      return t('marketplace.product.costStatus.currency_conflict', {
        defaultValue: 'Currency conflict',
      });
    default:
      return value;
  }
}

function previewStatusLabel(t: TFunction, value: string): string {
  switch (value) {
    case 'ready':
      return t('marketplace.product.previewStatus.ready', { defaultValue: 'Ready' });
    case 'already_applied':
      return t('marketplace.product.previewStatus.already_applied', { defaultValue: 'Already applied' });
    case 'noop_no_policy':
      return t('marketplace.product.previewStatus.noop_no_policy', {
        defaultValue: 'No change (no policy)',
      });
    case 'blocked':
      return t('marketplace.product.previewStatus.blocked', { defaultValue: 'Blocked' });
    default:
      return value;
  }
}

function reviewIssueLabel(t: TFunction, value: string): string {
  switch (value) {
    case 'missing_cost':
      return t('marketplace.reviewIssueCodes.missing_cost', { defaultValue: 'Missing cost' });
    case 'unit_mismatch':
      return t('marketplace.reviewIssueCodes.unit_mismatch', { defaultValue: 'Unit mismatch' });
    case 'currency_mismatch':
      return t('marketplace.reviewIssueCodes.currency_mismatch', { defaultValue: 'Currency mismatch' });
    case 'invalid_margin':
      return t('marketplace.reviewIssueCodes.invalid_margin', { defaultValue: 'Invalid margin' });
    case 'ambiguous_authority':
      return t('marketplace.reviewIssueCodes.ambiguous_authority', {
        defaultValue: 'Ambiguous authority',
      });
    case 'competing_price_book':
      return t('marketplace.reviewIssueCodes.competing_price_book', {
        defaultValue: 'Competing price book',
      });
    case 'pending_manual_revision':
      return t('marketplace.reviewIssueCodes.pending_manual_revision', {
        defaultValue: 'Pending manual revision',
      });
    case 'concurrent_policy_edit':
      return t('marketplace.reviewIssueCodes.concurrent_policy_edit', {
        defaultValue: 'Concurrent policy edit',
      });
    case 'billed_period_protected':
      return t('marketplace.reviewIssueCodes.billed_period_protected', {
        defaultValue: 'Billed period protected',
      });
    case 'shared_template_conflict':
      return t('marketplace.reviewIssueCodes.shared_template_conflict', {
        defaultValue: 'Shared template conflict',
      });
    case 'unauthorized_auto_apply':
      return t('marketplace.reviewIssueCodes.unauthorized_auto_apply', {
        defaultValue: 'Unauthorized automatic repricing',
      });
    case 'ineligible_target':
      return t('marketplace.reviewIssueCodes.ineligible_target', { defaultValue: 'Ineligible target' });
    default:
      return value;
  }
}

function policyRateLabel(t: TFunction, pricingMode: string, rate: string): string {
  switch (pricingMode) {
    case 'markup':
      return t('marketplace.policies.modeSummary.markup', { defaultValue: 'Markup {{rate}}', rate });
    case 'target_margin':
      return t('marketplace.policies.modeSummary.targetMargin', {
        defaultValue: 'Target margin {{rate}}',
        rate,
      });
    default:
      return `${pricingMode} ${rate}`;
  }
}

export default function ProductMarketplacePanel({
  serviceId,
  onCatalogPriceApplied,
}: ProductMarketplacePanelProps): React.JSX.Element {
  const notifyRates = useCatalogRateNotifier();
  const { t } = useTranslation('msp/billing-settings');
  const format = useCurrencyFormat();
  const [overview, setOverview] = useState<ProductMarketplaceOverview | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  // Link offer dialog state
  const [linkDialogOpen, setLinkDialogOpen] = useState(false);
  const [linkExistingOfferId, setLinkExistingOfferId] = useState(NONE_VALUE);
  const [newOfferVendorId, setNewOfferVendorId] = useState(NONE_VALUE);
  const [newOfferName, setNewOfferName] = useState('');
  const [newOfferCode, setNewOfferCode] = useState('');
  const [newBillingTerm, setNewBillingTerm] = useState('monthly');
  const [newCommitmentTerm, setNewCommitmentTerm] = useState('annual');
  const [newOfferCurrency, setNewOfferCurrency] = useState(format.currencyCode);
  const [newOfferAuthority, setNewOfferAuthority] = useState(NONE_VALUE);

  // Manual cost dialog state
  const [manualCostOffer, setManualCostOffer] = useState<ProductSupplierOfferSummary | null>(null);
  const [manualUnitCost, setManualUnitCost] = useState<number | undefined>(undefined);
  const [manualCurrency, setManualCurrency] = useState(format.currencyCode);
  const [manualUnit, setManualUnit] = useState('seat');
  const [manualEffectiveStart, setManualEffectiveStart] = useState(
    new Date().toISOString().slice(0, 10)
  );
  const [manualNote, setManualNote] = useState('');

  // Product pricing policy assignment state
  const [selectedPolicyId, setSelectedPolicyId] = useState(NONE_VALUE);
  const [selectedOfferBasisId, setSelectedOfferBasisId] = useState(NONE_VALUE);
  const [selectedAuthorityOverride, setSelectedAuthorityOverride] = useState(NONE_VALUE);
  const [selectedTimingOverride, setSelectedTimingOverride] = useState(NONE_VALUE);
  const [publishEffectiveDate, setPublishEffectiveDate] = useState(
    new Date().toISOString().slice(0, 10)
  );
  const [catalogPreview, setCatalogPreview] = useState<CatalogPricingPublicationPreview | null>(null);

  const loadOverview = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await getProductMarketplaceOverviewAction(serviceId);
      if (isReturnedError(res)) {
        setError(getErrorMessage(res));
        setOverview(null);
        return;
      }
      setOverview(res);
      setSelectedPolicyId(res.activeAssignment?.policyId ?? NONE_VALUE);
      setSelectedOfferBasisId(res.activeAssignment?.supplierOfferId ?? NONE_VALUE);
      setSelectedAuthorityOverride(res.activeAssignment?.costAuthorityPolicy ?? NONE_VALUE);
      setSelectedTimingOverride(res.activeAssignment?.repricingTimingOverride ?? NONE_VALUE);
      setManualUnit(res.unitOfMeasure || 'seat');
    } catch (err) {
      setError(getErrorMessage(err));
    } finally {
      setLoading(false);
    }
  }, [serviceId]);

  useEffect(() => {
    void loadOverview();
  }, [loadOverview]);

  const handleAuthorityChange = async (
    offer: ProductSupplierOfferSummary,
    nextPolicy: string
  ) => {
    setBusy(true);
    try {
      const policy = nextPolicy === NONE_VALUE ? null : (nextPolicy as MarketplaceCostSourceKind);
      const res = await setOfferCostAuthorityPolicyAction(offer.supplierOfferId, policy);
      if (isReturnedError(res)) {
        toast.error(getErrorMessage(res));
      } else {
        toast.success(
          t('marketplace.product.toast.authorityUpdated', {
            defaultValue: 'Source-of-authority policy updated. All competing cost observations remain preserved.',
          })
        );
        setCatalogPreview(null);
        await loadOverview();
      }
    } finally {
      setBusy(false);
    }
  };

  const handleLinkOfferSubmit = async (event: React.FormEvent) => {
    event.preventDefault();
    setBusy(true);
    try {
      const authority =
        newOfferAuthority === NONE_VALUE ? null : (newOfferAuthority as MarketplaceCostSourceKind);
      const res = await linkSupplierOfferToProductAction(
        linkExistingOfferId !== NONE_VALUE
          ? {
              serviceId,
              existingSupplierOfferId: linkExistingOfferId,
              costAuthorityPolicy: authority,
            }
          : {
              serviceId,
              vendorId: newOfferVendorId === NONE_VALUE ? null : newOfferVendorId,
              offerName: newOfferName.trim(),
              externalOfferCode: newOfferCode.trim() || null,
              billingTerm: newBillingTerm.trim() || null,
              commitmentTerm: newCommitmentTerm.trim() || null,
              unitOfMeasure: overview?.unitOfMeasure ?? 'seat',
              currencyCode: newOfferCurrency || null,
              costAuthorityPolicy: authority,
            }
      );
      if (isReturnedError(res)) {
        toast.error(getErrorMessage(res));
      } else {
        toast.success(
          t('marketplace.product.toast.offerLinked', { defaultValue: 'Supplier offer linked to product.' })
        );
        setLinkDialogOpen(false);
        setNewOfferName('');
        setNewOfferCode('');
        setLinkExistingOfferId(NONE_VALUE);
        await loadOverview();
      }
    } finally {
      setBusy(false);
    }
  };

  const handleManualCostSubmit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!manualCostOffer) return;
    if (manualUnitCost === undefined || manualUnitCost < 0) {
      toast.error(t('marketplace.product.errors.invalidCost', { defaultValue: 'Enter a non-negative unit cost.' }));
      return;
    }
    if (!manualNote.trim()) {
      toast.error(
        t('marketplace.product.errors.noteRequired', {
          defaultValue: 'Provide an attribution note explaining the manual wholesale cost.',
        })
      );
      return;
    }
    setBusy(true);
    try {
      const digits = format.fractionDigits(manualCurrency);
      const res = await recordManualSupplierCostAction({
        supplierOfferId: manualCostOffer.supplierOfferId,
        unitCost: manualUnitCost.toFixed(digits),
        currencyCode: manualCurrency,
        unit: manualUnit.trim() || overview?.unitOfMeasure || 'seat',
        effectiveStart: manualEffectiveStart,
        attributionNote: manualNote.trim(),
      });
      if (isReturnedError(res)) {
        toast.error(getErrorMessage(res));
      } else {
        toast.success(
          t('marketplace.product.toast.manualCostSaved', { defaultValue: 'Attributed manual cost recorded.' })
        );
        setManualCostOffer(null);
        setManualUnitCost(undefined);
        setManualNote('');
        setCatalogPreview(null);
        await loadOverview();
      }
    } finally {
      setBusy(false);
    }
  };

  const handleSaveProductPolicy = async () => {
    setBusy(true);
    try {
      if (selectedPolicyId === NONE_VALUE) {
        if (overview?.activeAssignment) {
          const res = await deactivatePricingPolicyAssignmentAction(
            overview.activeAssignment.assignmentId
          );
          if (isReturnedError(res)) {
            toast.error(getErrorMessage(res));
            return;
          }
          toast.success(
            t('marketplace.product.toast.policyRemoved', { defaultValue: 'Product pricing policy cleared.' })
          );
          setCatalogPreview(null);
          await loadOverview();
        }
        return;
      }

      const res = await assignProductPricingPolicyAction({
        serviceId,
        policyId: selectedPolicyId,
        supplierOfferId: selectedOfferBasisId === NONE_VALUE ? null : selectedOfferBasisId,
        costAuthorityPolicy:
          selectedAuthorityOverride === NONE_VALUE
            ? null
            : (selectedAuthorityOverride as MarketplaceCostSourceKind),
        repricingTimingOverride:
          selectedTimingOverride === NONE_VALUE
            ? null
            : (selectedTimingOverride as MarketplaceRepricingTiming),
      });
      if (isReturnedError(res)) {
        toast.error(getErrorMessage(res));
      } else {
        toast.success(
          t('marketplace.product.toast.policyAssigned', { defaultValue: 'Product pricing policy saved.' })
        );
        setCatalogPreview(null);
        await loadOverview();
      }
    } finally {
      setBusy(false);
    }
  };

  const handlePreviewPublication = async () => {
    setBusy(true);
    try {
      const res = await previewProductCatalogPricingAction({
        serviceId,
        effectiveDate: publishEffectiveDate,
        supplierOfferId: selectedOfferBasisId === NONE_VALUE ? null : selectedOfferBasisId,
        costAuthorityOverride:
          selectedAuthorityOverride === NONE_VALUE
            ? null
            : (selectedAuthorityOverride as MarketplaceCostSourceKind),
      });
      if (isReturnedError(res)) {
        toast.error(getErrorMessage(res));
      } else {
        setCatalogPreview(res);
      }
    } finally {
      setBusy(false);
    }
  };

  const handleApplyPublication = async () => {
    if (!catalogPreview) return;
    setBusy(true);
    try {
      const res = await applyProductCatalogPricingAction({
        serviceId,
        effectiveDate: publishEffectiveDate,
        supplierOfferId: selectedOfferBasisId === NONE_VALUE ? null : selectedOfferBasisId,
        costAuthorityOverride:
          selectedAuthorityOverride === NONE_VALUE
            ? null
            : (selectedAuthorityOverride as MarketplaceCostSourceKind),
        expectedPreviewToken: catalogPreview.previewToken,
      });
      if (isReturnedError(res)) {
        toast.error(getErrorMessage(res));
      } else if (res.status === 'blocked') {
        toast.error(
          res.issues[0]?.summary ??
            t('marketplace.product.errors.publishBlocked', {
              defaultValue: 'Catalogue publication blocked by review conflict.',
            })
        );
      } else {
        toast.success(
          res.alreadyApplied
            ? t('marketplace.product.toast.alreadyPublished', {
                defaultValue: 'Catalogue price was already published (idempotent no-op).',
              })
            : t('marketplace.product.toast.published', { defaultValue: 'Catalogue price published.' })
        );
        if (!res.alreadyApplied) notifyRates(serviceId);
        await loadOverview();
        onCatalogPriceApplied?.();
      }
    } finally {
      setBusy(false);
    }
  };

  const offerColumns: ColumnDefinition<ProductSupplierOfferSummary>[] = useMemo(
    () => [
      {
        title: t('marketplace.product.offers.vendor', { defaultValue: 'Vendor' }),
        dataIndex: 'vendorName',
        kind: 'text',
        keep: 3,
        render: (val: string | null) => val || '—',
      },
      {
        title: t('marketplace.product.offers.offer', { defaultValue: 'Offer / SKU' }),
        dataIndex: 'offerName',
        kind: 'name',
        keep: 'always',
        render: (_: unknown, row) => (
          <div>
            <div className="font-medium text-[rgb(var(--color-text-900))]">{row.offerName}</div>
            {row.externalOfferCode && (
              <div className="text-xs font-identifier text-[rgb(var(--color-text-600))]">
                {row.externalOfferCode}
              </div>
            )}
          </div>
        ),
      },
      {
        title: t('marketplace.product.offers.term', { defaultValue: 'Term' }),
        dataIndex: 'commitmentTerm',
        kind: 'text',
        keep: 2,
        render: (_: unknown, row) =>
          [row.commitmentTerm, row.billingTerm].filter(Boolean).join(' / ') || '—',
      },
      {
        title: t('marketplace.product.offers.effectiveCost', { defaultValue: 'Effective wholesale cost' }),
        dataIndex: 'effectiveUnitCost',
        kind: 'status',
        keep: 1,
        render: (_: unknown, row) => (
          <div className="space-y-fact">
            {row.effectiveCostStatus === 'resolved' ? (
              <div className="font-medium tabular-nums">
                {formatDecimalMoney(format, row.effectiveUnitCost, row.effectiveCurrencyCode)}
                {row.effectiveUnit ? ` / ${row.effectiveUnit}` : ''}
              </div>
            ) : (
              <Badge variant={row.effectiveCostStatus === 'missing' ? 'default-muted' : 'warning'}>
                {costStatusLabel(t, row.effectiveCostStatus)}
              </Badge>
            )}
            {row.governingSource && (
              <div className="text-xs text-[rgb(var(--color-text-600))]">
                {t('marketplace.product.offers.governing', {
                  defaultValue: 'Governing: {{source}}',
                  source: costSourceLabel(t, row.governingSource),
                })}
              </div>
            )}
            {row.competingSources.length > 1 && (
              <Badge variant="warning">
                {t('marketplace.product.offers.competingSources', {
                  defaultValue: 'Competing: {{sources}}',
                  sources: row.competingSources.map((source) => costSourceLabel(t, source)).join(', '),
                })}
              </Badge>
            )}
            {row.suggestedRetailReference && (
              <div className="text-xs text-[rgb(var(--color-text-500))]">
                {t('marketplace.product.offers.msrpRef', {
                  defaultValue: 'MSRP ref: {{amount}}',
                  amount: formatDecimalMoney(
                    format,
                    row.suggestedRetailReference.amount,
                    row.suggestedRetailReference.currencyCode
                  ),
                })}
              </div>
            )}
          </div>
        ),
      },
      {
        title: t('marketplace.product.offers.authorityPolicy', { defaultValue: 'Source of authority' }),
        dataIndex: 'costAuthorityPolicy',
        kind: 'control',
        keep: 4,
        sortable: false,
        render: (_: unknown, row) => (
          <CustomSelect
            id={`product-offer-authority-${row.offerKey}`}
            value={row.costAuthorityPolicy ?? NONE_VALUE}
            onValueChange={(value) => void handleAuthorityChange(row, value)}
            disabled={busy}
            options={[
              { value: NONE_VALUE, label: t('marketplace.product.offers.authorityUnset', { defaultValue: 'Not set' }) },
              { value: 'provider_api', label: costSourceLabel(t, 'provider_api') },
              { value: 'csv_import', label: costSourceLabel(t, 'csv_import') },
              { value: 'statement', label: costSourceLabel(t, 'statement') },
              { value: 'manual', label: costSourceLabel(t, 'manual') },
            ]}
          />
        ),
      },
      {
        title: '',
        dataIndex: 'offerKey',
        kind: 'actions',
        keep: 'always',
        id: 'offer-actions',
        sortable: false,
        render: (_: unknown, row) => (
          <Button
            id={`product-offer-manual-cost-${row.offerKey}`}
            type="button"
            variant="outline"
            size="sm"
            onClick={() => {
              setManualCostOffer(row);
              setManualCurrency(row.effectiveCurrencyCode || row.currencyCode || format.currencyCode);
              setManualUnit(row.effectiveUnit || row.unitOfMeasure || overview?.unitOfMeasure || 'seat');
              setManualEffectiveStart(new Date().toISOString().slice(0, 10));
              setManualNote('');
            }}
          >
            <DollarSign className="mr-1 h-3.5 w-3.5" />
            {t('marketplace.product.offers.recordManualCost', { defaultValue: 'Manual cost' })}
          </Button>
        ),
      },
    ],
    [busy, format, overview?.unitOfMeasure, t]
  );

  if (loading) {
    return (
      <div className="rounded-lg border border-[rgb(var(--color-border-200))] bg-[rgb(var(--color-card))] p-tile">
        <LoadingIndicator
          text={t('marketplace.product.loading', { defaultValue: 'Loading supplier offers & pricing rules...' })}
          spinnerProps={{ size: 'sm' }}
        />
      </div>
    );
  }

  if (error || !overview) {
    return (
      <Alert id="product-marketplace-error" variant="destructive">
        <AlertDescription>
          {error ?? t('marketplace.product.errors.loadFailed', {
            defaultValue: 'Unable to load marketplace product configuration.',
          })}
        </AlertDescription>
      </Alert>
    );
  }

  return (
    <div
      id="product-marketplace-panel"
      className="space-y-field rounded-lg border border-[rgb(var(--color-border-200))] bg-[rgb(var(--color-card))] p-tile"
    >
      <div className="flex items-center justify-between">
        <div>
          <h3 className="text-sm font-semibold text-[rgb(var(--color-text-900))]">
            {t('marketplace.product.title', { defaultValue: 'Supplier offers & marketplace pricing' })}
          </h3>
          <p className="text-xs text-[rgb(var(--color-text-600))]">
            {t('marketplace.product.subtitle', {
              defaultValue:
                'Map multiple distributor SKUs and terms to this product, choose cost authority when sources compete, and preview rule-driven sell prices.',
            })}
          </p>
        </div>
        <div className="flex items-center gap-toolbar">
          <Button
            id="product-marketplace-refresh"
            type="button"
            variant="outline"
            size="sm"
            onClick={() => void loadOverview()}
            disabled={busy}
          >
            <RefreshCw className="h-3.5 w-3.5" />
          </Button>
          <Button
            id="product-marketplace-link-offer"
            type="button"
            variant="outline"
            size="sm"
            onClick={() => {
              setNewOfferCurrency(format.currencyCode);
              setLinkDialogOpen(true);
            }}
          >
            <Link2 className="mr-1.5 h-3.5 w-3.5" />
            {t('marketplace.product.actions.linkOffer', { defaultValue: 'Link supplier offer' })}
          </Button>
        </div>
      </div>

      {/* Linked Supplier Offers */}
      {overview.offers.length === 0 ? (
        <p className="text-xs text-[rgb(var(--color-text-500))]">
          {t('marketplace.product.offers.empty', {
            defaultValue: 'No marketplace supplier offers are linked to this product yet.',
          })}
        </p>
      ) : (
        <DataTable
          id="product-marketplace-offers-table"
          data={overview.offers}
          columns={offerColumns}
          pagination={false}
        />
      )}

      {/* Active Product Pricing Policy Assignment */}
      <div className="space-y-field border-t border-[rgb(var(--color-border-200))] pt-block">
        <div className="flex items-center justify-between">
          <h4 className="text-xs font-semibold uppercase tracking-wide text-[rgb(var(--color-text-700))]">
            {t('marketplace.product.policy.title', { defaultValue: 'Product pricing policy' })}
          </h4>
          {overview.activeAssignment && (
            <Badge variant="info">
              {overview.activeAssignment.policyName}{' '}
              {overview.activeAssignment.rateDecimal
                ? `(${formatRatePercent(overview.activeAssignment.rateDecimal)})`
                : ''}
            </Badge>
          )}
        </div>

        <div className="grid grid-cols-1 gap-field md:grid-cols-2">
          <div>
            <Label htmlFor="product-marketplace-policy-select">
              {t('marketplace.product.policy.selectPolicy', { defaultValue: 'Pricing policy' })}
            </Label>
            <CustomSelect
              id="product-marketplace-policy-select"
              value={selectedPolicyId}
              onValueChange={setSelectedPolicyId}
              options={[
                {
                  value: NONE_VALUE,
                  label: t('marketplace.product.policy.none', { defaultValue: 'None (manual catalogue pricing)' }),
                },
                ...overview.policies.map((p) => ({
                  value: p.policy.policyId,
                  label: `${p.policy.displayName}${
                    p.effectiveVersion?.rate_decimal
                      ? ` (${policyRateLabel(t, p.effectiveVersion.pricing_mode, formatRatePercent(p.effectiveVersion.rate_decimal))})`
                      : ''
                  }`,
                })),
              ]}
            />
          </div>

          <div>
            <Label htmlFor="product-marketplace-offer-basis-select">
              {t('marketplace.product.policy.costBasisOffer', { defaultValue: 'Cost basis offer' })}
            </Label>
            <CustomSelect
              id="product-marketplace-offer-basis-select"
              value={selectedOfferBasisId}
              onValueChange={setSelectedOfferBasisId}
              options={[
                {
                  value: NONE_VALUE,
                  label: t('marketplace.product.policy.autoSingleOffer', {
                    defaultValue: 'Auto (when a single offer is linked)',
                  }),
                },
                ...overview.offers.map((o) => ({
                  value: o.supplierOfferId,
                  label: [o.vendorName, o.offerName, o.commitmentTerm].filter(Boolean).join(' · '),
                })),
              ]}
            />
          </div>

          <div>
            <Label htmlFor="product-marketplace-authority-override">
              {t('marketplace.product.policy.authorityOverride', { defaultValue: 'Cost authority override' })}
            </Label>
            <CustomSelect
              id="product-marketplace-authority-override"
              value={selectedAuthorityOverride}
              onValueChange={setSelectedAuthorityOverride}
              options={[
                { value: NONE_VALUE, label: t('marketplace.product.policy.inheritAuthority', { defaultValue: 'Use offer / policy default' }) },
                { value: 'provider_api', label: costSourceLabel(t, 'provider_api') },
                { value: 'csv_import', label: costSourceLabel(t, 'csv_import') },
                { value: 'statement', label: costSourceLabel(t, 'statement') },
                { value: 'manual', label: costSourceLabel(t, 'manual') },
              ]}
            />
          </div>

          <div>
            <Label htmlFor="product-marketplace-timing-override">
              {t('marketplace.product.policy.timingOverride', { defaultValue: 'Repricing timing override' })}
            </Label>
            <CustomSelect
              id="product-marketplace-timing-override"
              value={selectedTimingOverride}
              onValueChange={setSelectedTimingOverride}
              options={[
                { value: NONE_VALUE, label: t('marketplace.product.policy.inheritTiming', { defaultValue: 'Use policy default' }) },
                {
                  value: 'next_service_period_boundary',
                  label: t('marketplace.policies.timing.nextBoundary', {
                    defaultValue: 'Next service period boundary',
                  }),
                },
                {
                  value: 'renewal_only',
                  label: t('marketplace.policies.timing.renewalOnly', { defaultValue: 'Renewal only' }),
                },
              ]}
            />
          </div>
        </div>

        <div className="flex flex-wrap items-end justify-between gap-toolbar">
          <div className="flex min-w-0 flex-wrap items-end gap-toolbar">
            <div className="min-w-0">
              <Label htmlFor="product-marketplace-publish-date">
                {t('marketplace.product.policy.effectiveDate', { defaultValue: 'Publication effective date' })}
              </Label>
              <DatePicker
                id="product-marketplace-publish-date"
                clearable
                className="w-short-control max-w-full"
                value={dateFromString(publishEffectiveDate)}
                onChange={(date) => {
                  setPublishEffectiveDate(dateToString(date));
                  setCatalogPreview(null);
                }}
              />
            </div>
            <Button
              id="product-marketplace-save-policy"
              type="button"
              variant="outline"
              size="sm"
              disabled={busy}
              onClick={() => void handleSaveProductPolicy()}
            >
              {t('marketplace.product.policy.saveRule', { defaultValue: 'Save product rule' })}
            </Button>
          </div>

          <Button
            id="product-marketplace-preview-publish"
            type="button"
            variant="outline"
            size="sm"
            disabled={busy || !overview.activeAssignment}
            onClick={() => void handlePreviewPublication()}
          >
            <Eye className="mr-1.5 h-3.5 w-3.5" />
            {t('marketplace.product.policy.previewPublish', { defaultValue: 'Preview catalogue price' })}
          </Button>
        </div>

        {catalogPreview && (
          <div
            id="product-marketplace-publish-preview"
            className="space-y-2 rounded-md border border-[rgb(var(--color-border-200))] bg-[rgb(var(--color-background))] p-tile text-sm"
          >
            <div className="flex items-center justify-between">
              <span className="font-medium text-[rgb(var(--color-text-900))]">
                {t('marketplace.product.preview.title', { defaultValue: 'Catalogue publication preview' })}
              </span>
              <Badge
                variant={
                  catalogPreview.status === 'ready'
                    ? 'success'
                    : catalogPreview.status === 'blocked'
                      ? 'error'
                      : 'info'
                }
              >
                {previewStatusLabel(t, catalogPreview.status)}
              </Badge>
            </div>

            {catalogPreview.sellUnitRateMinorUnits !== null && catalogPreview.currencyCode && (
              <div className="grid grid-cols-2 gap-2 text-xs">
                <div>
                  <span className="text-[rgb(var(--color-text-600))]">
                    {t('marketplace.product.preview.proposedPrice', { defaultValue: 'Proposed sell price:' })}{' '}
                  </span>
                  <span className="font-semibold tabular-nums">
                    {format.money(catalogPreview.sellUnitRateMinorUnits, catalogPreview.currencyCode)}
                  </span>
                </div>
                <div>
                  <span className="text-[rgb(var(--color-text-600))]">
                    {t('marketplace.product.preview.effectiveDate', { defaultValue: 'Effective date:' })}{' '}
                  </span>
                  <span className="font-medium">
                    {formatIsoDateShort(catalogPreview.resolvedEffectiveDate)}
                  </span>
                </div>
                {catalogPreview.evaluation?.costBasis && (
                  <div className="col-span-2 text-[rgb(var(--color-text-600))]">
                    {t('marketplace.product.preview.costBasis', {
                      defaultValue: 'Wholesale cost: {{cost}} ({{source}})',
                      cost: formatDecimalMoney(
                        format,
                        catalogPreview.evaluation.costBasis.costEntry.unit_cost,
                        catalogPreview.evaluation.costBasis.costEntry.currency_code
                      ),
                      source: costSourceLabel(t, catalogPreview.evaluation.costBasis.governingSource),
                    })}
                  </div>
                )}
              </div>
            )}

            {catalogPreview.issues.length > 0 && (
              <Alert id="product-marketplace-preview-issues" variant="destructive">
                <AlertDescription>
                  <ul className="list-disc pl-4 text-xs">
                    {catalogPreview.issues.map((issue, idx) => (
                      <li key={`${issue.issueCode}-${idx}`}>
                        <strong>{reviewIssueLabel(t, issue.issueCode)}:</strong> {issue.summary} — {issue.remediationGuidance}
                      </li>
                    ))}
                  </ul>
                </AlertDescription>
              </Alert>
            )}

            {(catalogPreview.status === 'ready' || catalogPreview.status === 'already_applied') && (
              <div className="flex justify-end">
                <Button
                  id="product-marketplace-apply-publish"
                  type="button"
                  size="sm"
                  disabled={busy}
                  onClick={() => void handleApplyPublication()}
                >
                  {t('marketplace.product.preview.apply', { defaultValue: 'Apply catalogue price' })}
                </Button>
              </div>
            )}
          </div>
        )}
      </div>

      {/* Link / Create Supplier Offer Dialog */}
      <Dialog
        id="product-marketplace-link-offer-dialog"
        isOpen={linkDialogOpen}
        onClose={() => setLinkDialogOpen(false)}
        title={t('marketplace.product.linkDialog.title', { defaultValue: 'Link supplier offer' })}
        className="max-w-lg"
        footer={
          <div className="flex justify-end gap-toolbar">
            <Button
              id="product-link-offer-cancel"
              type="button"
              variant="outline"
              onClick={() => setLinkDialogOpen(false)}
            >
              {t('common:actions.cancel', { defaultValue: 'Cancel' })}
            </Button>
            <Button
              id="product-link-offer-save"
              type="button"
              disabled={busy}
              onClick={() =>
                (document.getElementById('product-link-offer-form') as HTMLFormElement | null)?.requestSubmit()
              }
            >
              <Plus className="mr-1.5 h-3.5 w-3.5" />
              {t('marketplace.product.linkDialog.save', { defaultValue: 'Link offer' })}
            </Button>
          </div>
        }
      >
        <DialogContent>
          <form id="product-link-offer-form" onSubmit={handleLinkOfferSubmit} className="space-y-field">
            {overview.unmappedOffers.length > 0 && (
              <div>
                <Label htmlFor="product-link-existing-offer">
                  {t('marketplace.product.linkDialog.existingOffer', {
                    defaultValue: 'Link an unmapped supplier offer (optional)',
                  })}
                </Label>
                <CustomSelect
                  id="product-link-existing-offer"
                  value={linkExistingOfferId}
                  onValueChange={setLinkExistingOfferId}
                  options={[
                    { value: NONE_VALUE, label: t('marketplace.product.linkDialog.createNew', { defaultValue: 'Create new supplier offer' }) },
                    ...overview.unmappedOffers.map((o) => ({
                      value: o.supplierOfferId,
                      label: [o.vendorName, o.offerName, o.externalOfferCode, o.commitmentTerm]
                        .filter(Boolean)
                        .join(' · '),
                    })),
                  ]}
                />
              </div>
            )}

            {linkExistingOfferId === NONE_VALUE && (
              <>
                <div>
                  <Label htmlFor="product-link-vendor">
                    {t('marketplace.product.linkDialog.vendor', { defaultValue: 'Vendor / distributor' })}
                  </Label>
                  <CustomSelect
                    id="product-link-vendor"
                    value={newOfferVendorId}
                    onValueChange={setNewOfferVendorId}
                    options={[
                      { value: NONE_VALUE, label: t('marketplace.product.linkDialog.noVendor', { defaultValue: 'Unspecified' }) },
                      ...overview.vendors.map((v) => ({ value: v.vendorId, label: v.vendorName })),
                    ]}
                  />
                </div>
                <div className="grid grid-cols-2 gap-field">
                  <div>
                    <Label htmlFor="product-link-offer-name">
                      {t('marketplace.product.linkDialog.offerName', { defaultValue: 'Offer name' })}
                    </Label>
                    <Input
                      id="product-link-offer-name"
                      value={newOfferName}
                      onChange={(e) => setNewOfferName(e.target.value)}
                      required
                    />
                  </div>
                  <div>
                    <Label htmlFor="product-link-offer-code">
                      {t('marketplace.product.linkDialog.offerCode', { defaultValue: 'Supplier SKU / offer code' })}
                    </Label>
                    <Input
                      id="product-link-offer-code"
                      value={newOfferCode}
                      onChange={(e) => setNewOfferCode(e.target.value)}
                    />
                  </div>
                </div>
                <div className="grid grid-cols-3 gap-field">
                  <div>
                    <Label htmlFor="product-link-commitment">
                      {t('marketplace.product.linkDialog.commitmentTerm', { defaultValue: 'Commitment' })}
                    </Label>
                    <Input
                      id="product-link-commitment"
                      value={newCommitmentTerm}
                      onChange={(e) => setNewCommitmentTerm(e.target.value)}
                    />
                  </div>
                  <div>
                    <Label htmlFor="product-link-billing-term">
                      {t('marketplace.product.linkDialog.billingTerm', { defaultValue: 'Billing term' })}
                    </Label>
                    <Input
                      id="product-link-billing-term"
                      value={newBillingTerm}
                      onChange={(e) => setNewBillingTerm(e.target.value)}
                    />
                  </div>
                  <div>
                    <Label htmlFor="product-link-currency">
                      {t('marketplace.product.linkDialog.currency', { defaultValue: 'Currency' })}
                    </Label>
                    <CurrencyPicker
                      id="product-link-currency"
                      value={newOfferCurrency}
                      onValueChange={setNewOfferCurrency}
                    />
                  </div>
                </div>
              </>
            )}

            <div>
              <Label htmlFor="product-link-authority">
                {t('marketplace.product.linkDialog.authority', { defaultValue: 'Initial cost authority policy' })}
              </Label>
              <CustomSelect
                id="product-link-authority"
                value={newOfferAuthority}
                onValueChange={setNewOfferAuthority}
                options={[
                  {
                    value: NONE_VALUE,
                    label: t('marketplace.product.offers.authorityUnset', { defaultValue: 'Not set' }),
                  },
                  { value: 'provider_api', label: costSourceLabel(t, 'provider_api') },
                  { value: 'csv_import', label: costSourceLabel(t, 'csv_import') },
                  { value: 'statement', label: costSourceLabel(t, 'statement') },
                  { value: 'manual', label: costSourceLabel(t, 'manual') },
                ]}
              />
            </div>
          </form>
        </DialogContent>
      </Dialog>

      {/* Manual Dated Cost Dialog */}
      <Dialog
        id="product-marketplace-manual-cost-dialog"
        isOpen={manualCostOffer !== null}
        onClose={() => setManualCostOffer(null)}
        title={t('marketplace.product.manualCost.title', {
          defaultValue: 'Record manual wholesale cost — {{offer}}',
          offer: manualCostOffer?.offerName ?? '',
        })}
        className="max-w-md"
        footer={
          <div className="flex justify-end gap-toolbar">
            <Button
              id="product-manual-cost-cancel"
              type="button"
              variant="outline"
              onClick={() => setManualCostOffer(null)}
            >
              {t('common:actions.cancel', { defaultValue: 'Cancel' })}
            </Button>
            <Button
              id="product-manual-cost-save"
              type="button"
              disabled={busy}
              onClick={() =>
                (document.getElementById('product-manual-cost-form') as HTMLFormElement | null)?.requestSubmit()
              }
            >
              {t('marketplace.product.manualCost.save', { defaultValue: 'Record manual cost' })}
            </Button>
          </div>
        }
      >
        <DialogContent>
          <form id="product-manual-cost-form" onSubmit={handleManualCostSubmit} className="space-y-field">
            <div className="grid grid-cols-2 gap-field">
              <div>
                <Label htmlFor="product-manual-cost-amount">
                  {t('marketplace.product.manualCost.amount', { defaultValue: 'Unit wholesale cost' })}
                </Label>
                <CurrencyInput
                  id="product-manual-cost-amount"
                  value={manualUnitCost}
                  onChange={setManualUnitCost}
                  currencyCode={manualCurrency}
                  required
                />
              </div>
              <div>
                <Label htmlFor="product-manual-cost-currency">
                  {t('marketplace.product.manualCost.currency', { defaultValue: 'Currency' })}
                </Label>
                <CurrencyPicker
                  id="product-manual-cost-currency"
                  value={manualCurrency}
                  onValueChange={setManualCurrency}
                />
              </div>
            </div>
            <div className="grid grid-cols-2 gap-field">
              <div>
                <Label htmlFor="product-manual-cost-unit">
                  {t('marketplace.product.manualCost.unit', { defaultValue: 'Unit of measure' })}
                </Label>
                <Input
                  id="product-manual-cost-unit"
                  value={manualUnit}
                  onChange={(e) => setManualUnit(e.target.value)}
                  required
                />
              </div>
              <div>
                <Label htmlFor="product-manual-cost-effective-start">
                  {t('marketplace.product.manualCost.effectiveDate', { defaultValue: 'Effective start' })}
                </Label>
                <DatePicker
                  id="product-manual-cost-effective-start"
                  clearable
                  value={dateFromString(manualEffectiveStart)}
                  onChange={(date) => setManualEffectiveStart(dateToString(date))}
                  required
                />
              </div>
            </div>
            <div>
              <Label htmlFor="product-manual-cost-note">
                {t('marketplace.product.manualCost.note', { defaultValue: 'Attribution note (required)' })}
              </Label>
              <Input
                id="product-manual-cost-note"
                value={manualNote}
                onChange={(e) => setManualNote(e.target.value)}
                placeholder={t('marketplace.product.manualCost.notePlaceholder', {
                  defaultValue: 'e.g. Distributor email quote ref #4412',
                })}
                required
              />
            </div>
          </form>
        </DialogContent>
      </Dialog>
    </div>
  );
}
