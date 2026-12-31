'use client';

import React, { useState, useEffect, useRef } from 'react';
import { Dialog } from '@alga-psa/ui/components/Dialog';
import { CurrencyInput } from '@alga-psa/ui/components/CurrencyInput';
import { NumericInput } from '@alga-psa/ui/components/NumericInput';
import { numberToText, textToNumber } from '@alga-psa/ui/lib/numberText';
import { TextArea } from '@alga-psa/ui/components/TextArea';
import { DatePicker } from '@alga-psa/ui/components/DatePicker';
import { Alert, AlertDescription } from '@alga-psa/ui/components/Alert';
import { IContractPricingSchedule } from '@alga-psa/types';
import {
  createPricingSchedule,
  updatePricingSchedule,
  type PricingScheduleLineScope
} from '@alga-psa/billing/actions/contractPricingScheduleActions';
import { toCalendarDateString, toCalendarDisplayDate } from '@alga-psa/core';
import CustomSelect from '@alga-psa/ui/components/CustomSelect';
import { Form } from '@alga-psa/ui/components/Form';
import { FormField } from '@alga-psa/ui/components/FormField';
import { FormActions } from '@alga-psa/ui/components/FormActions';
import { FormRow } from '@alga-psa/ui/components/FormSection';
import { Switch } from '@alga-psa/ui/components/Switch';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { useCurrencyFormat } from '@alga-psa/ui/lib';
import {
  getErrorMessage,
  isActionMessageError,
  isActionPermissionError,
} from '@alga-psa/ui/lib/errorHandling';

/** New schedules name one line; legacy rows retain their stored scope. */
function initialScope(
  schedule: IContractPricingSchedule | null | undefined,
  eligibleLines: PricingScheduleLineScope[],
): string {
  if (schedule?.schedule_id) return schedule.contract_line_id ?? '';
  return eligibleLines.length === 1 ? eligibleLines[0].contract_line_id : '';
}

interface PricingScheduleDialogProps {
  contractId: string;
  schedule?: IContractPricingSchedule | null;
  /** Currency the owning contract is denominated in; custom_rate is stored in its minor units. */
  currencyCode?: string;
  /**
   * Fixed-fee lines a schedule rate actually reprices — the lines offered in the
   * picker and the ones a whole-contract schedule applies to. Unit-priced lines
   * are not in here: the engine prices their members from their own unit rates,
   * so a schedule would change nothing on them.
   */
  eligibleLines: PricingScheduleLineScope[];
  /** Stored binding's name, including lines no longer eligible for new schedules. */
  currentLineName?: string;
  /** Fixed lines left out because every member bills per unit. */
  unitPricedLineCount?: number;
  onClose: () => void;
  onSave: () => void;
}

