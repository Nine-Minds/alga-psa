/**
 * Reading a designed response back.
 *
 * Each answer is described against the version that asked for it, the score and
 * the bound comment are left to their own columns, and a response from before
 * the designer has no answers at all — the rating and comment columns are then
 * the whole response, as they always were.
 */
import { describe, expect, it } from 'vitest';
import { normalizeBasicFormSchema } from '@alga-psa/forms';

import {
  collectSurveyQuestionDistributions,
  describeSurveyAnswers,
  readSurveyAnswers,
  resolveSubmittedSurveyAnswers,
} from './surveyAnswers';
import { buildDefaultSurveyFormSchema } from './surveyFormSchema';

const base = buildDefaultSurveyFormSchema({
  ratingScale: 5,
  promptText: 'How did we do?',
  commentPrompt: 'Anything else?',
  thankYouText: 'Thanks!',
});

const schema = normalizeBasicFormSchema({
  fields: [
    ...base.fields,
    {
      key: 'reason',
      type: 'select',
      label: 'What went wrong?',
      options: [
        { label: 'Too slow', value: 'slow' },
        { label: 'Not fixed', value: 'unfixed' },
      ],
    },
    { key: 'follow_up', type: 'checkbox', label: 'May we call you?' },
    { key: 'note', type: 'text', label: 'Thanks for reading' },
  ],
  settings: base.settings,
});

/** The version the author has since published, with the question reworded. */
const laterSchema = normalizeBasicFormSchema({
  fields: [
    ...base.fields,
    {
      key: 'reason',
      type: 'select',
      label: 'Where did we fall short?',
      options: [{ label: 'Took too long', value: 'slow' }],
    },
  ],
});

describe('describing a response', () => {
  it('names every extra question and leaves the score and comment to their columns', () => {
    expect(
      describeSurveyAnswers(schema, {
        rating: 2,
        comment: 'Took three days',
        reason: 'slow',
        follow_up: true,
      })
    ).toEqual([
      { key: 'reason', label: 'What went wrong?', value: 'Too slow' },
      { key: 'follow_up', label: 'May we call you?', value: 'Yes' },
    ]);
  });

  it('describes against the version answered, not the one published since', () => {
    const answered = describeSurveyAnswers(schema, { rating: 1, reason: 'slow' });
    const relabelled = describeSurveyAnswers(laterSchema, { rating: 1, reason: 'slow' });

    expect(answered[0]).toEqual({ key: 'reason', label: 'What went wrong?', value: 'Too slow' });
    expect(relabelled[0]).toEqual({
      key: 'reason',
      label: 'Where did we fall short?',
      value: 'Took too long',
    });
  });

  it('has nothing to show for a response from before the designer', () => {
    expect(describeSurveyAnswers(undefined, null)).toEqual([]);
    expect(describeSurveyAnswers(schema, null)).toEqual([]);
    // A display block holds no answer, so it is never described.
    expect(
      describeSurveyAnswers(schema, { rating: 5 }).some((answer) => answer.key === 'note')
    ).toBe(false);
  });

  it('reads the stored column whether it arrives as json or as text', () => {
    expect(readSurveyAnswers({ reason: 'slow' })).toEqual({ reason: 'slow' });
    expect(readSurveyAnswers('{"reason":"slow"}')).toEqual({ reason: 'slow' });
    expect(readSurveyAnswers('not json')).toBeNull();
    expect(readSurveyAnswers(null)).toBeNull();
  });
});

