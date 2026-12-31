/**
 * The language an invitation speaks, written once.
 *
 * A survey always goes to a client-portal contact, so the recipient's language
 * is the client-portal chain: the client's own default, then the portal
 * default, then the tenant default, then English. The invitation email resolves
 * it that way, and the respond page the email links to has to land on the same
 * answer — a French contact who clicks 😀 in a French email must not get an
 * English page. Whoever is signed in on the device, and whatever the browser
 * asks for, is beside the point: the reader is the person the token was issued
 * to (the same reasoning as the public quote link).
 *
 * No reads of its own: the client is the one on the invitation row. `email` is
 * carried because the email path has it and the shape reads honestly, but with
 * no `userId` the chain never consults it — which is precisely why the respond
 * page can resolve the same language without loading the contact.
 */
import { resolveEmailLocale } from '@alga-psa/notifications/notifications/emailLocaleResolver';
import { LOCALE_CONFIG, type SupportedLocale } from '@alga-psa/core/i18n/config';

export interface SurveyRecipient {
  /** The invitation's client; null falls through to the tenant's default. */
  clientId?: string | null;
  email?: string | null;
}

export async function resolveSurveyRecipientLocale(
  tenantId: string,
  recipient: SurveyRecipient
): Promise<SupportedLocale> {
  try {
    return await resolveEmailLocale(tenantId, {
      email: recipient.email ?? '',
      userType: 'client',
      ...(recipient.clientId ? { clientId: recipient.clientId } : {}),
    });
  } catch {
    // A locale lookup must never cost someone their survey: the invitation
    // still goes out, and the page still renders, in the default language.
    return LOCALE_CONFIG.defaultLocale as SupportedLocale;
  }
}
