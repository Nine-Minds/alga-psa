'use server';

import type { Knex } from 'knex';
import { withAuth, hasPermission } from '@alga-psa/auth';
import {
  createClientScopeContext,
  type ClientScopeContext,
} from '@alga-psa/authorization/clientScopeAuthorization';
import { createTenantKnex, tenantDb, withTransaction } from '@alga-psa/db';
import { featureFlags } from '@alga-psa/core/server';
import { MARKETPLACE_SUBSCRIPTIONS_FEATURE_FLAG } from '@alga-psa/billing/lib/catalog/marketplaceFlag';
import { todayCalendarDate } from '@alga-psa/billing/lib/catalog/serviceCatalogPricing';
import {
  actionError,
  permissionError,
  type ActionMessageError,
  type ActionPermissionError,
} from '@alga-psa/ui/lib/errorHandling';
import type { IUserWithRoles } from '@alga-psa/types';
import {
  MarketplaceMappingError,
  MarketplacePricingError,
  MarketplacePricingPublicationError,
  applyCatalogPricingPublication,
  archivePricingPolicy,
  assignProductPricingPolicy,
  createPricingPolicy,
  createPricingPolicyVersion,
  deactivatePricingPolicyAssignment,
  listOfferCostEntries,
  listPricingPolicies,
  listPricingPolicyAssignments,
  listPricingPolicyVersions,
  listPricingPublications,
  listPricingReviewIssues,
  listSupplierOffersForProduct,
  mapSupplierOfferToProduct,
  previewCatalogPricingPublication,
  recordManualSupplierCost,
  resolveEffectiveCostsForProduct,
  resolveEffectivePolicyVersionPure,
  setSupplierOfferCostAuthorityPolicy,
  upsertSupplierOffer,
  type ApplyCatalogPricingPublicationResult,
  type CatalogPricingPublicationPreview,
  type MarketplaceCostSourceKind,
  type MarketplaceOfferCostRow,
  type MarketplacePricingMode,
  type MarketplacePricingPolicyAssignmentRow,
  type MarketplacePricingPolicyRow,
  type MarketplacePricingPolicyVersionRow,
  type MarketplacePricingPublicationRow,
  type MarketplacePricingReviewIssueRow,
  type MarketplaceRepricingTiming,
  type MarketplaceSupplierOfferRow,
  type RepricingScheduleContext,
} from '../../integrations/marketplace';

export type MarketplaceActionError = ActionMessageError | ActionPermissionError;

async function authorizeMarketplace(
  user: IUserWithRoles,
  tenant: string,
  requirements: Array<[string, string]>
): Promise<MarketplaceActionError | null> {
  const enabled = await featureFlags.isEnabled(MARKETPLACE_SUBSCRIPTIONS_FEATURE_FLAG, {
    userId: user.user_id,
    tenantId: tenant,
  });
  if (!enabled) {
    return actionError(
      'Marketplace core is not enabled for this account.',
      'msp/billing-settings:marketplace.errors.notEnabled'
    );
  }
  for (const [resource, action] of requirements) {
    if (!(await hasPermission(user, resource, action))) {
      return permissionError(
        `Permission denied: ${resource}:${action} is required.`,
        'msp/billing-settings:marketplace.errors.permissionDenied'
      );
    }
  }
  return null;
}

function handleMarketplaceError(error: unknown, fallbackMessage: string): ActionMessageError {
  if (
    error instanceof MarketplaceMappingError ||
    error instanceof MarketplacePricingError ||
    error instanceof MarketplacePricingPublicationError
  ) {
    return actionError(error.message);
  }
  if (error instanceof Error && error.message) {
    return actionError(error.message);
  }
  return actionError(fallbackMessage);
}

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
  mappingStatus: MarketplaceSupplierOfferRow['mapping_status'];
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
    finality: MarketplaceOfferCostRow['finality'];
    entryKind: MarketplaceOfferCostRow['entry_kind'];
    unitCost: string | null;
    currencyCode: string;
    unit: string;
    effectiveStart: string;
    effectiveEnd: string | null;
    observedAt: string;
    attributedBy: string | null;
    attributionNote: string | null;
    status: MarketplaceOfferCostRow['status'];
  }>;
}

