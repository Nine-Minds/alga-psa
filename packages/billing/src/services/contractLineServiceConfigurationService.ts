
import { calculateTaxAfterCommit, inCommitHookTransaction } from '../lib/tax-provider/calculateAfterCommit';
import { resolveUnitOfMeasure, withUnitCode } from '@alga-psa/core/unitOfMeasure';
import { resolveUsageMeasurementRevision, setUsageMeasurementModeInTransaction } from '../lib/billing/usageMeasurementTransitions';
import { lockTenantBilling } from '../lib/billing/billingMutationLock';
import { removeUnconfiguredLiveServiceMembership } from '../lib/billing/removeUnconfiguredLiveServiceMembership';
import { resolveBucketForLine } from '@alga-psa/shared/billingClients/bucketUsageService';
import {
  resolveNextUnbilledSeatBoundary,
  resolveMidPeriodServicePeriod,
  resolveEffectiveRecurringUnitPricingInTransaction,
  scheduleRecurringUnitRevisionInTransaction,
  configurationDeletionGuard,
} from '../lib/billing/seatRevisions';
import { resolveRecurringUnitKind, type RecurringUnitKind } from '@alga-psa/shared/billingClients/recurringUnitPricing';
import { createHash } from 'node:crypto';
import { Knex } from 'knex';
import { hasPermission } from '@alga-psa/auth/rbac';
import { v4 as uuidv4 } from 'uuid';
import { deleteTemplateServicePrices } from '@alga-psa/shared/billingClients/templateAmounts';
import { assertBundledServiceRatesAreBilled } from '@alga-psa/shared/billingClients/bundledServiceRateRule';
import { FixedServiceBasisError, getFixedServiceBasisIssue } from '../lib/fixedServiceBasis';
import { createTenantKnex, tenantDb } from '@alga-psa/db';
import {
  ContractLineServiceConfigurationMutableValues,
  IContractLineServiceConfiguration,
  IContractLineServiceFixedConfig,
  IContractLineServiceHourlyConfig,
  IContractLineServiceUsageConfig,
  IContractLineServiceBucketConfig,
  IContractLineServiceRateTier,
  IUserTypeRate,
  IUserWithRoles,
  FixedPricingBasis,
} from '@alga-psa/types';
import { DEFAULT_HOURLY_MINUTES } from '../constants/billing';
import ContractLineServiceConfiguration from '../models/contractLineServiceConfiguration';
import ContractLineServiceFixedConfig, { resolveFixedMemberRateWrite } from '../models/contractLineServiceFixedConfig';
import ContractLineServiceHourlyConfig from '../models/contractLineServiceHourlyConfig';
import ContractLineServiceUsageConfig from '../models/contractLineServiceUsageConfig';
import ContractLineServiceBucketConfig from '../models/contractLineServiceBucketConfig';
import {
  assertServiceEligibleForContractLine,
  isUsagePoolOnly,
  resolveContractLineServiceConfigurationType,
  resolveContractLineServiceConfig,
} from '../lib/contractLineServiceConfigPolicy';
import {
  RecurringUnitRevisionError,
  isRecurringUnitRevisionError,
} from '../lib/billing/recurringUnitRevisionError';

export { RecurringUnitRevisionError, isRecurringUnitRevisionError };

function duplicateConfigurationError() {
  return Object.assign(new Error('This service configuration already exists for the selected contract line.'), { code: '23505' });
}

/** Machine-readable failures of a REST mid-period true-up. `status` is the intended HTTP status. */
export type MidPeriodTrueUpErrorCode =
  | 'VALIDATION_ERROR'
  | 'MID_PERIOD_DATE_NOT_ELIGIBLE'
  | 'MID_PERIOD_BOUNDARY_MISMATCH'
  | 'TRUE_UP_NOT_ELIGIBLE'
  | 'REVISION_VERSION_CONFLICT'
  | 'REVISION_EXISTS'
  | 'IDEMPOTENCY_KEY_REUSED';

const MID_PERIOD_ERROR_STATUS: Record<MidPeriodTrueUpErrorCode, number> = {
  VALIDATION_ERROR: 400,
  MID_PERIOD_DATE_NOT_ELIGIBLE: 422,
  MID_PERIOD_BOUNDARY_MISMATCH: 422,
  TRUE_UP_NOT_ELIGIBLE: 422,
  REVISION_VERSION_CONFLICT: 409,
  REVISION_EXISTS: 409,
  IDEMPOTENCY_KEY_REUSED: 409,
};

export class MidPeriodTrueUpError extends Error {
  readonly code: MidPeriodTrueUpErrorCode;
  readonly status: number;
  readonly details?: Record<string, unknown>;

  constructor(code: MidPeriodTrueUpErrorCode, message: string, details?: Record<string, unknown>) {
    super(message);
    this.name = 'MidPeriodTrueUpError';
    this.code = code;
    this.status = MID_PERIOD_ERROR_STATUS[code];
    this.details = details;
  }
}

export type MidPeriodTrueUpRequest = {
  allowMidPeriod?: boolean;
  midPeriodEffectiveDate?: string;
  /** The revision boundary (the end of the period containing the date), if the caller states it. */
  effectivePeriodStart?: string;
  expectedVersion?: number;
  idempotencyKey?: string;
  userId?: string | null;
};

export type UpdateConfigurationResult = {
  updated: true;
  /** Editable draft invoice whose materialized true-up changed; the caller must recalculate it. */
  settledInvoiceId: string | null;
  /** Every such draft, when the change reached true-ups on any. */
  settledInvoiceIds?: string[];
  replayed: boolean;
  unchanged: boolean;
  revision?: Record<string, unknown> | null;
};

const isDateOnly = (value: unknown): value is string => {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const d = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === value;
};

const dayString = (value: unknown): string | null =>
  value == null ? null : value instanceof Date ? value.toISOString().slice(0, 10) : String(value).slice(0, 10);

export type ConfigurationRebindInput = {
  targetContractLineId: string;
  targetServiceId: string;
  configurationType?: IContractLineServiceConfiguration['configuration_type'];
  mutableValues?: ContractLineServiceConfigurationMutableValues;
  typeConfig?: Partial<IContractLineServiceFixedConfig | IContractLineServiceHourlyConfig | IContractLineServiceUsageConfig | IContractLineServiceBucketConfig>;
  rateTiers?: IContractLineServiceRateTier[];
};

export class ContractLineServiceConfigurationService {
  private knex: Knex;
  private tenant: string;
  private planServiceConfigModel: ContractLineServiceConfiguration;
  private fixedConfigModel: ContractLineServiceFixedConfig;
  private hourlyConfigModel: ContractLineServiceHourlyConfig;
  private usageConfigModel: ContractLineServiceUsageConfig;
  private bucketConfigModel: ContractLineServiceBucketConfig;
  // Removed contractLineModel property

  constructor(knex?: Knex, tenant?: string) {
    this.knex = knex as Knex;
    this.tenant = tenant as string;
    if (knex) {
      this.planServiceConfigModel = new ContractLineServiceConfiguration(knex, tenant);
      this.fixedConfigModel = new ContractLineServiceFixedConfig(knex, tenant);
      this.hourlyConfigModel = new ContractLineServiceHourlyConfig(knex);
      this.usageConfigModel = new ContractLineServiceUsageConfig(knex);
      this.bucketConfigModel = new ContractLineServiceBucketConfig(knex, tenant);
    } else {
      // These will be initialized in initKnex
      this.planServiceConfigModel = {} as ContractLineServiceConfiguration;
      this.fixedConfigModel = {} as ContractLineServiceFixedConfig;
      this.hourlyConfigModel = {} as ContractLineServiceHourlyConfig;
      this.usageConfigModel = {} as ContractLineServiceUsageConfig;
      this.bucketConfigModel = {} as ContractLineServiceBucketConfig;
    }
    // Removed contractLineModel initialization
  }

  /**
   * Initialize knex connection if not provided in constructor
   */
  private async initKnex() {
    if (!this.knex) {
      const { knex, tenant } = await createTenantKnex();
      if (!tenant) {
        throw new Error("tenant context not found");
      }
      this.knex = knex;
      this.tenant = tenant;
      
      // Initialize models with knex connection
      this.planServiceConfigModel = new ContractLineServiceConfiguration(knex, tenant);
      this.fixedConfigModel = new ContractLineServiceFixedConfig(knex, tenant);
      this.hourlyConfigModel = new ContractLineServiceHourlyConfig(knex);
      this.usageConfigModel = new ContractLineServiceUsageConfig(knex);
      this.bucketConfigModel = new ContractLineServiceBucketConfig(knex, tenant);
      // Removed contractLineModel initialization
    }
  }

  /**
   * The neutral recurring-unit kind for a Fixed configuration, or null when the
   * member is neither a product nor an explicitly unit-priced service.
   */
  private async resolveRecurringUnitKindForConfig(
    serviceId: string,
    pricingBasis: IContractLineServiceFixedConfig['pricing_basis'] | undefined,
  ): Promise<RecurringUnitKind | null> {
    let itemKind: string | null = null;
    try {
      const item = await tenantDb(this.knex as Knex, this.tenant)
        .table('service_catalog')
        .where({ tenant: this.tenant, service_id: serviceId })
        .first<{ item_kind: string | null } | undefined>('item_kind');
      itemKind = item?.item_kind ?? null;
    } catch {
      itemKind = null;
    }
    return resolveRecurringUnitKind({
      configurationType: 'Fixed',
      pricingBasis: pricingBasis ?? null,
      itemKind,
    });
  }

