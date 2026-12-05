import { Suspense } from 'react';
import { loadClientLogoThumbnailStreams } from '@/lib/loadClientLogoThumbnails';
import { loadDirectoryClientPage } from './loadDirectoryClientPage';
import { withoutInlineLogos } from './projectDirectoryClientRows';
import { loadClientsPage } from '@alga-psa/clients/actions';
import { Clients } from '@alga-psa/clients';
import type { Metadata } from 'next';
import DirectoryListProviders from '../_components/DirectoryListProviders';
import { registerSlaIntegration } from '@alga-psa/msp-composition/tickets/registerSlaIntegration';
import { getServerTranslation } from '@alga-psa/ui/lib/i18n/serverOnly';

export async function generateMetadata(): Promise<Metadata> {
  const { t } = await getServerTranslation(undefined, 'metadata');

  return {
    title: t('msp.clients.title', { defaultValue: 'Clients' }),
  };
}

async function ClientsContent({ view }: { view?: string }) {
  const initial = await loadClientsPage(view, false).catch((error) => {
    console.error('Error bootstrapping Clients:', error);
    return undefined;
  });
  const initialPage = initial?.page;
  const seeded = initial && initialPage ? {
    ...initial,
    page: {
      ...initialPage,
      clients: withoutInlineLogos(initialPage.clients),
      logoThumbnails: loadClientLogoThumbnailStreams(initialPage.clients.map((client) => client.client_id)).catch(() => ({})),
    },
  } : initial;
  return (
    <DirectoryListProviders>
      <Clients initial={seeded} loadPageAction={loadDirectoryClientPage} />
    </DirectoryListProviders>
  );
}

export default async function ClientsPage({
  searchParams,
}: {
  searchParams: Promise<{ view?: string | string[] }>;
}) {
  registerSlaIntegration();
  const { view } = await searchParams;
  return (
    <Suspense fallback={<div className="h-10 w-64 animate-pulse rounded bg-[rgb(var(--color-skeleton))]" />}>
      <ClientsContent view={Array.isArray(view) ? view[0] : view} />
    </Suspense>
  );
}
