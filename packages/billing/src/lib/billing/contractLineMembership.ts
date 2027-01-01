// Not a 'use server' module: these helpers take a caller-owned transaction and a
// tenant id, so they must never be reachable as action endpoints. The actions in
// ../../actions/contractLineServiceActions.ts own auth and wrap these.
import { assertContractLineClientScope } from './contractLineClientScope';
import { tenantDb } from '@alga-psa/db';
import {
  assertMspBillingPrincipal,
  assertMspContractBillingPermission,
  hasMspBillingPermission,
  lockContractLineOwner,
} from './contractAuthorization';
import type { Knex } from 'knex';
import { v4 as uuidv4 } from 'uuid';
import type {
  IContractLineServiceRateTier,
  IContractLineServiceFixedConfig,
  IContractLineServiceHourlyConfig,
  IContractLineServiceUsageConfig,
  IContractLineServiceBucketConfig,
  IService,
  IUser,
  IUserWithRoles,
} from '@alga-psa/types';
import { deleteTemplateServicePrices } from '@alga-psa/shared/billingClients/templateAmounts';
import { ContractLineServiceConfigurationService } from '../../services/contractLineServiceConfigurationService';
import { assertServiceEligibleForContractLine, resolveContractLineServiceConfig } from '../contractLineServiceConfigPolicy';
import { fetchCurrencyCatalogRates } from '../../repositories/contractLineRepository';
import type {
  ContractLineServiceMembershipChanges,
} from '../../actions/contractLineServiceActions';

type TenantScopedKnex = Knex | Knex.Transaction;

export const TEMPLATE_RATE_TIERS_UNSUPPORTED =
  'Rate tiers are not supported on contract template lines; remove the tiers or configure them on a live contract line.';

export function tenantScopedTable(
  conn: TenantScopedKnex,
  tenant: string,
  table: string,
): Knex.QueryBuilder {
  return tenantDb(conn, tenant).table(table);
}

export async function findTemplateLine(
  trx: Knex.Transaction,
  tenant: string,
  contractLineId: string
) {
  return tenantScopedTable(trx, tenant, 'contract_template_lines')
    .where({ template_line_id: contractLineId })
    .first();
}

