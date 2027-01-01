import type { Metadata } from 'next';
import { getServerTranslation } from '@alga-psa/ui/lib/i18n/serverOnly';
import { ListPage, ListPageHeading } from '@alga-psa/ui/components/ListToolbar';
import { PageHeaderActionsOutlet, PageHeaderActionsScope } from '@alga-psa/ui/components/PageHeaderActions';
import QuoteDocumentTemplatesPage from '@alga-psa/billing/components/billing-dashboard/quotes/QuoteDocumentTemplatesPage';

export async function generateMetadata(): Promise<Metadata> {
  const { t } = await getServerTranslation(undefined, 'metadata');

  return {
    title: t('msp.quoteDocumentTemplates.title', { defaultValue: 'Quote layouts' }),
  };
}

export default async function QuoteDocumentTemplatesRoute() {
  const { t } = await getServerTranslation(undefined, 'metadata');

  return (
    <PageHeaderActionsScope>
      <ListPage>
        <ListPageHeading
          title={t('msp.quoteDocumentTemplates.title', { defaultValue: 'Quote layouts' })}
          actions={<PageHeaderActionsOutlet />}
        />
        <QuoteDocumentTemplatesPage />
      </ListPage>
    </PageHeaderActionsScope>
  );
}

export const dynamic = 'force-dynamic';
