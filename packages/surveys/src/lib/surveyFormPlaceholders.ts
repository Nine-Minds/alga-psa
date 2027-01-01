/**
 * Placeholders in a survey form's display blocks.
 *
 * If the author wants the page to say which ticket the survey is about, they
 * write it into a text block — `{{ticket_number}}`, `{{ticket_subject}}` — so
 * it is their wording in their layout, not fixed chrome the page imposes.
 *
 * Substitution happens on the server, before the schema reaches the browser,
 * and what goes in is *plain text*: the renderer prints it as a React child,
 * so a subject containing `<b>` arrives on the page as those five characters
 * and never as markup (A8). An unknown placeholder is dropped rather than left
 * showing its braces to a client.
 *
 * Pure: no React, no DOM, no database.
 */
import type { BasicFormSchema } from '@alga-psa/forms';

export const SURVEY_PLACEHOLDER_KEYS = [
  'ticket_number',
  'ticket_subject',
  'project_number',
  'project_name',
  'client_name',
  'contact_name',
  'technician_name',
] as const;

export type SurveyPlaceholderKey = (typeof SURVEY_PLACEHOLDER_KEYS)[number];

export type SurveyPlaceholderValues = Partial<Record<SurveyPlaceholderKey, string | null>>;

const PLACEHOLDER_PATTERN = /\{\{\s*([a-z_]+)\s*\}\}/g;

/** The placeholders a survey's subject can fill. */
export function surveyPlaceholderValues(input: {
  isProject?: boolean;
  number?: string | null;
  title?: string | null;
  clientName?: string | null;
  contactName?: string | null;
  technicianName?: string | null;
}): SurveyPlaceholderValues {
  const subjectKeys = input.isProject
    ? { project_number: input.number ?? '', project_name: input.title ?? '' }
    : { ticket_number: input.number ?? '', ticket_subject: input.title ?? '' };

  return {
    ...subjectKeys,
    client_name: input.clientName ?? '',
    contact_name: input.contactName ?? '',
    technician_name: input.technicianName ?? '',
  };
}

export function resolveSurveyPlaceholders(
  text: string,
  values: SurveyPlaceholderValues
): string {
  return text.replace(PLACEHOLDER_PATTERN, (match, name: string) => {
    if (!(SURVEY_PLACEHOLDER_KEYS as readonly string[]).includes(name)) {
      return match;
    }
    return values[name as SurveyPlaceholderKey] ?? '';
  });
}

/**
 * The schema as the visitor should read it: display-block wording with its
 * placeholders filled. Inputs are left alone — a question's label is the
 * author's question, and an answer key must not depend on a ticket.
 */
export function resolveSurveyFormPlaceholders(
  schema: BasicFormSchema,
  values: SurveyPlaceholderValues
): BasicFormSchema {
  const fields = schema.fields.map((field) => {
    if (field.type !== 'section' && field.type !== 'text' && field.type !== 'callout') {
      return field;
    }
    const next = { ...field };
    if (typeof next.label === 'string') {
      next.label = resolveSurveyPlaceholders(next.label, values);
    }
    if (typeof next.helpText === 'string') {
      next.helpText = resolveSurveyPlaceholders(next.helpText, values);
    }
    return next;
  });

  const successMessage = schema.settings?.successMessage;
  const settings = successMessage
    ? { ...schema.settings, successMessage: resolveSurveyPlaceholders(successMessage, values) }
    : schema.settings;

  return settings ? { fields, settings } : { fields };
}