  /**
   * Get a plan service configuration with its type-specific configuration
   */
  async getConfigurationWithDetails(configId: string, effectiveDate?: string): Promise<{
    baseConfig: IContractLineServiceConfiguration;
    typeConfig: IContractLineServiceFixedConfig | IContractLineServiceHourlyConfig | IContractLineServiceUsageConfig | IContractLineServiceBucketConfig | null;
    rateTiers?: IContractLineServiceRateTier[];
    // userTypeRates removed as they are plan-wide for Hourly plans now
  }> {
    await this.initKnex();
    
    const baseConfig = await this.planServiceConfigModel.getById(configId);
    if (!baseConfig) {
      throw new Error(`Configuration with ID ${configId} not found`);
    }

    let typeConfig: IContractLineServiceBucketConfig | IContractLineServiceFixedConfig | IContractLineServiceHourlyConfig | IContractLineServiceUsageConfig | null = null;
    let rateTiers: IContractLineServiceRateTier[] | undefined = undefined;
    // let userTypeRates = undefined; // Removed

    // Use the configuration_type from the base config record
    switch (baseConfig.configuration_type) {
      case 'Fixed':
        typeConfig = await this.fixedConfigModel.getByConfigId(configId);
        break;

      case 'Hourly':
        typeConfig = await this.hourlyConfigModel.getByConfigId(configId);
        break;

      case 'Usage':
        typeConfig = await this.usageConfigModel.getByConfigId(configId);
        if (typeConfig && (typeConfig as IContractLineServiceUsageConfig).enable_tiered_pricing) {
          rateTiers = await this.usageConfigModel.getRateTiers(configId);
        }
        break;

      case 'Bucket':
        typeConfig = await this.bucketConfigModel.getByConfigId(configId);
        break;
    }
    
    if (effectiveDate && baseConfig.configuration_type === 'Fixed') {
      const fixedType = typeConfig as IContractLineServiceFixedConfig | null;
      const kind = await this.resolveRecurringUnitKindForConfig(
        baseConfig.service_id,
        fixedType?.pricing_basis,
      );
      if (kind) {
        const effective = await resolveEffectiveRecurringUnitPricingInTransaction({
          trx: this.knex as Knex.Transaction,
          tenant: this.tenant,
          contractLineId: baseConfig.contract_line_id,
          serviceId: baseConfig.service_id,
          configId,
          kind,
          boundary: effectiveDate,
        });
        baseConfig.quantity = effective.quantity;
        const rate =
          effective.pricePolicy === 'override' ? effective.unitRateCents : null;
        typeConfig = {
          ...fixedType,
          base_rate: rate,
          price_policy: effective.pricePolicy,
        } as IContractLineServiceFixedConfig;
      }
    }
    if (effectiveDate && baseConfig.configuration_type === 'Usage') {
      const revision = await resolveUsageMeasurementRevision(this.knex, this.tenant, configId, effectiveDate);
      if (revision) {
        Object.assign(baseConfig, revision.pricing?.baseConfig ?? {});
        typeConfig = {...typeConfig, ...revision.pricing?.typeConfig, measurement_mode: revision.measurement_mode} as IContractLineServiceUsageConfig;
        rateTiers = revision.pricing?.rateTiers ?? rateTiers;
      }
    }
    return {
      baseConfig,
      typeConfig,
      rateTiers,
      // userTypeRates // Removed
    };
  }

  /**
   * Create a new plan service configuration with its type-specific configuration
   */
  async createConfiguration(
    baseConfig: Omit<IContractLineServiceConfiguration, 'config_id' | 'created_at' | 'updated_at'>,
    typeConfig: Partial<IContractLineServiceFixedConfig | IContractLineServiceHourlyConfig | IContractLineServiceUsageConfig | IContractLineServiceBucketConfig>,
    rateTiers?: Omit<IContractLineServiceRateTier, 'tier_id' | 'config_id' | 'created_at' | 'updated_at'>[],
    userTypeRates?: Omit<IUserTypeRate, 'rate_id' | 'config_id' | 'created_at' | 'updated_at'>[]
  ): Promise<string> {
    await this.initKnex();
    
    // Use transaction to ensure all operations succeed or fail together
    return await this.knex.transaction(async (trx) => {
      await lockTenantBilling(trx, this.tenant);
      const db = tenantDb(trx, this.tenant);
      const line = await db.table('contract_lines')
        .where({ contract_line_id: baseConfig.contract_line_id }).first('contract_line_type');
      if (!line) throw new Error('Contract line not found');
      const { typeConfig: resolved } = resolveContractLineServiceConfig(
        line.contract_line_type, baseConfig.configuration_type, {}, typeConfig, 'catalog',
      );
      typeConfig = resolved;
      const identity = { contract_line_id: baseConfig.contract_line_id, service_id: baseConfig.service_id };
      const currentUsage = baseConfig.configuration_type === 'Usage'
        ? await db.table('contract_line_service_configuration')
          .where({ ...identity, configuration_type: 'Usage' })
          .orderBy('usage_pool_only').orderBy('config_id').first<IContractLineServiceConfiguration>()
        : undefined;
      if (currentUsage && (!isUsagePoolOnly(currentUsage) || isUsagePoolOnly(baseConfig))) {
        throw duplicateConfigurationError();
      }
      await db.table('contract_line_services')
        .insert({ tenant: this.tenant, ...identity })
        .onConflict(['tenant', 'contract_line_id', 'service_id']).ignore();
      // Create models with transaction
      const planServiceConfigModel = new ContractLineServiceConfiguration(trx, this.tenant);
      const fixedConfigModel = new ContractLineServiceFixedConfig(trx, this.tenant);
      const hourlyConfigModel = new ContractLineServiceHourlyConfig(trx);
      const usageConfigModel = new ContractLineServiceUsageConfig(trx);
      const bucketConfigModel = new ContractLineServiceBucketConfig(trx, this.tenant);
      
      // Explicit Usage creation adopts an existing pool-only configuration ID.
      const configId = currentUsage?.config_id ?? await planServiceConfigModel.create(baseConfig);
      // Create type-specific configuration
      switch (baseConfig.configuration_type) {
        case 'Fixed':
          await fixedConfigModel.create({
            config_id: configId,
            // A stored base_rate must state its meaning; seats are per_unit.
            ...resolveFixedMemberRateWrite({
              base_rate: (typeConfig as IContractLineServiceFixedConfig)?.base_rate ?? null,
              base_rate_basis: (typeConfig as IContractLineServiceFixedConfig)?.base_rate_basis,
              pricing_basis: (typeConfig as IContractLineServiceFixedConfig)?.pricing_basis ?? 'bundle',
            }),
            rate_provenance: (typeConfig as IContractLineServiceFixedConfig)?.rate_provenance ?? undefined,
            pricing_basis: (typeConfig as IContractLineServiceFixedConfig)?.pricing_basis ?? 'bundle',
            // enable_proration: (typeConfig as IContractLineServiceFixedConfig)?.enable_proration ?? false, // Removed: Handled in contract_line_fixed_config
            // billing_cycle_alignment: (typeConfig as IContractLineServiceFixedConfig)?.billing_cycle_alignment ?? 'start', // Removed: Handled in contract_line_fixed_config
            tenant: this.tenant
          });
          break;
          
        case 'Hourly':
          // Ensure typeConfig has the required fields for the new hourly structure
          const hourlyData = typeConfig as Partial<IContractLineServiceHourlyConfig>;
          if (!hourlyData || typeof hourlyData.hourly_rate === 'undefined') {
             throw new Error('Hourly rate is required for Hourly configuration type.');
          }
          await hourlyConfigModel.create({
            config_id: configId,
            hourly_rate: hourlyData.hourly_rate, // Use new field
            minimum_billable_time: hourlyData.minimum_billable_time ?? DEFAULT_HOURLY_MINUTES,
            round_up_to_nearest: hourlyData.round_up_to_nearest ?? DEFAULT_HOURLY_MINUTES
            // Removed plan-wide fields: enable_overtime, overtime_rate, etc.
          });
          
          // User type rates are plan-wide, not handled here anymore
          // if (userTypeRates && userTypeRates.length > 0) { ... }
          break;
          
        case 'Usage': {
          const usage = typeConfig as Partial<IContractLineServiceUsageConfig>;
          const pricing = {
            unit_of_measure: usage.unit_of_measure ?? resolveUnitOfMeasure({ fallback: 'C62' }).label,
            enable_tiered_pricing: usage.enable_tiered_pricing ?? false,
            minimum_usage: usage.minimum_usage ?? 0,
            base_rate: usage.base_rate ?? null,
          };
          const storedUsage = currentUsage ? await usageConfigModel.getByConfigId(configId) : null;
          if (currentUsage) {
            await planServiceConfigModel.update(configId, {
              custom_rate: baseConfig.custom_rate ?? null,
              quantity: baseConfig.quantity,
            });
            await usageConfigModel.deleteRateTiersByConfigId(configId);
          }
          if (storedUsage) {
            await usageConfigModel.update(configId, pricing);
          } else {
            await usageConfigModel.create({ config_id: configId, ...pricing, measurement_mode: usage.measurement_mode ?? 'additive' });
          }
          
          // Add rate tiers if provided
          if (rateTiers && rateTiers.length > 0) {
            for (const tierData of rateTiers) {
              await usageConfigModel.addRateTier({
                config_id: configId,
                min_quantity: tierData.min_quantity,
                max_quantity: tierData.max_quantity,
                rate: tierData.rate
              });
            }
          }
          if (currentUsage) {
            if (storedUsage && usage.measurement_mode && usage.measurement_mode !== storedUsage.measurement_mode) {
              const transition = await setUsageMeasurementModeInTransaction({ trx, tenant: this.tenant, input: {
                ...identity, config_id: configId, measurement_mode: usage.measurement_mode,
              }});
              if (transition.ok === false) throw new Error(transition.error);
            }
            await planServiceConfigModel.promotePoolOnlyUsage(configId);
          }
          break;
        }
          
        case 'Bucket':
          // Fetch service default rate for defaulting
          const service = await tenantDb(trx, this.tenant).table('service_catalog')
            .where({ service_id: baseConfig.service_id })
            .select('default_rate')
            .first();
          const serviceDefaultRate = service?.default_rate;

          // Fetch contract line to validate/set billing_period
          const ContractLine = (await import('../models/contractLine')).default;
          const contractLine = await ContractLine.findById(trx, baseConfig.contract_line_id);
          if (!contractLine) {
            throw new Error(`Contract line ${baseConfig.contract_line_id} not found`);
          }

          const bucketBillingPeriod = (typeConfig as IContractLineServiceBucketConfig)?.billing_period;
          // Validate billing_period matches contract line's billing_frequency
          if (bucketBillingPeriod && bucketBillingPeriod !== contractLine.billing_frequency) {
            throw new Error(
              `Bucket billing period (${bucketBillingPeriod}) must match contract line billing frequency (${contractLine.billing_frequency})`
            );
          }

          await bucketConfigModel.create({
            config_id: configId,
            total_minutes: (typeConfig as IContractLineServiceBucketConfig)?.total_minutes ?? 0,
            billing_period: bucketBillingPeriod ?? contractLine.billing_frequency,
            // Use provided rate, else service default, else 0
            overage_rate: (typeConfig as IContractLineServiceBucketConfig)?.overage_rate ?? serviceDefaultRate ?? 0,
            allow_rollover: (typeConfig as IContractLineServiceBucketConfig)?.allow_rollover ?? false,
            tenant: this.tenant
          });
          break;
      }

      if (baseConfig.configuration_type === 'Fixed' && baseConfig.custom_rate != null) {
        await assertBundledServiceRatesAreBilled(trx, this.tenant, baseConfig.contract_line_id, [baseConfig.service_id]);
      }
      
      return configId;
    });
  }

