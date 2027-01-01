import { Metadata } from 'next';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@alga-psa/ui/components/Card';
import { SurveyResponsePage } from '@alga-psa/surveys/components/public/SurveyResponsePage';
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
import { I18nProvider } from '@alga-psa/ui/lib/i18n/client';
import { getServerTranslation } from '@alga-psa/ui/lib/i18n/serverOnly';

import { SurveyFormResponse } from '@/components/surveys/SurveyFormResponse';
import { preloadLocaleResources } from '@/lib/i18n/preloadLocaleResources';
import { SURVEY_RESPOND_NAMESPACES } from '@/lib/surveys/surveyRespondPaths';
import { resolveSurveyRespondRequest } from '@/lib/surveys/surveyRespondRequest';
import { PublicPage } from '@alga-psa/ui/components/PublicPage';

// Token-bearing, tenant-resolved-at-request-time page: never cache.
export const dynamic = 'force-dynamic';

type PageParams = {
  params: Promise<{ token: string }>;
  searchParams?: Promise<Record<string, string | string[] | undefined>>;
};

export async function generateMetadata({ params }: PageParams): Promise<Metadata> {
  // Same resolve as the page below (React cache()), so the title is in the
  // reader's language rather than the browser's.
  const { token } = await params;
  await resolveSurveyRespondRequest(token);
  const { t } = await getServerTranslation();

  return {
    title: t('surveys.response.pageTitle', 'Customer satisfaction survey'),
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
  const { invitation, error } = await resolveSurveyRespondRequest(token);

  if (!invitation) {
    console.error('[SurveyResponsePage] Invalid survey token', error);
    // No reader behind a refused token: this card keeps the request's own
    // language, which is all there is to go on.
    const { t } = await getServerTranslation();

    return (
      <PublicPage width="message" align="top" className="bg-slate-50">
        <Card className="shadow-lg" id="survey-response-invalid-card">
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
      </PublicPage>
    );
  }

  // The invitation names its reader, so the whole page — the designed form's
  // chrome included — speaks the language the email was written in. Embedded
  // off disk, so the client seeds i18next with no fetch and never flashes the
  // English defaults.
  const locale = invitation.recipientLocale;
  const resources = await preloadLocaleResources(locale, SURVEY_RESPOND_NAMESPACES).catch(
    () => undefined
  );
  const schema = invitation.form?.schema ?? null;

  // The designed form owns the page: its own measure, its own colours, no
  // chrome of ours. Placeholders in display blocks are filled here, as plain
  // text, so a subject carrying angle brackets can never become markup (A8).
  if (schema && getSurveyRatingElement(schema.fields)) {
    // A score the author never worded still carries our English wording, so
    // it is re-worded in the language this page is answering in.
    const localized = localizeSurveyRatingLabels(
      schema,
      await ratingDefaultLabelForLocale(locale)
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
        className="min-h-screen p-page-edge"
        style={formPageStyle(resolved.settings?.appearance)}
      >
        <I18nProvider
          initialLocale={locale}
          portal="client"
          namespaces={[...SURVEY_RESPOND_NAMESPACES]}
          preloadedResources={resources}
        >
          <SurveyFormResponse
            token={token}
            schema={resolved}
            initialRating={initialRating ?? undefined}
          />
        </I18nProvider>
      </div>
    );
  }

  // No published form yet (a template that predates the designer and has
  // never been published): the original card still answers the invitation.
  return (
    <PublicPage width="message" align="top" className="bg-slate-50">
      <I18nProvider
        initialLocale={locale}
        portal="client"
        namespaces={[...SURVEY_RESPOND_NAMESPACES]}
        preloadedResources={resources}
      >
        <SurveyResponsePage
          token={token}
          invitation={invitation}
          initialRating={initialRating ?? undefined}
        />
      </I18nProvider>
    </PublicPage>
  );
}
