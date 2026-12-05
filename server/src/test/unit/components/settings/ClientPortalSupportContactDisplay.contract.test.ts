import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const settingsSource = fs.readFileSync(
  path.resolve(process.cwd(), 'src/components/settings/general/ClientPortalSettings.tsx'),
  'utf8',
);

describe('client portal support contact display choice', () => {
  it('offers a checkbox per line beside the support email and phone inputs', () => {
    for (const id of ['support-display-phone', 'support-display-email', 'support-display-address']) {
      expect(settingsSource).toContain(`id: '${id}'`);
    }
    // The two inputs and the checkboxes share one two-column row.
    expect(settingsSource).toMatch(
      /grid grid-cols-1 gap-6 sm:grid-cols-2[\s\S]*id="support-email"[\s\S]*id="support-phone"[\s\S]*SUPPORT_CONTACT_DISPLAY_LINES\.map/,
    );
    expect(settingsSource).toContain('<Checkbox');
  });

  it('starts every line unticked so no portal publishes a contact by surprise', () => {
    expect(settingsSource).toContain('useState<TenantSupportContactDisplay>(\n    SUPPORT_CONTACT_DISPLAY_NONE,\n  )');
    expect(settingsSource).toContain(
      'setSupportContactDisplay(parseSupportContactDisplay(brandingSettings.supportContactDisplay))',
    );
  });

  it('persists the choice with the rest of the branding payload', () => {
    expect(settingsSource).toContain(
      'supportContactDisplay: updates.supportContactDisplay ?? supportContactDisplay',
    );
  });

  it('keeps the display translations in every MSP locale', () => {
    const localeRoot = path.resolve(process.cwd(), 'public/locales');

    for (const locale of fs.readdirSync(localeRoot)) {
      const localeFile = path.join(localeRoot, locale, 'msp/settings.json');
      if (!fs.existsSync(localeFile)) continue;
      const branding = JSON.parse(fs.readFileSync(localeFile, 'utf8')).clientPortal.branding;
      expect(branding.fields.supportContactDisplay, locale).toBeTruthy();
      expect(branding.help.supportContactDisplay, locale).toBeTruthy();
      expect(branding.supportContactDisplay.phone, locale).toBeTruthy();
      expect(branding.supportContactDisplay.email, locale).toBeTruthy();
      expect(branding.supportContactDisplay.address, locale).toBeTruthy();
    }
  });
});