  /**
   * Update a plan service configuration with its type-specific configuration
   */
  async updateConfiguration(
    configId: string,
    baseConfig?: ContractLineServiceConfigurationMutableValues,
    typeConfig?: Partial<IContractLineServiceFixedConfig | IContractLineServiceHourlyConfig | IContractLineServiceUsageConfig | IContractLineServiceBucketConfig>,
    rateTiers?: IContractLineServiceRateTier[], // Add rateTiers parameter
    // userTypeRates parameter removed as it's not used for hourly updates here
    /**
     * Compare-and-set expectation for a recurring-unit revision at the boundary.
     * Default `null` = create-only at an empty boundary (the legacy inline
     * editor). A number = replace only the revision at that version (the
     * single-transaction contract-line save reads it under the billing lock).
     * `undefined` = unconditional upsert with an audit-history row; avoid it.
     * Callers wanting this to run on a caller-owned transaction construct the
     * service with that trx: `this.knex.transaction` then nests as a savepoint.
     */
    expectedRevisionVersion: number | null | undefined = null,
  ): Promise<boolean> {
    await this.initKnex();
    let recalculated: string[] = [];
    await this.knex.transaction(async (trx) => {
      const { settledInvoiceIds = [] } = await new ContractLineServiceConfigurationService(trx, this.tenant)
        .updateConfigurationWithResult(configId, baseConfig, typeConfig, rateTiers, expectedRevisionVersion);
      recalculated = settledInvoiceIds;
      if (settledInvoiceIds.length === 0) return;
      // Same transaction: the revision, its true-ups and the drafts move together.
      const { BillingEngine } = await import('../lib/billing/billingEngine');
      for (const invoiceId of settledInvoiceIds) {
        await new BillingEngine().recalculateInvoice(invoiceId, trx, this.tenant);
      }
    });
    // The raw transaction above drops commit hooks when it is the outer one.
    for (const invoiceId of recalculated) {
      await calculateTaxAfterCommit(this.knex, this.tenant, invoiceId);
    }
    return true;
  }

  /**
   * Same write as `updateConfiguration`, but reports the draft invoice whose
   * true-up changed so the caller can recalculate it in the same transaction,
   * and carries the optional REST mid-period request (quantity only, dated,
   * idempotent, version-checked). Without `midPeriod.allowMidPeriod` the
   * behavior is exactly `updateConfiguration`.
   */
  async updateConfigurationWithResult(
    configId: string,
    baseConfig?: ContractLineServiceConfigurationMutableValues,
    typeConfig?: Partial<IContractLineServiceFixedConfig | IContractLineServiceHourlyConfig | IContractLineServiceUsageConfig | IContractLineServiceBucketConfig>,
    rateTiers?: IContractLineServiceRateTier[],
    expectedRevisionVersion: number | null | undefined = null,
    midPeriod?: MidPeriodTrueUpRequest,
  ): Promise<UpdateConfigurationResult> {
    await this.initKnex();

    return await this.knex.transaction(async (trx) => {
      await lockTenantBilling(trx, this.tenant);
      const currentConfig = await new ContractLineServiceConfiguration(trx, this.tenant).getById(configId);
      if (!currentConfig) throw new Error(`Configuration with ID ${configId} not found`);
      let settledInvoiceId: string | null = null;
      let settledInvoiceIds: string[] | undefined;
      let didWrite = false;
      // Resending the stored rate (a form that posts every field) sets nothing.
      const setsCustomRate = baseConfig?.custom_rate != null
        && (currentConfig.custom_rate == null || Number(baseConfig.custom_rate) !== Number(currentConfig.custom_rate));
      if (midPeriod?.allowMidPeriod) {
        return await this.applyMidPeriodTrueUp(trx, currentConfig, baseConfig, typeConfig, rateTiers, midPeriod);
      }
      if (currentConfig.configuration_type === 'Usage' && (typeConfig !== undefined || baseConfig?.custom_rate !== undefined || rateTiers !== undefined)) {
        const incoming = (typeConfig ?? {}) as Partial<IContractLineServiceUsageConfig>;
        const transition = await setUsageMeasurementModeInTransaction({ trx, tenant: this.tenant, input: {
          config_id: configId, contract_line_id: currentConfig.contract_line_id, service_id: currentConfig.service_id,
          measurement_mode: incoming.measurement_mode ?? undefined, effective_period_start: incoming.effective_period_start,
          pricing: {
            typeConfig: {
              unit_of_measure: incoming.unit_of_measure,
              minimum_usage: incoming.minimum_usage,
              enable_tiered_pricing: incoming.enable_tiered_pricing,
              base_rate: incoming.base_rate,
            },
            baseConfig: {custom_rate: baseConfig?.custom_rate},
            rateTiers,
          },
        }});
        // `=== false` (not `!`): ee/server compiles with strictNullChecks off,
        // where truthiness checks do not narrow discriminated unions.
        if (transition.ok === false) throw new Error(transition.error);
        if (transition.effective_period_start) {
          // The dated revision owns the new price and mode; retain the baseline.
          return { updated: true as const, settledInvoiceId, replayed: false, unchanged: false };
        }
        if (incoming.measurement_mode !== undefined) {
          didWrite = true;
        }
        const { measurement_mode, effective_period_start, ...rest } = incoming;
        typeConfig = rest;
      }
      if (currentConfig.configuration_type === 'Fixed') {
        const fixed = await tenantDb(trx, this.tenant).table('contract_line_service_fixed_config').where('config_id', configId).first();
        const incoming = typeConfig as Partial<IContractLineServiceFixedConfig> | undefined;
        const kind = await this.resolveRecurringUnitKindForConfig(currentConfig.service_id, fixed?.pricing_basis);
        const isPriceOrQuantityEdit =
          baseConfig?.quantity !== undefined ||
          baseConfig?.custom_rate !== undefined ||
          incoming?.base_rate !== undefined;
        if (kind && isPriceOrQuantityEdit) {
          const boundary = incoming?.effective_period_start ?? await resolveNextUnbilledSeatBoundary({ trx, tenant: this.tenant, contractLineId: currentConfig.contract_line_id });
          if (boundary) {
            const effective = await resolveEffectiveRecurringUnitPricingInTransaction({
              trx, tenant: this.tenant, contractLineId: currentConfig.contract_line_id,
              serviceId: currentConfig.service_id, configId, kind, boundary,
            });
            // An explicit rate (including null from a product "use catalog
            // price" control) sets the policy. A quantity-only edit preserves
            // the policy already in force, so an inherited product stays
            // inherited and does not pin today's catalog rate.
            const explicitRate =
              incoming?.base_rate !== undefined ? incoming.base_rate : baseConfig?.custom_rate;
            let pricePolicy: 'override' | 'catalog';
            let unitRateCents: number | null;
            if (explicitRate === null) {
              pricePolicy = kind === 'product' ? 'catalog' : effective.pricePolicy;
              unitRateCents = pricePolicy === 'override' ? effective.unitRateCents : null;
            } else if (explicitRate !== undefined) {
              pricePolicy = 'override';
              unitRateCents = Number(explicitRate);
            } else {
              pricePolicy = effective.pricePolicy;
              unitRateCents = pricePolicy === 'override' ? effective.unitRateCents : null;
            }
            const nextQuantity = Number(baseConfig?.quantity ?? effective.quantity);
            const effectiveOverrideRate =
              effective.pricePolicy === 'override' ? effective.unitRateCents : null;
            const isUnchanged =
              nextQuantity === Number(effective.quantity) &&
              pricePolicy === effective.pricePolicy &&
              (pricePolicy === 'catalog' || unitRateCents === effectiveOverrideRate);
            if (!isUnchanged) {
              const scheduled = await scheduleRecurringUnitRevisionInTransaction({
                trx, tenant: this.tenant, userId: null,
                contractLineId: currentConfig.contract_line_id, serviceId: currentConfig.service_id, configId,
                kind, quantity: nextQuantity,
                pricePolicy, unitRateCents, effectivePeriodStart: boundary,
                // Default (null): create-only at an empty boundary; replacing a
                // scheduled change then goes through the scheduling panel's
                // compare-and-set. The transactional line save passes the version
                // it read under the billing lock.
                expectedVersion: expectedRevisionVersion,
              });
              if (scheduled.ok === false) throw new RecurringUnitRevisionError(scheduled.error);
              settledInvoiceId = scheduled.settledInvoiceId ?? null;
              settledInvoiceIds = scheduled.settledInvoiceIds;
              didWrite = true;
            }
            const { quantity, custom_rate, ...restBase } = baseConfig ?? {};
            baseConfig = restBase;
            const { base_rate, base_rate_basis, effective_period_start, ...restFixed } = incoming ?? {};
            typeConfig = restFixed;
          }
        }
      }
      // Create models with transaction
      const planServiceConfigModel = new ContractLineServiceConfiguration(trx, this.tenant);
      const fixedConfigModel = new ContractLineServiceFixedConfig(trx, this.tenant);
      const hourlyConfigModel = new ContractLineServiceHourlyConfig(trx);
      const usageConfigModel = new ContractLineServiceUsageConfig(trx);
      const bucketConfigModel = new ContractLineServiceBucketConfig(trx, this.tenant);
      
      // Update base configuration only when at least one field remains to write.
      if (baseConfig && Object.keys(baseConfig).length > 0 && Object.values(baseConfig).some((v) => v !== undefined)) {
        await planServiceConfigModel.update(configId, baseConfig);
        didWrite = true;
      }
      
      // Update type-specific configuration if provided
      if (typeConfig) {
        switch (currentConfig.configuration_type) {
          case 'Fixed':
            // Proration and alignment fields are no longer part of IContractLineServiceFixedConfig
            // The typeConfig passed in should already only contain allowed fields (like base_rate)
            const fixedUpdateData = { ...typeConfig } as Partial<IContractLineServiceFixedConfig>;
            delete fixedUpdateData.effective_period_start;
            // delete fixedUpdateData.enable_proration; // Removed as property no longer exists
            // delete fixedUpdateData.billing_cycle_alignment; // Removed as property no longer exists
            // Only update if there are other fields left (e.g., base_rate)
            if (Object.keys(fixedUpdateData).length > 0 && Object.values(fixedUpdateData).some((v) => v !== undefined)) {
              // Model.update recomputes basis + provenance with the rate and
              // keeps the stored basis when the patch does not state one.
              await fixedConfigModel.update(configId, fixedUpdateData as Parameters<typeof fixedConfigModel.update>[1]);
              didWrite = true;
            }
            break;
            
          case 'Hourly':
            // Ensure only hourly-specific fields from the new schema are passed
            const hourlyUpdateData = typeConfig as Partial<IContractLineServiceHourlyConfig>;
            const updatePayload: Partial<IContractLineServiceHourlyConfig> = {};
            if (typeof hourlyUpdateData.hourly_rate !== 'undefined') {
              updatePayload.hourly_rate = hourlyUpdateData.hourly_rate;
            }
            if (typeof hourlyUpdateData.minimum_billable_time !== 'undefined') {
              updatePayload.minimum_billable_time = hourlyUpdateData.minimum_billable_time;
            }
            if (typeof hourlyUpdateData.round_up_to_nearest !== 'undefined') {
              updatePayload.round_up_to_nearest = hourlyUpdateData.round_up_to_nearest;
            }
            
            if (Object.keys(updatePayload).length > 0) {
               await hourlyConfigModel.update(configId, updatePayload);
               didWrite = true;
            }
            break;
            
          case 'Usage':
            if (Object.keys(typeConfig).length > 0 && Object.values(typeConfig).some((v) => v !== undefined)) {
              await usageConfigModel.update(configId, typeConfig as Partial<IContractLineServiceUsageConfig>);
              didWrite = true;
            }
            break;
            
          case 'Bucket':
            if (Object.keys(typeConfig).length > 0 && Object.values(typeConfig).some((v) => v !== undefined)) {
              await bucketConfigModel.update(configId, typeConfig as Partial<IContractLineServiceBucketConfig>);
              didWrite = true;
            }
            break;
        }
      }
      // Handle rate tiers update if provided and config type is Usage
      if (rateTiers && currentConfig.configuration_type === 'Usage') {
        // Delete existing rate tiers for this configuration
        await usageConfigModel.deleteRateTiersByConfigId(configId); // Assuming this method exists or will be added

        // Insert new rate tiers
        for (const tierData of rateTiers) {
          // Ensure tenant is set correctly and only pass necessary fields
          await usageConfigModel.addRateTier({
            config_id: configId,
            min_quantity: tierData.min_quantity,
            max_quantity: tierData.max_quantity,
            rate: tierData.rate
          });
        }
        didWrite = true;
      }
      // User type rates are plan-wide and not updated here.

      // After the typed rows: a base_rate written by this same call counts.
      if (setsCustomRate && currentConfig.configuration_type === 'Fixed') {
        await assertBundledServiceRatesAreBilled(trx, this.tenant, currentConfig.contract_line_id, [currentConfig.service_id]);
      }
      
      return { updated: true as const, settledInvoiceId, settledInvoiceIds, replayed: false, unchanged: !didWrite };
    });
  }

