'use server';

/**
 * Community Edition (CE) inert stubs for Enterprise marketplace client
 * allocation and contract-item binding/pricing server actions.
 * Imports nothing from `ee/`.
 */
import { actionError, type ActionMessageError } from '@alga-psa/ui/lib/errorHandling';
import type { MarketplaceCostSourceKind } from '../../integrations/marketplace/catalogMappingContracts';
import type {
  MarketplaceContractItemReconciliationResult,
  MarketplaceQuantityAuthority,
} from '../../integrations/marketplace/contractBindingContracts';
import type { MarketplaceRepricingTiming } from '../../integrations/marketplace/pricingPolicyContracts';
import type {
  ApplyContractItemPricingPublicationResult,
  ContractItemPricingPublicationPreview,
} from '../../integrations/marketplace/pricingPublicationService';

export type MarketplaceClientActionError = ActionMessageError;

export interface ClientAttributedPoolAllocationItem {
  key: string;
  productName: string;
  poolLabel: string;
  allocatedQuantity: string;
  unit: string;
  subjectCount: number;
  effectiveStart: string | null;
  effectiveEnd: string | null;
  confidenceLabel: string | null;
  sourceLabel: string | null;
  hasHeldConflictsForClient: boolean;
  heldConflictCountForClient: number;
  heldConflictQuantityForClient: string;
  segments: Array<{
    segmentStart: string;
    segmentEnd: string;
    allocatedQuantity: string;
    subjectCount: number;
    hasHeldConflictsForClient: boolean;
  }>;
}

export interface ClientAttributedSubscriptionItem {
  key: string;
  productName: string;
  subscriptionLabel: string;
  providerLabel: string;
  billingTerm: string | null;
  commitmentTerm: string | null;
  quantity: string | null;
  unit: string | null;
  effectiveStart: string | null;
  effectiveEnd: string | null;
  status: string;
}

export interface ClientMarketplaceAllocationsPayload {
  asOf: string;
  periodStart: string | null;
  periodEnd: string | null;
  poolAllocations: ClientAttributedPoolAllocationItem[];
  attributedSubscriptions: ClientAttributedSubscriptionItem[];
  hasAnyHeldConflicts: boolean;
  totalHeldConflictCount: number;
}

export interface ContractItemMarketplaceContext {
  clientContractId: string;
  contractLineId: string;
  serviceId: string;
  configId: string | null;
  productName: string;
  unitOfMeasure: string;
  currencyCode: string;
  defaultNextPeriodStart: string;
  defaultNextPeriodEnd: string;
  renewalDate: string | null;
  activeBinding: {
    bindingId: string;
    quantityAuthority: MarketplaceQuantityAuthority;
    subjectMappingId: string | null;
    subjectLabel: string | null;
    supplierOfferId: string | null;
    supplierOfferLabel: string | null;
    costAuthorityPolicy: MarketplaceCostSourceKind | null;
    measure: string;
    unitOfMeasure: string;
    staleAfterMs: number | null;
    effectiveStart: string;
    effectiveEnd: string | null;
    status: 'active' | 'inactive' | 'archived';
  } | null;
  pricingControl: {
    mode: 'inherit_product' | 'contract_policy' | 'fixed_rate';
    precedenceSource: string;
    activeContractAssignmentId: string | null;
    policyId: string | null;
    policyName: string | null;
    inheritedProductPolicyName: string | null;
    fixedUnitPrice: string | null;
    fixedCurrencyCode: string | null;
    supplierOfferId: string | null;
    costAuthorityPolicy: MarketplaceCostSourceKind | null;
    repricingTimingOverride: MarketplaceRepricingTiming | null;
  };
  availableSubjectMappings: Array<{
    subjectMappingId: string;
    subjectFamily: 'pool' | 'subscription_term';
    label: string;
    unitOfMeasure: string | null;
  }>;
  availableSupplierOffers: Array<{
    supplierOfferId: string;
    label: string;
    currencyCode: string | null;
    unitOfMeasure: string | null;
  }>;
  availablePolicies: Array<{
    policyId: string;
    displayName: string;
    pricingMode: string | null;
    rateDecimal: string | null;
    currencyCode: string | null;
    repricingTiming: MarketplaceRepricingTiming | null;
  }>;
}

