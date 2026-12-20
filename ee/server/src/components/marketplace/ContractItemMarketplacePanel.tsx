'use client';

import React, { useCallback, useEffect, useState } from 'react';
import toast from 'react-hot-toast';
import { AlertTriangle, CheckCircle2, Eye, RefreshCw, Save, ShieldCheck } from 'lucide-react';
import { Button } from '@alga-psa/ui/components/Button';
import { Input } from '@alga-psa/ui/components/Input';
import { Label } from '@alga-psa/ui/components/Label';
import { Badge } from '@alga-psa/ui/components/Badge';
import { Alert, AlertDescription } from '@alga-psa/ui/components/Alert';
import CustomSelect from '@alga-psa/ui/components/CustomSelect';
import CurrencyPicker from '@alga-psa/ui/components/CurrencyPicker';
import { CurrencyInput } from '@alga-psa/ui/components/CurrencyInput';
import LoadingIndicator from '@alga-psa/ui/components/LoadingIndicator';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { useCurrencyFormat } from '@alga-psa/ui/lib/currency/useCurrencyFormat';
import {
  getErrorMessage,
  isActionMessageError,
  isActionPermissionError,
} from '@alga-psa/ui/lib/errorHandling';
import {
  applyContractItemImpactAction,
  getContractItemMarketplaceContextAction,
  previewContractItemImpactAction,
  saveContractItemBindingAction,
  saveContractItemPricingControlAction,
  type ContractItemFirstEligiblePeriodPreview,
  type ContractItemMarketplaceContext,
} from '../../lib/actions/marketplace/marketplaceClientAndContractActions';
import type {
  MarketplaceCostSourceKind,
  MarketplaceQuantityAuthority,
  MarketplaceRepricingTiming,
} from '../../lib/integrations/marketplace';
import {
  formatDecimalMoney,
  formatIsoDateShort,
  formatQuantityDecimal,
  formatRatePercent,
} from './marketplaceFormatting';

export interface ContractItemMarketplacePanelProps {
  clientContractId: string;
  contractLineId: string;
  serviceId: string;
  configId?: string | null;
  disabled?: boolean;
  onApplied?: () => void;
}

const NONE_VALUE = '__none__';
const isReturnedError = (value: unknown) =>
  isActionMessageError(value) || isActionPermissionError(value);

/**
 * Client-contract-scoped marketplace binding, pricing policy control, and
 * first-eligible-period impact preview panel (plan pl-1c2265e9, slice S17, F034/T017).
 *
 * Scoped strictly to an actual client contract assignment (`clientContractId`)
 * so shared templates are never mutated across clients.
 */
