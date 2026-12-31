'use client';

import { isSupportedContractCadenceFrequency } from '@shared/billingClients/clientCadenceFrequencyRule';

import React, { useEffect, useMemo, useRef, useState } from 'react';
import { CurrencyInput } from '@alga-psa/ui/components/CurrencyInput';
import { NumericInput } from '@alga-psa/ui/components/NumericInput';
import { Input } from '@alga-psa/ui/components/Input';
import { TextArea } from '@alga-psa/ui/components/TextArea';
import CustomSelect from '@alga-psa/ui/components/CustomSelect';
import CurrencyPicker from '@alga-psa/ui/components/CurrencyPicker';
import { Switch } from '@alga-psa/ui/components/Switch';
import { RadioGroup } from '@alga-psa/ui/components/RadioGroup';
import { DatePicker } from '@alga-psa/ui/components/DatePicker';
import { ContractWizardData } from '../ContractWizard';
import { BillingTimingField } from '../BillingTimingField';
import { getClientByIdForBilling } from '@alga-psa/billing/actions/billingClientsActions';
import { billsOnProfileCycle, lineBillingCycleOf, type UseBillingClientResult } from '../../../../hooks/useBillingClient';
import { CURRENCY_OPTIONS, currencyFractionDigits } from '@alga-psa/core';
import { isActionMessageError, isActionPermissionError } from '@alga-psa/ui/lib/errorHandling';
import { FileCheck, Repeat, Info } from 'lucide-react';
import { format as formatDateFns, parse as parseDateFns } from 'date-fns';
import { ClientPicker } from '@alga-psa/ui/components/ClientPicker';
import { BillingProfilePicker } from '@alga-psa/ui/components/BillingProfilePicker';
import { getClientBillingProfilesForBilling } from '@alga-psa/billing/actions/billingProfileActions';
import { Alert, AlertDescription } from '@alga-psa/ui/components/Alert';
import { FormField } from '@alga-psa/ui/components/FormField';
import { useQuickAddClient } from '@alga-psa/ui/context';
import { useFormatters, useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { useBillingFrequencyOptions, useFormatBillingFrequency } from '@alga-psa/billing/hooks/useBillingEnumOptions';

import { ClientCadenceFrequencyNotice } from '../ClientCadenceFrequencyNotice';
import { DraftFrequencyChoice } from './DraftFrequencyChoice';
import {
  clearDraftLineFrequencies,
  draftClientCadenceFrequencyDivergence,
  keepDraftLineFrequenciesOnContractCadence,
} from './draftLineFrequency';
import { templatePickerLabel } from './templatePickerOption';
import {
  overrideRenewalDefaults,
  resolveRenewalSettings,
  type RenewalDefaults,
} from '../renewalSettings';

type TemplateOption = {
  contract_id: string;
  contract_name: string;
  contract_description?: string | null;
  billing_frequency?: string | null;
  currency_code?: string;
  price_set_currencies?: string[];
  incomplete_set_currencies?: string[];
};

interface ContractBasicsStepProps {
  data: ContractWizardData;
  renewalDefaults: RenewalDefaults;
  billingClient: UseBillingClientResult;
  updateData: (data: Partial<ContractWizardData>) => void;
  templates: TemplateOption[];
  isLoadingTemplates: boolean;
  selectedTemplateId: string | null;
  onTemplateSelect: (templateId: string | null) => void;
  isTemplateLoading: boolean;
  templateError?: string | null;
}

const loadBillingProfiles = (clientId: string) => getClientBillingProfilesForBilling(clientId);

const parseLocalYMD = (ymd?: string): Date | undefined => {
  if (!ymd) return undefined;
  const d = parseDateFns(ymd, 'yyyy-MM-dd', new Date());
  return isNaN(d.getTime()) ? undefined : d;
};

export function ContractBasicsStep({
  data,
  renewalDefaults,
  billingClient,
  updateData,
  templates,
  isLoadingTemplates,
  selectedTemplateId,
  onTemplateSelect,
  isTemplateLoading,
  templateError,
}: ContractBasicsStepProps) {
  const { t } = useTranslation('msp/contracts');
  const { formatCurrency } = useFormatters();
  const billingFrequencyOptions = useBillingFrequencyOptions();
  const formatBillingFrequency = useFormatBillingFrequency();
  const { renderQuickAddClient } = useQuickAddClient();
  // Name for the summary, looked up by id (the picker searches the server, so no list is held).
  const { client: summaryClient, prime: primeSummaryClient } = billingClient;
  // Latest picked client id: a slow currency lookup for an earlier pick must not apply.
  const latestPickedClientIdRef = useRef<string>(data.client_id || '');
  const [filterState, setFilterState] = useState<'all' | 'active' | 'inactive'>('active');
  const [clientTypeFilter, setClientTypeFilter] = useState<'all' | 'company' | 'individual'>('all');
  const [startDate, setStartDate] = useState<Date | undefined>(parseLocalYMD(data.start_date));
  const [endDate, setEndDate] = useState<Date | undefined>(parseLocalYMD(data.end_date));
  const [isQuickAddClientOpen, setIsQuickAddClientOpen] = useState(false);

  const currencyMeta = useMemo(() => {
    const currencyCode = data.currency_code || 'USD';
    // Fraction digits are a property of the currency, not the locale.
    const fractionDigits = currencyFractionDigits(currencyCode);
    return { currencyCode, fractionDigits, minorUnitFactor: Math.pow(10, fractionDigits) };
  }, [data.currency_code]);

  useEffect(() => {
    setStartDate(parseLocalYMD(data.start_date));
    setEndDate(parseLocalYMD(data.end_date));
  }, [data.start_date, data.end_date]);

  // Templates are never hidden by currency. Each shows its base currency and
  // price-set currencies, and once the client's currency is known a template
  // without a complete price set for it is flagged "Needs <cur> rates".
  const templateOptions = templates.map((template) => ({
    value: template.contract_id,
    label: templatePickerLabel(t, template, data.client_id, data.currency_code),
  }));
  const renewalModeOptions = [
    {
      value: 'none',
      label: t('wizardBasics.renewal.modeOptions.none', { defaultValue: 'No renewal' }),
    },
    {
      value: 'manual',
      label: t('wizardBasics.renewal.modeOptions.manual', { defaultValue: 'Manual renewal' }),
    },
    {
      value: 'auto',
      label: t('wizardBasics.renewal.modeOptions.auto', { defaultValue: 'Auto renew' }),
    },
  ];
  const cadenceOwnerOptions = useMemo(
    () => [
      {
        value: 'client',
        label: t('wizardBasics.cadenceOwner.options.client.label', {
          defaultValue: 'Invoice on client billing schedule',
        }),
        description: t('wizardBasics.cadenceOwner.options.client.description', {
          defaultValue:
            'Use the client billing calendar so recurring lines stay aligned with the client’s normal invoice cadence.',
        }),
      },
      {
        value: 'contract',
        label: t('wizardBasics.cadenceOwner.options.contract.label', {
          defaultValue: 'Invoice on contract anniversary',
        }),
        description: t('wizardBasics.cadenceOwner.options.contract.description', {
          defaultValue:
            'Use contract-anniversary service periods for recurring lines that should follow the contract timeline.',
        }),
      },
    ],
    [t]
  );

  // Under client cadence the engine bills one CLIENT billing period at a time
  // and never reads the line frequency, so the wizard stops offering one: the
  // contract's frequency IS the client's cycle. The state is kept in step with
  // the client by ContractWizard so the lookup survives step navigation.
  const followsClientSchedule = (data.cadence_owner ?? 'client') === 'client';
  const clientBillingCycle = lineBillingCycleOf(summaryClient);
  // Dropping the authored frequencies leaves the submission with nothing to
  // request, so each line is written with the cycle the engine bills on.
  const clearedLineFrequencies: Partial<ContractWizardData> = clearDraftLineFrequencies(data);
  const draftFrequencyDivergence = draftClientCadenceFrequencyDivergence(data);

  const selectedTemplate = selectedTemplateId
    ? templates.find((template) => template.contract_id === selectedTemplateId)
    : undefined;
  const renewal = resolveRenewalSettings(data, renewalDefaults);
  const effectiveRenewalMode = renewal.renewal_mode;
  const isRenewalEnabled = effectiveRenewalMode !== 'none';
  const isAutoRenew = effectiveRenewalMode === 'auto';
  const useTenantRenewalDefaults = data.use_tenant_renewal_defaults ?? true;
  const setUseTenantRenewalDefaults = (checked: boolean) =>
    updateData(
      checked
        ? { use_tenant_renewal_defaults: checked, renewal_inherited_fields: undefined }
        : overrideRenewalDefaults(data),
    );
  const setRenewalMode = (value: string) => {
    // The select can echo a value it was given (the defaults arriving); that is not an edit.
    if (value === effectiveRenewalMode) return;
    updateData(
      overrideRenewalDefaults(data, {
        renewal_mode: value as NonNullable<ContractWizardData['renewal_mode']>,
      }),
    );
  };
  const setNoticePeriod = (days: number | undefined) =>
    updateData(overrideRenewalDefaults(data, { notice_period_days: days }));

  return (
    <div className="space-y-field" data-automation-id="contract-basics-step">
      <div className="mb-block space-y-title">
        <h3 className="text-lg font-semibold">
          {t('wizardBasics.heading', { defaultValue: 'Contract basics' })}
        </h3>
        <p className="text-sm text-[rgb(var(--color-text-500))]">
          {t('wizardBasics.description', {
            defaultValue: 'Choose a template (optional), select the client, and set foundational contract details. Service details load in the next steps.',
          })}
        </p>
      </div>

      <FormField
        label={t('wizardBasics.template.startFromTemplate', { defaultValue: 'Start from template' })}
        help={t('wizardBasics.template.prefillHint', {
          defaultValue: 'Prefill services, notes, and billing cadence from an existing template. You can still adjust everything before publishing.',
        })}
        error={templateError}
      >
        <div className="space-y-head">
          <CustomSelect
            id="contract-template"
            value={selectedTemplateId ?? undefined}
            options={templateOptions}
            onValueChange={(value) => onTemplateSelect(value || null)}
            placeholder={isLoadingTemplates
              ? t('wizardBasics.template.loadingTemplates', { defaultValue: 'Loading templates…' })
              : t('wizardBasics.template.selectTemplateOptional', { defaultValue: 'Select a template (optional)' })}
            disabled={isLoadingTemplates || isTemplateLoading}
            allowClear
          />
          {isTemplateLoading && (
            <p className="text-xs text-blue-600">
              {t('wizardBasics.template.loadingTemplateDetails', { defaultValue: 'Loading template details…' })}
            </p>
          )}
          {selectedTemplate && (
            <div className="text-xs text-[rgb(var(--color-text-700))] border border-[rgb(var(--color-primary-100))] bg-[rgb(var(--color-primary-50))] rounded-md p-tile space-y-fact">
              <p>
                <span className="font-semibold text-[rgb(var(--color-primary-700))]">
                  {t('wizardBasics.template.preview.templateLabel', { defaultValue: 'Template:' })}
                </span>{' '}
                {selectedTemplate.contract_name}
              </p>
              <p>
                <span className="font-semibold text-[rgb(var(--color-primary-700))]">
                  {t('wizardBasics.template.preview.billingCadenceLabel', { defaultValue: 'Billing cadence:' })}
                </span>{' '}
                {selectedTemplate.billing_frequency
                  ? formatBillingFrequency(selectedTemplate.billing_frequency)
                  : t('wizardBasics.template.preview.notSpecified', { defaultValue: 'Not specified' })}
              </p>
              {selectedTemplate.currency_code && (
                <p>
                  <span className="font-semibold text-[rgb(var(--color-primary-700))]">
                    {t('wizardBasics.template.preview.currencyLabel', { defaultValue: 'Base currency:' })}
                  </span>{' '}
                  {selectedTemplate.currency_code}
                </p>
              )}
              {selectedTemplate.contract_description && (
                <p className="text-[rgb(var(--color-text-600))]">{selectedTemplate.contract_description}</p>
              )}
            </div>
          )}
        </div>
      </FormField>

      <FormField
        label={t('wizardBasics.client.clientLabel', { defaultValue: 'Client' })}
        required
      >
        <div className="space-y-head">
          <ClientPicker
            id="contract-basics-client-picker"
            selectedClientId={data.client_id || null}
            onSelect={(id) => {
              latestPickedClientIdRef.current = id || '';
              updateData({
                client_id: id || '',
                client_billing_cycle: null,
                // A profile belongs to exactly one client; keeping the previous
                // pick would be rejected on save.
                billing_profile_id: null,
              });
              if (!id) return;
              // The contract's currency defaults to the picked client's; read just that client.
              void (async () => {
                try {
                  const picked = await getClientByIdForBilling(id);
                  if (latestPickedClientIdRef.current !== id) return;
                  if (isActionMessageError(picked) || isActionPermissionError(picked) || !picked) return;
                  if (picked.default_currency_code) updateData({ currency_code: picked.default_currency_code });
                } catch (error) {
                  console.error('Error loading client currency:', error);
                }
              })();
            }}
            filterState={filterState}
            onFilterStateChange={setFilterState}
            clientTypeFilter={clientTypeFilter}
            onClientTypeFilterChange={setClientTypeFilter}
            placeholder={t('wizardBasics.client.selectClient', { defaultValue: 'Select a client' })}
            className="w-full"
            onAddNew={() => setIsQuickAddClientOpen(true)}
          />
          {renderQuickAddClient({
            open: isQuickAddClientOpen,
            onOpenChange: setIsQuickAddClientOpen,
            onClientAdded: (newClient) => {
              latestPickedClientIdRef.current = newClient.client_id;
              primeSummaryClient(newClient);
              updateData({ client_id: newClient.client_id, client_billing_cycle: null });
            },
            skipSuccessDialog: true,
          })}
          {!data.client_id && (
            <p className="text-xs text-muted-foreground">
              {t('wizardBasics.client.chooseClientHint', { defaultValue: 'Choose the client this contract is for.' }) }
            </p>
          )}
        </div>
      </FormField>

      {/* Renders only for a client that holds more than one billing profile. */}
      <BillingProfilePicker
        id="contract-basics-billing-profile"
        clientId={data.client_id || null}
        loadProfiles={loadBillingProfiles}
        value={data.billing_profile_id ?? null}
        onChange={(billingProfileId) => updateData({ billing_profile_id: billingProfileId })}
        label={t('wizardBasics.billingProfile.label', { defaultValue: 'Billing profile' })}
        unassignedLabel={t('wizardBasics.billingProfile.none', {
          defaultValue: "Use the client's default profile",
        })}
        hint={t('wizardBasics.billingProfile.hint', {
          defaultValue: 'Charges from this contract are billed to this profile unless a line overrides it.',
        })}
        className="space-y-2"
      />

      <FormField
        label={t('wizardBasics.contractName.label', { defaultValue: 'Contract name' })}
        required
        help={t('wizardBasics.contractName.hint', { defaultValue: 'Give this contract a descriptive name.' })}
      >
        <Input
          id="contract_name"
          type="text"
          value={data.contract_name}
          onChange={(e) => updateData({ contract_name: e.target.value })}
          placeholder={t('wizardBasics.contractName.placeholder', {
            defaultValue: 'e.g., Standard MSP services, Premium support package',
          })}
        />
      </FormField>

      {followsClientSchedule ? (
        <ClientCadenceFrequencyNotice
          clientBillingCycle={clientBillingCycle}
          fromBillingProfile={billsOnProfileCycle(summaryClient)}
          automationId="contract-basics-client-cadence-frequency"
        />
      ) : (
        <FormField
          label={t('wizardBasics.billingFrequency.label', { defaultValue: 'Billing frequency' })}
          required
          help={t('wizardBasics.billingFrequency.hint', { defaultValue: 'How often should this contract be billed?' })}
        >
          <CustomSelect
            id="billing-frequency"
            options={billingFrequencyOptions.filter((option) => isSupportedContractCadenceFrequency(option.value))}
            onValueChange={(value: string) => updateData({ billing_frequency: value })}
            value={data.billing_frequency}
            placeholder={t('wizardBasics.billingFrequency.placeholder', { defaultValue: 'Select billing frequency' })}
          />
        </FormField>
      )}

      {data.template_id ? (
        <p className="text-xs text-[rgb(var(--color-text-400))]">
          {t('wizardBasics.billingTiming.templateHelp', {
            defaultValue:
              'Each line keeps the billing timing set in the template. You can review it in {{templateLines}} and {{reviewCreate}}.',
            templateLines: t('wizard.steps.templateLines', { defaultValue: 'Template lines' }),
            reviewCreate: t('wizard.steps.reviewCreate', { defaultValue: 'Review & create' }),
          })}
        </p>
      ) : (
        <FormField
          label={t('wizardBasics.billingTiming.label', { defaultValue: 'Billing timing' })}
          help={t('billingTimingField.contractDefaultHelp', {
            defaultValue:
              'Default for fixed lines, which can bill in advance. Hourly and usage lines always bill in arrears, whatever you choose here.',
          })}
        >
          <BillingTimingField
            id="contract-basics-billing-timing"
            lineType="Fixed"
            value={data.billing_timing ?? 'arrears'}
            onChange={(value) => updateData({ billing_timing: value })}
            hideHelp
          />
        </FormField>
      )}

      <div className="space-y-field border border-[rgb(var(--color-border-200))] rounded-md p-tile bg-[rgb(var(--color-border-50))]">
        <FormField
          label={t('wizardBasics.cadenceOwner.label', { defaultValue: 'Recurring cadence default' })}
          help={t('wizardBasics.cadenceOwner.description', {
            defaultValue: 'Sets the default cadence owner applied to recurring lines created in this wizard.',
          })}
        >
          <RadioGroup
            id="contract-basics-cadence-owner"
            name="contract-basics-cadence-owner"
            options={cadenceOwnerOptions}
            value={data.cadence_owner ?? 'client'}
            onChange={(value) => {
              const cadenceOwner = value as ContractWizardData['cadence_owner'];
              // Under the client's schedule the alternate-frequency selects are
              // hidden; an already-authored value would still submit and trip the
              // server refusal from a control the user can no longer see.
              if (cadenceOwner !== 'client') {
                updateData({ cadence_owner: cadenceOwner,
                  billing_frequency: isSupportedContractCadenceFrequency(data.billing_frequency) ? data.billing_frequency : 'monthly',
                });
                return;
              }
              updateData({
                cadence_owner: cadenceOwner,
                ...clearedLineFrequencies,
              });
            }}
          />
        </FormField>
        {/* A resumed draft (a converted quote, or a draft saved before this
            rule) can hold line frequencies the client's schedule will not
            bill. The selects for them are hidden here, so the question is
            asked next to the cadence control that answers it. */}
        {draftFrequencyDivergence ? (
          <DraftFrequencyChoice
            divergence={draftFrequencyDivergence}
            clientName={summaryClient?.client_name ?? null}
            onResolve={(resolution) =>
              resolution === 'contract-cadence'
                ? updateData(keepDraftLineFrequenciesOnContractCadence(data))
                : updateData(clearedLineFrequencies)
            }
          />
        ) : null}
      </div>

      <FormField
        label={t('wizardBasics.currency.label', { defaultValue: 'Currency' })}
        required
        help={t('wizardBasics.currency.hint', {
          defaultValue: 'Currency for this contract. Defaults to the client\'s preferred currency.',
        })}
      >
        <CurrencyPicker
          id="currency"
          onValueChange={(value: string) => updateData({ currency_code: value })}
          value={data.currency_code}
          placeholder={t('wizardBasics.currency.placeholder', { defaultValue: 'Select currency' })}
        />
      </FormField>

      <FormField
        label={t('wizardBasics.dates.startDateLabel', { defaultValue: 'Start date' })}
        required
        help={t('wizardBasics.dates.startDateHint', { defaultValue: 'When does this contract become active?' })}
      >
        <DatePicker
          id="start-date"
          value={startDate}
          onChange={(date) => {
            setStartDate(date ?? undefined);
            updateData({ start_date: date ? formatDateFns(date, 'yyyy-MM-dd') : '' });
          }}
        />
      </FormField>

      <FormField
        label={t('wizardBasics.dates.endDateLabel', { defaultValue: 'End date' })}
        help={t('wizardBasics.dates.endDateTooltip', {
          defaultValue:
            'Leave blank for ongoing contracts that don\'t have a fixed end date. You can always set an end date later when the contract is terminated or expires.',
        })}
        error={endDate && startDate && endDate < startDate ? t('wizardBasics.dates.endDateAfterStartValidation', { defaultValue: 'End date must be after start date' }) : null}
      >
        <div className="space-y-head">
          <DatePicker
            id="end-date"
            value={endDate}
            onChange={(date) => {
              setEndDate(date ?? undefined);
              updateData({ end_date: date ? formatDateFns(date, 'yyyy-MM-dd') : undefined });
            }}
            className="w-full"
            clearable
          />
          {!(endDate && startDate && endDate < startDate) && (
            <p className="text-xs text-[rgb(var(--color-text-400))]">
              {t('wizardBasics.dates.endDateOngoingHint', { defaultValue: 'Leave blank for an ongoing contract.' })}
            </p>
          )}
        </div>
      </FormField>

      {data.end_date && (
        <div
          className="border border-[rgb(var(--color-border-200))] rounded-md p-tile space-y-field bg-[rgb(var(--color-border-50))]"
          data-automation-id="renewal-settings-fixed-term-card"
        >
          <div className="flex items-center gap-toolbar">
            <Repeat className="h-4 w-4 text-[rgb(var(--color-primary-600))]" />
            <h4 className="text-sm font-semibold">
              {t('wizardBasics.renewal.fixedTerm.title', { defaultValue: 'Renewal settings' })}
            </h4>
          </div>
          <p className="text-xs text-[rgb(var(--color-text-500))]">
            {t('wizardBasics.renewal.fixedTerm.description', {
              defaultValue: 'This contract has a fixed end date. Configure renewal behavior and notice timing.',
            })}
          </p>
          <FormField
            layout="inline"
            label={t('wizardBasics.renewal.useTenantDefaultsLabel', { defaultValue: 'Use tenant renewal defaults' })}
            help={t('wizardBasics.renewal.useTenantDefaultsDescription', {
              defaultValue: 'Tenant defaults apply while this is on. Changing the renewal mode or notice period turns it off for this contract.',
            })}
          >
            <Switch
              id="use-tenant-renewal-defaults-fixed"
              checked={useTenantRenewalDefaults}
              onCheckedChange={setUseTenantRenewalDefaults}
            />
          </FormField>
          <FormField label={t('wizardBasics.renewal.modeLabel', { defaultValue: 'Renewal mode' })}>
            <CustomSelect
              id="renewal-mode-fixed"
              options={renewalModeOptions}
              value={effectiveRenewalMode}
              onValueChange={setRenewalMode}
              placeholder={t('wizardBasics.renewal.modePlaceholder', { defaultValue: 'Select renewal mode' })}
            />
          </FormField>
          {isRenewalEnabled && (
            <FormField
              label={t('wizardBasics.renewal.noticePeriodLabel', { defaultValue: 'Notice period (days)' })}
            >
              <NumericInput
                id="notice-period-fixed"
                maxDecimals={0}
                min={0}
                value={renewal.notice_period_days}
                onChange={setNoticePeriod}
              />
            </FormField>
          )}
          {isAutoRenew && (
            <FormField label={t('wizardBasics.renewal.termLabel', { defaultValue: 'Renewal term (months)' })}>
              <NumericInput
                id="renewal-term-fixed"
                maxDecimals={0}
                min={1}
                value={data.renewal_term_months}
                onChange={(months) => updateData({ renewal_term_months: months || undefined })}
              />
            </FormField>
          )}
        </div>
      )}

      {!data.end_date && (
        <div
          className="border border-[rgb(var(--color-border-200))] rounded-md p-tile space-y-field bg-[rgb(var(--color-border-50))]"
          data-automation-id="renewal-settings-evergreen-card"
        >
          <div className="flex items-center gap-toolbar">
            <Repeat className="h-4 w-4 text-[rgb(var(--color-primary-600))]" />
            <h4 className="text-sm font-semibold">
              {t('wizardBasics.renewal.evergreen.title', { defaultValue: 'Evergreen review settings' })}
            </h4>
          </div>
          <p className="text-xs text-[rgb(var(--color-text-500))]">
            {t('wizardBasics.renewal.evergreen.description', {
              defaultValue: 'This contract is ongoing. Configure annual review cadence and notice timing.',
            })}
          </p>
          <FormField
            layout="inline"
            label={t('wizardBasics.renewal.useTenantDefaultsLabel', { defaultValue: 'Use tenant renewal defaults' })}
            help={t('wizardBasics.renewal.useTenantDefaultsDescription', {
              defaultValue: 'Tenant defaults apply while this is on. Changing the renewal mode or notice period turns it off for this contract.',
            })}
          >
            <Switch
              id="use-tenant-renewal-defaults-evergreen"
              checked={useTenantRenewalDefaults}
              onCheckedChange={setUseTenantRenewalDefaults}
            />
          </FormField>
          <FormField label={t('wizardBasics.renewal.modeLabel', { defaultValue: 'Renewal mode' })}>
            <CustomSelect
              id="renewal-mode-evergreen"
              options={renewalModeOptions}
              value={effectiveRenewalMode}
              onValueChange={setRenewalMode}
              placeholder={t('wizardBasics.renewal.modePlaceholder', { defaultValue: 'Select renewal mode' })}
            />
          </FormField>
          {isRenewalEnabled && (
            <FormField
              label={t('wizardBasics.renewal.noticePeriodLabel', { defaultValue: 'Notice period (days)' })}
            >
              <NumericInput
                id="notice-period-evergreen"
                maxDecimals={0}
                min={0}
                value={renewal.notice_period_days}
                onChange={setNoticePeriod}
              />
            </FormField>
          )}
          {isAutoRenew && (
            <FormField label={t('wizardBasics.renewal.termLabel', { defaultValue: 'Renewal term (months)' })}>
              <NumericInput
                id="renewal-term-evergreen"
                maxDecimals={0}
                min={1}
                value={data.renewal_term_months}
                onChange={(months) => updateData({ renewal_term_months: months || undefined })}
              />
            </FormField>
          )}
        </div>
      )}

      <FormField
        label={t('wizardBasics.additionalDescription.label', { defaultValue: 'Description' })}
        help={t('wizardBasics.additionalDescription.hint', { defaultValue: 'Internal notes or contract details.' })}
      >
        <TextArea
          id="description"
          value={data.description || ''}
          onChange={(e) => updateData({ description: e.target.value })}
          placeholder={t('wizardBasics.additionalDescription.placeholder', {
            defaultValue: 'Add any additional notes about this contract...',
          })}
        />
      </FormField>

      <div className="border-t pt-block space-y-field">
        <div className="flex items-center gap-toolbar mb-head">
          <FileCheck className="h-5 w-5 text-[rgb(var(--color-text-600))]" />
          <h4 className="text-base font-semibold">
            {t('wizardBasics.po.title', { defaultValue: 'Purchase order (optional)' })}
          </h4>
        </div>

        <div className="space-y-2">
          <FormField
            layout="inline"
            label={t('wizardBasics.po.requireForInvoicing', { defaultValue: 'Require purchase order for invoicing' })}
            help={t('wizardBasics.po.requireHint', { defaultValue: 'Block invoice generation if PO is not provided.' })}
          >
            <Switch
              id="po_required"
              checked={data.po_required || false}
              onCheckedChange={(checked) => updateData({ po_required: checked })}
            />
          </FormField>
          <Alert variant="info">
            <Info className="h-4 w-4" />
            <AlertDescription className="text-xs">
              <span className="font-medium">
                {t('wizardBasics.po.noteLabel', { defaultValue: 'Note:' })}
              </span>{' '}
              {t('wizardBasics.po.noteText', {
                defaultValue: 'PO enforcement will apply when invoice automation is enabled. Configure now to stay ahead.',
              })}
            </AlertDescription>
          </Alert>
        </div>

        {data.po_required && (
          <div className="space-y-field pl-4 border-l-2 border-blue-200">
            <FormField
              label={t('wizardBasics.po.numberLabel', { defaultValue: 'PO number' })}
              required
              help={t('wizardBasics.po.numberHint', { defaultValue: 'Client\'s purchase order reference number.' })}
            >
              <Input
                id="po_number"
                type="text"
                value={data.po_number || ''}
                onChange={(e) => updateData({ po_number: e.target.value })}
                placeholder={t('wizardBasics.po.numberPlaceholder', { defaultValue: 'e.g., PO-2024-12345' })}
              />
            </FormField>

            <FormField
              label={t('wizardBasics.po.amountLabel', { defaultValue: 'PO amount' })}
              help={t('wizardBasics.po.amountHint', { defaultValue: 'Total authorized amount on the purchase order.' })}
            >
              <CurrencyInput
                id="po_amount"
                currencyCode={currencyMeta.currencyCode}
                min={0}
                value={data.po_amount === undefined ? undefined : data.po_amount / currencyMeta.minorUnitFactor}
                onChange={(amount) => updateData({
                  po_amount: amount === undefined ? undefined : Math.round(amount * currencyMeta.minorUnitFactor),
                })}
              />
            </FormField>
          </div>
        )}
      </div>

      {data.client_id && data.contract_name && data.start_date && (
        <Alert variant="info" className="mt-block">
          <AlertDescription>
            <h4 className="text-sm font-semibold mb-head">
              {t('wizardBasics.summary.title', { defaultValue: 'Contract summary' })}
            </h4>
            <div className="text-sm space-y-fact">
              <p>
                <strong>{t('wizardBasics.summary.labels.client', { defaultValue: 'Client:' })}</strong>{' '}
                {summaryClient?.client_name
                  || t('wizardBasics.summary.values.notSelected', { defaultValue: 'Not selected' })}
              </p>
              <p>
                <strong>{t('wizardBasics.summary.labels.contract', { defaultValue: 'Contract:' })}</strong> {data.contract_name}
              </p>
              <p>
                <strong>{t('wizardBasics.summary.labels.billingFrequency', { defaultValue: 'Billing frequency:' })}</strong>{' '}
                {formatBillingFrequency(data.billing_frequency)}
              </p>
              <p>
                <strong>{t('wizardBasics.summary.labels.currency', { defaultValue: 'Currency:' })}</strong>{' '}
                {CURRENCY_OPTIONS.find((opt) => opt.value === data.currency_code)?.label ||
                  data.currency_code}
              </p>
              <p>
                <strong>{t('wizardBasics.summary.labels.period', { defaultValue: 'Period:' })}</strong>{' '}
                {formatDateFns(parseLocalYMD(data.start_date)!, 'MM/dd/yyyy')}
                {data.end_date
                  ? ` - ${formatDateFns(parseLocalYMD(data.end_date)!, 'MM/dd/yyyy')}`
                  : ` (${t('wizardBasics.summary.values.ongoing', { defaultValue: 'Ongoing' })})`}
              </p>
              <p>
                <strong>{t('wizardBasics.summary.labels.renewalMode', { defaultValue: 'Renewal mode:' })}</strong>{' '}
                {effectiveRenewalMode === 'none'
                  ? t('wizardBasics.renewal.modeOptions.none', { defaultValue: 'No renewal' })
                  : effectiveRenewalMode === 'manual'
                    ? t('wizardBasics.renewal.modeOptions.manual', { defaultValue: 'Manual renewal' })
                    : t('wizardBasics.renewal.modeOptions.auto', { defaultValue: 'Auto renew' })}
              </p>
              {isRenewalEnabled && renewal.notice_period_days !== undefined && (
                <p>
                  <strong>{t('wizardBasics.summary.labels.noticePeriod', { defaultValue: 'Notice period:' })}</strong>{' '}
                  {t('wizardBasics.summary.values.noticePeriodDays', {
                    defaultValue: '{{count}} day',
                    count: renewal.notice_period_days,
                  })}
                </p>
              )}
              {isAutoRenew && data.renewal_term_months !== undefined && (
                <p>
                  <strong>{t('wizardBasics.summary.labels.renewalTerm', { defaultValue: 'Renewal term:' })}</strong>{' '}
                  {t('wizardBasics.summary.values.renewalTermMonths', {
                    defaultValue: '{{count}} month',
                    count: data.renewal_term_months,
                  })}
                </p>
              )}
              {data.po_required && (
                <>
                  <p>
                    <strong>{t('wizardBasics.summary.labels.poRequired', { defaultValue: 'PO required:' })}</strong>{' '}
                    {t('common.labels.yes', { defaultValue: 'Yes' })}
                  </p>
                  {data.po_number && (
                    <p>
                      <strong>{t('wizardBasics.summary.labels.poNumber', { defaultValue: 'PO number:' })}</strong> {data.po_number}
                    </p>
                  )}
                  {data.po_amount && (
                    <p>
                      <strong>{t('wizardBasics.summary.labels.poAmount', { defaultValue: 'PO amount:' })}</strong>{' '}
                      {formatCurrency(data.po_amount / currencyMeta.minorUnitFactor, currencyMeta.currencyCode, {
                        minimumFractionDigits: currencyMeta.fractionDigits,
                        maximumFractionDigits: currencyMeta.fractionDigits,
                      })}
                    </p>
                  )}
                </>
              )}
            </div>
          </AlertDescription>
        </Alert>
      )}
    </div>
  );
}
