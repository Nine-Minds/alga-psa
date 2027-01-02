'use server';

import { assertContractLineMutationById, assertMspBillingPrincipal, hasMspBillingPermission, lockContractLineOwner } from '../lib/billing/contractAuthorization';

import { assertContractLineClientScope } from '../lib/billing/contractLineClientScope';
import { lockTenantBilling } from '../lib/billing/billingMutationLock';

import { createTenantKnex, tenantDb } from '@alga-psa/db';
import { resolveUnitOfMeasure } from '@alga-psa/core/unitOfMeasure';
import type { Knex } from 'knex';
import { authorizeConfigurationUpsert } from '../lib/billing/contractLineMembership';
import { withTransaction } from '@alga-psa/db';
import { writeBucketOverlayInTransaction } from '../lib/billing/bucketOverlayWrites';
import { inCommitHookTransaction } from '../lib/tax-provider/calculateAfterCommit';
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
import {
  actionError,
  permissionError,
} from '@alga-psa/ui/lib/errorHandling';
import { setUsageMeasurementModeInTransaction } from '../lib/billing/usageMeasurementTransitions';
import {
  contractLineServiceConfigActionErrorFrom,
  type ContractLineServiceConfigActionError,
} from './contractLineServiceConfigurationActionErrors';

export type { ContractLineServiceConfigActionError };

