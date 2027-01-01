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
      /grid grid-cols-1 gap-field sm:grid-cols-2[\s\S]*id="support-email"[\s\S]*id="support-phone"[\s\S]*SUPPORT_CONTACT_DISPLAY_LINES\.map/,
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

  it('shows the ticked lines in the dashboard preview sidebar footer', () => {
    // The preview answers "how much room does the address take?", so it has to
    // model the panel the portal renders under the nav.
    expect(settingsSource).toMatch(
      /<\/ul>[\s\S]*supportContactPreviewLines\.length > 0[\s\S]*id="dashboard-preview-support-contact"[\s\S]*<\/aside>/,
    );
    expect(settingsSource).toContain("t('clientPortal.dashboardPreview.needHelp'");
    // Typed values win per field, the rest comes from the company location the
    // server resolved, and unticked or empty lines are left out.
    expect(settingsSource).toContain("phone: supportPhone.trim() || supportContactFallback?.phone?.trim() || ''");
    expect(settingsSource).toContain("email: supportEmail.trim() || supportContactFallback?.email?.trim() || ''");
    expect(settingsSource).toContain("address: supportContactFallback?.address?.trim() || ''");
    expect(settingsSource).toContain('.filter(({ key }) => supportContactDisplay[key] && resolved[key].length > 0)');
  });

  it('reads the company fallback again after a save, so the preview is never stale', () => {
    // Mount is not the only moment the fallback can appear: the first save of a
    // tenant that never had a branding record, or an edit to that company's
    // location, has to reach the preview without a full reload.
    expect(settingsSource).toContain('setSupportContactFallback(branding?.supportContactFallback ?? null)');
    expect(settingsSource).toMatch(/await refreshBranding\(\);\s*\n\s*await refreshSupportContactFallback\(\);/);
  });

  it('keeps the display translations in every MSP locale', () => {
    const localeRoot = path.resolve(process.cwd(), 'public/locales');

    for (const locale of fs.readdirSync(localeRoot)) {
      const localeFile = path.join(localeRoot, locale, 'msp/settings.json');
      if (!fs.existsSync(localeFile)) continue;
      const clientPortal = JSON.parse(fs.readFileSync(localeFile, 'utf8')).clientPortal;
      const branding = clientPortal.branding;
      expect(branding.fields.supportContactDisplay, locale).toBeTruthy();
      expect(branding.help.supportContactDisplay, locale).toBeTruthy();
      expect(branding.supportContactDisplay.phone, locale).toBeTruthy();
      expect(branding.supportContactDisplay.email, locale).toBeTruthy();
      expect(branding.supportContactDisplay.address, locale).toBeTruthy();
      expect(clientPortal.dashboardPreview.needHelp, locale).toBeTruthy();
    }
  });
});
