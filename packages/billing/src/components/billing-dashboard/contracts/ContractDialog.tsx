'use client'


import React, { useState, useEffect, useRef } from 'react';
import { Dialog } from '@alga-psa/ui/components/Dialog';
import { Button } from '@alga-psa/ui/components/Button';
import { Form, type FormHandle } from '@alga-psa/ui/components/Form';
import { FormActions } from '@alga-psa/ui/components/FormActions';
import { FormField } from '@alga-psa/ui/components/FormField';
import { FormFieldBoundary } from '@alga-psa/ui/components/FormFieldContext';
import { FormRow, FormSection } from '@alga-psa/ui/components/FormSection';
import { CurrencyInput } from '@alga-psa/ui/components/CurrencyInput';
import { NumericInput } from '@alga-psa/ui/components/NumericInput';
import { numberToText, textToNumber } from '@alga-psa/ui/lib/numberText';
import { Input } from '@alga-psa/ui/components/Input';
import { TextArea } from '@alga-psa/ui/components/TextArea';
import { IContract } from '@alga-psa/types';
import { saveQuickAddContract } from '@alga-psa/billing/actions/contractWizardActions';
import CustomSelect from '@alga-psa/ui/components/CustomSelect';
import { DatePicker } from '@alga-psa/ui/components/DatePicker';
import { dateToString } from '@alga-psa/ui/lib/dateInput';
import { Switch } from '@alga-psa/ui/components/Switch';
import { IClient } from '@alga-psa/types';
import { CURRENCY_OPTIONS } from '@alga-psa/core';
import { ClientPicker } from '@alga-psa/ui/components/ClientPicker';
import { BillingProfilePicker } from '@alga-psa/ui/components/BillingProfilePicker';
import { getClientBillingProfilesForBilling } from '@alga-psa/billing/actions/billingProfileActions';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { useQuickAddClient } from '@alga-psa/ui/context';
import {
  getErrorMessage,
  isActionMessageError,
  isActionPermissionError,
} from '@alga-psa/ui/lib/errorHandling';
import { billsOnProfileCycle, lineBillingCycleOf, useBillingClient } from '../../../hooks/useBillingClient';
import { ContractLinePresetPicker } from './ContractLinePresetPicker';
import { useContractLinePresetSelection } from './useContractLinePresetSelection';
import {
  ClientCadenceFrequencyNotice,
  useClientCadenceCycleUnavailableMessage,
  useClientCadenceFrequencyIntentMessage,
} from './ClientCadenceFrequencyNotice';
import { DivergentPresetFrequencyChoice, divergentPresetFrequencyBlocker } from './DivergentPresetFrequencyChoice';

const isReturnedActionError = (value: unknown) =>
  isActionMessageError(value) || isActionPermissionError(value);

const loadBillingProfiles = (clientId: string) => getClientBillingProfilesForBilling(clientId);

interface ContractDialogProps {
  onContractSaved: () => void;
  editingContract?: IContract | null;
  onClose?: () => void;
  triggerButton?: React.ReactNode;
  isOpen?: boolean;
  onOpenChange?: (open: boolean) => void;
  initialClientId?: string;
}

