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
  normalizeBasicFormSchema,
  normalizeRatingConfig,
  type BasicFormField,
  type BasicFormSchema,
  type RatingDefaultLabelResolver,
} from '@alga-psa/forms';

export const SURVEY_RATING_TYPE = 'rating';

/** The default form's element keys. The comment one is also what the column binds to. */
export const SURVEY_RATING_ELEMENT_KEY = 'rating';
export const SURVEY_COMMENT_ELEMENT_KEY = 'comment';

/**
 * Which response column an answer also lands in. Only two answers have a column
 * of their own — the score and the comment — and both existed long before the
 * form did, so every reader of `survey_responses.rating` / `.comment` keeps
 * working whatever else the author adds.
 */
export const SURVEY_RESPONSE_COLUMN_BINDING = 'surveyResponseColumn';

export type SurveyFormIssue =
  | { code: 'rating-missing' }
  | { code: 'rating-duplicated'; keys: string[] }
  | { code: 'rating-optional'; key: string }
  | { code: 'rating-conditional'; key: string }
  | { code: 'unsupported-type'; key: string; type: string }
  | { code: 'unsupported-option-source'; key: string };

/**
 * Element types a public, unauthenticated respond page cannot serve: an upload
 * needs a signed-in requester and storage of its own, and options drawn from
 * the tenant's data need a session to read them.
 */
