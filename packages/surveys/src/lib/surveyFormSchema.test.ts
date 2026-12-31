/**
 * The rating block is the one element of a survey form the author cannot
 * remove, hide, make optional or make conditional — and the one they can move
 * anywhere, including the bottom.
 */
import { normalizeBasicFormSchema, normalizeRatingConfig } from '@alga-psa/forms';
import { DEFAULT_RATING_LABELS } from '@alga-psa/ui/form-fields';
import { describe, expect, it } from 'vitest';

import {
  applySurveyTemplateSettingsToForm,
  buildDefaultSurveyFormSchema,
  enforceSurveyRatingInvariants,
  projectSurveyTemplateColumns,
  getSurveyRatingElement,
  localizeSurveyRatingLabels,
  surveyElementConstraints,
  surveyPaletteEntryAvailable,
  validateSurveyFormSchema,
} from './surveyFormSchema';

const rating = (overrides: Record<string, unknown> = {}) => ({
  key: 'rating',
  type: 'rating',
  label: 'How did we do?',
  required: true,
  rating: { type: 'emojis', scale: 5 },
  ...overrides,
});

const comment = { key: 'comment', type: 'long-text', label: 'Anything else?' };

const schemaOf = (fields: unknown[]) => normalizeBasicFormSchema({ fields });

describe('survey form invariants', () => {
  it('accepts exactly one required, unconditional rating block', () => {
    expect(validateSurveyFormSchema(schemaOf([rating(), comment]))).toEqual([]);
  });

  it('accepts the rating block at the bottom of the form', () => {
    const schema = schemaOf([comment, { key: 'note', type: 'text', label: 'Thanks' }, rating()]);
    expect(validateSurveyFormSchema(schema)).toEqual([]);
    expect(schema.fields.at(-1)?.key).toBe('rating');
    expect(getSurveyRatingElement(schema.fields)?.key).toBe('rating');
  });

  it('refuses a form with no rating block', () => {
    expect(validateSurveyFormSchema(schemaOf([comment]))).toEqual([{ code: 'rating-missing' }]);
    expect(getSurveyRatingElement(schemaOf([comment]).fields)).toBeNull();
  });

  it('refuses two rating blocks', () => {
    expect(
      validateSurveyFormSchema(schemaOf([rating(), rating({ key: 'rating_two' })])),
    ).toEqual([{ code: 'rating-duplicated', keys: ['rating', 'rating_two'] }]);
  });

  it('refuses an optional or conditional rating block', () => {
    expect(validateSurveyFormSchema(schemaOf([rating({ required: false })]))).toEqual([
      { code: 'rating-optional', key: 'rating' },
    ]);
    expect(
      validateSurveyFormSchema(
        schemaOf([comment, rating({ visibleWhen: [{ source: 'comment', operator: 'has-value' }] })]),
      ),
    ).toEqual([{ code: 'rating-conditional', key: 'rating' }]);
  });

  it('repairs a schema that arrived by another road, keeping the block where it sits', () => {
    const repaired = enforceSurveyRatingInvariants(
      schemaOf([
        comment,
        rating({
          required: false,
          visibleWhen: [{ source: 'comment', operator: 'has-value' }],
          rating: { type: 'nonsense', scale: 7 },
        }),
        rating({ key: 'rating_two' }),
      ]),
    );
    expect(repaired.fields.map((field) => field.key)).toEqual(['comment', 'rating']);
    const block = getSurveyRatingElement(repaired.fields)!;
    expect(block.required).toBe(true);
    expect(block.visibleWhen).toBeUndefined();
    // An unshipped scale and an unknown mark fall back rather than throwing.
    expect(block.rating).toEqual({
      type: 'emojis',
      scale: 5,
      labels: { '1': 'Very Poor', '2': 'Poor', '3': 'Average', '4': 'Good', '5': 'Excellent' },
    });
    expect(validateSurveyFormSchema(repaired)).toEqual([]);
  });

  it('pins the rating block in the builder and leaves every other element free', () => {
    const form = schemaOf([rating(), comment]);
    expect(surveyElementConstraints(form.fields[0], form.fields)).toEqual({
      canDelete: false,
      canCondition: false,
      canMakeOptional: false,
      canDuplicate: false,
    });
    expect(surveyElementConstraints(form.fields[1], form.fields)).toEqual({
      canDelete: true,
      canCondition: true,
      canMakeOptional: true,
      canDuplicate: true,
    });
  });

  it('never offers a second score, and lets a stray one be removed', () => {
    const one = schemaOf([comment, rating()]);
    expect(surveyPaletteEntryAvailable('rating', one.fields)).toBe(false);
    expect(surveyPaletteEntryAvailable('rating', schemaOf([comment]).fields)).toBe(true);
    // Never servable on a public page, whatever the form holds.
    expect(surveyPaletteEntryAvailable('file-upload', [])).toBe(false);
    expect(surveyPaletteEntryAvailable('long-text', one.fields)).toBe(true);

    // A document that somehow holds two must not trap its author: only the
    // obligatory block — the first one — is undeletable.
    const two = { fields: [...one.fields, { ...one.fields[1]!, key: 'rating_two' }] };
    expect(surveyElementConstraints(two.fields[1]!, two.fields).canDelete).toBe(false);
    expect(surveyElementConstraints(two.fields[2]!, two.fields).canDelete).toBe(true);
    expect(surveyElementConstraints(two.fields[2]!, two.fields).canDuplicate).toBe(false);
  });
});

