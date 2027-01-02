'use client';

import React, { useEffect, useRef } from 'react';
import { Label } from '@alga-psa/ui/components/Label';
import { CurrencyInput } from '@alga-psa/ui/components/CurrencyInput';
import { NumericInput } from '@alga-psa/ui/components/NumericInput';
import { Input } from '@alga-psa/ui/components/Input';
import { Alert, AlertDescription } from '@alga-psa/ui/components/Alert';
import CustomSelect from '@alga-psa/ui/components/CustomSelect';
import { RadioGroup } from '@alga-psa/ui/components/RadioGroup';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import {
  useBillingFrequencyOptions,
  useFormatBillingFrequency,
  useFormatContractLineType,
} from '@alga-psa/billing/hooks/useBillingEnumOptions';
import { resolveEffectiveBillingTiming } from '@shared/billingClients/contractLineTimingRule';
import {
  isSupportedContractCadenceFrequency,
  type DivergentFrequencyResolution,
} from '@shared/billingClients/clientCadenceFrequencyRule';
import {
  ClientCadenceFrequencyNotice,
  useClientCadenceFrequencyIntentMessage,
  useClientCadencePeriodRateLabel,
  useFormatClientBillingCycle,
  useUnsupportedContractCadenceFrequencyMessage,
} from '../ClientCadenceFrequencyNotice';
import {
  templateLineClientCadenceIntent,
  unsupportedContractCadenceTemplateFrequency,
} from './templateLineFrequency';
import { useTemplateMoney } from '../useTemplateMoney';
import {
  describeTemplateAmountField,
  editedAmount,
  effectiveAmount,
  listTemplateAmountFields,
  prefillCatalogEdits,
  withAmountEdit,
  type TemplateAmountFieldRef,
} from './templateLineAmounts';
import type {
  ClientTemplateLineEditInput,
  ClientTemplateLinesView,
} from '@alga-psa/billing/actions/contractWizardActions';
import {
  resolveLineHourlyMinutes,
  wholeMinutes,
} from '@alga-psa/billing/lib/billing/compute/hourlyTerms';
import { minorUnitsToTypedAmount, typedAmountToMinorUnits } from '../../../../lib/typedAmount';

interface TemplateLinesStepProps {
  view: ClientTemplateLinesView | null;
  isLoading: boolean;
  loadError: string | null;
  edits: ClientTemplateLineEditInput[];
  onChange: (edits: ClientTemplateLineEditInput[]) => void;
  /** The view's billing cycle is the billing profile's own, not the client's. */
  fromBillingProfile?: boolean;
}

/**
 * Per-line editor for a contract being created from a template. The server
 * clones every template line; this step only collects per-line edits (keyed by
 * template line id) that are applied on top of the faithful clone. Anything
 * left untouched is copied from the template as-is.
 */
/**
 * What the cloned line will bill under: the template line's own value (an
 * explicit 0 included), else the per-service template configuration's copy —
 * the engine's precedence. A wizard-built template stores the terms per
 * service and leaves the line null, so reading the line alone showed nothing.
 * null means the services disagree and no single number is honest.
 */
function effectiveTemplateMinutes(
  line: ClientTemplateLinesView['lines'][number],
  field: 'minimum_billable_time' | 'round_up_to_nearest',
): number | null {
  return resolveLineHourlyMinutes(
    line[field],
    // A member that clones no hourly configuration — a standalone time pool on
    // the line — projects null and states nothing about these terms. Counting
    // it as "0 minutes" would make an unvarying line read as "varies".
    line.services.map((service) => service[field]).filter((value) => value != null),
  );
}

/** A template line keeps its own timing (cloned as-is); the wizard only displays it. */
function useFormatTemplateLineTiming() {
  const { t } = useTranslation('msp/contracts');
  return (line: { line_type: string; billing_timing: string }) =>
    resolveEffectiveBillingTiming(line.line_type, line.billing_timing) === 'advance'
      ? t('wizardReview.billingTiming.advance', { defaultValue: 'In advance' })
      : t('wizardReview.billingTiming.arrears', { defaultValue: 'In arrears' });
}