// An Equipment field offers the requester's client's assets; a survey has no such requester.
export const SURVEY_UNSUPPORTED_TYPES: readonly string[] = ['file-upload', 'equipment'];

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
  for (const element of schema.fields) {
    if (SURVEY_UNSUPPORTED_TYPES.includes(element.type)) {
      issues.push({ code: 'unsupported-type', key: element.key, type: element.type });
    }
    if (element.optionSource && Object.keys(element.optionSource).length > 0) {
      issues.push({ code: 'unsupported-option-source', key: element.key });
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

/**
 * The published form with its score wording in the reader's language.
 *
 * Only wording that is still ours gets replaced: a label the author typed is
 * their text and stands (`isStockRatingLabel`). Used where a client reads the
 * form — the respond page — so a tenant that never worded its scores does not
 * show "Very Poor / Average" inside an otherwise translated page.
 */
export function localizeSurveyRatingLabels(
  schema: BasicFormSchema,
  defaultLabel: RatingDefaultLabelResolver,
): BasicFormSchema {
  const fields = schema.fields.map((field) =>
    field.type === SURVEY_RATING_TYPE
      ? { ...field, rating: normalizeRatingConfig(field.rating, defaultLabel) }
      : field,
  );
  return schema.settings ? { fields, settings: schema.settings } : { fields };
}

/** The element whose answer also lands in `survey_responses.comment`, if the author kept one. */
export function getSurveyCommentElement(
  fields: ReadonlyArray<BasicFormField>,
): BasicFormField | null {
  return (
    fields.find(
      (field) =>
        (field.binding as Record<string, unknown> | undefined)?.[SURVEY_RESPONSE_COLUMN_BINDING] ===
        SURVEY_COMMENT_ELEMENT_KEY,
    ) ?? null
  );
}

export interface SurveyTemplateProjection {
  ratingType: string;
  ratingScale: number;
  ratingLabels: Record<string, string>;
  promptText: string;
  commentPrompt: string;
  thankYouText: string;
}

/**
 * The form a template has always implied: the score, then an optional comment.
 * Every existing template migrates to exactly this, and a new one starts from
 * it, so nothing about a survey's behaviour changes on the day the designer
 * arrives — the author simply gains the ability to add to it.
 */
export function buildDefaultSurveyFormSchema(
  template: Partial<SurveyTemplateProjection>,
  defaultLabel?: RatingDefaultLabelResolver,
): BasicFormSchema {
  // A score's labels are stored text the *client* later reads, so a blank one
  // is filled in the author's language, not English.
  const rating = normalizeRatingConfig(
    {
      type: template.ratingType,
      scale: template.ratingScale,
      labels: template.ratingLabels,
    },
    defaultLabel,
  );

  return {
    fields: [
      {
        key: SURVEY_RATING_ELEMENT_KEY,
        type: SURVEY_RATING_TYPE,
        label: template.promptText?.trim() || 'How would you rate your support experience?',
        helpText: null,
        required: true,
        rating,
      },
      {
        key: SURVEY_COMMENT_ELEMENT_KEY,
        type: 'long-text',
        label: template.commentPrompt?.trim() || 'Additional comments (optional)',
        helpText: null,
        required: false,
        binding: { [SURVEY_RESPONSE_COLUMN_BINDING]: SURVEY_COMMENT_ELEMENT_KEY },
      },
    ],
    settings: {
      successMessage: template.thankYouText?.trim() || 'Thank you for your feedback!',
    },
  };
}

/**
 * The template columns the form decides. They are a *projection*: the form is
 * canonical, and these are rewritten from it on publish so the invitation
 * email, the token service and the analytics keep reading the columns they
 * always read. Anything the form does not say keeps the value it had.
 */
export function projectSurveyTemplateColumns(
  schema: BasicFormSchema,
  current: SurveyTemplateProjection,
): SurveyTemplateProjection {
  const ratingElement = getSurveyRatingElement(schema.fields);
  const rating = normalizeRatingConfig(ratingElement?.rating ?? {
    type: current.ratingType,
    scale: current.ratingScale,
    labels: current.ratingLabels,
  });
  const commentElement = getSurveyCommentElement(schema.fields);
  const successMessage = schema.settings?.successMessage?.trim();

  return {
    ratingType: rating.type ?? current.ratingType,
    ratingScale: rating.scale ?? current.ratingScale,
    ratingLabels: rating.labels ?? current.ratingLabels,
    promptText: ratingElement?.label?.trim() || current.promptText,
    commentPrompt: commentElement?.label?.trim() || current.commentPrompt,
    thankYouText: successMessage || current.thankYouText,
  };
}

/**
 * The old template settings, applied to the form.
 *
 * `createSurveyTemplate` / `updateSurveyTemplate` still take a rating type, a
 * scale, labels and the three prompts — the API and any script that calls them
 * keep working — but nothing writes the projected columns directly any more:
 * the inputs change the form, and the publish projects the columns back (A2).
 */
export function applySurveyTemplateSettingsToForm(
  schema: BasicFormSchema,
  patch: Partial<SurveyTemplateProjection>,
  defaultLabel?: RatingDefaultLabelResolver,
): BasicFormSchema {
  const ratingElement = getSurveyRatingElement(schema.fields);
  const commentElement = getSurveyCommentElement(schema.fields);

  const fields = schema.fields.map((field) => {
    if (ratingElement && field === ratingElement) {
      // Moving to another scale starts the wording over, as the settings form
      // always did: "Poor" for 3 of 10 would read as the top of a 3-point
      // scale. Within one scale the stored wording stands and the patch wins.
      const scaleChanged =
        typeof patch.ratingScale === 'number' && patch.ratingScale !== field.rating?.scale;
      const next: BasicFormField = {
        ...field,
        rating: normalizeRatingConfig(
          {
            type: patch.ratingType ?? field.rating?.type,
            scale: patch.ratingScale ?? field.rating?.scale,
            labels: scaleChanged
              ? (patch.ratingLabels ?? {})
              : { ...field.rating?.labels, ...(patch.ratingLabels ?? {}) },
          },
          defaultLabel,
        ),
      };
      if (patch.promptText?.trim()) next.label = patch.promptText.trim();
      return next;
    }
    if (commentElement && field === commentElement && patch.commentPrompt?.trim()) {
      return { ...field, label: patch.commentPrompt.trim() };
    }
    return field;
  });

  const settings = patch.thankYouText?.trim()
    ? { ...schema.settings, successMessage: patch.thankYouText.trim() }
    : schema.settings;

  return settings ? { fields, settings } : { fields };
}

/** A stored schema, normalized and with the survey invariants re-applied. */
export function readSurveyFormSchema(raw: unknown): BasicFormSchema {
  return enforceSurveyRatingInvariants(normalizeBasicFormSchema(raw));
}

/**
 * What the builder host must forbid on the rating block, and allow everywhere
 * else.
 *
 * "Not deletable" is about the *obligatory* block — the first rating element in
 * form order, the one the survey cannot do without. A second one is never
 * offered (the palette drops the entry once one exists, and it cannot be
 * duplicated), but a document that somehow holds two must not trap its author:
 * the extra one stays removable, otherwise every save is refused with no way
 * back.
 */
export function surveyElementConstraints(
  element: BasicFormField,
  elements: ReadonlyArray<BasicFormField> = [element],
): {
  canDelete: boolean;
  canCondition: boolean;
  canMakeOptional: boolean;
  canDuplicate: boolean;
} {
  const isRating = element.type === SURVEY_RATING_TYPE;
  const obligatory = getSurveyRatingElement(elements);
  const isObligatory = isRating && (!obligatory || obligatory.key === element.key);
  return {
    canDelete: !isObligatory,
    canCondition: !isRating,
    canMakeOptional: !isRating,
    canDuplicate: !isRating,
  };
}

/** Whether the survey palette still offers an element type. */
export function surveyPaletteEntryAvailable(
  entryId: string,
  elements: ReadonlyArray<BasicFormField>,
): boolean {
  if (SURVEY_UNSUPPORTED_TYPES.includes(entryId)) return false;
  // The form holds exactly one score; once it is there the entry is spent.
  if (entryId === SURVEY_RATING_TYPE) return getRatingElements(elements).length === 0;
  return true;
}
