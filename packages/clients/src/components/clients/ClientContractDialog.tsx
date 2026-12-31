'use client'

import { FormActions } from '@alga-psa/ui/components/FormActions';
import { FormSection } from '@alga-psa/ui/components/FormSection';
import { Form } from '@alga-psa/ui/components/Form';
import { FormField } from '@alga-psa/ui/components/FormField';
import React, { useState, useEffect } from 'react';
import { Dialog, DialogContent } from '@alga-psa/ui/components/Dialog';
import { Label } from '@alga-psa/ui/components/Label';
import { NumericInput } from '@alga-psa/ui/components/NumericInput';
import { numberToText, textToNumber } from '@alga-psa/ui/lib/numberText';
import { DatePicker } from '@alga-psa/ui/components/DatePicker';
import { dateFromString, dateToString } from '@alga-psa/ui/lib/dateInput';
import { SwitchWithLabel } from '@alga-psa/ui/components/SwitchWithLabel'; // Import SwitchWithLabel
import { Alert, AlertDescription } from '@alga-psa/ui/components/Alert';
import CustomSelect from '@alga-psa/ui/components/CustomSelect';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { getCurrentDateInUserTimeZone } from '@alga-psa/core';

export interface ClientContractDialogSubmission {
  startDate: string;
  endDate: string | null;
  renewal_mode?: 'none' | 'manual' | 'auto';
  notice_period_days?: number;
  renewal_term_months?: number;
  use_tenant_renewal_defaults?: boolean;
}

interface ClientContractDialogProps {
  onContractAssigned: (payload: ClientContractDialogSubmission) => void | Promise<void>;
  onClose?: () => void;
  triggerButton?: React.ReactNode;
  isOpen?: boolean;
  initialStartDate?: string;
  initialEndDate?: string | null;
  initialRenewalMode?: 'none' | 'manual' | 'auto' | null;
  initialNoticePeriodDays?: number;
  initialRenewalTermMonths?: number;
  initialUseTenantRenewalDefaults?: boolean;
  contractLineNames?: string[];
}

