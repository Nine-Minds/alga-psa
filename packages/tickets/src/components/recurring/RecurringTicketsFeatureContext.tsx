'use client';

import React, { createContext, useContext, type ReactNode } from 'react';

export interface RecurringAssetPickerProps {
  id: string;
  clientId: string;
  value: string[];
  onChange: (assetIds: string[]) => void;
  label: string;
  disabled?: boolean;
}

export interface RecurringAssetTypePickerProps {
  id: string;
  /** Asset type slugs the rule is scoped to. */
  value: string[];
  onChange: (assetTypes: string[]) => void;
  disabled?: boolean;
}

/**
 * Seams to features the tickets package must not import (feature packages may not depend on each
 * other). The composition layer provides them; a seam that is not provided simply hides its control.
 */
export interface RecurringTicketsCrossFeature {
  /** Multi-select of a client's assets, owned by the assets package. */
  renderAssetPicker?: (props: RecurringAssetPickerProps) => ReactNode;
  /**
   * Picks asset types for the rule's scope. The tenant's asset-type registry is the assets package's
   * own vocabulary — it is what every asset screen names types from, custom ones included — so the
   * rule builder asks for it through this seam rather than inventing a second list.
   */
  renderAssetTypePicker?: (props: RecurringAssetTypePickerProps) => ReactNode;
}

const RecurringTicketsCrossFeatureContext = createContext<RecurringTicketsCrossFeature>({});

export function RecurringTicketsCrossFeatureProvider({
  value, children,
}: { value: RecurringTicketsCrossFeature; children: ReactNode }) {
  return (
    <RecurringTicketsCrossFeatureContext.Provider value={value}>{children}</RecurringTicketsCrossFeatureContext.Provider>
  );
}

export function useRecurringTicketsCrossFeature(): RecurringTicketsCrossFeature {
  return useContext(RecurringTicketsCrossFeatureContext);
}
