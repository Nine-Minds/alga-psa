import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const repoRoot = path.resolve(__dirname, '../../../../../../..');
const localesDir = path.join(repoRoot, 'server/public/locales');
const LOCALES = ['de', 'en', 'es', 'fr', 'it', 'nl', 'pl', 'pt', 'sv', 'xx', 'yy'];

function readJson(file: string): any {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function get(obj: any, dottedKey: string): unknown {
  return dottedKey.split('.').reduce((acc, part) => (acc == null ? acc : acc[part]), obj);
}

const panelSource = fs.readFileSync(path.resolve(__dirname, 'YeastarIntegrationSettings.tsx'), 'utf8');
const referencedKeys = [
  ...panelSource.matchAll(/t\('(integrations\.telephony\.providers\.yeastar\.[^']+)'/g),
].map((match) => match[1]);

describe('F021 Yeastar settings i18n', () => {
  it('every yeastar.* key the panel renders exists in every locale', () => {
    expect(referencedKeys.length).toBeGreaterThan(0);
    for (const locale of LOCALES) {
      const integrations = readJson(path.join(localesDir, locale, 'msp/integrations.json'));
      for (const key of referencedKeys) {
        expect(get(integrations, key), `missing ${key} in ${locale}`).toEqual(expect.any(String));
      }
    }
  });

  it('the tier_required message exists in every locale, like the other PBX provider', () => {
    for (const locale of LOCALES) {
      const integrations = readJson(path.join(localesDir, locale, 'msp/integrations.json'));
      expect(
        get(integrations, 'integrations.telephony.providers.yeastar.tierRequired'),
        `missing tierRequired in ${locale}`,
      ).toEqual(expect.any(String));
    }
  });

  it('the dial action carries its three callLink keys in every locale', () => {
    for (const locale of LOCALES) {
      const common = readJson(path.join(localesDir, locale, 'common.json'));
      for (const key of ['callLink.yeastarCall', 'callLink.yeastarDialing', 'callLink.yeastarFailed']) {
        expect(get(common, key), `missing ${key} in ${locale}`).toEqual(expect.any(String));
      }
    }
  });
});
