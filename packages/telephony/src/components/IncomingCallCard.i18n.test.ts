import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const repoRoot = path.resolve(__dirname, '../../../..');
const localesDir = path.join(repoRoot, 'server/public/locales');
const LOCALES = ['de', 'en', 'es', 'fr', 'it', 'nl', 'pl', 'pt', 'sv', 'xx', 'yy'];

const cardSource = fs.readFileSync(path.join(__dirname, 'IncomingCallCard.tsx'), 'utf8');

/** The namespace the card actually loads — the keys must live there, nowhere else. */
const namespace = cardSource.match(/useTranslation\('([^']+)'\)/)?.[1];

const literalKeys = [...new Set([...cardSource.matchAll(/\bt\('([^']+)'/g)].map((match) => match[1]))];

/** System interaction type names seeded by migrations, slugified the way the card slugifies them. */
const SYSTEM_TYPE_KEYS = [
  'Call',
  'Email',
  'Meeting',
  'Note',
  'General',
  'Chat',
  'OnlineMeeting',
  'MarketingPostPublished',
  'MarketingEmailSent',
  'MarketingEmailOpened',
  'MarketingEmailClicked',
  'MarketingFormSubmitted',
];

function readJson(file: string): any {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function get(obj: any, dottedKey: string): unknown {
  return dottedKey.split('.').reduce((acc, part) => (acc == null ? acc : acc[part]), obj);
}

describe('IncomingCallCard i18n namespace', () => {
  it('reads a single known namespace', () => {
    expect(namespace).toBe('msp/core');
  });

  it('every literal key the card renders exists in that namespace in every locale', () => {
    expect(literalKeys.length).toBeGreaterThan(0);
    for (const locale of LOCALES) {
      const bundle = readJson(path.join(localesDir, locale, `${namespace}.json`));
      for (const key of literalKeys) {
        expect(get(bundle, key), `missing ${key} in ${locale}/${namespace}`).toEqual(expect.any(String));
      }
    }
  });

  it('the system interaction type labels live in that namespace in every locale', () => {
    for (const locale of LOCALES) {
      const bundle = readJson(path.join(localesDir, locale, `${namespace}.json`));
      for (const typeKey of SYSTEM_TYPE_KEYS) {
        expect(
          get(bundle, `telephony.incomingCall.types.${typeKey}`),
          `missing telephony.incomingCall.types.${typeKey} in ${locale}/${namespace}`,
        ).toEqual(expect.any(String));
      }
    }
  });

  it('does not duplicate the card strings into msp/integrations', () => {
    for (const locale of LOCALES) {
      const integrations = readJson(path.join(localesDir, locale, 'msp/integrations.json'));
      expect(get(integrations, 'telephony'), `stray telephony block in ${locale}/msp/integrations`).toBeUndefined();
    }
  });
});
