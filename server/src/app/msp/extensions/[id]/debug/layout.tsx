import type { Metadata } from 'next';
import SectionPageEdge from '../../../_components/SectionPageEdge';
import { getServerTranslation } from '@alga-psa/ui/lib/i18n/serverOnly';

export async function generateMetadata(): Promise<Metadata> {
  const { t } = await getServerTranslation(undefined, 'metadata');

  return {
    title: t('msp.extensions.detail.debug.layout.title', { defaultValue: 'Extension debug' }),
  };
}

export default function Layout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  return <SectionPageEdge>{children}</SectionPageEdge>;
}
