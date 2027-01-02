/**
 * alga-2026-0002532: sendEventEmail normalises every unescaped rich-text variable, and ticket
 * threading (reply context, [Ticket #N] subject token, reply markers) is unchanged by it.
 * UI-created vs email-created tickets: the client confirmation keeps or omits the Description.
 */
import { createRequire } from 'node:module';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({ html: '', subject: 'New Ticket', text: '' }));
const sendEmail = vi.fn();

vi.mock('@alga-psa/db', () => {
  const makeChain = (table: string) => {
    const chain: any = new Proxy(function () {}, {
      get(_target, prop) {
        if (prop === 'then') {
          const rows: Record<string, unknown> = {
            tenant_email_templates: { id: 't1', name: 'tpl', html_content: state.html, subject: state.subject, text_content: state.text, language_code: 'en' },
          };
          return (resolve: (v: unknown) => unknown) => resolve(rows[table]);
        }
        if (prop === 'toSQL') return () => ({ sql: '', bindings: [] });
        if (prop === 'insert') return () => chain;
        return () => chain;
      },
    });
    return chain;
  };
  return { tenantDb: () => ({ table: (name: string) => makeChain(name) }) };
});
vi.mock('../../../lib/db/db', () => ({
  getConnection: async () => ({
    client: { config: { connection: { database: 'test' } } },
    schema: { hasTable: async () => true },
    raw: () => 'raw',
  }),
}));
vi.mock('@alga-psa/email', async () => ({
  renderEmailTemplate: (await import('../../../../../packages/email/src/renderEmailTemplate')).renderEmailTemplate,
  TenantEmailService: { getInstance: () => ({ sendEmail }) },
  StaticTemplateProcessor: (await import('../../../../../packages/email/src/templateProcessors')).StaticTemplateProcessor,
}));
vi.mock('@alga-psa/notifications/notifications/emailLocaleResolver', () => ({
  getUserInfoForEmail: async () => null,
  resolveEmailLocale: async () => 'en',
}));

import { DatabaseTemplateProcessor } from '../../../../../packages/email/src/templateProcessors';
import { getConnection } from '../../../lib/db/db';
import { sendEventEmail } from '../../../lib/notifications/sendEventEmail';

const require = createRequire(import.meta.url);
const clientTemplate = require('../../../../migrations/utils/templates/email/tickets/ticketCreatedClient.cjs')
  .getTemplate()
  .translations.find((t: { language: string }) => t.language === 'en');

const WIDE = `<table width="1100"><tr>${'<td>c</td>'.repeat(6)}</tr></table><pre>${'p'.repeat(200)}</pre><img src="https://example.test/a.png" width="1200">`;
const DESCRIPTION_TEXT = 'The branch printer cannot connect.';

const params = (fromEmail: boolean) => ({
  mailClass: 'ticket' as const,
  tenantId: '11111111-1111-1111-1111-111111111111',
  to: 'client@example.test',
  subject: 'New Ticket',
  template: 'ticket-created-client',
  context: {
    ticket: {
      id: 'T-42', title: 'Printer down', clientName: 'Acme', priority: 'High', status: 'New', assignedToName: 'Alex',
      url: 'https://x.test/t/42', metaLine: 'meta', fromEmail,
      description: DESCRIPTION_TEXT, descriptionHtml: `<p>${DESCRIPTION_TEXT}</p>${WIDE}`,
    },
  },
  locale: 'en' as const,
  replyContext: { ticketId: 'ticket-1', threadId: 'thread-1' },
});

