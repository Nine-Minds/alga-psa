/**
 * alga-2026-0002532: substituted rich text must never be wider than the 600px email card.
 * One test per normaliser rule, plus the sanitiser boundary and the width budget of the stock templates.
 */
import { createRequire } from 'node:module';
import { JSDOM } from 'jsdom';
import Handlebars from 'handlebars';
import { describe, expect, it } from 'vitest';
import { EMAIL_CONTENT_WIDTH_PX, normalizeEmailHtml } from '@alga-psa/shared/lib/email/normalizeEmailHtml';
import { normalizeRichTextVariables, richTextVariablePaths } from '../../../lib/notifications/normalizeRichTextVariables';

const require = createRequire(import.meta.url);
const templates = '../../../../migrations/utils/templates/email/tickets';

const parse = (html: string) => new JSDOM(`<body>${html}</body>`).window.document;
const styleOf = (el: Element | null) => el?.getAttribute('style') ?? '';

const LONG_TOKEN = 'x'.repeat(260);
const SYNTHETIC = `<style>.a{width:900px}</style><!--[if mso]><table><tr><td>mso</td></tr></table><![endif]-->
<script>alert(1)</script>
<table width="1100" style="width:1100px"><tbody><tr>${[1, 2, 3, 4, 5, 6]
  .map((i) => `<td width="400" style="border:1px solid #999;min-width:300px">Column ${i}</td>`)
  .join('')}</tr></tbody></table>
<pre>${'0123456789'.repeat(20)}</pre>
<img src="https://example.test/a.png" width="1200" height="600" alt="big">
<div style="width:900px">fixed box</div>
<p><a href="https://example.test/${LONG_TOKEN}">https://example.test/${LONG_TOKEN}</a></p>`;

describe('normalizeEmailHtml rules', () => {
  it('strips <style>, <head>, <script> and conditional comments', async () => {
    const out = await normalizeEmailHtml(
      '<html><head><title>t</title><style>p{color:red}</style></head><body><!--[if mso]><b>x</b><![endif]--><!-- c --><script>alert(1)</script><p>kept</p></body></html>'
    );
    expect(out).toContain('kept');
    expect(out).not.toMatch(/<style|<head|<script|<title|<!--|\[if mso\]/i);
  });

  it('makes tables width:100% and table-layout:fixed with wrapping cells', async () => {
    const doc = parse(await normalizeEmailHtml('<table width="1100" style="width:1100px;min-width:900px"><tr><td width="300">a</td><th>b</th></tr></table>'));
    const table = doc.querySelector('table')!;
    expect(table.hasAttribute('width')).toBe(false);
    expect(styleOf(table)).toMatch(/width:100%/);
    expect(styleOf(table)).toMatch(/table-layout:fixed/);
    expect(styleOf(table)).not.toMatch(/1100|min-width:900/);
    for (const cell of Array.from(doc.querySelectorAll('td, th'))) {
      expect(cell.hasAttribute('width')).toBe(false);
      expect(styleOf(cell)).toMatch(/word-break:break-word/);
      expect(styleOf(cell)).toMatch(/overflow-wrap:anywhere/);
    }
  });

  it('wraps <pre> text', async () => {
    const pre = parse(await normalizeEmailHtml(`<pre>${'a'.repeat(200)}</pre>`)).querySelector('pre')!;
    expect(styleOf(pre)).toMatch(/white-space:pre-wrap/);
    expect(styleOf(pre)).toMatch(/word-break:break-word/);
  });

  it('lets long unbroken tokens wrap', async () => {
    const out = await normalizeEmailHtml(`<p>${LONG_TOKEN}</p>`);
    const doc = parse(out);
    expect(styleOf(doc.querySelector('p'))).toMatch(/overflow-wrap:anywhere/);
    expect(out).toMatch(/^<div data-alga-email-safe="1" style="[^"]*overflow-wrap:anywhere/);
  });

  it('constrains images and drops fixed widths larger than the card', async () => {
    const doc = parse(await normalizeEmailHtml('<img src="https://example.test/a.png" width="1200" height="600"><img src="https://example.test/b.png" width="120" height="60" style="width:120px">'));
    const [big, small] = Array.from(doc.querySelectorAll('img'));
    expect(big.hasAttribute('width')).toBe(false);
    expect(big.hasAttribute('height')).toBe(false);
    expect(styleOf(big)).toMatch(/max-width:100%/);
    expect(styleOf(big)).toMatch(/height:auto/);
    expect(small.getAttribute('width')).toBe('120');
    expect(styleOf(small)).toMatch(/max-width:100%/);
  });

  it('turns other fixed pixel widths over the card into a ceiling', async () => {
    const div = parse(await normalizeEmailHtml('<div style="width:900px">x</div>')).querySelector('div div')!;
    expect(styleOf(div)).not.toMatch(/(^|;)width:900px/);
    expect(styleOf(div)).toMatch(/max-width:100%/);
  });

  it('is idempotent', async () => {
    const once = await normalizeEmailHtml(SYNTHETIC);
    expect(await normalizeEmailHtml(once)).toBe(once);
  });

  it('keeps cid: inline images', async () => {
    expect(await normalizeEmailHtml('<img src="cid:ticket-description-1@alga">')).toContain('cid:ticket-description-1@alga');
  });
});

