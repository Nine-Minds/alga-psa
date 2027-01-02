import { inEffectForPeriod, repairDay } from '@alga-psa/shared/billingClients/repairCutover';
import { Knex } from 'knex';
import { readStoredHourlyRate } from '../lib/contractLineServiceConfigPolicy';
import { createTenantKnex, tenantDb } from '@alga-psa/db';
import {
  IContractLineServiceConfiguration,
  IContractLineServiceFixedConfig,
  IContractLineServiceHourlyConfig,
  IContractLineServiceUsageConfig,
  IContractLineServiceBucketConfig,
  IContractLineServiceRateTier,
  IUserTypeRate
} from '@alga-psa/types';

type ClientConfigDetails = {
  clientContractServiceId: string;
  serviceId: string;
  baseConfig: IContractLineServiceConfiguration;
  typeConfig:
    | IContractLineServiceFixedConfig
    | (IContractLineServiceHourlyConfig & {
        hourly_rate?: number | null;
        enable_overtime?: boolean;
        overtime_rate?: number | null;
        overtime_threshold?: number | null;
        enable_after_hours_rate?: boolean;
        after_hours_multiplier?: number | null;
      })
    | (IContractLineServiceUsageConfig & { base_rate?: number | null })
    | IContractLineServiceBucketConfig
    | null;
  rateTiers?: IContractLineServiceRateTier[];
  userTypeRates?: IUserTypeRate[];
};

type DbNumeric = number | string;

type ContractLineConfigJoinRow = {
  config_id: string;
  configuration_type: IContractLineServiceConfiguration['configuration_type'];
  usage_pool_only: boolean;
  bucket_membership_only: boolean;
  repair_effective_from: string | Date | null;
  custom_rate: DbNumeric | null;
  quantity: DbNumeric | null;
  created_at: Date;
  updated_at: Date;
  contract_line_id: string;
  service_id: string;
};

type ContractLineServiceFixedConfigRow = Omit<IContractLineServiceFixedConfig, 'base_rate'> & {
  base_rate?: DbNumeric | null;
};

type ContractLineServiceHourlyCoreRow = Omit<
  IContractLineServiceHourlyConfig,
  'hourly_rate' | 'minimum_billable_time' | 'round_up_to_nearest'
> & {
  hourly_rate?: DbNumeric | null;
  hourly_rate_explicit_zero?: boolean;
  minimum_billable_time?: DbNumeric | null;
  round_up_to_nearest?: DbNumeric | null;
};

type ContractLineServiceHourlyMetaRow = {
  config_id: string;
  minimum_billable_time?: DbNumeric | null;
  round_up_to_nearest?: DbNumeric | null;
  enable_overtime?: boolean | number | null;
  overtime_rate?: DbNumeric | null;
  overtime_threshold?: DbNumeric | null;
  enable_after_hours_rate?: boolean | number | null;
  after_hours_multiplier?: DbNumeric | null;
  tenant: string;
  created_at?: Date;
  updated_at?: Date;
};

type ContractLineServiceUsageConfigRow = Omit<
  IContractLineServiceUsageConfig,
  'minimum_usage' | 'base_rate'
> & {
  minimum_usage?: DbNumeric | null;
  base_rate?: DbNumeric | null;
};

type ContractLineServiceBucketConfigRow = Omit<
  IContractLineServiceBucketConfig,
  'total_minutes' | 'overage_rate'
> & {
  total_minutes: DbNumeric;
  overage_rate: DbNumeric | null;
};

type BucketPoolRow = {
  bucket_id: string;
  contract_line_id: string;
  total_minutes: DbNumeric;
  billing_period: string;
  overage_rate: DbNumeric | null;
  allow_rollover: boolean;
  created_at: Date;
  updated_at: Date;
};

export class ClientContractServiceConfigurationService {
  private knex: Knex;
  private tenant: string;

  constructor(knex?: Knex, tenant?: string) {
    this.knex = knex as Knex;
    this.tenant = tenant as string;
  }