export interface SaveContractItemBindingActionInput {
  clientContractId: string;
  contractLineId: string;
  serviceId: string;
  configId?: string | null;
  quantityAuthority: MarketplaceQuantityAuthority;
  subjectMappingId?: string | null;
  supplierOfferId?: string | null;
  costAuthorityPolicy?: MarketplaceCostSourceKind | null;
  measure: string;
  unitOfMeasure: string;
  staleAfterMs?: number | null;
  effectiveStart: string;
  effectiveEnd?: string | null;
  replaceBindingId?: string | null;
}

export interface SaveContractItemPricingControlInput {
  clientContractId: string;
  contractLineId: string;
  serviceId: string;
  configId?: string | null;
  mode: 'inherit_product' | 'contract_policy' | 'fixed_rate';
  policyId?: string | null;
  fixedUnitPrice?: string | null;
  fixedCurrencyCode?: string | null;
  fixedUnitOfMeasure?: string | null;
  supplierOfferId?: string | null;
  costAuthorityPolicy?: MarketplaceCostSourceKind | null;
  repricingTimingOverride?: MarketplaceRepricingTiming | null;
  effectiveStart?: string;
}

export interface ContractItemImpactPreviewInput {
  clientContractId: string;
  contractLineId: string;
  serviceId: string;
  configId?: string | null;
  bindingId?: string | null;
  servicePeriodStart?: string;
  servicePeriodEnd?: string;
  renewalDate?: string | null;
  asOf?: string;
  today?: string;
  expectedPreviewToken?: string | null;
}

export interface ContractItemFirstEligiblePeriodPreview {
  clientContractId: string;
  contractLineId: string;
  serviceId: string;
  configId: string | null;
  currencyCode: string;
  servicePeriodStart: string;
  servicePeriodEnd: string;
  reconciliation: MarketplaceContractItemReconciliationResult | null;
  pricingPreview: ContractItemPricingPublicationPreview;
  previewToken: string | null;
  canApplyPricing: boolean;
}

const EDITION_ERROR = () =>
  actionError('Marketplace core requires Alga PSA Pro / Enterprise Edition.');

export async function getClientMarketplaceAllocationsAction(
  _clientId: string,
  _options?: { asOf?: string; periodStart?: string; periodEnd?: string }
): Promise<ClientMarketplaceAllocationsPayload | MarketplaceClientActionError> {
  return EDITION_ERROR();
}

export async function getContractItemMarketplaceContextAction(
  _input: {
    clientContractId: string;
    contractLineId: string;
    serviceId: string;
    configId?: string | null;
    asOf?: string;
  }
): Promise<ContractItemMarketplaceContext | MarketplaceClientActionError> {
  return EDITION_ERROR();
}

export async function saveContractItemBindingAction(
  _input: SaveContractItemBindingActionInput
): Promise<{ bindingId: string } | MarketplaceClientActionError> {
  return EDITION_ERROR();
}

export async function deactivateContractItemBindingAction(
  _clientContractId: string,
  _bindingId: string
): Promise<{ bindingId: string } | MarketplaceClientActionError> {
  return EDITION_ERROR();
}

export async function saveContractItemPricingControlAction(
  _input: SaveContractItemPricingControlInput
): Promise<{ mode: string; assignmentId: string | null } | MarketplaceClientActionError> {
  return EDITION_ERROR();
}

export async function previewContractItemImpactAction(
  _input: ContractItemImpactPreviewInput
): Promise<ContractItemFirstEligiblePeriodPreview | MarketplaceClientActionError> {
  return EDITION_ERROR();
}

export async function applyContractItemImpactAction(
  _input: ContractItemImpactPreviewInput
): Promise<ApplyContractItemPricingPublicationResult | MarketplaceClientActionError> {
  return EDITION_ERROR();
}