  /**
   * REST mid-period quantity true-up. Runs inside the caller's transaction
   * (billing lock already held). Eligibility, proration and the one-time
   * charge/credit all come from `scheduleRecurringUnitRevisionInTransaction`,
   * the path the web scheduler uses; this method only resolves the target
   * period, enforces the retry/conflict contract and stamps the idempotency
   * key. Every rejection is thrown before any write.
   */
  private async applyMidPeriodTrueUp(
    trx: Knex.Transaction,
    currentConfig: IContractLineServiceConfiguration,
    baseConfig: ContractLineServiceConfigurationMutableValues | undefined,
    typeConfig: Partial<IContractLineServiceFixedConfig | IContractLineServiceHourlyConfig | IContractLineServiceUsageConfig | IContractLineServiceBucketConfig> | undefined,
    rateTiers: IContractLineServiceRateTier[] | undefined,
    request: MidPeriodTrueUpRequest,
  ): Promise<UpdateConfigurationResult> {
    const configId = currentConfig.config_id;
    const lineId = currentConfig.contract_line_id;
    const serviceId = currentConfig.service_id;
    const midDate = request.midPeriodEffectiveDate;
    const quantity = baseConfig?.quantity;

    if (quantity === undefined || quantity === null || !Number.isInteger(Number(quantity)) || Number(quantity) < 0) {
      throw new MidPeriodTrueUpError('VALIDATION_ERROR', 'A mid-period change requires quantity as a whole number of 0 or more.');
    }
    if (!isDateOnly(midDate)) {
      throw new MidPeriodTrueUpError('VALIDATION_ERROR', 'mid_period_effective_date must be a valid date in YYYY-MM-DD format.');
    }
    if (request.effectivePeriodStart !== undefined && !isDateOnly(request.effectivePeriodStart)) {
      throw new MidPeriodTrueUpError('VALIDATION_ERROR', 'effective_period_start must be a valid date in YYYY-MM-DD format.');
    }
    const priceFieldsSent =
      baseConfig?.custom_rate !== undefined ||
      (typeConfig !== undefined && Object.values(typeConfig).some((v) => v !== undefined)) ||
      rateTiers !== undefined;
    if (priceFieldsSent) {
      throw new MidPeriodTrueUpError('VALIDATION_ERROR', 'Mid-period changes accept quantity only; price fields are not allowed.');
    }
    const requestedQuantity = Number(quantity);

    if (currentConfig.configuration_type !== 'Fixed') {
      throw new MidPeriodTrueUpError('TRUE_UP_NOT_ELIGIBLE', 'Only recurring unit-priced Fixed services can take a mid-period true-up.');
    }
    const fixed = await tenantDb(trx, this.tenant).table('contract_line_service_fixed_config').where('config_id', configId).first();
    const kind = await this.resolveRecurringUnitKindForConfig(serviceId, fixed?.pricing_basis);
    if (!kind) {
      throw new MidPeriodTrueUpError('TRUE_UP_NOT_ELIGIBLE', 'This item is not a recurring product or unit-priced service, so it cannot take a mid-period true-up.');
    }

    const fingerprint = createHash('sha256')
      .update(JSON.stringify({
        contract_line_id: lineId,
        service_id: serviceId,
        config_id: configId,
        quantity: requestedQuantity,
        mid_period_effective_date: midDate,
        effective_period_start: request.effectivePeriodStart ?? null,
        expected_version: request.expectedVersion ?? null,
      }))
      .digest('hex');

    const revisions = () => tenantDb(trx, this.tenant).table('contract_line_unit_pricing_revisions');
    const scope = { tenant: this.tenant, contract_line_id: lineId, service_id: serviceId, config_id: configId };

    // 1. Idempotent replay: same key + same fingerprint => the stored result, no new charge.
    if (request.idempotencyKey) {
      const keyed = await revisions().where({ ...scope, idempotency_key: request.idempotencyKey }).first();
      if (keyed) {
        if (keyed.request_fingerprint !== fingerprint) {
          throw new MidPeriodTrueUpError('IDEMPOTENCY_KEY_REUSED', 'This idempotency_key was already used with a different request.');
        }
        return { updated: true, settledInvoiceId: null, replayed: true, unchanged: false, revision: keyed };
      }
    }

    // 2. Locate the eligible unbilled period (reusing the web path's resolver).
    const period = await resolveMidPeriodServicePeriod({ trx, tenant: this.tenant, contractLineId: lineId, midDate });
    if (!period) {
      throw new MidPeriodTrueUpError('MID_PERIOD_DATE_NOT_ELIGIBLE', 'That date is not inside an unbilled service period for this contract line.', { mid_period_effective_date: midDate });
    }
    if (request.effectivePeriodStart !== undefined && request.effectivePeriodStart !== period.end) {
      throw new MidPeriodTrueUpError('MID_PERIOD_BOUNDARY_MISMATCH', `The date falls in a period whose standing quantity changes at ${period.end}, not ${request.effectivePeriodStart}.`, {
        expected_effective_period_start: period.end,
        period_start: period.start,
      });
    }

    // 3. One revision per boundary: unchanged / exists / version conflict.
    const existing = await revisions().where({ ...scope, effective_period_start: period.end }).first();
    if (existing) {
      const storedVersion = Number(existing.version ?? 1);
      const identical =
        Number(existing.quantity) === requestedQuantity && dayString(existing.mid_period_effective_date) === midDate;
      if (identical) {
        return { updated: true, settledInvoiceId: null, replayed: false, unchanged: true, revision: existing };
      }
      if (request.expectedVersion === undefined) {
        throw new MidPeriodTrueUpError('REVISION_EXISTS', 'A different change already exists at this boundary. Resend with expected_version to replace it.', { current_revision: existing });
      }
      if (request.expectedVersion !== storedVersion) {
        throw new MidPeriodTrueUpError('REVISION_VERSION_CONFLICT', 'The revision at this boundary was changed by someone else.', { current_revision: existing });
      }
    } else if (request.expectedVersion !== undefined) {
      throw new MidPeriodTrueUpError('REVISION_VERSION_CONFLICT', 'No revision exists at this boundary for the supplied expected_version.', { expected_version: request.expectedVersion });
    }

    // 4. Quantity-only: keep the price policy and rate in force for the period.
    const effective = await resolveEffectiveRecurringUnitPricingInTransaction({
      trx, tenant: this.tenant, contractLineId: lineId, serviceId, configId, kind, boundary: period.start,
    });
    const scheduled = await scheduleRecurringUnitRevisionInTransaction({
      trx, tenant: this.tenant, userId: request.userId ?? null,
      contractLineId: lineId, serviceId, configId, kind,
      quantity: requestedQuantity,
      pricePolicy: effective.pricePolicy,
      unitRateCents: effective.pricePolicy === 'override' ? effective.unitRateCents : null,
      effectivePeriodStart: period.end,
      allowMidPeriod: true,
      midPeriodEffectiveDate: midDate,
      expectedVersion: existing ? Number(existing.version ?? 1) : null,
    });
    if (scheduled.ok === false) {
      throw new MidPeriodTrueUpError('TRUE_UP_NOT_ELIGIBLE', scheduled.error);
    }

    const [stamped] = await revisions()
      .where({ tenant: this.tenant, revision_id: scheduled.revision.revision_id })
      .update({ idempotency_key: request.idempotencyKey ?? null, request_fingerprint: fingerprint })
      .returning('*');
    return {
      updated: true,
      settledInvoiceId: scheduled.settledInvoiceId ?? null,
      settledInvoiceIds: scheduled.settledInvoiceIds,
      replayed: false,
      unchanged: false,
      revision: (stamped ?? scheduled.revision) as unknown as Record<string, unknown>,
    };
  }

