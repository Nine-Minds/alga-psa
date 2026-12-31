import { Card, CardContent } from '@alga-psa/ui/components/Card';

/**
 * What a CSAT screen shows a viewer the report catalog refused.
 *
 * The survey screens are server components that read their data while rendering, so without this they would
 * answer a refused role with an error page. `message` is the catalogued, already-localised sentence the
 * action returned — why the report is not available, not just that it is not.
 */
export default function SurveyReportNoAccess({ message }: { message: string }) {
  return (
    <Card>
      <CardContent className="p-empty">
        <p id="survey-report-no-access" className="text-center text-sm text-[rgb(var(--color-text-600))]">
          {message}
        </p>
      </CardContent>
    </Card>
  );
}