async function addServiceToTemplateLine(
  trx: Knex.Transaction,
  tenant: string,
  templateLine: any,
  serviceId: string,
  quantity?: number,
  customRate?: number,
  configType?: 'Fixed' | 'Hourly' | 'Usage' | 'Bucket',
  typeConfig?: Partial<
    IContractLineServiceFixedConfig |
    IContractLineServiceHourlyConfig |
    IContractLineServiceUsageConfig |
    IContractLineServiceBucketConfig
  >,
  // Template schema has no rate-tier table; non-empty tiers are rejected rather than dropped.
  rateTiers?: IContractLineServiceRateTier[],
) {
  if (rateTiers && rateTiers.length > 0) {
    throw new Error(TEMPLATE_RATE_TIERS_UNSUPPORTED);
  }
  const service = await tenantScopedTable(trx, tenant, 'service_catalog')
    .where({ service_id: serviceId })
    .first() as IService | undefined;

  if (!service) {
    throw new Error(`Service ${serviceId} not found`);
  }
  const lineType: string = templateLine.line_type || 'Fixed';
  assertServiceEligibleForContractLine(service, lineType);

  // Same policy resolver the live-line path uses: one place decides the
  // configuration type and the per-type defaults.
  const { configurationType, typeConfig: policyTypeConfig } = resolveContractLineServiceConfig(
    lineType,
    configType,
    service,
    typeConfig,
  );

  let resolvedTypeConfig: Record<string, any> = { ...policyTypeConfig };
  if (configurationType === 'Bucket') {
    // Template buckets have no pool row to inherit the period from.
    resolvedTypeConfig = {
      ...resolvedTypeConfig,
      billing_period: resolvedTypeConfig.billing_period ?? templateLine.billing_frequency ?? 'monthly',
    };
  }

  const now = trx.fn.now();
  const existingConfig = await tenantScopedTable(trx, tenant, 'contract_template_line_service_configuration')
    .where({ template_line_id: templateLine.template_line_id, service_id: serviceId })
    .first();
  const configId: string = existingConfig ? existingConfig.config_id : uuidv4();
  const templateConfigService = new ContractLineServiceConfigurationService(trx, tenant);

  // A Fixed service always states its basis; adding without one means bundle.
  const requested = resolvedTypeConfig as Partial<IContractLineServiceFixedConfig>;
  const fixed = configurationType === 'Fixed'
    ? await templateConfigService.resolveTemplateFixedBasis(trx, {
        configId: existingConfig ? configId : null,
        serviceId,
        quantity: quantity ?? 1,
        pricingBasis: requested.pricing_basis ?? 'bundle',
        unitRate: requested.base_rate !== undefined ? requested.base_rate : customRate ?? null,
      })
    : null;
  const isUnit = fixed?.basis === 'unit';
  if (fixed) {
    resolvedTypeConfig = { pricing_basis: fixed.basis, base_rate: fixed.unitRate };
  }

  // Hourly and usage services bill on reported work, not a quantity: the
  // template wizard stores no quantity for them, and neither does this path.
  const resolvedQuantity: number | null = configurationType === 'Usage' || configurationType === 'Hourly'
    ? null
    // A per-unit quantity is billable as written, zero included.
    : isUnit ? quantity ?? 1 : typeof quantity === 'number' && quantity > 0 ? quantity : 1;
  // A template stores its member rates in its own base currency. Absent an
  // explicit rate, snapshot the catalog price IN THAT CURRENCY (mode default,
  // then the current service_prices row); never the currency-untagged
  // service_catalog.default_rate. No price in the currency leaves the member
  // rate null so it follows the catalog.
  // A per-unit rate lives only in the fixed row, never on these two rows.
  let resolvedRate: number | null = null;
  if (isUnit) {
    resolvedRate = null;
  } else if (typeof customRate === 'number') {
    resolvedRate = customRate;
  } else {
    const template = await tenantScopedTable(trx, tenant, 'contract_templates')
      .where({ template_id: templateLine.template_id })
      .first('currency_code') as { currency_code?: string } | undefined;
    if (template?.currency_code) {
      const catalog = await fetchCurrencyCatalogRates(trx, tenant, [serviceId], 'fixed', template.currency_code);
      resolvedRate = catalog.modeDefaults.get(serviceId) ?? catalog.currentPrices.get(serviceId) ?? null;
    }
  }

  if (configurationType === 'Usage' && resolvedTypeConfig.base_rate === undefined && resolvedRate !== null) {
    resolvedTypeConfig = { ...resolvedTypeConfig, base_rate: resolvedRate };
  }

  const existingService = await tenantScopedTable(trx, tenant, 'contract_template_line_services')
    .where({ template_line_id: templateLine.template_line_id, service_id: serviceId })
    .first();

  if (existingService) {
    await tenantScopedTable(trx, tenant, 'contract_template_line_services')
      .where({ template_line_id: templateLine.template_line_id, service_id: serviceId })
      .update({
        quantity: resolvedQuantity,
        custom_rate: resolvedRate,
        updated_at: now,
      });
  } else {
    await tenantScopedTable(trx, tenant, 'contract_template_line_services').insert({
      tenant,
      template_line_id: templateLine.template_line_id,
      service_id: serviceId,
      quantity: resolvedQuantity,
      custom_rate: resolvedRate,
      created_at: now,
      updated_at: now,
    });
  }

  // A re-add that changes the basis leaves other-currency prices meaning something else.
  let basisChanged = false;
  if (existingConfig) {
    if (fixed) {
      basisChanged = fixed.basis !== fixed.previousBasis;
    } else {
      const stored = await tenantScopedTable(trx, tenant, 'contract_template_line_service_fixed_config')
        .where({ config_id: configId })
        .first();
      basisChanged = stored?.pricing_basis === 'unit';
    }
  }

  if (existingConfig) {
    await tenantScopedTable(trx, tenant, 'contract_template_line_service_configuration')
      .where({ config_id: existingConfig.config_id })
      .update({
        configuration_type: configurationType,
        custom_rate: resolvedRate,
        quantity: resolvedQuantity,
        updated_at: now,
      });
  } else {
    await tenantScopedTable(trx, tenant, 'contract_template_line_service_configuration').insert({
      tenant,
      config_id: configId,
      template_line_id: templateLine.template_line_id,
      service_id: serviceId,
      configuration_type: configurationType,
      custom_rate: resolvedRate,
      quantity: resolvedQuantity,
      created_at: now,
      updated_at: now,
    });
  }

  await templateConfigService.clearStaleTemplateTypeRows(trx, configId, configurationType);
  await templateConfigService.upsertTemplateTypeConfig(trx, configId, configurationType, resolvedTypeConfig);
  if (basisChanged) {
    await deleteTemplateServicePrices(trx, tenant, templateLine.template_line_id, serviceId);
  }

  return configId;
}

