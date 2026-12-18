'use client';

import React, { useState } from 'react';
import type { IClientWithLocation } from '@alga-psa/types';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@alga-psa/ui/components/Tabs';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import ClientContactsList from './ClientContactsList';
import ClientContactGroupsList from './ClientContactGroupsList';

interface ClientContactsTabsShellProps {
  client: IClientWithLocation;
}

/**
 * The Contacts focus view inside the client flyout: Individuals / Groups tabs
 * owned by the content itself, styled like the billing drawer's
 * General / Contracts / Tax rates tabs. The flyout rail only ever shows the
 * single Contacts entry because the rail never sees these inner tabs.
 */
export default function ClientContactsTabsShell({ client }: ClientContactsTabsShellProps) {
  const { t } = useTranslation('msp/clients');
  const [activeTab, setActiveTab] = useState<'individuals' | 'groups'>('individuals');

  return (
    <div className="bg-[rgb(var(--color-card))] p-6 rounded-lg shadow-sm">
      <Tabs value={activeTab} onValueChange={(value) => setActiveTab(value as 'individuals' | 'groups')} className="w-full">
        <TabsList className="mb-4">
          <TabsTrigger value="individuals">
            {t('clientDetails.individuals', { defaultValue: 'Individuals' })}
          </TabsTrigger>
          <TabsTrigger value="groups">
            {t('clientDetails.groups', { defaultValue: 'Groups' })}
          </TabsTrigger>
        </TabsList>
        <TabsContent value="individuals">
          <ClientContactsList
            clientId={client.client_id}
            client={client}
          />
        </TabsContent>
        <TabsContent value="groups">
          <ClientContactGroupsList
            clientId={client.client_id}
            locationCountryCode={client.location_country_code ?? undefined}
          />
        </TabsContent>
      </Tabs>
    </div>
  );
}
