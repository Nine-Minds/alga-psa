import fs from 'node:fs';
import path from 'node:path';
import { createInstance } from 'i18next';
import { describe, expect, it } from 'vitest';
import { attachmentEmailProse, ATTACHMENT_EMAIL_NAMESPACE } from '../../../lib/notifications/ticketCommentAttachmentProse';

/**
 * The attachment prose and the guest download page used to hold their own
 * hand-written translation table in TypeScript, where no glossary check, no
 * `npm run test:i18n` run and no translator could see it. Both now read the
 * shipped `features/tickets` pack, so this contract keeps them there: every key
 * present in every locale, resolved from that locale rather than falling back
 * to English, and the helper returning the pack's own words.
 */
const repoRoot = path.resolve(__dirname, '../../../../..');
const translatedLocales = Object.keys(
  JSON.parse(fs.readFileSync(path.join(repoRoot, 'tools/i18n/locales.registry.json'), 'utf8')),
).sort();
const localesRoot = path.join(repoRoot, 'server/public/locales');
const readPack = (locale: string) =>
  JSON.parse(fs.readFileSync(path.join(localesRoot, locale, `${ATTACHMENT_EMAIL_NAMESPACE}.json`), 'utf8'));

const EMAIL_KEYS = ['attachedFiles', 'providerLimit', 'downloadPreamble'] as const;
const PAGE_KEYS = [
  'title', 'verifyIntro', 'codeIntro', 'emailLabel', 'codeLabel', 'sendCode', 'submit',
  'unavailable', 'codeEmailSubject', 'codeEmailBody',
] as const;

describe('ticket attachment email copy contract', () => {
  it.each(translatedLocales)('%s translates the prose and the download page from its own pack', async (locale) => {
    const i18n = createInstance();
    await i18n.init({
      lng: locale,
      fallbackLng: 'en',
      ns: [ATTACHMENT_EMAIL_NAMESPACE],
      resources: {
        en: { [ATTACHMENT_EMAIL_NAMESPACE]: readPack('en') },
        [locale]: { [ATTACHMENT_EMAIL_NAMESPACE]: readPack(locale) },
      },
      interpolation: { escapeValue: false },
    });

    for (const key of EMAIL_KEYS) {
      const result = i18n.t(`attachmentEmail.${key}`, { ns: ATTACHMENT_EMAIL_NAMESPACE, returnDetails: true });
      expect(result.usedLng, `${locale}:${key} fell back to English`).toBe(locale);
      expect(result.res).not.toBe('');
    }
    for (const key of PAGE_KEYS) {
      const result = i18n.t(`attachmentEmail.download.${key}`, {
        ns: ATTACHMENT_EMAIL_NAMESPACE, code: '123456', returnDetails: true,
      });
      expect(result.usedLng, `${locale}:download.${key} fell back to English`).toBe(locale);
      expect(result.res).not.toBe('');
      expect(result.res).not.toMatch(/\{\{\w+\}\}/);
    }
    // The code email has to carry the code itself, in every language.
    expect(i18n.t('attachmentEmail.download.codeEmailBody', { ns: ATTACHMENT_EMAIL_NAMESPACE, code: '123456' }))
      .toContain('123456');
  });

  it.each(['en', ...translatedLocales])('%s prose comes from the locale pack, not from code', async (locale) => {
    const pack = readPack(locale).attachmentEmail;
    await expect(attachmentEmailProse(locale as never)).resolves.toEqual({
      attachedFiles: pack.attachedFiles,
      providerLimit: pack.providerLimit,
      downloadPreamble: pack.downloadPreamble,
    });
  });

  it('keeps the prose helper free of a translation table of its own', () => {
    const helper = fs.readFileSync(
      path.join(repoRoot, 'server/src/lib/notifications/ticketCommentAttachmentProse.ts'), 'utf8');
    expect(helper).toContain('getServerTranslation');
    for (const locale of ['en', ...translatedLocales]) {
      const pack = readPack(locale).attachmentEmail;
      for (const key of EMAIL_KEYS) {
        expect(helper, `${locale}:${key} is written out in code`).not.toContain(pack[key]);
      }
    }
  });

  it('keeps the download page free of hardcoded English', () => {
    const route = fs.readFileSync(
      path.join(repoRoot, 'server/src/app/api/ticket-comment-attachments/download/route.ts'), 'utf8');
    for (const english of ['Download attachment', 'Send verification code', 'Email address',
      'A portal account is not required', 'no longer available', 'download code is']) {
      expect(route, `the download route still hardcodes "${english}"`).not.toContain(english);
    }
    expect(route).toContain('ATTACHMENT_EMAIL_NAMESPACE');
  });
});
