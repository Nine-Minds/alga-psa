import { cache } from 'react';
import { headers } from 'next/headers.js';
import { getServerTranslation, resolveRequestLocale } from '@alga-psa/ui/lib/i18n/serverOnly';
import { loadPublicAcceptance } from '@/lib/acceptance/publicAcceptance';
import { clientIpFromHeaders } from '@/lib/quote/publicQuoteOutcome';
import PublicAcceptanceOutcomeView, { type AcceptanceOutcomeKey } from './PublicAcceptanceOutcomeView';
import AcceptanceForm from './AcceptanceForm';

// Token-bearing page: never cache.
export const dynamic = 'force-dynamic';
export const revalidate = 0;

// resolveToken is not a pure read (it bumps use_count and spends rate-limit budget): once per request.
const load = cache(async (token: string) => loadPublicAcceptance(token, clientIpFromHeaders(await headers())));

export default async function PublicAcceptancePage({ params }: { params: Promise<{ token: string }> }) {
  const { token } = await params;
  const loaded = await load(token);
  if (loaded.status !== 'ok') {
    const outcome: AcceptanceOutcomeKey = loaded.status;
    return <PublicAcceptanceOutcomeView outcome={outcome} />;
  }

  const { t } = await getServerTranslation(await resolveRequestLocale(), 'msp/assets');
  const { view } = loaded;
  const labels = {
    title: t('acceptance.public.title', { defaultValue: 'Equipment acceptance' }),
    intro: t('acceptance.public.intro', { defaultValue: 'Please review the items below and the agreement, then accept or decline.' }),
    heldBy: t('acceptance.public.heldBy', { defaultValue: 'Issued to' }),
    items: t('acceptance.public.items', { defaultValue: 'Items' }),
    tag: t('acceptance.public.tag', { defaultValue: 'Tag' }),
    agreement: t('acceptance.public.agreement', { defaultValue: 'Agreement' }),
    version: t('acceptance.public.version', { defaultValue: 'Version' }),
    signerName: t('acceptance.public.signerName', { defaultValue: 'Type your full name to accept' }),
    accept: t('acceptance.public.accept', { defaultValue: 'Accept' }),
    decline: t('acceptance.public.decline', { defaultValue: 'Decline' }),
    declineComment: t('acceptance.public.declineComment', { defaultValue: 'Reason for declining' }),
    confirmDecline: t('acceptance.public.confirmDecline', { defaultValue: 'Send decline' }),
    cancel: t('acceptance.public.cancel', { defaultValue: 'Back' }),
    nameRequired: t('acceptance.public.nameRequired', { defaultValue: 'Enter your name to accept.' }),
    commentRequired: t('acceptance.public.commentRequired', { defaultValue: 'Enter a reason for declining.' }),
    error: t('acceptance.public.error', { defaultValue: 'Something went wrong. Please try again.' }),
    acceptedTitle: t('acceptance.public.acceptedTitle', { defaultValue: 'Thank you, this is accepted' }),
    acceptedBody: t('acceptance.public.acceptedBody', { defaultValue: 'Your acceptance has been recorded. You can close this page.' }),
    declinedTitle: t('acceptance.public.declinedTitle', { defaultValue: 'Your response was sent' }),
    declinedBody: t('acceptance.public.declinedBody', { defaultValue: 'You declined. The sender has been notified.' }),
    changed: t('acceptance.public.changed', { defaultValue: 'The agreement has changed. Please reload this page.' }),
  };

  return <AcceptanceForm token={token} view={view} labels={labels} />;
}
