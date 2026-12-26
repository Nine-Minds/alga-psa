'use client';

import type React from 'react';
import type { MarketplaceCostSourceKind } from '../../lib/integrations/marketplace/catalogMappingContracts';
import type { MarketplaceSpreadsheetMonetaryDestination } from '../../lib/integrations/marketplace/spreadsheetImportService';
export type { MarketplaceSpreadsheetMonetaryDestination };

export interface MarketplacePriceBookPreviewRowView {
  sourceRow: number;
  matchStatus: 'matched' | 'unmatched' | 'ambiguous';
  productName: string | null;
  productSku: string | null;
  vendorName: string | null;
  offerCode: string | null;
  offerName: string | null;
  billingTerm: string | null;
  commitmentTerm: string | null;
  unitOfMeasure: string;
  effectiveDate: string;
  wholesaleCost: string | null;
  wholesaleCurrency: string | null;
  suggestedRetail: string | null;
  suggestedRetailCurrency: string | null;
  sellPrices: Array<{
    header: string;
    currency: string | null;
    amountText: string;
    minorUnits: number | null;
    error: string | null;
  }>;
  existingOfferAuthorityPolicy: MarketplaceCostSourceKind | null;
  selectedAuthorityPolicy: MarketplaceCostSourceKind | null;
  competingSources: MarketplaceCostSourceKind[];
  requiresAuthorityChoice: boolean;
  validationError: string | null;
  refusedWholesaleCost?: { text: string; reason: string };
  refusedSuggestedRetail?: { text: string; reason: string };
}

export interface MarketplacePriceBookPreviewData {
  monetaryDestinations: MarketplaceSpreadsheetMonetaryDestination[];
  rows: MarketplacePriceBookPreviewRowView[];
  summary: {
    totalRows: number;
    wholesaleRows: number;
    matchedProducts: number;
    unmatchedProducts: number;
    ambiguousProducts: number;
    authorityConflicts: number;
    invalidRows: number;
  };
  hasUnresolvedAuthorityConflicts: boolean;
  previewToken: string;
}

export interface MarketplaceMonetaryDestinationsBannerProps {
  destinations: MarketplaceSpreadsheetMonetaryDestination[];
}

export interface MarketplacePriceBookPreviewPanelProps {
  preview: MarketplacePriceBookPreviewData;
  busy?: boolean;
  onSelectDefaultAuthority?: (policy: MarketplaceCostSourceKind) => void;
  onSelectRowAuthority?: (sourceRow: number, policy: MarketplaceCostSourceKind) => void;
}

/** Community Edition (CE) inert stub. Imports nothing from `ee/`. */
export function MarketplaceMonetaryDestinationsBanner(
  _props: MarketplaceMonetaryDestinationsBannerProps
): React.JSX.Element | null {
  return null;
}

/** Community Edition (CE) inert stub. Imports nothing from `ee/`. */
export default function MarketplacePriceBookPreviewPanel(
  _props: MarketplacePriceBookPreviewPanelProps
): React.JSX.Element | null {
  return null;
}
