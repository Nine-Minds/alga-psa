'use client';

import React from 'react';
import type { QuickViewLocationEquipmentRenderProps } from '@alga-psa/clients/context/ClientCrossFeatureContext';
import { HolderEquipmentSection } from '@alga-psa/assets/components/equipment/HolderEquipmentSection';
import { getProjectClientLocationEquipment } from '@alga-psa/projects/actions/projectActions';

export default function MspQuickViewLocationEquipment({
  clientId, locationId, sourceProjectId,
}: QuickViewLocationEquipmentRenderProps) {
  return (
    <HolderEquipmentSection
      id={`client-quick-view-equipment-${locationId}`}
      holderKind="location"
      holderId={locationId}
      variant="embedded"
      scopedSource={{
        key: JSON.stringify([clientId, sourceProjectId]),
        load: () => getProjectClientLocationEquipment(clientId, locationId, sourceProjectId),
      }}
    />
  );
}
