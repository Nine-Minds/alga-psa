'use client';

import type React from 'react';

export interface ContractItemMarketplacePanelProps {
  clientContractId: string;
  contractLineId: string;
  serviceId: string;
  configId?: string | null;
  disabled?: boolean;
  onApplied?: () => void;
}

/** Community Edition (CE) inert stub. Imports nothing from `ee/`. */
export default function ContractItemMarketplacePanel(
  _props: ContractItemMarketplacePanelProps
): React.JSX.Element | null {
  return null;
}
