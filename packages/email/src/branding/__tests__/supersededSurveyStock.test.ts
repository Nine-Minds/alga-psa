/**
 * A redesigned template must not strand the copies a tenant already has.
 *
 * Re-upsert migrations write `system_email_templates` only. A tenant who ran
 * "Apply branding" before the survey email moved onto the shared layout holds
 * a recoloured copy of the OLD stock, and against the new stock that copy
 * would read as a hand edit — `customized`, skipped by every later apply. The
 * superseded-stock list is what keeps it rebuildable, without touching a row
 * the tenant genuinely typed.
 */
import { describe, expect, it } from 'vitest';

import { applyEmailPalette } from '../applyEmailPalette';
import { classifyTenantTemplate } from '../classifyTenantTemplate';
import { planEmailBrandingApply } from '../planEmailBrandingApply';
import { resolveEmailPalette } from '../resolveEmailPalette';
import { STOCK_EMAIL_PALETTE } from '../stockPalette';
import { supersededStockRows, supersededSystemRowsFor } from '../supersededSurveyStock';
import { loadSystemTemplate } from './systemTemplateFixtures';

const TERRACOTTA = resolveEmailPalette({ primary: '#b4552f', secondary: '#3f4d8a' });

const NAME = 'SURVEY_TICKET_CLOSED';
const LANGUAGE = 'en';

const newStock = (() => {
  const template = loadSystemTemplate(NAME, LANGUAGE);
  return {
    id: 1,
    name: NAME,
    language_code: LANGUAGE,
    subject: template.subject,
    html_content: template.html,
    text_content: template.text,
  };
})();

const oldStock = supersededSystemRowsFor(NAME, LANGUAGE)[0];

/** What the tenant holds after an apply against the old stock. */
const brandedOldCopy = {
  id: 10,
  name: NAME,
  language_code: LANGUAGE,
  subject: oldStock.subject,
  html_content: applyEmailPalette(oldStock.html_content, STOCK_EMAIL_PALETTE, TERRACOTTA),
  text_content: 'the old plain text',
};

/** A row the tenant actually reworded. */
const handEdited = {
  ...brandedOldCopy,
  id: 11,
  subject: 'Tell us how Contoso did',
  html_content: brandedOldCopy.html_content.replace('Hi {{contact_name}},', 'Hey {{contact_name}}! One quick thing:'),
};

describe('superseded survey stock', () => {
  it('snapshots both survey templates in every shipped locale', () => {
    const rows = supersededStockRows();
    for (const name of ['SURVEY_TICKET_CLOSED', 'SURVEY_PROJECT_CLOSED']) {
      const forName = rows.filter((row) => row.name === name);
      // Nine locales, plus the one earlier sv wording.
      expect(forName, name).toHaveLength(10);
      expect(new Set(forName.map((row) => row.language_code)).size, name).toBe(9);
    }
    // It is the retired design, not the current one.
    expect(oldStock.html_content).toContain('{{rating_links_text}}');
    expect(newStock.html_content).not.toContain('rating_links_text');
  });

  it('knows the sv wording that shipped before the fallback line was reworded', () => {
    // 20260924071025 seeded the sv rows; the sentence changed five days later
    // with no re-upsert, so both wordings are live stock somewhere.
    for (const name of ['SURVEY_TICKET_CLOSED', 'SURVEY_PROJECT_CLOSED']) {
      const swedish = supersededSystemRowsFor(name, 'sv');
      expect(swedish.map((row) => row.html_content.includes('Om knapparna inte laddas')).sort()).toEqual([
        false,
        true,
      ]);
    }

    const [, earlierSv] = supersededSystemRowsFor(NAME, 'sv');
    const svTemplate = loadSystemTemplate(NAME, 'sv');
    const svNewStock = {
      id: 2,
      name: NAME,
      language_code: 'sv',
      subject: svTemplate.subject,
      html_content: svTemplate.html,
      text_content: svTemplate.text,
    };
    const brandedEarlierSv = {
      id: 12,
      name: NAME,
      language_code: 'sv',
      subject: earlierSv.subject,
      html_content: applyEmailPalette(earlierSv.html_content, STOCK_EMAIL_PALETTE, TERRACOTTA),
      text_content: 'the old plain text',
    };

    expect(
      classifyTenantTemplate({
        tenantRow: brandedEarlierSv,
        systemRow: svNewStock,
        appliedPalette: TERRACOTTA,
        supersededSystemRows: supersededSystemRowsFor(NAME, 'sv'),
      }).state,
    ).toBe('branded');
  });

  it('reads a branded copy of the old stock as branded, not customized', () => {
    const withoutHistory = classifyTenantTemplate({
      tenantRow: brandedOldCopy,
      systemRow: newStock,
      appliedPalette: TERRACOTTA,
    });
    expect(withoutHistory.state).toBe('customized');

    const withHistory = classifyTenantTemplate({
      tenantRow: brandedOldCopy,
      systemRow: newStock,
      appliedPalette: TERRACOTTA,
      supersededSystemRows: supersededSystemRowsFor(NAME, LANGUAGE),
    });
    expect(withHistory).toEqual({ state: 'branded', differs: [], copyOfSupersededStock: true });
  });

  it('reads an untouched copy of the old stock as branded even with no palette applied', () => {
    expect(
      classifyTenantTemplate({
        tenantRow: { ...brandedOldCopy, html_content: oldStock.html_content },
        systemRow: newStock,
        supersededSystemRows: supersededSystemRowsFor(NAME, LANGUAGE),
      }).state,
    ).toBe('branded');
  });

  it('leaves a row the tenant edited alone', () => {
    expect(
      classifyTenantTemplate({
        tenantRow: handEdited,
        systemRow: newStock,
        appliedPalette: TERRACOTTA,
        supersededSystemRows: supersededSystemRowsFor(NAME, LANGUAGE),
      }).state,
    ).toBe('customized');
  });

  const planFor = (tenantRow: typeof brandedOldCopy) => planEmailBrandingApply({
    systemRows: [newStock],
    tenantRows: [tenantRow],
    target: TERRACOTTA,
    appliedPalette: TERRACOTTA,
    scope: { names: [NAME], languages: [LANGUAGE] },
    supersededSystemRowsFor,
  });

  it('rebuilds the branded old copy whole on the next apply', () => {
    const plan = planFor(brandedOldCopy);
    expect(plan.skipped).toEqual([]);
    expect(plan.updates).toHaveLength(1);

    const [update] = plan.updates;
    expect(update.id).toBe(brandedOldCopy.id);
    // Subject and plain text belong to the retired design, so they go too.
    expect(update.subject).toBe(newStock.subject);
    expect(update.text).toBe(newStock.text_content);
    expect(update.html).toBe(applyEmailPalette(newStock.html_content, STOCK_EMAIL_PALETTE, TERRACOTTA));
    expect(update.html).toContain('{{#each rating_options}}');
  });

  it('still skips the row the tenant edited', () => {
    const plan = planFor(handEdited);
    expect(plan.updates).toEqual([]);
    expect(plan.skipped).toEqual([
      { name: NAME, language: LANGUAGE, state: 'customized', reason: 'customized' },
    ]);
  });
});
