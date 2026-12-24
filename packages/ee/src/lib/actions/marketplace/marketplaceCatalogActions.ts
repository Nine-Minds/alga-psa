'use server';

/**
 * Community Edition (CE) inert stubs for Enterprise marketplace catalog &
 * pricing policy server actions. Imports nothing from `ee/`.
 */
import { actionError, type ActionMessageError } from '@alga-psa/ui/lib/errorHandling';
import type { MarketplaceCostSourceKind } from '../../integrations/marketplace/catalogMappingContracts';
import type {
  MarketplacePricingMode,
  MarketplaceRepricingTiming,
} from '../../integrations/marketplace/pricingPolicyContracts';
import type { MarketplacePricingPolicyVersionRow } from '../../integrations/marketplace/pricingPolicyRepository';
import type {
  ApplyCatalogPricingPublicationResult,
  CatalogPricingPublicationPreview,
  MarketplacePricingPublicationRow,
  MarketplacePricingReviewIssueRow,
} from '../../integrations/marketplace/pricingPublicationService';

export type MarketplaceActionError = ActionMessageError;

export interface MarketplaceVendorOption {
  vendorId: string;
  vendorName: string;
}

export interface ProductSupplierOfferSummary {
  supplierOfferId: string;
  offerKey: string;
  offerName: string;
  externalOfferCode: string | null;
  vendorId: string | null;
  vendorName: string | null;
  billingTerm: string | null;
  commitmentTerm: string | null;
  unitOfMeasure: string | null;
  currencyCode: string | null;
  mappingStatus: 'mapped' | 'unmapped' | 'ambiguous' | 'archived';
  costAuthorityPolicy: MarketplaceCostSourceKind | null;
  effectiveCostStatus: 'resolved' | 'missing' | 'authority_conflict' | 'currency_conflict';
  effectiveUnitCost: string | null;
  effectiveCurrencyCode: string | null;
  effectiveUnit: string | null;
  effectiveStart: string | null;
  governingSource: MarketplaceCostSourceKind | null;
  competingSources: MarketplaceCostSourceKind[];
  costResolutionReason: string | null;
  suggestedRetailReference: { amount: string; currencyCode: string } | null;
  costEntries: Array<{
    costEntryId: string;
    sourceKind: MarketplaceCostSourceKind;
    finality: 'estimated' | 'final';
    entryKind: 'unit_cost' | 'statement_charge';
    unitCost: string | null;
    currencyCode: string;
    unit: string;
    effectiveStart: string;
    effectiveEnd: string | null;
    observedAt: string;
    attributedBy: string | null;
    attributionNote: string | null;
    status: 'active' | 'superseded' | 'void';
  }>;
}

export interface MarketplacePricingPolicyWithVersions {
  policy: {
    policyId: string;
    policyKey: string;
    displayName: string;
    description: string | null;
    status: 'active' | 'archived';
  };
  effectiveVersion: MarketplacePricingPolicyVersionRow | null;
  versions: MarketplacePricingPolicyVersionRow[];
}

export interface ProductPricingAssignmentSummary {
  assignmentId: string;
  policyId: string | null;
  policyName: string | null;
  pricingMode: MarketplacePricingMode | null;
  rateDecimal: string | null;
  fixedUnitPrice: string | null;
  fixedCurrencyCode: string | null;
  supplierOfferId: string | null;
  supplierOfferLabel: string | null;
  costAuthorityPolicy: MarketplaceCostSourceKind | null;
  repricingTimingOverride: MarketplaceRepricingTiming | null;
  effectiveStart: string;
  effectiveEnd: string | null;
  status: 'active' | 'inactive' | 'archived';
}

export interface ProductMarketplaceOverview {
  serviceId: string;
  productName: string;
  sku: string | null;
  unitOfMeasure: string;
  offers: ProductSupplierOfferSummary[];
  unmappedOffers: Array<{
    supplierOfferId: string;
    offerName: string;
    externalOfferCode: string | null;
    vendorName: string | null;
    billingTerm: string | null;
    commitmentTerm: string | null;
  }>;
  vendors: MarketplaceVendorOption[];
  activeAssignment: ProductPricingAssignmentSummary | null;
  policies: MarketplacePricingPolicyWithVersions[];
  recentPublications: MarketplacePricingPublicationRow[];
  openReviewIssues: MarketplacePricingReviewIssueRow[];
}

export interface LinkSupplierOfferInput {
  serviceId: string;
  existingSupplierOfferId?: string | null;
  vendorId?: string | null;
  offerName?: string;
  externalOfferCode?: string | null;
  billingTerm?: string | null;
  commitmentTerm?: string | null;
  unitOfMeasure?: string | null;
  currencyCode?: string | null;
  costAuthorityPolicy?: MarketplaceCostSourceKind | null;
}

