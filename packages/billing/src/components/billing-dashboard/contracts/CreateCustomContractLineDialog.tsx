'use client';


import { SUPPORTED_CONTRACT_CADENCE_FREQUENCIES } from '@shared/billingClients/clientCadenceFrequencyRule';
import { resolveUnitOfMeasure } from '@alga-psa/core/unitOfMeasure';
import React, { useState, useEffect } from 'react';
import { Dialog } from '@alga-psa/ui/components/Dialog';
import { Button } from '@alga-psa/ui/components/Button';
import { CreateButton } from '@alga-psa/ui/components/CreateButton';
import { CurrencyInput } from '@alga-psa/ui/components/CurrencyInput';
import { NumericInput } from '@alga-psa/ui/components/NumericInput';
import { Input } from '@alga-psa/ui/components/Input';
import CustomSelect from '@alga-psa/ui/components/CustomSelect';
import { Switch } from '@alga-psa/ui/components/Switch';
import { Alert, AlertDescription } from '@alga-psa/ui/components/Alert';
import { createCustomContractLine, CreateCustomContractLineInput, CustomContractLineServiceConfig } from '@alga-psa/billing/actions/contractLinePresetActions';
import { Package, Clock, Activity, X, Layers } from 'lucide-react';
import { Form } from '@alga-psa/ui/components/Form';
import { FormField } from '@alga-psa/ui/components/FormField';
import { FormActions } from '@alga-psa/ui/components/FormActions';
import { FormRow } from '@alga-psa/ui/components/FormSection';
import { FormSection } from '@alga-psa/ui/components/FormSection';
import { DatePicker } from '@alga-psa/ui/components/DatePicker';
import { dateFromString, dateToString } from '@alga-psa/ui/lib/dateInput';
import { BucketOverlayFields } from './BucketOverlayFields';
import { BucketOverlayInput } from './ContractWizard';
import { ServiceCatalogPicker } from './ServiceCatalogPicker';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { BillingTimingField } from './BillingTimingField';
import { useCurrencyFormat } from '@alga-psa/ui/lib';
import {
  getErrorMessage,
  isActionMessageError,
  isActionPermissionError,
} from '@alga-psa/ui/lib/errorHandling';

import { UsageServiceConfigPanel } from '../service-configurations/UsageServiceConfigPanel';
import { FixedServiceConfigPanel } from '../service-configurations/FixedServiceConfigPanel';
import type { IContractLineServiceRateTier } from '@alga-psa/types';
import { useClientBillingSchedule } from '../../../hooks/useClientBillingSchedule';
import { ClientCadenceClientUnassignedNotice, ClientCadenceCycleUnavailableNotice, ClientCadenceFrequencyNotice, useClientCadenceClientUnassignedMessage,
useClientCadenceCycleUnavailableMessage,
useClientCadencePeriodRateLabel, useFormatClientBillingCycleLabel } from './ClientCadenceFrequencyNotice';
import { DEFAULT_HOURLY_MINUTES } from '../../../constants/billing';
import { wholeMinutes } from '../../../lib/billing/compute/hourlyTerms';
import { ArrearsFirstInvoiceHint } from './ArrearsFirstInvoiceHint';
import { PrepaidBlockConfigFields } from './PrepaidBlockConfigFields';
import {
  draftToInput,
  emptyPrepaidBlockDraft,
  type PrepaidBlockConfigDraft,
  type PrepaidBlockDraftErrorCode,
} from './prepaidBlockConfigDraft';

const isReturnedActionError = (value: unknown) =>
  isActionMessageError(value) || isActionPermissionError(value);

// 'PrepaidBlock' is a UI-only choice: it saves an Hourly line plus a prepaid block config.
type PlanType = 'Fixed' | 'Hourly' | 'Usage' | 'PrepaidBlock';

interface CreateCustomContractLineDialogProps {
  isOpen: boolean;
  onClose: () => void;
  contractId: string;
  currencyCode?: string;
  /** Client and start date of the contract, to say when a Fixed arrears line's first partial period invoices. */
  clientId?: string | null;
  contractStartDate?: string | null;
  onCreated: () => Promise<void>;
}

