import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Knex } from 'knex';

import { createTestDbConnection } from '../../../test-utils/dbConfig';
import { DatabaseTemplateProcessor } from '@alga-psa/email';

const TEMPLATE_NAME = 'SURVEY_TICKET_CLOSED';
const SUPPORTED_LOCALES = [
  { code: 'en', subject: 'How did we do? • {{ticket_subject}}' },
  { code: 'fr', subject: 'Comment avons-nous fait ? • {{ticket_subject}}' },
  { code: 'es', subject: '¿Cómo lo hicimos? • {{ticket_subject}}' },
  { code: 'de', subject: 'Wie haben wir uns geschlagen? • {{ticket_subject}}' },
  { code: 'nl', subject: 'Hoe hebben we het gedaan? • {{ticket_subject}}' },
  { code: 'it', subject: 'Come siamo andati? • {{ticket_subject}}' },
  { code: 'pt', subject: 'Como nos saímos? • {{ticket_subject}}' },
  { code: 'pl', subject: 'Jak nam poszło? • {{ticket_subject}}' },
  { code: 'sv', subject: 'Hur gick det för oss? • {{ticket_subject}}' },
];

// A locale the product will never ship a template for — 'pt' stopped being a
// valid fallback probe once the Portuguese templates were released.
const UNSUPPORTED_LOCALE = 'zz';

describe('Survey email templates', () => {
  let db: Knex;

  beforeAll(async () => {
    db = await createTestDbConnection();
  }, 120000);

  afterAll(async () => {
    await db?.destroy().catch(() => undefined);
  });

  it('registers system templates for each supported locale', async () => {
    for (const locale of SUPPORTED_LOCALES) {
      const template = await db('system_email_templates')
        .where({ name: TEMPLATE_NAME, language_code: locale.code })
        .first();

      expect(template, `expected template for locale ${locale.code}`).toBeTruthy();
      expect(template.subject).toBe(locale.subject);
      // The rating row is rendered by the stored template now, so branding and
      // the template editor can reach the tiles; the plain-text list of raw
      // URLs stays in the text part only.
      expect(template.html_content).toContain('{{#each rating_options}}');
      expect(template.html_content).not.toContain('rating_links_text');
      expect(template.text_content).toContain('{{rating_links_text}}');
    }
  });

  it('renders locale-specific content and falls back to English', async () => {
    const processor = new DatabaseTemplateProcessor(db, TEMPLATE_NAME);
    const templateData = {
      tenant_name: 'Acme Support',
      ticket_number: 'TCK-1001',
      ticket_subject: 'Printer outage',
      technician_name: 'Alex Doe',
      survey_url: 'https://example.com/surveys/respond/token',
      rating_buttons_html: '<a href="https://example.com/rate/5">5</a>',
      rating_links_text: '5 ★: https://example.com/rate/5',
      rating_scale: 5,
      rating_type: 'stars',
      rating_compact: false,
      rating_low_label: 'Very Poor',
      rating_high_label: 'Excellent',
      rating_options: [
        { rating: 5, label: 'Excellent', display: '5 ★', url: 'https://example.com/rate/5' },
      ],
      prompt_text: 'How would you rate your support experience?',
      comment_prompt: 'Share additional feedback (optional).',
      thank_you_text: 'Thank you for helping us improve!',
      expires_at: new Date().toISOString(),
      ticket_closed_at: '12 May 2026',
    };

    const french = await processor.process({
      locale: 'fr',
      templateData,
    });
    const frenchTemplate = SUPPORTED_LOCALES.find((locale) => locale.code === 'fr');
    expect(frenchTemplate).toBeDefined();
    const expectedFrenchSubject = frenchTemplate!.subject.replace('{{ticket_subject}}', templateData.ticket_subject);
    expect(french.subject).toBe(expectedFrenchSubject);
    expect(french.html).toContain('Excellent');

    const fallback = await processor.process({
      locale: UNSUPPORTED_LOCALE,
      templateData,
    });

    const englishTemplate = SUPPORTED_LOCALES.find((locale) => locale.code === 'en');
    expect(englishTemplate).toBeDefined();
    const expectedEnglishSubject = englishTemplate!.subject.replace('{{ticket_subject}}', templateData.ticket_subject);
    expect(fallback.subject).toBe(expectedEnglishSubject);
    expect(fallback.text).toContain('5 ★: https://example.com/rate/5');
  });
});
