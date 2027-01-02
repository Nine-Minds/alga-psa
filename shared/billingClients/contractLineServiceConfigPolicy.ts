import type {
  IContractLineServiceBucketConfig,
  IContractLineServiceFixedConfig,
  IContractLineServiceHourlyConfig,
  IContractLineServiceUsageConfig,
} from '@alga-psa/types';

export type ContractLineType = 'Fixed' | 'Hourly' | 'Usage';
export type ContractLineServiceConfigurationType = ContractLineType | 'Bucket';

export type ContractLineServiceTypeConfig = Partial<
  IContractLineServiceFixedConfig |
  IContractLineServiceHourlyConfig |
  IContractLineServiceUsageConfig |
  IContractLineServiceBucketConfig
>;

/** The catalog item a per-type default reads. */
export interface ContractLineServiceRateSource {
  service_name?: string;
  default_rate?: number | null;
}

export const allowedConfigTypesByLine: Record<
  ContractLineServiceConfigurationType,
  ContractLineServiceConfigurationType[]
> = {
  Fixed: ['Fixed', 'Bucket'],
  Hourly: ['Hourly', 'Bucket'],
  Usage: ['Usage', 'Bucket'],
  // Legacy lines can also carry an explicitly authored Fixed configuration.
  Bucket: ['Bucket', 'Fixed'],
};

export function resolveContractLineServiceConfigurationType(
  lineType: string,
  requestedConfigType?: ContractLineServiceConfigurationType,
): ContractLineServiceConfigurationType {
  const configurationType =
    requestedConfigType ?? (lineType as ContractLineServiceConfigurationType);
  const allowedConfigTypes =
    allowedConfigTypesByLine[lineType as ContractLineServiceConfigurationType] ?? ['Fixed'];
  if (!allowedConfigTypes.includes(configurationType)) {
    throw new Error(
      `Configuration type ${configurationType} is not valid for ${lineType} contract lines. Allowed: ${allowedConfigTypes.join(', ')}.`
    );
  }
  return configurationType;
}

/** Shared eligibility checks for attaching a catalog service to a live or template line. */
export function assertServiceEligibleForContractLine(
  service: { service_name?: string | null; item_kind?: string | null; is_active?: boolean | null },
  lineType: string,
): void {
  if (service.is_active === false) {
    throw new Error(`"${service.service_name ?? 'Service'}" is inactive and cannot be attached to contract lines.`);
  }
  if (service.item_kind === 'product' && lineType !== 'Fixed') {
    throw new Error('Products can only be added to fixed-fee contract lines.');
  }
}

/**
 * Resolve the configuration type for a service on a contract line and fill in
 * the per-type defaults that do not depend on the storage shape. Live contract
 * lines and contract template lines share this so a service added to either
 * lands with the same type and the same defaulted rates.
 *
 * The line's own type is the billing mode: any catalog service may be added
 * under Fixed, Hourly or Usage regardless of its catalog billing_method (see
 * ee/docs/plans/2026-03-21-service-catalog-billing-mode-decoupling).
 */
export function resolveContractLineServiceConfig(
  lineType: string,
  requestedConfigType: ContractLineServiceConfigurationType | undefined,
  service: ContractLineServiceRateSource,
  typeConfig?: ContractLineServiceTypeConfig,
  hourlyRatePolicy: 'snapshot' | 'catalog' = 'snapshot',
): {
  configurationType: ContractLineServiceConfigurationType;
  typeConfig: ContractLineServiceTypeConfig;
} {
  const configurationType = resolveContractLineServiceConfigurationType(lineType, requestedConfigType);

  let resolvedTypeConfig: ContractLineServiceTypeConfig = typeConfig || {};
  if (configurationType === 'Bucket') {
    resolvedTypeConfig = {
      ...resolvedTypeConfig,
      overage_rate:
        (resolvedTypeConfig as Partial<IContractLineServiceBucketConfig>).overage_rate
        ?? service.default_rate
        ?? undefined,
    };
  } else if (configurationType === 'Hourly') {
    const providedHourly = resolvedTypeConfig as Partial<IContractLineServiceHourlyConfig>;
    const hourlyRateValue = providedHourly.hourly_rate
      ?? (hourlyRatePolicy === 'snapshot' ? service.default_rate : null);
    if (hourlyRatePolicy === 'snapshot' && hourlyRateValue == null) {
      throw new Error(`Service ${service.service_name} requires an hourly rate before it can be added to an hourly contract line.`);
    }
    const hourlyRate = hourlyRateValue == null ? null : Number(hourlyRateValue);
    if (hourlyRate != null && (!Number.isFinite(hourlyRate) || hourlyRate < 0)) {
      throw new Error(`Hourly rate for service ${service.service_name} must be a numeric value.`);
    }
    resolvedTypeConfig = {
      ...providedHourly,
      hourly_rate: hourlyRate,
      minimum_billable_time:
        providedHourly.minimum_billable_time != null && Number(providedHourly.minimum_billable_time) >= 0
          ? Number(providedHourly.minimum_billable_time)
          : 15,
      round_up_to_nearest:
        providedHourly.round_up_to_nearest != null && Number(providedHourly.round_up_to_nearest) >= 0
          ? Number(providedHourly.round_up_to_nearest)
          : 15,
    };
  }

  return { configurationType, typeConfig: resolvedTypeConfig };
}