  /** Rebind a live configuration under the source-delete and target-create gates. */
  async rebindConfiguration(user: IUserWithRoles, configId: string, input: ConfigurationRebindInput): Promise<string> {
    await this.initKnex();
    // Repricing a draft below requests its tax from a commit hook.
    return inCommitHookTransaction(this.knex, async (trx) => {
      await lockTenantBilling(trx, this.tenant);
      const configModel = new ContractLineServiceConfiguration(trx, this.tenant);
      const current = await tenantDb(trx, this.tenant).table('contract_line_service_configuration')
        .where({ config_id: configId }).forUpdate().first() as IContractLineServiceConfiguration | undefined;
      if (!current) throw new Error(`Configuration with ID ${configId} not found`);

      if (!await hasPermission(user, 'billing', 'delete', trx)) {
        throw new Error('Permission denied: billing:delete required to remove the configuration from its source line');
      }
      if (!await hasPermission(user, 'billing', 'create', trx)) {
        throw new Error('Permission denied: billing:create required to attach the configuration to its target line');
      }

      const authorableLine = async (lineId: string) => {
        const line = await tenantDb(trx, this.tenant).table('contract_lines')
          .where({ contract_line_id: lineId }).forUpdate().first();
        if (!line) throw new Error(`Contract line ${lineId} not found`);
        if (line.contract_id) {
          const contract = await tenantDb(trx, this.tenant).table('contracts')
            .where({ contract_id: line.contract_id }).first('is_system_managed_default');
          if (contract?.is_system_managed_default === true) {
            throw new Error('System-managed default contracts are attribution-only; contract-line service configuration authoring is disabled.');
          }
        }
        return line;
      };
      const checkedLines = new Map<string, any>();
      for (const lineId of [...new Set([current.contract_line_id, input.targetContractLineId])].sort()) {
        checkedLines.set(lineId, await authorableLine(lineId));
      }

      const targetService = await tenantDb(trx, this.tenant).table('service_catalog')
        .where({ service_id: input.targetServiceId }).first();
      if (!targetService) throw new Error(`Service ${input.targetServiceId} not found`);
      assertServiceEligibleForContractLine(targetService, checkedLines.get(input.targetContractLineId).contract_line_type);
      const targetConfig = await configModel.getByContractLineIdAndServiceId(input.targetContractLineId, input.targetServiceId);
      if (targetConfig && targetConfig.config_id !== configId) {
        throw duplicateConfigurationError();
      }

      const targetType = input.configurationType ?? current.configuration_type;
      const compatibleType = resolveContractLineServiceConfigurationType(
        checkedLines.get(input.targetContractLineId).contract_line_type,
        targetType,
      );
      const sourceMembership = { contract_line_id: current.contract_line_id, service_id: current.service_id };
      const targetMembership = { contract_line_id: input.targetContractLineId, service_id: input.targetServiceId };
      const identityChanges = sourceMembership.contract_line_id !== targetMembership.contract_line_id || sourceMembership.service_id !== targetMembership.service_id;
      if (identityChanges && compatibleType === 'Usage' && isUsagePoolOnly(current)) {
        const coverage = await resolveBucketForLine(trx, this.tenant, input.targetContractLineId, input.targetServiceId);
        // A pool-only configuration cannot make its target eligible for a catch-all pool.
        if (coverage?.bucket.contract_line_id !== input.targetContractLineId) {
          throw new Error('Moving a pool-only service requires explicit Usage pool coverage for the target service.');
        }
      }
      if (identityChanges || compatibleType !== current.configuration_type) {
        const deletionGuard = await configurationDeletionGuard({ trx, tenant: this.tenant, configId });
        if (deletionGuard) throw new Error(deletionGuard);
      }

      const membershipTable = () => tenantDb(trx, this.tenant).table('contract_line_services');
      if (identityChanges) {
        const targetMembershipRow = await membershipTable().where(targetMembership).first('service_id');
        if (!targetMembershipRow) await membershipTable().insert({ tenant: this.tenant, ...targetMembership });
      }

      if (compatibleType !== current.configuration_type) {
        const transactionService = new ContractLineServiceConfigurationService(trx, this.tenant);
        await transactionService.deleteConfiguration(configId);
        const replacementId = await transactionService.createConfiguration({
          tenant: this.tenant,
          contract_line_id: input.targetContractLineId,
          service_id: input.targetServiceId,
          configuration_type: compatibleType,
          custom_rate: input.mutableValues?.custom_rate !== undefined ? input.mutableValues.custom_rate : current.custom_rate,
          quantity: input.mutableValues?.quantity !== undefined ? input.mutableValues.quantity : current.quantity,
        }, input.typeConfig ?? {}, input.rateTiers as any);
        if (identityChanges) await removeUnconfiguredLiveServiceMembership(trx, this.tenant, sourceMembership);
        return replacementId;
      }

      if (identityChanges) {
        await configModel.rebindIdentity(configId, input.targetContractLineId, input.targetServiceId);
        await removeUnconfiguredLiveServiceMembership(trx, this.tenant, sourceMembership);
      }
      if (input.typeConfig || input.rateTiers) {
        await new ContractLineServiceConfigurationService(trx, this.tenant)
          .updateConfiguration(configId, input.mutableValues, input.typeConfig, input.rateTiers);
      } else if (input.mutableValues) {
        await new ContractLineServiceConfigurationService(trx, this.tenant)
          .updateConfiguration(configId, input.mutableValues);
      }
      // Moving a configuration carries its custom rate to the target line.
      if (identityChanges) {
        await assertBundledServiceRatesAreBilled(trx, this.tenant, input.targetContractLineId, [input.targetServiceId]);
      }
      return configId;
    });
  }

