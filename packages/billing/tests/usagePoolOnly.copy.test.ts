import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * A "pool-only" Usage member keeps the pool eligibility of the membership it
 * represents: a pool covers it only when explicitly assigned. Otherwise it bills
 * as ordinary recorded usage. Lines must not say it is covered only by a pool.
 */
const OLD_COPY: Record<string, string> = {
  en: 'Pool-only usage',
  af: 'Gebruik slegs uit die poel',
  de: 'Nutzung nur über Kontingent',
  es: 'Uso cubierto solo por el fondo',
  fr: 'Usage couvert uniquement par le forfait',
  it: 'Utilizzo coperto solo dal monte unità',
  nl: 'Gebruik alleen via bundel',
  pl: 'Użycie rozliczane tylko z puli',
  pt: 'Utilização coberta apenas pelo pacote',
  sv: 'Användning som endast täcks av potten',
};
const read = (locale: string): string =>
  JSON.parse(readFileSync(resolve(__dirname, `../../../server/public/locales/${locale}/msp/contracts.json`), 'utf8'))
    .contractLines.services.usagePoolOnly;

describe('usagePoolOnly copy', () => {
  it('says the member bills as recorded unless a pool covers it', () => {
    expect(read('en')).toBe('Usage, billed as recorded unless a pool covers it');
  });
  it.each(Object.keys(OLD_COPY))('%s no longer says the member is covered only by a pool', (locale) => {
    expect(read(locale)).not.toBe(OLD_COPY[locale]);
  });
  it.each(['xx', 'yy'])('%s pseudo-locale differs from the old pseudo copy', (locale) => {
    const text = read(locale);
    expect(text.length).toBeGreaterThan(read('en').length);
    expect(text).not.toContain('Ƥȯȯŀ-ȯƞŀẏ');
  });
});