/** Historical zero placeholders were never billed as an override. */
export function readStoredHourlyRate(
  rate: number | string | null | undefined,
  explicitZero = false,
): number | null {
  if (rate == null) return null;
  const value = Number(rate);
  return Number.isFinite(value) && (value > 0 || (value === 0 && explicitZero)) ? value : null;
}

/** Baseline hourly rate before entry, user-type and project overrides. */
export function resolveHourlyServiceRate(
  hourlyRate: number | string | null | undefined,
  configurationRate: number | string | null | undefined,
  currencyRate?: number | string | null,
): number | undefined {
  const nonNegativeRate = (value: number | string | null | undefined) => {
    if (value == null) return undefined;
    const rate = Number(value);
    return Number.isFinite(rate) && rate >= 0 ? rate : undefined;
  };
  return nonNegativeRate(hourlyRate) ?? readStoredHourlyRate(configurationRate) ?? nonNegativeRate(currencyRate);
}

type MeteredConfiguration = {
  configuration_type: string;
  usage_pool_only?: boolean;
  bucket_membership_only?: boolean;
};

/** Pool-only Usage rows preserve the eligibility of the membership they represent. */
export function isUsagePoolOnly(config: MeteredConfiguration): boolean {
  return config.configuration_type === 'Usage' && config.usage_pool_only === true;
}

/** These configurations retain the coverage eligibility of an unconfigured member. */
export function preservesMembershipPoolScope(config: MeteredConfiguration): boolean {
  return isUsagePoolOnly(config) ||
    (config.configuration_type === 'Bucket' && config.bucket_membership_only === true);
}

/**
 * The one Usage row a member bills when legacy rows coexist: an authored row beats a
 * pool-only row, and among rows with the same coverage semantics the last in
 * configuration ID order wins. Billing, the simulator and the roster all use this.
 */
export function selectPreferredUsageRow<T>(
  rows: readonly T[],
  read: (row: T) => MeteredConfiguration,
): T | undefined {
  let selected: T | undefined;
  for (const row of rows) {
    if (read(row).configuration_type !== 'Usage') continue;
    if (selected === undefined || isUsagePoolOnly(read(selected)) || !isUsagePoolOnly(read(row))) {
      selected = row;
    }
  }
  return selected;
}

/** Resolve legacy coexisting Usage rows per service with selectPreferredUsageRow. */
export function selectUsageConfigurations<T extends {
  serviceId: string;
  baseConfig: MeteredConfiguration;
  typeConfig: unknown;
}>(configs: readonly T[]): Map<string, T> {
  const byService = new Map<string, T[]>();
  for (const config of configs) {
    if (config.baseConfig.configuration_type !== 'Usage' || !config.typeConfig) continue;
    byService.set(config.serviceId, [...(byService.get(config.serviceId) ?? []), config]);
  }
  const selected = new Map<string, T>();
  for (const [serviceId, rows] of byService) {
    selected.set(serviceId, selectPreferredUsageRow(rows, (row) => row.baseConfig)!);
  }
  return selected;
}

/** Authored Usage remains additive. Membership fallback yields to an applicable pool. */
export function billsOrdinaryUsage(hasAuthoredUsage: boolean, hasPoolCoverage: boolean): boolean {
  return hasAuthoredUsage || !hasPoolCoverage;
}

/** Bucket-only members retain eligibility when the first primary config is added. */
export function selectMeteredMemberIds(
  primaryType: 'Hourly' | 'Usage',
  memberServiceIds: readonly string[],
  configs: readonly { serviceId: string; baseConfig: MeteredConfiguration }[],
): string[] {
  const members = new Set(memberServiceIds);
  const eligible = new Set<string>();
  let hasPrimary = false;
  for (const { serviceId, baseConfig } of configs) {
    if (!members.has(serviceId) || preservesMembershipPoolScope(baseConfig)) continue;
    if (baseConfig.configuration_type === primaryType) hasPrimary = true;
    if (baseConfig.configuration_type === primaryType || baseConfig.configuration_type === 'Bucket') {
      eligible.add(serviceId);
    }
  }

  // Keep the legacy all-members fallback until a member has a primary configuration.
  return [...members].filter((serviceId) => !hasPrimary || eligible.has(serviceId));
}

export function selectHourlyMemberIds(
  memberServiceIds: readonly string[],
  configs: readonly { serviceId: string; baseConfig: { configuration_type: string } }[],
): string[] {
  return selectMeteredMemberIds('Hourly', memberServiceIds, configs);
}
