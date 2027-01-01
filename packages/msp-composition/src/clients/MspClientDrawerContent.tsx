'use client';

import ClientQuickView, { type ClientQuickViewFields } from '@alga-psa/clients/components/clients/ClientQuickView';
import type { IClient } from '@alga-psa/types';
import type { ClientDrawerOptions } from '@alga-psa/ui';
import { useOptionalClientCrossFeature } from '@alga-psa/clients/context/ClientCrossFeatureContext';
import { MspClientCrossFeatureProvider } from './MspClientCrossFeatureProvider';

export default function MspClientDrawerContent({ client, fields, initialPanel }: {
  client: IClient;
  fields: ClientQuickViewFields;
  initialPanel?: ClientDrawerOptions['initialPanel'];
}) {
  const parent = useOptionalClientCrossFeature();
  return (
    <MspClientCrossFeatureProvider clientCoManagedIntegration={parent?.renderClientCoManagedIntegration}>
      <ClientQuickView
        id="client-drawer-details"
        client={client}
        initialFields={fields}
        isInDrawer={true}
        quickView={true}
        initialPanel={initialPanel}
      />
    </MspClientCrossFeatureProvider>
  );
}