export interface MarketplacePricingPolicyWithVersions {
  policy: {
    policyId: string;
    policyKey: string;
    displayName: string;
    description: string | null;
    status: MarketplacePricingPolicyRow['status'];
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
  status: MarketplacePricingPolicyAssignmentRow['status'];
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

function readSuggestedRetailMetadata(
  metadata: unknown
): { amount: string; currencyCode: string } | null {
  if (!metadata || typeof metadata !== 'object') return null;
  const ref = (metadata as Record<string, unknown>).suggestedRetailReference;
  if (!ref || typeof ref !== 'object') return null;
  const obj = ref as Record<string, unknown>;
  if (typeof obj.amount === 'string' && typeof obj.currencyCode === 'string') {
    return { amount: obj.amount, currencyCode: obj.currencyCode };
  }
  return null;
}

export const getProductMarketplaceOverviewAction = withAuth(
  async (
    user,
    { tenant },
    serviceId: string,
    options: { asOf?: string } = {}
  ): Promise<ProductMarketplaceOverview | MarketplaceActionError> => {
    const denied = await authorizeMarketplace(user, tenant, [
      ['billing', 'read'],
      ['service', 'read'],
    ]);
    if (denied) return denied;

    try {
      const { knex } = await createTenantKnex(tenant);
      const db = tenantDb(knex, tenant);
      const asOf = options.asOf ?? new Date().toISOString();

      const product = await db
        .table('service_catalog')
        .where({ service_id: serviceId, item_kind: 'product' })
        .first<{
          service_id: string;
          service_name: string;
          sku: string | null;
          unit_of_measure: string | null;
        }>('service_id', 'service_name', 'sku', 'unit_of_measure');
      if (!product) {
        return actionError('Catalogue product not found.');
      }

      const [
        linkedOffers,
        effectiveCosts,
        vendorRows,
        unmappedOfferRows,
        assignments,
        policies,
        allRecentPublications,
        openReviewIssues,
      ] = await Promise.all([
        listSupplierOffersForProduct(knex, tenant, serviceId),
        resolveEffectiveCostsForProduct(knex, tenant, { serviceId, asOf }),
        db
          .table('vendors')
          .where({ is_active: true })
          .orderBy('vendor_name', 'asc')
          .select<Array<{ vendor_id: string; vendor_name: string }>>('vendor_id', 'vendor_name'),
        db
          .table('marketplace_supplier_offers')
          .whereNull('service_id')
          .whereNot({ mapping_status: 'archived' })
          .orderBy('offer_name', 'asc')
          .select<MarketplaceSupplierOfferRow[]>('*'),
        listPricingPolicyAssignments(knex, tenant, {
          scopeKind: 'product',
          serviceId,
          status: 'active',
        }),
        listPricingPolicies(knex, tenant, { status: 'active' }),
        listPricingPublications(knex, tenant, {
          scopeKind: 'product',
          serviceId,
        }),
        listPricingReviewIssues(knex, tenant, {
          scopeKind: 'product',
          serviceId,
          status: 'open',
        }),
      ]);
      const recentPublications = allRecentPublications.slice(0, 10);

      const vendorNameById = new Map(vendorRows.map((v) => [v.vendor_id, v.vendor_name]));
      const resolutionByOfferId = new Map(
        effectiveCosts.map((item) => [item.offer.supplier_offer_id, item.resolution])
      );

      const offerSummaries: ProductSupplierOfferSummary[] = await Promise.all(
        linkedOffers.map(async (offer) => {
          const entries = await listOfferCostEntries(knex, tenant, {
            supplierOfferId: offer.supplier_offer_id,
          });
          const resolution = resolutionByOfferId.get(offer.supplier_offer_id);
          const distinctSources = Array.from(
            new Set(
              entries
                .filter((e) => e.status === 'active')
                .map((e) => e.source_kind)
            )
          ).sort() as MarketplaceCostSourceKind[];

          return {
            supplierOfferId: offer.supplier_offer_id,
            offerKey: offer.offer_key,
            offerName: offer.offer_name,
            externalOfferCode: offer.vendor_sku,
            vendorId: offer.vendor_id,
            vendorName: offer.vendor_id ? vendorNameById.get(offer.vendor_id) ?? null : null,
            billingTerm: offer.billing_term,
            commitmentTerm: offer.commitment_term,
            unitOfMeasure: offer.unit_of_measure,
            currencyCode: offer.currency_code,
            mappingStatus: offer.mapping_status,
            costAuthorityPolicy: offer.cost_authority_policy,
            effectiveCostStatus: resolution?.status ?? 'missing',
            effectiveUnitCost: resolution?.effectiveCost?.unit_cost ?? null,
            effectiveCurrencyCode: resolution?.effectiveCost?.currency_code ?? offer.currency_code,
            effectiveUnit: resolution?.effectiveCost?.unit ?? offer.unit_of_measure,
            effectiveStart: resolution?.effectiveCost
              ? new Date(resolution.effectiveCost.effective_start).toISOString()
              : null,
            governingSource: resolution?.governingSource ?? null,
            competingSources:
              resolution?.competingSources && resolution.competingSources.length > 0
                ? [...resolution.competingSources]
                : distinctSources.length > 1
                  ? distinctSources
                  : [],
            costResolutionReason: resolution?.reason ?? null,
            suggestedRetailReference: readSuggestedRetailMetadata(offer.metadata),
            costEntries: entries.map((entry) => ({
              costEntryId: entry.cost_entry_id,
              sourceKind: entry.source_kind,
              finality: entry.finality,
              entryKind: entry.entry_kind,
              unitCost: entry.unit_cost,
              currencyCode: entry.currency_code,
              unit: entry.unit,
              effectiveStart: new Date(entry.effective_start).toISOString(),
              effectiveEnd: entry.effective_end
                ? new Date(entry.effective_end).toISOString()
                : null,
              observedAt: new Date(entry.observed_at).toISOString(),
              attributedBy: entry.attributed_by,
              attributionNote: entry.attribution_note,
              status: entry.status,
            })),
          };
        })
      );

      const policiesWithVersions: MarketplacePricingPolicyWithVersions[] = await Promise.all(
        policies.map(async (policy) => {
          const versions = await listPricingPolicyVersions(knex, tenant, policy.policy_id);
          const effectiveVersion = resolveEffectivePolicyVersionPure(versions, asOf);
          return {
            policy: {
              policyId: policy.policy_id,
              policyKey: policy.policy_key,
              displayName: policy.policy_name,
              description: policy.description,
              status: policy.status,
            },
            effectiveVersion,
            versions,
          };
        })
      );

      const policyById = new Map(policiesWithVersions.map((p) => [p.policy.policyId, p]));
      const offerById = new Map(offerSummaries.map((o) => [o.supplierOfferId, o]));

      const activeRow = assignments[0] ?? null;
      const activePolicy = activeRow?.policy_id ? policyById.get(activeRow.policy_id) ?? null : null;
      const activeOffer = activeRow?.supplier_offer_id
        ? offerById.get(activeRow.supplier_offer_id) ?? null
        : null;

      const activeAssignment: ProductPricingAssignmentSummary | null = activeRow
        ? {
            assignmentId: activeRow.assignment_id,
            policyId: activeRow.policy_id,
            policyName: activePolicy?.policy.displayName ?? null,
            pricingMode: activePolicy?.effectiveVersion?.pricing_mode ?? null,
            rateDecimal: activePolicy?.effectiveVersion?.rate_decimal ?? null,
            fixedUnitPrice: activeRow.fixed_unit_price,
            fixedCurrencyCode: activeRow.fixed_currency_code,
            supplierOfferId: activeRow.supplier_offer_id,
            supplierOfferLabel: activeOffer
              ? [activeOffer.vendorName, activeOffer.offerName, activeOffer.commitmentTerm]
                  .filter(Boolean)
                  .join(' · ')
              : null,
            costAuthorityPolicy: activeRow.cost_authority_policy,
            repricingTimingOverride: activeRow.repricing_timing_override,
            effectiveStart: new Date(activeRow.effective_start).toISOString(),
            effectiveEnd: activeRow.effective_end
              ? new Date(activeRow.effective_end).toISOString()
              : null,
            status: activeRow.status,
          }
        : null;

      return {
        serviceId: product.service_id,
        productName: product.service_name,
        sku: product.sku,
        unitOfMeasure: product.unit_of_measure ?? 'unit',
        offers: offerSummaries,
        unmappedOffers: unmappedOfferRows.map((o) => ({
          supplierOfferId: o.supplier_offer_id,
          offerName: o.offer_name,
          externalOfferCode: o.vendor_sku,
          vendorName: o.vendor_id ? vendorNameById.get(o.vendor_id) ?? null : null,
          billingTerm: o.billing_term,
          commitmentTerm: o.commitment_term,
        })),
        vendors: vendorRows.map((v) => ({
          vendorId: v.vendor_id,
          vendorName: v.vendor_name,
        })),
        activeAssignment,
        policies: policiesWithVersions,
        recentPublications,
        openReviewIssues,
      };
    } catch (error) {
      return handleMarketplaceError(error, 'Failed to load product marketplace details.');
    }
  }
);

export interface LinkSupplierOfferInput {
  serviceId: string;
  /** Link an existing unmapped offer by ID, or create/upsert a new offer when omitted. */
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

export const linkSupplierOfferToProductAction = withAuth(
  async (
    user,
    { tenant },
    input: LinkSupplierOfferInput
  ): Promise<{ supplierOfferId: string } | MarketplaceActionError> => {
    const denied = await authorizeMarketplace(user, tenant, [
      ['service', 'update'],
      ['billing', 'update'],
    ]);
    if (denied) return denied;

    try {
      const { knex } = await createTenantKnex(tenant);
      return await withTransaction(knex, async (trx: Knex.Transaction) => {
        if (input.existingSupplierOfferId) {
          const mapped = await mapSupplierOfferToProduct(trx, tenant, {
            supplierOfferId: input.existingSupplierOfferId,
            serviceId: input.serviceId,
            resolvedBy: user.user_id,
          });
          if (input.costAuthorityPolicy !== undefined) {
            await setSupplierOfferCostAuthorityPolicy(trx, tenant, {
              supplierOfferId: mapped.supplier_offer_id,
              costAuthorityPolicy: input.costAuthorityPolicy,
            });
          }
          return { supplierOfferId: mapped.supplier_offer_id };
        }

        const offerName = input.offerName?.trim();
        if (!offerName) {
          return actionError('Offer name is required when creating a supplier offer.');
        }
        const slug = (val: string | null | undefined, fb: string) =>
          (val ?? '')
            .trim()
            .toLowerCase()
            .replace(/[^a-z0-9]+/g, '-')
            .replace(/^-+|-+$/g, '') || fb;
        const offerKey = `manual:${slug(input.vendorId, 'vendor')}:${slug(
          input.externalOfferCode ?? offerName,
          'offer'
        )}:${slug([input.commitmentTerm, input.billingTerm].filter(Boolean).join('_'), 'standard')}`;

        const upserted = await upsertSupplierOffer(trx, tenant, {
          offerKey,
          serviceId: input.serviceId,
          vendorId: input.vendorId ?? null,
          vendorSku: input.externalOfferCode ?? null,
          offerName,
          billingTerm: input.billingTerm ?? null,
          commitmentTerm: input.commitmentTerm ?? null,
          unitOfMeasure: input.unitOfMeasure ?? null,
          currencyCode: input.currencyCode ?? null,
          costAuthorityPolicy: input.costAuthorityPolicy ?? null,
          resolvedBy: user.user_id,
        });
        return { supplierOfferId: upserted.supplier_offer_id };
      });
    } catch (error) {
      return handleMarketplaceError(error, 'Failed to link supplier offer to product.');
    }
  }
);

export const setOfferCostAuthorityPolicyAction = withAuth(
  async (
    user,
    { tenant },
    supplierOfferId: string,
    costAuthorityPolicy: MarketplaceCostSourceKind | null
  ): Promise<{ supplierOfferId: string; costAuthorityPolicy: MarketplaceCostSourceKind | null } | MarketplaceActionError> => {
    const denied = await authorizeMarketplace(user, tenant, [
      ['service', 'update'],
      ['billing', 'update'],
    ]);
    if (denied) return denied;

    try {
      const { knex } = await createTenantKnex(tenant);
      const updated = await setSupplierOfferCostAuthorityPolicy(knex, tenant, {
        supplierOfferId,
        costAuthorityPolicy,
      });
      return {
        supplierOfferId: updated.supplier_offer_id,
        costAuthorityPolicy: updated.cost_authority_policy,
      };
    } catch (error) {
      return handleMarketplaceError(error, 'Failed to update supplier offer source-of-authority policy.');
    }
  }
);

export interface RecordManualSupplierCostActionInput {
  supplierOfferId: string;
  unitCost: string;
  currencyCode: string;
  unit: string;
  effectiveStart: string;
  effectiveEnd?: string | null;
  attributionNote: string;
}

export const recordManualSupplierCostAction = withAuth(
  async (
    user,
    { tenant },
    input: RecordManualSupplierCostActionInput
  ): Promise<{ costEntryId: string; created: boolean } | MarketplaceActionError> => {
    const denied = await authorizeMarketplace(user, tenant, [
      ['service', 'update'],
      ['billing', 'update'],
    ]);
    if (denied) return denied;

    try {
      const { knex } = await createTenantKnex(tenant);
      const effectiveStartIso = /^\d{4}-\d{2}-\d{2}$/.test(input.effectiveStart.trim())
        ? `${input.effectiveStart.trim()}T00:00:00.000Z`
        : input.effectiveStart;
      const effectiveEndIso =
        input.effectiveEnd && /^\d{4}-\d{2}-\d{2}$/.test(input.effectiveEnd.trim())
          ? `${input.effectiveEnd.trim()}T00:00:00.000Z`
          : input.effectiveEnd ?? null;

      const result = await recordManualSupplierCost(knex, tenant, {
        supplierOfferId: input.supplierOfferId,
        unit: input.unit,
        currencyCode: input.currencyCode,
        unitCost: input.unitCost,
        effectiveStart: effectiveStartIso,
        effectiveEnd: effectiveEndIso,
        attributedBy: user.user_id,
        attributionNote: input.attributionNote,
        sourceEvidenceRef: `manual:${user.user_id}:${effectiveStartIso}`,
      });
      return {
        costEntryId: result.entry.cost_entry_id,
        created: result.created,
      };
    } catch (error) {
      return handleMarketplaceError(error, 'Failed to record manual supplier cost.');
    }
  }
);

export const listPricingPoliciesWithVersionsAction = withAuth(
  async (
    user,
    { tenant },
    options: { includeArchived?: boolean; asOf?: string } = {}
  ): Promise<MarketplacePricingPolicyWithVersions[] | MarketplaceActionError> => {
    const denied = await authorizeMarketplace(user, tenant, [['billing', 'read']]);
    if (denied) return denied;

    try {
      const { knex } = await createTenantKnex(tenant);
      const asOf = options.asOf ?? new Date().toISOString();
      const policies = await listPricingPolicies(
        knex,
        tenant,
        options.includeArchived ? {} : { status: 'active' }
      );
      return await Promise.all(
        policies.map(async (policy) => {
          const versions = await listPricingPolicyVersions(knex, tenant, policy.policy_id);
          return {
            policy: {
              policyId: policy.policy_id,
              policyKey: policy.policy_key,
              displayName: policy.policy_name,
              description: policy.description,
              status: policy.status,
            },
            effectiveVersion: resolveEffectivePolicyVersionPure(versions, asOf),
            versions,
          };
        })
      );
    } catch (error) {
      return handleMarketplaceError(error, 'Failed to list pricing policies.');
    }
  }
);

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

export const createPricingPolicyAction = withAuth(
  async (
    user,
    { tenant },
    input: CreatePricingPolicyActionInput
  ): Promise<{ policyId: string; policyVersionId: string } | MarketplaceActionError> => {
    const denied = await authorizeMarketplace(user, tenant, [['billing', 'update']]);
    if (denied) return denied;

    try {
      const { knex } = await createTenantKnex(tenant);
      const policyKey =
        input.policyKey?.trim() ||
        input.displayName
          .trim()
          .toLowerCase()
          .replace(/[^a-z0-9]+/g, '-')
          .replace(/^-+|-+$/g, '') ||
        `policy-${Date.now()}`;
      const effectiveStart = input.effectiveStart
        ? /^\d{4}-\d{2}-\d{2}$/.test(input.effectiveStart.trim())
          ? `${input.effectiveStart.trim()}T00:00:00.000Z`
          : input.effectiveStart
        : new Date().toISOString();
      const effectiveEnd =
        input.effectiveEnd && /^\d{4}-\d{2}-\d{2}$/.test(input.effectiveEnd.trim())
          ? `${input.effectiveEnd.trim()}T00:00:00.000Z`
          : input.effectiveEnd ?? null;

      const created = await createPricingPolicy(knex, tenant, {
        policyKey,
        policyName: input.displayName,
        description: input.description ?? null,
        createdBy: user.user_id,
        initialVersion: {
          pricingMode: input.pricingMode,
          rateDecimal: input.rateDecimal ?? null,
          fixedUnitPrice: input.fixedUnitPrice ?? null,
          currencyCode: input.currencyCode ?? null,
          unitOfMeasure: input.unitOfMeasure ?? null,
          costAuthorityPolicy: input.costAuthorityPolicy ?? null,
          repricingTiming: input.repricingTiming ?? 'next_service_period_boundary',
          autoApply: Boolean(input.autoApply),
          effectiveStart,
          effectiveEnd,
          createdBy: user.user_id,
        },
      });
      return {
        policyId: created.policy.policy_id,
        policyVersionId: created.initialVersion?.policy_version_id ?? '',
      };
    } catch (error) {
      return handleMarketplaceError(error, 'Failed to create pricing policy.');
    }
  }
);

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

export const createPricingPolicyVersionAction = withAuth(
  async (
    user,
    { tenant },
    input: CreatePricingPolicyVersionActionInput
  ): Promise<{ policyVersionId: string; versionNumber: number } | MarketplaceActionError> => {
    const denied = await authorizeMarketplace(user, tenant, [['billing', 'update']]);
    if (denied) return denied;

    try {
      const { knex } = await createTenantKnex(tenant);
      const effectiveStart = input.effectiveStart
        ? /^\d{4}-\d{2}-\d{2}$/.test(input.effectiveStart.trim())
          ? `${input.effectiveStart.trim()}T00:00:00.000Z`
          : input.effectiveStart
        : new Date().toISOString();
      const effectiveEnd =
        input.effectiveEnd && /^\d{4}-\d{2}-\d{2}$/.test(input.effectiveEnd.trim())
          ? `${input.effectiveEnd.trim()}T00:00:00.000Z`
          : input.effectiveEnd ?? null;

      const version = await createPricingPolicyVersion(knex, tenant, {
        policyId: input.policyId,
        pricingMode: input.pricingMode,
        rateDecimal: input.rateDecimal ?? null,
        fixedUnitPrice: input.fixedUnitPrice ?? null,
        currencyCode: input.currencyCode ?? null,
        unitOfMeasure: input.unitOfMeasure ?? null,
        costAuthorityPolicy: input.costAuthorityPolicy ?? null,
        repricingTiming: input.repricingTiming ?? 'next_service_period_boundary',
        autoApply: Boolean(input.autoApply),
        effectiveStart,
        effectiveEnd,
        createdBy: user.user_id,
      });
      return {
        policyVersionId: version.policy_version_id,
        versionNumber: version.version_number,
      };
    } catch (error) {
      return handleMarketplaceError(error, 'Failed to create new pricing policy version.');
    }
  }
);

export const archivePricingPolicyAction = withAuth(
  async (
    user,
    { tenant },
    policyId: string
  ): Promise<{ policyId: string; status: string } | MarketplaceActionError> => {
    const denied = await authorizeMarketplace(user, tenant, [['billing', 'update']]);
    if (denied) return denied;

    try {
      const { knex } = await createTenantKnex(tenant);
      const archived = await archivePricingPolicy(knex, tenant, policyId);
      return { policyId: archived.policy_id, status: archived.status };
    } catch (error) {
      return handleMarketplaceError(error, 'Failed to archive pricing policy.');
    }
  }
);

export interface AssignProductPricingPolicyActionInput {
  serviceId: string;
  policyId: string;
  supplierOfferId?: string | null;
  costAuthorityPolicy?: MarketplaceCostSourceKind | null;
  repricingTimingOverride?: MarketplaceRepricingTiming | null;
  effectiveStart?: string;
  replaceActiveAssignment?: boolean;
}

export const assignProductPricingPolicyAction = withAuth(
  async (
    user,
    { tenant },
    input: AssignProductPricingPolicyActionInput
  ): Promise<{ assignmentId: string } | MarketplaceActionError> => {
    const denied = await authorizeMarketplace(user, tenant, [
      ['service', 'update'],
      ['billing', 'update'],
    ]);
    if (denied) return denied;

    try {
      const { knex } = await createTenantKnex(tenant);
      return await withTransaction(knex, async (trx: Knex.Transaction) => {
        if (input.replaceActiveAssignment !== false) {
          const existing = await listPricingPolicyAssignments(trx, tenant, {
            scopeKind: 'product',
            serviceId: input.serviceId,
            status: 'active',
          });
          for (const row of existing) {
            await deactivatePricingPolicyAssignment(trx, tenant, row.assignment_id);
          }
        }

        const effectiveStart = input.effectiveStart
          ? /^\d{4}-\d{2}-\d{2}$/.test(input.effectiveStart.trim())
            ? `${input.effectiveStart.trim()}T00:00:00.000Z`
            : input.effectiveStart
          : new Date().toISOString();

        const assigned = await assignProductPricingPolicy(trx, tenant, {
          serviceId: input.serviceId,
          policyId: input.policyId,
          supplierOfferId: input.supplierOfferId ?? null,
          costAuthorityPolicy: input.costAuthorityPolicy ?? null,
          repricingTimingOverride: input.repricingTimingOverride ?? null,
          effectiveStart,
          assignedBy: user.user_id,
        });
        return { assignmentId: assigned.assignment_id };
      });
    } catch (error) {
      return handleMarketplaceError(error, 'Failed to assign product pricing policy.');
    }
  }
);

export const deactivatePricingPolicyAssignmentAction = withAuth(
  async (
    user,
    { tenant },
    assignmentId: string
  ): Promise<{ assignmentId: string } | MarketplaceActionError> => {
    const denied = await authorizeMarketplace(user, tenant, [
      ['service', 'update'],
      ['billing', 'update'],
    ]);
    if (denied) return denied;

    try {
      const { knex } = await createTenantKnex(tenant);
      const db = tenantDb(knex, tenant);
      const assignment = await db
        .table('marketplace_pricing_policy_assignments')
        .where({ assignment_id: assignmentId })
        .first<{ assignment_id: string; scope_kind: string }>('assignment_id', 'scope_kind');
      if (!assignment) {
        return actionError('Product pricing policy assignment not found.');
      }
      if (assignment.scope_kind !== 'product') {
        return permissionError(
          'Contract-item pricing assignments must be updated through client-scoped contract controls.'
        );
      }

      const updated = await deactivatePricingPolicyAssignment(knex, tenant, assignmentId);
      return { assignmentId: updated.assignment_id };
    } catch (error) {
      return handleMarketplaceError(error, 'Failed to deactivate pricing policy assignment.');
    }
  }
);

export interface ProductCatalogPricingActionInput {
  serviceId: string;
  effectiveDate?: string;
  asOf?: string;
  supplierOfferId?: string | null;
  costAuthorityOverride?: MarketplaceCostSourceKind | null;
  targetCurrencyCode?: string | null;
  expectedPreviewToken?: string | null;
}

function buildCatalogScheduleContext(effectiveDate?: string): RepricingScheduleContext {
  const boundary = effectiveDate && /^\d{4}-\d{2}-\d{2}$/.test(effectiveDate)
    ? effectiveDate
    : todayCalendarDate();
  return {
    servicePeriodBoundaries: [boundary],
    earliestEligibleBoundary: boundary,
    renewalDate: boundary,
  };
}

function resolveCatalogPricingAsOf(
  schedule: RepricingScheduleContext,
  explicitAsOf?: string
): string {
  if (explicitAsOf) return explicitAsOf;
  const boundary = schedule.earliestEligibleBoundary;
  if (boundary && boundary > todayCalendarDate()) {
    return `${boundary}T00:00:00.000Z`;
  }
  return new Date().toISOString();
}

async function filterCatalogPublicationImpactByClientScope(
  impact: CatalogPricingPublicationPreview['impact'],
  clientScope: ClientScopeContext
): Promise<CatalogPricingPublicationPreview['impact']> {
  if (!impact) return null;
  const permittedByClient = new Map<string, boolean>();
  const permitsClient = async (clientId: string | null): Promise<boolean> => {
    if (!clientId) return true;
    const cached = permittedByClient.get(clientId);
    if (cached !== undefined) return cached;
    const allowed = await clientScope.permits('client', clientId);
    permittedByClient.set(clientId, allowed);
    return allowed;
  };
  const filterRows = async <T extends { clientId: string | null }>(rows: T[]): Promise<T[]> => {
    const allowedRows: T[] = [];
    for (const row of rows) {
      if (await permitsClient(row.clientId)) allowedRows.push(row);
    }
    return allowedRows;
  };
  const [willChange, custom, unreviewed, excluded] = await Promise.all([
    filterRows(impact.willChange),
    filterRows(impact.custom),
    filterRows(impact.unreviewed),
    filterRows(impact.excluded),
  ]);
  const totalMonthlyDeltaByCurrency =
    willChange.length === impact.willChange.length ? impact.totalMonthlyDeltaByCurrency : {};
  return {
    ...impact,
    willChange,
    custom,
    unreviewed,
    excluded,
    totalMonthlyDeltaByCurrency,
  };
}

export const previewProductCatalogPricingAction = withAuth(
  async (
    user,
    { tenant },
    input: ProductCatalogPricingActionInput
  ): Promise<CatalogPricingPublicationPreview | MarketplaceActionError> => {
    const denied = await authorizeMarketplace(user, tenant, [
      ['billing', 'read'],
      ['service', 'read'],
    ]);
    if (denied) return denied;

    try {
      const { knex } = await createTenantKnex(tenant);
      const clientScope = await createClientScopeContext(knex, tenant, user as IUserWithRoles);
      const schedule = buildCatalogScheduleContext(input.effectiveDate);
      const preview = await previewCatalogPricingPublication(knex, tenant, {
        serviceId: input.serviceId,
        asOf: resolveCatalogPricingAsOf(schedule, input.asOf),
        supplierOfferId: input.supplierOfferId ?? null,
        costAuthorityOverride: input.costAuthorityOverride ?? null,
        targetCurrencyCode: input.targetCurrencyCode ?? null,
        schedule,
      });
      return {
        ...preview,
        impact: await filterCatalogPublicationImpactByClientScope(preview.impact, clientScope),
      };
    } catch (error) {
      return handleMarketplaceError(error, 'Failed to preview catalogue price publication.');
    }
  }
);

export const applyProductCatalogPricingAction = withAuth(
  async (
    user,
    { tenant },
    input: ProductCatalogPricingActionInput
  ): Promise<ApplyCatalogPricingPublicationResult | MarketplaceActionError> => {
    const denied = await authorizeMarketplace(user, tenant, [
      ['service', 'update'],
      ['billing', 'update'],
    ]);
    if (denied) return denied;

    try {
      const { knex } = await createTenantKnex(tenant);
      const clientScope = await createClientScopeContext(knex, tenant, user as IUserWithRoles);
      const schedule = buildCatalogScheduleContext(input.effectiveDate);
      const result = await applyCatalogPricingPublication(knex, tenant, {
        serviceId: input.serviceId,
        asOf: resolveCatalogPricingAsOf(schedule, input.asOf),
        supplierOfferId: input.supplierOfferId ?? null,
        costAuthorityOverride: input.costAuthorityOverride ?? null,
        targetCurrencyCode: input.targetCurrencyCode ?? null,
        schedule,
        expectedPreviewToken: input.expectedPreviewToken ?? null,
        authorization: {
          mode: 'manual_authorized',
          authorized: true,
          actorUserId: user.user_id,
          authorizationReason: 'Billing admin authorized catalogue price publication',
        },
      });
      return {
        ...result,
        impact: await filterCatalogPublicationImpactByClientScope(result.impact, clientScope),
      };
    } catch (error) {
      return handleMarketplaceError(error, 'Failed to apply catalogue price publication.');
    }
  }
);