export function ContractDialog({
  onContractSaved,
  editingContract,
  onClose,
  triggerButton,
  isOpen: externalIsOpen,
  onOpenChange: externalOnOpenChange,
  initialClientId,
}: ContractDialogProps) {
  const { t } = useTranslation('msp/contracts');
  const { renderQuickAddClient } = useQuickAddClient();
  const renewalModeOptions = [
    { value: 'manual', label: t('renewal.modes.manual', { defaultValue: 'Manual renewal' }) },
    { value: 'auto', label: t('renewal.modes.auto', { defaultValue: 'Auto-renew' }) },
    { value: 'none', label: t('renewal.modes.none', { defaultValue: 'Non-renewing' }) },
  ];

  const [internalOpen, setInternalOpen] = useState(false);
  const isControlled = externalIsOpen !== undefined;
  const open = isControlled ? externalIsOpen : internalOpen;
  const setOpen = (next: boolean) => {
    if (isControlled) {
      externalOnOpenChange?.(next);
    } else {
      setInternalOpen(next);
    }
  };
  const [contractName, setContractName] = useState(editingContract?.contract_name ?? '');
  const [contractDescription, setContractDescription] = useState(editingContract?.contract_description ?? '');
  const [status, setStatus] = useState<string>(editingContract?.status ?? 'active');
  const [clientId, setClientId] = useState<string>(initialClientId ?? '');
  const [billingProfileId, setBillingProfileId] = useState<string | null>(null);
  // Quick-add lines invoice on the client's billing schedule, so the contract's
  // frequency IS the client's cycle — never a separate choice the engine ignores.
  const [billingFrequency, setBillingFrequency] = useState<string>('monthly');
  const [startDate, setStartDate] = useState<Date | null>(null);
  const [endDate, setEndDate] = useState<Date | null>(null);
  const [renewalMode, setRenewalMode] = useState<'none' | 'manual' | 'auto'>('manual');
  const [useTenantRenewalDefaults, setUseTenantRenewalDefaults] = useState<boolean>(true);
  const [noticePeriodDays, setNoticePeriodDays] = useState<string>('30');
  const [renewalTermMonths, setRenewalTermMonths] = useState<string>('');
  const [poRequired, setPoRequired] = useState<boolean>(false);
  const [poNumber, setPoNumber] = useState<string>('');
  const [poAmount, setPoAmount] = useState<number | undefined>(undefined);
  const formRef = useRef<FormHandle>(null);
  const [saveError, setSaveError] = useState<string | null>(null);
  // One save per click: the second submit of a double-click used to create a
  // second contract. The ref holds within a single tick, before React re-renders
  // the disabled buttons.
  const [isSaving, setIsSaving] = useState(false);
  const savingRef = useRef(false);
  // Save was pressed while the client was still loading; it goes on once the client is there.
  const [waitingSave, setWaitingSave] = useState<'active' | 'draft' | null>(null);
  const [filterState, setFilterState] = useState<'all' | 'active' | 'inactive'>('active');
  const [clientTypeFilter, setClientTypeFilter] = useState<'all' | 'company' | 'individual'>('all');
  const [isQuickAddClientOpen, setIsQuickAddClientOpen] = useState(false);

  // The selected client (currency source), looked up by id; the picker searches the server.
  const { client: selectedClient, isLoading: isLoadingSelectedClient, prime: primeSelectedClient } =
    useBillingClient(clientId || null, billingProfileId);
  // What the engine will bill these lines on. A subject without `billing:read`
  // gets the client row with its billing columns stripped, so this can be null
  // even for a client that has a cycle (see the PR body's known gaps).
  const clientBillingCycle = lineBillingCycleOf(selectedClient);

  // Contract line preset selection, rate editing and overrides (shared with
  // AddContractLinesDialog).
  const presetSelection = useContractLinePresetSelection({
    frequencyApprovalContext: JSON.stringify([clientId, clientBillingCycle]),
    onActionError: setSaveError,
  });
  const {
    availablePresets: availableContractLinePresets,
    isLoading: isLoadingContractLinePresets,
    selectedPresetIds: selectedContractLinePresetIds,
    buildPresetOverrides,
    reset: resetPresetSelection,
  } = presetSelection;

  const intentMessage = useClientCadenceFrequencyIntentMessage();
  const cycleUnavailableMessage = useClientCadenceCycleUnavailableMessage();
  // Frequency approval needs the client cycle before the atomic save starts.
  const isClientCycleUnknown = Boolean(clientId) && (isLoadingSelectedClient || !clientBillingCycle);
  // Settled and still unreadable: the contract cannot be saved here, so say why.
  const isClientCycleUnreadable = isClientCycleUnknown && !isLoadingSelectedClient;
  // The "lines follow the client's billing schedule" notice is true only for the
  // presets that actually do, AFTER the divergent-frequency choices below: a
  // preset stored `cadence_owner='contract'` copies through at its own frequency
  // (contractLinePresetActions), and so does a client-cadence preset the user
  // sent to the contract's own schedule — for either one the notice would
  // describe the opposite of what will be billed.
  const selectedPresetCadence = presetSelection.selectedPresetCadence(clientBillingCycle);
  const selectedClientCadencePresets = selectedPresetCadence.clientCadence;
  const selectedContractCadencePresetCount = selectedPresetCadence.contractCadence.length;
  const isBusy = isSaving || waitingSave !== null;
  // Frequency approval is asked before the atomic save; server validation remains
  // the transactional backstop if a preset or cycle has changed.
  const divergentBlocker = divergentPresetFrequencyBlocker(presetSelection, clientBillingCycle);

  const parsedNoticePeriodDays = noticePeriodDays.trim()
    ? Number.parseInt(noticePeriodDays.trim(), 10)
    : undefined;
  const parsedRenewalTermMonths = renewalTermMonths.trim()
    ? Number.parseInt(renewalTermMonths.trim(), 10)
    : undefined;

  // Load contract line presets when the dialog opens
  useEffect(() => {
    if (open) {
      void presetSelection.loadPresets();
      if (initialClientId) {
        setClientId(initialClientId);
      }
    }
  }, [open, initialClientId]);

  // Update form when editingContract changes
  useEffect(() => {
    if (editingContract) {
      setContractName(editingContract.contract_name);
      setContractDescription(editingContract.contract_description ?? '');
      setStatus(editingContract.status);
      setOpen(true);
    }
  }, [editingContract]);

  const saveContract = async (saveAsActive: boolean) => {
    // A save already in flight owns this dialog; a second submit would create a
    // second contract.
    if (savingRef.current) return;
    if (clientId && isLoadingSelectedClient) {
      setWaitingSave(saveAsActive ? 'active' : 'draft');
      return;
    }
    if (!startDate || isClientCycleUnknown) return;

    setSaveError(null);
    savingRef.current = true;
    setIsSaving(true);

    try {
      // One transactional save: the contract header, the selected presets as
      // contract lines, and the client assignment with its dates, renewal
      // settings, PO fields and billing profile. The dates are sent as the
      // local calendar days the pickers show, not a UTC-shifted ISO slice.
      const saved = await saveQuickAddContract({
        contract_id: editingContract?.contract_id,
        contract_name: contractName,
        description: contractDescription || null,
        client_id: clientId,
        billing_profile_id: billingProfileId,
        billing_frequency: billingFrequency,
        start_date: dateToString(startDate),
        end_date: endDate ? dateToString(endDate) : null,
        use_tenant_renewal_defaults: useTenantRenewalDefaults,
        renewal_mode: useTenantRenewalDefaults ? undefined : renewalMode,
        notice_period_days:
          !useTenantRenewalDefaults && renewalMode !== 'none' ? parsedNoticePeriodDays : undefined,
        renewal_term_months:
          !useTenantRenewalDefaults && renewalMode === 'auto' ? parsedRenewalTermMonths : undefined,
        po_required: poRequired,
        po_number: poRequired ? poNumber : null,
        po_amount: poRequired ? poAmount : null,
        preset_lines: Array.from(selectedContractLinePresetIds).map((presetId) => ({
          preset_id: presetId,
          overrides: buildPresetOverrides(presetId),
        })),
        save_as_active: saveAsActive,
      });
      if (isReturnedActionError(saved)) {
        setSaveError(getErrorMessage(saved));
        return;
      }

      resetForm();
      setOpen(false);
      onContractSaved();
      if (onClose) {
        onClose();
      }
    } catch (error) {
      console.error('Error saving contract:', error);
      const errorMessage = error instanceof Error
        ? error.message
        : t('contractDialog.validation.failedToSave', { defaultValue: 'Failed to save contract' });
      setSaveError(errorMessage);
    } finally {
      savingRef.current = false;
      setIsSaving(false);
    }
  };

  useEffect(() => {
    if (!waitingSave || isLoadingSelectedClient) return;
    setWaitingSave(null);
    // The fields could be changed during the wait, and the client's cycle can ask for a preset choice.
    if (formRef.current?.check()) void saveContract(waitingSave === 'active');
  }, [waitingSave, isLoadingSelectedClient]);

  const resetForm = () => {
    setContractName('');
    setContractDescription('');
    setStatus('active');
    setClientId('');
    setBillingFrequency('monthly');
    setStartDate(null);
    setEndDate(null);
    setRenewalMode('manual');
    setUseTenantRenewalDefaults(true);
    setNoticePeriodDays('30');
    setRenewalTermMonths('');
    setPoRequired(false);
    setPoNumber('');
    setPoAmount(undefined);
    resetPresetSelection();
    setWaitingSave(null);
    setSaveError(null);
  };

  const handleClose = () => {
    resetForm();
    setOpen(false);
    if (onClose) {
      onClose();
    }
  };

  // LEVERAGE: pattern contract-currency-resolution — contract currency falls back to client default then USD; repeated across dialogs
  // Quick-add creates client-cadence lines: the frequency the engine will bill
  // on is the client's cycle, so the header records that and never a value the
  // engine would ignore.
  useEffect(() => {
    if (clientBillingCycle && billingFrequency !== clientBillingCycle) {
      setBillingFrequency(clientBillingCycle);
    }
  }, [clientBillingCycle, billingFrequency]);

  const resolvedContractCurrency =
    editingContract?.currency_code ||
    selectedClient?.default_currency_code ||
    'USD';

  return (
    <>
      {triggerButton && (
        <div onClick={() => {
          if (editingContract) {
            setContractName(editingContract.contract_name);
            setContractDescription(editingContract.contract_description ?? '');
            setStatus(editingContract.status);
          }
          setOpen(true);
        }}>
          {triggerButton}
        </div>
      )}
      <Dialog
        isOpen={open || !!editingContract}
        onClose={handleClose}
        title={editingContract
          ? t('contractDialog.title.edit', { defaultValue: 'Edit contract' })
          : t('contractDialog.title.create', { defaultValue: 'New contract' })}
        width="sections"
        disableFocusTrap
        footer={(
          <FormActions
            id="contract-dialog"
            cancelId="cancel-contract-btn"
            saveId="save-contract-btn"
            form="contract-dialog-form"
            mode={editingContract ? 'edit' : 'create'}
            isSaving={isBusy}
            onCancel={handleClose}
            extra={(
              <Button
                id="save-draft-btn"
                type="button"
                variant="outline"
                disabled={isBusy}
                onClick={() => {
                  if (formRef.current?.check()) void saveContract(false);
                }}
              >
                {t('contractDialog.actions.saveAsDraft', { defaultValue: 'Save as draft' })}
              </Button>
            )}
          />
        )}
      >
        <Form
          id="contract-dialog-form"
          ref={formRef}
          onSubmit={() => void saveContract(true)}
          error={saveError ?? (isClientCycleUnreadable ? cycleUnavailableMessage : null)}
        >
          <FormSection
            title={t('contractDialog.sections.contract', { defaultValue: 'Contract' })}
            description={t('contractDialog.sections.contractDescription', {
              defaultValue: 'Who the contract is for and how long it runs.',
            })}
          >
            <FormRow>
              <FormField
                label={t('contractDialog.form.clientLabel', { defaultValue: 'Client' })}
                required
                error={clientId ? null : t('contractDialog.validation.client', { defaultValue: 'Select a client.' })}
              >
                <ClientPicker
                  id="contract-dialog-client-picker"
                  selectedClientId={clientId}
                  onSelect={(id) => {
                    setClientId(id || '');
                    // Profiles belong to one client; a stale pick would be rejected on save.
                    setBillingProfileId(null);
                  }}
                  filterState={filterState}
                  onFilterStateChange={setFilterState}
                  clientTypeFilter={clientTypeFilter}
                  onClientTypeFilterChange={setClientTypeFilter}
                  placeholder={t('contractDialog.form.clientPlaceholder', {
                    defaultValue: 'Select a client',
                  })}
                  onAddNew={() => setIsQuickAddClientOpen(true)}
                />
              </FormField>
              <FormField
                label={t('contractDialog.form.contractNameLabel', { defaultValue: 'Contract name' })}
                required
                error={contractName.trim() ? null : t('contractDialog.validation.contractName', {
                  defaultValue: 'Enter a contract name.',
                })}
              >
                <Input
                  id="contract-name"
                  type="text"
                  value={contractName}
                  onChange={(e) => setContractName(e.target.value)}
                  placeholder={t('contractDialog.form.contractNamePlaceholder', {
                    defaultValue: 'e.g., Standard MSP services',
                  })}
                />
              </FormField>
            </FormRow>

            {/* Billing profile — rendered only for a segmented client, and only
                while creating: this dialog edits the contract, not the client
                assignment that carries the profile, so on edit the profile is
                changed on the contract's client-assignment card instead. */}
            {!editingContract && (
              <BillingProfilePicker
                id="contract-dialog-billing-profile"
                clientId={clientId || null}
                loadProfiles={loadBillingProfiles}
                value={billingProfileId}
                onChange={setBillingProfileId}
                label={t('contractDialog.form.billingProfileLabel', { defaultValue: 'Billing profile' })}
                unassignedLabel={t('contractDialog.form.billingProfileNone', {
                  defaultValue: "Use the client's default profile",
                })}
                hint={t('contractDialog.form.billingProfileHint', {
                  defaultValue: 'Charges from this contract are billed to this profile.',
                })}
              />
            )}

            <FormRow columns={3}>
              <FormField
                label={t('contractDialog.form.startDateLabel', { defaultValue: 'Start date' })}
                required
                error={startDate ? null : t('contractDialog.validation.startDate', { defaultValue: 'Enter a start date.' })}
              >
                <DatePicker value={startDate ?? undefined} onChange={(date) => setStartDate(date ?? null)} />
              </FormField>
              <FormField
                label={t('contractDialog.form.endDateLabel', { defaultValue: 'End date' })}
                help={t('contractDialog.form.endDateHint', {
                  defaultValue: 'Leave blank for ongoing contracts that don\'t have a fixed end date.',
                })}
                error={startDate && endDate && dateToString(endDate) < dateToString(startDate)
                  ? t('contractDialog.validation.endBeforeStart', {
                    defaultValue: 'The end date is before the start date. Change one of the two.',
                  })
                  : null}
              >
                <DatePicker value={endDate ?? undefined} onChange={(date) => setEndDate(date ?? null)} />
              </FormField>
              <FormField
                label={t('common.labels.currency', { defaultValue: 'Currency' })}
                help={t('contractDialog.form.currencyHint', {
                  defaultValue: 'Currency is based on the client\'s default currency setting.',
                })}
              >
                <div
                  className={`flex items-center h-control px-control-x bg-muted border border-border rounded-lg text-sm ${clientId ? '' : 'text-muted-foreground'}`}
                >
                  <span className="truncate">
                    {clientId
                      ? CURRENCY_OPTIONS.find((option) => option.value === resolvedContractCurrency)?.label
                        || resolvedContractCurrency
                      : t('contractDialog.form.selectClientFirst', { defaultValue: 'Select a client first' })}
                  </span>
                </div>
              </FormField>
            </FormRow>

            <FormField label={t('contractDialog.form.descriptionLabel', { defaultValue: 'Description' })}>
              <TextArea
                id="contract-description"
                value={contractDescription}
                onChange={(e: React.ChangeEvent<HTMLTextAreaElement>) => setContractDescription(e.target.value)}
                placeholder={t('contractDialog.form.descriptionPlaceholder', {
                  defaultValue: 'Add any additional notes about this contract...',
                })}
                className="min-h-[80px]"
              />
            </FormField>
          </FormSection>

          <FormSection
            title={t('contractDialog.form.renewalSettingsTitle', { defaultValue: 'Renewal settings' })}
            description={t('contractDialog.form.renewalSettingsDescription', {
              defaultValue: 'Configure renewal behavior for this client contract assignment.',
            })}
          >
            <FormField
              layout="inline"
              label={t('contractDialog.form.useTenantDefaultsLabel', { defaultValue: 'Use tenant renewal defaults' })}
              help={t('contractDialog.form.useTenantDefaultsDescription', {
                defaultValue: 'Apply organization-level renewal mode and notice period settings.',
              })}
            >
              <Switch
                id="quick-add-use-tenant-renewal-defaults"
                checked={useTenantRenewalDefaults}
                onCheckedChange={setUseTenantRenewalDefaults}
              />
            </FormField>

            {!useTenantRenewalDefaults && (
              <FormField label={t('renewal.labels.mode', { defaultValue: 'Renewal mode' })}>
                <CustomSelect
                  id="quick-add-renewal-mode"
                  options={renewalModeOptions}
                  value={renewalMode}
                  onValueChange={(value: string) => setRenewalMode(value as 'none' | 'manual' | 'auto')}
                  placeholder={t('contractDialog.form.renewalModePlaceholder', {
                    defaultValue: 'Select renewal mode',
                  })}
                />
              </FormField>
            )}

            {!useTenantRenewalDefaults && renewalMode !== 'none' && (
              <FormRow>
                <FormField
                  label={t('contractDialog.form.noticePeriodLabel', { defaultValue: 'Notice period (days)' })}
                  error={parsedNoticePeriodDays !== undefined && !(parsedNoticePeriodDays >= 0)
                    ? t('contractDialog.validation.noticePeriodInvalid', {
                      defaultValue: 'Enter the notice period in whole days, 0 or more.',
                    })
                    : null}
                >
                  <NumericInput
                    id="quick-add-notice-period-days"
                    maxDecimals={0}
                    min={0}
                    value={textToNumber(noticePeriodDays)}
                    onChange={(value) => setNoticePeriodDays(numberToText(value))}
                  />
                </FormField>
                {renewalMode === 'auto' && (
                  <FormField
                    label={t('contractDialog.form.renewalTermLabel', { defaultValue: 'Renewal term (months)' })}
                    required
                    error={parsedRenewalTermMonths !== undefined && parsedRenewalTermMonths > 0
                      ? null
                      : t('contractDialog.validation.renewalTermInvalid', {
                        defaultValue: 'Enter the renewal term in whole months, 1 or more.',
                      })}
                  >
                    <NumericInput
                      id="quick-add-renewal-term-months"
                      maxDecimals={0}
                      min={1}
                      value={textToNumber(renewalTermMonths)}
                      onChange={(value) => setRenewalTermMonths(numberToText(value))}
                    />
                  </FormField>
                )}
              </FormRow>
            )}
          </FormSection>

          <FormSection
            title={t('contractDialog.sections.purchaseOrder', { defaultValue: 'Purchase order' })}
            description={t('contractDialog.sections.purchaseOrderDescription', {
              defaultValue: 'For a client that pays only against a PO number.',
            })}
          >
            <FormField
              layout="inline"
              label={t('contractDialog.po.requirePurchaseOrder', { defaultValue: 'Require purchase order' })}
              help={t('contractDialog.po.requirePurchaseOrderTooltip', {
                defaultValue: 'When enabled, invoices cannot be generated for this contract unless a PO number is provided.',
              })}
            >
              <Switch id="po_required" checked={poRequired} onCheckedChange={setPoRequired} />
            </FormField>

            {poRequired && (
              <FormRow>
                <FormField
                  label={t('contractDialog.po.numberLabel', { defaultValue: 'PO number' })}
                  required
                  error={poNumber.trim() ? null : t('contractDialog.validation.poNumberRequired', {
                    defaultValue: 'Enter a PO number, or turn off "Require purchase order".',
                  })}
                >
                  <Input
                    id="po_number"
                    type="text"
                    value={poNumber}
                    onChange={(e) => setPoNumber(e.target.value)}
                    placeholder={t('contractDialog.po.numberPlaceholder', {
                      defaultValue: 'e.g., PO-2024-12345',
                    })}
                  />
                </FormField>
                <FormField label={t('contractDialog.po.amountLabel', { defaultValue: 'PO amount' })}>
                  <CurrencyInput
                    id="po_amount"
                    currencyCode={resolvedContractCurrency}
                    min={0}
                    value={poAmount === undefined ? undefined : poAmount / 100}
                    onChange={(amount) => setPoAmount(amount === undefined ? undefined : Math.round(amount * 100))}
                  />
                </FormField>
              </FormRow>
            )}
          </FormSection>

          <FormSection
            title={t('contractDialog.sections.lines', { defaultValue: 'Contract lines' })}
            description={t('contractDialog.sections.linesDescription', {
              defaultValue: 'What this contract bills for.',
            })}
          >
            <FormField
              label={t('contractDialog.presets.heading', { defaultValue: 'Contract line presets' })}
              help={t('contractDialog.presets.headingTooltip', {
                defaultValue: 'Select contract line presets to copy into this contract. You can add more later.',
              })}
              error={divergentBlocker ? `${divergentBlocker.presetName}: ${intentMessage(divergentBlocker.intent)}` : null}
            >
              <FormFieldBoundary>
                <div className="space-y-field">
                  {isLoadingContractLinePresets ? (
                    <div className="text-sm text-muted-foreground">
                      {t('contractDialog.presets.loading', { defaultValue: 'Loading contract line presets...' })}
                    </div>
                  ) : availableContractLinePresets.length === 0 ? (
                    <div className="text-sm text-muted-foreground">
                      {t('contractDialog.presets.empty', {
                        defaultValue: 'No contract line presets available. You can add them later.',
                      })}
                    </div>
                  ) : (
                    <ContractLinePresetPicker
                      selection={presetSelection}
                      currencyCode={resolvedContractCurrency}
                      typeFilterId="contract-line-preset-type-filter"
                      resetFiltersId="clear-preset-filters-button"
                      filtersClassName="flex flex-wrap items-center gap-toolbar mb-head"
                      listClassName="max-h-64 overflow-y-auto border rounded-md p-2 space-y-1"
                      labels={{
                        searchPlaceholder: t('contractDialog.presets.searchPlaceholder', {
                          defaultValue: 'Search contract line presets...',
                        }),
                        noneAvailable: t('contractDialog.presets.empty', {
                          defaultValue: 'No contract line presets available. You can add them later.',
                        }),
                        noMatches: t('contractDialog.presets.noMatches', {
                          defaultValue: 'No contract line presets match your search.',
                        }),
                      }}
                    />
                  )}

                  {selectedContractLinePresetIds.size > 0 && (
                    <div className="text-sm text-primary-600">
                      {selectedContractLinePresetIds.size === 1
                        ? t('contractDialog.presets.selectedSingle', {
                          count: selectedContractLinePresetIds.size,
                          defaultValue: '{{count}} contract line preset selected',
                        })
                        : t('contractDialog.presets.selectedPlural', {
                          count: selectedContractLinePresetIds.size,
                          defaultValue: '{{count}} contract line presets selected',
                        })}
                    </div>
                  )}

                  <DivergentPresetFrequencyChoice
                    presetSelection={presetSelection}
                    clientBillingCycle={clientBillingCycle ?? null}
                    currencyCode={resolvedContractCurrency}
                  />
                </div>
              </FormFieldBoundary>
            </FormField>

            {/* A quick-add line that invoices on the client's billing schedule is
                billed one client period at a time and the engine never reads its
                frequency, so there is nothing to choose. Shown only while such a
                line is actually selected: a preset stored on the contract's own
                cadence copies at its own frequency, and the notice would be false
                for it. */}
            {selectedClientCadencePresets.length > 0 ? (
              <div>
                <ClientCadenceFrequencyNotice
                  clientBillingCycle={clientBillingCycle ?? null}
                  fromBillingProfile={billsOnProfileCycle(selectedClient)}
                  // Quick add has no cadence control of its own, so the pointer
                  // names the screen that does rather than a control that is not here.
                  pointerTarget="contract-wizard"
                  automationId="contract-dialog-client-cadence-frequency"
                />
                {selectedContractCadencePresetCount > 0 ? (
                  <p className="mt-help text-xs text-[rgb(var(--color-text-400))]">
                    {t('contractDialog.form.contractCadencePresetsKeepFrequency', {
                      defaultValue:
                        'Selected lines on the contract\'s own schedule ({{lineCount}}) keep their own frequency.',
                      lineCount: selectedContractCadencePresetCount,
                    })}
                  </p>
                ) : null}
              </div>
            ) : null}
          </FormSection>
        </Form>
      </Dialog>
      {renderQuickAddClient({
        open: isQuickAddClientOpen,
        onOpenChange: setIsQuickAddClientOpen,
        onClientAdded: (newClient) => {
          primeSelectedClient(newClient);
          setClientId(newClient.client_id);
        },
        skipSuccessDialog: true,
      })}
    </>
  );
}
