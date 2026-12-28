'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { Filter } from 'lucide-react';

import type { SurveyFilterOptions } from '@alga-psa/surveys/actions/survey-actions/surveyResponseFilterActions';
import CustomSelect from '@alga-psa/ui/components/CustomSelect';
import { Button } from '@alga-psa/ui/components/Button';
import { DateRangePicker, type DateRange } from '@alga-psa/ui/components/DateRangePicker';
import { ClientPicker } from '@alga-psa/ui/components/ClientPicker';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { ListToolbarRow } from '@alga-psa/ui/components/ListToolbar';

export type ResponseFilterState = {
  templateId?: string;
  technicianId?: string;
  clientId?: string;
  dateRange?: DateRange | null;
};

type ResponseFiltersProps = {
  options: SurveyFilterOptions;
  hideDateRange?: boolean;
  initialFilters?: ResponseFilterState;
  onApply?: (filters: ResponseFilterState) => void;
  onReset?: () => void;
};

export default function ResponseFilters({ options, initialFilters, onApply, onReset, hideDateRange = false }: ResponseFiltersProps) {
  const { t } = useTranslation('msp/surveys');
  const { t: tCommon } = useTranslation('common');
  const createEmptyRange = useCallback((): DateRange => ({ from: undefined, to: undefined }), []);

  const FIELD_CLASS = 'flex flex-col gap-label min-w-[200px] shrink-0';

  const [templateId, setTemplateId] = useState<string>(initialFilters?.templateId ?? '__ALL__');
  const [technicianId, setTechnicianId] = useState<string>(initialFilters?.technicianId ?? '__ALL__');
  const [clientId, setClientId] = useState<string>(initialFilters?.clientId ?? '__ALL__');
  const [dateRange, setDateRange] = useState<DateRange>(
    initialFilters?.dateRange ?? createEmptyRange()
  );
  const [clientFilterState, setClientFilterState] = useState<'all' | 'active' | 'inactive'>('all');
  const [clientTypeFilter, setClientTypeFilter] = useState<'all' | 'company' | 'individual'>('all');
  const lastInitialFiltersRef = useRef<ResponseFilterState | undefined>(initialFilters);

  useEffect(() => {
    const prev = lastInitialFiltersRef.current;
    // Only resync local draft controls when initialFilters actually changes;
    // running this on initial mount or reference-only updates can clobber edits
    // made before passive effects flush or while filter options load.
    const unchanged =
      (prev?.templateId ?? '__ALL__') === (initialFilters?.templateId ?? '__ALL__') &&
      (prev?.technicianId ?? '__ALL__') === (initialFilters?.technicianId ?? '__ALL__') &&
      (prev?.clientId ?? '__ALL__') === (initialFilters?.clientId ?? '__ALL__') &&
      (prev?.dateRange?.from?.getTime() ?? null) === (initialFilters?.dateRange?.from?.getTime() ?? null) &&
      (prev?.dateRange?.to?.getTime() ?? null) === (initialFilters?.dateRange?.to?.getTime() ?? null);
    if (unchanged) return;

    lastInitialFiltersRef.current = initialFilters;
    setTemplateId(initialFilters?.templateId ?? '__ALL__');
    setTechnicianId(initialFilters?.technicianId ?? '__ALL__');
    setClientId(initialFilters?.clientId ?? '__ALL__');
    setDateRange(initialFilters?.dateRange ?? createEmptyRange());
  }, [createEmptyRange, initialFilters]);

  // A linked selection can outlive a picker option (for example a retired template).
  // Keep its ID visible until reset, rather than displaying "All" for scoped data.
  const withSelection = (choices: SurveyFilterOptions['templates'], selected: string) =>
    selected !== '__ALL__' && !choices.some(option => option.value === selected)
      ? [...choices, { value: selected, label: selected }]
      : choices;

  const handleApply = () => {
    onApply?.({
      templateId: templateId === '__ALL__' ? undefined : templateId,
      technicianId: technicianId === '__ALL__' ? undefined : technicianId,
      clientId: clientId === '__ALL__' ? undefined : clientId,
      dateRange,
    });
  };

  const handleReset = () => {
    setTemplateId('__ALL__');
    setTechnicianId('__ALL__');
    setClientId('__ALL__');
    setDateRange(createEmptyRange());
    setClientFilterState('all');
    setClientTypeFilter('all');
    onReset?.();
  };

  return (
    <ListToolbarRow className="items-end">
      <div className={`${FIELD_CLASS} max-w-xs`}>
        <span className="text-sm font-medium text-gray-700">
          {t('responses.filters.labels.template', { defaultValue: 'Template' })}
        </span>
        <CustomSelect
          id="survey-response-template-filter"
          options={[{ value: '__ALL__', label: t('responses.filters.placeholders.allTemplates', { defaultValue: 'All templates' }) }, ...withSelection(options.templates, templateId)]}
          value={templateId}
          onValueChange={setTemplateId}
          placeholder={t('responses.filters.placeholders.allTemplates', { defaultValue: 'All templates' })}
        />
      </div>
      <div className={`${FIELD_CLASS} max-w-xs`}>
        <span className="text-sm font-medium text-gray-700">
          {t('responses.filters.labels.technician', { defaultValue: 'Technician' })}
        </span>
        <CustomSelect
          id="survey-response-technician-filter"
          options={[{ value: '__ALL__', label: t('responses.filters.placeholders.allTechnicians', { defaultValue: 'All technicians' }) }, ...withSelection(options.technicians, technicianId)]}
          value={technicianId}
          onValueChange={setTechnicianId}
          placeholder={t('responses.filters.placeholders.allTechnicians', { defaultValue: 'All technicians' })}
        />
      </div>
      <div className={`${FIELD_CLASS} max-w-xs`}>
        <span className="text-sm font-medium text-gray-700">
          {t('responses.filters.labels.client', { defaultValue: 'Client' })}
        </span>
        <ClientPicker
          id="survey-response-client-picker"
          selectedClientId={clientId === '__ALL__' ? null : clientId}
          onSelect={(selected) => setClientId(selected ?? '__ALL__')}
          filterState={clientFilterState}
          onFilterStateChange={setClientFilterState}
          clientTypeFilter={clientTypeFilter}
          onClientTypeFilterChange={setClientTypeFilter}
          fitContent
          placeholder={t('responses.filters.placeholders.allClients', { defaultValue: 'All clients' })}
        />
      </div>
      {!hideDateRange ? <div className={`${FIELD_CLASS} min-w-[250px]`}>
        <span className="text-sm font-medium text-gray-700">
          {t('responses.filters.labels.dateRange', { defaultValue: 'Date range' })}
        </span>
        <DateRangePicker id="survey-response-date-range" value={dateRange} onChange={setDateRange} />
      </div> : null}
      <div className="flex items-center gap-toolbar flex-shrink-0 ml-auto">
        <Button id="survey-response-reset-filters" variant="outline" onClick={handleReset}>
          {tCommon('actions.reset', { defaultValue: 'Reset' })}
        </Button>
        <Button id="survey-response-apply-filters" onClick={handleApply}>
          <Filter className="mr-2 h-4 w-4" />
          {t('responses.filters.actions.apply', { defaultValue: 'Apply' })}
        </Button>
      </div>
    </ListToolbarRow>
  );
}