  /**
   * Delete a plan service configuration and its type-specific configuration
   */
  async deleteConfiguration(configId: string): Promise<boolean> {
    await this.initKnex();
    
    // Use transaction to ensure all operations succeed or fail together
    return await this.knex.transaction(async (trx) => {
      // Serialize against billing writes and refuse to erase an item that has
      // issued-invoice provenance or scheduled effective history. The operator
      // stops such an item with a zero revision instead of deleting it.
      await lockTenantBilling(trx, this.tenant);
      const planServiceConfigModel = new ContractLineServiceConfiguration(trx, this.tenant);
      const currentConfig = await planServiceConfigModel.getById(configId);
      if (!currentConfig) throw new Error(`Configuration with ID ${configId} not found`);
      const deletionGuard = await configurationDeletionGuard({
        trx,
        tenant: this.tenant,
        configId,
      });
      if (deletionGuard) {
        throw new Error(deletionGuard);
      }

      // Create models with transaction
      const fixedConfigModel = new ContractLineServiceFixedConfig(trx, this.tenant);
      const hourlyConfigModel = new ContractLineServiceHourlyConfig(trx);
      const usageConfigModel = new ContractLineServiceUsageConfig(trx);
      const bucketConfigModel = new ContractLineServiceBucketConfig(trx, this.tenant);

      // Explicitly delete type-specific configuration first (no CASCADE)
      switch (currentConfig.configuration_type) {
        case 'Fixed':
          await fixedConfigModel.delete(configId);
          break;
        case 'Hourly':
          await tenantDb(trx, this.tenant).table('user_type_rates').where({ config_id: configId }).delete();
          await tenantDb(trx, this.tenant).table('contract_line_service_hourly_config').where({ config_id: configId }).delete();
          await hourlyConfigModel.delete(configId);
          break;
        case 'Usage':
          // Also delete rate tiers if applicable
          await usageConfigModel.deleteRateTiersByConfigId(configId);
          await usageConfigModel.delete(configId);
          break;
        case 'Bucket':
          await bucketConfigModel.delete(configId);
          break;
        default:
          // An unsupported type does not say which detail rows exist, and any
          // left behind would block the delete, so clear every kind.
          await fixedConfigModel.delete(configId);
          await hourlyConfigModel.delete(configId);
          await usageConfigModel.deleteRateTiersByConfigId(configId);
          await usageConfigModel.delete(configId);
          await bucketConfigModel.delete(configId);
      }
      
      // Delete base configuration
      await planServiceConfigModel.delete(configId);
      
      return true;
    });
  }

  /**
   * Get all configurations for a plan
   */
  async getConfigurationsForPlan(contractLineId: string): Promise<IContractLineServiceConfiguration[]> {
    await this.initKnex();
    
    return await this.planServiceConfigModel.getByContractLineId(contractLineId);
  }

  /**
   * Get configuration for a specific service within a plan
   */
  async getConfigurationForService(contractLineId: string, serviceId: string, mode: 'auto' | 'live' = 'auto'): Promise<IContractLineServiceConfiguration | null> {
    await this.initKnex();

    // LEVERAGE: pattern template-vs-live-branch — template lines live in separate tables keyed by template_line_id
    if (mode === 'auto' && await this.findTemplateLine(this.knex, contractLineId)) {
      const row = await this.templateTable(this.knex, 'contract_template_line_service_configuration')
        .where({ template_line_id: contractLineId, service_id: serviceId })
        .orderByRaw(`CASE WHEN configuration_type = 'Bucket' THEN 1 ELSE 0 END`)
        .first();
      return row ? this.mapTemplateConfigRow(row) : null;
    }

    return await this.planServiceConfigModel.getByContractLineIdAndServiceId(contractLineId, serviceId);
  }

  private templateTable(conn: Knex | Knex.Transaction, table: string): Knex.QueryBuilder {
    return tenantDb(conn as Knex, this.tenant).table(table);
  }

  private async findTemplateLine(conn: Knex | Knex.Transaction, contractLineId: string) {
    return this.templateTable(conn, 'contract_template_lines')
      .where({ template_line_id: contractLineId })
      .first();
  }

  private mapTemplateConfigRow(row: any): IContractLineServiceConfiguration {
    const { template_line_id, ...rest } = row;
    return { ...rest, contract_line_id: template_line_id } as IContractLineServiceConfiguration;
  }

  /**
   * The pricing basis and per-unit rate a template service should store after a
   * write. Shared by the add and edit paths so both hold the same invariants:
   * a per-unit rate lives in the fixed row's base_rate (null follows the
   * catalog), a bundle row has no base_rate, and products are always bundle.
   * A basis that was not supplied keeps the stored one (no row means bundle).
   */
  async resolveTemplateFixedBasis(
    trx: Knex | Knex.Transaction,
    input: {
      configId: string | null;
      serviceId: string;
      quantity: number | null;
      pricingBasis?: string | null;
      /** undefined keeps the stored unit rate; null follows the catalog. */
      unitRate?: number | string | null;
    },
  ): Promise<{
    basis: FixedPricingBasis;
    previousBasis: FixedPricingBasis;
    unitRate: number | null;
    storedUnitRate: number | null;
    isProduct: boolean;
  }> {
    await this.initKnex();
    const service = await this.templateTable(trx, 'service_catalog')
      .where({ service_id: input.serviceId })
      .first() as { service_name?: string; item_kind?: string } | undefined;
    const serviceName = service?.service_name ?? input.serviceId;
    if (input.pricingBasis != null && input.pricingBasis !== 'bundle' && input.pricingBasis !== 'unit') {
      throw new FixedServiceBasisError('pricing_basis_invalid', serviceName);
    }

    const stored = input.configId
      ? await this.templateTable(trx, 'contract_template_line_service_fixed_config')
          .where({ config_id: input.configId })
          .first() as { pricing_basis?: string | null; base_rate?: number | string | null } | undefined
      : undefined;
    const previousBasis: FixedPricingBasis = stored?.pricing_basis === 'unit' ? 'unit' : 'bundle';
    const storedUnitRate = previousBasis === 'unit' && stored?.base_rate != null ? Number(stored.base_rate) : null;
    const isProduct = service?.item_kind === 'product';
    const basis: FixedPricingBasis = isProduct
      ? 'bundle'
      : (input.pricingBasis as FixedPricingBasis | null | undefined) ?? previousBasis;

    let unitRate: number | null = null;
    if (basis === 'unit') {
      unitRate = input.unitRate === undefined
        ? storedUnitRate
        : input.unitRate === null ? null : Number(input.unitRate);
      // Contract creation reads a stored $0 as "follow the catalog", so the caller
      // may not supply one. A $0 already stored survives a write that omits the rate.
      if (input.unitRate != null && unitRate !== null && unitRate >= 0 && Math.round(unitRate) === 0) {
        throw new FixedServiceBasisError('unit_rate_zero', serviceName);
      }
      const issue = getFixedServiceBasisIssue(
        { pricing_basis: basis, quantity: input.quantity, unit_rate: unitRate },
        { requireUnitRate: false },
      );
      if (issue) throw new FixedServiceBasisError(issue, serviceName);
    }

    return { basis, previousBasis, unitRate, storedUnitRate, isProduct };
  }

  /**
   * Writes the type-specific template config row (fixed/hourly/usage/bucket) for a
   * template service configuration, updating when it exists and inserting otherwise.
   * Template schema has no rate-tier storage, so tiers are intentionally not handled.
   */
  async upsertTemplateTypeConfig(
    trx: Knex | Knex.Transaction,
    configId: string,
    configurationType: string,
    data: Record<string, any> | undefined,
  ): Promise<void> {
    await this.initKnex();
    const now = trx.fn.now();
    const pick = (keys: string[]) => {
      const out: Record<string, any> = {};
      for (const key of keys) {
        if (data && data[key] !== undefined) out[key] = data[key];
      }
      return out;
    };

    let table: string;
    let values: Record<string, any>;
    let createDefaults: Record<string, any>;
    if (configurationType === 'Fixed') {
      table = 'contract_template_line_service_fixed_config';
      values = pick(['pricing_basis', 'base_rate']);
      createDefaults = { pricing_basis: 'bundle', base_rate: null };
    } else if (configurationType === 'Hourly') {
      table = 'contract_template_line_service_hourly_config';
      values = pick([
        'hourly_rate', 'minimum_billable_time', 'round_up_to_nearest', 'enable_overtime',
        'overtime_rate', 'overtime_threshold', 'enable_after_hours_rate', 'after_hours_multiplier',
      ]);
      if (values.hourly_rate !== undefined) values.hourly_rate_explicit_zero = values.hourly_rate === 0;
      createDefaults = {
        minimum_billable_time: DEFAULT_HOURLY_MINUTES,
        round_up_to_nearest: DEFAULT_HOURLY_MINUTES,
      };
    } else if (configurationType === 'Usage') {
      table = 'contract_template_line_service_usage_config';
      values = pick(['unit_of_measure', 'enable_tiered_pricing', 'minimum_usage', 'base_rate']);
      if (values.unit_of_measure !== undefined) {
        values = withUnitCode(values as { unit_of_measure: string }) as Record<string, any>;
      }
      createDefaults = {
        ...withUnitCode({ unit_of_measure: resolveUnitOfMeasure({ fallback: 'C62' }).label }),
        enable_tiered_pricing: false,
      };
    } else if (configurationType === 'Bucket') {
      table = 'contract_template_line_service_bucket_config';
      values = pick(['total_minutes', 'billing_period', 'overage_rate', 'allow_rollover']);
      createDefaults = { total_minutes: 0, billing_period: 'monthly', overage_rate: 0, allow_rollover: false };
    } else {
      return;
    }

    const existing = await this.templateTable(trx, table).where({ config_id: configId }).first();
    if (existing) {
      if (Object.keys(values).length > 0) {
        await this.templateTable(trx, table)
          .where({ config_id: configId })
          .update({ ...values, updated_at: now });
      }
      return;
    }
    if (configurationType === 'Hourly' && values.hourly_rate === undefined) {
      throw new Error('Hourly rate is required when creating hourly configuration.');
    }
    await this.templateTable(trx, table).insert({
      tenant: this.tenant,
      config_id: configId,
      ...createDefaults,
      ...values,
      created_at: now,
      updated_at: now,
    });
  }

  /**
   * Deletes type-specific template rows that no longer apply once a configuration's type
   * changes (e.g. Hourly -> Fixed), so stale rows cannot be picked up by readers.
   * The bucket overlay is kept for Hourly/Usage/Bucket and dropped for Fixed.
   */
  async clearStaleTemplateTypeRows(
    trx: Knex | Knex.Transaction,
    configId: string,
    configurationType: string,
  ): Promise<void> {
    await this.initKnex();
    if (configurationType !== 'Fixed') {
      await this.templateTable(trx, 'contract_template_line_service_fixed_config').where({ config_id: configId }).delete();
    }
    if (configurationType !== 'Hourly') {
      await this.templateTable(trx, 'contract_template_line_service_hourly_config').where({ config_id: configId }).delete();
    }
    if (configurationType !== 'Usage') {
      await this.templateTable(trx, 'contract_template_line_service_usage_config').where({ config_id: configId }).delete();
    }
    if (!['Hourly', 'Usage', 'Bucket'].includes(configurationType)) {
      await this.templateTable(trx, 'contract_template_line_service_bucket_config').where({ config_id: configId }).delete();
    }
  }

