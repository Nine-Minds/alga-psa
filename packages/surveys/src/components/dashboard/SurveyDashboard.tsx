import type { SurveyDashboardFilters } from '@alga-psa/types';
import SurveyDashboardView from './SurveyDashboardView';

type SurveyDashboardProps = {
  filters?: SurveyDashboardFilters;
};

/**
 * `/msp/surveys/dashboard`.
 *
 * The dashboard itself is {@link SurveyDashboardView}, a client view the reports hub mounts too, so
 * there is one composition rather than two that drift. This stays as the screen's entry point.
 */
export default function SurveyDashboard({ filters }: SurveyDashboardProps) {
  return <SurveyDashboardView filters={filters} />;
}
