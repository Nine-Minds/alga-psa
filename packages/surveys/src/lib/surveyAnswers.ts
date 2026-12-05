/**
 * Reading a designed response back.
 *
 * Every answer is described against the schema that asked for it — the version
 * the invitation pinned — so a later publish never relabels an answer somebody
 * already gave, and a question the author has since retired keeps showing what
 * it collected while it was live. A response from before the designer has no
 * answers at all, and its rating and comment columns say everything it said.
 *
 * Pure: the service around it does the reading, these functions do the telling.
 */
import { describeFormAnswer, type BasicFormSchema } from '@alga-psa/forms';
import type { SurveyAnswerSummary, SurveyQuestionDistribution } from '@alga-psa/types';

import {
  SURVEY_COMMENT_ELEMENT_KEY,
  SURVEY_RATING_TYPE,
  SURVEY_RESPONSE_COLUMN_BINDING,
} from './surveyFormSchema';

/** Choice questions are the ones a distribution can be counted over. */
export const SURVEY_CHOICE_QUESTION_TYPES: readonly string[] = [
  'select',
  'radio',
  'multi-select',
  'checkbox',
];

/** A stored `answers` column, however the driver handed it over. */
export function readSurveyAnswers(raw: unknown): Record<string, unknown> | null {
  if (!raw) return null;
  if (typeof raw === 'string') {
    try {
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : null;
    } catch {
      return null;
    }
  }
  return typeof raw === 'object' ? (raw as Record<string, unknown>) : null;
}

function isBoundComment(field: { binding?: Record<string, unknown> }): boolean {
  return field.binding?.[SURVEY_RESPONSE_COLUMN_BINDING] === SURVEY_COMMENT_ELEMENT_KEY;
}

/**
 * The response's answers as label/value text, in form order — only the extra
 * questions: the score and the bound comment already have a column, a row and
 * a chart of their own in every reader.
 */
export function describeSurveyAnswers(
  schema: BasicFormSchema | undefined,
  answers: Record<string, unknown> | null
): SurveyAnswerSummary[] {
  if (!schema || !answers) return [];

  const summaries: SurveyAnswerSummary[] = [];
  for (const field of schema.fields) {
    if (field.type === SURVEY_RATING_TYPE || isBoundComment(field)) continue;
    const value = describeFormAnswer(field, answers[field.key], { empty: '' });
    if (!value) continue;
    summaries.push({ key: field.key, label: field.label || field.key, value });
  }
  return summaries;
}

export interface SurveyAnsweredResponse {
  schema: BasicFormSchema | undefined;
  answers: Record<string, unknown> | null;
}

/** How each choice question was answered across the versions that were answered. */
export function collectSurveyQuestionDistributions(
  responses: ReadonlyArray<SurveyAnsweredResponse>
): SurveyQuestionDistribution[] {
  const questions = new Map<
    string,
    {
      label: string;
      type: string;
      counts: Map<string, { label: string; count: number }>;
      total: number;
    }
  >();

  for (const response of responses) {
    const { schema, answers } = response;
    if (!schema || !answers) continue;

    for (const field of schema.fields) {
      if (!SURVEY_CHOICE_QUESTION_TYPES.includes(field.type)) continue;
      const answer = answers[field.key];
      if (answer === undefined || answer === null || answer === '') continue;

      const question =
        questions.get(field.key) ??
        {
          label: field.label || field.key,
          type: field.type,
          counts: new Map<string, { label: string; count: number }>(),
          total: 0,
        };

      for (const choice of Array.isArray(answer) ? answer : [answer]) {
        const value = String(choice);
        const option = field.options?.find((candidate) => candidate.value === value);
        const entry = question.counts.get(value) ?? { label: option?.label || value, count: 0 };
        entry.count += 1;
        question.counts.set(value, entry);
        question.total += 1;
      }
      questions.set(field.key, question);
    }
  }

  return [...questions.entries()].map(([key, question]) => ({
    key,
    label: question.label,
    type: question.type,
    totalAnswers: question.total,
    options: [...question.counts.entries()]
      .map(([value, entry]) => ({
        value,
        label: entry.label,
        count: entry.count,
        percentage:
          question.total > 0 ? Math.round((entry.count / question.total) * 1000) / 10 : 0,
      }))
      .sort((first, second) => second.count - first.count || first.value.localeCompare(second.value)),
  }));
}
