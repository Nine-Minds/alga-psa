import { describe, expect, it } from 'vitest';
import { applyEmailPalette } from '../applyEmailPalette';
import { classifyTenantTemplate } from '../classifyTenantTemplate';
import { normalizeDescriptionVariable } from '../descriptionBox';
import { resolveEmailPalette } from '../resolveEmailPalette';
import { STOCK_EMAIL_PALETTE } from '../stockPalette';
import { loadSystemTemplate } from './systemTemplateFixtures';

const TERRACOTTA = resolveEmailPalette({ primary: '#b4552f', secondary: '#3f4d8a' });

/** The templates whose Description box moved to the HTML rendition (alga-2026-0003457). */
const CORRECTED = ['ticket-created-client', 'ticket-assigned', 'ticket-team-assigned', 'ticket-board-status-entered'];

function systemRow(name: string) {
  const template = loadSystemTemplate(name);
  return { subject: template.subject, html_content: template.html };
}

/** A row the branding tool wrote from the template as it was before the correction. */
function brandedLegacyRow(name: string) {
  const current = systemRow(name);
  expect(current.html_content).toContain('{{{ticket.descriptionHtml}}}');
  return {
    subject: current.subject,
    html_content: applyEmailPalette(
      current.html_content.replace('{{{ticket.descriptionHtml}}}', '{{{ticket.description}}}'),
      STOCK_EMAIL_PALETTE,
      TERRACOTTA,
    ),
  };
}

describe('description box', () => {
  it('collapses either rendition of the stock box to the same marker', () => {
    const current = systemRow('ticket-assigned').html_content;
    const legacy = current.replace('{{{ticket.descriptionHtml}}}', '{{{ticket.description}}}');

    expect(normalizeDescriptionVariable(current)).toContain('<!--description-box-->');
    expect(normalizeDescriptionVariable(legacy)).toBe(normalizeDescriptionVariable(current));
  });

  it.each(CORRECTED)('keeps a %s row the tool branded before the change classified as branded', (name) => {
    expect(
      classifyTenantTemplate({
        tenantRow: brandedLegacyRow(name),
        systemRow: systemRow(name),
        appliedPalette: TERRACOTTA,
      }),
    ).toEqual({ state: 'branded', differs: [] });
  });

  it('still reports a reworded description label as the tenant’s edit', () => {
    const tenantRow = brandedLegacyRow('ticket-assigned');
    tenantRow.html_content = tenantRow.html_content.replace('Description</div>', 'What they told us</div>');

    const result = classifyTenantTemplate({
      tenantRow,
      systemRow: systemRow('ticket-assigned'),
      appliedPalette: TERRACOTTA,
    });
    expect(result.state).toBe('customized');
    expect(result.differs).toContain('text');
  });

  it('leaves a description printed outside the stock box alone', () => {
    const edited = '<p>Reported: {{{ticket.description}}}</p>';

    expect(normalizeDescriptionVariable(edited)).toBe(edited);
  });
});
