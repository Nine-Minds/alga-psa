/**
 * Answers checked against the schema that asked for them.
 *
 * The public survey respond page is unauthenticated, so the browser's word for
 * what it validated counts for nothing: required answers, the form's own
 * conditions and the option list are all re-checked here, and an answer that
 * belongs to no element — or to one the form hid — is refused rather than
 * quietly stored.
 */
import { describe, expect, it } from 'vitest';

import { validateFormAnswers } from './formAnswers';

const schema = {
  fields: [
    { key: 'rating', type: 'rating', label: 'How did we do?', required: true, rating: { scale: 5 } },
    { key: 'comment', type: 'long-text', label: 'Anything else?' },
    {
      key: 'reason',
      type: 'select',
      label: 'What went wrong?',
      required: true,
      options: [
        { label: 'Too slow', value: 'slow' },
        { label: 'Not fixed', value: 'unfixed' },
      ],
      visibleWhen: [{ source: 'rating', operator: 'at-most', value: 2 }],
    },
    { key: 'note', type: 'text', label: 'Thanks for reading' },
  ],
};

const rules = (issues: ReturnType<typeof validateFormAnswers>['issues']) =>
  issues.map((issue) => `${issue.fieldKey}:${issue.issue.rule}`);

describe('validating submitted answers', () => {
  it('accepts a complete submission and keeps only the answers', () => {
    const result = validateFormAnswers({
      schema,
      answers: { rating: 5, comment: 'Lovely' },
    });
    expect(result.issues).toEqual([]);
    // Coerced to each type's shape, and otherwise exactly what was typed —
    // the same answers the service-request path stores.
    expect(result.answers).toEqual({ rating: 5, comment: 'Lovely' });
  });

  it('refuses a missing required answer', () => {
    expect(rules(validateFormAnswers({ schema, answers: { comment: 'no score' } }).issues)).toEqual([
      'rating:required',
    ]);
  });

  it('asks the follow-up only when the form says it is shown', () => {
    // A low score reveals the follow-up, which is then required.
    expect(rules(validateFormAnswers({ schema, answers: { rating: 1 } }).issues)).toEqual([
      'reason:required',
    ]);
    expect(
      validateFormAnswers({ schema, answers: { rating: 1, reason: 'slow' } }).issues
    ).toEqual([]);
  });

  it('refuses an answer to a question the form hid', () => {
    const result = validateFormAnswers({ schema, answers: { rating: 5, reason: 'slow' } });
    expect(rules(result.issues)).toEqual(['reason:hidden-field']);
  });

  it('refuses a choice that was never offered', () => {
    const result = validateFormAnswers({
      schema,
      answers: { rating: 1, reason: 'they-were-rude' },
    });
    expect(rules(result.issues)).toContain('reason:option');
  });

  it('refuses an answer to an element this form does not have', () => {
    const result = validateFormAnswers({ schema, answers: { rating: 5, salary: 100 } });
    expect(rules(result.issues)).toEqual(['salary:unknown-field']);
  });

  it('refuses an answer to a display block, which holds none', () => {
    const result = validateFormAnswers({ schema, answers: { rating: 5, note: 'hello' } });
    expect(rules(result.issues)).toEqual(['note:unknown-field']);
  });
});
