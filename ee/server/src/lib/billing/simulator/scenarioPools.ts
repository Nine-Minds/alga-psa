import type { ScenarioBucketConfig, ScenarioLine, ScenarioLineService, ScenarioPool } from "@alga-psa/types";
import { resolvePoolForService } from "@alga-psa/billing/lib/billing/chargeResolution/poolCoverage";
import type { PoolDefinition } from "@alga-psa/billing/lib/billing/chargeResolution";
import { lineOwnedBucketPools } from "./scenarioPoolCoverage";

export function scenarioPoolSpecs(line: ScenarioLine): Map<string, ScenarioPool> {
  const specs = new Map<string, ScenarioPool>();
  for (const pool of line.pools ?? []) specs.set(pool.pool_id, pool);
  // A legacy Bucket snapshot can declare its complete pool inventory,
  // including an empty inventory. Older template terms still need a pool.
  if (lineOwnedBucketPools(line) !== undefined) return specs;
  for (const service of line.services) {
    if (service.item_kind === "product") continue;
    const config = service.configuration;
    if (config.configuration_type !== "Bucket" || service.bucket_membership_only) continue;
    if (config.pool_id && specs.has(config.pool_id)) continue;
    const poolId =
      config.pool_id ?? `${line.key}:${service.service_id}`;
    if (specs.has(poolId)) continue;
    specs.set(poolId, bucketConfigPool(poolId, service, config));
  }
  return specs;
}

export function scenarioPoolDefinitions(
  line: ScenarioLine,
  specs = scenarioPoolSpecs(line),
): PoolDefinition[] {
  return Array.from(specs.values()).map((spec) => ({
    poolId: spec.pool_id,
    contractLineId: line.key,
    coversAllServices: spec.covers_all_services,
    memberServiceIds: spec.members.map((member) => member.service_id),
  }));
}

export function scenarioPoolForService(
  line: ScenarioLine,
  serviceId: string,
  specs = scenarioPoolSpecs(line),
): ScenarioPool | undefined {
  const configured = new Set(
    line.services.filter((service) => service.item_kind !== "product").map((service) => service.service_id),
  );
  const pool = resolvePoolForService(scenarioPoolDefinitions(line, specs), configured, serviceId);
  return pool ? specs.get(pool.poolId) : undefined;
}

export function hasAfterHoursRule(pool: ScenarioPool | undefined): pool is ScenarioPool & {
  after_hours_multiplier: number;
  business_hours_schedule_id: string;
} {
  return Boolean(pool?.business_hours_schedule_id && Number(pool.after_hours_multiplier) > 0);
}

function bucketConfigPool(
  poolId: string,
  service: ScenarioLineService,
  config: ScenarioBucketConfig,
): ScenarioPool {
  return {
    pool_id: poolId,
    pool_name: config.pool_name ?? null,
    covers_all_services: Boolean(config.covers_all_services),
    total_minutes: config.total_minutes,
    billing_period: config.billing_period,
    overage_rate: config.overage_rate,
    allow_rollover: config.allow_rollover,
    after_hours_multiplier: config.after_hours_multiplier ?? null,
    business_hours_schedule_id: config.business_hours_schedule_id ?? null,
    members:
      config.is_pool_member === false
        ? []
        : [
            {
              service_id: service.service_id,
              burn_multiplier: config.burn_multiplier ?? 1,
            },
          ],
  };
}

export function lineOwnedPoolEditTarget(line: ScenarioLine, serviceId: string) {
  const specs = scenarioPoolSpecs(line);
  const pools = [...specs.values()];
  const members = pools.filter((pool) => pool.members.some((member) => member.service_id === serviceId));
  const candidates = members.length ? members : pools.filter((pool) => pool.covers_all_services);
  const pool = scenarioPoolForService(line, serviceId, specs);
  const owned = line.pools?.filter((candidate) => candidate.pool_id === pool?.pool_id) ?? [];
  if (candidates.length > 1 || owned.length > 1) return { kind: "unsupported" } as const;
  if (owned.length === 1) return { kind: "line-pool", pool: owned[0] } as const;
  if (pool) return { kind: "service-pool", pool } as const;
  const declaresPool = line.services.some((service) =>
    service.service_id === serviceId &&
    (service.configuration.configuration_type === "Bucket" ||
      ("pool_id" in service.configuration && Boolean(service.configuration.pool_id))),
  );
  return { kind: declaresPool ? "unsupported" : "unpooled" } as const;
}

export type ScenarioPoolTerms = Pick<ScenarioPool, "total_minutes" | "overage_rate" | "allow_rollover">;

export function updateLineOwnedPool(
  line: ScenarioLine,
  serviceId: string,
  poolId: string,
  terms: ScenarioPoolTerms,
): ScenarioLine | null {
  const target = lineOwnedPoolEditTarget(line, serviceId);
  if (target.kind !== "line-pool" || target.pool.pool_id !== poolId) return null;
  return {
    ...line,
    pools: line.pools?.map((pool) => pool.pool_id === poolId ? {
      ...pool,
      total_minutes: terms.total_minutes,
      overage_rate: terms.overage_rate,
      allow_rollover: terms.allow_rollover,
    } : pool),
  };
}