  /**
   * Template counterpart of updateConfiguration: updates the base template config row
   * (and the mirrored contract_template_line_services row) plus the type-specific row.
   */
  async updateTemplateConfiguration(
    configId: string,
    baseUpdates?: Partial<IContractLineServiceConfiguration>,
    typeConfig?: Record<string, any>,
  ): Promise<void> {
    await this.initKnex();
    await this.knex.transaction(async (trx) => {
      const base = await this.templateTable(trx, 'contract_template_line_service_configuration')
        .where({ config_id: configId })
        .first();
      if (!base) {
        throw new Error(`Configuration with ID ${configId} not found.`);
      }
      const previousType = base.configuration_type;
      const patch: Record<string, any> = {};
      if (baseUpdates?.quantity !== undefined) patch.quantity = baseUpdates.quantity;
      if (baseUpdates?.custom_rate !== undefined) patch.custom_rate = baseUpdates.custom_rate;
      if (baseUpdates?.configuration_type !== undefined) patch.configuration_type = baseUpdates.configuration_type;
      const effectiveType = patch.configuration_type ?? previousType;
      let typeValues = typeConfig;
      let basisChanged = false;
      if (effectiveType === 'Fixed') {
        const quantity = patch.quantity !== undefined ? patch.quantity : base.quantity;
        const fixed = await this.resolveTemplateFixedBasis(trx, {
          configId,
          serviceId: base.service_id,
          quantity: quantity == null ? 1 : Number(quantity),
          pricingBasis: typeConfig?.pricing_basis,
          // A caller that only sends a custom rate for a per-unit service means its unit rate.
          unitRate: typeConfig?.base_rate !== undefined ? typeConfig.base_rate : baseUpdates?.custom_rate,
        });
        basisChanged = fixed.basis !== fixed.previousBasis;
        if (fixed.basis === 'unit') {
          patch.custom_rate = null;
          if (quantity == null) patch.quantity = 1;
        } else if (fixed.isProduct && basisChanged && patch.custom_rate === undefined && fixed.storedUnitRate !== null) {
          // A product forced back to bundle keeps its rate. A service's unit rate
          // is not carried over: it is not a bundle share.
          patch.custom_rate = fixed.storedUnitRate;
        }
        typeValues = { pricing_basis: fixed.basis, base_rate: fixed.unitRate };
      } else if (previousType === 'Fixed') {
        const stored = await this.templateTable(trx, 'contract_template_line_service_fixed_config')
          .where({ config_id: configId })
          .first();
        basisChanged = stored?.pricing_basis === 'unit';
      }
      if (Object.keys(patch).length > 0) {
        patch.updated_at = trx.fn.now();
        await this.templateTable(trx, 'contract_template_line_service_configuration')
          .where({ config_id: configId })
          .update(patch);
        const membershipPatch: Record<string, any> = { updated_at: trx.fn.now() };
        if (patch.quantity !== undefined) membershipPatch.quantity = patch.quantity;
        if (patch.custom_rate !== undefined) membershipPatch.custom_rate = patch.custom_rate;
        await this.templateTable(trx, 'contract_template_line_services')
          .where({ template_line_id: base.template_line_id, service_id: base.service_id })
          .update(membershipPatch);
      }
      if (effectiveType !== previousType) {
        await this.clearStaleTemplateTypeRows(trx, configId, effectiveType);
      }
      await this.upsertTemplateTypeConfig(trx, configId, effectiveType, typeValues);
      // Other-currency prices share one slot per service, so an old bundle share
      // would otherwise be billed as a unit rate (and the reverse).
      if (basisChanged) {
        await deleteTemplateServicePrices(trx, this.tenant, base.template_line_id, base.service_id);
      }
    });
  }

  /**
   * Finds or creates the base template config row for (template line, service), forcing
   * its configuration_type. Returns the config id.
   */
  private async ensureTemplateBaseConfig(
    trx: Knex.Transaction,
    templateLineId: string,
    serviceId: string,
    configurationType: string,
    customRate?: number | null,
  ): Promise<string> {
    const existing = await this.templateTable(trx, 'contract_template_line_service_configuration')
      .where({ template_line_id: templateLineId, service_id: serviceId })
      .first();
    if (existing) {
      const patch: Record<string, any> = {};
      if (existing.configuration_type !== configurationType) {
        patch.configuration_type = configurationType;
        await this.clearStaleTemplateTypeRows(trx, existing.config_id, configurationType);
      }
      if (customRate !== undefined) patch.custom_rate = customRate;
      if (Object.keys(patch).length > 0) {
        await this.templateTable(trx, 'contract_template_line_service_configuration')
          .where({ config_id: existing.config_id })
          .update({ ...patch, updated_at: trx.fn.now() });
      }
      return existing.config_id;
    }
    const membership = await this.templateTable(trx, 'contract_template_line_services')
      .where({ template_line_id: templateLineId, service_id: serviceId })
      .first();
    if (!membership) {
      await this.templateTable(trx, 'contract_template_line_services').insert({
        tenant: this.tenant,
        template_line_id: templateLineId,
        service_id: serviceId,
        quantity: null,
        custom_rate: customRate ?? null,
        created_at: trx.fn.now(),
        updated_at: trx.fn.now(),
      });
    }
    const configId = uuidv4();
    await this.templateTable(trx, 'contract_template_line_service_configuration').insert({
      tenant: this.tenant,
      config_id: configId,
      template_line_id: templateLineId,
      service_id: serviceId,
      configuration_type: configurationType,
      custom_rate: customRate ?? null,
      quantity: null,
      created_at: trx.fn.now(),
      updated_at: trx.fn.now(),
    });
    return configId;
  }

  /**
   * Upserts the bucket-specific configuration for a service within a plan.
   * Ensures the base configuration exists and has type 'Bucket'.
   */
  async upsertPlanServiceBucketConfiguration(
    contractLineId: string,
    serviceId: string,
    bucketConfigData: Partial<Omit<IContractLineServiceBucketConfig, 'config_id' | 'tenant' | 'created_at' | 'updated_at'>>,
    actor?: IUserWithRoles,
  ): Promise<string> {
    await this.initKnex();

    return await inCommitHookTransaction(this.knex, async (trx) => {
      // LEVERAGE: pattern template-vs-live-branch — see getConfigurationForService
      const templateLine = await this.findTemplateLine(trx, contractLineId);
      if (templateLine) {
        // Template bucket rows are keyed by the config_id of the service's primary
        // (Hourly/Usage) configuration, matching the contract wizard. Only create a
        // standalone Bucket-typed base row when the service has no configuration yet.
        const primary = await this.templateTable(trx, 'contract_template_line_service_configuration')
          .where({ template_line_id: contractLineId, service_id: serviceId })
          .first();
        const configId = primary
          ? primary.config_id
          : await this.ensureTemplateBaseConfig(trx, contractLineId, serviceId, 'Bucket');
        await this.upsertTemplateTypeConfig(trx, configId, 'Bucket', {
          ...bucketConfigData,
          billing_period: bucketConfigData.billing_period ?? templateLine.billing_frequency ?? 'monthly',
        });
        return configId;
      }

      // Create models with transaction
      const planServiceConfigModel = new ContractLineServiceConfiguration(trx, this.tenant);
      const bucketConfigModel = new ContractLineServiceBucketConfig(trx, this.tenant);
      const ContractLine = (await import('../models/contractLine')).default;

      // 0. Fetch contract line and validate/set bucket billing_period
      const contractLine = await ContractLine.findById(trx, contractLineId);
      if (!contractLine) {
        throw new Error(`Contract line ${contractLineId} not found`);
      }

      // Validate or set billing_period to match contract line's billing_frequency
      if (bucketConfigData.billing_period) {
        if (bucketConfigData.billing_period !== contractLine.billing_frequency) {
          throw new Error(
            `Bucket billing period (${bucketConfigData.billing_period}) must match contract line billing frequency (${contractLine.billing_frequency})`
          );
        }
      } else {
        // Auto-set billing_period to match contract line's billing_frequency
        bucketConfigData.billing_period = contractLine.billing_frequency;
      }

      // 1. Find existing base configuration
      let baseConfig = await planServiceConfigModel.getByContractLineIdAndServiceId(contractLineId, serviceId);
      let configId: string;

      if (!baseConfig) {
        // 2. Create base configuration if it doesn't exist, force type to Bucket
        console.log(`No base config found for contract line ${contractLineId}, service ${serviceId}. Creating one with type Bucket.`);
        const newBaseConfigData: Omit<IContractLineServiceConfiguration, 'config_id' | 'created_at' | 'updated_at'> = {
          contract_line_id: contractLineId,
          service_id: serviceId,
          configuration_type: 'Bucket', // Force type to Bucket
          // is_enabled: true, // Removed: Field does not exist on base config interface
          tenant: this.tenant,
        };
        configId = await planServiceConfigModel.create(newBaseConfigData);
        console.log(`Created base config with ID: ${configId}`);
      } else {
        configId = baseConfig.config_id;
        if (baseConfig.configuration_type !== 'Bucket') {
          if (!actor) throw new Error('Permission denied: billing:delete and billing:create are required to change configuration type');
          return new ContractLineServiceConfigurationService(trx, this.tenant).rebindConfiguration(actor, configId, {
            targetContractLineId: contractLineId, targetServiceId: serviceId, configurationType: 'Bucket',
            typeConfig: bucketConfigData,
          });
        }
      }

      // 4. Upsert bucket-specific configuration
      const dataToUpsert = {
        ...bucketConfigData,
        config_id: configId,
        tenant: this.tenant,
      };

      // Try updating first
      const updatedCount = await bucketConfigModel.update(configId, dataToUpsert);

      if (!updatedCount) { // Check if update returned false (no rows affected)
        // If update didn't affect any rows (meaning it didn't exist), create it
        console.log(`No existing bucket config for ${configId}. Creating.`);
        // Ensure all required fields for creation are present, potentially using defaults
        const createData: Omit<IContractLineServiceBucketConfig, 'created_at' | 'updated_at'> = {
            config_id: configId,
            total_minutes: bucketConfigData.total_minutes ?? 0, // Provide defaults if needed
            billing_period: bucketConfigData.billing_period ?? contractLine.billing_frequency,
            overage_rate: bucketConfigData.overage_rate ?? 0,
            allow_rollover: bucketConfigData.allow_rollover ?? false,
            tenant: this.tenant,
        };
        await bucketConfigModel.create(createData);
      } else {
         console.log(`Updated existing bucket config for ${configId}.`);
      }


      return configId;
    });
  }

