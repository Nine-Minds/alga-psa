import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

describe("billingEngine allocation and regression guards", () => {
  const source = readFileSync(
    path.resolve(
      import.meta.dirname,
      "../../../../../packages/billing/src/lib/billing/billingEngine.ts",
    ),
    "utf8",
  );
  const usageComputeSource = readFileSync(
    path.resolve(
      import.meta.dirname,
      "../../../../../packages/billing/src/lib/billing/compute/computeUsageBasedCharges.ts",
    ),
    "utf8",
  );
  const bucketComputeSource = readFileSync(
    path.resolve(
      import.meta.dirname,
      "../../../../../packages/billing/src/lib/billing/compute/computeBucketCharges.ts",
    ),
    "utf8",
  );
  const hourlyProbeSource = readFileSync(
    path.resolve(
      import.meta.dirname,
      "../../../../../packages/billing/src/lib/billing/recurringBillableActivityProbe.ts",
    ),
    "utf8",
  );

  it("T028: time query has no unconditional null-line fallback and gates null-line allocation by unique service matches", () => {
    expect(source).toContain("applyHourlyBillableTimeEligibilityFilters(query,");
    expect(hourlyProbeSource).toContain(
      "this.whereNull('time_entries.contract_line_id').whereIn(",
    );
    expect(source).toContain("uniquelyAssignableServiceIds");
  });

  it("T029: usage query has no unconditional null-line fallback and gates null-line allocation by unique service matches", () => {
    expect(source).toContain(
      'this.whereNull("usage_tracking.contract_line_id").whereIn(',
    );
    expect(source).toContain("uniquelyAssignableServiceIds");
  });

  it("T036: service-membership constraints prevent billing through lines that do not include the service", () => {
    expect(source).toContain("applyHourlyBillableTimeEligibilityFilters(query,");
    expect(hourlyProbeSource).toContain(
      ".whereIn('time_entries.service_id', [...configuredServiceIds])",
    );
    // The additive usage record query is scoped to the line's additive
    // services (period-total services bill through usage_period_totals and
    // must never receive dated additive entries); the null-line allocation is
    // still gated by unique service matches (T029).
    expect(source).toContain(
      "applyAdditiveUsageBillableFilters(usageRecordQuery,",
    );
    expect(hourlyProbeSource).toContain(
      ".whereIn('usage_tracking.service_id', [...additiveServiceIds])",
    );
  });

  it("T037/T038: hourly minimum, round-up, and overtime logic remains in the billing path", () => {
    expect(source).toContain("minimum_billable_time");
    expect(source).toContain("round_up_to_nearest");
    expect(source).toContain("plan.enable_overtime");
    expect(source).toContain("plan.overtime_threshold");
  });

  it("T039: usage minimum/custom-rate/tiered pricing logic remains in the billing path", () => {
    expect(usageComputeSource).toContain("serviceConfig?.config.minimum_usage");
    expect(usageComputeSource).toContain("serviceConfig?.config.custom_rate");
    expect(usageComputeSource).toContain(
      "serviceConfig?.config.enable_tiered_pricing",
    );
    expect(usageComputeSource).toContain("serviceConfig.rateTiers");
  });

  it("T040: bucket overage billing behavior remains in the billing path", () => {
    // Live orchestration now loads the bucket obligation and sends it through
    // the single shared document calculation rather than calling a family
    // compute function directly.
    expect(source).toContain("this.loadBucketObligation(");
    expect(source).toContain("this.calculateContractBillingDocument(");
    expect(bucketComputeSource).toContain("overageRate");
    expect(bucketComputeSource).toContain("billedOverage");
    expect(bucketComputeSource).toContain('type: "bucket"');
  });

  it("T041: recurring usage charges preserve configuration identity for invoice linkage", () => {
    expect(usageComputeSource).toContain(
      "config_id: serviceConfig?.config.config_id",
    );
  });
});
