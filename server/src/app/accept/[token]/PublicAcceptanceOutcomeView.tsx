import { Card } from '@alga-psa/ui/components/Card';
import { getServerTranslation, resolveRequestLocale } from '@alga-psa/ui/lib/i18n/serverOnly';
import { PublicPage } from '@alga-psa/ui/components/PublicPage';

export type AcceptanceOutcomeKey = 'invalid' | 'expired' | 'revoked' | 'used' | 'decided' | 'rate_limited';

const DEFAULTS: Record<AcceptanceOutcomeKey, { title: string; body: string }> = {
  invalid: { title: "This link isn't available", body: 'The link may be mistyped or may no longer be active.' },
  expired: { title: 'This link has expired', body: 'For security, acceptance links stop working after a while. Ask the sender for a new one.' },
  revoked: { title: 'This link was replaced', body: 'A newer link has been sent. Please use the link in the latest email.' },
  used: { title: 'This link has already been used', body: 'A response has already been recorded for this link.' },
  decided: { title: 'This has already been answered', body: 'A response has already been recorded, so it can no longer be changed from this link.' },
  rate_limited: { title: 'Too many attempts', body: 'Please wait a few minutes and try again.' },
};

/**
 * Terminal state for every non-ok token outcome. It takes ONLY the outcome: no tenant, holder or item
 * data can reach it, so it cannot render any.
 */
export default async function PublicAcceptanceOutcomeView({ outcome }: { outcome: AcceptanceOutcomeKey }) {
  const { t } = await getServerTranslation(await resolveRequestLocale(), 'msp/assets');
  return (
    <PublicPage width="message">
      <Card className="w-full space-y-block p-empty text-center" id="public-acceptance-outcome">
        <h1 className="text-xl font-semibold" data-outcome={outcome}>
          {t(`acceptance.public.outcome.${outcome}.title`, { defaultValue: DEFAULTS[outcome].title })}
        </h1>
        <p className="text-sm text-muted-foreground">
          {t(`acceptance.public.outcome.${outcome}.body`, { defaultValue: DEFAULTS[outcome].body })}
        </p>
        <p className="text-sm">
          {t('acceptance.public.outcome.help', { defaultValue: 'Need help? Reply to the email you received this link in.' })}
        </p>
      </Card>
    </PublicPage>
  );
}
