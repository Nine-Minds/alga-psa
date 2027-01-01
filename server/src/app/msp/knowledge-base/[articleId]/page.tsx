import type { Metadata } from 'next';
import { redirect } from 'next/navigation';
import { getServerTranslation } from '@alga-psa/ui/lib/i18n/serverOnly';

export async function generateMetadata(): Promise<Metadata> {
  const { t } = await getServerTranslation(undefined, 'metadata');

  return {
    title: t('msp.knowledgeBase.title', { defaultValue: 'Knowledge base' }),
  };
}

/** The address the search index stores for an article; articles open on the knowledge base page. */
export default async function KBArticleRedirectPage({ params }: { params: Promise<{ articleId: string }> }) {
  const { articleId } = await params;
  redirect(`/msp/knowledge-base?article=${encodeURIComponent(articleId)}`);
}
