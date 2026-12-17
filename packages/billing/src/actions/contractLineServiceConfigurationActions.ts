'use server';

import { lockTenantBilling } from '../lib/billing/billingMutationLock';
import { assertContractLineClientScope, assertContractConfigurationClientScope } from '../lib/billing/contractLineClientScope';

import { createTenantKnex, tenantDb } from '@alga-psa/db';
import { resolveUnitOfMeasure } from '@alga-psa/core/unitOfMeasure';
import { withTransaction } from '@alga-psa/db';
import { upsertBucketOverlayInTransaction } from './bucketOverlayActions';
import { ContractLineServiceConfigurationService, type ConfigurationRebindInput } from '../services/contractLineServiceConfigurationService';
import {
  IContractLineServiceConfiguration,
  IContractLineServiceHourlyConfig,
  IContractLineServiceUsageConfig,
  IContractLineServiceBucketConfig,
  IContractLineServiceRateTierInput,
  IUserTypeRate,
  ContractLineServiceConfigurationMutableValues,
  UsageMeasurementMode,
  IUserWithRoles
} from '@alga-psa/types';
import { withAuth } from '@alga-psa/auth';
import { hasPermission } from '@alga-psa/auth/rbac';
import {
  actionError,
  permissionError,
  getActionErrorMessageKey,
  isActionMessageError,
  isActionPermissionError,
} from '@alga-psa/ui/lib/errorHandling';
import type { ActionMessageError, ActionPermissionError } from '@alga-psa/ui/lib/errorHandling';
import { setUsageMeasurementModeInTransaction } from '../lib/billing/usageMeasurementTransitions';
import { FixedMemberRatePairError } from '@alga-psa/shared/billingClients/fixedMemberRate';

export type ContractLineServiceConfigActionError = ActionMessageError | ActionPermissionError;

function contractLineServiceConfigActionErrorFrom(error: unknown): ContractLineServiceConfigActionError | null {
  if (error instanceof Error && error.message.startsWith('Permission denied:')) {
    return permissionError(error.message, getActionErrorMessageKey(error));
  }

  if (error instanceof Error) {
    if (error.message === 'System-managed default contracts are attribution-only; contract-line service configuration authoring is disabled.') {
      return actionError(error.message);
    }
    if (
      error.message.startsWith('This item has scheduled recurring quantity/price revisions.') ||
      error.message.startsWith('This item appears on an issued invoice.') ||
      error.message.startsWith('Configuration type ') ||
      error.message.includes('is inactive and cannot be attached to contract lines.') ||
      error.message === 'Products can only be added to fixed-fee contract lines.'
    ) {
      return actionError(error.message);
    }
    if (error.message.includes('not found')) {
      return actionError('The selected service configuration is no longer available. Please refresh and try again.', 'msp/contract-lines:errors.configuration.unavailable');
    }
  }

  const dbError = error as { code?: string; column?: string };
  if (dbError?.code === '22P02') {
    return actionError('One of the selected service configuration values is invalid. Please refresh and try again.', 'msp/contract-lines:errors.configuration.invalidValue');
  }
  if (dbError?.code === '23502') {
    return dbError.column
      ? actionError(
          `Missing required service configuration field: ${dbError.column}.`,
          'msp/contract-lines:errors.configuration.missingFieldNamed',
          { field: dbError.column },
        )
      : actionError('Missing required service configuration field.', 'msp/contract-lines:errors.configuration.missingField');
  }
  if (dbError?.code === '23503') {
    return actionError('The selected contract line or service no longer exists. Please refresh and try again.', 'msp/contract-lines:errors.service.referenceMissing');
  }
  if (dbError?.code === '23505') {
    return actionError('This service configuration already exists for the selected contract line.', 'msp/contract-lines:errors.configuration.duplicate');
  }
  // The fixed-config model refuses a split rate/basis pair before the DB
  // CHECK does; to the operator both are the same "value not allowed". Matched
  // by name too, since a bundled copy of the class defeats instanceof.
  if (
    dbError?.code === '23514' ||
    error instanceof FixedMemberRatePairError ||
    (error as { name?: string } | null)?.name === 'FixedMemberRatePairError'
  ) {
    return actionError('One of the service configuration values is not allowed. Please review the form and try again.', 'msp/contract-lines:errors.configuration.notAllowed');
  }

  return null;
}

