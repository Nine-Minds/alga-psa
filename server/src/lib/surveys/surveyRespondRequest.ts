/**
 * Per-request resolution for the public survey respond page.
 *
 * Three parts of one request need the token's answer: the page, its
 * generateMetadata (the localised title) and the root layout (`<html lang>`,
 * via the route locale resolver in ./surveyRespondRouteLocale). Resolving an
 * invitation is not a pure read — it stamps `opened_at` and can publish
 * SURVEY_EXPIRED — so everything here goes through React cache(): one resolve
 * per request, no matter which of them asks first.
 */
import { cache } from 'react';
import {
  getSurveyInvitationForToken,
  type SurveyInvitationView,
} from '@alga-psa/surveys/actions/surveyResponseActions';

export type SurveyRespondRequest =
  | { invitation: SurveyInvitationView; error: null }
  | { invitation: null; error: unknown };

/**
 * The invitation behind the token, or why it cannot be answered. A refused
 * token carries no reader, so the "Survey unavailable" card keeps the request's
 * own language — there is nobody else's to speak.
 */
export const resolveSurveyRespondRequest = cache(
  async (token: string): Promise<SurveyRespondRequest> => {
    try {
      return { invitation: await getSurveyInvitationForToken(token), error: null };
    } catch (error) {
      return { invitation: null, error };
    }
  }
);