export const CreateCustomContractLineDialog: React.FC<CreateCustomContractLineDialogProps> = ({
  isOpen,
  onClose,
  contractId,
  currencyCode,
  clientId = null,
  contractStartDate = null,
  onCreated,
}) => {
  const { t } = useTranslation('msp/contracts');
  const { money: formatMoney } = useCurrencyFormat();
  const money = (cents: number) => formatMoney(cents, currencyCode);
  const formatFrequency = useFormatClientBillingCycleLabel();
  const [planName, setPlanName] = useState('');
  const [planType, setPlanType] = useState<PlanType | null>(null);
  const [billingFrequency, setBillingFrequency] = useState<string>('monthly');
  const [billingTiming, setBillingTiming] = useState<'arrears' | 'advance'>('arrears');
  // Loaded whenever the dialog is open: a client-cadence line bills once per
  // CLIENT billing period, on the cycle of the profile that invoices it when
  // that one has its own. The cycle is both the first-invoice input and the
  // frequency this dialog persists.
  const { schedule: ownClientSchedule, newLineSchedule: clientSchedule, isLoading: isClientScheduleLoading } =
    useClientBillingSchedule(clientId, isOpen, { contractId });
  const clientBillingCycle = clientSchedule?.billingCycle ?? null;
  // The dialog has always created lines that invoice on the client's schedule.
  // Choosing the contract's own schedule is what unlocks a frequency choice.
  const [cadenceOwner, setCadenceOwner] = useState<'client' | 'contract'>('client');
  const followsClientSchedule = cadenceOwner === 'client';
  const isClientCycleUnknown = followsClientSchedule && (isClientScheduleLoading || !clientBillingCycle);
  const clientPeriodRateLabel = useClientCadencePeriodRateLabel(clientBillingCycle);
  const cycleUnavailableMessage = useClientCadenceCycleUnavailableMessage();
  const clientUnassignedMessage = useClientCadenceClientUnassignedMessage();
  useEffect(() => {
    if (followsClientSchedule && clientBillingCycle && billingFrequency !== clientBillingCycle) {
      setBillingFrequency(clientBillingCycle);
    } else if (!followsClientSchedule && !(SUPPORTED_CONTRACT_CADENCE_FREQUENCIES as readonly string[]).includes(billingFrequency)) {
      setBillingFrequency('monthly');
    }
  }, [followsClientSchedule, clientBillingCycle, billingFrequency]);
  const [invoiceLineDescription, setInvoiceLineDescription] = useState('');
  const [startDate, setStartDate] = useState<string>('');
  const [endDate, setEndDate] = useState<string>('');

  // Fixed plan state
  const [baseRate, setBaseRate] = useState<number | undefined>(undefined);
  const [billingCycleAlignment, setBillingCycleAlignment] = useState<'start' | 'end' | 'prorated'>('start');
  const [enableProration, setEnableProration] = useState<boolean>(false);

  // Services state
  const [fixedServices, setFixedServices] = useState<Array<{ service_id: string; service_name: string; quantity: number; pricing_basis: 'bundle' | 'unit'; unit_rate?: number | null }>>([]);
  const [hourlyServices, setHourlyServices] = useState<Array<{
    service_id: string;
    service_name: string;
    hourly_rate: number | undefined;
    bucket_overlay?: BucketOverlayInput | null;
  }>>([]);
  const [usageServices, setUsageServices] = useState<Array<{
    service_id: string;
    service_name: string;
    unit_rate: number | undefined;
    unit_of_measure: string;
    measurement_mode: 'additive' | 'period_total';
    minimum_usage: number;
    enable_tiered_pricing: boolean;
    rate_tiers: IContractLineServiceRateTier[];
    bucket_overlay?: BucketOverlayInput | null;
  }>>([]);

  const [prepaidBlockDraft, setPrepaidBlockDraft] = useState<PrepaidBlockConfigDraft>(emptyPrepaidBlockDraft());

  // Hourly plan state. Prefilled with the shared default so the terms the line
  // will bill under are on screen; a cleared field is an explicit 0 ("none"),
  // never a silent 15.
  const [minimumBillableTime, setMinimumBillableTime] = useState<number>(DEFAULT_HOURLY_MINUTES);
  const [roundUpToNearest, setRoundUpToNearest] = useState<number>(DEFAULT_HOURLY_MINUTES);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [isSaving, setIsSaving] = useState(false);

  // Load services when dialog opens
  useEffect(() => {
    if (isOpen) {
      // Catalog options are fetched server-side on demand via ServiceCatalogPicker.
    } else {
      resetForm();
    }
  }, [isOpen]);


  const prepaidBlockSoldAsRate = (): number | undefined => {
    const priced = hourlyServices.filter((service) => service.service_id);
    const target = priced.find((service) => service.service_id === prepaidBlockDraft.soldAsServiceId) ?? priced[0];
    return target?.hourly_rate || undefined;
  };

  const prepaidBlockErrorText = (code: PrepaidBlockDraftErrorCode): string => {
    switch (code) {
      case 'hoursInvalid':
        return t('prepaidBlock.errors.hoursInvalid', { defaultValue: 'Enter a block size greater than zero (fractions of an hour are allowed).' });
      case 'priceInvalid':
        return t('prepaidBlock.errors.priceInvalid', { defaultValue: 'Enter a block price of zero or more.' });
      case 'expiryInvalid':
        return t('prepaidBlock.errors.expiryInvalid', { defaultValue: 'Expiry must be a whole number of months from 1 to 120, or empty.' });
      case 'thresholdInvalid':
        return t('prepaidBlock.errors.thresholdInvalid', { defaultValue: 'The usage threshold must be a whole percentage from 1 to 99, or empty.' });
      default:
        return t('prepaidBlock.errors.serviceRequired', { defaultValue: 'The line needs at least one hourly service.' });
    }
  };

  const prepaidBlockIssues: PrepaidBlockDraftErrorCode[] = (() => {
    const parsed = draftToInput(prepaidBlockDraft, prepaidBlockSoldAsRate());
    return 'errors' in parsed ? parsed.errors : [];
  })();
  const prepaidBlockError = (code: PrepaidBlockDraftErrorCode) =>
    prepaidBlockIssues.includes(code) ? prepaidBlockErrorText(code) : null;

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (isSaving) return;
    if (followsClientSchedule && isClientScheduleLoading) return;
    if (isClientCycleUnknown) {
      setSubmitError(clientId ? cycleUnavailableMessage : clientUnassignedMessage);
      return;
    }
    if (planType === 'PrepaidBlock' && !currencyCode) {
      setSubmitError(t('createCustomLine.validation.prepaidBlockCurrencyRequired', {
        defaultValue: 'The contract needs a currency before a prepaid block can be priced.',
      }));
      return;
    }
    await savePlan();
  };

  const savePlan = async () => {
    setIsSaving(true);
    setSubmitError(null);
    try {
      // Build services array based on plan type
      const serviceConfigs: CustomContractLineServiceConfig[] = [];

      if (planType === 'Fixed') {
        fixedServices.forEach(service => {
          if (service.service_id) {
            serviceConfigs.push({
              service_id: service.service_id,
              quantity: service.quantity,
              pricing_basis: service.pricing_basis,
              // A bundle member has no unit rate; drop one left over from a unit selection.
              custom_rate: service.pricing_basis === 'unit' ? service.unit_rate ?? undefined : undefined,
            });
          }
        });
      } else if (planType === 'Hourly' || planType === 'PrepaidBlock') {
        hourlyServices.forEach(service => {
          if (service.service_id && service.hourly_rate) {
            serviceConfigs.push({
              service_id: service.service_id,
              custom_rate: service.hourly_rate,
              bucket_overlay: planType === 'Hourly' && service.bucket_overlay ? {
                total_minutes: service.bucket_overlay.total_minutes ?? 0,
                overage_rate: service.bucket_overlay.overage_rate ?? 0,
                allow_rollover: service.bucket_overlay.allow_rollover ?? false,
                billing_period: (service.bucket_overlay.billing_period || billingFrequency) as 'weekly' | 'monthly'
              } : null,
            });
          }
        });
      } else if (planType === 'Usage') {
        usageServices.forEach(service => {
          if (service.service_id && service.unit_rate) {
            serviceConfigs.push({
              service_id: service.service_id,
              custom_rate: service.unit_rate,
              unit_of_measure: service.unit_of_measure || resolveUnitOfMeasure({ fallback: 'C62' }).label,
              measurement_mode: service.measurement_mode,
              minimum_usage: service.minimum_usage,
              enable_tiered_pricing: service.enable_tiered_pricing,
              rate_tiers: service.rate_tiers.map(({ min_quantity, max_quantity, rate }) => ({ min_quantity, max_quantity: max_quantity ?? null, rate })),
              bucket_overlay: service.bucket_overlay ? {
                total_minutes: service.bucket_overlay.total_minutes ?? 0,
                overage_rate: service.bucket_overlay.overage_rate ?? 0,
                allow_rollover: service.bucket_overlay.allow_rollover ?? false,
                billing_period: (service.bucket_overlay.billing_period || billingFrequency) as 'weekly' | 'monthly'
              } : null,
            });
          }
        });
      }

      let prepaidBlockInput: CreateCustomContractLineInput['prepaid_block'] = null;
      if (planType === 'PrepaidBlock') {
        const parsed = draftToInput(prepaidBlockDraft, prepaidBlockSoldAsRate());
        if ('errors' in parsed) {
          setSubmitError(parsed.errors.map(prepaidBlockErrorText).join(' '));
          return;
        }
        prepaidBlockInput = parsed.input;
      }

      const input: CreateCustomContractLineInput = {
        contract_line_name: planName,
        contract_line_type: planType === 'PrepaidBlock' ? 'Hourly' : planType!,
        billing_frequency: followsClientSchedule ? clientBillingCycle! : billingFrequency,
        cadence_owner: cadenceOwner,
        billing_timing: planType === 'Fixed' ? billingTiming : 'arrears',
        invoice_line_description: invoiceLineDescription.trim() || null,
        start_date: startDate || null,
        end_date: endDate || null,
        services: serviceConfigs,
        ...(planType === 'Fixed' ? {
          base_rate: fixedServices.some(service => service.pricing_basis === 'bundle') ? baseRate ?? null : null,
          enable_proration: enableProration,
          billing_cycle_alignment: billingCycleAlignment,
        } : {}),
        ...(planType === 'Hourly' || planType === 'PrepaidBlock' ? {
          minimum_billable_time: minimumBillableTime,
          round_up_to_nearest: roundUpToNearest,
        } : {}),
        ...(prepaidBlockInput ? { prepaid_block: prepaidBlockInput } : {}),
      };

      const result = await createCustomContractLine(contractId, input);
      if (isReturnedActionError(result)) {
        setSubmitError(getErrorMessage(result));
        return;
      }
      await onCreated();
      onClose();
    } catch (error) {
      console.error('Error creating contract line:', error);
      const errorMessage = error instanceof Error
        ? error.message
        : t('createCustomLine.validation.failedToCreate', {
          defaultValue: 'Failed to create contract line',
        });
      setSubmitError(errorMessage);
    } finally {
      setIsSaving(false);
    }
  };

  const resetForm = () => {
    setPlanName('');
    setPlanType(null);
    // The dialog stays mounted between openings, so the cadence has to come
    // back to the client's schedule with everything else: a retained
    // 'contract' owner would put the next line on contract anniversary with
    // the reset 'monthly' frequency, which nobody asked for.
    setCadenceOwner('client');
    setBillingFrequency('monthly');
    setBillingTiming('arrears');
    setInvoiceLineDescription('');
    setStartDate('');
    setEndDate('');
    setBaseRate(undefined);
    setEnableProration(false);
    setBillingCycleAlignment('start');
    setMinimumBillableTime(DEFAULT_HOURLY_MINUTES);
    setRoundUpToNearest(DEFAULT_HOURLY_MINUTES);
    setPrepaidBlockDraft(emptyPrepaidBlockDraft());
    setFixedServices([]);
    setHourlyServices([]);
    setUsageServices([]);
    setSubmitError(null);
  };

  const formatCurrency = (cents: number | undefined) => {
    if (!cents) return money(0);
    return money(Number(cents));
  };

  const renderFixedConfig = () => {
    const handleAddFixedService = () => {
      setFixedServices([...fixedServices, { service_id: '', service_name: '', quantity: 1, pricing_basis: 'bundle' }]);
    };

    const handleRemoveFixedService = (index: number) => {
      const newServices = fixedServices.filter((_, i) => i !== index);
      setFixedServices(newServices);
    };

    const handleQuantityChange = (index: number, quantity: number) => {
      const newServices = [...fixedServices];
      newServices[index] = { ...newServices[index], quantity };
      setFixedServices(newServices);
    };

    return (
      <div className="space-y-field">
        <Alert variant="info">
          <AlertDescription className="text-sm">
            <strong>
              {t('createCustomLine.fixedServicesAlertHeading', {
                defaultValue: 'Fixed fee services',
              })}
              :
            </strong>{' '}
            {t('createCustomLine.fixedServicesPricingIntent', {
              defaultValue: 'Choose a bundle price or recurring seats/units for each service.',
            })}{' '}
            {t('createCustomLine.fixedServicesPricingExplanation', {
              defaultValue: 'Bundle allocations share the line base rate. Recurring seats bill the agreed quantity × unit rate each period without usage records.',
            })}
          </AlertDescription>
        </Alert>

        <FormField
          label={t('createCustomLine.servicesAndProductsLabel', {
            defaultValue: 'Services & products',
          })}
          required
          error={fixedServices.length === 0
            ? t('createCustomLine.validation.fixedServiceRequired', { defaultValue: 'At least one fixed service or product is required' })
            : null}
        >
          <div className="space-y-head">
            {fixedServices.map((service, index) => (
              <div key={index} className="flex items-start gap-field p-tile border border-[rgb(var(--color-border-200))] rounded-md bg-muted">
                <div className="flex-1 space-y-field">
                  <FormField
                    label={t('createCustomLine.itemLabel', {
                      defaultValue: 'Item {{index}}',
                      index: index + 1,
                    })}
                    required
                    error={!service.service_id
                      ? t('createCustomLine.validation.fixedServiceSelectRequired', {
                        defaultValue: 'Item {{index}}: Please select a service or product',
                        index: index + 1,
                      })
                      : null}
                  >
                    <ServiceCatalogPicker
                      value={service.service_id}
                      selectedLabel={service.service_name}
                      onSelect={(item) => {
                        const next = [...fixedServices];
                        next[index] = {
                          ...next[index],
                          service_id: item.service_id,
                          service_name: item.service_name
                        };
                        setFixedServices(next);
                      }}
                      itemKinds={['service', 'product']}
                      placeholder={t('createCustomLine.selectItemPlaceholder', {
                        defaultValue: 'Select an item',
                      })}
                      className="w-full"
                    />
                  </FormField>

                  <FormField
                    label={t(service.pricing_basis === 'unit' ? 'createCustomLine.recurringQuantity' : 'createCustomLine.allocationQuantity', {
                      defaultValue: service.pricing_basis === 'unit' ? 'Recurring quantity' : 'Allocation quantity',
                    })}
                    error={!Number.isFinite(service.quantity) || service.quantity < 0
                      ? t('createCustomLine.validation.invalidQuantity', { defaultValue: 'Quantity must be zero or greater.' })
                      : null}
                  >
                    <NumericInput
                      id={`quantity-${index}`}
                      className="w-24"
                      maxDecimals={0}
                      min={0}
                      value={service.quantity}
                      onChange={(quantity) => handleQuantityChange(index, quantity ?? 0)}
                    />
                  </FormField>
                  <FixedServiceConfigPanel
                    idPrefix={`custom-fixed-${index}-`}
                    currencyCode={currencyCode}
                    configuration={{ pricing_basis: service.pricing_basis, base_rate: service.unit_rate }}
                    quantity={service.quantity}
                    unitRateRequired
                    unitRateError={service.unit_rate == null || !Number.isFinite(service.unit_rate) || service.unit_rate < 0
                      ? t('createCustomLine.validation.recurringUnitRateRequired', { defaultValue: 'Enter a unit rate for each recurring service.' })
                      : null}
                    planFixedConfig={{ enable_proration: enableProration, billing_cycle_alignment: billingCycleAlignment }}
                    onConfigurationChange={updates => setFixedServices(current => current.map((item, i) => i === index
                      ? (() => {
                        const pricingBasis = updates.pricing_basis ?? item.pricing_basis;
                        // Switching back to bundle drops the unit rate: a bundle member has none.
                        return { ...item, pricing_basis: pricingBasis,
                          unit_rate: pricingBasis === 'bundle'
                            ? undefined
                            : updates.base_rate !== undefined ? updates.base_rate : item.unit_rate };
                      })()
                      : item))}
                    onPlanFixedConfigChange={updates => {
                      setEnableProration(updates.enable_proration ?? enableProration);
                      setBillingCycleAlignment(updates.billing_cycle_alignment ?? billingCycleAlignment);
                    }}
                    disabled={isSaving}
                  />
                </div>

                <Button
                  id={`remove-fixed-service-${index}`}
                  type="button"
                  variant="ghost"
                  size="sm"
                  onClick={() => handleRemoveFixedService(index)}
                  className="text-destructive hover:text-destructive hover:bg-destructive/10"
                >
                  <X className="h-4 w-4" />
                </Button>
              </div>
            ))}

            <CreateButton
              id="add-fixed-service-button"
              type="button"
              variant="outline"
              onClick={handleAddFixedService}
              className="w-full"
              label={t('createCustomLine.addItem', { defaultValue: 'Add item' })}
            />
          </div>
        </FormField>

        {fixedServices.length === 0 && (
          <div className="p-tile bg-muted border border-[rgb(var(--color-border-200))] rounded-md">
            <p className="text-sm text-muted-foreground text-center">
              {t('createCustomLine.noFixedItems', {
                defaultValue: 'No fixed fee items added yet. Click "Add item" above to get started.',
              })}
            </p>
          </div>
        )}
      </div>
    );
  };

  const renderHourlyConfig = () => {
    const handleAddHourlyService = () => {
      setHourlyServices([...hourlyServices, { service_id: '', service_name: '', hourly_rate: undefined }]);
    };

    const handleRemoveHourlyService = (index: number) => {
      const newServices = hourlyServices.filter((_, i) => i !== index);
      setHourlyServices(newServices);
    };

    const handleHourlyRateChange = (index: number, rate: number) => {
      const newServices = [...hourlyServices];
      newServices[index] = { ...newServices[index], hourly_rate: rate };
      setHourlyServices(newServices);
    };

    return (
      <div className="space-y-field">
        <Alert variant="info">
          <AlertDescription className="text-sm">
            <strong>
              {t('createCustomLine.hourlyServicesAlertHeading', {
                defaultValue: 'Hourly services',
              })}
              :
            </strong>{' '}
            {t('createCustomLine.hourlyServicesAlertDescription', {
              defaultValue: 'These services are billed based on actual time tracked.',
            })}
          </AlertDescription>
        </Alert>

        {hourlyServices.length > 0 && (
          <>
            <FormField
              label={t('createCustomLine.minimumBillableTimeLabel', {
                defaultValue: 'Minimum billable time (minutes)',
              })}
            >
              <NumericInput
                id="minimum-billable-time"
                className="w-32"
                maxDecimals={0}
                min={0}
                step={15}
                value={minimumBillableTime || undefined}
                onChange={(minutes) => setMinimumBillableTime(wholeMinutes(minutes))}
              />
            </FormField>

            <FormField
              label={t('createCustomLine.roundUpToNearestLabel', {
                defaultValue: 'Round up to nearest (minutes)',
              })}
              help={t('createCustomLine.hourlyTermsZeroHint', {
                defaultValue: 'Enter 0 for no minimum or no rounding.',
              })}
            >
              <NumericInput
                id="round-up-to-nearest"
                className="w-32"
                maxDecimals={0}
                min={0}
                step={15}
                value={roundUpToNearest || undefined}
                onChange={(minutes) => setRoundUpToNearest(wholeMinutes(minutes))}
              />
            </FormField>
          </>
        )}

        <FormField
          label={t('createCustomLine.hourlyServicesLabel', {
            defaultValue: 'Hourly services',
          })}
          required
          error={hourlyServices.length === 0
            ? t('createCustomLine.validation.hourlyServiceRequired', { defaultValue: 'At least one hourly service is required' })
            : null}
        >
          <div className="space-y-head">
            {hourlyServices.map((service, index) => (
              <div key={index} className="flex items-start gap-field p-tile border border-[rgb(var(--color-border-200))] rounded-md bg-muted">
                <div className="flex-1 space-y-field">
                  <FormField
                    label={t('createCustomLine.serviceLabel', {
                      defaultValue: 'Service {{index}}',
                      index: index + 1,
                    })}
                    required
                    error={!service.service_id
                      ? t('createCustomLine.validation.hourlyServiceSelectRequired', {
                        defaultValue: 'Service {{index}}: Please select a service',
                        index: index + 1,
                      })
                      : null}
                  >
                    <ServiceCatalogPicker
                      value={service.service_id}
                      selectedLabel={service.service_name}
                      onSelect={(item) => {
                        const next = [...hourlyServices];
                        next[index] = {
                          ...next[index],
                          service_id: item.service_id,
                          service_name: item.service_name,
                          hourly_rate: item.default_rate || undefined
                        };
                        setHourlyServices(next);
                      }}
                      itemKinds={['service']}
                      placeholder={t('createCustomLine.selectServicePlaceholder', {
                        defaultValue: 'Select a service',
                      })}
                      className="w-full"
                    />
                  </FormField>

                  <FormField
                    label={t('createCustomLine.hourlyRateLabel', {
                      defaultValue: 'Hourly rate',
                    })}
                    required
                    error={!service.hourly_rate
                      ? t('createCustomLine.validation.hourlyRateRequired', {
                        defaultValue: 'Service {{index}}: Hourly rate is required',
                        index: index + 1,
                      })
                      : null}
                  >
                    <div className="space-y-head">
                      <CurrencyInput
                        id={`hourly-rate-${index}`}
                        currencyCode={currencyCode}
                        min={0}
                        value={service.hourly_rate ? service.hourly_rate / 100 : undefined}
                        onChange={(rate) => handleHourlyRateChange(index, Math.round((rate ?? 0) * 100))}
                      />
                      <p className="text-xs text-muted-foreground">
                        {service.hourly_rate
                          ? t('createCustomLine.hourlyRateDisplay', {
                            defaultValue: '{{rate}}/hour',
                            rate: formatCurrency(service.hourly_rate),
                          })
                          : t('createCustomLine.enterHourlyRate', {
                            defaultValue: 'Enter hourly rate',
                          })}
                      </p>
                    </div>
                  </FormField>

                  {/* Bucket Overlay Section: not offered on Prepaid Block lines (one ledger: hour blocks) */}
                  {planType !== 'PrepaidBlock' && (
                    <div className="space-y-field pt-block border-t border-dashed border-[rgb(var(--color-border-200))]">
                      <FormField
                        layout="inline"
                        label={t('createCustomLine.addBucketOfHours', {
                          defaultValue: 'Add bucket of hours',
                        })}
                      >
                        <Switch
                          checked={Boolean(service.bucket_overlay)}
                          onCheckedChange={(checked) => {
                            const newServices = [...hourlyServices];
                            if (checked) {
                              newServices[index] = {
                                ...newServices[index],
                                bucket_overlay: {
                                  total_minutes: undefined,
                                  overage_rate: undefined,
                                  allow_rollover: false,
                                  billing_period: billingFrequency as 'weekly' | 'monthly'
                                }
                              };
                            } else {
                              newServices[index] = {
                                ...newServices[index],
                                bucket_overlay: null
                              };
                            }
                            setHourlyServices(newServices);
                          }}
                        />
                      </FormField>
                      {service.bucket_overlay && (
                        <BucketOverlayFields
                          currencyCode={currencyCode}
                          mode="hours"
                          value={service.bucket_overlay}
                          onChange={(overlay) => {
                            const newServices = [...hourlyServices];
                            newServices[index] = {
                              ...newServices[index],
                              bucket_overlay: overlay
                            };
                            setHourlyServices(newServices);
                          }}
                          automationId={`hourly-bucket-${index}`}
                          billingFrequency={billingFrequency}
                        />
                      )}
                    </div>
                  )}
                </div>

                <Button
                  id={`remove-hourly-service-${index}`}
                  type="button"
                  variant="ghost"
                  size="sm"
                  onClick={() => handleRemoveHourlyService(index)}
                  className="text-destructive hover:text-destructive hover:bg-destructive/10"
                >
                  <X className="h-4 w-4" />
                </Button>
              </div>
            ))}

            <CreateButton
              id="add-hourly-service-button"
              type="button"
              variant="outline"
              onClick={handleAddHourlyService}
              className="w-full"
              label={t('createCustomLine.addHourlyService', { defaultValue: 'Add hourly service' })}
            />
          </div>
        </FormField>

        {hourlyServices.length === 0 && (
          <div className="p-tile bg-muted border border-[rgb(var(--color-border-200))] rounded-md">
            <p className="text-sm text-muted-foreground text-center">
              {t('createCustomLine.noHourlyServices', {
                defaultValue: 'No hourly services added yet. Click "Add hourly service" above to get started.',
              })}
            </p>
          </div>
        )}
      </div>
    );
  };

  const renderUsageConfig = () => {
    const handleAddUsageService = () => {
      setUsageServices([...usageServices, { service_id: '', service_name: '', unit_rate: undefined, unit_of_measure: 'unit', measurement_mode: 'additive', minimum_usage: 0, enable_tiered_pricing: false, rate_tiers: [] }]);
    };

    const handleRemoveUsageService = (index: number) => {
      const newServices = usageServices.filter((_, i) => i !== index);
      setUsageServices(newServices);
    };

    const handleUsageRateChange = (index: number, rate: number) => {
      const newServices = [...usageServices];
      newServices[index] = { ...newServices[index], unit_rate: rate };
      setUsageServices(newServices);
    };

    return (
      <div className="space-y-field">
        <Alert variant="info">
          <AlertDescription className="text-sm">
            <strong>
              {t('createCustomLine.usageServicesAlertHeading', {
                defaultValue: 'Usage-based services',
              })}
              :
            </strong>{' '}
            {t('createCustomLine.usageServicesAlertDescription', {
              defaultValue: 'These services are billed based on actual consumption.',
            })}
          </AlertDescription>
        </Alert>

        <FormField
          label={t('createCustomLine.usageServicesLabel', {
            defaultValue: 'Usage-based services',
          })}
          required
          error={usageServices.length === 0
            ? t('createCustomLine.validation.usageServiceRequired', { defaultValue: 'At least one usage-based service is required' })
            : null}
        >
          <div className="space-y-head">
            {usageServices.map((service, index) => (
              <div key={index} className="flex items-start gap-field p-tile border border-[rgb(var(--color-border-200))] rounded-md bg-muted">
                <div className="flex-1 space-y-field">
                  <FormField
                    label={t('createCustomLine.serviceLabel', {
                      defaultValue: 'Service {{index}}',
                      index: index + 1,
                    })}
                    required
                    error={!service.service_id
                      ? t('createCustomLine.validation.usageServiceSelectRequired', {
                        defaultValue: 'Service {{index}}: Please select a service',
                        index: index + 1,
                      })
                      : null}
                  >
                    <ServiceCatalogPicker
                      value={service.service_id}
                      selectedLabel={service.service_name}
                      onSelect={(item) => {
                        const next = [...usageServices];
                        next[index] = {
                          ...next[index],
                          service_id: item.service_id,
                          service_name: item.service_name,
                          unit_rate: item.default_rate || undefined,
                          unit_of_measure: item.unit_of_measure || resolveUnitOfMeasure({ fallback: 'C62' }).label
                        };
                        setUsageServices(next);
                      }}
                      itemKinds={['service']}
                      placeholder={t('createCustomLine.selectServicePlaceholder', {
                        defaultValue: 'Select a service',
                      })}
                      className="w-full"
                    />
                  </FormField>

                  <FormField
                    label={t('createCustomLine.ratePerUnitLabel', {
                      defaultValue: 'Rate per unit',
                    })}
                    required
                    error={!service.unit_rate
                      ? t('createCustomLine.validation.unitRateRequired', {
                        defaultValue: 'Service {{index}}: Unit rate is required',
                        index: index + 1,
                      })
                      : null}
                  >
                    <div className="space-y-head">
                      <CurrencyInput
                        id={`unit-rate-${index}`}
                        currencyCode={currencyCode}
                        min={0}
                        value={service.unit_rate ? service.unit_rate / 100 : undefined}
                        onChange={(rate) => handleUsageRateChange(index, Math.round((rate ?? 0) * 100))}
                      />
                      <p className="text-xs text-muted-foreground">
                        {service.unit_rate
                          ? t('createCustomLine.unitRateDisplay', {
                            defaultValue: '{{rate}}/{{unit}}',
                            rate: formatCurrency(service.unit_rate),
                            unit: service.unit_of_measure || t('createCustomLine.defaultUnit', { defaultValue: 'unit' }),
                          })
                          : t('createCustomLine.enterUnitRate', {
                            defaultValue: 'Enter unit rate',
                          })}
                      </p>
                    </div>
                  </FormField>
                  <UsageServiceConfigPanel
                    idPrefix={`custom-usage-${index}-`}
                    currencyCode={currencyCode}
                    configuration={service}
                    rateTiers={service.rate_tiers}
                    onConfigurationChange={updates => setUsageServices(current => current.map((item, i) => i === index ? { ...item, ...updates, measurement_mode: updates.measurement_mode ?? item.measurement_mode, minimum_usage: updates.minimum_usage ?? item.minimum_usage } : item))}
                    onRateTiersChange={tiers => setUsageServices(current => current.map((item, i) => i === index ? { ...item, rate_tiers: tiers } : item))}
                    disabled={isSaving}
                  />

                  {/* Bucket Overlay Section */}
                  <div className="space-y-field pt-block border-t border-dashed border-[rgb(var(--color-border-200))]">
                    <FormField
                      layout="inline"
                      label={t('createCustomLine.addBucketOfConsumption', {
                        defaultValue: 'Add bucket of consumption',
                      })}
                    >
                      <Switch
                        checked={Boolean(service.bucket_overlay)}
                        onCheckedChange={(checked) => {
                          const newServices = [...usageServices];
                          if (checked) {
                            newServices[index] = {
                              ...newServices[index],
                              bucket_overlay: {
                                total_minutes: undefined,
                                overage_rate: undefined,
                                allow_rollover: false,
                                billing_period: billingFrequency as 'weekly' | 'monthly'
                              }
                            };
                          } else {
                            newServices[index] = {
                              ...newServices[index],
                              bucket_overlay: null
                            };
                          }
                          setUsageServices(newServices);
                        }}
                      />
                    </FormField>
                    {service.bucket_overlay && (
                      <BucketOverlayFields
                        currencyCode={currencyCode}
                        mode="usage"
                        value={service.bucket_overlay}
                        onChange={(overlay) => {
                          const newServices = [...usageServices];
                          newServices[index] = {
                            ...newServices[index],
                            bucket_overlay: overlay
                          };
                          setUsageServices(newServices);
                        }}
                        unitLabel={service.unit_of_measure || t('createCustomLine.defaultUnits', { defaultValue: 'units' })}
                        automationId={`usage-bucket-${index}`}
                        billingFrequency={billingFrequency}
                      />
                    )}
                  </div>
                </div>

                <Button
                  id={`remove-usage-service-${index}`}
                  type="button"
                  variant="ghost"
                  size="sm"
                  onClick={() => handleRemoveUsageService(index)}
                  className="text-destructive hover:text-destructive hover:bg-destructive/10"
                >
                  <X className="h-4 w-4" />
                </Button>
              </div>
            ))}

            <CreateButton
              id="add-usage-service-button"
              type="button"
              variant="outline"
              onClick={handleAddUsageService}
              className="w-full"
              label={t('createCustomLine.addUsageService', { defaultValue: 'Add usage-based service' })}
            />
          </div>
        </FormField>

        {usageServices.length === 0 && (
          <div className="p-tile bg-muted border border-[rgb(var(--color-border-200))] rounded-md">
            <p className="text-sm text-muted-foreground text-center">
              {t('createCustomLine.noUsageServices', {
                defaultValue: 'No usage-based services added yet. Click "Add usage-based service" above to get started.',
              })}
            </p>
          </div>
        )}
      </div>
    );
  };

  return (
    <Dialog
      isOpen={isOpen}
      onClose={onClose}
      title={t('createCustomLine.title', { defaultValue: 'New custom contract line' })}
      width="sections"
      footer={
        <FormActions
          id="create-custom-contract-line"
          cancelId="custom-contract-line-cancel"
          saveId="custom-contract-line-submit"
          mode="create"
          isSaving={isSaving}
          onCancel={onClose}
          form="custom-contract-line-form"
        />
      }
    >
      <Form id="custom-contract-line-form" onSubmit={handleSubmit} error={submitError}>
        {/* An unassigned contract has no schedule to read at all, which no administrator can
          grant: it gets its own sentence instead of the billing-read-access one. */}
        {isClientCycleUnknown && !isClientScheduleLoading && !submitError && (
          clientId ? (
            <ClientCadenceCycleUnavailableNotice automationId="custom-contract-line-client-cycle-unavailable" />
          ) : (
            <ClientCadenceClientUnassignedNotice automationId="custom-contract-line-client-unassigned" />
          )
        )}

        <FormSection
          title={t('createCustomLine.basicsTitle', { defaultValue: 'Contract line basics' })}
          description={t('createCustomLine.basicsDescription', {
            defaultValue: 'Create a custom contract line directly for this contract.',
          })}
        >
          <FormField
            label={t('createCustomLine.contractLineNameLabel', { defaultValue: 'Contract line name' })}
            required
            error={!planName.trim()
              ? t('createCustomLine.validation.contractLineNameRequired', {
                defaultValue: 'Contract line name is required',
              })
              : null}
          >
            <Input
              id="name"
              value={planName}
              onChange={(e) => {
                setPlanName(e.target.value);
              }}
              placeholder={t('createCustomLine.contractLineNamePlaceholder', {
                defaultValue: 'e.g. Managed support - Gold',
              })}
            />
          </FormField>
          <FormField label={t('billing.labels.cadenceOwner', { defaultValue: 'Cadence owner' })}>
            <CustomSelect
              id="custom-line-cadence-owner"
              value={cadenceOwner}
              onValueChange={(value) => {
                setCadenceOwner(value as 'client' | 'contract');
                if (value === 'contract' && !(SUPPORTED_CONTRACT_CADENCE_FREQUENCIES as readonly string[]).includes(billingFrequency)) {
                  setBillingFrequency('monthly');
                }
              }}
              options={[
                {
                  value: 'client',
                  label: t('billing.cadenceOwner.client', { defaultValue: 'Client schedule' }),
                },
                {
                  value: 'contract',
                  label: t('billing.cadenceOwner.contract', { defaultValue: 'Contract anniversary' }),
                },
              ]}
            />
          </FormField>
          {/* Under the client's schedule the engine bills one client period
            at a time and never reads the line frequency, so it is read-only
            text naming the cycle instead of a choice that gets ignored. */}
          {followsClientSchedule ? (
            <ClientCadenceFrequencyNotice
              clientBillingCycle={clientBillingCycle}
              fromBillingProfile={clientSchedule?.billingCycle !== ownClientSchedule?.billingCycle}
              // The Cadence Owner select sits directly above this notice.
              pointerTarget="cadence-above"
              automationId="create-custom-line-client-cadence-frequency"
            />
          ) : (
            <FormField
              label={t('createCustomLine.billingFrequencyLabel', { defaultValue: 'Billing frequency' })}
              required
              error={!billingFrequency
                ? t('createCustomLine.validation.billingFrequencyRequired', {
                  defaultValue: 'Billing frequency is required',
                })
                : null}
            >
              <CustomSelect
                id="frequency"
                value={billingFrequency}
                onValueChange={(value) => {
                  setBillingFrequency(value);
                }}
                options={SUPPORTED_CONTRACT_CADENCE_FREQUENCIES.map((value) => ({ value, label: formatFrequency(value) }))}
                placeholder={t('createCustomLine.billingFrequencyPlaceholder', {
                  defaultValue: 'Select billing frequency',
                })}
              />
            </FormField>
          )}
          <FormField label={t('billing.labels.timing', { defaultValue: 'Billing timing' })}>
            <BillingTimingField
              lineType={planType ?? 'Fixed'}
              value={billingTiming}
              onChange={setBillingTiming}
            />
          </FormField>
          <FormField
            label={t('createCustomLine.invoiceTextLabel', { defaultValue: 'Invoice line text' })}
            help={t('createCustomLine.invoiceTextHelp', {
              defaultValue: 'This text prints verbatim on the recurring invoice line.',
            })}
          >
            <div className="space-y-head">
              <Input
                id="invoice-line-description"
                value={invoiceLineDescription}
                onChange={(e) => setInvoiceLineDescription(e.target.value)}
                placeholder={t('createCustomLine.invoiceTextPlaceholder', {
                  defaultValue: 'Printed on the invoice; defaults to the line name',
                })}
              />
              {planType === 'Fixed' && (
                <div>
                  <ArrearsFirstInvoiceHint
                    id="create-custom-line-first-invoice-hint"
                    lineType="Fixed"
                    cadenceOwner="client"
                    billingTiming={billingTiming}
                    startDate={startDate || contractStartDate}
                    clientSchedule={clientSchedule}
                    today={new Date()}
                  />
                </div>
              )}
            </div>
          </FormField>
          <FormRow>
            <FormField label={t('createCustomLine.startDateLabel', { defaultValue: 'Line start date' })}>
              <DatePicker id="line-start-date" value={dateFromString(startDate)} onChange={(date) => setStartDate(dateToString(date))} clearable />
            </FormField>
            <FormField label={t('createCustomLine.endDateLabel', { defaultValue: 'Line end date' })}>
              <DatePicker id="line-end-date" value={dateFromString(endDate)} onChange={(date) => setEndDate(dateToString(date))} clearable />
            </FormField>
          </FormRow>
        </FormSection>

        <FormSection
          title={t('createCustomLine.chooseBillingModel', { defaultValue: 'Choose a billing model' })}
          description={t('createCustomLine.chooseBillingModelDescription', {
            defaultValue: 'Select the billing behavior that fits this offering.',
          })}
        >
          <FormField
            label={t('common:form.label.billingModel', { defaultValue: 'Billing model' })}
            required
            error={!planType
              ? t('createCustomLine.validation.contractLineTypeRequired', { defaultValue: 'Contract line type is required' })
              : null}
          >
            <div className="grid grid-cols-1 gap-field sm:grid-cols-2">
              {([
                {
                  key: 'Fixed' as PlanType,
                  title: t('createCustomLine.billingModel.fixedTitle', { defaultValue: 'Fixed fee' }),
                  description: t('createCustomLine.billingModel.fixedSemantics', {
                    defaultValue: 'Bill a bundle price or recurring quantity × unit rate every period.',
                  }),
                  icon: Package,
                  accent: 'text-blue-600',
                },
                {
                  key: 'Hourly' as PlanType,
                  title: t('createCustomLine.billingModel.hourlyTitle', { defaultValue: 'Hourly' }),
                  description: t('createCustomLine.billingModel.hourlyDescription', {
                    defaultValue: 'Bill based on approved time entries.',
                  }),
                  icon: Clock,
                  accent: 'text-emerald-600',
                },
                {
                  key: 'PrepaidBlock' as PlanType,
                  title: t('createCustomLine.billingModel.prepaidBlockTitle', { defaultValue: 'Prepaid block' }),
                  description: t('createCustomLine.billingModel.prepaidBlockDescription', {
                    defaultValue: 'Invoice a block of hours up front; time logged draws it down and the next block is invoiced when it runs out.',
                  }),
                  icon: Layers,
                  accent: 'text-purple-600',
                },
                {
                  key: 'Usage' as PlanType,
                  title: t('createCustomLine.billingModel.usageTitle', { defaultValue: 'Usage-based' }),
                  description: t('createCustomLine.billingModel.usageDescription', {
                    defaultValue: 'Invoice for units consumed.',
                  }),
                  icon: Activity,
                  accent: 'text-orange-600',
                },
              ] as const).map(({ key, title, description, icon: Icon, accent }) => (
                <button
                  type="button"
                  id={`custom-line-model-${key}`}
                  key={key}
                  onClick={() => {
                    setPlanType(key);
                    if (key !== 'Fixed') {
                      setBillingTiming('arrears');
                    }
                  }}
                  className={`text-left p-tile border-2 rounded-lg transition-all focus:outline-none ${
                    planType === key ? 'border-blue-500 bg-blue-50 dark:bg-blue-500/20 dark:border-blue-400' : 'border-[rgb(var(--color-border-200))] hover:border-blue-500 hover:bg-blue-50 dark:hover:bg-blue-500/15 dark:hover:border-blue-400'
                  }`}
                >
                  <div className="flex items-start gap-toolbar">
                    <Icon className={`h-8 w-8 mt-1 flex-shrink-0 ${accent}`} />
                    <div>
                      <div className="font-semibold text-[rgb(var(--color-text-900))] mb-title">{title}</div>
                      <p className="text-sm text-muted-foreground">{description}</p>
                    </div>
                  </div>
                </button>
              ))}
            </div>
          </FormField>
        </FormSection>

        {planType === 'Fixed' && (
          <FormSection
            title={t('createCustomLine.fixedServicesTitle', { defaultValue: 'Fixed fee services' })}
            description={t('createCustomLine.fixedServicesDescription', {
              defaultValue: 'Set up services that are billed at a fixed recurring rate.',
            })}
          >
            {renderFixedConfig()}

            {fixedServices.some(service => service.pricing_basis === 'bundle') && (
              <>
                <FormField
                  label={followsClientSchedule
                    ? `${t('createCustomLine.recurringBaseRateLabel', { defaultValue: 'Recurring base rate' })} ${clientPeriodRateLabel}`
                    : t('createCustomLine.recurringBaseRateLabel', { defaultValue: 'Recurring base rate' })}
                  help={t('createCustomLine.bundleBaseRateHelp', {
                    defaultValue: 'Recurring fee for bundle-priced services. Recurring seats are billed separately at quantity × unit rate.',
                  })}
                >
                  <CurrencyInput
                    id="base-rate"
                    currencyCode={currencyCode}
                    min={0}
                    value={baseRate === undefined ? undefined : baseRate / 100}
                    onChange={(rate) => setBaseRate(rate === undefined ? undefined : Math.round(rate * 100))}
                  />
                </FormField>

                <FormField
                  layout="inline"
                  label={t('createCustomLine.adjustForPartialPeriods', {
                    defaultValue: 'Adjust for partial periods',
                  })}
                  help={t('createCustomLine.adjustForPartialPeriodsHelp', {
                    defaultValue: 'When enabled, the recurring fee scales to the covered portion of a service period when the contract starts or ends inside that period.',
                  })}
                >
                  <Switch
                    id="enable-proration"
                    checked={enableProration}
                    onCheckedChange={setEnableProration}
                  />
                </FormField>
              </>
            )}
          </FormSection>
        )}

        {(planType === 'Hourly' || planType === 'PrepaidBlock') && (
          <FormSection
            title={t('createCustomLine.hourlyServicesTitle', { defaultValue: 'Hourly services' })}
            description={t('createCustomLine.hourlyServicesDescription', {
              defaultValue: 'Configure services that are billed based on time tracked.',
            })}
          >
            {renderHourlyConfig()}
          </FormSection>
        )}

        {planType === 'PrepaidBlock' && (
          <FormSection
            title={t('createCustomLine.prepaidBlockTitle', { defaultValue: 'Prepaid block' })}
            description={t('createCustomLine.prepaidBlockDescription', {
              defaultValue: 'Set the block size and price. The price defaults to hours x the service rate and is saved as an explicit amount.',
            })}
          >
            {currencyCode ? (
              <PrepaidBlockConfigFields
                idPrefix="custom-line-prepaid-block"
                fieldErrors={{
                  hours: prepaidBlockError('hoursInvalid'),
                  price: prepaidBlockError('priceInvalid'),
                  expiry: prepaidBlockError('expiryInvalid'),
                  threshold: prepaidBlockError('thresholdInvalid'),
                }}
                value={prepaidBlockDraft}
                onChange={(next) => {
                  setPrepaidBlockDraft(next);
                }}
                currencyCode={currencyCode}
                coveredServices={hourlyServices
                  .filter((service) => service.service_id)
                  .map((service) => ({
                    service_id: service.service_id,
                    service_name: service.service_name,
                    hourly_rate: service.hourly_rate,
                  }))}
              />
            ) : (
              <Alert variant="destructive" id="custom-line-prepaid-block-currency-missing">
                <AlertDescription>
                  {t('createCustomLine.validation.prepaidBlockCurrencyRequired', {
                    defaultValue: 'The contract needs a currency before a prepaid block can be priced.',
                  })}
                </AlertDescription>
              </Alert>
            )}
          </FormSection>
        )}

        {planType === 'Usage' && (
          <FormSection
            title={t('createCustomLine.usageServicesTitle', { defaultValue: 'Usage-based services' })}
            description={t('createCustomLine.usageServicesDescription', {
              defaultValue: 'Configure services that are billed based on usage or consumption.',
            })}
          >
            {renderUsageConfig()}
          </FormSection>
        )}

      </Form>
    </Dialog>
  );
};

export default CreateCustomContractLineDialog;