async function addServiceToLiveContractLine(
  trx: Knex.Transaction,
  tenant: string,
  user: IUser,
  contractLineId: string,
  serviceId: string,
  quantity?: number,
  customRate?: number | null,
  configType?: 'Fixed' | 'Hourly' | 'Usage' | 'Bucket',
  typeConfig?: Partial<
    IContractLineServiceFixedConfig |
    IContractLineServiceHourlyConfig |
    IContractLineServiceUsageConfig |
    IContractLineServiceBucketConfig
  >,
  rateTiers?: IContractLineServiceRateTier[],
): Promise<string> {
  const service = await tenantScopedTable(trx, tenant, 'service_catalog')
    .where({ service_id: serviceId })
    .first() as IService | undefined;
  if (!service) {
    throw new Error(`Service ${serviceId} not found`);
  }

  const contractLine = await assertLiveContractLineIsAuthorable(trx, tenant, contractLineId);
  assertServiceEligibleForContractLine(service, contractLine.contract_line_type);

  if (service.item_kind === 'product') {

    const contract = contractLine.contract_id
      ? await tenantScopedTable(trx, tenant, 'contracts')
          .where({ contract_id: contractLine.contract_id })
          .select('currency_code')
          .first()
      : null;
    const currencyCode = contract?.currency_code ?? 'USD';
    const hasOverride = customRate !== undefined && customRate !== null;
    if (!hasOverride) {
      const priceRow = await tenantScopedTable(trx, tenant, 'service_prices')
        .where({ service_id: serviceId, currency_code: currencyCode })
        .select('price_id')
        .first();
      if (!priceRow) {
        throw new Error(
          `Product "${service.service_name}" does not have ${currencyCode} pricing. Add a price in the catalog or enter a custom rate.`
        );
      }
    }
  }

  const { configurationType, typeConfig: policyTypeConfig } = resolveContractLineServiceConfig(
    contractLine.contract_line_type,
    configType,
    service,
    typeConfig,
  );

  let resolvedTypeConfig = policyTypeConfig;
  if (configurationType === 'Fixed') {
    // A stored fixed-member rate states its meaning. A per-unit service is
    // always per_unit; a bundle member's caller must say (the shared add-service
    // UIs snapshot a catalog unit price, so they stamp per_unit).
    const fixedTypeConfig = resolvedTypeConfig as Partial<IContractLineServiceFixedConfig>;
    if (fixedTypeConfig.base_rate != null && fixedTypeConfig.base_rate_basis == null && fixedTypeConfig.pricing_basis === 'unit') {
      resolvedTypeConfig = { ...fixedTypeConfig, base_rate_basis: 'per_unit' };
    }
  }

  const existingMembership = await tenantScopedTable(trx, tenant, 'contract_line_services')
    .where({ contract_line_id: contractLineId, service_id: serviceId })
    .first();
  if (!existingMembership) {
    await tenantScopedTable(trx, tenant, 'contract_line_services').insert({
      tenant,
      contract_line_id: contractLineId,
      service_id: serviceId,
    });
  }

  const configurationService = new ContractLineServiceConfigurationService(trx, tenant);
  const existingConfig = await configurationService.getConfigurationForService(contractLineId, serviceId, 'live');
  if (existingConfig) {
    if (existingConfig.configuration_type !== configurationType) {
      return configurationService.rebindConfiguration(user as IUserWithRoles, existingConfig.config_id, {
        targetContractLineId: contractLineId,
        targetServiceId: serviceId,
        configurationType,
        mutableValues: {
          custom_rate: customRate,
          quantity: configurationType === 'Usage' ? undefined : quantity ?? 1,
        },
        typeConfig: resolvedTypeConfig,
        rateTiers,
      });
    }
    await configurationService.updateConfiguration(
      existingConfig.config_id,
      {
        custom_rate: customRate,
        quantity: configurationType === 'Usage' ? undefined : quantity ?? 1,
      },
      resolvedTypeConfig,
      rateTiers,
    );
    return existingConfig.config_id;
  }

  return configurationService.createConfiguration(
    {
      tenant,
      contract_line_id: contractLineId,
      service_id: serviceId,
      configuration_type: configurationType,
      custom_rate: customRate,
      quantity: configurationType === 'Usage' ? undefined : quantity ?? 1,
    },
    resolvedTypeConfig,
    rateTiers,
  );
}

