'use client';

import React from 'react';
import { Calendar as CalendarIcon, X } from 'lucide-react';
import { Button } from '@alga-psa/ui/components/Button';
import { Calendar } from '@alga-psa/ui/components/Calendar';
import CustomSelect from '@alga-psa/ui/components/CustomSelect';
import { customFilter } from '@alga-psa/ui/components/ListFilters';
import { Popover, PopoverContent, PopoverTrigger } from '@alga-psa/ui/components/Popover';
import { dateFromString, dateToString } from '@alga-psa/ui/lib/dateInput';
import { useFormatters } from '@alga-psa/ui/lib/i18n/client';
import type { TFunction } from 'i18next';
import { useTranslation } from 'react-i18next';
import { deadlineParam, NO_DEADLINE, type DeadlineType, type ProjectDeadline } from '../lib/projectListAddress';

type FormatDate = (value: Date, options?: Intl.DateTimeFormatOptions) => string;

function deadlineText(t: TFunction, { type, date, endDate }: ProjectDeadline, formatDate: FormatDate): string {
  if (!type) return '';
  const day = (value: string) => formatDate(dateFromString(value)!, { dateStyle: 'medium' });
  switch (type) {
    case 'before':
      return t('filters.deadline.beforeDate', 'Before {{date}}', { date: day(date) });
    case 'after':
      return t('filters.deadline.afterDate', 'After {{date}}', { date: day(date) });
    case 'on':
      return t('filters.deadline.onDate', 'On {{date}}', { date: day(date) });
    case 'between':
      return endDate
        ? t('filters.deadline.betweenDates', 'Between {{start}} - {{end}}', { start: day(date), end: day(endDate) })
        : t('filters.deadline.fromDate', 'From {{date}}', { date: day(date) });
  }
}

function DeadlineFilter({ id, name, value, onChange }: {
  id: string;
  name: string;
  value: ProjectDeadline;
  onChange: (value: ProjectDeadline) => void;
}) {
  const { t } = useTranslation(['features/projects', 'common']);
  const { formatDate } = useFormatters();
  // The kind can be chosen before there is a day to filter by.
  const [chosenType, setChosenType] = React.useState<DeadlineType>('before');
  const type = value.type || chosenType;
  const text = deadlineText(t, value, formatDate);
  const setDate = (date: Date | undefined) => onChange(date
    ? { type, date: dateToString(date), endDate: type === 'between' && value.endDate >= dateToString(date) ? value.endDate : '' }
    : NO_DEADLINE);

  return (
    <Popover>
      <PopoverTrigger asChild>
        <Button id={id} variant="outline" className="w-full justify-start gap-toolbar px-3" title={text ? `${name}: ${text}` : undefined}>
          <CalendarIcon className="h-4 w-4 shrink-0" />
          <span className="min-w-0 truncate">{text || name}</span>
        </Button>
      </PopoverTrigger>
      <PopoverContent align="start" className="w-auto space-y-field" aria-label={name}>
        <CustomSelect
          id={`${id}-type`}
          label={t('filters.deadline.filterTypeLabel', 'Filter type')}
          options={[
            { value: 'before', label: t('filters.deadline.before', 'Before') },
            { value: 'after', label: t('filters.deadline.after', 'After') },
            { value: 'on', label: t('filters.deadline.on', 'On') },
            { value: 'between', label: t('filters.deadline.between', 'Between') },
          ]}
          value={type}
          onValueChange={(next) => {
            setChosenType(next as DeadlineType);
            if (value.type) onChange({ ...value, type: next as DeadlineType, endDate: next === 'between' ? value.endDate : '' });
          }}
        />
        <div>
          <span className="mb-label block text-sm font-medium text-gray-700">
            {type === 'between' ? t('filters.deadline.startDate', 'Start date') : t('filters.deadline.date', 'Date')}
          </span>
          <Calendar mode="single" selected={dateFromString(value.date)} onSelect={setDate} defaultMonth={dateFromString(value.date)} />
        </div>
        {type === 'between' && (
          <div>
            <span className="mb-label block text-sm font-medium text-gray-700">{t('filters.deadline.endDate', 'End date')}</span>
            <Calendar
              mode="single"
              selected={dateFromString(value.endDate)}
              onSelect={(date: Date | undefined) => onChange({ ...value, endDate: dateToString(date) })}
              defaultMonth={dateFromString(value.endDate || value.date)}
              disabled={(date: Date) => !value.date || dateToString(date) < value.date}
            />
          </div>
        )}
        <Button id={`${id}-clear`} variant="outline" size="sm" onClick={() => onChange(NO_DEADLINE)} disabled={!value.type} className="gap-1">
          <X className="h-3 w-3" />
          {t('filters.deadline.clear', 'Clear')}
        </Button>
      </PopoverContent>
    </Popover>
  );
}

/** Before, after or on a day, or between two. Applies with the day that is chosen. */
export function deadlineFilter<const K extends string>({ key, name, t }: { key: K; name: string; t: TFunction }) {
  return customFilter<K, ProjectDeadline>({
    ...deadlineParam,
    key,
    name,
    defaultValue: NO_DEADLINE,
    valueText: (value, { formatDate }) => deadlineText(t, value, formatDate),
    texts: [name, '0000000 00 000 0000'],
    render: (control) => <DeadlineFilter {...control} />,
  });
}
