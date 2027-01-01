'use client';

import type React from 'react';

export interface ProductMarketplacePanelProps {
  serviceId: string;
  onCatalogPriceApplied?: () => void;
}

/** Community Edition (CE) inert stub. Imports nothing from `ee/`. */
export default function ProductMarketplacePanel(
  _props: ProductMarketplacePanelProps
): React.JSX.Element | null {
  return null;
}
