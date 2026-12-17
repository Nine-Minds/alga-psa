import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

// Every key TrustedGatewaySettings renders must resolve in every shipped locale.
// Locales added after the component (e.g. `af`) otherwise fall back to raw keys.
const repoRoot = path.resolve(__dirname, '../../../../..');
const componentPath = path.join(__dirname, 'TrustedGatewaySettings.tsx');
const localesDir = path.join(repoRoot, 'server/public/locales');

function referencedKeys(): string[] {
  const source = fs.readFileSync(componentPath, 'utf8');
  const keys = new Set<string>();
  for (const match of source.matchAll(/\bt\(\s*['"`]([^'"`$]+)['"`]/g)) keys.add(match[1]);
  return [...keys];
}

function lookup(obj: unknown, key: string): unknown {
  return key.split('.').reduce<unknown>(
    (node, part) => (node && typeof node === 'object' ? (node as Record<string, unknown>)[part] : undefined),
    obj,
  );
}

describe('TrustedGatewaySettings translations', () => {
  const keys = referencedKeys();
  const locales = fs
    .readdirSync(localesDir)
    .filter((entry) => fs.existsSync(path.join(localesDir, entry, 'msp/email-providers.json')));

  it('finds the component keys and the locale files', () => {
    expect(keys.length).toBeGreaterThan(10);
    expect(locales).toEqual(expect.arrayContaining(['en', 'af', 'de']));
  });

  it.each(locales)('locale %s defines every rendered key as a non-empty string', (locale) => {
    const bundle = JSON.parse(
      fs.readFileSync(path.join(localesDir, locale, 'msp/email-providers.json'), 'utf8'),
    );
    const missing = keys.filter((key) => {
      const value = lookup(bundle, key);
      return typeof value !== 'string' || value.trim() === '';
    });
    expect(missing).toEqual([]);
  });
});
