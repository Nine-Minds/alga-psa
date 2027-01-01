import { Suspense } from 'react';
import { loadContactsPage } from '@alga-psa/clients/actions';
import { ContactsLayout } from '@alga-psa/clients';
import type { Metadata } from 'next';
import DirectoryListProviders from '../_components/DirectoryListProviders';
import { registerSlaIntegration } from '@alga-psa/msp-composition/tickets/registerSlaIntegration';
import { toListAddress } from '@alga-psa/ui/lib/listAddress';
import { getServerTranslation } from '@alga-psa/ui/lib/i18n/serverOnly';

export async function generateMetadata(): Promise<Metadata> {
  const { t } = await getServerTranslation(undefined, 'metadata');

  return {
    title: t('msp.contacts.title', { defaultValue: 'Contacts' }),
  };
}

async function ContactsContent({ address }: { address: string }) {
  const initialPage = await loadContactsPage(address);
  return (
    <DirectoryListProviders>
      <ContactsLayout uniqueContacts={initialPage.page.contacts} initialPage={initialPage} />
    </DirectoryListProviders>
  );
}

export default async function ContactsPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  registerSlaIntegration();
  const address = toListAddress(await searchParams).toString();
  return (
    <Suspense fallback={<div className="h-control w-64 animate-pulse rounded bg-[rgb(var(--color-skeleton))]" />}>
      <ContactsContent address={address} />
    </Suspense>
  );
}

export const dynamic = 'force-dynamic';
