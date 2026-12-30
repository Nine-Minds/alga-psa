import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

function messages(locale: string): Map<string, string> {
  const resource = JSON.parse(readFileSync(
    new URL(`../../../../server/public/locales/${locale}/msp/billing.json`, import.meta.url), 'utf8',
  ));
  const entries = new Map<string, string>();
  function collect(node: Record<string, unknown>, prefix = '') {
    for (const [key, value] of Object.entries(node)) {
      if (typeof value === 'string') entries.set(prefix + key, value);
      else collect(value as Record<string, unknown>, `${prefix}${key}.`);
    }
  }
  collect(resource.payments.adjustments);
  return entries;
}

const placeholders = (message: string) => (message.match(/{{\s*\w+\s*}}/g) ?? []).sort();
const english = messages('en');

describe('AlgaPay adjustment messages', () => {
  it.each(['af', 'de', 'es', 'it', 'nl', 'pl', 'pt', 'sv'])('has complete translated messages and matching variables in %s', locale => {
    const translations = messages(locale);
    expect([...translations.keys()].sort()).toEqual([...english.keys()].sort());
    for (const [key, original] of english) {
      const translated = translations.get(key)!;
      expect(translated.trim(), key).not.toBe('');
      expect(placeholders(translated), key).toEqual(placeholders(original));
      if (key !== 'sourceDescription') expect(translated, key).not.toBe(original);
    }
  });
});
