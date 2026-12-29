'use client';

import { isSupportedContractCadenceFrequency } from '@shared/billingClients/clientCadenceFrequencyRule';

import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Label } from '@alga-psa/ui/components/Label';
import { Input } from '@alga-psa/ui/components/Input';
import { TextArea } from '@alga-psa/ui/components/TextArea';
import CustomSelect from '@alga-psa/ui/components/CustomSelect';
import CurrencyPicker from '@alga-psa/ui/components/CurrencyPicker';
import { Switch } from '@alga-psa/ui/components/Switch';
import { RadioGroup } from '@alga-psa/ui/components/RadioGroup';
import { Tooltip } from '@alga-psa/ui/components/Tooltip';
import { DatePicker } from '@alga-psa/ui/components/DatePicker';
import { ContractWizardData } from '../ContractWizard';
import { BillingTimingField } from '../BillingTimingField';
import { getClientByIdForBilling } from '@alga-psa/billing/actions/billingClientsActions';
import { billsOnProfileCycle, lineBillingCycleOf, type UseBillingClientResult } from '../../../../hooks/useBillingClient';
import { CURRENCY_OPTIONS, getCurrencySymbol, currencyFractionDigits } from '@alga-psa/core';
import { isActionMessageError, isActionPermissionError } from '@alga-psa/ui/lib/errorHandling';
import {
  Calendar,
  Building2,
  FileText,
  FileCheck,
  HelpCircle,
  Repeat,
  Info,
  Sparkles,
  Coins,
} from 'lucide-react';
import { format as formatDateFns, parse as parseDateFns } from 'date-fns';
import { ClientPicker } from '@alga-psa/ui/components/ClientPicker';
import { BillingProfilePicker } from '@alga-psa/ui/components/BillingProfilePicker';
import { getClientBillingProfilesForBilling } from '@alga-psa/billing/actions/billingProfileActions';
import { Alert, AlertDescription } from '@alga-psa/ui/components/Alert';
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
  const [poAmountInput, setPoAmountInput] = useState<string>('');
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
  const currencySymbol = getCurrencySymbol(data.currency_code);

  useEffect(() => {
    if (data.po_amount !== undefined) {
      setPoAmountInput((data.po_amount / currencyMeta.minorUnitFactor).toFixed(currencyMeta.fractionDigits));
    }
  }, [data.po_amount, currencyMeta.fractionDigits, currencyMeta.minorUnitFactor]);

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
  const effectiveRenewalMode = data.renewal_mode ?? 'manual';
  const isRenewalEnabled = effectiveRenewalMode !== 'none';
  const isAutoRenew = effectiveRenewalMode === 'auto';
  const useTenantRenewalDefaults = data.use_tenant_renewal_defaults ?? true;

  return (
    <div className="space-y-6" data-automation-id="contract-basics-step">
      <div className="mb-6 space-y-3">
        <h3 className="text-lg font-semibold">
          {t('wizardBasics.heading', { defaultValue: 'Contract basics' })}
        </h3>
        <p className="text-sm text-[rgb(var(--color-text-500))]">
          {t('wizardBasics.description', {
            defaultValue: 'Choose a template (optional), select the client, and set foundational contract details. Service details load in the next steps.',
          })}
        </p>
      </div>

      <div className="space-y-2">
        <Label htmlFor="contract-template" className="flex items-center gap-2">
          <Sparkles className="h-4 w-4 text-[rgb(var(--color-primary-500))]" />
          {t('wizardBasics.template.startFromTemplate', { defaultValue: 'Start from template' })}
        </Label>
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
        <p className="text-xs text-[rgb(var(--color-text-400))]">
          {t('wizardBasics.template.prefillHint', {
            defaultValue: 'Prefill services, notes, and billing cadence from an existing template. You can still adjust everything before publishing.',
          })}
        </p>
        {isTemplateLoading && (
          <p className="text-xs text-blue-600">
            {t('wizardBasics.template.loadingTemplateDetails', { defaultValue: 'Loading template details…' })}
          </p>
        )}
        {templateError && (
          <p className="text-xs text-red-600">{templateError}</p>
        )}
        {selectedTemplate && (
          <div className="text-xs text-[rgb(var(--color-text-700))] border border-[rgb(var(--color-primary-100))] bg-[rgb(var(--color-primary-50))] rounded-md p-3 mt-2 space-y-1">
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

      <div className="space-y-2">
        <Label htmlFor="client" className="flex items-center gap-2">
          <Building2 className="h-4 w-4" />
          {t('wizardBasics.client.clientLabel', { defaultValue: 'Client' })} *
        </Label>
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
          <p className="text-xs text-[rgb(var(--color-text-400))]">
            {t('wizardBasics.client.chooseClientHint', { defaultValue: 'Choose the client this contract is for.' })}
          </p>
        )}
      </div>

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

      <div className="space-y-2">
        <Label htmlFor="contract_name" className="flex items-center gap-2">
          <FileText className="h-4 w-4" />
          {t('wizardBasics.contractName.label', { defaultValue: 'Contract name' })} *
        </Label>
        <Input
          id="contract_name"
          type="text"
          value={data.contract_name}
          onChange={(e) => updateData({ contract_name: e.target.value })}
          placeholder={t('wizardBasics.contractName.placeholder', {
            defaultValue: 'e.g., Standard MSP services, Premium support package',
          })}
          className="w-full"
        />
        <p className="text-xs text-[rgb(var(--color-text-400))]">
          {t('wizardBasics.contractName.hint', { defaultValue: 'Give this contract a descriptive name.' })}
        </p>
      </div>

      {followsClientSchedule ? (
        <ClientCadenceFrequencyNotice
          clientBillingCycle={clientBillingCycle}
          fromBillingProfile={billsOnProfileCycle(summaryClient)}
          automationId="contract-basics-client-cadence-frequency"
        />
      ) : (
        <div className="space-y-2">
          <Label htmlFor="billing-frequency" className="flex items-center gap-2">
            <Repeat className="h-4 w-4" />
            {t('wizardBasics.billingFrequency.label', { defaultValue: 'Billing frequency' })} *
          </Label>
          <CustomSelect
            id="billing-frequency"
            options={billingFrequencyOptions.filter((option) => isSupportedContractCadenceFrequency(option.value))}
            onValueChange={(value: string) => updateData({ billing_frequency: value })}
            value={data.billing_frequency}
            placeholder={t('wizardBasics.billingFrequency.placeholder', { defaultValue: 'Select billing frequency' })}
            className="w-full"
          />
          <p className="text-xs text-[rgb(var(--color-text-400))]">
            {t('wizardBasics.billingFrequency.hint', { defaultValue: 'How often should this contract be billed?' })}
          </p>
        </div>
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
        <div className="space-y-2">
          <Label htmlFor="contract-basics-billing-timing" className="flex items-center gap-2">
            <Repeat className="h-4 w-4" />
            {t('wizardBasics.billingTiming.label', { defaultValue: 'Billing timing' })}
          </Label>
          <BillingTimingField
            id="contract-basics-billing-timing"
            lineType="Fixed"
            value={data.billing_timing ?? 'arrears'}
            onChange={(value) => updateData({ billing_timing: value })}
            hideHelp
          />
          <p className="text-xs text-[rgb(var(--color-text-400))]">
            {t('billingTimingField.contractDefaultHelp', {
              defaultValue:
                'Default for fixed lines, which can bill in advance. Hourly and usage lines always bill in arrears, whatever you choose here.',
            })}
          </p>
        </div>
      )}

      <div className="space-y-3 border border-[rgb(var(--color-border-200))] rounded-md p-4 bg-[rgb(var(--color-border-50))]">
        <div>
          <Label className="text-sm font-medium">
            {t('wizardBasics.cadenceOwner.label', { defaultValue: 'Recurring cadence default' })}
          </Label>
          <p className="text-xs text-[rgb(var(--color-text-400))] mt-1">
            {t('wizardBasics.cadenceOwner.description', {
              defaultValue: 'Sets the default cadence owner applied to recurring lines created in this wizard.',
            })}
          </p>
        </div>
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

      <div className="space-y-2">
        <Label htmlFor="currency" className="flex items-center gap-2">
          <Coins className="h-4 w-4" />
          {t('wizardBasics.currency.label', { defaultValue: 'Currency' })} *
        </Label>
        <CurrencyPicker
          id="currency"
          onValueChange={(value: string) => updateData({ currency_code: value })}
          value={data.currency_code}
          placeholder={t('wizardBasics.currency.placeholder', { defaultValue: 'Select currency' })}
          className="w-full"
        />
        <p className="text-xs text-[rgb(var(--color-text-400))]">
          {t('wizardBasics.currency.hint', {
            defaultValue: 'Currency for this contract. Defaults to the client\'s preferred currency.',
          })}
        </p>
      </div>

      <div className="space-y-2">
        <Label htmlFor="start_date" className="flex items-center gap-2">
          <Calendar className="h-4 w-4" />
          {t('wizardBasics.dates.startDateLabel', { defaultValue: 'Start date' })} *
        </Label>
        <DatePicker
          id="start-date"
          value={startDate}
          onChange={(date) => {
            setStartDate(date ?? undefined);
            updateData({ start_date: date ? formatDateFns(date, 'yyyy-MM-dd') : '' });
          }}
          className="w-full"
        />
        <p className="text-xs text-[rgb(var(--color-text-400))]">
          {t('wizardBasics.dates.startDateHint', { defaultValue: 'When does this contract become active?' })}
        </p>
      </div>

      <div className="space-y-2">
        <div className="flex items-center gap-2">
          <Label htmlFor="end_date" className="flex items-center gap-2">
            <Calendar className="h-4 w-4" />
            {t('wizardBasics.dates.endDateLabel', { defaultValue: 'End date (optional)' })}
          </Label>
          <Tooltip
            content={t('wizardBasics.dates.endDateTooltip', {
              defaultValue:
                'Leave blank for ongoing contracts that don\'t have a fixed end date. You can always set an end date later when the contract is terminated or expires.',
            })}
          >
            <HelpCircle className="h-4 w-4 text-[rgb(var(--color-text-300))] cursor-help" />
          </Tooltip>
        </div>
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
        {endDate && startDate && endDate < startDate && (
          <p className="text-xs text-red-600">
            {t('wizardBasics.dates.endDateAfterStartValidation', { defaultValue: 'End date must be after start date' })}
          </p>
        )}
        {!(endDate && startDate && endDate < startDate) && (
          <p className="text-xs text-[rgb(var(--color-text-400))]">
            {t('wizardBasics.dates.endDateOngoingHint', { defaultValue: 'Leave blank for an ongoing contract.' })}
          </p>
        )}
      </div>

      {data.end_date && (
        <div
          className="border border-[rgb(var(--color-border-200))] rounded-md p-4 space-y-2 bg-[rgb(var(--color-border-50))]"
          data-automation-id="renewal-settings-fixed-term-card"
        >
          <div className="flex items-center gap-2">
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
          <div className="flex items-center justify-between rounded-md border border-[rgb(var(--color-border-200))] p-3">
            <div className="space-y-1">
              <Label htmlFor="use-tenant-renewal-defaults-fixed" className="text-xs font-medium">
                {t('wizardBasics.renewal.useTenantDefaultsLabel', { defaultValue: 'Use tenant renewal defaults' })}
              </Label>
              <p className="text-xs text-[rgb(var(--color-text-500))]">
                {t('wizardBasics.renewal.useTenantDefaultsDescription', {
                  defaultValue: 'Apply organization-level renewal settings unless explicitly overridden.',
                })}
              </p>
            </div>
            <Switch
              id="use-tenant-renewal-defaults-fixed"
              checked={useTenantRenewalDefaults}
              onCheckedChange={(checked) =>
                updateData({ use_tenant_renewal_defaults: checked })
              }
            />
          </div>
          <div className="space-y-2">
            <Label htmlFor="renewal-mode-fixed" className="text-xs font-medium">
              {t('wizardBasics.renewal.modeLabel', { defaultValue: 'Renewal mode' })}
            </Label>
            <CustomSelect
              id="renewal-mode-fixed"
              options={renewalModeOptions}
              value={effectiveRenewalMode}
              onValueChange={(value: string) =>
                updateData({
                  renewal_mode: value as NonNullable<ContractWizardData['renewal_mode']>,
                })
              }
              placeholder={t('wizardBasics.renewal.modePlaceholder', { defaultValue: 'Select renewal mode' })}
              className="w-full"
            />
          </div>
          {isRenewalEnabled && (
            <div className="space-y-2">
              <Label htmlFor="notice-period-fixed" className="text-xs font-medium">
                {t('wizardBasics.renewal.noticePeriodLabel', { defaultValue: 'Notice period (days)' })}
              </Label>
              <Input
                id="notice-period-fixed"
                type="number"
                min={0}
                step={1}
                value={data.notice_period_days ?? ''}
                onChange={(e) => {
                  const nextValue = e.target.value.trim();
                  if (!nextValue) {
                    updateData({ notice_period_days: undefined });
                    return;
                  }
                  const parsed = Number.parseInt(nextValue, 10);
                  updateData({
                    notice_period_days: Number.isFinite(parsed) ? Math.max(0, parsed) : undefined,
                  });
                }}
                placeholder={t('wizardBasics.renewal.noticePeriodPlaceholder', { defaultValue: 'e.g., 30' })}
                className="w-full"
              />
            </div>
          )}
          {isAutoRenew && (
            <div className="space-y-2">
              <Label htmlFor="renewal-term-fixed" className="text-xs font-medium">
                {t('wizardBasics.renewal.termLabel', { defaultValue: 'Renewal term (months)' })}
              </Label>
              <Input
                id="renewal-term-fixed"
                type="number"
                min={1}
                step={1}
                value={data.renewal_term_months ?? ''}
                onChange={(e) => {
                  const nextValue = e.target.value.trim();
                  if (!nextValue) {
                    updateData({ renewal_term_months: undefined });
                    return;
                  }
                  const parsed = Number.parseInt(nextValue, 10);
                  updateData({
                    renewal_term_months:
                      Number.isFinite(parsed) && parsed > 0 ? parsed : undefined,
                  });
                }}
                placeholder={t('wizardBasics.renewal.termPlaceholder', { defaultValue: 'e.g., 12' })}
                className="w-full"
              />
            </div>
          )}
        </div>
      )}

      {!data.end_date && (
        <div
          className="border border-[rgb(var(--color-border-200))] rounded-md p-4 space-y-2 bg-[rgb(var(--color-border-50))]"
          data-automation-id="renewal-settings-evergreen-card"
        >
          <div className="flex items-center gap-2">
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
          <div className="flex items-center justify-between rounded-md border border-[rgb(var(--color-border-200))] p-3">
            <div className="space-y-1">
              <Label htmlFor="use-tenant-renewal-defaults-evergreen" className="text-xs font-medium">
                {t('wizardBasics.renewal.useTenantDefaultsLabel', { defaultValue: 'Use tenant renewal defaults' })}
              </Label>
              <p className="text-xs text-[rgb(var(--color-text-500))]">
                {t('wizardBasics.renewal.useTenantDefaultsDescription', {
                  defaultValue: 'Apply organization-level renewal settings unless explicitly overridden.',
                })}
              </p>
            </div>
            <Switch
              id="use-tenant-renewal-defaults-evergreen"
              checked={useTenantRenewalDefaults}
              onCheckedChange={(checked) =>
                updateData({ use_tenant_renewal_defaults: checked })
              }
            />
          </div>
          <div className="space-y-2">
            <Label htmlFor="renewal-mode-evergreen" className="text-xs font-medium">
              {t('wizardBasics.renewal.modeLabel', { defaultValue: 'Renewal mode' })}
            </Label>
            <CustomSelect
              id="renewal-mode-evergreen"
              options={renewalModeOptions}
              value={effectiveRenewalMode}
              onValueChange={(value: string) =>
                updateData({
                  renewal_mode: value as NonNullable<ContractWizardData['renewal_mode']>,
                })
              }
              placeholder={t('wizardBasics.renewal.modePlaceholder', { defaultValue: 'Select renewal mode' })}
              className="w-full"
            />
          </div>
          {isRenewalEnabled && (
            <div className="space-y-2">
              <Label htmlFor="notice-period-evergreen" className="text-xs font-medium">
                {t('wizardBasics.renewal.noticePeriodLabel', { defaultValue: 'Notice period (days)' })}
              </Label>
              <Input
                id="notice-period-evergreen"
                type="number"
                min={0}
                step={1}
                value={data.notice_period_days ?? ''}
                onChange={(e) => {
                  const nextValue = e.target.value.trim();
                  if (!nextValue) {
                    updateData({ notice_period_days: undefined });
                    return;
                  }
                  const parsed = Number.parseInt(nextValue, 10);
                  updateData({
                    notice_period_days: Number.isFinite(parsed) ? Math.max(0, parsed) : undefined,
                  });
                }}
                placeholder={t('wizardBasics.renewal.noticePeriodPlaceholder', { defaultValue: 'e.g., 30' })}
                className="w-full"
              />
            </div>
          )}
          {isAutoRenew && (
            <div className="space-y-2">
              <Label htmlFor="renewal-term-evergreen" className="text-xs font-medium">
                {t('wizardBasics.renewal.termLabel', { defaultValue: 'Renewal term (months)' })}
              </Label>
              <Input
                id="renewal-term-evergreen"
                type="number"
                min={1}
                step={1}
                value={data.renewal_term_months ?? ''}
                onChange={(e) => {
                  const nextValue = e.target.value.trim();
                  if (!nextValue) {
                    updateData({ renewal_term_months: undefined });
                    return;
                  }
                  const parsed = Number.parseInt(nextValue, 10);
                  updateData({
                    renewal_term_months:
                      Number.isFinite(parsed) && parsed > 0 ? parsed : undefined,
                  });
                }}
                placeholder={t('wizardBasics.renewal.termPlaceholder', { defaultValue: 'e.g., 12' })}
                className="w-full"
              />
            </div>
          )}
        </div>
      )}

      <div className="space-y-2">
        <Label htmlFor="description">
          {t('wizardBasics.additionalDescription.label', { defaultValue: 'Description (optional)' })}
        </Label>
        <TextArea
          id="description"
          value={data.description || ''}
          onChange={(e) => updateData({ description: e.target.value })}
          placeholder={t('wizardBasics.additionalDescription.placeholder', {
            defaultValue: 'Add any additional notes about this contract...',
          })}
          className="min-h-[100px] w-full"
        />
        <p className="text-xs text-[rgb(var(--color-text-400))]">
          {t('wizardBasics.additionalDescription.hint', { defaultValue: 'Internal notes or contract details.' })}
        </p>
      </div>

      <div className="border-t pt-6 space-y-4">
        <div className="flex items-center gap-2 mb-4">
          <FileCheck className="h-5 w-5 text-[rgb(var(--color-text-600))]" />
          <h4 className="text-base font-semibold">
            {t('wizardBasics.po.title', { defaultValue: 'Purchase order (optional)' })}
          </h4>
        </div>

        <div className="space-y-2">
          <div className="flex items-center justify-between">
            <div className="space-y-1 flex-1">
              <div className="flex items-center gap-2">
                <Label htmlFor="po_required" className="text-sm font-medium">
                  {t('wizardBasics.po.requireForInvoicing', { defaultValue: 'Require purchase order for invoicing' })}
                </Label>
                <Tooltip content={t('wizardBasics.po.requireTooltip', {
                  defaultValue:
                    'When enabled, invoices cannot be generated for this contract unless a PO number is provided.',
                })}>
                  <HelpCircle className="h-4 w-4 text-[rgb(var(--color-text-300))] cursor-help" />
                </Tooltip>
              </div>
              <p className="text-xs text-[rgb(var(--color-text-400))]">
                {t('wizardBasics.po.requireHint', { defaultValue: 'Block invoice generation if PO is not provided.' })}
              </p>
            </div>
            <Switch
              id="po_required"
              checked={data.po_required || false}
              onCheckedChange={(checked) => updateData({ po_required: checked })}
            />
          </div>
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
          <div className="space-y-4 pl-4 border-l-2 border-blue-200">
            <div className="space-y-2">
              <Label htmlFor="po_number">
                {t('wizardBasics.po.numberLabel', { defaultValue: 'PO number' })} *
              </Label>
              <Input
                id="po_number"
                type="text"
                value={data.po_number || ''}
                onChange={(e) => updateData({ po_number: e.target.value })}
                placeholder={t('wizardBasics.po.numberPlaceholder', { defaultValue: 'e.g., PO-2024-12345' })}
                className="w-full"
              />
              <p className="text-xs text-[rgb(var(--color-text-400))]">
                {t('wizardBasics.po.numberHint', { defaultValue: 'Client\'s purchase order reference number.' })}
              </p>
            </div>

            <div className="space-y-2">
              <Label htmlFor="po_amount">{t('wizardBasics.po.amountLabel', { defaultValue: 'PO amount' })}</Label>
              <div className="relative">
                <span className="absolute left-3 top-1/2 -translate-y-1/2 text-[rgb(var(--color-text-400))]">
                  {currencySymbol}
                </span>
                <Input
                  id="po_amount"
                  type="text"
                  inputMode="decimal"
                  value={poAmountInput}
                  onChange={(e) => {
                    const value = e.target.value.replace(/[^0-9.]/g, '');
                    const decimalCount = (value.match(/\./g) || []).length;
                    if (decimalCount <= 1) {
                      setPoAmountInput(value);
                    }
                  }}
                  onBlur={() => {
                    if (poAmountInput.trim() === '' || poAmountInput === '.') {
                      setPoAmountInput('');
                      updateData({ po_amount: undefined });
                    } else {
                      const majorUnits = parseFloat(poAmountInput) || 0;
                      const minorUnits = Math.round(majorUnits * currencyMeta.minorUnitFactor);
                      updateData({ po_amount: minorUnits });
                      setPoAmountInput((minorUnits / currencyMeta.minorUnitFactor).toFixed(currencyMeta.fractionDigits));
                    }
                  }}
                  placeholder={
                    currencyMeta.fractionDigits === 0 ? '0' : `0.${'0'.repeat(currencyMeta.fractionDigits)}`
                  }
                  className="pl-10"
                />
              </div>
              <p className="text-xs text-[rgb(var(--color-text-400))]">
                {t('wizardBasics.po.amountHint', { defaultValue: 'Total authorized amount on the purchase order.' })}
              </p>
            </div>
          </div>
        )}
      </div>

      {data.client_id && data.contract_name && data.start_date && (
        <Alert variant="info" className="mt-6">
          <AlertDescription>
            <h4 className="text-sm font-semibold mb-2">
              {t('wizardBasics.summary.title', { defaultValue: 'Contract summary' })}
            </h4>
            <div className="text-sm space-y-1">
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
              {data.renewal_mode && (
                <p>
                  <strong>{t('wizardBasics.summary.labels.renewalMode', { defaultValue: 'Renewal mode:' })}</strong>{' '}
                  {data.renewal_mode === 'none'
                    ? t('wizardBasics.renewal.modeOptions.none', { defaultValue: 'No renewal' })
                    : data.renewal_mode === 'manual'
                      ? t('wizardBasics.renewal.modeOptions.manual', { defaultValue: 'Manual renewal' })
                      : t('wizardBasics.renewal.modeOptions.auto', { defaultValue: 'Auto renew' })}
                </p>
              )}
              {data.renewal_mode && data.renewal_mode !== 'none' && data.notice_period_days !== undefined && (
                <p>
                  <strong>{t('wizardBasics.summary.labels.noticePeriod', { defaultValue: 'Notice period:' })}</strong>{' '}
                  {t('wizardBasics.summary.values.noticePeriodDays', {
                    defaultValue: '{{count}} day',
                    count: data.notice_period_days,
                  })}
                </p>
              )}
              {data.renewal_mode === 'auto' && data.renewal_term_months !== undefined && (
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