  private async initKnex() {
    if (!this.knex) {
      const { knex, tenant } = await createTenantKnex();
      if (!tenant) {
        throw new Error('tenant context not found');
      }
      this.knex = knex;
      this.tenant = tenant;
    }
  }

  private table<Row extends object = Record<string, unknown>>(tableExpression: string) {
    return tenantDb(this.knex, this.tenant).table<Row>(tableExpression);
  }

  /**
   * With `periodStart`, returns the configuration the billing period starting
   * that day was billed on: a row the contract line service repair created
   * counts only from its start date (see shared/billingClients/repairCutover).
   * Without it, every row, for the screens and the simulator snapshot.
   */
  async getConfigurationsForClientContractLine(
    clientContractLineId: string,
    options: { periodStart?: string } = {},
  ): Promise<ClientConfigDetails[]> {
    await this.initKnex();

    // Use contract_line_services and contract_line_service_configuration tables
    // The clientContractLineId is now effectively a contract_line_id
    const db = tenantDb(this.knex, this.tenant);
    const query = db.table('contract_line_services as cls');
    db.tenantJoin(query, 'contract_line_service_configuration as clsc', 'clsc.contract_line_id', 'cls.contract_line_id', {
      on(join) {
        join.andOn('clsc.service_id', '=', 'cls.service_id');
      },
    });

    const rows = await query
      .where({
        'cls.contract_line_id': clientContractLineId,
        'cls.tenant': this.tenant
      })
      .select<ContractLineConfigJoinRow[]>(
        'clsc.config_id as config_id',
        'clsc.configuration_type as configuration_type',
        'clsc.usage_pool_only',
        'clsc.bucket_membership_only',
        'clsc.repair_effective_from',
        'clsc.custom_rate as custom_rate',
        'clsc.quantity as quantity',
        'clsc.created_at as created_at',
        'clsc.updated_at as updated_at',
        'cls.contract_line_id as contract_line_id',
        'cls.service_id as service_id'
      ).orderBy('clsc.config_id');

    const results: ClientConfigDetails[] = [];

    const billed = options.periodStart === undefined ? rows : inEffectForPeriod(rows, options.periodStart);
    for (const row of billed) {
      const baseConfig: IContractLineServiceConfiguration = {
        config_id: row.config_id,
        contract_line_id: clientContractLineId,
        service_id: row.service_id,
        configuration_type: row.configuration_type,
        usage_pool_only: row.usage_pool_only,
        bucket_membership_only: row.bucket_membership_only,
        repair_effective_from: repairDay(row.repair_effective_from),
        custom_rate: row.custom_rate != null ? Number(row.custom_rate) : undefined,
        quantity: row.quantity != null ? Number(row.quantity) : undefined,
        instance_name: undefined,
        tenant: this.tenant,
        created_at: row.created_at,
        updated_at: row.updated_at
      };

      const detail = await this.materializeTypeSpecificConfig(baseConfig);
      results.push({
        clientContractServiceId: row.contract_line_id, // Use contract_line_id as the service identifier
        serviceId: row.service_id,
        ...detail
      });
    }

    return results;
  }