describe('sendEventEmail rich-text normalisation', () => {
  beforeEach(() => {
    sendEmail.mockReset();
    sendEmail.mockResolvedValue({ success: true, messageId: 'm1', rfcMessageId: '<m1@msp.test>' });
    state.html = clientTemplate.htmlContent;
    state.subject = clientTemplate.subject;
  });

  it('UI-created ticket: description present and normalised', async () => {
    await sendEventEmail(params(false));
    const { html, text } = sendEmail.mock.calls[0][0].templateProcessor;
    expect(html).toContain(DESCRIPTION_TEXT);
    expect(html).toContain('table-layout:fixed');
    expect(html).toContain('white-space:pre-wrap');
    expect(html).not.toMatch(/<table[^>]* width="1100"/);
    expect(html).not.toMatch(/<img[^>]* width="1200"/);
    expect(text).toContain(DESCRIPTION_TEXT);
  });

  it('email-created ticket: no description block in the HTML or text part, no raw HTML structure', async () => {
    await sendEventEmail(params(true));
    const { html, text } = sendEmail.mock.calls[0][0].templateProcessor;
    expect(html).not.toContain(DESCRIPTION_TEXT);
    expect(html).not.toContain('Description');
    expect(html).not.toContain('<pre');
    expect(html).not.toContain('width="1200"');
    expect(text).not.toContain(DESCRIPTION_TEXT);
    expect(text).not.toContain('Description');
    // the rest of the confirmation is intact
    expect(text).toContain('Priority High');
    expect(html).toContain('https://x.test/t/42');
  });

  it('text part keeps its structure and carries no markup or CSS', async () => {
    await sendEventEmail(params(false));
    const { text } = sendEmail.mock.calls[0][0].templateProcessor;
    expect(text).not.toMatch(/<|table-layout|overflow-wrap/);
    expect(text).toContain('Priority High');
  });

  it('normalises variables other than the description (customised template using {{{comment.html}}})', async () => {
    state.html = '<div>{{{comment.html}}}</div>';
    await sendEventEmail({ ...params(false), template: 'ticket-comment-added', context: { ticket: { id: 'T-42' }, comment: { html: WIDE } } });
    const { html } = sendEmail.mock.calls[0][0].templateProcessor;
    expect(html).toContain('table-layout:fixed');
    expect(html).toContain('white-space:pre-wrap');
  });

  it('leaves threading unchanged: reply context, [Ticket #N] subject token and reply marker', async () => {
    await sendEventEmail(params(false));
    const sent = sendEmail.mock.calls[0][0];
    expect(sent.replyContext).toMatchObject({ ticketId: 'ticket-1', threadId: 'thread-1', conversationToken: expect.any(String) });
    expect(sent.templateProcessor.subject).toContain('T-42');
    expect(sent.templateProcessor.html).toContain(`data-alga-reply-token="${sent.replyContext.conversationToken}"`);
    expect(sent.templateProcessor.text).toContain(`[ALGA-REPLY-TOKEN ${sent.replyContext.conversationToken}`);
    // Message-ID, In-Reply-To and References are built downstream from replyContext, which is untouched.
    expect(sent.to).toBe('client@example.test');
  });

  it('produces the same threading inputs with and without wide rich text', async () => {
    const narrow = params(false);
    narrow.context.ticket.descriptionHtml = '<p>short</p>';
    await sendEventEmail(narrow);
    await sendEventEmail(params(false));
    const [a, b] = sendEmail.mock.calls.map((call) => call[0]);
    const strip = (v: any) => ({ ...v.replyContext, conversationToken: undefined });
    expect(strip(a)).toEqual(strip(b));
    expect(a.templateProcessor.subject).toBe(b.templateProcessor.subject);
    expect(a.mailClass).toBe(b.mailClass);
  });
});

describe('database and event rendering parity', () => {
  const block = '{{#if show}}{{#each items}}{{this.name}} {{/each}}{{else}}empty {{/if}}';
  const template = 'render-parity';
  const base = { ...params(false), replyContext: undefined, template, mailClass: 'general' as const };

  beforeEach(() => {
    sendEmail.mockReset().mockResolvedValue({ success: true });
    state.subject = block + '{{{raw}}}';
    state.html = '<p>' + state.subject + '</p>';
    state.text = block + 'prepared';
  });

  it.each([
    { show: true, subject: '"A" & Co B', html: '&quot;A&quot; &amp; Co B' },
    { show: false, subject: 'empty', html: 'empty' },
  ])('renders the same message with condition $show', async ({ show, subject, html }) => {
    const context = { show, items: [{ name: '"A" & Co' }, { name: 'B' }], raw: '<strong>prepared</strong>' };
    const expected = {
      subject: subject + ' <strong>prepared</strong>',
      html: '<p>' + html + ' <strong>prepared</strong></p>',
      text: subject + ' prepared',
    };
    const db = new DatabaseTemplateProcessor(await getConnection(base.tenantId), template);
    await expect(db.process({ tenantId: base.tenantId, templateData: context })).resolves.toEqual(expected);

    await sendEventEmail({ ...base, context });
    expect(sendEmail).toHaveBeenCalledOnce();
    const delivery = sendEmail.mock.calls[0][0];
    expect(delivery.templateData).toBeUndefined();
    await expect(delivery.templateProcessor.process({})).resolves.toEqual(expected);
  });

  it.each(['subject', 'html'] as const)('does not deliver a malformed event %s', async (field) => {
    state[field] = '{{#if show}}invalid';
    await expect(sendEventEmail({ ...base, context: { show: true } }))
      .rejects.toThrow(`Cannot render ${template} ${field}`);
    expect(sendEmail).not.toHaveBeenCalled();
  });
});