async function isTemplateLine(knex: any, tenant: string, contractLineId: string): Promise<boolean> {
  const row = await tenantDb(knex, tenant)
    .table('contract_template_lines')
    .where({ template_line_id: contractLineId })
    .first();
  return Boolean(row);
}

async function assertContractLineIsAuthorableByLineId(
  knex: any,
  tenant: string,
  contractLineId: string,
): Promise<void> {
  const db = tenantDb(knex, tenant);
  const query = db.table('contract_lines as cl');
  db.tenantJoin(query, 'contracts as c', 'cl.contract_id', 'c.contract_id');

  const row = await query
    .where('cl.contract_line_id', contractLineId)
    .select({ is_system_managed_default: 'c.is_system_managed_default' })
    .first();

  if (row?.is_system_managed_default === true) {
    throw new Error('System-managed default contracts are attribution-only; contract-line service configuration authoring is disabled.');
  }
}

async function assertContractLineIsAuthorableByConfigId(
  knex: any,
  tenant: string,
  configId: string,
): Promise<void> {
  const db = tenantDb(knex, tenant);
  const query = db.table('contract_line_service_configuration as cfg');
  db.tenantJoin(query, 'contract_lines as cl', 'cfg.contract_line_id', 'cl.contract_line_id');
  db.tenantJoin(query, 'contracts as c', 'cl.contract_id', 'c.contract_id');

  const row = await query
    .where('cfg.config_id', configId)
    .select({ is_system_managed_default: 'c.is_system_managed_default' })
    .first();

  if (row?.is_system_managed_default === true) {
    throw new Error('System-managed default contracts are attribution-only; contract-line service configuration authoring is disabled.');
  }
}

export const getConfigurationWithDetails = withAuth(async (
  user,
  { tenant },
  configId: string,
  effectiveDate?: string
) => {
  try {
    if (!await hasPermission(user, 'billing', 'read')) {
      return permissionError('Permission denied: billing read required', 'msp/billing:errors.permissions.billingRead');
    }
    const { knex } = await createTenantKnex();
    if (!tenant) {
      throw new Error('tenant context not found');
    }
    const service = new ContractLineServiceConfigurationService(knex, tenant);
    return service.getConfigurationWithDetails(configId, effectiveDate ?? new Date().toISOString().slice(0, 10));
  } catch (error) {
    console.error(`Error fetching service configuration ${configId}:`, error);
    const expected = contractLineServiceConfigActionErrorFrom(error);
    if (expected) {
      return expected;
    }
    throw error;
  }
});

export const getConfigurationsForPlan = withAuth(async (
  user,
  { tenant },
  contractLineId: string
) => {
  try {
    if (!await hasPermission(user, 'billing', 'read')) {
      return permissionError('Permission denied: billing read required', 'msp/billing:errors.permissions.billingRead');
    }
    const { knex } = await createTenantKnex();
    if (!tenant) {
      throw new Error('tenant context not found');
    }
    const service = new ContractLineServiceConfigurationService(knex, tenant);
    return service.getConfigurationsForPlan(contractLineId);
  } catch (error) {
    console.error(`Error fetching service configurations for contract line ${contractLineId}:`, error);
    const expected = contractLineServiceConfigActionErrorFrom(error);
    if (expected) {
      return expected;
    }
    throw error;
  }
});

