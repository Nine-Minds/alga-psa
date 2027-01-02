'use client';

import React, { useCallback, useEffect, useState } from 'react';
import toast from 'react-hot-toast';
import type { TFunction } from 'i18next';
import { AlertTriangle, CheckCircle2, Eye, RefreshCw, Save, ShieldCheck } from 'lucide-react';
import { Button } from '@alga-psa/ui/components/Button';
import { NumericInput } from '@alga-psa/ui/components/NumericInput';
import { numberToText, textToNumber } from '@alga-psa/ui/lib/numberText';
import { Input } from '@alga-psa/ui/components/Input';
import { Label } from '@alga-psa/ui/components/Label';
import { Badge } from '@alga-psa/ui/components/Badge';
import { Alert, AlertDescription } from '@alga-psa/ui/components/Alert';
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

// Stored codes stay untouched; an unknown code is shown as it is.
function quantityAuthorityLabel(t: TFunction, value: string): string {
  switch (value) {
    case 'cost_only':
      return t('marketplaceBinding.quantityAuthority.cost_only', { defaultValue: 'Cost only' });
    case 'contracted':
      return t('marketplaceBinding.quantityAuthority.contracted', { defaultValue: 'Contracted' });
    case 'procured':
      return t('marketplaceBinding.quantityAuthority.procured', { defaultValue: 'Procured' });
    case 'assigned':
      return t('marketplaceBinding.quantityAuthority.assigned', { defaultValue: 'Assigned' });
    default:
      return value;
  }
}

function costSourceLabel(t: TFunction, value: string): string {
  switch (value) {
    case 'provider_api':
      return t('marketplaceBinding.costSources.provider_api', { defaultValue: 'Provider API' });
    case 'csv_import':
      return t('marketplaceBinding.costSources.csv_import', { defaultValue: 'CSV import' });
    case 'statement':
      return t('marketplaceBinding.costSources.statement', { defaultValue: 'Statement' });
    case 'manual':
      return t('marketplaceBinding.costSources.manual', { defaultValue: 'Manual' });
    default:
      return value;
  }
}

function precedenceLabel(t: TFunction, value: string): string {
  switch (value) {
    case 'contract_item_fixed':
      return t('marketplaceBinding.precedence.contract_item_fixed', {
        defaultValue: 'Contract item fixed rate',
      });
    case 'contract_item_override':
      return t('marketplaceBinding.precedence.contract_item_override', {
        defaultValue: 'Contract item policy override',
      });
    case 'product_policy':
      return t('marketplaceBinding.precedence.product_policy', { defaultValue: 'Product policy' });
    case 'catalog_default':
      return t('marketplaceBinding.precedence.catalog_default', { defaultValue: 'Catalogue default' });
    default:
      return value;
  }
}

function outcomeLabel(t: TFunction, value: string): string {
  switch (value) {
    case 'in_sync':
      return t('marketplaceBinding.outcomes.in_sync', { defaultValue: 'In sync' });
    case 'expected_unused_capacity':
      return t('marketplaceBinding.outcomes.expected_unused_capacity', {
        defaultValue: 'Expected unused capacity',
      });
    case 'actionable_variance':
      return t('marketplaceBinding.outcomes.actionable_variance', {
        defaultValue: 'Actionable variance',
      });
    default:
      return value;
  }
}

function previewStatusLabel(t: TFunction, value: string): string {
  switch (value) {
    case 'ready':
      return t('marketplaceBinding.previewStatus.ready', { defaultValue: 'Ready' });
    case 'already_applied':
      return t('marketplaceBinding.previewStatus.already_applied', { defaultValue: 'Already applied' });
    case 'noop_fixed':
      return t('marketplaceBinding.previewStatus.noop_fixed', {
        defaultValue: 'No change (fixed rate)',
      });
    case 'noop_no_policy':
      return t('marketplaceBinding.previewStatus.noop_no_policy', {
        defaultValue: 'No change (no policy)',
      });
    case 'noop_inherited_product_policy':
      return t('marketplaceBinding.previewStatus.noop_inherited_product_policy', {
        defaultValue: 'No change (product policy)',
      });
    case 'blocked':
      return t('marketplaceBinding.previewStatus.blocked', { defaultValue: 'Blocked' });
    default:
      return value;
  }
}

