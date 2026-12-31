import { registerRouteLocaleResolver } from '@alga-psa/ui/lib/i18n/serverOnly';
import { SURVEY_RESPOND_PAGE_PATTERN } from './surveyRespondPaths';

/**
 * Lets every server-side string on /surveys/respond/<token> follow the contact
 * the invitation was sent to: `<html lang>`, the page title, the score wording
 * the page re-words into the reader's language, and the refusals the submit
 * action returns (a server action posts to the route it was called from, so
 * `x-pathname` still matches and `getServerLocale()` asks here first).
 *
 * Idempotent. The resolver module is loaded lazily so the root layout (in every
 * route's graph) does not pull the survey actions into every route; the module
 * is a singleton, so its per-request cache() is the one the page uses.
 */
export function registerSurveyRespondRouteLocale(): void {
  registerRouteLocaleResolver(SURVEY_RESPOND_PAGE_PATTERN, async (match) => {
    const { resolveSurveyRespondRequest } = await import('./surveyRespondRequest');
    const { invitation } = await resolveSurveyRespondRequest(match[1]);
    return invitation?.recipientLocale ?? null;
  });
}