export const getConfigurationForService = withAuth(async (
  user,
  { tenant },
  contractLineId: string,
  serviceId: string
) => {
  try {
    if (!await hasPermission(user, 'billing', 'read')) {
      return permissionError('Permission denied: billing read required', 'msp/billing:errors.permissions.billingRead');
    }
    const { knex } = await createTenantKnex();
    if (!tenant) {
      throw new Error('tenant context not found');
    }
    const service = new ContractLineServiceConfigurationService(knex, tenant);
    return service.getConfigurationForService(contractLineId, serviceId);
  } catch (error) {
    console.error(`Error fetching service configuration for contract line ${contractLineId} and service ${serviceId}:`, error);
    const expected = contractLineServiceConfigActionErrorFrom(error);
    if (expected) {
      return expected;
    }
    throw error;
  }
});

export const createConfiguration = withAuth(async (
  user,
  { tenant },
  baseConfig: Omit<IContractLineServiceConfiguration, 'config_id' | 'created_at' | 'updated_at'>,
  typeConfig: Partial<IContractLineServiceUsageConfig | IContractLineServiceBucketConfig | Record<string, unknown>>,
  rateTiers?: IContractLineServiceRateTierInput[],
  userTypeRates?: Array<Omit<IUserTypeRate, 'created_at' | 'updated_at' | 'config_id' | 'rate_id'>>
) => {
  try {
    if (!await hasPermission(user, 'billing', 'create')) {
      return permissionError('Permission denied: billing create required', 'msp/billing:errors.permissions.billingCreate');
    }
    const { knex } = await createTenantKnex();
    if (!tenant) {
      throw new Error('tenant context not found');
    }
    return await withTransaction(knex, async (trx) => {
      await lockTenantBilling(trx, tenant);
      await assertContractLineIsAuthorableByLineId(trx, tenant, baseConfig.contract_line_id);
      const service = new ContractLineServiceConfigurationService(trx, tenant);
      return service.createConfiguration(baseConfig, typeConfig, rateTiers as any, userTypeRates);
    });
  } catch (error) {
    console.error(`Error creating service configuration for contract line ${baseConfig.contract_line_id}:`, error);
    const expected = contractLineServiceConfigActionErrorFrom(error);
    if (expected) {
      return expected;
    }
    throw error;
  }
});

export const updateConfiguration = withAuth(async (
  user,
  { tenant },
  configId: string,
  baseConfig?: ContractLineServiceConfigurationMutableValues,
  typeConfig?: Partial<IContractLineServiceUsageConfig | IContractLineServiceBucketConfig | Record<string, unknown>>,
  rateTiers?: IContractLineServiceRateTierInput[]
) => {
  try {
    if (!await hasPermission(user, 'billing', 'update')) {
      return permissionError('Permission denied: billing update required', 'msp/billing:errors.permissions.billingUpdate');
    }
    const { knex } = await createTenantKnex();
    if (!tenant) throw new Error('tenant context not found');
    return await withTransaction(knex, async (trx) => {
      await lockTenantBilling(trx, tenant);
      await assertContractConfigurationClientScope(trx, tenant, user, configId);
      await assertContractLineIsAuthorableByConfigId(trx, tenant, configId);
      const service = new ContractLineServiceConfigurationService(trx, tenant);
      return service.updateConfiguration(configId, baseConfig, typeConfig, rateTiers as any);
    });
  } catch (error) {
    console.error(`Error updating service configuration ${configId}:`, error);
    const expected = contractLineServiceConfigActionErrorFrom(error);
    if (expected) {
      return expected;
    }
    throw error;
  }
});

export const rebindConfiguration = withAuth(async (
  user,
  { tenant },
  configId: string,
  input: ConfigurationRebindInput,
) => {
  try {
    const { knex } = await createTenantKnex();
    if (!tenant) throw new Error('tenant context not found');
    return await withTransaction(knex, async (trx) => {
      await lockTenantBilling(trx, tenant);
      await assertContractConfigurationClientScope(trx, tenant, user, configId);
      await assertContractLineClientScope(trx, tenant, user, input.targetContractLineId);
      const service = new ContractLineServiceConfigurationService(trx, tenant);
      return service.rebindConfiguration(user as IUserWithRoles, configId, input);
    });
  } catch (error) {
    console.error(`Error rebinding service configuration ${configId}:`, error);
    const expected = contractLineServiceConfigActionErrorFrom(error);
    if (expected) return expected;
    throw error;
  }
});

