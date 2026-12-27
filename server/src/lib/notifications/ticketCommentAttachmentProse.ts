import { getServerTranslation } from '@alga-psa/ui/lib/i18n/serverOnly';
import { LOCALE_CONFIG, type SupportedLocale } from '@alga-psa/core/i18n/config';

/**
 * The few sentences the attachment preparation writes into a body the template already renders in
 * the recipient's language: the comment email, the close email's resolution box and the board
 * reply emails all take their prose from a per-locale template row, so English here would read as
 * English inside a German or Swedish message.
 *
 * The wording lives in the shipped locale packs (`features/tickets`, `attachmentEmail.*`) like the
 * rest of the product's copy, so the glossary and register gates, `npm run test:i18n` and the
 * translators cover it. The download page served by
 * `api/ticket-comment-attachments/download` reads its own copy from the same section.
 */
export const ATTACHMENT_EMAIL_NAMESPACE = 'features/tickets';
export const ATTACHMENT_EMAIL_PROSE_PREFIX = 'attachmentEmail';

export interface AttachmentEmailProse {
  /** Heading of the list naming the files attached to the message. */
  attachedFiles: string;
  /** Why a file is a link instead of an attachment, and how to open it without a portal account. */
  providerLimit: string;
  /** The plain-text part's lead-in to those same links. */
  downloadPreamble: string;
}

/**
 * One rendered pack per locale. An email goes out per recipient, and nothing here can change
 * between two of them without a deploy, so the pack is read from disk once instead of per message.
 */
const rendered = new Map<SupportedLocale, AttachmentEmailProse>();

/** The attachment prose in the recipient's language, from the shipped locale pack. */
export async function attachmentEmailProse(locale?: SupportedLocale | null): Promise<AttachmentEmailProse> {
  const resolved = (locale || LOCALE_CONFIG.defaultLocale) as SupportedLocale;
  const cached = rendered.get(resolved);
  if (cached) return cached;
  const { t } = await getServerTranslation(resolved, ATTACHMENT_EMAIL_NAMESPACE);
  const prose: AttachmentEmailProse = {
    attachedFiles: t(`${ATTACHMENT_EMAIL_PROSE_PREFIX}.attachedFiles`),
    providerLimit: t(`${ATTACHMENT_EMAIL_PROSE_PREFIX}.providerLimit`),
    downloadPreamble: t(`${ATTACHMENT_EMAIL_PROSE_PREFIX}.downloadPreamble`),
  };
  rendered.set(resolved, prose);
  return prose;
}
