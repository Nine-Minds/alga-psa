'use client';

import React, { useState } from 'react';
import { useRouter } from 'next/navigation';
import type { IContact, IContactGroup } from '@alga-psa/types';
import { Tabs, TabsList, TabsTrigger } from '@alga-psa/ui/components/Tabs';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import Contacts, { type ContactsPageData } from './Contacts';
import ContactGroups from './ContactGroups';

interface ContactsTabsShellProps {
  /** Which tab the route seeds: individuals at /msp/contacts, groups at /msp/contacts/groups. */
  initialTab: 'individuals' | 'groups';
  /** Required when initialTab is 'individuals'; the groups route swaps in via navigation. */
  initialContacts?: IContact[];
  /** Server-seeded page payload for the paginated individuals list (main's directory loading). */
  initialPage?: ContactsPageData;
  /** Required when initialTab is 'groups'. */
  initialGroups?: IContactGroup[];
  clientId?: string;
  preSelectedClientId?: string;
}

/**
 * The Contacts screen: one heading with Individuals / Groups tabs, styled
 * like the billing drawer's General / Contracts / Tax rates tabs. Each tab
 * is its own route so the sidebar entry stays a single menu item while both
 * screens deep-link cleanly; switching tabs navigates instead of fetching
 * the other tab's seed query on every page load.
 */
export default function ContactsTabsShell({
  initialTab,
  initialContacts,
  initialPage,
  initialGroups,
  clientId,
  preSelectedClientId,
}: ContactsTabsShellProps) {
  const { t } = useTranslation('msp/contacts');
  const router = useRouter();
  // State mirrors the route; navigation re-seeds the other tab from its own
  // server component, so this never diverges from the URL.
  const [activeTab, setActiveTab] = useState<'individuals' | 'groups'>(initialTab);

  const handleTabChange = (value: 'individuals' | 'groups') => {
    if (value === activeTab) return;
    setActiveTab(value);
    router.push(value === 'groups' ? '/msp/contacts/groups' : '/msp/contacts');
  };

  return (
    <div>
      <div className="px-6 pt-6">
        <h1 className="text-2xl font-bold mb-3">
          {t('contactsPage.heading', { defaultValue: 'Contacts' })}
        </h1>
        <Tabs value={activeTab} onValueChange={(value) => handleTabChange(value as 'individuals' | 'groups')}>
          <TabsList>
            <TabsTrigger
              id="contacts-tab-individuals"
              value="individuals"
            >
              {t('contactsPage.tabs.individuals', { defaultValue: 'Individuals' })}
            </TabsTrigger>
            <TabsTrigger
              id="contacts-tab-groups"
              value="groups"
            >
              {t('contactsPage.tabs.groups', { defaultValue: 'Groups' })}
            </TabsTrigger>
          </TabsList>
        </Tabs>
      </div>
      {activeTab === 'individuals' ? (
        <Contacts
          initialContacts={initialContacts ?? []}
          initialPage={initialPage}
          clientId={clientId}
          preSelectedClientId={preSelectedClientId}
          hideHeading
          contained
        />
      ) : (
        <ContactGroups initialGroups={initialGroups ?? []} hideHeading contained />
      )}
    </div>
  );
}
