// @vitest-environment node

/**
 * Every refusal this action returns is localized at the render site through its
 * `messageKey`. A key with no pack entry silently falls back to the English
 * `message` on the payload, so an English reader notices nothing while all ten
 * translated locales render English. The locale parity gate compares locales to
 * each other, not code to locales, so it cannot see a key the code invented.
 */
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const REPO_ROOT = path.resolve(__dirname, '../../../..');
const LOCALES_DIR = path.join(REPO_ROOT, 'server/public/locales');
const NAMESPACE = 'features/tickets';

// i18next stores count-based keys under CLDR plural suffixes; mirror
// scripts/find-missing-i18n-keys.cjs.
const PLURAL_SUFFIXES = ['zero', 'one', 'two', 'few', 'many', 'other'];

function readPack(locale: string): Record<string, unknown> {
  return JSON.parse(fs.readFileSync(path.join(LOCALES_DIR, locale, `${NAMESPACE}.json`), 'utf8'));
}

function getLeaf(pack: Record<string, unknown>, dottedKey: string): unknown {
  return dottedKey.split('.').reduce<unknown>((node, segment) => {
    if (!node || typeof node !== 'object' || Array.isArray(node)) return undefined;
    return (node as Record<string, unknown>)[segment];
  }, pack);
}

function resolves(pack: Record<string, unknown>, dottedKey: string): boolean {
  if (typeof getLeaf(pack, dottedKey) === 'string') return true;
  return PLURAL_SUFFIXES.some((suffix) => typeof getLeaf(pack, `${dottedKey}_${suffix}`) === 'string');
}

const LOCALES = ['en', ...Object.keys(
  JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'tools/i18n/locales.registry.json'), 'utf8')),
)];

const messageKeys = [...new Set(
  [...fs.readFileSync(path.resolve(__dirname, './ticketBundleActions.ts'), 'utf8')
    .matchAll(new RegExp(`'${NAMESPACE}:([A-Za-z0-9_.]+)'`, 'g'))].map((match) => match[1]),
)];

describe('ticketBundleActions message keys', () => {
  it('returns refusals keyed to copy that every locale actually ships', () => {
    expect(messageKeys.length).toBeGreaterThan(0);
    expect(messageKeys).toContain('errors.bundle.ambiguousNumber');

    const unresolved: string[] = [];
    for (const locale of LOCALES) {
      const pack = readPack(locale);
      for (const key of messageKeys) {
        if (!resolves(pack, key)) unresolved.push(`${locale}:${key}`);
      }
    }

    expect(unresolved).toEqual([]);
  });
});