  async getConfigurationForService(
    clientContractLineId: string,
    serviceId: string
  ): Promise<ClientConfigDetails | null> {
    await this.initKnex();

    // Use contract_line_services and contract_line_service_configuration tables
    const db = tenantDb(this.knex, this.tenant);
    const query = db.table('contract_line_services as cls');
    db.tenantJoin(query, 'contract_line_service_configuration as clsc', 'clsc.contract_line_id', 'cls.contract_line_id', {
      on(join) {
        join.andOn('clsc.service_id', '=', 'cls.service_id');
      },
    });

    const row = await query
      .where({
        'cls.contract_line_id': clientContractLineId,
        'cls.service_id': serviceId,
        'cls.tenant': this.tenant
      })
      .select<ContractLineConfigJoinRow[]>(
        'clsc.config_id as config_id',
        'clsc.configuration_type as configuration_type',
        'clsc.usage_pool_only',
        'clsc.bucket_membership_only',
        'clsc.repair_effective_from',
        'clsc.custom_rate as custom_rate',
        'clsc.quantity as quantity',
        'clsc.created_at as created_at',
        'clsc.updated_at as updated_at',
        'cls.contract_line_id as contract_line_id',
        'cls.service_id as service_id'
      )
      .first();

    if (!row) {
      return null;
    }

    const baseConfig: IContractLineServiceConfiguration = {
      config_id: row.config_id,
      contract_line_id: clientContractLineId,
      service_id: row.service_id,
      configuration_type: row.configuration_type,
      usage_pool_only: row.usage_pool_only,
      bucket_membership_only: row.bucket_membership_only,
      repair_effective_from: repairDay(row.repair_effective_from),
      custom_rate: row.custom_rate != null ? Number(row.custom_rate) : undefined,
      quantity: row.quantity != null ? Number(row.quantity) : undefined,
      instance_name: undefined,
      tenant: this.tenant,
      created_at: row.created_at,
      updated_at: row.updated_at
    };

    const detail = await this.materializeTypeSpecificConfig(baseConfig);
    return {
      clientContractServiceId: row.contract_line_id,
      serviceId: row.service_id,
      ...detail
    };
  }