export const deleteConfiguration = withAuth(async (
  user,
  { tenant },
  configId: string
) => {
  try {
    if (!await hasPermission(user, 'billing', 'delete')) {
      return permissionError('Permission denied: billing delete required', 'msp/billing:errors.permissions.billingDelete');
    }
    const { knex } = await createTenantKnex();
    if (!tenant) {
      throw new Error('tenant context not found');
    }
    await assertContractLineIsAuthorableByConfigId(knex, tenant, configId);
    const service = new ContractLineServiceConfigurationService(knex, tenant);
    return service.deleteConfiguration(configId);
  } catch (error) {
    console.error(`Error deleting service configuration ${configId}:`, error);
    const expected = contractLineServiceConfigActionErrorFrom(error);
    if (expected) {
      return expected;
    }
    throw error;
  }
});

export const upsertPlanServiceHourlyConfiguration = withAuth(async (
  user,
  { tenant },
  contractLineId: string,
  serviceId: string,
  hourlyConfigData: Partial<IContractLineServiceHourlyConfig>
) => {
  try {
    if (!await hasPermission(user, 'billing', 'create')) {
      return permissionError('Permission denied: billing create required', 'msp/billing:errors.permissions.billingCreate');
    }
    const { knex } = await createTenantKnex();
    if (!tenant) throw new Error('tenant context not found');
    return await withTransaction(knex, async (trx) => {
      await lockTenantBilling(trx, tenant);
      await assertContractLineClientScope(trx, tenant, user, contractLineId);
      await assertContractLineIsAuthorableByLineId(trx, tenant, contractLineId);
      const service = new ContractLineServiceConfigurationService(trx, tenant);
      return service.upsertPlanServiceHourlyConfiguration(contractLineId, serviceId, hourlyConfigData, user as IUserWithRoles);
    });
  } catch (error) {
    console.error(`Error upserting hourly configuration for contract line ${contractLineId} and service ${serviceId}:`, error);
    const expected = contractLineServiceConfigActionErrorFrom(error);
    if (expected) {
      return expected;
    }
    throw error;
  }
});

export const upsertPlanServiceBucketConfigurationAction = withAuth(async (
  user,
  { tenant },
  contractLineId: string,
  serviceId: string,
  bucketConfigData: Partial<IContractLineServiceBucketConfig>
) => {
  try {
    if (!await hasPermission(user, 'billing', 'create')) {
      return permissionError('Permission denied: billing create required', 'msp/billing:errors.permissions.billingCreate');
    }
    const { knex } = await createTenantKnex();
    await assertContractLineClientScope(knex, tenant, user, contractLineId);
    if (!tenant) {
      throw new Error('tenant context not found');
    }
    await assertContractLineIsAuthorableByLineId(knex, tenant, contractLineId);
    // Route through the compat layer so the bucket overlay is materialized as
    // the single-member pool the engine and burn service actually read. The
    // legacy per-service tables are frozen; writing only those (as this action
    // used to) silently produced buckets that never billed or burned.
    const totalMinutes = bucketConfigData.total_minutes;
    const overageRate = bucketConfigData.overage_rate;
    if (totalMinutes == null || overageRate == null) {
      return actionError('Missing required bucket overlay fields.', 'msp/contract-lines:errors.configuration.bucketOverlayFieldsMissing');
    }
    // LEVERAGE: pattern template-vs-live-branch — template lines have no bucket pools; they
    // store the overlay in contract_template_line_service_bucket_config.
    if (await isTemplateLine(knex, tenant, contractLineId)) {
      const templateService = new ContractLineServiceConfigurationService(knex, tenant);
      const configId = await templateService.upsertPlanServiceBucketConfiguration(contractLineId, serviceId, {
        total_minutes: totalMinutes,
        overage_rate: overageRate,
        allow_rollover: bucketConfigData.allow_rollover ?? false,
        billing_period: bucketConfigData.billing_period ?? 'monthly',
      }, user as IUserWithRoles);
      return { configId };
    }
    let configId = '';
    await withTransaction(knex, async (trx) => {
      await lockTenantBilling(trx, tenant);
      await assertContractLineClientScope(trx, tenant, user, contractLineId);
      await assertContractLineIsAuthorableByLineId(trx, tenant, contractLineId);
      configId = await upsertBucketOverlayInTransaction(
        trx,
        tenant,
        user,
        contractLineId,
        serviceId,
        {
          total_minutes: totalMinutes,
          overage_rate: overageRate,
          allow_rollover: bucketConfigData.allow_rollover ?? false,
          billing_period: (bucketConfigData.billing_period ?? 'monthly') as 'weekly' | 'monthly',
        },
        null,
        null,
      );
    });
    // Backward-compatible success contract: the returned value must carry the
    // configId (the pool identity serving this (line, service) overlay).
    return { configId };
  } catch (error) {
    console.error(`Error upserting bucket configuration for contract line ${contractLineId} and service ${serviceId}:`, error);
    const expected = contractLineServiceConfigActionErrorFrom(error);
    if (expected) {
      return expected;
    }
    throw error;
  }
});

