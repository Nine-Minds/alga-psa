import { Suspense } from 'react';
import { loadContactsPage } from '@alga-psa/clients/actions';
import { ContactsLayout } from '@alga-psa/clients';
import type { Metadata } from 'next';
import DirectoryListProviders from '../_components/DirectoryListProviders';
import { registerSlaIntegration } from '@alga-psa/msp-composition/tickets/registerSlaIntegration';
import { getServerTranslation } from '@alga-psa/ui/lib/i18n/serverOnly';

export async function generateMetadata(): Promise<Metadata> {
  const { t } = await getServerTranslation(undefined, 'metadata');

  return {
    title: t('msp.contacts.title', { defaultValue: 'Contacts' }),
  };
}

async function ContactsContent({ view }: { view?: string }) {
  const initialPage = await loadContactsPage(view);
  return (
    <DirectoryListProviders>
      <ContactsLayout uniqueContacts={initialPage.page.contacts} initialPage={initialPage} />
    </DirectoryListProviders>
  );
}

export default async function ContactsPage({
  searchParams,
}: {
  searchParams: Promise<{ view?: string | string[] }>;
}) {
  registerSlaIntegration();
  const { view } = await searchParams;
  return (
    <Suspense fallback={<div className="h-10 w-64 animate-pulse rounded bg-[rgb(var(--color-skeleton))]" />}>
      <ContactsContent view={Array.isArray(view) ? view[0] : view} />
    </Suspense>
  );
}

export const dynamic = 'force-dynamic';
