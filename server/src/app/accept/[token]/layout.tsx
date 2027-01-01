import type { Metadata } from 'next';
import { getServerTranslation, resolveRequestLocale } from '@alga-psa/ui/lib/i18n/serverOnly';

// Public, token-in-URL surface: the URL is a bearer credential. Keep it out of search indexes and
// Referer headers (middleware sets the matching response headers too). The title is localised like the
// page body (request locale); resolving the token here would spend its use budget a second time.
export async function generateMetadata(): Promise<Metadata> {
  const { t } = await getServerTranslation(await resolveRequestLocale(), 'msp/assets');
  return {
    title: t('acceptance.public.title', { defaultValue: 'Equipment acceptance' }),
    robots: { index: false, follow: false },
    referrer: 'no-referrer',
  };
}

// Intentionally no portal chrome: no nav, no session-bound providers.
export default function PublicAcceptanceLayout({ children }: Readonly<{ children: React.ReactNode }>) {
  return <main className="min-h-screen bg-background text-foreground">{children}</main>;
}