describe('normalizeEmailHtml and sanitizeEmailHtml', () => {
  it('still removes script, event handlers and javascript: URLs (sanitiser stays the boundary)', async () => {
    const out = await normalizeEmailHtml('<p onclick="x()">a</p><img src=x onerror="y()"><a href="javascript:alert(1)">l</a><iframe src="https://evil.test"></iframe>');
    expect(out).not.toMatch(/onclick|onerror|javascript:|<iframe|<script/i);
  });

  it('returns an empty string for empty input', async () => {
    expect(await normalizeEmailHtml('')).toBe('');
  });
});

describe('normalizeRichTextVariables', () => {
  it('finds only full-path unescaped substitutions', () => {
    expect(richTextVariablePaths('{{{ticket.descriptionHtml}}} {{ticket.title}} {{{ comment.html }}} {{& project.descriptionHtml}} {{{raw}}}')).toEqual([
      'ticket.descriptionHtml',
      'comment.html',
      'project.descriptionHtml',
    ]);
  });

  it('normalises every rich-text variable, not just the description, and leaves the rest alone', async () => {
    const context = {
      ticket: { title: '<b>kept</b>', descriptionHtml: '<table width="900"><tr><td>a</td></tr></table>', changes: '<table width="900"><tr><td>c</td></tr></table>', plain: 'no markup' },
      comment: { html: '<pre>y</pre>' },
    };
    const result = (await normalizeRichTextVariables(
      '{{{ticket.descriptionHtml}}}{{{ticket.changes}}}{{{comment.html}}}{{ticket.title}}{{{ticket.plain}}}',
      context
    )) as typeof context;
    expect(result.ticket.descriptionHtml).toContain('table-layout:fixed');
    expect(result.ticket.changes).toContain('table-layout:fixed');
    expect(result.comment.html).toContain('white-space:pre-wrap');
    expect(result.ticket.title).toBe('<b>kept</b>'); // {{ }} is escaped by the template, never touched
    expect(result.ticket.plain).toBe('no markup');
    expect(context.ticket.descriptionHtml).toBe('<table width="900"><tr><td>a</td></tr></table>'); // not mutated
  });

  it('runs for tenant-customised templates too: it only reads the template text', async () => {
    const result = (await normalizeRichTextVariables('<div>{{{ticket.description}}}</div>', {
      ticket: { description: '<table width="2000"><tr><td>a</td></tr></table>' },
    })) as { ticket: { description: string } };
    expect(result.ticket.description).toContain('width:100%');
  });
});

describe('width budget of the stock ticket-created emails', () => {
  const cases = [
    ['ticket-created-client', `${templates}/ticketCreatedClient.cjs`],
    ['ticket-created', `${templates}/ticketCreated.cjs`],
  ] as const;

  it.each(cases)('%s: nothing in the synthetic description can exceed the card', async (_name, path) => {
    const translation = require(path).getTemplate().translations.find((t: { language: string }) => t.language === 'en');
    const context = await normalizeRichTextVariables(translation.htmlContent, {
      ticket: { id: 'T-1', title: 'Printer', clientName: 'Acme', priority: 'High', status: 'New', fromEmail: false, description: 'd', descriptionHtml: SYNTHETIC, url: 'https://x.test/t/1' },
    });
    const doc = parse(Handlebars.compile(translation.htmlContent)(context));
    const card = doc.querySelector('td[align="center"] > table')!;
    expect(styleOf(card)).toMatch(/max-width:600px/);
    expect(styleOf(card)).toMatch(/(^|;)width:100%/);
    expect(styleOf(card)).toMatch(/table-layout:fixed/);

    const budget = EMAIL_CONTENT_WIDTH_PX;
    for (const el of Array.from(card.querySelectorAll('*'))) {
      const styleWidth = /(?:^|;)\s*(?:min-)?width:\s*(\d+)px/i.exec(styleOf(el))?.[1];
      const attrWidth = el.getAttribute('width');
      for (const value of [styleWidth, attrWidth && /^\d+$/.test(attrWidth) ? attrWidth : undefined]) {
        if (value) expect(Number(value), `<${el.tagName.toLowerCase()}> width ${value}`).toBeLessThanOrEqual(budget);
      }
    }
    for (const table of Array.from(card.querySelectorAll('[data-alga-email-safe] table'))) expect(styleOf(table)).toMatch(/table-layout:fixed/);
    for (const pre of Array.from(card.querySelectorAll('pre'))) expect(styleOf(pre)).toMatch(/pre-wrap/);
    for (const img of Array.from(card.querySelectorAll('img'))) expect(styleOf(img)).toMatch(/max-width:100%/);
    expect(card.innerHTML).not.toMatch(/<style|<script/i);
  });
});
