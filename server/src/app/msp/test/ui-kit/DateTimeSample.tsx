'use client';

import React, { useState } from 'react';
import { DatePicker } from '@alga-psa/ui/components/DatePicker';
import { DateRangePicker, type DateRange } from '@alga-psa/ui/components/DateRangePicker';
import { DateTimePicker } from '@alga-psa/ui/components/DateTimePicker';
import { FormField } from '@alga-psa/ui/components/FormField';
import { MonthSelect } from '@alga-psa/ui/components/MonthSelect';
import { TimePicker } from '@alga-psa/ui/components/TimePicker';

const DAY = new Date(2026, 11, 24);
const VISIT = new Date(2026, 11, 24, 14, 35);

function DateSample({ id, label, filled, disabled, error }: SampleProps) {
  const [value, setValue] = useState<Date | undefined>(filled ? DAY : undefined);
  return (
    <FormField label={label} error={error}>
      <DatePicker id={id} value={value} onChange={setValue} clearable disabled={disabled} />
    </FormField>
  );
}

function TimeSample({ id, label, filled, disabled, error }: SampleProps) {
  const [value, setValue] = useState(filled ? '14:35' : '');
  return (
    <FormField label={label} error={error}>
      <TimePicker id={id} value={value} onChange={setValue} clearable disabled={disabled} />
    </FormField>
  );
}

function DateTimePairSample({ id, label, filled, disabled, error }: SampleProps) {
  const [value, setValue] = useState<Date | undefined>(filled ? VISIT : undefined);
  return (
    <FormField label={label} error={error}>
      <DateTimePicker id={id} value={value} onChange={setValue} clearable disabled={disabled} />
    </FormField>
  );
}

interface SampleProps {
  id: string;
  label: string;
  filled?: boolean;
  disabled?: boolean;
  error?: string;
}

const STATES: (Omit<SampleProps, 'id'> & { key: string })[] = [
  { key: 'empty', label: 'Empty' },
  { key: 'filled', label: 'Filled', filled: true },
  { key: 'disabled', label: 'Disabled', filled: true, disabled: true },
  { key: 'error', label: 'In error', error: 'Select a value.' },
];

/** The date and time family in each of its states. */
export function DateTimeSample() {
  const [range, setRange] = useState<DateRange>({ from: DAY, to: undefined });
  const [month, setMonth] = useState('2026-12');
  const [endDate, setEndDate] = useState<Date | undefined>();

  return (
    <div className="space-y-block">
      {([['date', DateSample], ['time', TimeSample], ['date-time', DateTimePairSample]] as const).map(([kind, Sample]) => (
        <div key={kind} className="grid gap-field md:grid-cols-4">
          {STATES.map(({ key, ...state }) => (
            <Sample key={key} id={`date-time-sample-${kind}-${key}`} {...state} />
          ))}
        </div>
      ))}
      <div className="grid gap-field md:grid-cols-2">
        <DateRangePicker id="date-time-sample-range" label="Range" value={range} onChange={setRange} />
        <MonthSelect id="date-time-sample-month" label="Month" value={month} onChange={setMonth} />
        <FormField label="Empty means something">
          <DatePicker id="date-time-sample-words" value={endDate} onChange={setEndDate} clearable placeholder="No end date" />
        </FormField>
      </div>
    </div>
  );
}