/** Rolls back a create-with-mode when the transition guard refuses it. */
class RefusedMeasurementTransitionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RefusedMeasurementTransitionError';
  }
}

type UsageConfigPayload = {
  contractLineId: string;
  serviceId: string;
  base_rate?: number;
  unit_of_measure?: string;
  minimum_usage?: number;
  enable_tiered_pricing?: boolean;
  /**
   * Explicit measurement intent for this usage configuration. Omitted leaves
   * the stored mode untouched (legacy configurations stay additive). A change
   * is applied through {@link setUsageMeasurementMode} so the conversion guard
   * — not this generic upsert — decides whether the transition is safe.
   */
  measurement_mode?: UsageMeasurementMode;
  tiers?: Array<{ min_quantity: number; max_quantity?: number; rate: number }>;
};

export const upsertPlanServiceConfiguration = withAuth(async (
  user,
  { tenant },
  payload: UsageConfigPayload
) => {
  try {
    if (!await hasPermission(user, 'billing', 'create')) {
      return permissionError('Permission denied: billing create required', 'msp/billing:errors.permissions.billingCreate');
    }
    const { knex } = await createTenantKnex();
    await assertContractLineClientScope(knex, tenant, user, payload.contractLineId);
    if (!tenant) {
      throw new Error('tenant context not found');
    }
    await assertContractLineIsAuthorableByLineId(knex, tenant, payload.contractLineId);
    const service = new ContractLineServiceConfigurationService(knex, tenant);

    // LEVERAGE: pattern template-vs-live-branch — template usage config is a plain upsert (no tiers/measurement mode).
    if (await isTemplateLine(knex, tenant, payload.contractLineId)) {
      if (payload.enable_tiered_pricing || (payload.tiers && payload.tiers.length > 0)) {
        return actionError('Rate tiers are not supported on contract template lines; remove the tiers or configure them on a live contract line.');
      }
      return service.upsertPlanServiceUsageConfiguration(payload.contractLineId, payload.serviceId, {
        unit_rate: payload.base_rate,
        unit_of_measure: payload.unit_of_measure,
        enable_tiered_pricing: payload.enable_tiered_pricing,
        minimum_usage: payload.minimum_usage,
      }, user as IUserWithRoles);
    }

    const usageConfig: Partial<IContractLineServiceUsageConfig> = {
      unit_of_measure: payload.unit_of_measure ?? resolveUnitOfMeasure({ fallback: 'C62' }).label,
      enable_tiered_pricing: payload.enable_tiered_pricing ?? false,
      minimum_usage: payload.minimum_usage ?? undefined,
      base_rate: payload.base_rate ?? undefined
    };

    const rateTiers: IContractLineServiceRateTierInput[] | undefined = payload.enable_tiered_pricing
      ? (payload.tiers || []).map(tier => ({
        min_quantity: tier.min_quantity,
        max_quantity: tier.max_quantity,
        rate: tier.rate
      }))
      : undefined;

    // One transaction for the transition guard AND the pricing writes: a
    // refused measurement transition rolls back everything (no configuration
    // half-saved under the old mode), and a failure after the transition
    // rolls the mode back too — no partial pricing writes in either order.
    return await knex.transaction(async (trx) => {
      await lockTenantBilling(trx, tenant);
      await assertContractLineClientScope(trx, tenant, user, payload.contractLineId);
      await assertContractLineIsAuthorableByLineId(trx, tenant, payload.contractLineId);
      const txService = new ContractLineServiceConfigurationService(trx, tenant);
      const existing = await txService.getConfigurationForService(payload.contractLineId, payload.serviceId);

      if (existing) {
        await txService.updateConfiguration(existing.config_id, undefined,
          {...usageConfig, measurement_mode: payload.measurement_mode}, rateTiers as any);
        return existing.config_id;
      }

      const baseConfig: Omit<IContractLineServiceConfiguration, 'config_id' | 'created_at' | 'updated_at'> = {
        contract_line_id: payload.contractLineId,
        service_id: payload.serviceId,
        configuration_type: 'Usage',
        custom_rate: undefined,
        quantity: undefined,
        instance_name: undefined,
        tenant
      };

      const createdConfigId = await txService.createConfiguration(baseConfig, usageConfig, rateTiers as any);
      if (payload.measurement_mode) {
        const transition = await setUsageMeasurementModeInTransaction({
          trx,
          tenant,
          input: {
            config_id: createdConfigId,
            contract_line_id: payload.contractLineId,
            service_id: payload.serviceId,
            measurement_mode: payload.measurement_mode,
          },
        });
        if (!transition.ok) {
          // Refused transition on a fresh configuration: throw so the
          // creation rolls back with it rather than leaving a config in the
          // wrong mode (a return would commit the transaction).
          throw new RefusedMeasurementTransitionError(transition.error);
        }
      }
      return createdConfigId;
    });
  } catch (error) {
    if (error instanceof RefusedMeasurementTransitionError) {
      return actionError(error.message);
    }
    console.error(`Error upserting usage configuration for contract line ${payload.contractLineId} and service ${payload.serviceId}:`, error);
    const expected = contractLineServiceConfigActionErrorFrom(error);
    if (expected) {
      return expected;
    }
    throw error;
  }
});