function reviewIssueLabel(t: TFunction, value: string): string {
  switch (value) {
    case 'missing_cost':
      return t('marketplaceBinding.reviewIssueCodes.missing_cost', { defaultValue: 'Missing cost' });
    case 'unit_mismatch':
      return t('marketplaceBinding.reviewIssueCodes.unit_mismatch', { defaultValue: 'Unit mismatch' });
    case 'currency_mismatch':
      return t('marketplaceBinding.reviewIssueCodes.currency_mismatch', {
        defaultValue: 'Currency mismatch',
      });
    case 'invalid_margin':
      return t('marketplaceBinding.reviewIssueCodes.invalid_margin', { defaultValue: 'Invalid margin' });
    case 'ambiguous_authority':
      return t('marketplaceBinding.reviewIssueCodes.ambiguous_authority', {
        defaultValue: 'Ambiguous authority',
      });
    case 'competing_price_book':
      return t('marketplaceBinding.reviewIssueCodes.competing_price_book', {
        defaultValue: 'Competing price book',
      });
    case 'pending_manual_revision':
      return t('marketplaceBinding.reviewIssueCodes.pending_manual_revision', {
        defaultValue: 'Pending manual revision',
      });
    case 'concurrent_policy_edit':
      return t('marketplaceBinding.reviewIssueCodes.concurrent_policy_edit', {
        defaultValue: 'Concurrent policy edit',
      });
    case 'billed_period_protected':
      return t('marketplaceBinding.reviewIssueCodes.billed_period_protected', {
        defaultValue: 'Billed period protected',
      });
    case 'shared_template_conflict':
      return t('marketplaceBinding.reviewIssueCodes.shared_template_conflict', {
        defaultValue: 'Shared template conflict',
      });
    case 'unauthorized_auto_apply':
      return t('marketplaceBinding.reviewIssueCodes.unauthorized_auto_apply', {
        defaultValue: 'Unauthorized automatic repricing',
      });
    case 'ineligible_target':
      return t('marketplaceBinding.reviewIssueCodes.ineligible_target', {
        defaultValue: 'Ineligible target',
      });
    default:
      return value;
  }
}