export function PricingScheduleDialog({
  contractId,
  schedule,
  currencyCode,
  eligibleLines,
  currentLineName,
  unitPricedLineCount = 0,
  onClose,
  onSave
}: PricingScheduleDialogProps) {
  const { t } = useTranslation('msp/contracts');
  const { fractionDigits, money } = useCurrencyFormat();
  const rateFractionDigits = fractionDigits(currencyCode);
  const rateMinorUnitFactor = 10 ** rateFractionDigits;
  const [effectiveDate, setEffectiveDate] = useState<Date | undefined>(
    toCalendarDisplayDate(schedule?.effective_date) ?? undefined
  );
  const [endDate, setEndDate] = useState<Date | undefined>(
    toCalendarDisplayDate(schedule?.end_date) ?? undefined
  );
  const [hasEndDate, setHasEndDate] = useState(!!schedule?.end_date);
  const [useDuration, setUseDuration] = useState(!!schedule?.duration_value);
  const [durationValue, setDurationValue] = useState<string>(
    schedule?.duration_value?.toString() || ''
  );
  const [durationUnit, setDurationUnit] = useState<'days' | 'weeks' | 'months' | 'years'>(
    schedule?.duration_unit || 'months'
  );
  const [customRate, setCustomRate] = useState<string>(() =>
    schedule?.custom_rate !== undefined && schedule?.custom_rate !== null
      ? (schedule.custom_rate / rateMinorUnitFactor).toFixed(rateFractionDigits)
      : ''
  );
  // Once the user has touched the rate, no schedule re-sync may overwrite
  // what they typed.
  const userEditedRateRef = useRef(false);
  const [useDefaultRate, setUseDefaultRate] = useState(
    schedule?.custom_rate === undefined || schedule?.custom_rate === null
  );
  const [notes, setNotes] = useState(schedule?.notes || '');
  const [error, setError] = useState<string | null>(null);
  const [isSaving, setIsSaving] = useState(false);

  // A stored row opens on the scope it already has — a whole-contract row
  // provides a fallback for active fixed-fee lines and is kept as stored unless
  // the user re-scopes it.
  const [scope, setScope] = useState<string>(() => initialScope(schedule, eligibleLines));
  const activeBundleFeeLineCount = eligibleLines.filter((line) => line.is_active).length;
  const isWholeContract = Boolean(schedule?.schedule_id && !schedule.contract_line_id && !scope);
  const selectedLine = eligibleLines.find((line) => line.contract_line_id === scope) ?? null;

  useEffect(() => {
    if (schedule) {
      setEffectiveDate(toCalendarDisplayDate(schedule.effective_date) ?? undefined);
      setEndDate(toCalendarDisplayDate(schedule.end_date) ?? undefined);
      setHasEndDate(!!schedule.end_date);
      setUseDefaultRate(schedule.custom_rate === undefined || schedule.custom_rate === null);
      setNotes(schedule.notes || '');
      setScope(initialScope(schedule, eligibleLines));
      userEditedRateRef.current = false;
    }
  }, [schedule]);

  // Re-derive the rate input when the schedule changes; skip once the user
  // has typed, so a re-sync can't clobber their input.
  useEffect(() => {
    if (userEditedRateRef.current) {
      return;
    }
    setCustomRate(
      schedule?.custom_rate !== undefined && schedule?.custom_rate !== null
        ? (schedule.custom_rate / rateMinorUnitFactor).toFixed(rateFractionDigits)
        : ''
    );
  }, [schedule, rateMinorUnitFactor, rateFractionDigits]);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);

    setIsSaving(true);

    try {
      const scheduleData = {
        contract_id: contractId,
        // NULL is the whole-contract scope the engine already honours; a line id
        // reprices that line only and wins over a whole-contract schedule.
        contract_line_id: isWholeContract ? null : scope,
        // Calendar dates, never instants: effective_date/end_date are DATE
        // columns, and an instant built from a local-midnight pick lands on the
        // previous day east of UTC.
        effective_date: toCalendarDateString(effectiveDate) as string,
        end_date: !useDuration && hasEndDate && endDate ? toCalendarDateString(endDate) : null,
        duration_value: useDuration ? parseInt(durationValue) : undefined,
        duration_unit: useDuration ? durationUnit : undefined,
        // Explicit null — undefined is dropped by Knex on update, silently keeping the old rate.
        custom_rate: useDefaultRate ? null : Math.round(parseFloat(customRate) * rateMinorUnitFactor),
        notes: notes || undefined
      };

      const result = schedule?.schedule_id
        ? await updatePricingSchedule(schedule.schedule_id, scheduleData)
        : await createPricingSchedule(scheduleData);

      if (isActionMessageError(result) || isActionPermissionError(result)) {
        setError(getErrorMessage(result));
        return;
      }

      onSave();
    } catch (err) {
      console.error('Error saving pricing schedule:', err);
      setError(
        err instanceof Error
          ? err.message
          : t('pricingSchedules.dialog.errors.failedToSavePricingSchedule', {
            defaultValue: 'Failed to save pricing schedule',
          })
      );
    } finally {
      setIsSaving(false);
    }
  };

  const scopeOptions = [
    // Keep the saved binding visible without making it available for authoring.
    ...(schedule?.schedule_id && schedule.contract_line_id
      && !eligibleLines.some((line) => line.contract_line_id === schedule.contract_line_id)
      ? [{
        value: schedule.contract_line_id,
        label: currentLineName
          || t('pricingSchedules.dialog.values.unnamedLine', { defaultValue: 'Unnamed line' }),
        disabled: true,
      }]
      : []),
    ...eligibleLines.map((line) => ({
      value: line.contract_line_id,
      label: line.contract_line_name
        || t('pricingSchedules.dialog.values.unnamedLine', { defaultValue: 'Unnamed line' }),
    })),
  ];
  // With no fixed-fee line there is nothing for a new schedule's scope to apply
  // to. A row that already exists stays editable either way, so its dates can
  // still be corrected after the contract's lines changed under it.
  const canSave = eligibleLines.length > 0 || Boolean(schedule?.schedule_id);
  // The fallback rate currently in the form, so the
  // whole-contract notice can state the effect in numbers while it is picked.
  const enteredRate = !useDefaultRate && customRate.trim() !== ''
    ? Number.parseFloat(customRate)
    : Number.NaN;
  const wholeContractRate = Number.isFinite(enteredRate)
    ? money(Math.round(enteredRate * rateMinorUnitFactor), currencyCode)
    : null;

  return (
    <Dialog
      isOpen={true}
      onClose={onClose}
      title={schedule
        ? t('pricingSchedules.dialog.title.editPricingSchedule', { defaultValue: 'Edit pricing schedule' })
        : t('pricingSchedules.dialog.title.addPricingSchedule', { defaultValue: 'New pricing schedule' })}
      footer={
        !canSave ? undefined : (
          <FormActions
            id="pricing-schedule"
            cancelId="cancel-pricing-schedule-btn"
            saveId="save-pricing-schedule-btn"
            mode={schedule ? 'edit' : 'create'}
            isSaving={isSaving}
            onCancel={onClose}
            form="pricing-schedule-form"
          />
        )
      }
    >
      <Form id="pricing-schedule-form" onSubmit={handleSubmit} error={error}>

        {eligibleLines.length === 0 && (
          <Alert variant="warning">
            <AlertDescription>
              {unitPricedLineCount > 0
                ? t('pricingSchedules.dialog.notices.unitPricedExcluded', {
                  defaultValue: 'Lines that bill per unit are not listed: a pricing schedule never changes a per-unit price. Change the unit price on the line instead.',
                })
                : t('pricingSchedules.dialog.empty.noEligibleLines', {
                  defaultValue: 'This contract has no fixed-fee line, so a pricing schedule has nothing to reprice.',
                })}
            </AlertDescription>
          </Alert>
        )}

        {canSave && (
          <FormField
            label={t('pricingSchedules.dialog.fields.appliesTo', { defaultValue: 'Applies to' })}
            required
            error={!scope && !isWholeContract
              ? t('pricingSchedules.dialog.validation.scopeRequired', { defaultValue: 'Choose a fixed-fee line for this schedule' })
              : null}
          >
            <div className="space-y-head">
              <CustomSelect
                id="pricing-schedule-contract-line"
                value={scope}
                onValueChange={setScope}
                options={scopeOptions}
                placeholder={isWholeContract
                  ? t('pricingSchedules.dialog.values.wholeContract', { defaultValue: 'Whole contract' })
                  : t('pricingSchedules.dialog.fields.appliesToPlaceholder', {
                    defaultValue: 'Select a fixed-fee line',
                  })}
              />
              {isWholeContract && (
                <Alert variant="warning">
                  <AlertDescription>{wholeContractRate && activeBundleFeeLineCount > 1
                    ? t('pricingSchedules.dialog.notices.wholeContractEffect', {
                      count: activeBundleFeeLineCount,
                      amount: wholeContractRate,
                      defaultValue: 'Whole contract: fallback fee of {{amount}} per active fixed-fee line per billing period ({{count}} lines). Line-specific schedules take precedence.',
                    })
                    : t('pricingSchedules.dialog.notices.wholeContract', {
                      defaultValue: 'Whole contract: fallback schedule for active fixed-fee lines. Line-specific schedules take precedence.',
                    })}</AlertDescription>
                </Alert>
              )}
              {unitPricedLineCount > 0 && (
                <p className="text-xs text-muted-foreground">
                  {t('pricingSchedules.dialog.notices.unitPricedExcluded', {
                    defaultValue: 'Lines that bill per unit are not listed: a pricing schedule never changes a per-unit price. Change the unit price on the line instead.',
                  }) }
                </p>
              )}
            </div>
          </FormField>
        )}

        <FormField
          label={t('pricingSchedules.dialog.fields.effectiveDate', { defaultValue: 'Effective date' })}
          required
          error={!effectiveDate
            ? t('pricingSchedules.dialog.validation.effectiveDateRequired', { defaultValue: 'Effective date is required' })
            : null}
        >
          <DatePicker
            id="effective-date"
            value={effectiveDate}
            onChange={setEffectiveDate}
          />
        </FormField>

        <FormField
          layout="inline"
          label={t('pricingSchedules.dialog.fields.useDuration', { defaultValue: 'Use duration' })}
        >
          <Switch
            checked={useDuration}
            onCheckedChange={(checked) => {
              setUseDuration(checked);
              if (checked) {
                setHasEndDate(false);
                setEndDate(undefined);
              }
            }}
          />
        </FormField>

        {useDuration && (
          <FormRow>
            <FormField
              label={t('pricingSchedules.dialog.fields.duration', { defaultValue: 'Duration' })}
              required
              error={!durationValue
                ? t('pricingSchedules.dialog.validation.durationRequired', { defaultValue: 'Duration value is required when using duration' })
                : parseInt(durationValue) <= 0
                  ? t('pricingSchedules.dialog.validation.durationPositive', { defaultValue: 'Duration must be a positive number' })
                  : null}
            >
              <NumericInput
                id="duration-value"
                maxDecimals={0}
                min={1}
                value={textToNumber(durationValue)}
                onChange={(value) => setDurationValue(numberToText(value))}
              />
            </FormField>
            <FormField label={t('pricingSchedules.dialog.fields.unit', { defaultValue: 'Unit' })}>
              <CustomSelect
                id="duration-unit"
                value={durationUnit}
                onValueChange={(value) => setDurationUnit(value as 'days' | 'weeks' | 'months' | 'years')}
                options={[
                  {
                    value: 'days',
                    label: t('pricingSchedules.dialog.durationUnits.days', { defaultValue: 'Days' }),
                  },
                  {
                    value: 'weeks',
                    label: t('pricingSchedules.dialog.durationUnits.weeks', { defaultValue: 'Weeks' }),
                  },
                  {
                    value: 'months',
                    label: t('pricingSchedules.dialog.durationUnits.months', { defaultValue: 'Months' }),
                  },
                  {
                    value: 'years',
                    label: t('pricingSchedules.dialog.durationUnits.years', { defaultValue: 'Years' }),
                  }
                ]}
              />
            </FormField>
          </FormRow>
        )}

        {!useDuration && (
          <>
            <FormField
              layout="inline"
              label={t('pricingSchedules.dialog.fields.hasEndDate', { defaultValue: 'Has end date' })}
            >
              <Switch
                checked={hasEndDate}
                onCheckedChange={(checked) => {
                  setHasEndDate(checked);
                  if (!checked) {
                    setEndDate(undefined);
                  }
                }}
              />
            </FormField>

            {hasEndDate && (
              <FormField
                label={t('pricingSchedules.dialog.fields.endDate', { defaultValue: 'End date' })}
                required
                error={!endDate
                  ? t('pricingSchedules.dialog.validation.endDateRequiredWhenEnabled', {
                    defaultValue: 'End date is required when "Has end date" is enabled',
                  })
                  : effectiveDate && endDate <= effectiveDate
                    ? t('pricingSchedules.dialog.validation.endDateAfterEffectiveDate', { defaultValue: 'End date must be after effective date' })
                    : null}
              >
                <DatePicker
                  id="end-date"
                  value={endDate}
                  onChange={setEndDate}
                />
              </FormField>
            )}
          </>
        )}

        <FormField
          layout="inline"
          label={t('pricingSchedules.dialog.fields.useDefaultRate', { defaultValue: 'Use default rate' })}
        >
          <Switch
            checked={useDefaultRate}
            onCheckedChange={(checked) => {
              setUseDefaultRate(checked);
              if (checked) {
                userEditedRateRef.current = true;
                setCustomRate('');
              }
            }}
          />
        </FormField>

        {!useDefaultRate && (
          <FormField
            label={t('pricingSchedules.dialog.fields.lineFee', {
              defaultValue: 'Fee per billing period',
            })}
            required
            help={isWholeContract
              ? t('pricingSchedules.dialog.fields.lineFeeHelpWholeContract', {
                defaultValue: 'Fallback fee for each active fixed-fee line in the billing periods covered. Line-specific schedules take precedence.',
              })
              : selectedLine?.has_unit_priced_members
                ? t('pricingSchedules.dialog.fields.lineFeeHelpMixed', {
                  defaultValue: 'Replaces the bundle fee of this line in every billing period the schedule covers. Members priced per unit keep their own unit price.',
                })
                : t('pricingSchedules.dialog.fields.lineFeeHelp', {
                  defaultValue: 'What this line bills in every billing period the schedule covers, replacing its usual fee.',
                })}
            error={(!useDefaultRate && !customRate)
              ? t('pricingSchedules.dialog.validation.customRateRequired', {
                defaultValue: 'Custom rate is required when not using default rate',
              })
              : (!useDefaultRate && parseFloat(customRate) < 0)
                ? t('pricingSchedules.dialog.validation.customRatePositive', {
                  defaultValue: 'Custom rate must be a positive number',
                })
                : null}
          >
            <CurrencyInput
              id="custom-rate"
              currencyCode={currencyCode}
              min={0}
              value={textToNumber(customRate)}
              onChange={(rate) => {
                userEditedRateRef.current = true;
                setCustomRate(numberToText(rate));
              }}
            />
          </FormField>
        )}

        <FormField label={t('pricingSchedules.dialog.fields.notes', { defaultValue: 'Notes' })}>
          <TextArea
            id="notes"
            value={notes}
            onChange={(e: React.ChangeEvent<HTMLTextAreaElement>) => setNotes(e.target.value)}
            placeholder={t('pricingSchedules.dialog.fields.notesPlaceholder', {
              defaultValue: "Add notes about this pricing change (e.g., 'Annual rate increase')",
            })}
          />
        </FormField>

      </Form>
    </Dialog>
  );
}
