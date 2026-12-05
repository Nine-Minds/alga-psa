/**
 * A rating element's labels are stored text: whatever the designer writes into
 * a blank score is what a client is later shown. So the defaults have to exist
 * in the designer's namespace, in every shipped language — reading them out of
 * the English table would put "Very Poor" inside an otherwise German form.
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

import { RATING_SCALES } from '@alga-psa/ui/form-fields';
import { normalizeRatingConfig } from '@alga-psa/forms';

import { ratingDefaultLabelFrom } from './ratingDefaultLabels';

const SHIPPED_LOCALES = ['en', 'fr', 'es', 'de', 'nl', 'it', 'pl', 'pt', 'sv'] as const;

function loadPack(locale: string): Record<string, unknown> {
  const file = path.join(
    process.cwd(),
    'public',
    'locales',
    locale,
    'msp',
    'service-requests.json'
  );
  return JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>;
}

function translatorFor(locale: string) {
  const pack = loadPack(locale);
  return (key: string, options?: Record<string, unknown>): string => {
    let node: unknown = pack;
    for (const part of key.split('.')) {
      if (!node || typeof node !== 'object') {
        node = undefined;
        break;
      }
      node = (node as Record<string, unknown>)[part];
    }
    return typeof node === 'string' ? node : String(options?.defaultValue ?? '');
  };
}

describe('rating default labels in the designer', () => {
  it.each(SHIPPED_LOCALES)('%s has wording for every score of every scale', (locale) => {
    const resolve = ratingDefaultLabelFrom(translatorFor(locale));

    for (const scale of RATING_SCALES) {
      for (let score = 1; score <= scale; score += 1) {
        expect(resolve(score, scale), `${locale} ${scale}-point score ${score}`).toBeTruthy();
      }
    }
  });

  it('fills a new rating element in the author language, not in English', () => {
    const german = normalizeRatingConfig({ scale: 5 }, ratingDefaultLabelFrom(translatorFor('de')));
    expect(german.labels?.['1']).toBe('Sehr schlecht');
    expect(german.labels?.['5']).toBe('Ausgezeichnet');

    const spanish = normalizeRatingConfig({ scale: 3 }, ratingDefaultLabelFrom(translatorFor('es')));
    expect(Object.values(spanish.labels ?? {}).join(' ')).not.toMatch(/Poor|Excellent/);
  });
});
