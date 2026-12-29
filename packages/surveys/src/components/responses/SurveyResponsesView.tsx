'use client';

import { useMemo, useRef, useState } from 'react';

import { ResponsesTable } from '../dashboard/ResponsesList';
import { fromDashboardFilters, toDashboardFilters, useResponseFilters } from './useResponseFilters';
import LoadingIndicator from '@alga-psa/ui/components/LoadingIndicator';
import { Alert, AlertDescription } from '@alga-psa/ui/components/Alert';
import Pagination from '@alga-psa/ui/components/Pagination';
import type { SurveyFilterOptions } from '@alga-psa/surveys/actions/survey-actions/surveyResponseFilterActions';
import type { SurveyResponsePage } from '@alga-psa/types';
import { getSurveyResponsesPage } from '@alga-psa/surveys/actions/survey-actions/surveyAnalyticsActions';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import {
  getErrorMessage,
  isActionMessageError,
  isActionPermissionError,
} from '@alga-psa/ui/lib/errorHandling';
import { ListFilterToolbar } from '@alga-psa/ui/components/ListFilterToolbar';
import { ListCard, ListCardBody, ListPage, ListToolbarSurface } from '@alga-psa/ui/components/ListToolbar';
import { useListController } from '@alga-psa/ui/hooks/useListController';

type SurveyResponsesViewProps = {
  filterOptions: SurveyFilterOptions;
  initialPage: SurveyResponsePage;
};

export default function SurveyResponsesView({ filterOptions, initialPage }: SurveyResponsesViewProps) {
  const { t } = useTranslation('msp/surveys');
  const loaded = useRef({ rows: initialPage.items, total: initialPage.totalCount });
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const itemsPerPageOptions = useMemo(
    () => [
      { value: '10', label: t('responses.page.pageSizeOptions.10', { defaultValue: '10 per page' }) },
      { value: '25', label: t('responses.page.pageSizeOptions.25', { defaultValue: '25 per page' }) },
      { value: '50', label: t('responses.page.pageSizeOptions.50', { defaultValue: '50 per page' }) },
    ],
    [t]
  );

  const { rows, total, loading, paging, ...list } = useListController({
    id: 'survey-responses',
    filters: useResponseFilters(filterOptions),
    pageSize: 25,
    initial: {
      ...loaded.current,
      query: { search: '', values: fromDashboardFilters({}), page: initialPage.page, pageSize: initialPage.pageSize },
    },
    fetch: async ({ values, page, pageSize }, { signal }) => {
      let error: string | null = null;
      try {
        const result = await getSurveyResponsesPage({ filters: toDashboardFilters(values), page, pageSize });
        // The report catalog answers a refusal as a payload; it carries its own localised sentence.
        if (isActionMessageError(result) || isActionPermissionError(result)) error = getErrorMessage(result);
        else if (!signal.aborted) loaded.current = { rows: result.items, total: result.totalCount };
      } catch (cause) {
        console.error('[SurveyResponsesView] Failed to load responses', cause);
        error = t('responses.page.error', {
          defaultValue: 'Unable to load survey responses. Please try again.',
        });
      }
      if (!signal.aborted) setErrorMessage(error);
      // After an error the last page that loaded stays, below the message.
      return loaded.current;
    },
  });

  return (
    <ListPage edge="shell">
      <ListCard>
        <ListToolbarSurface>
          <ListFilterToolbar controller={list} />
        </ListToolbarSurface>

        <ListCardBody>
          {errorMessage ? (
            <Alert variant="destructive">
              <AlertDescription>{errorMessage}</AlertDescription>
            </Alert>
          ) : null}

          <div className="relative">
            {loading && (
              <div className="absolute inset-0 z-10 flex items-center justify-center rounded-lg bg-white/70">
                <LoadingIndicator
                  layout="stacked"
                  text={t('responses.page.loading', { defaultValue: 'Refreshing responses...' })}
                />
              </div>
            )}
            <ResponsesTable responses={rows} />
          </div>

          <Pagination
            id="survey-responses-pagination"
            totalItems={total}
            itemsPerPage={paging.pageSize}
            currentPage={paging.currentPage}
            onPageChange={paging.onPageChange}
            variant="numbered"
            onItemsPerPageChange={paging.onItemsPerPageChange}
            itemsPerPageOptions={itemsPerPageOptions}
            itemLabel={t('responses.page.itemLabel', { defaultValue: 'responses' })}
          />
        </ListCardBody>
      </ListCard>
    </ListPage>
  );
}