export function TemplateLinesStep({ view, isLoading, loadError, edits, onChange, fromBillingProfile }: TemplateLinesStepProps) {
  const { t } = useTranslation('msp/contracts');

  if (isLoading) {
    return (
      <p className="text-sm text-muted-foreground">
        {t('wizardTemplateLines.loading', { defaultValue: 'Loading template lines...' })}
      </p>
    );
  }
  if (loadError) {
    return (
      <Alert variant="destructive">
        <AlertDescription>{loadError}</AlertDescription>
      </Alert>
    );
  }
  if (!view) {
    return (
      <p className="text-sm text-muted-foreground">
        {t('wizardTemplateLines.noTemplate', { defaultValue: 'Select a template on the first step.' })}
      </p>
    );
  }

  return <TemplateLinesBody view={view} edits={edits} onChange={onChange} fromBillingProfile={fromBillingProfile} />;
}

function TemplateLinesBody({
  view,
  edits,
  onChange,
  fromBillingProfile = false,
}: Pick<TemplateLinesStepProps, 'edits' | 'onChange' | 'fromBillingProfile'> & {
  view: ClientTemplateLinesView;
}) {
  const { t } = useTranslation('msp/contracts');
  const frequencyOptions = useBillingFrequencyOptions();
  const formatFrequency = useFormatBillingFrequency();
  const formatLineType = useFormatContractLineType();
  const formatTiming = useFormatTemplateLineTiming();
  const templateMoney = useTemplateMoney(view.template_currency);
  const contractMoney = useTemplateMoney(view.currency_code);
  const clientPeriodRateLabel = useClientCadencePeriodRateLabel(view.client_billing_cycle);
  // The shared intent message is English by construction; render it from the
  // intent's status so a German reader gets a German sentence.
  const intentMessage = useClientCadenceFrequencyIntentMessage();
  const unsupportedContractCadenceMessage = useUnsupportedContractCadenceFrequencyMessage();
  const formatCadenceName = useFormatClientBillingCycle();
  // Contract cadence schedules only the supported frequencies, so the select
  // offers only those: the rest would author a line with no service periods.
  const contractCadenceFrequencyOptions = frequencyOptions.filter((option) =>
    isSupportedContractCadenceFrequency(option.value),
  );

  // Pre-fill required, unset member rates from the contract-currency catalog once
  // per (template, currency). They are real edits, so the server writes exactly
  // what the form shows; an operator who clears one is not re-prefilled.
  const prefilledFor = useRef<string | null>(null);
  const prefillKey = `${view.template_id}|${view.currency_code}`;
  useEffect(() => {
    if (prefilledFor.current === prefillKey) return;
    prefilledFor.current = prefillKey;
    const next = prefillCatalogEdits(view, edits);
    if (next !== edits) onChange(next);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [prefillKey]);

  const editFor = (lineId: string): ClientTemplateLineEditInput =>
    edits.find((edit) => edit.template_line_id === lineId) ?? { template_line_id: lineId };

  const patchLine = (lineId: string, patch: Partial<ClientTemplateLineEditInput>) => {
    const existing = edits.some((edit) => edit.template_line_id === lineId);
    const next = existing
      ? edits.map((edit) => (edit.template_line_id === lineId ? { ...edit, ...patch } : edit))
      : [...edits, { template_line_id: lineId, ...patch }];
    onChange(next);
  };

  const patchServiceQuantity = (lineId: string, serviceId: string, quantity: number) => {
    const services = [...(editFor(lineId).services ?? [])];
    const index = services.findIndex((service) => service.service_id === serviceId);
    if (index >= 0) {
      services[index] = { ...services[index], quantity };
    } else {
      services.push({ service_id: serviceId, quantity });
    }
    patchLine(lineId, { services });
  };

  /** One amount input with its provenance note, reference amount and block message. */
  const renderAmount = (ref: TemplateAmountFieldRef, label: string, idSuffix: string) => {
    const edited = editedAmount(edits, ref);
    const effective = effectiveAmount(edits, ref);
    const field = ref.field;
    const resolvedPlaceholder = field.amount ?? (ref.kind === 'member_rate' ? field.catalog_amount : null);
    const missing = field.required && effective == null;
    const showReference =
      field.amount == null && field.template_amount != null && view.template_currency !== view.currency_code;
    const catalogPrefilled =
      edited != null && field.amount == null && field.catalog_amount != null && edited === field.catalog_amount;
    return (
      <div className="space-y-fact" key={idSuffix}>
        <Label htmlFor={`tpl-amount-${idSuffix}`} className="text-xs">
          {label}
        </Label>
        <CurrencyInput
          id={`tpl-amount-${idSuffix}`}
          currencyCode={view.currency_code}
          min={0}
          value={minorUnitsToTypedAmount(edited, view.currency_code)}
          placeholder={
            resolvedPlaceholder != null && field.amount != null
              ? templateMoney(resolvedPlaceholder).replace(/^\D+/, '')
              : undefined
          }
          onChange={(amount) => {
            const minor = amount === undefined ? undefined : typedAmountToMinorUnits(amount, view.currency_code);
            // More decimals than the currency has: not taken, never rounded.
            if (amount === undefined || minor !== undefined) onChange(withAmountEdit(edits, ref, minor));
          }}
        />
        {showReference && (
          <p className="text-xs text-muted-foreground">
            {t('wizardTemplateLines.templateReference', {
              defaultValue: 'Template: {{amount}} {{currency}}',
              amount: templateMoney(field.template_amount as number),
              currency: view.template_currency,
            })}
          </p>
        )}
        {catalogPrefilled && (
          <p className="text-xs text-muted-foreground">
            {t('wizardTemplateLines.catalogPrice', { defaultValue: 'Catalog price' })}
          </p>
        )}
        {missing && (
          <p className="text-xs text-amber-700">
            {t('wizardTemplateLines.noCurrencyAmount', {
              defaultValue: 'No {{currency}} amount. Enter one or the contract cannot be created.',
              currency: view.currency_code,
            })}
          </p>
        )}
        {!missing && edited === undefined && field.amount != null && (
          <p className="text-xs text-muted-foreground">
            {view.amount_source === 'price_set'
              ? t('wizardTemplateLines.fromTemplatePriceSet', {
                  defaultValue: "From the template's {{currency}} rates",
                  currency: view.currency_code,
                })
              : t('wizardTemplateLines.fromTemplateCurrency', {
                  defaultValue: 'From the template ({{currency}})',
                  currency: view.template_currency,
                })}
          </p>
        )}
      </div>
    );
  };

  const fieldsByLine = new Map<string, TemplateAmountFieldRef[]>();
  for (const ref of listTemplateAmountFields(view)) {
    const list = fieldsByLine.get(ref.line.template_line_id) ?? [];
    list.push(ref);
    fieldsByLine.set(ref.line.template_line_id, list);
  }
  /** A field is shown when the template has a slot for it (it is required or has a template amount). */
  const hasSlot = (ref: TemplateAmountFieldRef) =>
    ref.field.required || ref.field.template_amount != null || ref.field.amount != null;

  return (
    <div className="space-y-block">
      <div>
        <h3 className="text-lg font-semibold">
          {t('wizardTemplateLines.title', { defaultValue: 'Template lines' })}
        </h3>
        <p className="text-sm text-muted-foreground">
          {t('wizardTemplateLines.description', {
            defaultValue:
              'Every line of the template is created on the contract with its own name, billing frequency, services and rates. Change anything below to override it for this contract only; untouched values are copied from the template. Rates are in {{currency}}.',
            currency: view.currency_code,
          })}
        </p>
      </div>

      {view.amount_source === 'none' && (
        <Alert variant="info" id="template-fallback-alert">
          <AlertDescription>
            {t('wizardTemplateLines.fallbackAlert', {
              defaultValue:
                'This template has no {{currency}} rates. Its structure is copied; enter {{currency}} amounts below. Template amounts are shown for reference only and are not converted.',
              currency: view.currency_code,
            })}
          </AlertDescription>
        </Alert>
      )}

      {view.lines.length === 0 && (
        <Alert variant="destructive">
          <AlertDescription>
            {t('wizardTemplateLines.emptyTemplate', {
              defaultValue: 'This template has no lines, so there is nothing to create.',
            })}
          </AlertDescription>
        </Alert>
      )}

      {view.lines.map((line) => {
        const edit = editFor(line.template_line_id);
        const lineId = line.template_line_id;
        const lineFields = fieldsByLine.get(lineId) ?? [];
        const lineRate = effectiveAmount(edits, lineFields.find((ref) => ref.kind === 'line_base_rate')!);
        const lineLevel = lineFields.filter(
          (ref) => (ref.kind === 'line_base_rate' && line.line_type === 'Fixed') || ref.kind === 'line_overtime_rate',
        );
        const poolFields = lineFields.filter((ref) => ref.kind === 'bucket_overage_rate');
        // A template line that bills on the client's schedule is charged once
        // per CLIENT period whatever its own frequency says, so this step names
        // the cycle instead of offering a frequency the engine ignores — and
        // asks, before anything is written, when the two differ.
        const templateFollowsClientSchedule = (line.cadence_owner ?? 'client') === 'client';
        const followsClientSchedule =
          templateFollowsClientSchedule && edit.divergent_frequency_resolution !== 'contract-cadence';
        const cadenceIntent = templateLineClientCadenceIntent(line, view.client_billing_cycle, edit);
        const unsupportedContractCadenceFrequency = unsupportedContractCadenceTemplateFrequency(line, edit);
        const rateInContractCurrency = line.line_type !== 'Fixed' || lineRate == null ? null : contractMoney(lineRate);
        return (
          <section key={lineId} className="space-y-field rounded-md border p-tile">
            <div className="flex items-center justify-between gap-toolbar">
              <span className="text-xs uppercase tracking-wide text-muted-foreground">
                {formatLineType(line.line_type)}
              </span>
              {line.bucket_pool_count > 0 && (
                <span className="text-xs text-muted-foreground">
                  {t('wizardTemplateLines.bucketPools', {
                    defaultValue_one: '{{count}} bucket pool copied from the template',
                    defaultValue_other: '{{count}} bucket pools copied from the template',
                    count: line.bucket_pool_count,
                  })}
                </span>
              )}
            </div>

            <div className="grid grid-cols-1 gap-field md:grid-cols-2">
              <div className="space-y-label">
                <Label htmlFor={`tpl-line-name-${lineId}`}>
                  {t('wizardTemplateLines.lineName', { defaultValue: 'Line name' })}
                </Label>
                <Input
                  id={`tpl-line-name-${lineId}`}
                  value={edit.line_name ?? line.line_name}
                  onChange={(event) => patchLine(lineId, { line_name: event.target.value })}
                />
              </div>
              {templateFollowsClientSchedule ? (
                <div className="space-y-head">
                  {!followsClientSchedule ? (
                    <p className="text-sm text-[rgb(var(--color-text-600))]">
                      {t('clientCadenceFrequency.contractCadenceLinesBill', {
                        defaultValue: "Lines bill {{frequency}} on the contract's own schedule.",
                        frequency: formatCadenceName(edit.billing_frequency ?? line.billing_frequency),
                      })}
                    </p>
                  ) : cadenceIntent?.status === 'choice-required' ? (
                    <p className="text-sm text-[rgb(var(--color-text-600))]">
                      {fromBillingProfile
                        ? t('clientCadenceFrequency.followsBillingProfile', {
                            defaultValue: "Lines follow their billing profile's billing cycle ({{cycle}}).",
                            cycle: formatCadenceName(cadenceIntent.clientCycle),
                          })
                        : t('clientCadenceFrequency.followsClientSchedule', {
                            defaultValue: "Lines follow the client's billing schedule ({{cycle}}).",
                            cycle: formatCadenceName(cadenceIntent.clientCycle),
                          })}
                    </p>
                  ) : (
                    <ClientCadenceFrequencyNotice
                      clientBillingCycle={view.client_billing_cycle}
                      fromBillingProfile={fromBillingProfile}
                      pointerTarget="contract-lines-tab"
                      automationId={`tpl-line-client-cadence-${lineId}`}
                    />
                  )}
                  {cadenceIntent?.status === 'unsupported' && (
                    <Alert variant="destructive" id={`tpl-line-frequency-unsupported-${lineId}`}>
                      <AlertDescription>{intentMessage(cadenceIntent)}</AlertDescription>
                    </Alert>
                  )}
                  {cadenceIntent?.status === 'choice-required' && (
                    <div
                      className="space-y-head rounded-md border border-[rgb(var(--color-border-200))] bg-[rgb(var(--color-border-50))] p-tile"
                      data-automation-id={`tpl-line-frequency-choice-${lineId}`}
                    >
                      {!edit.divergent_frequency_resolution && (
                        <p className="text-xs text-[rgb(var(--color-text-500))]">{intentMessage(cadenceIntent)}</p>
                      )}
                      {line.line_type === 'Fixed' && (
                        <p className="text-sm">{t('divergentPresetFrequency.bundleRateScope', {
                          defaultValue: 'Bundle rates exclude unit-priced services. Those services are charged separately on the selected schedule.',
                        })}</p>
                      )}
                      <RadioGroup
                        id={`tpl-line-frequency-resolution-${lineId}`}
                        name={`tpl-line-frequency-resolution-${lineId}`}
                        value={edit.divergent_frequency_resolution ?? ''}
                        onChange={(value) =>
                          patchLine(lineId, {
                            divergent_frequency_resolution: value as DivergentFrequencyResolution,
                          })
                        }
                        options={[
                          {
                            value: 'contract-cadence',
                            label: rateInContractCurrency
                              ? t('divergentPresetFrequency.contractCadenceWithRate', {
                                  defaultValue: 'Bill bundle {{rate}} {{frequency}} on the contract’s own schedule',
                                  rate: rateInContractCurrency,
                                  frequency: formatCadenceName(cadenceIntent.authoredFrequency),
                                })
                              : t('divergentPresetFrequency.contractCadence', {
                                  defaultValue: 'Bill {{frequency}} on the contract’s own schedule',
                                  frequency: formatCadenceName(cadenceIntent.authoredFrequency),
                                }),
                          },
                          {
                            value: 'client-period',
                            label: rateInContractCurrency
                              ? t('divergentPresetFrequency.clientPeriodWithRate', {
                                  defaultValue: 'Bill bundle {{rate}} every {{cycle}} (client schedule)',
                                  rate: rateInContractCurrency,
                                  cycle: formatCadenceName(cadenceIntent.clientCycle),
                                })
                              : t('divergentPresetFrequency.clientPeriod', {
                                  defaultValue: 'Bill every {{cycle}} (client schedule)',
                                  cycle: formatCadenceName(cadenceIntent.clientCycle),
                                }),
                          },
                        ]}
                      />
                    </div>
                  )}
                </div>
              ) : (
                <div className="space-y-label">
                  <Label htmlFor={`tpl-line-frequency-${lineId}`}>
                    {t('wizardTemplateLines.billingFrequency', { defaultValue: 'Billing frequency' })}
                  </Label>
                  {/* The contract's own schedule honours this frequency, but
                      materializes periods only for the ones it supports: a
                      weekly line would never invoice, so the select offers
                      only those and holds no unsupported stored value. */}
                  <CustomSelect
                    id={`tpl-line-frequency-${lineId}`}
                    options={contractCadenceFrequencyOptions}
                    value={unsupportedContractCadenceFrequency === null ? (edit.billing_frequency ?? line.billing_frequency) : ''}
                    onValueChange={(value: string) => patchLine(lineId, { billing_frequency: value })}
                    placeholder={
                      unsupportedContractCadenceFrequency === null
                        ? formatFrequency(line.billing_frequency)
                        : t('clientCadenceFrequency.selectFrequencyPlaceholder', {
                            defaultValue: 'Select billing frequency',
                          })
                    }
                  />
                  {unsupportedContractCadenceFrequency !== null && (
                    <Alert variant="destructive" id={`tpl-line-contract-frequency-unsupported-${lineId}`}>
                      <AlertDescription>
                        {unsupportedContractCadenceMessage(unsupportedContractCadenceFrequency)}
                      </AlertDescription>
                    </Alert>
                  )}
                </div>
              )}
              <div className="space-y-label">
                <Label htmlFor={`tpl-line-timing-${lineId}`}>
                  {t('wizardBasics.billingTiming.label', { defaultValue: 'Billing timing' })}
                </Label>
                <p id={`tpl-line-timing-${lineId}`} className="text-sm">
                  {formatTiming(line)}
                </p>
              </div>
            </div>

            {lineLevel.filter(hasSlot).map((ref) =>
              renderAmount(
                ref,
                ref.kind === 'line_base_rate'
                  ? [
                      t('wizardTemplateLines.fixedBaseRate', { defaultValue: 'Fixed base rate' }),
                      // The amount is charged once per CLIENT period under client
                      // cadence, so the label says which period that is.
                      followsClientSchedule
                        ? `(${clientPeriodRateLabel})`
                        : '',
                    ].filter(Boolean).join(' ')
                  : t('wizardTemplateLines.overtimeRate', { defaultValue: 'Overtime rate' }),
                `${lineId}-${ref.kind}`,
              ),
            )}
            {line.line_type === 'Fixed' && !line.base_rate.required && line.base_rate.template_amount == null && (
              <p className="text-xs text-muted-foreground">
                {t('wizardTemplateLines.fixedBaseRateNone', {
                  defaultValue: 'The template sets no line rate; services follow their catalog prices.',
                })}
              </p>
            )}

            {line.line_type === 'Hourly' && (
              <div className="space-y-help">
                <div className="grid grid-cols-1 gap-field md:grid-cols-2">
                  <div className="space-y-label">
                    <Label htmlFor={`tpl-line-min-${lineId}`}>
                      {t('wizardTemplateLines.minimumBillableTime', { defaultValue: 'Minimum billable time (minutes)' })}
                    </Label>
                    <NumericInput
                      id={`tpl-line-min-${lineId}`}
                      maxDecimals={0}
                      min={0}
                      placeholder={edit.minimum_billable_time === undefined && effectiveTemplateMinutes(line, 'minimum_billable_time') === null
                        ? t('addLines.hourlyConfig.summaryVariesByService', { defaultValue: 'Varies by service' })
                        : undefined}
                      value={(edit.minimum_billable_time !== undefined
                        ? edit.minimum_billable_time
                        : effectiveTemplateMinutes(line, 'minimum_billable_time')) || undefined
                      }
                      onChange={(minutes) => patchLine(lineId, { minimum_billable_time: wholeMinutes(minutes) })}
                    />
                  </div>
                  <div className="space-y-label">
                    <Label htmlFor={`tpl-line-round-${lineId}`}>
                      {t('wizardTemplateLines.roundUpToNearest', { defaultValue: 'Round up to nearest (minutes)' })}
                    </Label>
                    <NumericInput
                      id={`tpl-line-round-${lineId}`}
                      maxDecimals={0}
                      min={0}
                      placeholder={edit.round_up_to_nearest === undefined && effectiveTemplateMinutes(line, 'round_up_to_nearest') === null
                        ? t('addLines.hourlyConfig.summaryVariesByService', { defaultValue: 'Varies by service' })
                        : undefined}
                      value={(edit.round_up_to_nearest !== undefined
                        ? edit.round_up_to_nearest
                        : effectiveTemplateMinutes(line, 'round_up_to_nearest')) || undefined
                      }
                      onChange={(minutes) => patchLine(lineId, { round_up_to_nearest: wholeMinutes(minutes) })}
                    />
                  </div>
                </div>
                <p className="text-xs text-muted-foreground">
                  {t('wizardTemplateLines.hourlyTermsZeroHint', {
                    defaultValue: 'Enter 0 for no minimum or no rounding.',
                  })}
                </p>
              </div>
            )}

            <div className="space-y-field">
              {line.services.map((service) => {
                const memberEdit = edit.services?.find((s) => s.service_id === service.service_id);
                const memberFields = lineFields.filter((ref) => ref.service?.service_id === service.service_id);
                const rateRef = memberFields.find((ref) => ref.kind === 'member_rate')!;
                const effectiveRate = effectiveAmount(edits, rateRef);
                // A member the template stores no rate for follows the catalog at
                // billing time; it is only unpriced when the catalog has nothing either.
                const unpriced =
                  !service.rate.required &&
                  effectiveRate == null &&
                  !(line.line_type === 'Fixed' && (lineRate != null || service.has_currency_price)) &&
                  !(line.line_type !== 'Fixed' && service.rate.catalog_amount != null);
                const rateLabel =
                  line.line_type === 'Hourly'
                    ? t('wizardTemplateLines.hourlyRate', { defaultValue: 'Hourly rate' })
                    : line.line_type === 'Usage'
                      ? t('wizardTemplateLines.unitRate', { defaultValue: 'Unit rate' })
                      : t('wizardTemplateLines.serviceRate', { defaultValue: 'Service rate' });
                const extraFields = memberFields.filter((ref) => ref.kind !== 'member_rate' && hasSlot(ref));
                return (
                  <div key={service.service_id} className="space-y-field">
                    <div className="grid grid-cols-1 items-start gap-block md:grid-cols-[1fr_120px_180px]">
                      <div className="space-y-label">
                        {/* The empty label line puts the name on the line of the fields beside it. */}
                        <span aria-hidden="true" className="hidden text-xs md:inline">&nbsp;</span>
                        <p className="flex min-h-control items-center text-sm font-medium">{service.service_name}</p>
                      </div>
                      <div className="space-y-label">
                        <Label htmlFor={`tpl-qty-${lineId}-${service.service_id}`} className="text-xs">
                          {t('wizardTemplateLines.quantity', { defaultValue: 'Quantity' })}
                        </Label>
                        <NumericInput
                          id={`tpl-qty-${lineId}-${service.service_id}`}
                          maxDecimals={0}
                          min={0}
                          value={memberEdit?.quantity !== undefined ? memberEdit.quantity : service.quantity}
                          onChange={(quantity) => patchServiceQuantity(lineId, service.service_id, quantity ?? 0)}
                        />
                      </div>
                      <div>
                        {renderAmount(rateRef, rateLabel, `${lineId}-${service.service_id}-rate`)}
                        {unpriced && (
                          <p className="text-xs text-amber-700">
                            {t('wizardTemplateLines.noCurrencyPrice', {
                              defaultValue:
                                'No {{currency}} price for this service. Enter a rate or the contract cannot be created.',
                              currency: view.currency_code,
                            })}
                          </p>
                        )}
                      </div>
                    </div>
                    {extraFields.length > 0 && (
                      <div className="grid grid-cols-1 gap-block md:grid-cols-[1fr_120px_180px]">
                        <div />
                        <div />
                        <div className="space-y-block">
                          {extraFields.map((ref) =>
                            renderAmount(
                              ref,
                              ref.kind === 'member_overtime_rate'
                                ? t('wizardTemplateLines.overtimeRate', { defaultValue: 'Overtime rate' })
                                : t('wizardTemplateLines.bucketOverageRate', { defaultValue: 'Overage rate' }),
                              `${lineId}-${service.service_id}-${ref.kind}`,
                            ),
                          )}
                        </div>
                      </div>
                    )}
                  </div>
                );
              })}
            </div>

            {poolFields.filter(hasSlot).length > 0 && (
              <div className="grid grid-cols-1 gap-block md:grid-cols-2">
                {poolFields.filter(hasSlot).map((ref) =>
                  renderAmount(
                    ref,
                    `${ref.poolName ?? ''} ${t('wizardTemplateLines.bucketOverageRate', { defaultValue: 'Overage rate' })}`.trim(),
                    `${lineId}-pool-${ref.poolId}`,
                  ),
                )}
              </div>
            )}
          </section>
        );
      })}
    </div>
  );
}

/**
 * The two terms as the review states them, in the same words the quick-add
 * preset row uses: "Min 30 min · Rounds to 10 min", an explicit 0 as "No
 * minimum" / "No rounding", and services that disagree as "Varies by service".
 */
function templateHourlyTermsSummary(
  t: (key: string, options?: Record<string, unknown>) => string,
  minutes: { minimum: number | null; roundUp: number | null },
): string {
  const varies = () =>
    t('addLines.hourlyConfig.summaryVariesByService', { defaultValue: 'Varies by service' });
  const minimum = minutes.minimum === null
    ? varies()
    : minutes.minimum === 0
      ? t('addLines.hourlyConfig.summaryNoMinimum', { defaultValue: 'No minimum' })
      : t('addLines.hourlyConfig.summaryMinimum', { defaultValue: 'Min {{count}} min', count: minutes.minimum });
  const rounding = minutes.roundUp === null
    ? varies()
    : minutes.roundUp === 0
      ? t('addLines.hourlyConfig.summaryNoRounding', { defaultValue: 'No rounding' })
      : t('addLines.hourlyConfig.summaryRounding', { defaultValue: 'Rounds to {{count}} min', count: minutes.roundUp });
  return `${minimum} · ${rounding}`;
}

/** Compact read-only summary used on the review step in template mode. */
export function TemplateLinesReview({
  view,
  edits,
}: {
  view: ClientTemplateLinesView;
  edits: ClientTemplateLineEditInput[];
}) {
  const { t } = useTranslation('msp/contracts');
  const formatFrequency = useFormatBillingFrequency();
  const formatLineType = useFormatContractLineType();
  const formatTiming = useFormatTemplateLineTiming();
  const formatClientBillingCycle = useFormatClientBillingCycle();
  const money = useTemplateMoney(view.currency_code);
  // What each line will actually bill on: the client's cycle for a line that
  // follows the client schedule, the authored frequency only where it is read.
  const billedCadence = (
    line: ClientTemplateLinesView['lines'][number],
    edit?: ClientTemplateLineEditInput,
  ): string => {
    const followsClientSchedule =
      (line.cadence_owner ?? 'client') === 'client' && edit?.divergent_frequency_resolution !== 'contract-cadence';
    if (followsClientSchedule && view.client_billing_cycle) {
      return formatClientBillingCycle(view.client_billing_cycle);
    }
    return formatFrequency(edit?.billing_frequency ?? line.billing_frequency);
  };
  const refsByLine = new Map<string, TemplateAmountFieldRef[]>();
  for (const ref of listTemplateAmountFields(view)) {
    const list = refsByLine.get(ref.line.template_line_id) ?? [];
    list.push(ref);
    refsByLine.set(ref.line.template_line_id, list);
  }
  return (
    <div className="space-y-head">
      <h3 className="text-base font-semibold">
        {t('wizardTemplateLines.reviewTitle', { defaultValue: 'Lines created from the template' })}
      </h3>
      <ul className="space-y-board-card text-sm">
        {view.lines.map((line) => {
          const edit = edits.find((e) => e.template_line_id === line.template_line_id);
          return (
            <li key={line.template_line_id} className="rounded-md border p-tile">
              <div className="font-medium">{edit?.line_name ?? line.line_name}</div>
              <div className="text-muted-foreground">
                {formatLineType(line.line_type)} · {billedCadence(line, edit)} · {formatTiming(line)}
              </div>
              <div className="text-muted-foreground">
                {line.services
                  .map((service) => {
                    const ref = (refsByLine.get(line.template_line_id) ?? []).find(
                      (r) => r.kind === 'member_rate' && r.service?.service_id === service.service_id,
                    );
                    const amount = ref ? effectiveAmount(edits, ref) : null;
                    return amount == null ? service.service_name : `${service.service_name} (${money(amount)})`;
                  })
                  .join(', ')}
              </div>
              {(refsByLine.get(line.template_line_id) ?? [])
                .filter((ref) => ref.kind !== 'member_rate')
                .map((ref) => ({ ref, amount: effectiveAmount(edits, ref) }))
                .filter(({ amount }) => amount != null)
                .map(({ ref, amount }) => (
                  <div
                    key={`${ref.kind}-${ref.service?.service_id ?? ref.poolId ?? ''}`}
                    className="text-muted-foreground"
                  >
                    {describeTemplateAmountField(t, ref)}: {money(amount as number)}
                  </div>
                ))}
              {/* The terms the cloned line will bill time under, always stated:
                  the line's own value, else the template's per-service copy. */}
              {line.line_type === 'Hourly' && (
                <div className="text-muted-foreground" id={`tpl-line-review-hourly-${line.template_line_id}`}>
                  {templateHourlyTermsSummary(t, {
                    minimum: edit?.minimum_billable_time !== undefined
                      ? edit.minimum_billable_time
                      : effectiveTemplateMinutes(line, 'minimum_billable_time'),
                    roundUp: edit?.round_up_to_nearest !== undefined
                      ? edit.round_up_to_nearest
                      : effectiveTemplateMinutes(line, 'round_up_to_nearest'),
                  })}
                </div>
              )}
            </li>
          );
        })}
      </ul>
    </div>
  );
}
