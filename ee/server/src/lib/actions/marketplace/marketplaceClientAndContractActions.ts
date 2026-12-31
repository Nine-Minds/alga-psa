'use server';

import type { Knex } from 'knex';
import { withAuth, hasPermission } from '@alga-psa/auth';
import { createClientScopeContext } from '@alga-psa/authorization/clientScopeAuthorization';
import { createTenantKnex, tenantDb, withTransaction } from '@alga-psa/db';
import { featureFlags } from '@alga-psa/core/server';
import { MARKETPLACE_SUBSCRIPTIONS_FEATURE_FLAG } from '@alga-psa/billing/lib/catalog/marketplaceFlag';
import { resolveClientContractCurrency } from '@alga-psa/shared/billingClients';
import { todayCalendarDate } from '@alga-psa/billing/lib/catalog/serviceCatalogPricing';
import {
  actionError,
  permissionError,
  type ActionMessageError,
  type ActionPermissionError,
} from '@alga-psa/ui/lib/errorHandling';
import type { IUserWithRoles } from '@alga-psa/types';
import {
  MarketplaceAllocationError,
  MarketplaceContractBindingError,
  MarketplaceMappingError,
  MarketplacePricingError,
  MarketplacePricingPublicationError,
  applyContractItemPricingPublication,
  assignContractItemPricingPolicy,
  closeContractItemBinding,
  createContractItemBinding,
  deactivatePricingPolicyAssignment,
  getContractItemBinding,
  listAccountMappings,
  listContractItemBindings,
  listPricingPolicies,
  listPricingPolicyAssignments,
  listPricingPolicyVersions,
  listSubjectMappings,
  listSupplierOffersForProduct,
  previewContractItemPricingPublication,
  readClientPoolAllocationsAsOf,
  readClientPoolAllocationsForPeriod,
  reconcileContractItemBindingForPeriod,
  resolveEffectivePolicyVersionPure,
  resolveEffectivePricingAssignment,
  updateContractItemBindingStatus,
  type ApplyContractItemPricingPublicationResult,
  type ContractItemPricingPublicationPreview,
  type MarketplaceContractItemBindingRow,
  type MarketplaceContractItemReconciliationResult,
  type MarketplaceCostSourceKind,
  type MarketplacePricingPolicyAssignmentRow,
  type MarketplacePricingPolicyVersionRow,
  type MarketplaceQuantityAuthority,
  type MarketplaceRepricingTiming,
  type RepricingScheduleContext,
} from '../../integrations/marketplace';

export type MarketplaceClientActionError = ActionMessageError | ActionPermissionError;