function policyRateLabel(t: TFunction, pricingMode: string | null | undefined, rate: string): string {
  switch (pricingMode) {
    case 'markup':
      return t('marketplaceBinding.pricingSection.policyRate.markup', {
        defaultValue: 'Markup {{rate}}',
        rate,
      });
    case 'target_margin':
      return t('marketplaceBinding.pricingSection.policyRate.targetMargin', {
        defaultValue: 'Target margin {{rate}}',
        rate,
      });
    default:
      return [pricingMode, rate].filter(Boolean).join(' ');
  }
}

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
      <div className="rounded-md border border-[rgb(var(--color-border-200))] bg-[rgb(var(--color-card))] p-tile">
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
        <AlertDescription>
          {error ?? t('marketplaceBinding.errors.loadFailed', {
            defaultValue: 'Unable to load contract marketplace controls.',
          })}
        </AlertDescription>
      </Alert>
    );
  }

  const applyLabel = t('marketplaceBinding.previewSection.apply', {
    defaultValue: 'Activate & apply to eligible period',
  });
  const eligibleSubjects = ctx.availableSubjectMappings.filter((s) =>
    quantityAuthority === 'assigned' ? s.subjectFamily === 'pool' : true
  );

  return (
    <div
      id={`contract-marketplace-panel-${idScope}`}
      className="space-y-field rounded-lg border border-[rgb(var(--color-border-200))] bg-[rgb(var(--color-card))] p-tile"
    >
      <div className="flex items-center justify-between gap-toolbar">
        <div>
          <h4 className="text-sm font-semibold text-[rgb(var(--color-text-900))]">
            {t('marketplaceBinding.title', {
              defaultValue: 'Marketplace quantity binding & pricing rules',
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
          size="icon"
          onClick={() => void loadContext()}
          disabled={busy}
        >
          <RefreshCw className="h-3.5 w-3.5" />
        </Button>
      </div>

      {/* Section 1: Quantity Authority Binding */}
      <div className="space-y-head rounded-md border border-[rgb(var(--color-border-200))] bg-[rgb(var(--color-background))] p-tile">
        <div className="flex items-center justify-between">
          <span className="text-xs font-semibold uppercase tracking-wide text-[rgb(var(--color-text-700))]">
            {t('marketplaceBinding.quantitySection.title', { defaultValue: '1. Quantity authority binding' })}
          </span>
          {ctx.activeBinding ? (
            <Badge variant="info">
              {quantityAuthorityLabel(t, ctx.activeBinding.quantityAuthority)}
            </Badge>
          ) : (
            <Badge variant="default-muted">
              {t('marketplaceBinding.quantitySection.unbound', { defaultValue: 'Not bound' })}
            </Badge>
          )}
        </div>

        <div className="grid grid-cols-1 gap-field md:grid-cols-3">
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
                {
                  value: 'cost_only',
                  label: t('marketplaceBinding.quantitySection.authorityOptions.costOnly', {
                    defaultValue: 'Cost only (fixed bundle attribution)',
                  }),
                },
                {
                  value: 'contracted',
                  label: t('marketplaceBinding.quantitySection.authorityOptions.contracted', {
                    defaultValue: 'Contracted quantity',
                  }),
                },
                {
                  value: 'procured',
                  label: t('marketplaceBinding.quantitySection.authorityOptions.procured', {
                    defaultValue: 'Procured subscription quantity',
                  }),
                },
                {
                  value: 'assigned',
                  label: t('marketplaceBinding.quantitySection.authorityOptions.assigned', {
                    defaultValue: 'Assigned pool seats',
                  }),
                },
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
                      ? t('marketplaceBinding.quantitySection.subjectRequired', {
                        defaultValue: 'Select required subject...',
                      })
                      : t('marketplaceBinding.quantitySection.subjectNone', { defaultValue: 'None' }),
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
                {
                  value: NONE_VALUE,
                  label: t('marketplaceBinding.quantitySection.offerAuto', {
                    defaultValue: 'Auto / inherit from product',
                  }),
                },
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
            <NumericInput
              id={`contract-binding-stale-hours-${idScope}`}
              disabled={disabled || busy}
              min={1}
              value={textToNumber(staleAfterHours)}
              onChange={(value) => setStaleAfterHours(numberToText(value))}
            />
          </div>

          <div>
            <Label htmlFor={`contract-binding-start-${idScope}`}>
              {t('marketplaceBinding.quantitySection.effectiveStart', { defaultValue: 'Effective start' })}
            </Label>
            <DatePicker
              id={`contract-binding-start-${idScope}`}
              clearable
              value={dateFromString(bindingEffectiveStart)}
              onChange={(date) => setBindingEffectiveStart(dateToString(date))}
              disabled={disabled || busy}
            />
          </div>

          <div>
            <Label htmlFor={`contract-binding-end-${idScope}`}>
              {t('marketplaceBinding.quantitySection.effectiveEnd', {
                defaultValue: 'Effective end (optional)',
              })}
            </Label>
            <DatePicker
              id={`contract-binding-end-${idScope}`}
              clearable
              value={dateFromString(bindingEffectiveEnd)}
              onChange={(date) => setBindingEffectiveEnd(dateToString(date))}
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
              <Save className="h-3.5 w-3.5" />
              {t('marketplaceBinding.quantitySection.save', { defaultValue: 'Save binding' })}
            </Button>
          </div>
        </div>
      </div>

      {/* Section 2: Pricing Policy Controls (Independent of Quantity) */}
      <div className="space-y-field rounded-md border border-[rgb(var(--color-border-200))] bg-[rgb(var(--color-background))] p-tile">
        <div className="flex items-center justify-between">
          <span className="text-xs font-semibold uppercase tracking-wide text-[rgb(var(--color-text-700))]">
            {t('marketplaceBinding.pricingSection.title', {
              defaultValue: '2. Pricing policy control (independent of quantity)',
            })}
          </span>
          <Badge variant="secondary">
            {precedenceLabel(t, ctx.pricingControl.precedenceSource)}
          </Badge>
        </div>

        <div className="grid grid-cols-1 gap-field md:grid-cols-3">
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
                    ? t('marketplaceBinding.pricingSection.modeOptions.inheritNamed', {
                      defaultValue: 'Inherit product policy ({{policy}})',
                      policy: ctx.pricingControl.inheritedProductPolicyName,
                    })
                    : t('marketplaceBinding.pricingSection.modeOptions.inherit', {
                      defaultValue: 'Inherit product policy / catalogue default',
                    }),
                },
                {
                  value: 'contract_policy',
                  label: t('marketplaceBinding.pricingSection.modeOptions.contractPolicy', {
                    defaultValue: 'Contract-item pricing policy override',
                  }),
                },
                {
                  value: 'fixed_rate',
                  label: t('marketplaceBinding.pricingSection.modeOptions.fixedRate', {
                    defaultValue: 'Fixed-rate agreement override',
                  }),
                },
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
                    {
                      value: NONE_VALUE,
                      label: t('marketplaceBinding.pricingSection.selectPolicy', {
                        defaultValue: 'Select policy...',
                      }),
                    },
                    ...ctx.availablePolicies.map((p) => ({
                      value: p.policyId,
                      label: `${p.displayName}${p.rateDecimal ? ` (${policyRateLabel(t, p.pricingMode, formatRatePercent(p.rateDecimal))})` : ''}`,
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
                    {
                      value: NONE_VALUE,
                      label: t('marketplaceBinding.pricingSection.timingOptions.policyDefault', {
                        defaultValue: 'Use policy default',
                      }),
                    },
                    {
                      value: 'next_service_period_boundary',
                      label: t('marketplaceBinding.pricingSection.timingOptions.nextBoundary', {
                        defaultValue: 'Next service period boundary',
                      }),
                    },
                    {
                      value: 'renewal_only',
                      label: t('marketplaceBinding.pricingSection.timingOptions.renewalOnly', {
                        defaultValue: 'Renewal only',
                      }),
                    },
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
                    {
                      value: NONE_VALUE,
                      label: t('marketplaceBinding.quantitySection.offerAuto', {
                        defaultValue: 'Auto / inherit from product',
                      }),
                    },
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
                    {
                      value: NONE_VALUE,
                      label: t('marketplaceBinding.pricingSection.costAuthorityDefault', {
                        defaultValue: 'Use offer / policy default',
                      }),
                    },
                    { value: 'provider_api', label: costSourceLabel(t, 'provider_api') },
                    { value: 'csv_import', label: costSourceLabel(t, 'csv_import') },
                    { value: 'statement', label: costSourceLabel(t, 'statement') },
                    { value: 'manual', label: costSourceLabel(t, 'manual') },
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
            <Save className="h-3.5 w-3.5" />
            {t('marketplaceBinding.pricingSection.save', { defaultValue: 'Save pricing rule' })}
          </Button>
        </div>
      </div>

      {/* Section 3: First-Eligible-Period Impact Preview & Apply */}
      <div className="space-y-field rounded-md border border-[rgb(var(--color-border-200))] bg-[rgb(var(--color-background))] p-tile">
        <div className="flex flex-wrap items-end justify-between gap-field">
          <div className="flex min-w-0 flex-wrap items-end gap-field">
            <div className="min-w-0">
              <Label htmlFor={`contract-preview-start-${idScope}`}>
                {t('marketplaceBinding.previewSection.periodStart', {
                  defaultValue: 'First eligible period start',
                })}
              </Label>
              <DatePicker
                id={`contract-preview-start-${idScope}`}
                clearable
                className="w-short-control max-w-full"
                value={dateFromString(periodStart)}
                onChange={(date) => {
                  setPeriodStart(dateToString(date));
                  setPreview(null);
                }}
                disabled={busy}
              />
            </div>
            <div className="min-w-0">
              <Label htmlFor={`contract-preview-end-${idScope}`}>
                {t('marketplaceBinding.previewSection.periodEnd', { defaultValue: 'Period end' })}
              </Label>
              <DatePicker
                id={`contract-preview-end-${idScope}`}
                clearable
                className="w-short-control max-w-full"
                value={dateFromString(periodEnd)}
                onChange={(date) => {
                  setPeriodEnd(dateToString(date));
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
            <Eye className="h-3.5 w-3.5" />
            {t('marketplaceBinding.previewSection.runPreview', {
              defaultValue: 'Preview first-eligible-period impact',
            })}
          </Button>
        </div>

        {preview && (
          <div id={`contract-marketplace-preview-result-${idScope}`} className="space-y-block pt-head">
            <div className="grid grid-cols-1 gap-block lg:grid-cols-2">
              {/* Quantity Impact Card */}
              <div className="min-w-0 space-y-head overflow-hidden rounded border border-[rgb(var(--color-border-200))] bg-[rgb(var(--color-card))] p-tile text-xs">
                <div className="flex items-center justify-between">
                  <span className="font-semibold text-[rgb(var(--color-text-900))]">
                    {t('marketplaceBinding.previewSection.quantityHeading', {
                      defaultValue: 'Quantity reconciliation',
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
                        ? t('marketplaceBinding.previewSection.held', { defaultValue: 'Held' })
                        : outcomeLabel(t, preview.reconciliation.outcomeCategory)}
                    </Badge>
                  ) : (
                    <Badge variant="default-muted">
                      {t('marketplaceBinding.quantitySection.unbound', { defaultValue: 'Not bound' })}
                    </Badge>
                  )}
                </div>

                {preview.reconciliation ? (
                  <div className="space-y-fact">
                    <div>
                      {t('marketplaceBinding.previewSection.authority', { defaultValue: 'Authority:' })}{' '}
                      <strong>
                        {quantityAuthorityLabel(t, preview.reconciliation.quantityAuthority)}
                      </strong>{' '}
                      ({preview.reconciliation.unitOfMeasure})
                    </div>
                    <div>
                      {t('marketplaceBinding.previewSection.contracted', {
                        defaultValue: 'Contracted:',
                      })}{' '}
                      <strong className="tabular-nums">
                        {formatQuantityDecimal(preview.reconciliation.contractedQuantity)}
                      </strong>{' '}
                      → {t('marketplaceBinding.previewSection.proposed', { defaultValue: 'Proposed:' })}{' '}
                      <strong className="tabular-nums">
                        {formatQuantityDecimal(preview.reconciliation.proposedQuantity)}
                      </strong>
                      {preview.reconciliation.quantityDeltaFromContracted && (
                        <span className="ml-toolbar text-[rgb(var(--color-text-600))]">
                          (Δ {formatQuantityDecimal(preview.reconciliation.quantityDeltaFromContracted)})
                        </span>
                      )}
                    </div>
                    {preview.reconciliation.holdDecision.isHeld && (
                      <Alert variant="warning" className="mt-head min-w-0 overflow-hidden">
                        <AlertDescription className="min-w-0 space-y-fact break-words text-xs">
                          <div className="flex items-center gap-toolbar font-medium">
                            <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
                            <span>
                              {t('marketplaceBinding.previewSection.holdActive', {
                                defaultValue: 'Billing hold active for this item',
                              })}
                            </span>
                          </div>
                          <ul className="list-disc space-y-title pl-indent">
                            {preview.reconciliation.holdDecision.holdReasons.map((r, i) => (
                              <li key={`${r.code}-${i}`} className="break-words [overflow-wrap:anywhere]">
                                {r.message}
                              </li>
                            ))}
                          </ul>
                          {preview.reconciliation.lastGoodEvidence.quantity && (
                            <div className="pt-fact text-[rgb(var(--color-text-700))]">
                              {t('marketplaceBinding.previewSection.lastGoodQuantity', {
                                defaultValue: 'Last-good quantity evidence:',
                              })}{' '}
                              <strong>
                                {formatQuantityDecimal(
                                  preview.reconciliation.lastGoodEvidence.quantity.quantity
                                )}{' '}
                                {preview.reconciliation.lastGoodEvidence.quantity.unit}
                              </strong>{' '}
                              {t('marketplaceBinding.previewSection.observedOn', {
                                defaultValue: '(observed {{date}})',
                                date: formatIsoDateShort(preview.reconciliation.lastGoodEvidence.quantity.observedAt),
                              })}
                            </div>
                          )}
                          {preview.reconciliation.lastGoodEvidence.price && (
                            <div className="text-[rgb(var(--color-text-700))]">
                              {t('marketplaceBinding.previewSection.lastGoodPrice', {
                                defaultValue: 'Last-good price evidence:',
                              })}{' '}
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
                    {t('marketplaceBinding.previewSection.noBinding', {
                      defaultValue: 'No active quantity-authority binding configured yet; standing contracted quantity applies.',
                    })}
                  </p>
                )}
              </div>

              {/* Price Impact Card */}
              <div className="min-w-0 space-y-head overflow-hidden rounded border border-[rgb(var(--color-border-200))] bg-[rgb(var(--color-card))] p-tile text-xs">
                <div className="flex items-center justify-between">
                  <span className="font-semibold text-[rgb(var(--color-text-900))]">
                    {t('marketplaceBinding.previewSection.pricingHeading', {
                      defaultValue: 'Unit price impact',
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
                    {previewStatusLabel(t, preview.pricingPreview.status)}
                  </Badge>
                </div>

                <div className="space-y-fact">
                  <div>
                    {t('marketplaceBinding.previewSection.eligiblePeriod', {
                      defaultValue: 'Eligible period:',
                    })}{' '}
                    <strong>
                      {preview.servicePeriodStart} – {preview.servicePeriodEnd}
                    </strong>
                  </div>
                  <div>
                    {t('marketplaceBinding.previewSection.effectiveDate', {
                      defaultValue: 'Effective pricing date:',
                    })}{' '}
                    <strong>{formatIsoDateShort(preview.pricingPreview.resolvedEffectiveDate)}</strong>
                  </div>
                  <div>
                    {t('marketplaceBinding.previewSection.currentPrice', {
                      defaultValue: 'Current unit sell price:',
                    })}{' '}
                    <strong className="tabular-nums">
                      {preview.pricingPreview.currentUnitRateMinorUnits !== null
                        ? format.money(
                            preview.pricingPreview.currentUnitRateMinorUnits,
                            preview.currencyCode
                          )
                        : '—'}
                    </strong>{' '}
                    → {t('marketplaceBinding.previewSection.proposed', { defaultValue: 'Proposed:' })}{' '}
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
                      {t('marketplaceBinding.previewSection.precedence', {
                        defaultValue: 'Precedence: {{source}}',
                        source: precedenceLabel(t, preview.pricingPreview.evaluation.precedenceSource),
                      })}
                      {preview.pricingPreview.evaluation.costBasis && (
                        <>
                          {' · '}
                          {t('marketplaceBinding.previewSection.wholesaleCost', {
                            defaultValue: 'Wholesale cost: {{cost}} ({{source}})',
                            cost: formatDecimalMoney(
                              format,
                              preview.pricingPreview.evaluation.costBasis.costEntry.unit_cost,
                              preview.pricingPreview.evaluation.costBasis.costEntry.currency_code
                            ),
                            source: costSourceLabel(
                              t,
                              preview.pricingPreview.evaluation.costBasis.governingSource
                            ),
                          })}
                        </>
                      )}
                    </div>
                  )}
                </div>

                {preview.pricingPreview.issues.length > 0 && (
                  <Alert variant="destructive" className="mt-head">
                    <AlertDescription className="text-xs">
                      <ul className="list-disc pl-indent">
                        {preview.pricingPreview.issues.map((issue, idx) => (
                          <li key={`${issue.issueCode}-${idx}`}>
                            <strong>{reviewIssueLabel(t, issue.issueCode)}:</strong> {issue.summary}
                          </li>
                        ))}
                      </ul>
                    </AlertDescription>
                  </Alert>
                )}
              </div>
            </div>

            <div className="flex items-center justify-between pt-fact">
              <div className="flex items-center gap-toolbar text-xs text-[rgb(var(--color-text-600))]">
                {preview.pricingPreview.status === 'already_applied' ? (
                  <>
                    <CheckCircle2 className="h-4 w-4 text-success" />
                    <span>
                      {t('marketplaceBinding.previewSection.alreadyApplied', {
                        defaultValue: 'Already applied for this eligible period (re-applying is a safe no-op).',
                      })}
                    </span>
                  </>
                ) : (
                  <>
                    <ShieldCheck className="h-4 w-4" />
                    <span>
                      {t('marketplaceBinding.previewSection.previewOnly', {
                        defaultValue: 'Preview only — no billing revisions are written until you click "{{action}}".',
                        action: applyLabel,
                      })}
                    </span>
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
                  {applyLabel}
                </Button>
              )}
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
