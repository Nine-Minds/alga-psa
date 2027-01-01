import { Suspense } from 'react';
import { loadClientsPage } from '@alga-psa/clients/actions';
import { Clients } from '@alga-psa/clients';
import type { Metadata } from 'next';
import DirectoryListProviders from '../_components/DirectoryListProviders';
import { registerSlaIntegration } from '@alga-psa/msp-composition/tickets/registerSlaIntegration';
import { toListAddress } from '@alga-psa/ui/lib/listAddress';
import { getServerTranslation } from '@alga-psa/ui/lib/i18n/serverOnly';

export async function generateMetadata(): Promise<Metadata> {
  const { t } = await getServerTranslation(undefined, 'metadata');

  return {
    title: t('msp.clients.title', { defaultValue: 'Clients' }),
  };
}

async function ClientsContent({ address }: { address: string }) {
  const initial = await loadClientsPage(address).catch((error) => {
    console.error('Error bootstrapping Clients:', error);
    return undefined;
  });
  return (
    <DirectoryListProviders>
      <Clients initial={initial} />
    </DirectoryListProviders>
  );
}

export default async function ClientsPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  registerSlaIntegration();
  const address = toListAddress(await searchParams).toString();
  return (
    <Suspense
      fallback={
        <div className="h-control w-64 animate-pulse rounded bg-[rgb(var(--color-skeleton))]" />
      }
    >
      <ClientsContent address={address} />
    </Suspense>
  );
}
