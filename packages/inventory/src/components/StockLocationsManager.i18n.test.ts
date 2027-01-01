/* @vitest-environment node */

import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const repoRoot = path.resolve(__dirname, '../../../..');
const localesDir = path.join(repoRoot, 'server/public/locales');
const locales = fs
  .readdirSync(localesDir)
  .filter((dir) => fs.existsSync(path.join(localesDir, dir, 'features/inventory.json')))
  .sort();

const source = fs.readFileSync(path.resolve(__dirname, './StockLocationsManager.tsx'), 'utf8');
const stripComments = (s: string) => s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');

function extractStaticKeys(src: string): string[] {
  return [...new Set([...stripComments(src).matchAll(/\bt\(\s*(['"`])([A-Za-z0-9_.]+)\1/g)].map((m) => m[2]))];
}

function lookup(json: Record<string, unknown>, key: string): unknown {
  if (Object.prototype.hasOwnProperty.call(json, key)) return json[key];
  return key
    .split('.')
    .reduce<unknown>((cur, seg) => (cur && typeof cur === 'object' ? (cur as Record<string, unknown>)[seg] : undefined), json);
}

describe('StockLocationsManager i18n & client_site support', () => {
  const staticKeys = extractStaticKeys(source);

  it('includes locations.type.clientSite and discovers all shipped locales', () => {
    expect(staticKeys).toContain('locations.type.clientSite');
    expect(locales).toEqual(expect.arrayContaining(['en', 'de', 'es', 'fr', 'it', 'nl', 'pl', 'pt', 'sv', 'xx', 'yy']));
  });

  it.each(locales)('%s resolves every StockLocationsManager key in features/inventory.json', (locale) => {
    const pack = JSON.parse(
      fs.readFileSync(path.join(localesDir, locale, 'features/inventory.json'), 'utf8'),
    ) as Record<string, unknown>;

    const missing = staticKeys.filter((k) => {
      const value = lookup(pack, k);
      return typeof value !== 'string' || value.trim() === '';
    });
    expect(missing).toEqual([]);
  });

  it('includes client_site in LOCATION_TYPES and labels it in LOCATION_TYPE_LABELS', () => {
    const stripped = stripComments(source);
    expect(stripped).toMatch(
      /LOCATION_TYPES:\s*StockLocationType\[\]\s*=\s*\['warehouse',\s*'van',\s*'office',\s*'client_site',\s*'other'\]/,
    );
    expect(stripped).toMatch(/client_site:\s*t\(\s*['"]locations\.type\.clientSite['"]/);
  });
});

describe('Inventory creation dialog titles', () => {
  it.each(locales)('%s resolves the title in the same section as each editor', (locale) => {
    const pack = JSON.parse(fs.readFileSync(path.join(localesDir, locale, 'features/inventory.json'), 'utf8'));
    for (const [name, title] of Object.entries({
      locations: 'New location',
      purchaseOrders: 'New purchase order',
      salesOrders: 'New sales order',
      vendors: 'New vendor',
    })) {
      const translated = lookup(pack, name + '.newDialogTitle');
      expect(translated).toEqual(expect.stringMatching(/\S/));
      if (locale === 'en') expect(translated).toBe(title);
    }
  });
});
