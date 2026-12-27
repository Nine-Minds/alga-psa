import { describe, expect, it } from 'vitest';
import { applyEmailPalette } from '../applyEmailPalette';
import { classifyTenantTemplate } from '../classifyTenantTemplate';
import { planEmailBrandingApply, planEmailBrandingRemoval } from '../planEmailBrandingApply';
import { previewEmailBrandingApply } from '../previewEmailBrandingApply';
import { resolveEmailPalette } from '../resolveEmailPalette';
import { STOCK_EMAIL_PALETTE } from '../stockPalette';
import { loadSystemTemplates } from './systemTemplateFixtures';

const BRAND = resolveEmailPalette({ primary: '#0f6e5a', secondary: '#f59e0b' });
const source = loadSystemTemplates('en').find((template) => template.name === 'ticket-created')!;
const SYSTEM = { id: 1, name: 'ticket-created', language_code: 'en', subject: source.subject, html_content: source.html, text_content: source.text };

// An untouched derivation resolved in its own stored palette (stock here), as the actions hand it over.
const stockStamped = { ...SYSTEM, id: 10, derived_palette: STOCK_EMAIL_PALETTE };
const brandStamped = {
  ...SYSTEM, id: 10, html_content: applyEmailPalette(SYSTEM.html_content, STOCK_EMAIL_PALETTE, BRAND), derived_palette: BRAND,
};
const handEdited = { ...SYSTEM, id: 10, html_content: SYSTEM.html_content.replace('<body', '<!-- typed --><body') };

const scope = { names: ['ticket-created'], languages: ['en'] };
const input = (tenantRow: any) => ({
  systemRows: [SYSTEM], tenantRows: [tenantRow], target: BRAND, appliedPalette: BRAND, scope,
});

describe('an untouched derived row stamped in another palette', () => {
  it('is not branded in the applied palette, and not a hand edit', () => {
    expect(classifyTenantTemplate({ tenantRow: stockStamped, systemRow: SYSTEM, appliedPalette: BRAND }).state).toBe('system');
  });

  it('is rebuilt by a plain apply with no tick or overwrite', () => {
    const plan = planEmailBrandingApply(input(stockStamped));
    expect(plan.skipped).toEqual([]);
    expect(plan.updates).toHaveLength(1);
    expect(plan.updates[0]).toMatchObject({
      id: 10, html: applyEmailPalette(SYSTEM.html_content, STOCK_EMAIL_PALETTE, BRAND),
    });
  });

  it('previews as an update and is deletable by removal', () => {
    const preview = previewEmailBrandingApply({ ...input(stockStamped), name: 'ticket-created', language: 'en' });
    expect(preview?.action).toBe('update');
    const removal = planEmailBrandingRemoval({ systemRows: [SYSTEM], tenantRows: [stockStamped], appliedPalette: BRAND });
    expect(removal.deletable).toHaveLength(1);
  });
});

describe('an untouched derived row already in the applied palette', () => {
  it('stays branded and is skipped as unchanged', () => {
    expect(classifyTenantTemplate({ tenantRow: brandStamped, systemRow: SYSTEM, appliedPalette: BRAND }).state).toBe('branded');
    expect(planEmailBrandingApply(input(brandStamped)).skipped).toEqual([
      { name: 'ticket-created', language: 'en', state: 'branded', reason: 'unchanged' },
    ]);
  });
});

describe('a hand-edited row with no provenance and stock colours', () => {
  it('is customized and skipped without a tick', () => {
    expect(classifyTenantTemplate({ tenantRow: handEdited, systemRow: SYSTEM, appliedPalette: BRAND }).state).toBe('customized');
    const plan = planEmailBrandingApply(input(handEdited));
    expect(plan.updates).toEqual([]);
    expect(plan.skipped[0]).toMatchObject({ state: 'customized', reason: 'customized' });
    expect(planEmailBrandingRemoval({ systemRows: [SYSTEM], tenantRows: [handEdited], appliedPalette: BRAND }).kept).toHaveLength(1);
  });
});