  private async materializeTypeSpecificConfig(
    baseConfig: IContractLineServiceConfiguration
  ): Promise<Pick<ClientConfigDetails, 'baseConfig' | 'typeConfig' | 'rateTiers' | 'userTypeRates'>> {
    let typeConfig:
      | IContractLineServiceFixedConfig
      | (IContractLineServiceHourlyConfig & {
          hourly_rate?: number | null;
          enable_overtime?: boolean;
          overtime_rate?: number | null;
          overtime_threshold?: number | null;
          enable_after_hours_rate?: boolean;
          after_hours_multiplier?: number | null;
        })
      | (IContractLineServiceUsageConfig & { base_rate?: number | null })
      | IContractLineServiceBucketConfig
      | null = null;

    let rateTiers: IContractLineServiceRateTier[] | undefined;
    let userTypeRates: IUserTypeRate[] | undefined;

    // Use contract_line_service_* tables instead of client_contract_service_* tables
    switch (baseConfig.configuration_type) {
      case 'Fixed': {
        const fixedConfig = await this.table<ContractLineServiceFixedConfigRow>('contract_line_service_fixed_config')
          .where({
            config_id: baseConfig.config_id,
            tenant: this.tenant
          })
          .first();
        if (fixedConfig) {
          typeConfig = {
            config_id: baseConfig.config_id,
            base_rate: fixedConfig.base_rate != null ? Number(fixedConfig.base_rate) : null,
            pricing_basis: fixedConfig.pricing_basis ?? null,
            tenant: this.tenant,
            created_at: fixedConfig.created_at,
            updated_at: fixedConfig.updated_at
          };
        }
        break;
      }
      case 'Hourly': {
        const hourlyCore = await this.table<ContractLineServiceHourlyCoreRow>('contract_line_service_hourly_configs')
          .where({
            config_id: baseConfig.config_id,
            tenant: this.tenant
          })
          .first();

        const hourlyMeta = await this.table<ContractLineServiceHourlyMetaRow>('contract_line_service_hourly_config')
          .where({
            config_id: baseConfig.config_id,
            tenant: this.tenant
          })
          .first();

        typeConfig = {
          config_id: baseConfig.config_id,
          minimum_billable_time: (hourlyCore?.minimum_billable_time ?? hourlyMeta?.minimum_billable_time) ?? 0,
          round_up_to_nearest: (hourlyCore?.round_up_to_nearest ?? hourlyMeta?.round_up_to_nearest) ?? 0,
          hourly_rate: readStoredHourlyRate(hourlyCore?.hourly_rate, hourlyCore?.hourly_rate_explicit_zero),
          enable_overtime: Boolean(hourlyMeta?.enable_overtime),
          overtime_rate: hourlyMeta?.overtime_rate != null ? Number(hourlyMeta.overtime_rate) : null,
          overtime_threshold: hourlyMeta?.overtime_threshold ?? null,
          enable_after_hours_rate: hourlyMeta?.enable_after_hours_rate == null
            ? undefined
            : Boolean(hourlyMeta.enable_after_hours_rate),
          after_hours_multiplier:
            hourlyMeta?.after_hours_multiplier != null ? Number(hourlyMeta.after_hours_multiplier) : null,
          tenant: this.tenant,
          created_at: hourlyCore?.created_at ?? hourlyMeta?.created_at ?? new Date(),
          updated_at: hourlyCore?.updated_at ?? hourlyMeta?.updated_at ?? new Date()
        } as IContractLineServiceHourlyConfig & {
          hourly_rate?: number | null;
          enable_overtime?: boolean;
          overtime_rate?: number | null;
          overtime_threshold?: number | null;
          enable_after_hours_rate?: boolean;
          after_hours_multiplier?: number | null;
        };

        userTypeRates = await this.table<IUserTypeRate>('user_type_rates')
          .where({
            config_id: baseConfig.config_id,
            tenant: this.tenant
          })
          .select('*');
        break;
      }
      case 'Usage': {
        const usageConfig = await this.table<ContractLineServiceUsageConfigRow>('contract_line_service_usage_config')
          .where({
            config_id: baseConfig.config_id,
            tenant: this.tenant
          })
          .first();
        if (usageConfig) {
          typeConfig = {
            config_id: baseConfig.config_id,
            unit_of_measure: usageConfig.unit_of_measure,
            enable_tiered_pricing: Boolean(usageConfig.enable_tiered_pricing),
            minimum_usage: usageConfig.minimum_usage,
            measurement_mode:
              usageConfig.measurement_mode ?? 'additive',
            base_rate: usageConfig.base_rate != null ? Number(usageConfig.base_rate) : null,
            tenant: this.tenant,
            created_at: usageConfig.created_at,
            updated_at: usageConfig.updated_at
          } as IContractLineServiceUsageConfig & { base_rate?: number | null };
        }

        if (usageConfig?.enable_tiered_pricing) {
          rateTiers = await this.table<IContractLineServiceRateTier>('contract_line_service_rate_tiers')
            .where({
              config_id: baseConfig.config_id,
              tenant: this.tenant
            })
            .orderBy('min_quantity', 'asc')
            .select('*');
        }
        break;
      }
      case 'Bucket': {
        if (baseConfig.bucket_membership_only) break;
        // Weighted-burn model: the bucket config for a (line, service) lives on
        // the pool the service belongs to (membership, else line catch-all).
        const member = await this.table<{ bucket_id: string; contract_line_id: string; service_id: string; tenant: string }>('contract_line_bucket_services')
          .where({
            contract_line_id: baseConfig.contract_line_id,
            service_id: baseConfig.service_id,
            tenant: this.tenant
          })
          .first<{ bucket_id: string }>('bucket_id');
        const poolBucketId = member?.bucket_id ?? null;
        const bucketPool = poolBucketId
          ? await this.table<BucketPoolRow & { bucket_id: string; tenant: string }>('contract_line_buckets')
            .where({ bucket_id: poolBucketId, tenant: this.tenant })
            .first()
          : null;

        if (bucketPool) {
          typeConfig = {
            config_id: baseConfig.config_id,
            total_minutes: Number(bucketPool.total_minutes),
            billing_period: bucketPool.billing_period,
            overage_rate: bucketPool.overage_rate != null ? Number(bucketPool.overage_rate) : 0,
            allow_rollover: Boolean(bucketPool.allow_rollover),
            tenant: this.tenant,
            created_at: bucketPool.created_at,
            updated_at: bucketPool.updated_at
          };
        }
        break;
      }
    }

    return {
      baseConfig,
      typeConfig,
      rateTiers,
      userTypeRates
    };
  }
}

export type ClientContractServiceConfigDetails = ClientConfigDetails;
