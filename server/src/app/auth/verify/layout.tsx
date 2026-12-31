import { Metadata } from 'next';
import { PublicPage } from '@alga-psa/ui/components/PublicPage';
import { getServerTranslation } from '@alga-psa/ui/lib/i18n/serverOnly';

export async function generateMetadata(): Promise<Metadata> {
  const { t } = await getServerTranslation(undefined, 'metadata');

  return {
    title: t('auth.verify.layout.title', { defaultValue: 'Verify email' }),
    description: t('auth.verify.layout.description', { defaultValue: 'Verify your email address to complete registration' }),
  };
}

export default function VerifyLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  return (
    <PublicPage className="bg-[rgb(var(--color-border-100))]">{children}</PublicPage>
  );
}