async function lockConfigurationOwner(
  trx: Knex.Transaction,
  tenant: string,
  configId: string,
  authorization?: { user: IUserWithRoles; action: 'update' | 'delete' },
) {
  await lockTenantBilling(trx, tenant);
  const db = tenantDb(trx, tenant);
  const config = await db.table('contract_line_service_configuration')
    .where({ config_id: configId }).first('contract_line_id');
  if (!config) throw new Error('Service configuration not found.');
  if (authorization) {
    await assertContractLineMutationById(trx, authorization.user, tenant, config.contract_line_id, authorization.action, 'live');
  } else {
    await lockContractLineOwner(trx, tenant, config.contract_line_id, 'live');
  }
  const locked = await db.table('contract_line_service_configuration')
    .where({ config_id: configId, contract_line_id: config.contract_line_id })
    .forUpdate().first('contract_line_id');
  if (!locked) throw new Error('Service configuration not found.');
  return locked.contract_line_id as string;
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
    if (!await hasMspBillingPermission(user, tenant, 'billing', 'read')) {
      return permissionError('Permission denied: billing read required', 'msp/billing:errors.permissions.billingRead');
    }
    const { knex } = await createTenantKnex();
    if (!tenant) {
      throw new Error('tenant context not found');
    }
    const service = new ContractLineServiceConfigurationService(knex, tenant);
    return await service.getConfigurationWithDetails(configId, effectiveDate ?? new Date().toISOString().slice(0, 10));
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
    if (!await hasMspBillingPermission(user, tenant, 'billing', 'read')) {
      return permissionError('Permission denied: billing read required', 'msp/billing:errors.permissions.billingRead');
    }
    const { knex } = await createTenantKnex();
    if (!tenant) {
      throw new Error('tenant context not found');
    }
    const service = new ContractLineServiceConfigurationService(knex, tenant);
    return await service.getConfigurationsForPlan(contractLineId);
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
    if (!await hasMspBillingPermission(user, tenant, 'billing', 'read')) {
      return permissionError('Permission denied: billing read required', 'msp/billing:errors.permissions.billingRead');
    }
    const { knex } = await createTenantKnex();
    if (!tenant) {
      throw new Error('tenant context not found');
    }
    const service = new ContractLineServiceConfigurationService(knex, tenant);
    return await service.getConfigurationForService(contractLineId, serviceId);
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
    if (!await hasMspBillingPermission(user, tenant, 'billing', 'create')) {
      return permissionError('Permission denied: billing create required', 'msp/billing:errors.permissions.billingCreate');
    }
    const { knex } = await createTenantKnex();
    if (!tenant) {
      throw new Error('tenant context not found');
    }
    return await withTransaction(knex, async (trx) => {
      await assertContractLineMutationById(trx, user, tenant, baseConfig.contract_line_id, 'create', 'live');
      await assertContractLineIsAuthorableByLineId(trx, tenant, baseConfig.contract_line_id);
      const service = new ContractLineServiceConfigurationService(trx, tenant);
      return await service.createConfiguration(baseConfig, typeConfig, rateTiers as any, userTypeRates);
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
    if (!await hasMspBillingPermission(user, tenant, 'billing', 'update')) {
      return permissionError('Permission denied: billing update required', 'msp/billing:errors.permissions.billingUpdate');
    }
    const { knex } = await createTenantKnex();
    if (!tenant) throw new Error('tenant context not found');
    return await withTransaction(knex, async (trx) => {
      await lockConfigurationOwner(trx, tenant, configId, { user, action: 'update' });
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
    if (!await hasMspBillingPermission(user, tenant, 'billing', 'delete')) {
      return permissionError('Permission denied: billing delete required', 'msp/billing:errors.permissions.billingDelete');
    }
    const { knex } = await createTenantKnex();
    if (!tenant) throw new Error('tenant context not found');
    return await withTransaction(knex, async (trx) => {
      const lineId = await lockConfigurationOwner(trx, tenant, configId);
      await assertContractLineClientScope(trx, tenant, user, lineId);
      await assertContractLineMutationById(trx, user, tenant, input.targetContractLineId, 'create', 'live');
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
    if (!await hasMspBillingPermission(user, tenant, 'billing', 'delete')) {
      return permissionError('Permission denied: billing delete required', 'msp/billing:errors.permissions.billingDelete');
    }
    const { knex } = await createTenantKnex();
    if (!tenant) {
      throw new Error('tenant context not found');
    }
    return await withTransaction(knex, async (trx) => {
      await lockConfigurationOwner(trx, tenant, configId, { user, action: 'delete' });
      await assertContractLineIsAuthorableByConfigId(trx, tenant, configId);
      return new ContractLineServiceConfigurationService(trx, tenant).deleteConfiguration(configId);
    });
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
    assertMspBillingPrincipal(user, tenant);
    const { knex } = await createTenantKnex();
    if (!tenant) throw new Error('tenant context not found');
    return await withTransaction(knex, async (trx) => {
      const target = await authorizeConfigurationUpsert(trx, tenant, user, contractLineId, { serviceId });
      await assertContractLineIsAuthorableByLineId(trx, tenant, contractLineId);
      const service = new ContractLineServiceConfigurationService(trx, tenant);
      return service.upsertPlanServiceHourlyConfiguration(
        contractLineId, serviceId, hourlyConfigData, user, target.kind === 'live' ? 'live' : 'auto',
      );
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
    assertMspBillingPrincipal(user, tenant);
    const { knex } = await createTenantKnex();
    return await withTransaction(knex, async (trx) => {
      const target = await authorizeConfigurationUpsert(trx, tenant, user, contractLineId, {
        serviceId,
        bucketOverlay: true,
      });
      await assertContractLineIsAuthorableByLineId(trx, tenant, contractLineId);
      const { total_minutes, overage_rate } = bucketConfigData;
      if (total_minutes == null || overage_rate == null) {
        return actionError('Missing required bucket overlay fields.', 'msp/contract-lines:errors.configuration.bucketOverlayFieldsMissing');
      }
      const overlay = {
        total_minutes,
        overage_rate,
        allow_rollover: bucketConfigData.allow_rollover ?? false,
        billing_period: bucketConfigData.billing_period ?? 'monthly',
      };
      const configId = target.kind === 'template'
        ? await new ContractLineServiceConfigurationService(trx, tenant)
          .upsertPlanServiceBucketConfiguration(contractLineId, serviceId, overlay, user)
        : await writeBucketOverlayInTransaction(trx, tenant, contractLineId, serviceId, {
          ...overlay,
          billing_period: overlay.billing_period as 'weekly' | 'monthly',
        }, null, null, 'configuration');
      return { configId };
    });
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
    assertMspBillingPrincipal(user, tenant);
    const { knex } = await createTenantKnex();
    return await inCommitHookTransaction(knex, async (trx) => {
      const target = await authorizeConfigurationUpsert(trx, tenant, user, payload.contractLineId, {
        serviceId: payload.serviceId,
      });
      await assertContractLineIsAuthorableByLineId(trx, tenant, payload.contractLineId);
      const txService = new ContractLineServiceConfigurationService(trx, tenant);
      if (target.kind === 'template') {
        if (payload.enable_tiered_pricing || (payload.tiers && payload.tiers.length > 0)) {
          return actionError('Rate tiers are not supported on contract template lines; remove the tiers or configure them on a live contract line.');
        }
        return await txService.upsertPlanServiceUsageConfiguration(payload.contractLineId, payload.serviceId, {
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


      const existing = await txService.getConfigurationForService(payload.contractLineId, payload.serviceId, 'live');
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
        if (transition.ok === false) {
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
    assertMspBillingPrincipal(user, tenant);
    const { knex } = await createTenantKnex();
    if (!tenant) {
      throw new Error('tenant context not found');
    }
    return await withTransaction(knex, async (trx) => {
      const lineId = await lockConfigurationOwner(trx, tenant, configId);
      await authorizeConfigurationUpsert(trx, tenant, user, lineId, { configId });
      await assertContractLineIsAuthorableByConfigId(trx, tenant, configId);
      return new ContractLineServiceConfigurationService(trx, tenant).upsertUserTypeRates(configId, rates);
    });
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
