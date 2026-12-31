// @vitest-environment jsdom
/**
 * The public respond page renders the designed form and nothing else: the
 * author's own questions, in their order, with their colours — and a rating
 * clicked in the invitation email only pre-selected, with the page saying in
 * so many words that it has not been sent yet.
 */
import React from 'react';
import '@testing-library/jest-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

import {
  resolveSurveyFormPlaceholders,
  surveyPlaceholderValues,
} from '@alga-psa/surveys/lib/surveyFormPlaceholders';
import { buildDefaultSurveyFormSchema } from '@alga-psa/surveys/lib/surveyFormSchema';
import { normalizeBasicFormSchema } from '@alga-psa/forms';

const submit = vi.hoisted(() => ({ fn: vi.fn().mockResolvedValue({ responseId: 'response-1' }) }));

vi.mock('@alga-psa/surveys/actions/surveyResponseActions', () => ({
  submitSurveyResponse: submit.fn,
}));

vi.mock('@alga-psa/ui/lib/i18n/client', () => ({
  useTranslation: () => ({
    t: (_key: string, options?: Record<string, unknown>) =>
      typeof options?.defaultValue === 'string'
        ? options.defaultValue.replace(/\{\{\s*(\w+)\s*\}\}/g, (match, name: string) =>
            options[name] !== undefined ? String(options[name]) : match
          )
        : _key,
  }),
  useFormatters: () => ({ formatDate: (date: string) => date }),
}));

import { SurveyFormResponse } from './SurveyFormResponse';

afterEach(() => {
  cleanup();
  submit.fn.mockClear();
});

const schema = normalizeBasicFormSchema(
  buildDefaultSurveyFormSchema({
    ratingType: 'emojis',
    ratingScale: 5,
    ratingLabels: { '1': 'Awful', '5': 'Outstanding' },
    promptText: 'How did we do?',
    commentPrompt: 'What could we have done better?',
    thankYouText: 'Much obliged.',
  })
);

describe('the designed respond page', () => {
  it('asks the author’s own questions', () => {
    render(<SurveyFormResponse token="token" schema={schema} />);

    expect(screen.getByText(/How did we do\?/)).toBeInTheDocument();
    expect(screen.getByText('What could we have done better?')).toBeInTheDocument();
    // No chrome of its own: no tenant name row, no card title the page invented.
    expect(screen.queryByText('How was your experience?')).toBeNull();
  });

  it('pre-selects a rating from the email and says it is not sent yet', () => {
    render(<SurveyFormResponse token="token" schema={schema} initialRating={2} />);

    const notice = document.getElementById('survey-response-prefill-notice');
    expect(notice).not.toBeNull();
    expect(notice!.textContent).toContain('It is not sent yet');
    expect(notice!.textContent).toContain('Submit feedback');
    // Nothing has been recorded by arriving with ?rating=2.
    expect(submit.fn).not.toHaveBeenCalled();
  });

  it('ignores a rating outside the pinned scale', () => {
    render(<SurveyFormResponse token="token" schema={schema} initialRating={9} />);
    expect(document.getElementById('survey-response-prefill-notice')).toBeNull();
  });

  it('sends the prefilled score and the comment only when Submit is pressed', async () => {
    const user = userEvent.setup();
    render(<SurveyFormResponse token="token" schema={schema} initialRating={4} />);

    const comment = document.getElementById('survey-response-field-comment') as HTMLTextAreaElement;
    await user.type(comment, 'The visit went well');
    expect(submit.fn).not.toHaveBeenCalled();

    await user.click(screen.getByRole('button', { name: 'Submit feedback' }));

    expect(submit.fn).toHaveBeenCalledWith({
      token: 'token',
      rating: 4,
      comment: 'The visit went well',
      answers: { rating: 4, comment: 'The visit went well' },
    });
    expect(screen.getByText('Much obliged.')).toBeInTheDocument();
  });

  it('wears the form’s own colours', () => {
    render(
      <SurveyFormResponse
        token="token"
        schema={{ ...schema, settings: { ...schema.settings, appearance: { accent: '#0b4f9c' } } }}
      />
    );

    const button = document.getElementById('survey-response-submit') as HTMLButtonElement;
    expect(button.style.backgroundColor).toBe('rgb(11, 79, 156)');
  });
});

describe('placeholders in a display block', () => {
  const values = surveyPlaceholderValues({
    number: 'T-123',
    title: 'Printer <b>down</b>',
    clientName: 'Wonderland Ltd',
    contactName: 'Alice',
    technicianName: 'The Mad Hatter',
  });

  it('fills what the author wrote and drops nothing else', () => {
    const designed = normalizeBasicFormSchema({
      fields: [
        {
          key: 'intro',
          type: 'text',
          label: 'About ticket {{ticket_number}}',
          helpText: 'Hi {{contact_name}}, {{technician_name}} closed “{{ticket_subject}}”.',
        },
        ...schema.fields,
      ],
    });

    const resolved = resolveSurveyFormPlaceholders(designed, values);
    expect(resolved.fields[0]?.label).toBe('About ticket T-123');
    expect(resolved.fields[0]?.helpText).toBe(
      'Hi Alice, The Mad Hatter closed “Printer <b>down</b>”.'
    );
    // An unknown placeholder keeps its braces rather than silently vanishing.
    expect(
      resolveSurveyFormPlaceholders(
        normalizeBasicFormSchema({
          fields: [{ key: 'intro', type: 'text', label: 'Due {{secret_field}}' }],
        }),
        values
      ).fields[0]?.label
    ).toBe('Due {{secret_field}}');
  });

  it('prints an angle-bracketed subject as text, never as markup (A8)', () => {
    const designed = normalizeBasicFormSchema({
      fields: [
        { key: 'intro', type: 'text', label: 'Ticket {{ticket_subject}}' },
        ...schema.fields,
      ],
    });

    render(
      <SurveyFormResponse
        token="token"
        schema={resolveSurveyFormPlaceholders(designed, values)}
      />
    );

    expect(screen.getByText('Ticket Printer <b>down</b>')).toBeInTheDocument();
    expect(document.querySelector('#survey-response-form b')).toBeNull();
  });
});