export const upsertUserTypeRatesForConfig = withAuth(async (
  user,
  { tenant },
  configId: string,
  rates: Array<Omit<IUserTypeRate, 'rate_id' | 'config_id' | 'created_at' | 'updated_at' | 'tenant'>>
) => {
  try {
    if (!await hasPermission(user, 'billing', 'create')) {
      return permissionError('Permission denied: billing create required', 'msp/billing:errors.permissions.billingCreate');
    }
    const { knex } = await createTenantKnex();
    if (!tenant) {
      throw new Error('tenant context not found');
    }
    await assertContractLineIsAuthorableByConfigId(knex, tenant, configId);
    const service = new ContractLineServiceConfigurationService(knex, tenant);
    return service.upsertUserTypeRates(configId, rates);
  } catch (error) {
    console.error(`Error upserting user type rates for service configuration ${configId}:`, error);
    const expected = contractLineServiceConfigActionErrorFrom(error);
    if (expected) {
      return expected;
    }
    throw error;
  }
});

export const getConfigurationsForContractLine = getConfigurationsForPlan;
export const getContractLineConfigurationForService = getConfigurationForService;
export const upsertContractLineServiceConfiguration = upsertPlanServiceConfiguration;
export const upsertContractLineServiceHourlyConfiguration = upsertPlanServiceHourlyConfiguration;
export const upsertContractLineServiceBucketConfigurationAction = upsertPlanServiceBucketConfigurationAction;
export const upsertUserTypeRates = upsertUserTypeRatesForConfig;
