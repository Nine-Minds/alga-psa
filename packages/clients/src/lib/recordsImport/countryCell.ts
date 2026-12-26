import { normalizeGermanName } from '@alga-psa/core/germanColumnNames';

export type Country = { code: string; name: string };

/** German names in common use that differ from the official short names the runtime knows. */
const OTHER_GERMAN_NAMES: Record<string, string> = {
  D: 'DE',
  BRD: 'DE',
  'Bundesrepublik Deutschland': 'DE',
  A: 'AT',
  USA: 'US',
  'Vereinigte Staaten von Amerika': 'US',
  Großbritannien: 'GB',
  'Tschechische Republik': 'CZ',
  Hongkong: 'HK',
};

/** Finds the country a cell names: by its name in the list, by its ISO code, or by its German name. */
export function createCountryFinder(countries: readonly Country[]): (cell: string) => Country | undefined {
  const byCode = new Map(countries.map((country) => [country.code.toUpperCase(), country]));
  const byName = new Map(countries.map((country) => [country.name.trim().toLowerCase(), country]));
  const german = new Intl.DisplayNames(['de'], { type: 'region' });
  const byGermanName = new Map([
    ...[...byCode.keys()].filter((code) => /^[A-Z]{2}$/.test(code)).map((code) => [german.of(code) ?? code, code]),
    ...Object.entries(OTHER_GERMAN_NAMES),
  ].map(([name, code]) => [normalizeGermanName(name), byCode.get(code)]));

  return (cell) => {
    const name = cell.trim();
    return byName.get(name.toLowerCase()) ?? byCode.get(name.toUpperCase()) ?? byGermanName.get(normalizeGermanName(name));
  };
}