describe('answers by question', () => {
  it('counts each choice against the options its own version offered', () => {
    const distributions = collectSurveyQuestionDistributions([
      { schema, answers: { rating: 2, reason: 'slow', follow_up: true } },
      { schema, answers: { rating: 5, reason: 'unfixed', follow_up: false } },
      { schema, answers: { rating: 4, reason: 'slow' } },
      // A response from before the designer contributes nothing.
      { schema: undefined, answers: null },
    ]);

    const reason = distributions.find((question) => question.key === 'reason');
    expect(reason?.label).toBe('What went wrong?');
    expect(reason?.totalAnswers).toBe(3);
    expect(reason?.options).toEqual([
      { value: 'slow', label: 'Too slow', count: 2, percentage: 66.7 },
      { value: 'unfixed', label: 'Not fixed', count: 1, percentage: 33.3 },
    ]);

    const followUp = distributions.find((question) => question.key === 'follow_up');
    expect(followUp?.totalAnswers).toBe(2);
    expect(followUp?.options.map((option) => option.value).sort()).toEqual(['false', 'true']);

    // The score has its own distribution chart; a comment is not a choice.
    expect(distributions.map((question) => question.key).sort()).toEqual(['follow_up', 'reason']);
  });

  it('counts answers given on different versions of the same question', () => {
    const distributions = collectSurveyQuestionDistributions([
      { schema, answers: { reason: 'slow' } },
      { schema: laterSchema, answers: { reason: 'slow' } },
    ]);

    expect(distributions).toHaveLength(1);
    expect(distributions[0]?.totalAnswers).toBe(2);
    // The label is the first version seen; the option list of each version is
    // still what named its own answers.
    expect(distributions[0]?.options[0]).toEqual({
      value: 'slow',
      label: 'Too slow',
      count: 2,
      percentage: 100,
    });
  });

  it('has nothing to show when no designed answer has arrived', () => {
    expect(collectSurveyQuestionDistributions([])).toEqual([]);
    expect(collectSurveyQuestionDistributions([{ schema, answers: null }])).toEqual([]);
  });
});

describe('resolving a submission', () => {
  /** "Tell us more" only for a low score — the condition the designer offers. */
  const conditionalComment = normalizeBasicFormSchema({
    fields: [
      base.fields[0]!,
      {
        ...base.fields[1]!,
        visibleWhen: [{ source: 'rating', operator: 'at-most', value: '2' }],
      },
    ],
    settings: base.settings,
  });

  it('keeps the score and the comment the page posted outside the answers', () => {
    expect(
      resolveSubmittedSurveyAnswers(schema, { rating: 4, comment: '  Thanks  ' })
    ).toEqual({ ok: true, answers: { rating: 4, comment: 'Thanks' } });
  });

  it('records an empty answer for a comment box the form actually showed', () => {
    expect(resolveSubmittedSurveyAnswers(schema, { rating: 5 })).toEqual({
      ok: true,
      answers: { rating: 5, comment: '' },
    });
  });

  it('accepts a high score when the comment block is conditional and hidden', () => {
    expect(resolveSubmittedSurveyAnswers(conditionalComment, { rating: 5 })).toEqual({
      ok: true,
      answers: { rating: 5 },
    });
  });

  it('asks for the comment again once the condition is met', () => {
    expect(
      resolveSubmittedSurveyAnswers(conditionalComment, { rating: 1, comment: 'Too slow' })
    ).toEqual({ ok: true, answers: { rating: 1, comment: 'Too slow' } });
  });

  it('refuses a comment the form did not ask for', () => {
    expect(
      resolveSubmittedSurveyAnswers(conditionalComment, { rating: 5, comment: 'Unasked' })
    ).toEqual({ ok: false, label: 'Anything else?', rule: 'hidden-field' });
  });

  it('refuses an answer to a question the published form does not have', () => {
    expect(
      resolveSubmittedSurveyAnswers(schema, { rating: 3, answers: { nonesuch: 'x' } })
    ).toEqual({ ok: false, label: 'nonesuch', rule: 'unknown-field' });
  });

  it('keeps what the page sent when the invitation pinned no form', () => {
    expect(resolveSubmittedSurveyAnswers(undefined, { rating: 3 })).toEqual({
      ok: true,
      answers: null,
    });
  });
});
