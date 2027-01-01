/**
 * What a fixed line's bundle is invoiced at, for previews.
 *
 * `resolveFixedLineRate` values every member through its own override chain, but
 * the invoice prices a bundle with `resolveFixedPlanLevelBaseRate`: line rate,
 * then the bundle members' `base_rate`, then their catalog price. A member's
 * custom rate is never read, and per-unit members and products are billed
 * outside the bundle. Previews that promise an invoice amount go through here.
 */

import {
  resolveFixedPlanLevelBaseRate,
  type FixedPlanServiceRow,
} from "../compute/computeFixedCharges";
import {
  resolveFixedLineRate,
  resolveMemberRate,
  type PlanServiceRateRow,
  type ResolveFixedLineRateInput,
  type ResolvedRate,
} from "./resolveFixedLineRate";

type CatalogRateContext = Pick<
  ResolveFixedLineRateInput,
  "period" | "currency" | "catalogPrices" | "tenantDefaultCurrency"
>;

/** The catalog price behind a member, ignoring every stored override. */
export function resolveCatalogMemberRate(
  service: PlanServiceRateRow,
  context: CatalogRateContext,
): ResolvedRate {
  return resolveMemberRate(
    { ...context, revisions: [] },
    {
      ...service,
      service_base_rate: null,
      base_rate_provenance: "inherited",
      configuration_custom_rate: null,
      service_line_custom_rate: null,
    },
  );
}

/** A member in the shape the invoice's bundle-fee calculation reads. */
export function toInvoiceBundleService(
  service: PlanServiceRateRow,
  catalog: ResolvedRate | undefined,
): FixedPlanServiceRow {
  return {
    service_id: service.service_id,
    service_name: service.service_id,
    default_rate: catalog?.source === "catalog_legacy" ? catalog.rateCents : null,
    currency_rate: catalog?.source === "catalog" ? catalog.rateCents : null,
    tax_rate_id: null,
    config_id: service.config_id,
    service_quantity: service.service_quantity,
    configuration_quantity: service.configuration_quantity,
    service_base_rate: service.service_base_rate ?? null,
    base_rate_basis: service.base_rate_basis,
    pricing_basis: service.pricing_basis,
  } as FixedPlanServiceRow;
}

/** Members the line's bundle fee is derived from. */
function isBundleMember(
  service: PlanServiceRateRow & { configuration_type?: string | null },
): boolean {
  return (
    service.pricing_basis !== "unit" &&
    service.item_kind !== "product" &&
    // A bucket overlay is a second configuration row for the same service.
    (service.configuration_type ?? "Fixed") === "Fixed"
  );
}

/**
 * The line rate a preview should show. A Fixed line with bundle members answers
 * with the invoiced bundle amount; any other line keeps the shared resolver's
 * answer, as does an active pricing schedule.
 */
export function resolveInvoicedLineRate(
  input: ResolveFixedLineRateInput,
  contractLineType: string = "Fixed",
): ResolvedRate {
  const members = input.planServices.filter(isBundleMember);
  if (contractLineType !== "Fixed" || members.length === 0) {
    return resolveFixedLineRate(input).line;
  }

  const resolved = resolveFixedLineRate({ ...input, planServices: members }).line;
  if (resolved.source === "pricing_schedule") {
    return resolved;
  }

  const storedRate = input.line.custom_rate == null ? null : Number(input.line.custom_rate);
  const fee = resolveFixedPlanLevelBaseRate({
    clientContractLine: { custom_rate: storedRate ?? undefined },
    contractLineDetails: { contract_line_type: "Fixed", custom_rate: input.line.custom_rate },
    planServices: members.map((service) =>
      toInvoiceBundleService(service, resolveCatalogMemberRate(service, input)),
    ),
  } as Parameters<typeof resolveFixedPlanLevelBaseRate>[0]);

  const rateCents = fee === null ? null : Math.round(fee * 100);
  if (storedRate !== null) {
    return { ...resolved, rateCents, source: "line_override" };
  }
  return {
    rateCents,
    source: rateCents === null ? null : "derived",
    sourceId: null,
    provenance: "inherited",
    basis: "share",
  };
}