export async function assertLiveContractLineIsAuthorable(
  trx: Knex.Transaction,
  tenant: string,
  contractLineId: string,
) {
  const contractLine = await tenantScopedTable(trx, tenant, 'contract_lines')
    .where({ contract_line_id: contractLineId })
    .first();
  if (!contractLine) {
    throw new Error(`Contract line ${contractLineId} not found`);
  }

  if (contractLine.contract_id) {
    const contract = await tenantScopedTable(trx, tenant, 'contracts')
      .where({ contract_id: contractLine.contract_id })
      .select('is_system_managed_default')
      .first();
    if (contract?.is_system_managed_default === true) {
      throw new Error('System-managed default contracts are attribution-only; contract-line service configuration authoring is disabled.');
    }
  }
  return contractLine;
}

async function removeServiceFromTemplateLine(
  trx: Knex.Transaction,
  tenant: string,
  contractLineId: string,
  serviceId: string,
): Promise<void> {
  const templateConfigs = await tenantScopedTable(trx, tenant, 'contract_template_line_service_configuration')
    .where({ template_line_id: contractLineId, service_id: serviceId })
    .select('config_id');
  if (templateConfigs.length > 0) {
    const configIds = (templateConfigs as Array<{ config_id: string }>).map((config) => config.config_id);
    await tenantScopedTable(trx, tenant, 'contract_template_line_service_fixed_config')
      .whereIn('config_id', configIds)
      .delete();
    await tenantScopedTable(trx, tenant, 'contract_template_line_service_hourly_config')
      .whereIn('config_id', configIds)
      .delete();
    await tenantScopedTable(trx, tenant, 'contract_template_line_service_usage_config')
      .whereIn('config_id', configIds)
      .delete();
    await tenantScopedTable(trx, tenant, 'contract_template_line_service_bucket_config')
      .whereIn('config_id', configIds)
      .delete();
    await tenantScopedTable(trx, tenant, 'contract_template_line_service_configuration')
      .whereIn('config_id', configIds)
      .delete();
  }
  await tenantScopedTable(trx, tenant, 'contract_template_line_services')
    .where({ template_line_id: contractLineId, service_id: serviceId })
    .delete();
  // The service's per-currency prices go with it (price rows carry no FK on service_id).
  await deleteTemplateServicePrices(trx, tenant, contractLineId, serviceId);
}

async function removeServiceFromLiveContractLine(
  trx: Knex.Transaction,
  tenant: string,
  contractLineId: string,
  serviceId: string,
): Promise<void> {
  await assertLiveContractLineIsAuthorable(trx, tenant, contractLineId);
  const configurationService = new ContractLineServiceConfigurationService(trx, tenant);
  const configurations = await configurationService.getConfigurationsForPlan(contractLineId);
  for (const configuration of configurations) {
    if (configuration.service_id === serviceId) {
      await configurationService.deleteConfiguration(configuration.config_id);
    }
  }
  await tenantScopedTable(trx, tenant, 'contract_line_services')
    .where({ contract_line_id: contractLineId, service_id: serviceId })
    .delete();
}

export interface MembershipWriteState {
  membershipExists: boolean;
  configurationExists: boolean;
}

type MembershipTarget = Awaited<ReturnType<typeof lockContractLineOwner>>;

export async function authorizeMembershipWrite(
  trx: Knex.Transaction,
  tenant: string,
  user: IUserWithRoles,
  contractLineId: string,
  serviceId: string,
  mode: 'auto' | 'live' = 'auto',
): Promise<MembershipWriteState> {
  assertMspBillingPrincipal(user, tenant);
  const target = await lockContractLineOwner(trx, tenant, contractLineId, mode);
  return authorizeLockedMembershipWrite(trx, tenant, user, contractLineId, serviceId, target);
}

/**
 * The one authorization rule for writes to a line's service membership.
 *
 * Permission is decided from the rows the transaction is about to write, read
 * under a lock on the line, never from a list the caller declared:
 *   - a missing membership or configuration requires `billing:create`;
 *   - rewriting an existing configuration requires `billing:update`, even
 *     when a membership must also be created;
 *   - template writes also update any existing membership row.
 *
 * The configuration row is `contract_line_service_configuration` for a live
 * line (what addServiceToLiveContractLine creates/updates) and
 * `contract_template_line_service_configuration` for a template line.
 *
 * Call this before the first row is written. The `FOR UPDATE` on the line
 * serializes membership writes per line, so the existence read is a fact held
 * until commit rather than a check-then-act observation.
 */
