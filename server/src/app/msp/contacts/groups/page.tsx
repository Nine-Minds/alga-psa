// server/src/app/msp/contacts/groups/page.tsx
import React from 'react';
import type { Metadata } from 'next';
import type { IContactGroup } from '@alga-psa/types';
import { getAllContactGroups } from '@alga-psa/clients/actions';
import { ContactsTabsShell } from '@alga-psa/clients';
import { getServerTranslation } from '@alga-psa/ui/lib/i18n/serverOnly';
import { isActionMessageError, isActionPermissionError } from '@alga-psa/ui/lib/errorHandling';
import DirectoryListProviders from '../../_components/DirectoryListProviders';

export async function generateMetadata(): Promise<Metadata> {
  const { t } = await getServerTranslation(undefined, 'metadata');

  return {
    title: t('msp.contacts.groups.title', { defaultValue: 'Contact Groups' }),
  };
}

export default async function ContactGroupsPage() {
  const groups = await getAllContactGroups();
  const initialGroups: IContactGroup[] =
    isActionMessageError(groups) || isActionPermissionError(groups) ? [] : (groups as IContactGroup[]);

  // Same providers as the Individuals tab: without a mounted DrawerOutlet, member/group quick
  // views and the client drawer update drawer state but render nothing until another route.
  return (
    <DirectoryListProviders>
      <ContactsTabsShell initialTab="groups" initialGroups={initialGroups} />
    </DirectoryListProviders>
  );
}

export const dynamic = 'force-dynamic';