  /**
   * Upserts the hourly-specific configuration for a service within a plan.
   * Ensures the base configuration exists and has type 'Hourly'.
   */
  async upsertPlanServiceHourlyConfiguration(
    contractLineId: string,
    serviceId: string,
    hourlyConfigData: Partial<Omit<IContractLineServiceHourlyConfig, 'config_id' | 'tenant' | 'created_at' | 'updated_at'>>,
    actor?: IUserWithRoles,
  ): Promise<string> {
    await this.initKnex();

    return await inCommitHookTransaction(this.knex, async (trx) => {
      // LEVERAGE: pattern template-vs-live-branch — see getConfigurationForService
      if (await this.findTemplateLine(trx, contractLineId)) {
        const configId = await this.ensureTemplateBaseConfig(trx, contractLineId, serviceId, 'Hourly');
        await this.upsertTemplateTypeConfig(trx, configId, 'Hourly', hourlyConfigData);
        return configId;
      }

      // Create models with transaction
      const planServiceConfigModel = new ContractLineServiceConfiguration(trx, this.tenant);
      const hourlyConfigModel = new ContractLineServiceHourlyConfig(trx);

      // 1. Find existing base configuration
      let baseConfig = await planServiceConfigModel.getByContractLineIdAndServiceId(contractLineId, serviceId);
      let configId: string;

      if (!baseConfig) {
        // 2. Create base configuration if it doesn't exist, force type to Hourly
        console.log(`No base config found for contract line ${contractLineId}, service ${serviceId}. Creating one with type Hourly.`);
        const newBaseConfigData: Omit<IContractLineServiceConfiguration, 'config_id' | 'created_at' | 'updated_at'> = {
          contract_line_id: contractLineId,
          service_id: serviceId,
          configuration_type: 'Hourly', // Force type to Hourly
          tenant: this.tenant,
        };
        configId = await planServiceConfigModel.create(newBaseConfigData);
        console.log(`Created base config with ID: ${configId}`);
      } else {
        configId = baseConfig.config_id;
        if (baseConfig.configuration_type !== 'Hourly') {
          if (!actor) throw new Error('Permission denied: billing:delete and billing:create are required to change configuration type');
          return new ContractLineServiceConfigurationService(trx, this.tenant).rebindConfiguration(actor, configId, {
            targetContractLineId: contractLineId, targetServiceId: serviceId, configurationType: 'Hourly', typeConfig: hourlyConfigData,
          });
        }
      }

      // 4. Upsert hourly-specific configuration
      const dataToUpsert = {
        ...hourlyConfigData,
        config_id: configId,
        tenant: this.tenant,
      };

      // Try updating first
      const updatedCount = await hourlyConfigModel.update(configId, dataToUpsert);

      if (!updatedCount) { // Check if update returned false (no rows affected)
        // If update didn't affect any rows (meaning it didn't exist), create it
        console.log(`No existing hourly config for ${configId}. Creating.`);
        const { typeConfig } = resolveContractLineServiceConfig(
          'Hourly', 'Hourly', {}, hourlyConfigData, 'catalog',
        );
        const hourly = typeConfig as IContractLineServiceHourlyConfig;
        const createData = {
          config_id: configId,
          hourly_rate: hourly.hourly_rate,
          minimum_billable_time: hourly.minimum_billable_time,
          round_up_to_nearest: hourly.round_up_to_nearest,
        };
        await hourlyConfigModel.create(createData);
      } else {
         console.log(`Updated existing hourly config for ${configId}.`);
      }

      return configId;
    });
  }

  /**
   * Upserts the usage-specific configuration for a service within a plan.
   * Ensures the base configuration exists and has type 'Usage'.
   */
  async upsertPlanServiceUsageConfiguration(
    contractLineId: string,
    serviceId: string,
    usageConfigData: {
      unit_rate?: number;
      unit_of_measure?: string;
      enable_tiered_pricing?: boolean;
      minimum_usage?: number | null;
    },
    actor?: IUserWithRoles,
  ): Promise<string> {
    await this.initKnex();

    return await inCommitHookTransaction(this.knex, async (trx) => {
      const normalizedUnitRate = Math.max(0, Math.round(usageConfigData.unit_rate ?? 0));

      // LEVERAGE: pattern template-vs-live-branch — see getConfigurationForService
      if (await this.findTemplateLine(trx, contractLineId)) {
        // Only touch the rate when the caller supplied one, so partial edits don't zero it.
        const rateProvided = usageConfigData.unit_rate !== undefined;
        const configId = await this.ensureTemplateBaseConfig(
          trx, contractLineId, serviceId, 'Usage', rateProvided ? normalizedUnitRate : undefined,
        );
        await this.upsertTemplateTypeConfig(trx, configId, 'Usage', {
          unit_of_measure: usageConfigData.unit_of_measure,
          enable_tiered_pricing: usageConfigData.enable_tiered_pricing,
          minimum_usage: usageConfigData.minimum_usage ?? undefined,
          base_rate: rateProvided ? normalizedUnitRate : undefined,
        });
        return configId;
      }

      const planServiceConfigModel = new ContractLineServiceConfiguration(trx, this.tenant);
      const usageConfigModel = new ContractLineServiceUsageConfig(trx);

      let baseConfig = await planServiceConfigModel.getByContractLineIdAndServiceId(contractLineId, serviceId);
      let configId: string;

      if (!baseConfig) {
        const newBaseConfig: Omit<IContractLineServiceConfiguration, 'config_id' | 'created_at' | 'updated_at'> = {
          contract_line_id: contractLineId,
          service_id: serviceId,
          configuration_type: 'Usage',
          custom_rate: normalizedUnitRate,
          quantity: undefined,
          tenant: this.tenant,
        };
        configId = await planServiceConfigModel.create(newBaseConfig);
      } else {
        configId = baseConfig.config_id;
        if (baseConfig.configuration_type !== 'Usage') {
          if (!actor) throw new Error('Permission denied: billing:delete and billing:create are required to change configuration type');
          return new ContractLineServiceConfigurationService(trx, this.tenant).rebindConfiguration(actor, configId, {
            targetContractLineId: contractLineId, targetServiceId: serviceId, configurationType: 'Usage',
            mutableValues: { custom_rate: normalizedUnitRate },
            typeConfig: { unit_of_measure: usageConfigData.unit_of_measure, enable_tiered_pricing: usageConfigData.enable_tiered_pricing, minimum_usage: usageConfigData.minimum_usage, base_rate: normalizedUnitRate },
          });
        }
        await planServiceConfigModel.update(configId, { custom_rate: normalizedUnitRate });
      }

      const usagePayload = {
        unit_of_measure: usageConfigData.unit_of_measure ?? resolveUnitOfMeasure({ fallback: 'C62' }).label,
        enable_tiered_pricing: usageConfigData.enable_tiered_pricing ?? false,
        minimum_usage: usageConfigData.minimum_usage ?? 0,
        base_rate: normalizedUnitRate,
      };

      const existingUsage = await usageConfigModel.getByConfigId(configId);
      if (existingUsage) {
        await usageConfigModel.update(configId, usagePayload);
      } else {
        await usageConfigModel.create({
          config_id: configId,
          ...usagePayload,
        });
      }

      return configId;
    });
  }

  /**
   * Upserts (replaces) all user type rates for a specific hourly configuration.
   * Deletes existing rates and inserts the provided ones within a transaction.
   */
  async upsertUserTypeRates(
    configId: string,
    rates: Omit<IUserTypeRate, 'rate_id' | 'config_id' | 'created_at' | 'updated_at' | 'tenant'>[]
  ): Promise<void> {
    await this.initKnex();

    // Ensure the config exists and is of type 'Hourly' before proceeding
    const baseConfig = await this.planServiceConfigModel.getById(configId);
    if (!baseConfig) {
      throw new Error(`Configuration with ID ${configId} not found.`);
    }
    if (baseConfig.configuration_type !== 'Hourly') {
      throw new Error(`Configuration with ID ${configId} is not an Hourly configuration.`);
    }

    await this.knex.transaction(async (trx) => {
      // Create model with transaction
      const hourlyConfigModel = new ContractLineServiceHourlyConfig(trx);

      // 1. Delete existing rates for this config_id
      await hourlyConfigModel.deleteUserTypeRatesByConfigId(configId); // Assuming this method exists or will be added

      // 2. Insert new rates if provided
      if (rates && rates.length > 0) {
        const ratesToInsert = rates.map(rate => ({
          ...rate,
          config_id: configId,
          tenant: this.tenant,
        }));
        await hourlyConfigModel.addUserTypeRates(ratesToInsert); // Assuming addUserTypeRates can handle an array
      }
    });
  }
}
