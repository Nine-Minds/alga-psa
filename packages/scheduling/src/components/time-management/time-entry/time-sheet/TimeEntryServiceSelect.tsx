'use client';

import React, { useMemo } from 'react';
import SearchableSelect from '@alga-psa/ui/components/SearchableSelect';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import type { Service } from './types';

interface TimeEntryServiceSelectProps {
  id: string;
  services: Service[];
  value: string | null | undefined;
  onChange: (serviceId: string) => void;
  disabled?: boolean;
  className?: string;
}

/** The service picker of a time entry, shared by every surface that captures time. */
export function TimeEntryServiceSelect({ id, services, value, onChange, disabled, className }: TimeEntryServiceSelectProps) {
  const { t } = useTranslation('msp/time-entry');
  const options = useMemo(
    () => (services ?? []).map((service) => ({ value: service.id, label: service.name })),
    [services],
  );
  return (
    <SearchableSelect
      id={id}
      // A saved service missing from the list (e.g. no longer hourly) shows the placeholder, not its raw id.
      value={options.some((option) => option.value === value) ? (value as string) : ''}
      onChange={onChange}
      disabled={disabled}
      className={className}
      options={options}
      placeholder={t('timeEntryForm.placeholders.selectService', { defaultValue: 'Select a service' })}
      searchPlaceholder={t('timeEntryForm.placeholders.searchServices', { defaultValue: 'Search services...' })}
      emptyMessage={t('timeEntryForm.options.noServicesFound', { defaultValue: 'No services found' })}
      dropdownMode="overlay"
    />
  );
}
