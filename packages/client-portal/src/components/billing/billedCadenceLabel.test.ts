// The cadence a customer is told they are billed on, in their language.
//
// The billing cards read `features/billing`. Its legacy `frequency.*` group has
// monthly, quarterly, annual, weekly and biweekly only, so once a client-cadence
// line reports the client's cycle a bi-weekly, semi-annual or annual client was
// shown the raw English token. These cases resolve against the REAL locale
// files, so a key that is missing from the group being read fails here.

import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

import { formatBilledCadence } from './billedCadenceLabel';

const LOCALES_DIR = path.resolve(__dirname, '../../../../../server/public/locales');

function translatorFor(locale: string) {
  const resources = JSON.parse(
    fs.readFileSync(path.join(LOCALES_DIR, locale, 'features/billing.json'), 'utf8'),
  ) as Record<string, unknown>;
  return (key: string, options: { defaultValue: string }) => {
    let node: unknown = resources;
    for (const segment of key.split('.')) {
      if (typeof node !== 'object' || node === null) return options.defaultValue;
      node = (node as Record<string, unknown>)[segment];
    }
    return typeof node === 'string' ? node : options.defaultValue;
  };
}

describe('formatBilledCadence', () => {
  it.each([
    ['monthly', 'Monatlich'],
    ['quarterly', 'Vierteljährlich'],
    ['weekly', 'Wöchentlich'],
    // The three a client cycle can take that the legacy group never carried.
    ['bi-weekly', 'Zweiwöchentlich'],
    ['semi-annually', 'Halbjährlich'],
    ['annually', 'Jährlich'],
  ])('names the %s cadence in German', (cadence, expected) => {
    expect(formatBilledCadence(translatorFor('de'), cadence)).toBe(expected);
  });

  it('keeps the English names English', () => {
    const t = translatorFor('en');
    expect(formatBilledCadence(t, 'bi-weekly')).toBe('Bi-Weekly');
    expect(formatBilledCadence(t, 'annually')).toBe('Annually');
  });

  it('falls back to a readable label for a cadence no locale carries', () => {
    expect(formatBilledCadence(translatorFor('de'), 'bi-monthly')).toBe('Bi-Monthly');
  });
});
