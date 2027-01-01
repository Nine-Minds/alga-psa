import { readdirSync, readFileSync, existsSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { RMM_GENERIC_CONNECTION_LABEL_KEY, RMM_KNOWN_CONNECTION_TYPES } from '@alga-psa/types';

// RemoteAccessButton renders connection-type labels from msp/assets via the type registry's label keys.
// Every shipped locale (including ones merged in later) must carry them, or the menu falls back to English.
const localesDir = path.resolve(__dirname, '../../../../server/public/locales');
const labelKeys = [...new Set([...RMM_KNOWN_CONNECTION_TYPES.map((t) => t.labelKey), RMM_GENERIC_CONNECTION_LABEL_KEY])];
const locales = readdirSync(localesDir, { withFileTypes: true })
  .filter((d) => d.isDirectory() && existsSync(path.join(localesDir, d.name, 'msp/assets.json')))
  .map((d) => d.name);

function lookup(obj: unknown, key: string): unknown {
  return key.split('.').reduce<unknown>((o, k) => (o && typeof o === 'object' ? (o as Record<string, unknown>)[k] : undefined), obj);
}

describe('remote access connection-type labels', () => {
  it('finds the shipped locales', () => {
    expect(locales).toContain('en');
    expect(locales.length).toBeGreaterThan(1);
  });

  it.each(locales)('locale %s defines every connection-type label key', (locale) => {
    const bundle = JSON.parse(readFileSync(path.join(localesDir, locale, 'msp/assets.json'), 'utf8'));
    const missing = labelKeys.filter((key) => {
      const value = lookup(bundle, key);
      return typeof value !== 'string' || value.trim() === '';
    });
    expect(missing).toEqual([]);
  });
});