describe('a template as a form, and back again', () => {
  const stored = {
    ratingType: 'stars',
    ratingScale: 10,
    ratingLabels: { '1': 'Hopeless', '10': 'Flawless' },
    promptText: 'How was the visit?',
    commentPrompt: 'What could we have done better?',
    thankYouText: 'Much obliged.',
  };

  it('says exactly what the template said', () => {
    const form = buildDefaultSurveyFormSchema(stored);

    expect(form.fields.map((field) => field.type)).toEqual(['rating', 'long-text']);
    expect(form.fields[0]).toMatchObject({
      key: 'rating',
      label: 'How was the visit?',
      required: true,
      rating: { type: 'stars', scale: 10 },
    });
    // A tenant's custom wording survives verbatim; the rest fills in.
    expect(form.fields[0]?.rating?.labels?.['1']).toBe('Hopeless');
    expect(form.fields[0]?.rating?.labels?.['10']).toBe('Flawless');
    expect(form.fields[0]?.rating?.labels?.['5']).toBe('Average');
    expect(form.fields[1]).toMatchObject({
      key: 'comment',
      label: 'What could we have done better?',
      required: false,
      binding: { surveyResponseColumn: 'comment' },
    });
    expect(form.settings?.successMessage).toBe('Much obliged.');
  });

  it('projects back to the same columns it came from', () => {
    const form = buildDefaultSurveyFormSchema(stored);
    expect(projectSurveyTemplateColumns(normalizeBasicFormSchema(form), stored)).toEqual({
      ratingType: 'stars',
      ratingScale: 10,
      ratingLabels: normalizeRatingConfig({ scale: 10, type: 'stars', labels: stored.ratingLabels }).labels,
      promptText: 'How was the visit?',
      commentPrompt: 'What could we have done better?',
      thankYouText: 'Much obliged.',
    });
  });

  it('keeps a column the form no longer says anything about', () => {
    const withoutComment = { fields: [buildDefaultSurveyFormSchema(stored).fields[0]!] };
    const projected = projectSurveyTemplateColumns(normalizeBasicFormSchema(withoutComment), stored);
    expect(projected.commentPrompt).toBe('What could we have done better?');
    expect(projected.thankYouText).toBe('Much obliged.');
  });

  it('takes the old template inputs through the form (A2)', () => {
    const form = buildDefaultSurveyFormSchema(stored);
    const changed = applySurveyTemplateSettingsToForm(normalizeBasicFormSchema(form), {
      ratingScale: 3,
      ratingLabels: { '2': 'Middling' },
      promptText: 'Rate the visit',
      commentPrompt: 'Anything else?',
      thankYouText: 'Thanks.',
    });

    expect(changed.fields[0]?.rating).toMatchObject({ type: 'stars', scale: 3 });
    // A new scale starts the wording over — "Poor" from the 10-point map would
    // read as the top of a 3-point one — and the patch's own labels stand.
    expect(changed.fields[0]?.rating?.labels).toEqual({
      '1': 'Poor',
      '2': 'Middling',
      '3': 'Excellent',
    });
    expect(changed.fields[0]?.label).toBe('Rate the visit');
    expect(changed.fields[1]?.label).toBe('Anything else?');
    expect(changed.settings?.successMessage).toBe('Thanks.');

    // And the projection of that form is what the columns become.
    expect(projectSurveyTemplateColumns(changed, stored)).toMatchObject({
      ratingScale: 3,
      promptText: 'Rate the visit',
      commentPrompt: 'Anything else?',
      thankYouText: 'Thanks.',
    });
  });
});

describe('score wording for the reader', () => {
  const german = (score: number, scale: number) =>
    scale === 5 ? ['Sehr schlecht', 'Schlecht', 'Durchschnittlich', 'Gut', 'Ausgezeichnet'][score - 1] : undefined;

  const stock = schemaOf([
    rating({ rating: { type: 'emojis', scale: 5, labels: { ...DEFAULT_RATING_LABELS[5] } } }),
    comment,
  ]);

  it('speaks the language of the page it is read on', () => {
    const localized = localizeSurveyRatingLabels(stock, german);
    expect(getSurveyRatingElement(localized.fields)?.rating?.labels).toEqual({
      '1': 'Sehr schlecht',
      '2': 'Schlecht',
      '3': 'Durchschnittlich',
      '4': 'Gut',
      '5': 'Ausgezeichnet',
    });
    // Only the score wording: every other element is handed back untouched.
    expect(localized.fields.map((field) => field.label)).toEqual(
      stock.fields.map((field) => field.label),
    );
  });

  it('leaves the wording the author typed alone', () => {
    const authored = schemaOf([
      rating({ rating: { type: 'emojis', scale: 5, labels: { '1': 'Katastrofal', '5': 'Fantastiskt' } } }),
    ]);
    expect(getSurveyRatingElement(localizeSurveyRatingLabels(authored, german).fields)?.rating?.labels)
      .toMatchObject({ '1': 'Katastrofal', '5': 'Fantastiskt' });
  });

  it('keeps the form\'s own settings', () => {
    const withSettings = normalizeBasicFormSchema({
      fields: stock.fields,
      settings: { successMessage: 'Danke!' },
    });
    expect(localizeSurveyRatingLabels(withSettings, german).settings?.successMessage).toBe('Danke!');
  });
});
