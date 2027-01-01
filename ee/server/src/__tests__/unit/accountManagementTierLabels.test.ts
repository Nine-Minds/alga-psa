import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const componentSource = fs.readFileSync(
  path.resolve(__dirname, '../../components/settings/account/AccountManagement.tsx'),
  'utf8',
);

describe('AccountManagement tier feature labels', () => {
  it('maps PBX_TELEPHONY to a translation key', () => {
    expect(componentSource).toContain("[TIER_FEATURES.PBX_TELEPHONY]: 'features.pbxTelephony'");
  });

  it('resolves features.pbxTelephony to a translated string in the en locale', () => {
    const account = JSON.parse(
      fs.readFileSync(
        path.resolve(__dirname, '../../../../../server/public/locales/en/msp/account.json'),
        'utf8',
      ),
    );
    expect(typeof account.features.pbxTelephony).toBe('string');
    expect(account.features.pbxTelephony.length).toBeGreaterThan(0);
  });
});

describe('service summary account label', () => {
  it('maps the Pro service summary feature to its account translation', () => {
    expect(componentSource).toContain("[TIER_FEATURES.CLIENT_SERVICE_SUMMARY]: 'features.clientServiceSummary'");
  });
  it.each(['en', 'de', 'es', 'fr', 'it', 'nl', 'pl', 'pt', 'sv'])('has a nonempty %s label and billing pool fallback', (locale) => {
    const root = path.resolve(__dirname, '../../../../../server/public/locales', locale);
    const account = JSON.parse(fs.readFileSync(path.join(root, 'msp/account.json'), 'utf8'));
    const billing = JSON.parse(fs.readFileSync(path.join(root, 'features/billing.json'), 'utf8'));
    expect(account.features.clientServiceSummary.trim().length).toBeGreaterThan(0);
    expect(billing.bucket.pool.trim().length).toBeGreaterThan(0);
  });
});
