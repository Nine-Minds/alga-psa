/**
 * URL shape of the public, session-less survey respond page.
 *
 * Group 1 is the token (`randomBytes(32).toString('base64url')` — 43 base64url
 * characters, see issueSurveyToken). Pure, so middleware and the RSC layer can
 * share it; the locale resolver returns null for a token that does not resolve,
 * so a wider shape would only cost a lookup, never correctness.
 */
export const SURVEY_RESPOND_PAGE_PATTERN = /^\/surveys\/respond\/([A-Za-z0-9_-]{16,})$/;

/** The copy the respond page needs in the reader's language, server-embedded. */
export const SURVEY_RESPOND_NAMESPACES = ['common', 'msp/surveys'] as const;
