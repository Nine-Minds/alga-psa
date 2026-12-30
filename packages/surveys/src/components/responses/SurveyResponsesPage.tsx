import SurveyResponsesView from './SurveyResponsesView';
import { getSurveyResponsesPage } from '@alga-psa/surveys/actions/survey-actions/surveyAnalyticsActions';
import { getSurveyFilterOptions } from '@alga-psa/surveys/actions/survey-actions/surveyResponseFilterActions';
import {
  getErrorMessage,
  isActionMessageError,
  isActionPermissionError,
} from '@alga-psa/ui/lib/errorHandling';
import SurveyReportNoAccess from '../SurveyReportNoAccess';

export default async function SurveyResponsesPage() {
  const [filterOptions, initialPage] = await Promise.all([
    getSurveyFilterOptions(),
    getSurveyResponsesPage({ pageSize: 25 }),
  ]);

  // The response log is the CSAT analytics report, so the same refusal reaches here as a payload.
  if (isActionMessageError(initialPage) || isActionPermissionError(initialPage)) {
    return <SurveyReportNoAccess message={getErrorMessage(initialPage)} />;
  }

  return (
    <SurveyResponsesView filterOptions={filterOptions} initialPage={initialPage} />
  );
}
