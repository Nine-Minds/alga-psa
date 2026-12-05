import { Metadata } from 'next';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@alga-psa/ui/components/Card';
import { SurveyResponsePage } from '@alga-psa/surveys/components/public/SurveyResponsePage';
import { getSurveyInvitationForToken } from '@alga-psa/surveys/actions/surveyResponseActions';
import {
  resolveSurveyFormPlaceholders,
  surveyPlaceholderValues,
} from '@alga-psa/surveys/lib/surveyFormPlaceholders';
import {
  getSurveyRatingElement,
  localizeSurveyRatingLabels,
} from '@alga-psa/surveys/lib/surveyFormSchema';
import { ratingDefaultLabelForLocale } from '@alga-psa/surveys/lib/ratingLabelLocale';
import { formPageStyle } from '@alga-psa/forms';
import { getServerTranslation } from '@alga-psa/ui/lib/i18n/serverOnly';

import { SurveyFormResponse } from '@/components/surveys/SurveyFormResponse';

type PageParams = {
  params: Promise<{ token: string }>;
  searchParams?: Promise<Record<string, string | string[] | undefined>>;
};

export async function generateMetadata(): Promise<Metadata> {
  const { t } = await getServerTranslation();

  return {
    title: t('surveys.response.pageTitle', 'Customer Satisfaction Survey'),
  };
}

function parseInitialRating(
  searchParams?: Record<string, string | string[] | undefined>
): number | null {
  if (!searchParams) {
    return null;
  }

  const value = searchParams.rating;
  const raw = Array.isArray(value) ? value[0] : value;
  if (!raw) {
    return null;
  }

  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) ? parsed : null;
}

export default async function Page({ params, searchParams }: PageParams) {
  const resolvedParams = await params;
  const resolvedSearchParams = searchParams ? await searchParams : undefined;
  const { token } = resolvedParams;
  const initialRating = parseInitialRating(resolvedSearchParams);
  const { t } = await getServerTranslation();

  try {
    const invitation = await getSurveyInvitationForToken(token);
    const schema = invitation.form?.schema ?? null;

    // The designed form owns the page: its own measure, its own colours, no
    // chrome of ours. Placeholders in display blocks are filled here, as plain
    // text, so a subject carrying angle brackets can never become markup (A8).
    if (schema && getSurveyRatingElement(schema.fields)) {
      // A score the author never worded still carries our English wording, so
      // it is re-worded in the language this page is answering in.
      const localized = localizeSurveyRatingLabels(
        schema,
        await ratingDefaultLabelForLocale()
      );
      const resolved = resolveSurveyFormPlaceholders(
        localized,
        surveyPlaceholderValues({
          isProject: Boolean(invitation.projectId),
          number: invitation.subject?.number ?? null,
          title: invitation.subject?.title ?? null,
          clientName: invitation.subject?.clientName ?? null,
          contactName: invitation.subject?.contactName ?? null,
          technicianName: invitation.subject?.technicianName ?? null,
        })
      );

      return (
        <div
          className="min-h-screen px-4 py-12"
          style={formPageStyle(resolved.settings?.appearance)}
        >
          <SurveyFormResponse
            token={token}
            schema={resolved}
            initialRating={initialRating ?? undefined}
          />
        </div>
      );
    }

    // No published form yet (a template that predates the designer and has
    // never been published): the original card still answers the invitation.
    return (
      <div className="min-h-screen bg-slate-50 py-12 px-4">
        <SurveyResponsePage
          token={token}
          invitation={invitation}
          initialRating={initialRating ?? undefined}
        />
      </div>
    );
  } catch (error) {
    console.error('[SurveyResponsePage] Invalid survey token', error);

    return (
      <div className="min-h-screen bg-slate-50 py-12 px-4">
        <Card className="mx-auto max-w-xl shadow-lg" id="survey-response-invalid-card">
          <CardHeader>
            <CardTitle>{t('surveys.response.invalidTitle', 'Survey unavailable')}</CardTitle>
            <CardDescription>{t('surveys.response.invalidMessage', 'This feedback link is no longer valid or has already been used.')}</CardDescription>
          </CardHeader>
          <CardContent>
            <p className="text-sm text-gray-600">
              {t('surveys.response.supportMessage', 'If you have questions, please contact your technician.')}
            </p>
          </CardContent>
        </Card>
      </div>
    );
  }
}