async function authorizeMarketplace(
  user: IUserWithRoles,
  tenant: string,
  requirements: Array<[string, string]>
): Promise<MarketplaceClientActionError | null> {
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

function handleError(error: unknown, fallback: string): ActionMessageError {
  if (
    error instanceof MarketplaceAllocationError ||
    error instanceof MarketplaceContractBindingError ||
    error instanceof MarketplaceMappingError ||
    error instanceof MarketplacePricingError ||
    error instanceof MarketplacePricingPublicationError
  ) {
    return actionError(error.message);
  }
  if (error instanceof Error && error.message) {
    return actionError(error.message);
  }
  return actionError(fallback);
}

// ── Client Detail: Attributed Subscriptions & Shared-Pool Allocations (F034) ─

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

export const getClientMarketplaceAllocationsAction = withAuth(
  async (
    user,
    { tenant },
    clientId: string,
    options: { asOf?: string; periodStart?: string; periodEnd?: string } = {}
  ): Promise<ClientMarketplaceAllocationsPayload | MarketplaceClientActionError> => {
    const denied = await authorizeMarketplace(user, tenant, [['client', 'read']]);
    if (denied) return denied;

    try {
      const { knex } = await createTenantKnex(tenant);
      const scope = await createClientScopeContext(knex, tenant, user);
      if (!(await scope.permits('client', clientId))) {
        return permissionError('Permission denied: client is outside your authorized scope.');
      }

      const db = tenantDb(knex, tenant);
      const asOf = options.asOf ?? new Date().toISOString();

      const [poolAsOfViews, poolPeriodViews, clientAccounts] = await Promise.all([
        readClientPoolAllocationsAsOf(knex, tenant, { clientId, asOf }),
        options.periodStart && options.periodEnd
          ? readClientPoolAllocationsForPeriod(knex, tenant, {
              clientId,
              periodStart: options.periodStart,
              periodEnd: options.periodEnd,
            })
          : Promise.resolve([]),
        listAccountMappings(knex, tenant, { scopeKind: 'client', clientId }),
      ]);

      const serviceIds = new Set<string>();
      const poolMappingIds = new Set<string>();
      for (const view of poolAsOfViews) {
        serviceIds.add(view.serviceId);
        poolMappingIds.add(view.poolSubjectMappingId);
      }

      // Direct client-scoped subscriptions via mapped client accounts
      const attributedSubscriptions: ClientAttributedSubscriptionItem[] = [];
      if (clientAccounts.length > 0) {
        const subMappings = await listSubjectMappings(knex, tenant, {
          subjectFamily: 'subscription_term',
        });
        const externalIdsByAccount = new Map<string, { providerNamespace: string; accountScope: string }>();
        for (const acc of clientAccounts) {
          externalIdsByAccount.set(`${acc.connection_id}::${acc.account_scope}::${acc.provider_namespace}`, {
            providerNamespace: acc.provider_namespace,
            accountScope: acc.account_scope,
          });
        }
        const identityIds = subMappings.map((m) => m.external_identity_id);
        if (identityIds.length > 0) {
          const identities = await db
            .table('marketplace_external_identities')
            .whereIn('identity_id', identityIds)
            .select<
              Array<{
                identity_id: string;
                connection_id: string;
                account_scope: string;
                provider_namespace: string;
                display_name: string | null;
                external_id: string;
                status: string;
              }>
            >(
              'identity_id',
              'connection_id',
              'account_scope',
              'provider_namespace',
              'display_name',
              'external_id',
              'status'
            );
          const identityById = new Map(identities.map((row) => [row.identity_id, row]));

          for (const mapping of subMappings) {
            const identity = identityById.get(mapping.external_identity_id);
            if (!identity) continue;
            const accKey = `${identity.connection_id}::${identity.account_scope}::${identity.provider_namespace}`;
            if (!externalIdsByAccount.has(accKey)) continue;
            if (mapping.service_id) serviceIds.add(mapping.service_id);

            const latestObs = await db
              .table('marketplace_observations')
              .where({
                connection_id: identity.connection_id,
                identity_id: identity.identity_id,
              })
              .whereNotNull('quantity_value')
              .orderBy('effective_at', 'desc')
              .orderBy('observed_at', 'desc')
              .first<{
                quantity_value: string | null;
                unit: string | null;
                effective_start: Date | string | null;
                effective_end: Date | string | null;
                value_status: string;
              }>('quantity_value', 'unit', 'effective_start', 'effective_end', 'value_status');

            attributedSubscriptions.push({
              key: `sub:${mapping.subject_mapping_id}`,
              productName: mapping.service_id ?? '',
              subscriptionLabel: identity.display_name || identity.external_id,
              providerLabel: identity.provider_namespace,
              billingTerm: mapping.billing_term,
              commitmentTerm: mapping.commitment_term,
              quantity: latestObs?.quantity_value ?? null,
              unit: latestObs?.unit ?? mapping.unit_of_measure ?? null,
              effectiveStart: latestObs?.effective_start
                ? new Date(latestObs.effective_start).toISOString()
                : null,
              effectiveEnd: latestObs?.effective_end
                ? new Date(latestObs.effective_end).toISOString()
                : null,
              status: latestObs?.value_status ?? identity.status,
            });
          }
        }
      }

      const [serviceRows, poolSubjectRows] = await Promise.all([
        serviceIds.size > 0
          ? db
              .table('service_catalog')
              .whereIn('service_id', Array.from(serviceIds))
              .select<Array<{ service_id: string; service_name: string }>>('service_id', 'service_name')
          : Promise.resolve([]),
        poolMappingIds.size > 0
          ? db
              .table('marketplace_subject_mappings as sm')
              .leftJoin('marketplace_external_identities as ei', function joinIdentity() {
                this.on('ei.identity_id', '=', 'sm.external_identity_id').andOn(
                  'ei.tenant',
                  '=',
                  'sm.tenant'
                );
              })
              .whereIn('sm.subject_mapping_id', Array.from(poolMappingIds))
              .select<
                Array<{
                  subject_mapping_id: string;
                  display_name: string | null;
                  external_id: string | null;
                  provider_namespace: string | null;
                }>
              >('sm.subject_mapping_id', 'ei.display_name', 'ei.external_id', 'ei.provider_namespace')
          : Promise.resolve([]),
      ]);

      const serviceNameById = new Map(serviceRows.map((s) => [s.service_id, s.service_name]));
      const poolLabelById = new Map(
        poolSubjectRows.map((p) => [
          p.subject_mapping_id,
          p.display_name || p.external_id || 'Shared pool',
        ])
      );
      const periodByPoolId = new Map(
        poolPeriodViews.map((pv) => [pv.poolSubjectMappingId, pv])
      );

      for (const sub of attributedSubscriptions) {
        sub.productName = serviceNameById.get(sub.productName) ?? 'Mapped product';
      }

      const poolAllocations: ClientAttributedPoolAllocationItem[] = poolAsOfViews.map((view) => {
        const earliestStart =
          view.shares.length > 0
            ? view.shares
                .map((s) => s.effectiveStart)
                .sort()[0] ?? null
            : null;
        const latestEnd =
          view.shares.length > 0 && view.shares.every((s) => s.effectiveEnd !== null)
            ? view.shares
                .map((s) => s.effectiveEnd!)
                .sort()
                .at(-1) ?? null
            : null;
        const confidenceLevels = Array.from(
          new Set(view.shares.map((s) => s.confidenceLevel).filter(Boolean))
        );
        const resolvers = Array.from(
          new Set(view.shares.map((s) => s.resolverKey).filter(Boolean))
        );
        const periodView = periodByPoolId.get(view.poolSubjectMappingId);

        return {
          key: `pool:${view.poolSubjectMappingId}`,
          productName: serviceNameById.get(view.serviceId) ?? 'Mapped product',
          poolLabel: poolLabelById.get(view.poolSubjectMappingId) ?? 'Shared pool',
          allocatedQuantity: view.allocatedQuantity,
          unit: view.unit ?? 'seat',
          subjectCount: view.subjectCount,
          effectiveStart: earliestStart,
          effectiveEnd: latestEnd,
          confidenceLabel: confidenceLevels.length > 0 ? confidenceLevels.join(', ') : null,
          sourceLabel: resolvers.length > 0 ? resolvers.join(', ') : null,
          hasHeldConflictsForClient: view.hasHeldConflictsForClient,
          heldConflictCountForClient: view.heldConflictCountForClient,
          heldConflictQuantityForClient: view.heldConflictQuantityForClient,
          segments: (periodView?.segments ?? []).map((seg) => ({
            segmentStart: seg.segmentStart,
            segmentEnd: seg.segmentEnd,
            allocatedQuantity: seg.allocation.allocatedQuantity,
            subjectCount: seg.allocation.subjectCount,
            hasHeldConflictsForClient: seg.allocation.hasHeldConflictsForClient,
          })),
        };
      });

      const totalHeldConflictCount = poolAllocations.reduce(
        (sum, item) => sum + item.heldConflictCountForClient,
        0
      );

      return {
        asOf,
        periodStart: options.periodStart ?? null,
        periodEnd: options.periodEnd ?? null,
        poolAllocations,
        attributedSubscriptions,
        hasAnyHeldConflicts: totalHeldConflictCount > 0,
        totalHeldConflictCount,
      };
    } catch (error) {
      return handleError(error, 'Failed to load client marketplace allocations.');
    }
  }
);

// ── Contract Item Binding, Pricing Controls & First-Eligible-Period Preview ─

async function verifyClientContractAccess(
  knex: Knex,
  tenant: string,
  user: IUserWithRoles,
  clientContractId: string
): Promise<
  | {
      ok: true;
      clientContract: {
        client_contract_id: string;
        client_id: string;
        contract_id: string;
        start_date: Date | string | null;
        end_date: Date | string | null;
      };
      currencyCode: string;
    }
  | { ok: false; error: MarketplaceClientActionError }
> {
  const db = tenantDb(knex, tenant);
  const cc = await db
    .table('client_contracts')
    .where({ client_contract_id: clientContractId })
    .first<{
      client_contract_id: string;
      client_id: string;
      contract_id: string;
      start_date: Date | string | null;
      end_date: Date | string | null;
    }>('client_contract_id', 'client_id', 'contract_id', 'start_date', 'end_date');

  if (!cc) {
    return {
      ok: false,
      error: actionError(
        'Marketplace bindings and pricing overrides must be scoped to a client contract assignment, not an unassigned template.'
      ),
    };
  }

  const scope = await createClientScopeContext(knex, tenant, user);
  if (!(await scope.permits('client', cc.client_id))) {
    return {
      ok: false,
      error: permissionError('Permission denied: contract belongs to a client outside your scope.'),
    };
  }

  const currencyCode = await resolveClientContractCurrency(knex, tenant, cc.client_contract_id);
  return { ok: true, clientContract: cc, currencyCode };
}

function nextMonthBoundaryDate(fromDateStr?: string): {
  periodStart: string;
  periodEnd: string;
} {
  const base = fromDateStr && /^\d{4}-\d{2}-\d{2}$/.test(fromDateStr)
    ? new Date(`${fromDateStr}T00:00:00.000Z`)
    : new Date(`${todayCalendarDate()}T00:00:00.000Z`);
  const year = base.getUTCFullYear();
  const month = base.getUTCMonth();
  const start = new Date(Date.UTC(year, month + 1, 1));
  const end = new Date(Date.UTC(year, month + 2, 1));
  return {
    periodStart: start.toISOString().slice(0, 10),
    periodEnd: end.toISOString().slice(0, 10),
  };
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
    status: MarketplaceContractItemBindingRow['status'];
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

export const getContractItemMarketplaceContextAction = withAuth(
  async (
    user,
    { tenant },
    input: {
      clientContractId: string;
      contractLineId: string;
      serviceId: string;
      configId?: string | null;
      asOf?: string;
    }
  ): Promise<ContractItemMarketplaceContext | MarketplaceClientActionError> => {
    const denied = await authorizeMarketplace(user, tenant, [['billing', 'read']]);
    if (denied) return denied;

    try {
      const { knex } = await createTenantKnex(tenant);
      const access = await verifyClientContractAccess(knex, tenant, user, input.clientContractId);
      if ('error' in access) return access.error;

      const db = tenantDb(knex, tenant);
      const asOf = input.asOf ?? new Date().toISOString();

      const [
        serviceRow,
        bindings,
        contractAssignments,
        precedence,
        policies,
        offers,
        subjectMappings,
        vendors,
      ] = await Promise.all([
        db
          .table('service_catalog')
          .where({ service_id: input.serviceId })
          .first<{ service_name: string; unit_of_measure: string | null }>(
            'service_name',
            'unit_of_measure'
          ),
        listContractItemBindings(knex, tenant, {
          clientContractId: input.clientContractId,
          contractLineId: input.contractLineId,
          serviceId: input.serviceId,
          status: 'active',
        }),
        listPricingPolicyAssignments(knex, tenant, {
          scopeKind: 'contract_item',
          clientContractId: input.clientContractId,
          contractLineId: input.contractLineId,
          serviceId: input.serviceId,
          status: 'active',
        }),
        resolveEffectivePricingAssignment(knex, tenant, {
          scopeKind: 'contract_item',
          clientContractId: input.clientContractId,
          contractLineId: input.contractLineId,
          serviceId: input.serviceId,
          configId: input.configId ?? null,
          asOf,
        }),
        listPricingPolicies(knex, tenant, { status: 'active' }),
        listSupplierOffersForProduct(knex, tenant, input.serviceId),
        listSubjectMappings(knex, tenant, { serviceId: input.serviceId }),
        db
          .table('vendors')
          .select<Array<{ vendor_id: string; vendor_name: string }>>('vendor_id', 'vendor_name'),
      ]);

      const vendorNameById = new Map(vendors.map((v) => [v.vendor_id, v.vendor_name]));
      const identityIds = subjectMappings.map((s) => s.external_identity_id);
      const identities =
        identityIds.length > 0
          ? await db
              .table('marketplace_external_identities')
              .whereIn('identity_id', identityIds)
              .select<
                Array<{
                  identity_id: string;
                  display_name: string | null;
                  external_id: string;
                  provider_namespace: string;
                }>
              >('identity_id', 'display_name', 'external_id', 'provider_namespace')
          : [];
      const identityById = new Map(identities.map((i) => [i.identity_id, i]));

      const availableSubjectMappings = subjectMappings.map((sm) => {
        const idRow = identityById.get(sm.external_identity_id);
        const label = [
          sm.subject_family === 'pool' ? 'Pool' : 'Subscription',
          idRow?.display_name || idRow?.external_id || 'Mapped subject',
          idRow?.provider_namespace ? `(${idRow.provider_namespace})` : null,
        ]
          .filter(Boolean)
          .join(' · ');
        return {
          subjectMappingId: sm.subject_mapping_id,
          subjectFamily: sm.subject_family,
          label,
          unitOfMeasure: sm.unit_of_measure,
        };
      });
      const subjectLabelById = new Map(
        availableSubjectMappings.map((s) => [s.subjectMappingId, s.label])
      );

      const availableSupplierOffers = offers.map((o) => ({
        supplierOfferId: o.supplier_offer_id,
        label: [
          o.vendor_id ? vendorNameById.get(o.vendor_id) : null,
          o.offer_name,
          o.commitment_term,
        ]
          .filter(Boolean)
          .join(' · '),
        currencyCode: o.currency_code,
        unitOfMeasure: o.unit_of_measure,
      }));
      const offerLabelById = new Map(
        availableSupplierOffers.map((o) => [o.supplierOfferId, o.label])
      );

      const availablePolicies = await Promise.all(
        policies.map(async (p) => {
          const versions = await listPricingPolicyVersions(knex, tenant, p.policy_id);
          const eff = resolveEffectivePolicyVersionPure(versions, asOf);
          return {
            policyId: p.policy_id,
            displayName: p.policy_name,
            pricingMode: eff?.pricing_mode ?? null,
            rateDecimal: eff?.rate_decimal ?? null,
            currencyCode: eff?.currency_code ?? null,
            repricingTiming: eff?.repricing_timing ?? null,
          };
        })
      );
      const policyNameById = new Map(availablePolicies.map((p) => [p.policyId, p.displayName]));

      const matchingBinding =
        bindings.find((b) => (input.configId ? b.config_id === input.configId : b.config_id === null)) ??
        bindings[0] ??
        null;

      const activeContractAssignment: MarketplacePricingPolicyAssignmentRow | null =
        contractAssignments.find((a) =>
          input.configId ? a.config_id === input.configId : a.config_id === null
        ) ??
        contractAssignments[0] ??
        null;

      const pricingMode: 'inherit_product' | 'contract_policy' | 'fixed_rate' =
        activeContractAssignment?.pricing_override_mode === 'fixed_rate'
          ? 'fixed_rate'
          : activeContractAssignment?.pricing_override_mode === 'policy'
            ? 'contract_policy'
            : 'inherit_product';

      const nextBoundary = nextMonthBoundaryDate();
      const renewalDate = access.clientContract.end_date
        ? new Date(access.clientContract.end_date).toISOString().slice(0, 10)
        : null;

      return {
        clientContractId: input.clientContractId,
        contractLineId: input.contractLineId,
        serviceId: input.serviceId,
        configId: input.configId ?? null,
        productName: serviceRow?.service_name ?? 'Contract item',
        unitOfMeasure: serviceRow?.unit_of_measure ?? 'seat',
        currencyCode: access.currencyCode,
        defaultNextPeriodStart: nextBoundary.periodStart,
        defaultNextPeriodEnd: nextBoundary.periodEnd,
        renewalDate,
        activeBinding: matchingBinding
          ? {
              bindingId: matchingBinding.binding_id,
              quantityAuthority: matchingBinding.quantity_authority,
              subjectMappingId: matchingBinding.subject_mapping_id,
              subjectLabel: matchingBinding.subject_mapping_id
                ? subjectLabelById.get(matchingBinding.subject_mapping_id) ?? null
                : null,
              supplierOfferId: matchingBinding.supplier_offer_id,
              supplierOfferLabel: matchingBinding.supplier_offer_id
                ? offerLabelById.get(matchingBinding.supplier_offer_id) ?? null
                : null,
              costAuthorityPolicy: matchingBinding.cost_authority_policy,
              measure: matchingBinding.measure,
              unitOfMeasure: matchingBinding.unit_of_measure,
              staleAfterMs:
                matchingBinding.stale_after_ms != null
                  ? Number(matchingBinding.stale_after_ms)
                  : null,
              effectiveStart: new Date(matchingBinding.effective_start).toISOString(),
              effectiveEnd: matchingBinding.effective_end
                ? new Date(matchingBinding.effective_end).toISOString()
                : null,
              status: matchingBinding.status,
            }
          : null,
        pricingControl: {
          mode: pricingMode,
          precedenceSource: precedence.precedenceSource,
          activeContractAssignmentId: activeContractAssignment?.assignment_id ?? null,
          policyId: activeContractAssignment?.policy_id ?? null,
          policyName: activeContractAssignment?.policy_id
            ? policyNameById.get(activeContractAssignment.policy_id) ?? null
            : null,
          inheritedProductPolicyName: precedence.inheritedProductAssignment?.policy_id
            ? policyNameById.get(precedence.inheritedProductAssignment.policy_id) ?? null
            : null,
          fixedUnitPrice: activeContractAssignment?.fixed_unit_price ?? null,
          fixedCurrencyCode: activeContractAssignment?.fixed_currency_code ?? access.currencyCode,
          supplierOfferId: activeContractAssignment?.supplier_offer_id ?? null,
          costAuthorityPolicy: activeContractAssignment?.cost_authority_policy ?? null,
          repricingTimingOverride: activeContractAssignment?.repricing_timing_override ?? null,
        },
        availableSubjectMappings,
        availableSupplierOffers,
        availablePolicies,
      };
    } catch (error) {
      return handleError(error, 'Failed to load contract item marketplace configuration.');
    }
  }
);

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
  /** Optional existing binding to deactivate/close before creating the replacement. */
  replaceBindingId?: string | null;
}

export const saveContractItemBindingAction = withAuth(
  async (
    user,
    { tenant },
    input: SaveContractItemBindingActionInput
  ): Promise<{ bindingId: string } | MarketplaceClientActionError> => {
    const denied = await authorizeMarketplace(user, tenant, [['billing', 'update']]);
    if (denied) return denied;

    try {
      const { knex } = await createTenantKnex(tenant);
      const access = await verifyClientContractAccess(knex, tenant, user, input.clientContractId);
      if ('error' in access) return access.error;

      const effectiveStartIso = /^\d{4}-\d{2}-\d{2}$/.test(input.effectiveStart.trim())
        ? `${input.effectiveStart.trim()}T00:00:00.000Z`
        : input.effectiveStart;
      const effectiveEndIso =
        input.effectiveEnd && /^\d{4}-\d{2}-\d{2}$/.test(input.effectiveEnd.trim())
          ? `${input.effectiveEnd.trim()}T00:00:00.000Z`
          : input.effectiveEnd ?? null;

      return await withTransaction(knex, async (trx: Knex.Transaction) => {
        if (input.replaceBindingId) {
          const existing = await listContractItemBindings(trx, tenant, {
            clientContractId: input.clientContractId,
            contractLineId: input.contractLineId,
            serviceId: input.serviceId,
          });
          const target = existing.find((b) => b.binding_id === input.replaceBindingId);
          if (target && target.status === 'active') {
            const targetStartMs = new Date(target.effective_start).getTime();
            const newStartMs = new Date(effectiveStartIso).getTime();
            if (newStartMs > targetStartMs) {
              await closeContractItemBinding(trx, tenant, {
                bindingId: target.binding_id,
                effectiveEnd: effectiveStartIso,
              });
            } else {
              await updateContractItemBindingStatus(trx, tenant, {
                bindingId: target.binding_id,
                status: 'inactive',
              });
            }
          }
        }

        const created = await createContractItemBinding(trx, tenant, {
          clientContractId: input.clientContractId,
          contractLineId: input.contractLineId,
          serviceId: input.serviceId,
          configId: input.configId ?? null,
          subjectMappingId: input.subjectMappingId ?? null,
          supplierOfferId: input.supplierOfferId ?? null,
          costAuthorityPolicy: input.costAuthorityPolicy ?? null,
          quantityAuthority: input.quantityAuthority,
          measure: input.measure,
          unitOfMeasure: input.unitOfMeasure,
          staleAfterMs: input.staleAfterMs ?? null,
          effectiveStart: effectiveStartIso,
          effectiveEnd: effectiveEndIso,
          boundBy: user.user_id,
        });
        return { bindingId: created.binding_id };
      });
    } catch (error) {
      return handleError(error, 'Failed to save contract item quantity-authority binding.');
    }
  }
);

export const deactivateContractItemBindingAction = withAuth(
  async (
    user,
    { tenant },
    clientContractId: string,
    bindingId: string
  ): Promise<{ bindingId: string } | MarketplaceClientActionError> => {
    const denied = await authorizeMarketplace(user, tenant, [['billing', 'update']]);
    if (denied) return denied;

    try {
      const { knex } = await createTenantKnex(tenant);
      const access = await verifyClientContractAccess(knex, tenant, user, clientContractId);
      if ('error' in access) return access.error;

      const binding = await getContractItemBinding(knex, tenant, bindingId);
      if (!binding || binding.client_contract_id !== clientContractId) {
        return permissionError(
          'Contract item binding not found for this client contract assignment.'
        );
      }

      const updated = await updateContractItemBindingStatus(knex, tenant, {
        bindingId,
        status: 'inactive',
      });
      return { bindingId: updated.binding_id };
    } catch (error) {
      return handleError(error, 'Failed to deactivate contract item binding.');
    }
  }
);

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

export const saveContractItemPricingControlAction = withAuth(
  async (
    user,
    { tenant },
    input: SaveContractItemPricingControlInput
  ): Promise<{ mode: string; assignmentId: string | null } | MarketplaceClientActionError> => {
    const denied = await authorizeMarketplace(user, tenant, [['billing', 'update']]);
    if (denied) return denied;

    try {
      const { knex } = await createTenantKnex(tenant);
      const access = await verifyClientContractAccess(knex, tenant, user, input.clientContractId);
      if ('error' in access) return access.error;

      return await withTransaction(knex, async (trx: Knex.Transaction) => {
        const existing = await listPricingPolicyAssignments(trx, tenant, {
          scopeKind: 'contract_item',
          clientContractId: input.clientContractId,
          contractLineId: input.contractLineId,
          serviceId: input.serviceId,
          status: 'active',
        });
        for (const row of existing) {
          if ((row.config_id ?? null) === (input.configId ?? null)) {
            await deactivatePricingPolicyAssignment(trx, tenant, row.assignment_id);
          }
        }

        if (input.mode === 'inherit_product') {
          return { mode: 'inherit_product', assignmentId: null };
        }

        const effectiveStartIso = input.effectiveStart
          ? /^\d{4}-\d{2}-\d{2}$/.test(input.effectiveStart.trim())
            ? `${input.effectiveStart.trim()}T00:00:00.000Z`
            : input.effectiveStart
          : new Date().toISOString();

        if (input.mode === 'fixed_rate') {
          const fixedCurrency = input.fixedCurrencyCode || access.currencyCode;
          const assigned = await assignContractItemPricingPolicy(trx, tenant, {
            clientContractId: input.clientContractId,
            contractLineId: input.contractLineId,
            serviceId: input.serviceId,
            configId: input.configId ?? null,
            pricingOverrideMode: 'fixed_rate',
            fixedUnitPrice: input.fixedUnitPrice ?? undefined,
            fixedCurrencyCode: fixedCurrency,
            fixedUnitOfMeasure: input.fixedUnitOfMeasure ?? null,
            effectiveStart: effectiveStartIso,
            assignedBy: user.user_id,
          });
          return { mode: 'fixed_rate', assignmentId: assigned.assignment_id };
        }

        if (!input.policyId) {
          return actionError('Select a pricing policy for the contract item override.');
        }
        const assigned = await assignContractItemPricingPolicy(trx, tenant, {
          clientContractId: input.clientContractId,
          contractLineId: input.contractLineId,
          serviceId: input.serviceId,
          configId: input.configId ?? null,
          pricingOverrideMode: 'policy',
          policyId: input.policyId,
          supplierOfferId: input.supplierOfferId ?? null,
          costAuthorityPolicy: input.costAuthorityPolicy ?? null,
          repricingTimingOverride: input.repricingTimingOverride ?? null,
          effectiveStart: effectiveStartIso,
          assignedBy: user.user_id,
        });
        return { mode: 'contract_policy', assignmentId: assigned.assignment_id };
      });
    } catch (error) {
      return handleError(error, 'Failed to save contract item pricing control.');
    }
  }
);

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

function buildContractScheduleContext(
  servicePeriodStart: string,
  renewalDate: string | null
): RepricingScheduleContext {
  return {
    servicePeriodBoundaries: [servicePeriodStart],
    earliestEligibleBoundary: servicePeriodStart,
    renewalDate: renewalDate ?? null,
  };
}

export const previewContractItemImpactAction = withAuth(
  async (
    user,
    { tenant },
    input: ContractItemImpactPreviewInput
  ): Promise<ContractItemFirstEligiblePeriodPreview | MarketplaceClientActionError> => {
    const denied = await authorizeMarketplace(user, tenant, [['billing', 'read']]);
    if (denied) return denied;

    try {
      const { knex } = await createTenantKnex(tenant);
      const access = await verifyClientContractAccess(knex, tenant, user, input.clientContractId);
      if ('error' in access) return access.error;

      const defaultPeriod = nextMonthBoundaryDate();
      const servicePeriodStart = input.servicePeriodStart || defaultPeriod.periodStart;
      const servicePeriodEnd = input.servicePeriodEnd || defaultPeriod.periodEnd;
      const renewalDate =
        input.renewalDate !== undefined
          ? input.renewalDate
          : access.clientContract.end_date
            ? new Date(access.clientContract.end_date).toISOString().slice(0, 10)
            : null;
      const asOf = input.asOf ?? `${servicePeriodStart}T00:00:00.000Z`;

      let reconciliation: MarketplaceContractItemReconciliationResult | null = null;
      let targetBindingId = input.bindingId ?? null;
      if (targetBindingId) {
        const explicitBinding = await getContractItemBinding(knex, tenant, targetBindingId);
        if (
          !explicitBinding ||
          explicitBinding.client_contract_id !== input.clientContractId ||
          explicitBinding.contract_line_id !== input.contractLineId ||
          explicitBinding.service_id !== input.serviceId
        ) {
          return permissionError(
            'Contract item binding does not belong to the requested client contract item.'
          );
        }
      } else {
        const activeBindings = await listContractItemBindings(knex, tenant, {
          clientContractId: input.clientContractId,
          contractLineId: input.contractLineId,
          serviceId: input.serviceId,
          status: 'active',
        });
        const matched =
          activeBindings.find((b) =>
            input.configId ? b.config_id === input.configId : b.config_id === null
          ) ?? activeBindings[0];
        targetBindingId = matched?.binding_id ?? null;
      }

      if (targetBindingId) {
        reconciliation = await reconcileContractItemBindingForPeriod(knex, tenant, {
          bindingId: targetBindingId,
          periodStart: `${servicePeriodStart}T00:00:00.000Z`,
          periodEnd: `${servicePeriodEnd}T00:00:00.000Z`,
          targetCurrencyCode: access.currencyCode,
        });
      }

      const pricingPreview = await previewContractItemPricingPublication(knex, tenant, {
        clientContractId: input.clientContractId,
        contractLineId: input.contractLineId,
        serviceId: input.serviceId,
        configId: input.configId ?? null,
        asOf,
        today: input.today,
        targetCurrencyCode: access.currencyCode,
        schedule: buildContractScheduleContext(servicePeriodStart, renewalDate),
      });

      return {
        clientContractId: input.clientContractId,
        contractLineId: input.contractLineId,
        serviceId: input.serviceId,
        configId: input.configId ?? null,
        currencyCode: access.currencyCode,
        servicePeriodStart,
        servicePeriodEnd,
        reconciliation,
        pricingPreview,
        previewToken: pricingPreview.previewToken,
        canApplyPricing:
          pricingPreview.status === 'ready' || pricingPreview.status === 'already_applied',
      };
    } catch (error) {
      return handleError(error, 'Failed to generate first-eligible-period contract impact preview.');
    }
  }
);

export const applyContractItemImpactAction = withAuth(
  async (
    user,
    { tenant },
    input: ContractItemImpactPreviewInput
  ): Promise<ApplyContractItemPricingPublicationResult | MarketplaceClientActionError> => {
    const denied = await authorizeMarketplace(user, tenant, [['billing', 'update']]);
    if (denied) return denied;

    try {
      const { knex } = await createTenantKnex(tenant);
      const access = await verifyClientContractAccess(knex, tenant, user, input.clientContractId);
      if ('error' in access) return access.error;

      const defaultPeriod = nextMonthBoundaryDate();
      const servicePeriodStart = input.servicePeriodStart || defaultPeriod.periodStart;
      const renewalDate =
        input.renewalDate !== undefined
          ? input.renewalDate
          : access.clientContract.end_date
            ? new Date(access.clientContract.end_date).toISOString().slice(0, 10)
            : null;
      const asOf = input.asOf ?? `${servicePeriodStart}T00:00:00.000Z`;

      return await applyContractItemPricingPublication(knex, tenant, {
        clientContractId: input.clientContractId,
        contractLineId: input.contractLineId,
        serviceId: input.serviceId,
        configId: input.configId ?? null,
        asOf,
        today: input.today,
        targetCurrencyCode: access.currencyCode,
        schedule: buildContractScheduleContext(servicePeriodStart, renewalDate),
        expectedPreviewToken: input.expectedPreviewToken ?? null,
        authorization: {
          mode: 'manual_authorized',
          authorized: true,
          actorUserId: user.user_id,
          authorizationReason: 'Billing admin authorized contract-item pricing publication',
        },
      });
    } catch (error) {
      return handleError(error, 'Failed to apply contract-item pricing publication.');
    }
  }
);
