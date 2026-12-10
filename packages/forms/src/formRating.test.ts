/**
 * A rating element's configuration is the one place a scale is written down:
 * the renderer draws it, the survey email draws the same marks from it, and
 * submit validation checks an answer against it. So it is always complete,
 * and a stored form with nonsense in it still renders.
 */
import { DEFAULT_RATING_LABELS, FIELD_TYPE_REGISTRY, getRatingMark } from '@alga-psa/ui/form-fields';
import { describe, expect, it } from 'vitest';

import { DEFAULT_RATING_SCALE, normalizeBasicFormSchema, normalizeRatingConfig } from './formSchema';

describe('the rating field type', () => {
  it('is an input that stores a number and draws the shared marks', () => {
    const definition = FIELD_TYPE_REGISTRY.rating;
    expect(definition.kind).toBe('input');
    expect(definition.valueShape).toBe('number');
    expect(definition.control).toBe('rating');
    // No default: a survey records what the visitor chose, never a score nobody gave.
    expect(definition.supportsDefaultValue).toBe(false);
    expect(definition.coerce('4')).toBe(4);
    expect(definition.isEmpty(undefined)).toBe(true);
    expect(definition.isEmpty(0)).toBe(false);
    expect(definition.format(3)).toBe('3');
  });

  it('completes a configuration, labels and all', () => {
    expect(normalizeRatingConfig(undefined)).toEqual({
      type: 'emojis',
      scale: DEFAULT_RATING_SCALE,
      labels: { '1': 'Very Poor', '2': 'Poor', '3': 'Average', '4': 'Good', '5': 'Excellent' },
    });
    expect(normalizeRatingConfig({ type: 'stars', scale: 3 })).toEqual({
      type: 'stars',
      scale: 3,
      labels: { '1': 'Poor', '2': 'Good', '3': 'Excellent' },
    });
  });

  it('keeps the wording the author typed and falls back for the rest', () => {
    expect(normalizeRatingConfig({ scale: 3, labels: { '2': '  Fine  ' } }).labels).toEqual({
      '1': 'Poor',
      '2': 'Fine',
      '3': 'Excellent',
    });
    // Narrowing the scale drops the wording for scores that no longer exist.
    expect(
      Object.keys(normalizeRatingConfig({ scale: 3, labels: { '9': 'Nearly perfect' } }).labels ?? {}),
    ).toEqual(['1', '2', '3']);
  });

  it('words a blank score in the author\'s language when one is offered', () => {
    const german = (score: number, scale: number) =>
      scale === 3 ? ['Schlecht', 'Gut', 'Ausgezeichnet'][score - 1] : undefined;

    // What fills a blank is stored text the client later reads, so it must not
    // be English in an otherwise German form.
    expect(normalizeRatingConfig({ scale: 3 }, german).labels).toEqual({
      '1': 'Schlecht',
      '2': 'Gut',
      '3': 'Ausgezeichnet',
    });
    // The author's own wording still wins over the default.
    expect(normalizeRatingConfig({ scale: 3, labels: { '2': 'Passabel' } }, german).labels).toMatchObject({
      '2': 'Passabel',
    });
    // A resolver with nothing to say leaves the English fallback in place.
    expect(normalizeRatingConfig({ scale: 3 }, () => '   ').labels).toEqual({
      '1': 'Poor',
      '2': 'Good',
      '3': 'Excellent',
    });
  });

  it('re-words our own English score wording, never the author\'s', () => {
    const german = (score: number, scale: number) =>
      scale === 5 ? ['Sehr schlecht', 'Schlecht', 'Durchschnittlich', 'Gut', 'Ausgezeichnet'][score - 1] : undefined;

    // What every tenant was seeded with and what the form migration carried
    // over: our English table, stored verbatim. It is printed under the tiles
    // in the invitation email now, so a reader that can word a score in the
    // recipient's language replaces it.
    expect(
      normalizeRatingConfig({ scale: 5, labels: { ...DEFAULT_RATING_LABELS[5] } }, german).labels,
    ).toEqual({
      '1': 'Sehr schlecht',
      '2': 'Schlecht',
      '3': 'Durchschnittlich',
      '4': 'Gut',
      '5': 'Ausgezeichnet',
    });
    // Wording the author typed is theirs, even next to scores they left alone.
    expect(
      normalizeRatingConfig(
        { scale: 5, labels: { ...DEFAULT_RATING_LABELS[5], '5': 'Weltklasse' } },
        german,
      ).labels,
    ).toMatchObject({ '1': 'Sehr schlecht', '5': 'Weltklasse' });
    // Our wording is only ours where it belongs: "Poor" reads as score 2 of
    // five, so an author who put it on score 4 meant it.
    expect(
      normalizeRatingConfig({ scale: 5, labels: { '4': 'Poor' } }, german).labels,
    ).toMatchObject({ '4': 'Poor' });
    // With nobody to ask, stored text is stored text.
    expect(normalizeRatingConfig({ scale: 5, labels: { ...DEFAULT_RATING_LABELS[5] } }).labels).toEqual({
      ...DEFAULT_RATING_LABELS[5],
    });
  });

  it('falls back rather than throwing on an unshipped scale or unknown mark', () => {
    expect(normalizeRatingConfig({ type: 'thumbs', scale: 7 })).toMatchObject({
      type: 'emojis',
      scale: 5,
    });
  });

  it('rides along on a normalized schema, and only on a rating element', () => {
    const schema = normalizeBasicFormSchema({
      fields: [
        { key: 'score', type: 'rating', label: 'How did we do?', rating: { type: 'stars', scale: 10 } },
        { key: 'why', type: 'long-text', label: 'Why?', rating: { scale: 3 } },
      ],
    });
    expect(schema.fields[0].rating).toMatchObject({ type: 'stars', scale: 10 });
    expect(schema.fields[1].rating).toBeUndefined();
    // The same marks the invitation email prints.
    expect(getRatingMark(4, 'stars', 10)).toBe('4 ★');
  });
});
