import type { ScenarioLine, ScenarioLineService, ScenarioPool } from "@alga-psa/types";
import { resolvePoolForService } from "@alga-psa/billing/lib/billing/chargeResolution/poolCoverage";
import type { PoolDefinition } from "@alga-psa/billing/lib/billing/chargeResolution/types";

export function lineOwnedBucketPools(line: ScenarioLine): ScenarioPool[] | undefined {
  return line.contract_line_type === "Bucket" ? line.pools : undefined;
}

export function scenarioPoolDefinition(
  lineKey: string,
  pool: Omit<ScenarioPool, "billing_period">,
): PoolDefinition {
  return {
    poolId: pool.pool_id,
    contractLineId: lineKey,
    coversAllServices: pool.covers_all_services,
    memberServiceIds: pool.members.map((member) => member.service_id),
  };
}

export function configuredScenarioServiceIds(line: ScenarioLine): Set<string> {
  return new Set(
    line.services
      .filter((service) =>
        service.item_kind !== "product"
        && !service.usage_membership_fallback
        && !service.hourly_membership_fallback
        && !service.bucket_membership_only,
      )
      .map((service) => service.service_id),
  );
}

export function lineOwnedBucketPoolForService(
  line: ScenarioLine,
  service: ScenarioLineService,
): ScenarioPool | undefined {
  const pools = lineOwnedBucketPools(line);
  if (!pools?.length) return undefined;
  const coverage = resolvePoolForService(
    pools.map((pool) => scenarioPoolDefinition(line.key, pool)),
    configuredScenarioServiceIds(line),
    service.service_id,
  );
  return pools.find((pool) => pool.pool_id === coverage?.poolId);
}
