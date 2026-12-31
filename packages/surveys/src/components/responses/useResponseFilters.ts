'use client';

import type { SurveyFilterOptions } from '@alga-psa/surveys/actions/survey-actions/surveyResponseFilterActions';
import type { SurveyDashboardFilters } from '@alga-psa/types';
import { clientFilter, dateRangeFilter, selectFilter, type ListFilterValues } from '@alga-psa/ui/components/ListFilters';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';

/** The filters of the survey responses and of their analytics. */
export function useResponseFilters({ templates, technicians }: SurveyFilterOptions, { hideDateRange = false } = {}) {
  const { t } = useTranslation('msp/surveys');
  return [
    selectFilter({
      key: 'templateId',
      name: t('responses.filters.labels.template', { defaultValue: 'Template' }),
      all: 'all',
      // A link can name a template or a technician that is no longer offered: its ID shows then.
      optionsLoadLater: true,
      missing: (value) => value,
      options: [{ value: 'all', label: t('responses.filters.placeholders.allTemplates', { defaultValue: 'All templates' }) }, ...templates],
    }),
    selectFilter({
      key: 'technicianId',
      name: t('responses.filters.labels.technician', { defaultValue: 'Technician' }),
      all: 'all',
      optionsLoadLater: true,
      missing: (value) => value,
      options: [{ value: 'all', label: t('responses.filters.placeholders.allTechnicians', { defaultValue: 'All technicians' }) }, ...technicians],
    }),
    clientFilter({ key: 'clientId', name: t('responses.filters.labels.client', { defaultValue: 'Client' }), offers: 'all' }),
    ...(hideDateRange ? [] : [dateRangeFilter({ key: 'period', name: t('responses.filters.labels.dateRange', { defaultValue: 'Date range' }) })]),
  ];
}

export type ResponseFilterValues = ListFilterValues<ReturnType<typeof useResponseFilters>>;

export function toDashboardFilters({ templateId, technicianId, clientId, period }: ResponseFilterValues): SurveyDashboardFilters {
  return {
    ...(templateId !== 'all' ? { templateId } : {}),
    ...(technicianId !== 'all' ? { technicianId } : {}),
    ...(clientId ? { clientId } : {}),
    ...(period?.from ? { startDate: period.from } : {}),
    ...(period?.to ? { endDate: period.to } : {}),
  };
}

export function fromDashboardFilters({ templateId, technicianId, clientId, startDate, endDate }: SurveyDashboardFilters): ResponseFilterValues {
  return {
    templateId: templateId ?? 'all',
    technicianId: technicianId ?? 'all',
    clientId: clientId ?? '',
    period: { from: startDate ?? '', to: endDate ?? '' },
  };
}