async function authorizeLockedMembershipWrite(
  trx: Knex.Transaction,
  tenant: string,
  user: IUserWithRoles,
  contractLineId: string,
  serviceId: string,
  target: MembershipTarget,
): Promise<MembershipWriteState> {
  const template = target.kind === 'template';
  if (!template) await assertContractLineClientScope(trx, tenant, user, contractLineId);
  const membershipTable = template ? 'contract_template_line_services' : 'contract_line_services';
  const configurationTable = template ? 'contract_template_line_service_configuration' : 'contract_line_service_configuration';
  const lineKey = template ? 'template_line_id' : 'contract_line_id';

  const membership = await tenantScopedTable(trx, tenant, membershipTable)
    .where({ [lineKey]: contractLineId, service_id: serviceId })
    .first();
  const configuration = await tenantScopedTable(trx, tenant, configurationTable)
    .where({ [lineKey]: contractLineId, service_id: serviceId })
    .first();
  const state: MembershipWriteState = {
    membershipExists: Boolean(membership),
    configurationExists: Boolean(configuration),
  };

  const requiredActions: Array<'create' | 'update'> = [];
  if (!state.membershipExists || !state.configurationExists) requiredActions.push('create');
  if (state.configurationExists || (template && state.membershipExists)) requiredActions.push('update');

  for (const action of requiredActions) {
    if (await hasMspBillingPermission(user, tenant, 'billing', action, trx)) continue;
    const service = await tenantScopedTable(trx, tenant, 'service_catalog')
      .where({ service_id: serviceId })
      .first('service_name') as { service_name?: string } | undefined;
    const label = service?.service_name ? `"${service.service_name}" (${serviceId})` : serviceId;
    throw new Error(
      `Permission denied: billing:${action} required to ${action === 'create' ? 'attach' : 'modify'} service ${label} on contract line ${contractLineId}`,
    );
  }
  return state;
}

export function findLiveBucketOverlayMember(
  trx: Knex.Transaction,
  tenant: string,
  contractLineId: string,
  serviceId: string,
) {
  return tenantScopedTable(trx, tenant, 'contract_line_bucket_services')
    .where({ contract_line_id: contractLineId, service_id: serviceId })
    .first<{ bucket_id: string }>('bucket_id');
}

/** Classify the stored configuration in the same transaction as the upsert. */
export async function authorizeConfigurationUpsert(
  trx: Knex.Transaction,
  tenant: string,
  user: IUserWithRoles,
  contractLineId: string,
  lookup:
    | { serviceId: string; bucketOverlay?: boolean }
    | { serviceId: string; bucketOverlay: true; mergeLiveMembership: true }
    | { configId: string },
) {
  assertMspBillingPrincipal(user, tenant);
  const liveOnly = 'configId' in lookup || 'mergeLiveMembership' in lookup;
  const target = await lockContractLineOwner(trx, tenant, contractLineId, liveOnly ? 'live' : 'auto');
  if (target.kind === 'live') await assertContractLineClientScope(trx, tenant, user, contractLineId);
  const db = tenantDb(trx, tenant);
  let existing;
  if ('configId' in lookup) {
    const base = await db.table('contract_line_service_configuration')
      .where({ contract_line_id: contractLineId, config_id: lookup.configId }).first('config_id');
    if (!base) throw new Error('Service configuration not found.');
    existing = await db.table('user_type_rates').where({ config_id: lookup.configId }).first();
  } else if (lookup.bucketOverlay && target.kind === 'live') {
    existing = await findLiveBucketOverlayMember(trx, tenant, contractLineId, lookup.serviceId);
  } else if (target.kind === 'template') {
    const configurations = db.table('contract_template_line_service_configuration as cfg')
      .where({ 'cfg.template_line_id': contractLineId, 'cfg.service_id': lookup.serviceId });
    if (lookup.bucketOverlay) {
      db.tenantJoin(configurations, 'contract_template_line_service_bucket_config as bucket', 'cfg.config_id', 'bucket.config_id');
    }
    existing = await configurations.first('cfg.config_id');
  } else {
    existing = await db.table('contract_line_service_configuration')
      .where({ contract_line_id: contractLineId, service_id: lookup.serviceId }).first('config_id');
  }
  const action = existing ? 'update' : 'create';
  const context = 'mergeLiveMembership' in lookup
    ? `save bucket overlays without billing:${action}`
    : 'save contract line service configuration';
  await assertMspContractBillingPermission(user, tenant, action, context, trx);
  // Only overlay creation can merge quantity and custom rate into a member.
  // The create grant already covers inserting a missing membership.
  if (!existing && 'mergeLiveMembership' in lookup) {
    const membership = await db.table('contract_line_services')
      .where({ contract_line_id: contractLineId, service_id: lookup.serviceId }).first('service_id');
    if (membership) {
      await assertMspContractBillingPermission(
        user, tenant, 'update', 'modify contract line service membership without billing:update', trx,
      );
    }
  }
  return target;
}

