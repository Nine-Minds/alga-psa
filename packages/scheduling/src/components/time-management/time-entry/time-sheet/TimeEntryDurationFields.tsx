'use client';

import React from 'react';
import { NumericInput } from '@alga-psa/ui/components/NumericInput';
import { Switch } from '@alga-psa/ui/components/Switch';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';

/** Whole, non-negative number from a duration input; anything else counts as 0. */
export function parseDurationInputValue(value: string): number {
  if (value.trim() === '') return 0;

  const parsedValue = Number(value);
  if (!Number.isFinite(parsedValue) || parsedValue < 0) {
    return 0;
  }

  return Math.floor(parsedValue);
}

interface TimeEntryDurationFieldsProps {
  hoursId: string;
  minutesId: string;
  hours: number;
  minutes: number;
  onDurationChange: (type: 'hours' | 'minutes', value: string) => void;
  disabled?: boolean;
  /** Absent where the entry has no billing choice (operational mode). */
  billable?: {
    id: string;
    checked: boolean;
    disabled?: boolean;
    onCheckedChange: (checked: boolean) => void;
  };
}

/** Duration (h / m) and the Billable switch, shared by every surface that captures time. */
export function TimeEntryDurationFields({
  hoursId,
  minutesId,
  hours,
  minutes,
  onDurationChange,
  disabled,
  billable,
}: TimeEntryDurationFieldsProps) {
  const { t } = useTranslation('msp/time-entry');
  const hoursLabel = t('common.units.hoursShort', { defaultValue: 'h' });
  const minutesLabel = t('common.units.minutesShort', { defaultValue: 'm' });
  const durationLabel = t('timeEntryForm.labels.duration', { defaultValue: 'Duration' });
  return (
    <div className="flex flex-wrap items-center gap-toolbar">
      <div className="flex items-center gap-toolbar">
        <NumericInput
          id={hoursId}
          maxDecimals={0}
          min={0}
          unit={hoursLabel}
          aria-label={`${durationLabel} (${hoursLabel})`}
          value={hours}
          onChange={(value) => onDurationChange('hours', value?.toString() ?? '')}
          disabled={disabled}
          containerClassName="w-[5.5rem]"
        />
        <NumericInput
          id={minutesId}
          maxDecimals={0}
          min={0}
          max={59}
          unit={minutesLabel}
          aria-label={`${durationLabel} (${minutesLabel})`}
          value={minutes}
          onChange={(value) => onDurationChange('minutes', value?.toString() ?? '')}
          disabled={disabled}
          containerClassName="w-[4.5rem]"
        />
      </div>
      {billable && (
        <div className="inline-flex h-control items-center gap-toolbar px-fact">
          <Switch
            id={billable.id}
            checked={billable.checked}
            disabled={billable.disabled}
            onCheckedChange={billable.onCheckedChange}
            className="data-[state=checked]:bg-primary-500"
          />
          <span className="text-sm font-medium text-[rgb(var(--color-text-700))]">
            {t('timeEntryForm.labels.billable', { defaultValue: 'Billable' })}
          </span>
        </div>
      )}
    </div>
  );
}