export interface RecordManualSupplierCostActionInput {
  supplierOfferId: string;
  unitCost: string;
  currencyCode: string;
  unit: string;
  effectiveStart: string;
  effectiveEnd?: string | null;
  attributionNote: string;
}

export interface CreatePricingPolicyActionInput {
  policyKey?: string;
  displayName: string;
  description?: string | null;
  pricingMode: MarketplacePricingMode;
  rateDecimal?: string | null;
  fixedUnitPrice?: string | null;
  currencyCode?: string | null;
  unitOfMeasure?: string | null;
  costAuthorityPolicy?: MarketplaceCostSourceKind | null;
  repricingTiming?: MarketplaceRepricingTiming;
  autoApply?: boolean;
  effectiveStart?: string;
  effectiveEnd?: string | null;
}

export interface CreatePricingPolicyVersionActionInput {
  policyId: string;
  pricingMode: MarketplacePricingMode;
  rateDecimal?: string | null;
  fixedUnitPrice?: string | null;
  currencyCode?: string | null;
  unitOfMeasure?: string | null;
  costAuthorityPolicy?: MarketplaceCostSourceKind | null;
  repricingTiming?: MarketplaceRepricingTiming;
  autoApply?: boolean;
  effectiveStart?: string;
  effectiveEnd?: string | null;
}

export interface AssignProductPricingPolicyActionInput {
  serviceId: string;
  policyId: string;
  supplierOfferId?: string | null;
  costAuthorityPolicy?: MarketplaceCostSourceKind | null;
  repricingTimingOverride?: MarketplaceRepricingTiming | null;
  effectiveStart?: string;
  replaceActiveAssignment?: boolean;
}

export interface ProductCatalogPricingActionInput {
  serviceId: string;
  effectiveDate?: string;
  asOf?: string;
  supplierOfferId?: string | null;
  costAuthorityOverride?: MarketplaceCostSourceKind | null;
  targetCurrencyCode?: string | null;
  expectedPreviewToken?: string | null;
}

const EDITION_ERROR = () =>
  actionError('Marketplace core requires Alga PSA Pro / Enterprise Edition.');

export async function getProductMarketplaceOverviewAction(
  _serviceId: string,
  _options?: { asOf?: string }
): Promise<ProductMarketplaceOverview | MarketplaceActionError> {
  return EDITION_ERROR();
}

export async function linkSupplierOfferToProductAction(
  _input: LinkSupplierOfferInput
): Promise<{ supplierOfferId: string } | MarketplaceActionError> {
  return EDITION_ERROR();
}

export async function setOfferCostAuthorityPolicyAction(
  _supplierOfferId: string,
  _costAuthorityPolicy: MarketplaceCostSourceKind | null
): Promise<{ supplierOfferId: string; costAuthorityPolicy: MarketplaceCostSourceKind | null } | MarketplaceActionError> {
  return EDITION_ERROR();
}

export async function recordManualSupplierCostAction(
  _input: RecordManualSupplierCostActionInput
): Promise<{ costEntryId: string; created: boolean } | MarketplaceActionError> {
  return EDITION_ERROR();
}

export async function listPricingPoliciesWithVersionsAction(
  _options?: { includeArchived?: boolean; asOf?: string }
): Promise<MarketplacePricingPolicyWithVersions[] | MarketplaceActionError> {
  return EDITION_ERROR();
}

export async function createPricingPolicyAction(
  _input: CreatePricingPolicyActionInput
): Promise<{ policyId: string; policyVersionId: string } | MarketplaceActionError> {
  return EDITION_ERROR();
}

export async function createPricingPolicyVersionAction(
  _input: CreatePricingPolicyVersionActionInput
): Promise<{ policyVersionId: string; versionNumber: number } | MarketplaceActionError> {
  return EDITION_ERROR();
}

export async function archivePricingPolicyAction(
  _policyId: string
): Promise<{ policyId: string; status: string } | MarketplaceActionError> {
  return EDITION_ERROR();
}

export async function assignProductPricingPolicyAction(
  _input: AssignProductPricingPolicyActionInput
): Promise<{ assignmentId: string } | MarketplaceActionError> {
  return EDITION_ERROR();
}

export async function deactivatePricingPolicyAssignmentAction(
  _assignmentId: string
): Promise<{ assignmentId: string } | MarketplaceActionError> {
  return EDITION_ERROR();
}

export async function previewProductCatalogPricingAction(
  _input: ProductCatalogPricingActionInput
): Promise<CatalogPricingPublicationPreview | MarketplaceActionError> {
  return EDITION_ERROR();
}

export async function applyProductCatalogPricingAction(
  _input: ProductCatalogPricingActionInput
): Promise<ApplyCatalogPricingPublicationResult | MarketplaceActionError> {
  return EDITION_ERROR();
}