export default function ContractItemMarketplacePanel({
  clientContractId,
  contractLineId,
  serviceId,
  configId = null,
  disabled = false,
  onApplied,
}: ContractItemMarketplacePanelProps): React.JSX.Element {
  const { t } = useTranslation('msp/contracts');
  const format = useCurrencyFormat();
  const idScope = `${contractLineId.slice(0, 8)}-${serviceId.slice(0, 8)}`;

  const [ctx, setCtx] = useState<ContractItemMarketplaceContext | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  // Quantity authority binding form state
  const [quantityAuthority, setQuantityAuthority] =
    useState<MarketplaceQuantityAuthority>('cost_only');
  const [subjectMappingId, setSubjectMappingId] = useState(NONE_VALUE);
  const [bindingOfferId, setBindingOfferId] = useState(NONE_VALUE);
  const [bindingCostAuthority, setBindingCostAuthority] = useState(NONE_VALUE);
  const [measure, setMeasure] = useState('assigned_seats');
  const [unitOfMeasure, setUnitOfMeasure] = useState('seat');
  const [staleAfterHours, setStaleAfterHours] = useState('24');
  const [bindingEffectiveStart, setBindingEffectiveStart] = useState(
    new Date().toISOString().slice(0, 10)
  );
  const [bindingEffectiveEnd, setBindingEffectiveEnd] = useState('');

  // Independent pricing policy control form state
  const [pricingMode, setPricingMode] = useState<'inherit_product' | 'contract_policy' | 'fixed_rate'>(
    'inherit_product'
  );
  const [policyId, setPolicyId] = useState(NONE_VALUE);
  const [pricingOfferId, setPricingOfferId] = useState(NONE_VALUE);
  const [pricingCostAuthority, setPricingCostAuthority] = useState(NONE_VALUE);
  const [repricingTimingOverride, setRepricingTimingOverride] = useState(NONE_VALUE);
  const [fixedUnitAmount, setFixedUnitAmount] = useState<number | undefined>(undefined);
  const [fixedCurrencyCode, setFixedCurrencyCode] = useState('');

  // First-eligible-period preview state
  const [periodStart, setPeriodStart] = useState('');
  const [periodEnd, setPeriodEnd] = useState('');
  const [preview, setPreview] = useState<ContractItemFirstEligiblePeriodPreview | null>(null);

  const loadContext = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await getContractItemMarketplaceContextAction({
        clientContractId,
        contractLineId,
        serviceId,
        configId,
      });
      if (isReturnedError(res)) {
        setError(getErrorMessage(res));
        setCtx(null);
        return;
      }
      setCtx(res);
      setPeriodStart((prev) => prev || res.defaultNextPeriodStart);
      setPeriodEnd((prev) => prev || res.defaultNextPeriodEnd);
      setFixedCurrencyCode(res.pricingControl.fixedCurrencyCode || res.currencyCode);

      if (res.activeBinding) {
        setQuantityAuthority(res.activeBinding.quantityAuthority);
        setSubjectMappingId(res.activeBinding.subjectMappingId ?? NONE_VALUE);
        setBindingOfferId(res.activeBinding.supplierOfferId ?? NONE_VALUE);
        setBindingCostAuthority(res.activeBinding.costAuthorityPolicy ?? NONE_VALUE);
        setMeasure(res.activeBinding.measure);
        setUnitOfMeasure(res.activeBinding.unitOfMeasure);
        setStaleAfterHours(
          res.activeBinding.staleAfterMs != null
            ? String(Math.max(1, Math.round(res.activeBinding.staleAfterMs / 3_600_000)))
            : ''
        );
        setBindingEffectiveStart(formatIsoDateShort(res.activeBinding.effectiveStart));
        setBindingEffectiveEnd(
          res.activeBinding.effectiveEnd ? formatIsoDateShort(res.activeBinding.effectiveEnd) : ''
        );
      } else {
        setUnitOfMeasure(res.unitOfMeasure || 'seat');
      }

      setPricingMode(res.pricingControl.mode);
      setPolicyId(res.pricingControl.policyId ?? NONE_VALUE);
      setPricingOfferId(res.pricingControl.supplierOfferId ?? NONE_VALUE);
      setPricingCostAuthority(res.pricingControl.costAuthorityPolicy ?? NONE_VALUE);
      setRepricingTimingOverride(res.pricingControl.repricingTimingOverride ?? NONE_VALUE);
      setFixedUnitAmount(
        res.pricingControl.fixedUnitPrice != null
          ? Number(res.pricingControl.fixedUnitPrice)
          : undefined
      );
    } catch (err) {
      setError(getErrorMessage(err));
    } finally {
      setLoading(false);
    }
  }, [clientContractId, contractLineId, serviceId, configId]);

  useEffect(() => {
    void loadContext();
  }, [loadContext]);

  const handleSaveBinding = async () => {
    if (
      (quantityAuthority === 'procured' || quantityAuthority === 'assigned') &&
      subjectMappingId === NONE_VALUE
    ) {
      toast.error(
        t('marketplaceBinding.errors.subjectRequired', {
          defaultValue: 'Select a linked pool or subscription mapping for procured/assigned quantity authority.',
        })
      );
      return;
    }

    setBusy(true);
    try {
      const staleMs =
        staleAfterHours.trim() && Number(staleAfterHours) > 0
          ? Math.round(Number(staleAfterHours) * 3_600_000)
          : null;
      const res = await saveContractItemBindingAction({
        clientContractId,
        contractLineId,
        serviceId,
        configId,
        quantityAuthority,
        subjectMappingId: subjectMappingId === NONE_VALUE ? null : subjectMappingId,
        supplierOfferId: bindingOfferId === NONE_VALUE ? null : bindingOfferId,
        costAuthorityPolicy:
          bindingCostAuthority === NONE_VALUE
            ? null
            : (bindingCostAuthority as MarketplaceCostSourceKind),
        measure: measure.trim() || (quantityAuthority === 'procured' ? 'purchased_seats' : 'assigned_seats'),
        unitOfMeasure: unitOfMeasure.trim() || ctx?.unitOfMeasure || 'seat',
        staleAfterMs: staleMs,
        effectiveStart: bindingEffectiveStart,
        effectiveEnd: bindingEffectiveEnd.trim() || null,
        replaceBindingId: ctx?.activeBinding?.bindingId ?? null,
      });
      if (isReturnedError(res)) {
        toast.error(getErrorMessage(res));
      } else {
        toast.success(
          t('marketplaceBinding.toast.bindingSaved', {
            defaultValue: 'Quantity authority binding saved for this client contract item.',
          })
        );
        setPreview(null);
        await loadContext();
      }
    } finally {
      setBusy(false);
    }
  };

  const handleSavePricingControl = async () => {
    if (pricingMode === 'contract_policy' && policyId === NONE_VALUE) {
      toast.error(
        t('marketplaceBinding.errors.policyRequired', {
          defaultValue: 'Select a reusable pricing policy for the contract-item override.',
        })
      );
      return;
    }
    if (pricingMode === 'fixed_rate' && (fixedUnitAmount === undefined || fixedUnitAmount < 0)) {
      toast.error(
        t('marketplaceBinding.errors.fixedPriceRequired', {
          defaultValue: 'Enter a non-negative fixed unit price.',
        })
      );
      return;
    }

    setBusy(true);
    try {
      const targetCurrency = fixedCurrencyCode || ctx?.currencyCode || format.currencyCode;
      const digits = format.fractionDigits(targetCurrency);
      const res = await saveContractItemPricingControlAction({
        clientContractId,
        contractLineId,
        serviceId,
        configId,
        mode: pricingMode,
        policyId: pricingMode === 'contract_policy' ? policyId : null,
        fixedUnitPrice:
          pricingMode === 'fixed_rate' && fixedUnitAmount !== undefined
            ? fixedUnitAmount.toFixed(digits)
            : null,
        fixedCurrencyCode: pricingMode === 'fixed_rate' ? targetCurrency : null,
        fixedUnitOfMeasure: unitOfMeasure.trim() || ctx?.unitOfMeasure || null,
        supplierOfferId: pricingOfferId === NONE_VALUE ? null : pricingOfferId,
        costAuthorityPolicy:
          pricingCostAuthority === NONE_VALUE
            ? null
            : (pricingCostAuthority as MarketplaceCostSourceKind),
        repricingTimingOverride:
          repricingTimingOverride === NONE_VALUE
            ? null
            : (repricingTimingOverride as MarketplaceRepricingTiming),
      });
      if (isReturnedError(res)) {
        toast.error(getErrorMessage(res));
      } else {
        toast.success(
          t('marketplaceBinding.toast.pricingSaved', {
            defaultValue: 'Contract item pricing rule updated.',
          })
        );
        setPreview(null);
        await loadContext();
      }
    } finally {
      setBusy(false);
    }
  };

  const handlePreview = async () => {
    setBusy(true);
    try {
      const res = await previewContractItemImpactAction({
        clientContractId,
        contractLineId,
        serviceId,
        configId,
        bindingId: ctx?.activeBinding?.bindingId ?? null,
        servicePeriodStart: periodStart || ctx?.defaultNextPeriodStart,
        servicePeriodEnd: periodEnd || ctx?.defaultNextPeriodEnd,
        renewalDate: ctx?.renewalDate ?? null,
      });
      if (isReturnedError(res)) {
        toast.error(getErrorMessage(res));
      } else {
        setPreview(res);
      }
    } finally {
      setBusy(false);
    }
  };

  const handleApply = async () => {
    if (!preview) return;
    setBusy(true);
    try {
      const res = await applyContractItemImpactAction({
        clientContractId,
        contractLineId,
        serviceId,
        configId,
        servicePeriodStart: preview.servicePeriodStart,
        servicePeriodEnd: preview.servicePeriodEnd,
        renewalDate: ctx?.renewalDate ?? null,
        expectedPreviewToken: preview.previewToken,
      });
      if (isReturnedError(res)) {
        toast.error(getErrorMessage(res));
      } else if (res.status === 'blocked') {
        toast.error(
          res.issues[0]?.summary ??
            t('marketplaceBinding.errors.applyBlocked', {
              defaultValue: 'Contract pricing publication was blocked by a review conflict.',
            })
        );
      } else {
        toast.success(
          res.alreadyApplied
            ? t('marketplaceBinding.toast.alreadyApplied', {
                defaultValue: 'Contract pricing change was already applied (idempotent no-op).',
              })
            : t('marketplaceBinding.toast.applied', {
                defaultValue: 'Contract pricing change scheduled for the eligible service period.',
              })
        );
        await handlePreview();
        onApplied?.();
      }
    } finally {
      setBusy(false);
    }
  };

  if (loading) {
    return (
      <div className="rounded-md border border-[rgb(var(--color-border-200))] bg-[rgb(var(--color-card))] p-3">
        <LoadingIndicator
          text={t('marketplaceBinding.loading', {
            defaultValue: 'Loading marketplace binding & pricing controls...',
          })}
          spinnerProps={{ size: 'sm' }}
        />
      </div>
    );
  }

  if (error || !ctx) {
    return (
      <Alert id={`contract-marketplace-error-${idScope}`} variant="destructive">
        <AlertDescription>{error ?? 'Unable to load contract marketplace controls.'}</AlertDescription>
      </Alert>
    );
  }

  const eligibleSubjects = ctx.availableSubjectMappings.filter((s) =>
    quantityAuthority === 'assigned' ? s.subjectFamily === 'pool' : true
  );

  return (
    <div
      id={`contract-marketplace-panel-${idScope}`}
      className="space-y-4 rounded-lg border border-[rgb(var(--color-border-200))] bg-[rgb(var(--color-card))] p-4"
    >
      <div className="flex items-center justify-between gap-2">
        <div>
          <h4 className="text-sm font-semibold text-[rgb(var(--color-text-900))]">
            {t('marketplaceBinding.title', {
              defaultValue: 'Marketplace Quantity Binding & Pricing Rules',
            })}
          </h4>
          <p className="text-xs text-[rgb(var(--color-text-600))]">
            {t('marketplaceBinding.subtitle', {
              defaultValue:
                'Scoped strictly to this client contract assignment ({{currency}}). Quantity authority and pricing policy are configured independently.',
              currency: ctx.currencyCode,
            })}
          </p>
        </div>
        <Button
          id={`contract-marketplace-refresh-${idScope}`}
          type="button"
          variant="outline"
          size="sm"
          onClick={() => void loadContext()}
          disabled={busy}
        >
          <RefreshCw className="h-3.5 w-3.5" />
        </Button>
      </div>

      {/* Section 1: Quantity Authority Binding */}
      <div className="space-y-3 rounded-md border border-[rgb(var(--color-border-200))] bg-[rgb(var(--color-background))] p-3">
        <div className="flex items-center justify-between">
          <span className="text-xs font-semibold uppercase tracking-wide text-[rgb(var(--color-text-700))]">
            {t('marketplaceBinding.quantitySection.title', { defaultValue: '1. Quantity Authority Binding' })}
          </span>
          {ctx.activeBinding ? (
            <Badge variant="info">{ctx.activeBinding.quantityAuthority}</Badge>
          ) : (
            <Badge variant="default-muted">
              {t('marketplaceBinding.quantitySection.unbound', { defaultValue: 'Not bound' })}
            </Badge>
          )}
        </div>

        <div className="grid grid-cols-1 gap-3 md:grid-cols-3">
          <div>
            <Label htmlFor={`contract-binding-authority-${idScope}`}>
              {t('marketplaceBinding.quantitySection.authority', { defaultValue: 'Quantity authority' })}
            </Label>
            <CustomSelect
              id={`contract-binding-authority-${idScope}`}
              value={quantityAuthority}
              onValueChange={(value) => {
                const next = value as MarketplaceQuantityAuthority;
                setQuantityAuthority(next);
                if (next === 'procured' && measure === 'assigned_seats') setMeasure('purchased_seats');
                if (next === 'assigned' && measure === 'purchased_seats') setMeasure('assigned_seats');
              }}
              disabled={disabled || busy}
              options={[
                { value: 'cost_only', label: 'Cost only (fixed bundle attribution)' },
                { value: 'contracted', label: 'Contracted quantity' },
                { value: 'procured', label: 'Procured subscription quantity' },
                { value: 'assigned', label: 'Assigned pool seats' },
              ]}
            />
          </div>

          <div>
            <Label htmlFor={`contract-binding-subject-${idScope}`}>
              {t('marketplaceBinding.quantitySection.subject', {
                defaultValue: 'Linked pool / subscription',
              })}
            </Label>
            <CustomSelect
              id={`contract-binding-subject-${idScope}`}
              value={subjectMappingId}
              onValueChange={setSubjectMappingId}
              disabled={disabled || busy}
              options={[
                {
                  value: NONE_VALUE,
                  label:
                    quantityAuthority === 'procured' || quantityAuthority === 'assigned'
                      ? 'Select required subject...'
                      : 'None',
                },
                ...eligibleSubjects.map((s) => ({
                  value: s.subjectMappingId,
                  label: s.label,
                })),
              ]}
            />
          </div>

          <div>
            <Label htmlFor={`contract-binding-offer-${idScope}`}>
              {t('marketplaceBinding.quantitySection.offer', {
                defaultValue: 'Supplier offer cost basis',
              })}
            </Label>
            <CustomSelect
              id={`contract-binding-offer-${idScope}`}
              value={bindingOfferId}
              onValueChange={setBindingOfferId}
              disabled={disabled || busy}
              options={[
                { value: NONE_VALUE, label: 'Auto / inherit from product' },
                ...ctx.availableSupplierOffers.map((o) => ({
                  value: o.supplierOfferId,
                  label: o.label,
                })),
              ]}
            />
          </div>

          <div>
            <Label htmlFor={`contract-binding-measure-${idScope}`}>
              {t('marketplaceBinding.quantitySection.measure', { defaultValue: 'Measure' })}
            </Label>
            <Input
              id={`contract-binding-measure-${idScope}`}
              value={measure}
              onChange={(e) => setMeasure(e.target.value)}
              disabled={disabled || busy}
            />
          </div>

          <div>
            <Label htmlFor={`contract-binding-unit-${idScope}`}>
              {t('marketplaceBinding.quantitySection.unit', { defaultValue: 'Unit of measure' })}
            </Label>
            <Input
              id={`contract-binding-unit-${idScope}`}
              value={unitOfMeasure}
              onChange={(e) => setUnitOfMeasure(e.target.value)}
              disabled={disabled || busy}
            />
          </div>

          <div>
            <Label htmlFor={`contract-binding-stale-hours-${idScope}`}>
              {t('marketplaceBinding.quantitySection.staleHours', {
                defaultValue: 'Stale threshold (hours)',
              })}
            </Label>
            <Input
              id={`contract-binding-stale-hours-${idScope}`}
              type="number"
              min="1"
              value={staleAfterHours}
              onChange={(e) => setStaleAfterHours(e.target.value)}
              disabled={disabled || busy}
            />
          </div>

          <div>
            <Label htmlFor={`contract-binding-start-${idScope}`}>
              {t('marketplaceBinding.quantitySection.effectiveStart', { defaultValue: 'Effective start' })}
            </Label>
            <Input
              id={`contract-binding-start-${idScope}`}
              type="date"
              value={bindingEffectiveStart}
              onChange={(e) => setBindingEffectiveStart(e.target.value)}
              disabled={disabled || busy}
            />
          </div>

          <div>
            <Label htmlFor={`contract-binding-end-${idScope}`}>
              {t('marketplaceBinding.quantitySection.effectiveEnd', {
                defaultValue: 'Effective end (optional)',
              })}
            </Label>
            <Input
              id={`contract-binding-end-${idScope}`}
              type="date"
              value={bindingEffectiveEnd}
              onChange={(e) => setBindingEffectiveEnd(e.target.value)}
              disabled={disabled || busy}
            />
          </div>

          <div className="flex items-end justify-end">
            <Button
              id={`contract-binding-save-${idScope}`}
              type="button"
              variant="outline"
              size="sm"
              disabled={disabled || busy}
              onClick={() => void handleSaveBinding()}
            >
              <Save className="mr-1.5 h-3.5 w-3.5" />
              {t('marketplaceBinding.quantitySection.save', { defaultValue: 'Save binding' })}
            </Button>
          </div>
        </div>
      </div>

      {/* Section 2: Pricing Policy Controls (Independent of Quantity) */}
      <div className="space-y-3 rounded-md border border-[rgb(var(--color-border-200))] bg-[rgb(var(--color-background))] p-3">
        <div className="flex items-center justify-between">
          <span className="text-xs font-semibold uppercase tracking-wide text-[rgb(var(--color-text-700))]">
            {t('marketplaceBinding.pricingSection.title', {
              defaultValue: '2. Pricing Policy Control (Independent of Quantity)',
            })}
          </span>
          <Badge variant="secondary">{ctx.pricingControl.precedenceSource}</Badge>
        </div>

        <div className="grid grid-cols-1 gap-3 md:grid-cols-3">
          <div>
            <Label htmlFor={`contract-pricing-mode-${idScope}`}>
              {t('marketplaceBinding.pricingSection.mode', { defaultValue: 'Pricing source' })}
            </Label>
            <CustomSelect
              id={`contract-pricing-mode-${idScope}`}
              value={pricingMode}
              onValueChange={(value) =>
                setPricingMode(value as 'inherit_product' | 'contract_policy' | 'fixed_rate')
              }
              disabled={disabled || busy}
              options={[
                {
                  value: 'inherit_product',
                  label: ctx.pricingControl.inheritedProductPolicyName
                    ? `Inherit product policy (${ctx.pricingControl.inheritedProductPolicyName})`
                    : 'Inherit product policy / catalogue default',
                },
                { value: 'contract_policy', label: 'Contract-item pricing policy override' },
                { value: 'fixed_rate', label: 'Fixed-rate agreement override' },
              ]}
            />
          </div>

          {pricingMode === 'contract_policy' && (
            <>
              <div>
                <Label htmlFor={`contract-pricing-policy-${idScope}`}>
                  {t('marketplaceBinding.pricingSection.policy', { defaultValue: 'Pricing policy' })}
                </Label>
                <CustomSelect
                  id={`contract-pricing-policy-${idScope}`}
                  value={policyId}
                  onValueChange={setPolicyId}
                  disabled={disabled || busy}
                  options={[
                    { value: NONE_VALUE, label: 'Select policy...' },
                    ...ctx.availablePolicies.map((p) => ({
                      value: p.policyId,
                      label: `${p.displayName}${p.rateDecimal ? ` (${p.pricingMode} ${formatRatePercent(p.rateDecimal)})` : ''}`,
                    })),
                  ]}
                />
              </div>

              <div>
                <Label htmlFor={`contract-pricing-timing-${idScope}`}>
                  {t('marketplaceBinding.pricingSection.timing', {
                    defaultValue: 'Repricing timing override',
                  })}
                </Label>
                <CustomSelect
                  id={`contract-pricing-timing-${idScope}`}
                  value={repricingTimingOverride}
                  onValueChange={setRepricingTimingOverride}
                  disabled={disabled || busy}
                  options={[
                    { value: NONE_VALUE, label: 'Use policy default' },
                    { value: 'next_service_period_boundary', label: 'Next service period boundary' },
                    { value: 'renewal_only', label: 'Renewal only' },
                  ]}
                />
              </div>

              <div>
                <Label htmlFor={`contract-pricing-offer-${idScope}`}>
                  {t('marketplaceBinding.pricingSection.offer', {
                    defaultValue: 'Supplier offer cost basis',
                  })}
                </Label>
                <CustomSelect
                  id={`contract-pricing-offer-${idScope}`}
                  value={pricingOfferId}
                  onValueChange={setPricingOfferId}
                  disabled={disabled || busy}
                  options={[
                    { value: NONE_VALUE, label: 'Auto / inherit from product' },
                    ...ctx.availableSupplierOffers.map((o) => ({
                      value: o.supplierOfferId,
                      label: o.label,
                    })),
                  ]}
                />
              </div>

              <div>
                <Label htmlFor={`contract-pricing-cost-authority-${idScope}`}>
                  {t('marketplaceBinding.pricingSection.costAuthority', {
                    defaultValue: 'Cost authority override',
                  })}
                </Label>
                <CustomSelect
                  id={`contract-pricing-cost-authority-${idScope}`}
                  value={pricingCostAuthority}
                  onValueChange={setPricingCostAuthority}
                  disabled={disabled || busy}
                  options={[
                    { value: NONE_VALUE, label: 'Use offer / policy default' },
                    { value: 'provider_api', label: 'Provider API' },
                    { value: 'csv_import', label: 'CSV Import' },
                    { value: 'statement', label: 'Statement' },
                    { value: 'manual', label: 'Manual' },
                  ]}
                />
              </div>
            </>
          )}

          {pricingMode === 'fixed_rate' && (
            <>
              <div>
                <Label htmlFor={`contract-pricing-fixed-amount-${idScope}`}>
                  {t('marketplaceBinding.pricingSection.fixedRate', { defaultValue: 'Agreed fixed unit price' })}
                </Label>
                <CurrencyInput
                  id={`contract-pricing-fixed-amount-${idScope}`}
                  value={fixedUnitAmount}
                  onChange={setFixedUnitAmount}
                  currencyCode={fixedCurrencyCode || ctx.currencyCode}
                  disabled={disabled || busy}
                />
              </div>
              <div>
                <Label htmlFor={`contract-pricing-fixed-currency-${idScope}`}>
                  {t('marketplaceBinding.pricingSection.currency', { defaultValue: 'Contract currency' })}
                </Label>
                <CurrencyPicker
                  id={`contract-pricing-fixed-currency-${idScope}`}
                  value={fixedCurrencyCode || ctx.currencyCode}
                  onValueChange={setFixedCurrencyCode}
                  disabled={disabled || busy}
                />
              </div>
            </>
          )}
        </div>

        <div className="flex justify-end">
          <Button
            id={`contract-pricing-save-${idScope}`}
            type="button"
            variant="outline"
            size="sm"
            disabled={disabled || busy}
            onClick={() => void handleSavePricingControl()}
          >
            <Save className="mr-1.5 h-3.5 w-3.5" />
            {t('marketplaceBinding.pricingSection.save', { defaultValue: 'Save pricing rule' })}
          </Button>
        </div>
      </div>

      {/* Section 3: First-Eligible-Period Impact Preview & Apply */}
      <div className="space-y-3 rounded-md border border-[rgb(var(--color-border-200))] bg-[rgb(var(--color-background))] p-3">
        <div className="flex flex-wrap items-end justify-between gap-3">
          <div className="flex flex-wrap items-end gap-3">
            <div>
              <Label htmlFor={`contract-preview-start-${idScope}`}>
                {t('marketplaceBinding.previewSection.periodStart', {
                  defaultValue: 'First eligible period start',
                })}
              </Label>
              <Input
                id={`contract-preview-start-${idScope}`}
                type="date"
                value={periodStart}
                onChange={(e) => {
                  setPeriodStart(e.target.value);
                  setPreview(null);
                }}
                disabled={busy}
              />
            </div>
            <div>
              <Label htmlFor={`contract-preview-end-${idScope}`}>
                {t('marketplaceBinding.previewSection.periodEnd', { defaultValue: 'Period end' })}
              </Label>
              <Input
                id={`contract-preview-end-${idScope}`}
                type="date"
                value={periodEnd}
                onChange={(e) => {
                  setPeriodEnd(e.target.value);
                  setPreview(null);
                }}
                disabled={busy}
              />
            </div>
          </div>

          <Button
            id={`contract-marketplace-preview-btn-${idScope}`}
            type="button"
            variant="outline"
            size="sm"
            disabled={busy}
            onClick={() => void handlePreview()}
          >
            <Eye className="mr-1.5 h-3.5 w-3.5" />
            {t('marketplaceBinding.previewSection.runPreview', {
              defaultValue: 'Preview first-eligible-period impact',
            })}
          </Button>
        </div>

        {preview && (
          <div id={`contract-marketplace-preview-result-${idScope}`} className="space-y-3 pt-2">
            <div className="grid grid-cols-1 gap-3 lg:grid-cols-2">
              {/* Quantity Impact Card */}
              <div className="min-w-0 space-y-2 overflow-hidden rounded border border-[rgb(var(--color-border-200))] bg-[rgb(var(--color-card))] p-3 text-xs">
                <div className="flex items-center justify-between">
                  <span className="font-semibold text-[rgb(var(--color-text-900))]">
                    {t('marketplaceBinding.previewSection.quantityHeading', {
                      defaultValue: 'Quantity Reconciliation',
                    })}
                  </span>
                  {preview.reconciliation ? (
                    <Badge
                      variant={
                        preview.reconciliation.holdDecision.isHeld
                          ? 'warning'
                          : preview.reconciliation.outcomeCategory === 'actionable_variance'
                            ? 'info'
                            : 'success'
                      }
                    >
                      {preview.reconciliation.holdDecision.isHeld
                        ? 'Held'
                        : preview.reconciliation.outcomeCategory}
                    </Badge>
                  ) : (
                    <Badge variant="default-muted">Unbound</Badge>
                  )}
                </div>

                {preview.reconciliation ? (
                  <div className="space-y-1">
                    <div>
                      Authority: <strong>{preview.reconciliation.quantityAuthority}</strong> (
                      {preview.reconciliation.unitOfMeasure})
                    </div>
                    <div>
                      Contracted:{' '}
                      <strong className="tabular-nums">
                        {formatQuantityDecimal(preview.reconciliation.contractedQuantity)}
                      </strong>{' '}
                      → Proposed:{' '}
                      <strong className="tabular-nums">
                        {formatQuantityDecimal(preview.reconciliation.proposedQuantity)}
                      </strong>
                      {preview.reconciliation.quantityDeltaFromContracted && (
                        <span className="ml-1 text-[rgb(var(--color-text-600))]">
                          (Δ {formatQuantityDecimal(preview.reconciliation.quantityDeltaFromContracted)})
                        </span>
                      )}
                    </div>
                    {preview.reconciliation.holdDecision.isHeld && (
                      <Alert variant="warning" className="mt-2 min-w-0 overflow-hidden">
                        <AlertDescription className="min-w-0 space-y-1 break-words text-xs">
                          <div className="flex items-center gap-1 font-medium">
                            <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
                            <span>Billing hold active for this item</span>
                          </div>
                          <ul className="list-disc space-y-0.5 pl-4">
                            {preview.reconciliation.holdDecision.holdReasons.map((r, i) => (
                              <li key={`${r.code}-${i}`} className="break-words [overflow-wrap:anywhere]">
                                {r.message}
                              </li>
                            ))}
                          </ul>
                          {preview.reconciliation.lastGoodEvidence.quantity && (
                            <div className="pt-1 text-[rgb(var(--color-text-700))]">
                              Last-good quantity evidence:{' '}
                              <strong>
                                {formatQuantityDecimal(
                                  preview.reconciliation.lastGoodEvidence.quantity.quantity
                                )}{' '}
                                {preview.reconciliation.lastGoodEvidence.quantity.unit}
                              </strong>{' '}
                              (observed{' '}
                              {formatIsoDateShort(
                                preview.reconciliation.lastGoodEvidence.quantity.observedAt
                              )}
                              )
                            </div>
                          )}
                          {preview.reconciliation.lastGoodEvidence.price && (
                            <div className="text-[rgb(var(--color-text-700))]">
                              Last-good price evidence:{' '}
                              <strong>
                                {preview.reconciliation.lastGoodEvidence.price.sellUnitRateMinorUnits != null &&
                                preview.reconciliation.lastGoodEvidence.price.currencyCode
                                  ? format.money(
                                      preview.reconciliation.lastGoodEvidence.price
                                        .sellUnitRateMinorUnits,
                                      preview.reconciliation.lastGoodEvidence.price.currencyCode
                                    )
                                  : '—'}
                              </strong>
                            </div>
                          )}
                        </AlertDescription>
                      </Alert>
                    )}
                  </div>
                ) : (
                  <p className="text-[rgb(var(--color-text-500))]">
                    No active quantity-authority binding configured yet; standing contracted quantity applies.
                  </p>
                )}
              </div>

              {/* Price Impact Card */}
              <div className="min-w-0 space-y-2 overflow-hidden rounded border border-[rgb(var(--color-border-200))] bg-[rgb(var(--color-card))] p-3 text-xs">
                <div className="flex items-center justify-between">
                  <span className="font-semibold text-[rgb(var(--color-text-900))]">
                    {t('marketplaceBinding.previewSection.pricingHeading', {
                      defaultValue: 'Unit Price Impact',
                    })}
                  </span>
                  <Badge
                    variant={
                      preview.pricingPreview.status === 'ready' ||
                      preview.pricingPreview.status === 'already_applied'
                        ? 'success'
                        : preview.pricingPreview.status === 'blocked'
                          ? 'error'
                          : 'info'
                    }
                  >
                    {preview.pricingPreview.status}
                  </Badge>
                </div>

                <div className="space-y-1">
                  <div>
                    Eligible period:{' '}
                    <strong>
                      {preview.servicePeriodStart} – {preview.servicePeriodEnd}
                    </strong>
                  </div>
                  <div>
                    Effective pricing date:{' '}
                    <strong>{formatIsoDateShort(preview.pricingPreview.resolvedEffectiveDate)}</strong>
                  </div>
                  <div>
                    Current unit sell price:{' '}
                    <strong className="tabular-nums">
                      {preview.pricingPreview.currentUnitRateMinorUnits !== null
                        ? format.money(
                            preview.pricingPreview.currentUnitRateMinorUnits,
                            preview.currencyCode
                          )
                        : '—'}
                    </strong>{' '}
                    → Proposed:{' '}
                    <strong className="tabular-nums">
                      {preview.pricingPreview.sellUnitRateMinorUnits !== null &&
                      preview.pricingPreview.currencyCode
                        ? format.money(
                            preview.pricingPreview.sellUnitRateMinorUnits,
                            preview.pricingPreview.currencyCode
                          )
                        : '—'}
                    </strong>
                  </div>
                  {preview.pricingPreview.evaluation && (
                    <div className="break-words text-[rgb(var(--color-text-600))]">
                      Precedence: {preview.pricingPreview.evaluation.precedenceSource}
                      {preview.pricingPreview.evaluation.costBasis && (
                        <>
                          {' · '}Wholesale cost:{' '}
                          {formatDecimalMoney(
                            format,
                            preview.pricingPreview.evaluation.costBasis.costEntry.unit_cost,
                            preview.pricingPreview.evaluation.costBasis.costEntry.currency_code
                          )}{' '}
                          ({preview.pricingPreview.evaluation.costBasis.governingSource})
                        </>
                      )}
                    </div>
                  )}
                </div>

                {preview.pricingPreview.issues.length > 0 && (
                  <Alert variant="destructive" className="mt-2">
                    <AlertDescription className="text-xs">
                      <ul className="list-disc pl-4">
                        {preview.pricingPreview.issues.map((issue, idx) => (
                          <li key={`${issue.issueCode}-${idx}`}>
                            <strong>{issue.issueCode}:</strong> {issue.summary}
                          </li>
                        ))}
                      </ul>
                    </AlertDescription>
                  </Alert>
                )}
              </div>
            </div>

            <div className="flex items-center justify-between pt-1">
              <div className="flex items-center gap-1.5 text-xs text-[rgb(var(--color-text-600))]">
                {preview.pricingPreview.status === 'already_applied' ? (
                  <>
                    <CheckCircle2 className="h-4 w-4 text-green-600 dark:text-green-400" />
                    <span>Already applied for this eligible period (re-applying is a safe no-op).</span>
                  </>
                ) : (
                  <>
                    <ShieldCheck className="h-4 w-4" />
                    <span>Preview only — no billing revisions are written until you click Apply.</span>
                  </>
                )}
              </div>

              {preview.canApplyPricing && (
                <Button
                  id={`contract-marketplace-apply-btn-${idScope}`}
                  type="button"
                  size="sm"
                  disabled={disabled || busy}
                  onClick={() => void handleApply()}
                >
                  {t('marketplaceBinding.previewSection.apply', {
                    defaultValue: 'Activate & Apply to Eligible Period',
                  })}
                </Button>
              )}
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
