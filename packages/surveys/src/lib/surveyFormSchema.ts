/**
 * What makes a designed form a *survey* form.
 *
 * The whole response form is the author's to arrange, but the rating block is
 * the survey's reason to exist: exactly one, always asked, never conditional,
 * never hidden — and movable anywhere, including the bottom. The builder keeps
 * the author from breaking those rules; this is the check that holds even when
 * a schema arrives by another road (an import, an action, a migration).
 *
 * Pure: it reads `@alga-psa/forms` and nothing else, so the designer, the
 * publish action and the respond page can all run it.
 */
import {
  normalizeRatingConfig,
  type BasicFormField,
  type BasicFormSchema,
} from '@alga-psa/forms';

export const SURVEY_RATING_TYPE = 'rating';

export type SurveyFormIssue =
  | { code: 'rating-missing' }
  | { code: 'rating-duplicated'; keys: string[] }
  | { code: 'rating-optional'; key: string }
  | { code: 'rating-conditional'; key: string };

/** Every rating element in form order. */
export function getRatingElements(fields: ReadonlyArray<BasicFormField>): BasicFormField[] {
  return fields.filter((field) => field.type === SURVEY_RATING_TYPE);
}

/** The survey's rating block, or null when the form has none. */
export function getSurveyRatingElement(
  fields: ReadonlyArray<BasicFormField>,
): BasicFormField | null {
  return getRatingElements(fields)[0] ?? null;
}

/** The invariants, as data: the caller supplies the wording. */
export function validateSurveyFormSchema(schema: BasicFormSchema): SurveyFormIssue[] {
  const ratings = getRatingElements(schema.fields);
  if (ratings.length === 0) return [{ code: 'rating-missing' }];

  const issues: SurveyFormIssue[] = [];
  if (ratings.length > 1) {
    issues.push({ code: 'rating-duplicated', keys: ratings.map((element) => element.key) });
  }
  for (const element of ratings) {
    if (!element.required) issues.push({ code: 'rating-optional', key: element.key });
    if (element.visibleWhen && element.visibleWhen.length > 0) {
      issues.push({ code: 'rating-conditional', key: element.key });
    }
  }
  return issues;
}

/**
 * The rating block as the survey always needs it: required, unconditional and
 * with a complete configuration. Position is left exactly where it is.
 */
export function enforceSurveyRatingInvariants(schema: BasicFormSchema): BasicFormSchema {
  let seen = false;
  const fields = schema.fields.flatMap((field) => {
    if (field.type !== SURVEY_RATING_TYPE) return [field];
    // A second rating block cannot be kept: the response has one score.
    if (seen) return [];
    seen = true;
    const { visibleWhen: _conditional, ...rest } = field;
    return [{ ...rest, required: true, rating: normalizeRatingConfig(field.rating) }];
  });
  return schema.settings ? { fields, settings: schema.settings } : { fields };
}

/** What the builder host must forbid on the rating block, and allow everywhere else. */
export function surveyElementConstraints(element: BasicFormField): {
  canDelete: boolean;
  canCondition: boolean;
  canMakeOptional: boolean;
} {
  const isRating = element.type === SURVEY_RATING_TYPE;
  return { canDelete: !isRating, canCondition: !isRating, canMakeOptional: !isRating };
}
