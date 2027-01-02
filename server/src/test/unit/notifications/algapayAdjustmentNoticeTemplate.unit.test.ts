import { createRequire } from 'node:module';
import Handlebars from 'handlebars';
import { describe, expect, it } from 'vitest';

const require = createRequire(import.meta.url);
const {
  TEMPLATE_NAME,
  SUBTYPE_NAME,
  getTemplate,
} = require('../../../../migrations/utils/templates/email/billing/algapayAdjustmentNotice.cjs');

const EXPECTED_LOCALES = ['en', 'fr', 'es', 'de', 'nl', 'it', 'pl', 'pt', 'af', 'sv'] as const;
const ALL_KIND_FLAGS = [
  'refundPending',
  'fundsReturned',
  'refundFailed',
  'creditAvailable',
  'creditFailed',
  'creditUsed',
  'creditRestored',
  'repaymentDue',
  'repaymentRequested',
] as const;

describe('algapay-adjustment-notice email template (F098)', () => {
  const template = getTemplate();

  it('registers all 10 locales with expected template and subtype names', () => {
    expect(template.templateName).toBe(TEMPLATE_NAME);
    expect(template.subtypeName).toBe(SUBTYPE_NAME);
    expect(template.translations.map((t: { language: string }) => t.language)).toEqual([...EXPECTED_LOCALES]);
  });

  it.each(EXPECTED_LOCALES)('maintains full HTML and plain-text parity and accessible markup for locale %s', (locale) => {
    const translation = template.translations.find((t: { language: string }) => t.language === locale);
    expect(translation).toBeDefined();

    const renderSubject = Handlebars.compile(translation.subject);
    const renderHtml = Handlebars.compile(translation.htmlContent);
    const renderText = Handlebars.compile(translation.textContent);

    const context = {
      notice: {
        clientName: 'Acme Robotics',
        invoiceNumbers: 'INV-1001, INV-1002',
        balance: '$50.00',
        currency: 'USD',
        statuses: [{ refundPending: true }, { creditAvailable: true }, { repaymentRequested: true }],
        items: [
          {
            refundPending: true,
            amount: '$100.00',
            date: 'Jan 1, 2027',
            sourceInvoice: 'INV-1001',
            isCash: true,
            card: true,
            retrying: true,
            safeText: 'Safe customer note',
            linkedInvoice: 'INV-1001',
            url: 'https://portal.example.test/invoices/inv-1001',
          },
          {
            creditAvailable: true,
            amount: '$50.00',
            date: 'Jan 1, 2027',
            sourceInvoice: 'INV-1001',
            creditNote: 'CM-2001',
            appliedInvoice: 'INV-1002',
            retryResult: true,
            converted: true,
            nonExpiring: true,
            linkedInvoice: 'INV-1002',
            url: 'https://portal.example.test/invoices/inv-1002',
          },
          {
            repaymentRequested: true,
            amount: '$75.00',
            date: 'Jan 2, 2027',
            sourceInvoice: 'INV-1001',
            isCash: true,
            bank: true,
            earlierReturned: true,
            amountDue: '$75.00',
            linkedInvoice: 'INV-1001',
            url: 'https://portal.example.test/invoices/inv-1001',
          },
        ],
      },
    };

    const subject = renderSubject(context);
    const html = renderHtml(context);
    const text = renderText(context);

    // Zero unrendered Handlebars tokens
    for (const rendered of [subject, html, text]) {
      expect(rendered).not.toContain('{{');
      expect(rendered).not.toContain('}}');
    }

    // Subject includes invoice numbers and plain-word statuses
    expect(subject).toContain('INV-1001, INV-1002');
    expect(subject.split(', ').length).toBeGreaterThanOrEqual(3);

    // Semantic item headings and distinct invoice-labeled links in HTML
    const headings = html.match(/<h2\b[^>]*>[^<]+<\/h2>/g) ?? [];
    expect(headings).toHaveLength(3);
    expect(html).toContain('(INV-1001)');
    expect(html).toContain('(INV-1002)');

    // Plain-text item separator and distinct invoice-labeled links
    expect(text).toContain('\n---\n');
    expect(text).toContain('(INV-1001): https://portal.example.test/invoices/inv-1001');
    expect(text).toContain('(INV-1002): https://portal.example.test/invoices/inv-1002');

    // Every contextual fact appears in both HTML and plain text
    for (const fact of [
      'Acme Robotics',
      '$100.00',
      '$50.00',
      '$75.00',
      'Jan 1, 2027',
      'Jan 2, 2027',
      'INV-1001',
      'CM-2001',
      'INV-1002',
      'Safe customer note',
      'USD',
      'https://portal.example.test/invoices/inv-1001',
      'https://portal.example.test/invoices/inv-1002',
    ]) {
      expect(html).toContain(fact);
      expect(text).toContain(fact);
    }

    // Every status heading rendered in HTML also appears in plain text and subject
    for (const heading of headings) {
      const label = heading.replace(/<[^>]+>/g, '');
      expect(text).toContain(label);
      expect(subject).toContain(label);
    }

    // Also verify all 9 status kinds and original payment destination render cleanly in every locale
    for (const flag of ALL_KIND_FLAGS) {
      const singleCtx = {
        notice: {
          clientName: 'Acme Robotics',
          invoiceNumbers: 'INV-900',
          balance: '$0.00',
          currency: 'EUR',
          statuses: [{ [flag]: true }],
          items: [{
            [flag]: true,
            amount: '€25.00',
            date: 'Jan 3, 2027',
            sourceInvoice: 'INV-900',
            isCash: true,
            original: true,
          }],
        },
      };
      const singleSubject = renderSubject(singleCtx);
      const singleHtml = renderHtml(singleCtx);
      const singleText = renderText(singleCtx);
      const singleHeading = singleHtml.match(/<h2\b[^>]*>([^<]+)<\/h2>/)?.[1];
      expect(singleHeading).toBeTruthy();
      expect(singleSubject).toContain(singleHeading!);
      expect(singleText).toContain(singleHeading!);
      expect(singleText).toContain('€25.00');
      expect(singleText).not.toContain('{{');
    }
  });

  it('uses formal Afrikaans register (u) without informal jy/jou pronouns', () => {
    const af = template.translations.find((t: { language: string }) => t.language === 'af');
    expect(af).toBeDefined();
    const combined = `${af.subject}\n${af.htmlContent}\n${af.textContent}`;
    expect(combined).not.toMatch(/\b(jy|jou|julle)\b/i);
    expect(af.htmlContent).toMatch(/\bu\b/i);
    expect(af.textContent).toMatch(/\bu\b/i);
  });
});