export function ClientContractDialog({
  onContractAssigned,
  onClose,
  triggerButton,
  isOpen = false,
  initialStartDate,
  initialEndDate,
  initialRenewalMode,
  initialNoticePeriodDays,
  initialRenewalTermMonths,
  initialUseTenantRenewalDefaults,
  contractLineNames
}: ClientContractDialogProps) {
  const { t } = useTranslation('msp/clients');
  const normalizeRenewalMode = (
    value?: 'none' | 'manual' | 'auto' | null
  ): 'none' | 'manual' | 'auto' => {
    if (value === 'none' || value === 'manual' || value === 'auto') {
      return value;
    }
    return 'manual';
  };

  const [open, setOpen] = useState(isOpen);
  // initialStartDate is a YYYY-MM-DD calendar day (the server read boundary emits strings).
  // With none, default to the viewer's local "today", the day the DatePicker shows.
  const [startDate, setStartDate] = useState<string>(() =>
    initialStartDate ? initialStartDate.split('T')[0] : getCurrentDateInUserTimeZone()
  );
  const [endDate, setEndDate] = useState<string | null>(initialEndDate || null);
  // Safely initialize isOngoing: check if initialEndDate is a non-empty string
  const [isOngoing, setIsOngoing] = useState<boolean>(!(typeof initialEndDate === 'string' && initialEndDate));
  const [renewalMode, setRenewalMode] = useState<'none' | 'manual' | 'auto'>(() =>
    normalizeRenewalMode(initialRenewalMode)
  );
  const [useTenantRenewalDefaults, setUseTenantRenewalDefaults] = useState<boolean>(
    initialUseTenantRenewalDefaults ?? true
  );
  const [noticePeriodDays, setNoticePeriodDays] = useState<string>(() =>
    initialNoticePeriodDays === undefined || initialNoticePeriodDays === null
      ? ''
      : String(initialNoticePeriodDays)
  );
  const [renewalTermMonths, setRenewalTermMonths] = useState<string>(() =>
    initialRenewalTermMonths === undefined || initialRenewalTermMonths === null
      ? ''
      : String(initialRenewalTermMonths)
  );
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    setOpen(isOpen);
  }, [isOpen]);

  useEffect(() => {
    const nextStartDate = initialStartDate
      ? initialStartDate.split('T')[0]
      : getCurrentDateInUserTimeZone();
    setStartDate(nextStartDate);
    setEndDate(initialEndDate || null);
    setIsOngoing(!(typeof initialEndDate === 'string' && initialEndDate));
    setRenewalMode(normalizeRenewalMode(initialRenewalMode));
    setUseTenantRenewalDefaults(initialUseTenantRenewalDefaults ?? true);
    setNoticePeriodDays(
      initialNoticePeriodDays === undefined || initialNoticePeriodDays === null
        ? ''
        : String(initialNoticePeriodDays)
    );
    setRenewalTermMonths(
      initialRenewalTermMonths === undefined || initialRenewalTermMonths === null
        ? ''
        : String(initialRenewalTermMonths)
    );
    setError(null);
  }, [
    initialStartDate,
    initialEndDate,
    initialRenewalMode,
    initialNoticePeriodDays,
    initialRenewalTermMonths,
    initialUseTenantRenewalDefaults,
    isOpen
  ]);

  const handleSubmit = async (e: React.FormEvent) => { // Make async
    e.preventDefault();
    setError(null); // Clear previous errors

    if (!startDate) {
      setError(t('clientContractDialog.startDateRequired', { defaultValue: 'Start date is required' }));
      return;
    }

    if (!isOngoing && !endDate) {
      setError(t('clientContractDialog.endDateRequired', { defaultValue: 'End date is required when not ongoing' }));
      return;
    }

    if (!isOngoing && endDate && new Date(endDate) <= new Date(startDate)) {
      setError(t('clientContractDialog.endDateAfterStart', { defaultValue: 'End date must be after start date' }));
      return;
    }

    const parsedNoticePeriodDays = noticePeriodDays.trim()
      ? Number.parseInt(noticePeriodDays.trim(), 10)
      : undefined;
    if (
      !useTenantRenewalDefaults &&
      parsedNoticePeriodDays !== undefined &&
      (!Number.isFinite(parsedNoticePeriodDays) || parsedNoticePeriodDays < 0)
    ) {
      setError(t('clientContractDialog.noticePeriodInvalid', { defaultValue: 'Notice period days must be a non-negative whole number' }));
      return;
    }

    const parsedRenewalTermMonths = renewalTermMonths.trim()
      ? Number.parseInt(renewalTermMonths.trim(), 10)
      : undefined;
    if (!isOngoing && !useTenantRenewalDefaults && renewalMode === 'auto') {
      if (
        parsedRenewalTermMonths === undefined ||
        !Number.isFinite(parsedRenewalTermMonths) ||
        parsedRenewalTermMonths <= 0
      ) {
        setError(t('clientContractDialog.renewalTermInvalid', { defaultValue: 'Renewal term months must be a positive whole number for auto-renew contracts' }));
        return;
      }
    }

    try { // Add try block
      await onContractAssigned({
        startDate,
        endDate: isOngoing ? null : endDate,
        use_tenant_renewal_defaults: isOngoing ? undefined : useTenantRenewalDefaults,
        renewal_mode: isOngoing || useTenantRenewalDefaults ? undefined : renewalMode,
        notice_period_days:
          !isOngoing && !useTenantRenewalDefaults && renewalMode !== 'none'
            ? parsedNoticePeriodDays
            : undefined,
        renewal_term_months:
          !isOngoing && !useTenantRenewalDefaults && renewalMode === 'auto'
            ? parsedRenewalTermMonths
            : undefined,
      });
      handleClose(); // Close only on success
    } catch (err) {
      console.error('Failed to save client contract:', err);
      setError(t('clientContractDialog.saveError', { defaultValue: 'Failed to save contract. Please try again.' }));
    }
  };

  const handleClose = () => {
    setOpen(false);
    if (onClose) {
      onClose();
    }
  };

  const footer = (
    <FormActions
      id="client-contract-dialog"
      form="client-contract-dialog-form"
      mode={initialStartDate ? 'edit' : 'create'}
      cancelId="cancel-contract-assignment-btn"
      saveId="save-contract-assignment-btn"
      saveLabel={initialStartDate ? undefined : t('clientContractDialog.assignContract')}
      onCancel={handleClose}
    />
  );

  return (
    <>
      {triggerButton && (
        <div onClick={() => setOpen(true)}>
          {triggerButton}
        </div>
      )}
      <Dialog width="sections"
        isOpen={open}
        onClose={handleClose}
        title={initialStartDate ? t('clientContractDialog.editTitle', { defaultValue: 'Edit contract assignment' }) : t('clientContractDialog.assignTitle', { defaultValue: 'Assign contract to client' })}
        footer={footer}
      >
        <DialogContent>
          <Form id="client-contract-dialog-form" onSubmit={handleSubmit} error={error}>
            {/* Display Contract Line Names if provided (likely in edit mode) */}
            {contractLineNames && contractLineNames.length > 0 && (
              <div className="mb-block border-b pb-field">
                <p className="font-semibold mb-head text-sm text-gray-700">{t('clientContractDialog.includedContractLines', { defaultValue: 'Included contract lines:' })}</p>
                <ul className="list-disc list-inside space-y-fact text-sm text-gray-600">
                  {contractLineNames.map((contractLineName: string, index: number) => (
                    <li key={index}>{contractLineName}</li>
                  ))}
                </ul>
              </div>
            )}
            <FormSection title={t('common:form.sections.dates')} description={t('common:form.sections.datesHelp')}>
            <FormField label={t('clientContractDialog.startDate', { defaultValue: 'Start date' })}>
              <DatePicker
                id="start-date"
                placeholder={t('clientContractDialog.startDate', { defaultValue: 'Start date' })}
                clearable
                className="w-full"
                value={dateFromString(startDate)}
                onChange={(date) => setStartDate(dateToString(date))}
              />
            </FormField>
            
            <SwitchWithLabel
              label={t('clientContractDialog.ongoing', { defaultValue: 'Ongoing (no end date)' })}
              checked={isOngoing}
              onCheckedChange={(checked) => {
                setIsOngoing(checked);
                if (checked) {
                  setEndDate(null); // Clear end date if ongoing
                }
              }}
            />
            
            {!isOngoing && (
              <>
                <FormField label={t('clientContractDialog.endDate', { defaultValue: 'End date' })}>
                  <DatePicker
                    id="end-date"
                    placeholder={t('clientContractDialog.endDate', { defaultValue: 'End date' })}
                    clearable
                    className="w-full"
                    value={dateFromString(endDate || '')}
                    onChange={(date) => setEndDate(dateToString(date))}
                    minDate={dateFromString(startDate)}
                  />
                </FormField>

              </>
            )}
            </FormSection>
            {!isOngoing && (
                <FormSection title={t('clientContractDialog.renewalSettings')} description={t('clientContractDialog.renewalSettingsHelp')}>
                  <SwitchWithLabel
                    label={t('clientContractDialog.useTenantRenewalDefaults', { defaultValue: 'Use tenant renewal defaults' })}
                    checked={useTenantRenewalDefaults}
                    onCheckedChange={setUseTenantRenewalDefaults}
                  />

                  {!useTenantRenewalDefaults && (
                    <FormField label={t('clientContractDialog.renewalMode', { defaultValue: 'Renewal mode' })}>
                      <CustomSelect
                        id="client-contract-renewal-mode"
                        options={[
                          { value: 'manual', label: t('clientContractDialog.manualRenewal', { defaultValue: 'Manual renewal' }) },
                          { value: 'auto', label: t('clientContractDialog.autoRenew', { defaultValue: 'Auto-renew' }) },
                          { value: 'none', label: t('clientContractDialog.nonRenewing', { defaultValue: 'Non-renewing' }) },
                        ]}
                        value={renewalMode}
                        onValueChange={(value: string) =>
                          setRenewalMode(value as 'none' | 'manual' | 'auto')
                        }
                        className="w-full"
                      />
                    </FormField>
                  )}

                  {!useTenantRenewalDefaults && renewalMode !== 'none' && (
                    <FormField label={t('clientContractDialog.noticePeriodDays', { defaultValue: 'Notice period (days)' })}>
                      <NumericInput
                        id="client-contract-notice-period-days"
                        maxDecimals={0}
                        min={0}
                        value={textToNumber(noticePeriodDays)}
                        onChange={(value) => setNoticePeriodDays(numberToText(value))}
                      />
                    </FormField>
                  )}

                  {!useTenantRenewalDefaults && renewalMode === 'auto' && (
                    <FormField label={t('clientContractDialog.renewalTermMonths', { defaultValue: 'Renewal term (months)' })}>
                      <NumericInput
                        id="client-contract-renewal-term-months"
                        maxDecimals={0}
                        min={1}
                        value={textToNumber(renewalTermMonths)}
                        onChange={(value) => setRenewalTermMonths(numberToText(value))}
                      />
                    </FormField>
                  )}

                  {useTenantRenewalDefaults && (
                    <p className="text-xs text-[rgb(var(--color-text-500))]">
                      {t('clientContractDialog.tenantDefaultsHelp', { defaultValue: 'Renewal mode and notice period will follow your organization billing defaults.' })}
                    </p>
                  )}
                </FormSection>
            )}

            {isOngoing && (
              <p className="text-xs text-[rgb(var(--color-text-500))]">
                {t('clientContractDialog.renewalSettingsSubtext', { defaultValue: 'Renewal settings appear for fixed-term assignments with an end date.' })}
              </p>
            )}
          </Form>
        </DialogContent>
      </Dialog>
    </>
  );
}
