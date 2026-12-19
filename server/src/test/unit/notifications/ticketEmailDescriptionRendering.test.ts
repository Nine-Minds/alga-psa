/**
 * alga-2026-0003457: the HTML body of every ticket email that shows a description
 * renders `ticket.descriptionHtml`; the text/plain part keeps `ticket.description`.
 */
import { describe, expect, it } from 'vitest';
import Handlebars from 'handlebars';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const templates = '../../../../migrations/utils/templates/email/tickets';

const HTML_DESCRIPTION_TEMPLATES = [
  'ticketCreated.cjs',
  'ticketCreatedClient.cjs',
  'ticketBoardCreated.cjs',
  'ticketBoardStatusEntered.cjs',
  'ticketAssigned.cjs',
  'ticketTeamAssigned.cjs',
].map((file) => require(`${templates}/${file}`));

const LANGUAGES = ['en', ...Object.keys(require('../../../../../tools/i18n/locales.registry.json'))];

const ticket = {
  id: 'T-1',
  title: 'Printer down',
  clientName: 'TopLeft',
  priority: 'High',
  priorityColor: '#ff0000',
  status: 'New',
  metaLine: 'Ticket #T-1 · High Priority · New',
  teamName: 'NOC',
  assignedBy: 'Jane Smith',
  assignedToName: 'John Doe',
  assignedToEmail: 'john@example.test',
  assignedDetails: 'John Doe (john@example.test)',
  requesterName: 'Wim Kerkhoff',
  requesterContact: 'wim@example.test',
  requesterDetails: 'Wim Kerkhoff · wim@example.test',
  board: 'Support',
  category: 'Hardware',
  categoryDetails: 'Hardware / Printer',
  locationSummary: 'HQ',
  createdAt: 'Nov 30, 2026, 9:00 AM UTC',
  createdBy: 'Jane Smith',
  enteredStatus: 'In Progress',
  previousStatus: 'New',
  url: 'https://example.test/tickets/T-1',
  // The two renditions of the same description, as the subscriber builds them.
  description: '**Wim Kerkhoff** | Founder and CEO [www.topleft.team](http://www.topleft.team/)\n\n![logo](/api/documents/view/file-1)',
  descriptionHtml: '<p><strong>Wim Kerkhoff</strong> | Founder and CEO '
    + '<a href="http://www.topleft.team/">www.topleft.team</a></p>'
    + '<figure><img src="cid:ticket-description-ticket-1-file-1-1@alga-psa" alt="logo" /></figure>',
};

const render = (source: string) => Handlebars.compile(source)({ ticket });

describe('ticket email description rendering', () => {
  for (const module of HTML_DESCRIPTION_TEMPLATES) {
    const definition = module.getTemplate();

    it(`${definition.templateName} shows formatted HTML in the body and the text rendition in the text part`, () => {
      expect(definition.translations.map((t: any) => t.language).sort()).toEqual([...LANGUAGES].sort());

      for (const translation of definition.translations) {
        const context = `${definition.templateName}/${translation.language}`;

        expect(translation.htmlContent, context).toContain('{{{ticket.descriptionHtml}}}');
        expect(translation.htmlContent, context).not.toContain('{{{ticket.description}}}');
        expect(translation.textContent, context).toContain('{{{ticket.description}}}');
        expect(translation.textContent, context).not.toContain('descriptionHtml');

        const html = render(translation.htmlContent);
        expect(html, context).toContain('<strong>Wim Kerkhoff</strong>');
        expect(html, context).toContain('src="cid:ticket-description-ticket-1-file-1-1@alga-psa"');
        // The layout's MSO conditional comments contain `<![endif]`, which is not Markdown.
        const visibleHtml = html.replace(/<!--[\s\S]*?-->/g, '');
        for (const marker of ['![', '**', '](']) {
          expect(visibleHtml, `${context} / ${marker}`).not.toContain(marker);
        }

        const text = render(translation.textContent);
        expect(text, context).toContain('**Wim Kerkhoff**');
        expect(text, context).toContain('[www.topleft.team](http://www.topleft.team/)');
        expect(text, context).toContain('![logo](/api/documents/view/file-1)');
      }
    });
  }

  it('renders the View Ticket call to action as the same filled button in both created templates', () => {
    const [created, createdClient] = HTML_DESCRIPTION_TEMPLATES;
    const button = (definition: any) => definition.translations
      .find((t: any) => t.language === 'en')
      .htmlContent.match(/<a href="\{\{ticket\.url\}\}" style="([^"]+)"/)?.[1];

    expect(button(createdClient.getTemplate())).toBe(button(created.getTemplate()));
    expect(button(createdClient.getTemplate())).toContain('display:inline-block');
  });
});
