import Image from "next/image";
import type { Metadata } from 'next';
import { getServerTranslation } from '@alga-psa/ui/lib/i18n/serverOnly';

export async function generateMetadata(): Promise<Metadata> {
  const { t } = await getServerTranslation(undefined, 'metadata');

  return {
    title: t('msp.chat.title', { defaultValue: 'Chat' }),
  };
}

export default async function Home() {
  const { t } = await getServerTranslation(undefined, 'metadata');

  return (
    <>
      {t('msp.chat.title', { defaultValue: 'Chat' })}
    </>
  );
}
