import { describe, expect, it } from 'vitest';
import { createCountryFinder } from './countryCell';

const find = createCountryFinder([
  { code: 'DE', name: 'Germany' }, { code: 'AT', name: 'Austria' }, { code: 'CH', name: 'Switzerland' },
  { code: 'CZ', name: 'Czech Republic' }, { code: 'GB', name: 'United Kingdom' }, { code: 'US', name: 'United States' },
]);

describe('country cell of a clients import', () => {
  it.each([
    ['Germany', 'DE'], [' germany ', 'DE'], ['DE', 'DE'], ['de', 'DE'], ['Deutschland', 'DE'], ['DEUTSCHLAND', 'DE'], ['BRD', 'DE'], ['D', 'DE'],
    ['Österreich', 'AT'], ['Oesterreich', 'AT'], ['O\u0308sterreich', 'AT'], ['Schweiz', 'CH'],
    ['Tschechien', 'CZ'], ['Vereinigtes Königreich', 'GB'], ['Großbritannien', 'GB'], ['Vereinigte Staaten', 'US'], ['USA', 'US'],
  ])('reads "%s" as %s', (cell, code) => {
    expect(find(cell)?.code).toBe(code);
  });

  it('finds nothing for an unknown name, or for a country that is not in the list', () => {
    for (const cell of ['Narnia', 'Bayern', 'XX', '', 'Frankreich', 'Hongkong', '-']) expect(find(cell)).toBeUndefined();
  });
});