export async function addServiceToContractLineInTransaction(
  trx: Knex.Transaction,
  tenant: string,
  user: IUserWithRoles,
  contractLineId: string,
  serviceId: string,
  quantity?: number,
  customRate?: number | null,
  configType?: 'Fixed' | 'Hourly' | 'Usage' | 'Bucket',
  typeConfig?: Partial<
    IContractLineServiceFixedConfig |
    IContractLineServiceHourlyConfig |
    IContractLineServiceUsageConfig |
    IContractLineServiceBucketConfig
  >,
  rateTiers?: IContractLineServiceRateTier[],
): Promise<string> {
  assertMspBillingPrincipal(user, tenant);
  const target = await lockContractLineOwner(trx, tenant, contractLineId, 'auto');
  return addToLockedLine(target, trx, tenant, user, contractLineId, serviceId, quantity, customRate, configType, typeConfig, rateTiers);
}

async function addToLockedLine(
  target: MembershipTarget,
  ...[trx, tenant, user, contractLineId, serviceId, quantity, customRate, configType, typeConfig, rateTiers]:
    Parameters<typeof addServiceToContractLineInTransaction>
): Promise<string> {
  await authorizeLockedMembershipWrite(trx, tenant, user, contractLineId, serviceId, target);
  if (target.kind === 'template') {
    return addServiceToTemplateLine(
      trx,
      tenant,
      target.line,
      serviceId,
      quantity,
      customRate ?? undefined,
      configType,
      typeConfig,
      rateTiers,
    );
  }
  return addServiceToLiveContractLine(
    trx,
    tenant,
    user,
    contractLineId,
    serviceId,
    quantity,
    customRate,
    configType,
    typeConfig,
    rateTiers,
  );
}

export async function removeServiceFromContractLineInTransaction(
  trx: Knex.Transaction,
  tenant: string,
  contractLineId: string,
  serviceId: string,
  mode: 'auto' | 'live' | 'template' = 'auto',
): Promise<void> {
  const target = await lockContractLineOwner(trx, tenant, contractLineId, mode);
  if (target.kind === 'template') {
    await removeServiceFromTemplateLine(trx, tenant, contractLineId, serviceId);
    return;
  }
  await removeServiceFromLiveContractLine(trx, tenant, contractLineId, serviceId);
}


/**
 * Removals then additions on a caller-owned transaction. Callers own validation and
 * rematerialization; membership-write permission is enforced per row by
 * authorizeLockedMembershipWrite against the selected line.
 */
export async function applyContractLineServiceMembershipChangesInTransaction(
  trx: Knex.Transaction,
  tenant: string,
  user: IUserWithRoles,
  contractLineId: string,
  changes: ContractLineServiceMembershipChanges,
  mode: 'auto' | 'live' = 'auto',
): Promise<void> {
  assertMspBillingPrincipal(user, tenant);
  if (!changes.removals.length && !changes.additions.length) return;
  if (changes.removals.length) {
    await assertMspContractBillingPermission(user, tenant, 'delete', 'remove contract line services', trx);
  }
  const target = await lockContractLineOwner(trx, tenant, contractLineId, mode);
  if (target.kind === 'live') await assertContractLineClientScope(trx, tenant, user, contractLineId);
  const remove = target.kind === 'template' ? removeServiceFromTemplateLine : removeServiceFromLiveContractLine;
  for (const serviceId of changes.removals) {
    await remove(trx, tenant, contractLineId, serviceId);
  }
  for (const addition of changes.additions) {
    await addToLockedLine(
      target,
      trx,
      tenant,
      user,
      contractLineId,
      addition.serviceId,
      addition.quantity,
      addition.customRate,
      addition.configurationType,
      addition.typeConfig,
      addition.rateTiers,
    );
  }
}
