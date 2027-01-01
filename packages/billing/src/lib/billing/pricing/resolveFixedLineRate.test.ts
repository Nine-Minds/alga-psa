import { describe, it, expect } from "vitest";
import {
  resolveClonedRate,
  memberContributionCents,
  resolveFixedLineRate,
  selectActivePricingSchedule,
  selectEffectiveServicePrice,
  type PlanServiceRateRow,
  type ServicePriceRateRow,
} from "./resolveFixedLineRate";

const PERIOD = { start: "2026-11-01", end: "2026-12-01" };
const USD = "USD";

const service = (
  overrides: Partial<PlanServiceRateRow> = {},
): PlanServiceRateRow => ({
  service_id: "svc-a",
  config_id: "cfg-a",
  configuration_quantity: 1,
  ...overrides,
});

const price = (
  overrides: Partial<ServicePriceRateRow> = {},
): ServicePriceRateRow => ({
  service_id: "svc-a",
  currency_code: USD,
  rate: 6000,
  effective_date: "1970-01-01",
  ...overrides,
});

const base = {
  line: {
    contract_line_id: "line-1",
    custom_rate: null,
    rate_provenance: "inherited" as const,
  },
  schedules: [],
  revisions: [],
  period: PERIOD,
  currency: USD,
  tenantDefaultCurrency: USD,
};

/**
 * Resolver matrix tests.
 *
 * These expectations are hand-authored against the resolver's documented
 * precedence chain. They are NOT a golden-file equivalence proof against the
 * pre-change engine: the engine still carries its own
 * `selectActivePricingSchedule` (`billingEngine.ts`) and its inline rate chain,
 * and no fixture under `server/src/test/integration/billing/goldenOutput/` was
 * produced from both implementations. Equivalence therefore holds by
 * duplication, not by construction. Wiring this matrix to a golden baseline is
 * a known gap; do not read the `T15` label below as evidence of engine parity.
 */
describe("resolveFixedLineRate (T15 equivalence matrix)", () => {
  it("bundle/inherited: derives the line total from per-service catalog prices", () => {
    const result = resolveFixedLineRate({
      ...base,
      planServices: [
        service({ service_id: "svc-a", config_id: "cfg-a", default_rate: 5000 }),
        service({
          service_id: "svc-b",
          config_id: "cfg-b",
          configuration_quantity: 2,
          default_rate: 3000,
        }),
      ],
      catalogPrices: [
        price({ service_id: "svc-a", rate: 6000 }),
        price({ service_id: "svc-b", rate: 4000 }),
      ],
    });

    expect(result.perService.get("cfg-a")).toMatchObject({
      rateCents: 6000,
      source: "catalog",
      provenance: "inherited",
    });
    expect(result.perService.get("cfg-b")).toMatchObject({
      rateCents: 4000,
      source: "catalog",
    });
    // 6000*1 + 4000*2
    expect(result.line).toMatchObject({
      rateCents: 14000,
      source: "derived",
      provenance: "inherited",
    });
  });

  it("line_override: custom and unreviewed stored rates win over the catalog", () => {
    const custom = resolveFixedLineRate({
      ...base,
      line: { ...base.line, custom_rate: 12345, rate_provenance: "custom" },
      planServices: [service({ default_rate: 5000 })],
      catalogPrices: [price()],
    });
    expect(custom.line).toMatchObject({
      rateCents: 12345,
      source: "line_override",
      provenance: "custom",
    });

    const unreviewed = resolveFixedLineRate({
      ...base,
      line: { ...base.line, custom_rate: 999, rate_provenance: "unreviewed" },
      planServices: [service({ default_rate: 5000 })],
      catalogPrices: [price()],
    });
    expect(unreviewed.line).toMatchObject({
      rateCents: 999,
      source: "line_override",
      provenance: "unreviewed",
    });
  });

  it("pricing_schedule: [start,end) overlap, newest effective_date wins", () => {
    const result = resolveFixedLineRate({
      ...base,
      planServices: [service({ default_rate: 5000 })],
      catalogPrices: [price()],
      schedules: [
        {
          schedule_id: "s-old",
          effective_date: "2026-01-01",
          end_date: "2026-06-01",
          custom_rate: 11111,
        },
        {
          schedule_id: "s-active",
          effective_date: "2026-10-01",
          end_date: null,
          custom_rate: 77777,
        },
        {
          schedule_id: "s-future",
          effective_date: "2027-01-01",
          end_date: null,
          custom_rate: 88888,
        },
      ],
    });
    expect(result.line).toMatchObject({
      rateCents: 77777,
      source: "pricing_schedule",
      sourceId: "s-active",
    });
  });

  it("whole-contract and line-scoped schedules coexist: each line bills its own", () => {
    // Both scopes are offered in the UI. On the scoped line the line schedule
    // wins; every other fixed-fee line bills the whole-contract rate.
    const schedules = [
      {
        schedule_id: "s-whole-contract",
        contract_line_id: null,
        effective_date: "2026-10-01",
        end_date: null,
        custom_rate: 90000,
      },
      {
        schedule_id: "s-line-1",
        contract_line_id: "line-1",
        effective_date: "2026-10-01",
        end_date: null,
        custom_rate: 50000,
      },
    ];

    const first = resolveFixedLineRate({
      ...base,
      line: { ...base.line, contract_line_id: "line-1" },
      planServices: [service({ default_rate: 5000 })],
      catalogPrices: [price()],
      schedules,
    });
    expect(first.line).toMatchObject({
      rateCents: 50000,
      source: "pricing_schedule",
      sourceId: "s-line-1",
    });

    const second = resolveFixedLineRate({
      ...base,
      line: { ...base.line, contract_line_id: "line-2" },
      planServices: [service({ default_rate: 5000 })],
      catalogPrices: [price()],
      schedules,
    });
    expect(second.line).toMatchObject({
      rateCents: 90000,
      source: "pricing_schedule",
      sourceId: "s-whole-contract",
    });
  });

  it("schedule end_date boundary matches the engine (end == period start excluded)", () => {
    const inclusiveStart = PERIOD.start; // 2026-11-01
    const dayBeforeStart = "2026-10-31";
    const dayAfterStart = "2026-11-02";

    expect(
      selectActivePricingSchedule(
        [
          {
            schedule_id: "s-ends-on-start",
            effective_date: "2026-01-01",
            end_date: inclusiveStart,
            custom_rate: 11111,
          },
        ],
        "line-1",
        PERIOD,
      ),
    ).toBeNull();

    expect(
      selectActivePricingSchedule(
        [
          {
            schedule_id: "s-ends-day-before-start",
            effective_date: "2026-01-01",
            end_date: dayBeforeStart,
            custom_rate: 11111,
          },
        ],
        "line-1",
        PERIOD,
      ),
    ).toBeNull();

    expect(
      selectActivePricingSchedule(
        [
          {
            schedule_id: "s-ends-day-after-start",
            effective_date: "2026-01-01",
            end_date: dayAfterStart,
            custom_rate: 11111,
          },
        ],
        "line-1",
        PERIOD,
      )?.schedule_id,
    ).toBe("s-ends-day-after-start");
  });

  it("T21: a null-rate newest schedule blocks older schedules (engine semantics)", () => {
    const schedules = [
      {
        schedule_id: "s-null-newest",
        effective_date: "2026-10-15",
        end_date: null,
        custom_rate: null,
      },
      {
        schedule_id: "s-older",
        effective_date: "2026-08-01",
        end_date: null,
        custom_rate: 50000,
      },
    ];
    const active = selectActivePricingSchedule(schedules, "line-1", PERIOD);
    expect(active?.schedule_id).toBe("s-null-newest");

    const result = resolveFixedLineRate({
      ...base,
      planServices: [service({ default_rate: 5000 })],
      catalogPrices: [price()],
      schedules,
    });
    // Falls through to the member chain, never back to the older schedule.
    expect(result.line.rateCents).toBe(6000);
  });

  it("unit_revision: latest admitted revision wins and is keyed on (service, config)", () => {
    const result = resolveFixedLineRate({
      ...base,
      line: { ...base.line, custom_rate: 100000, rate_provenance: "custom" },
      planServices: [
        service({
          service_id: "svc-a",
          config_id: "cfg-1",
          pricing_basis: "unit",
          configuration_quantity: 3,
        }),
        service({
          service_id: "svc-a",
          config_id: "cfg-2",
          pricing_basis: "unit",
          configuration_quantity: 5,
        }),
      ],
      catalogPrices: [],
      revisions: [
        {
          revision_id: "rev-1-old",
          service_id: "svc-a",
          config_id: "cfg-1",
          effective_period_start: "2026-10-01",
          unit_rate_cents: 1000,
          created_at: "2026-09-01",
        },
        {
          revision_id: "rev-1-new",
          service_id: "svc-a",
          config_id: "cfg-1",
          effective_period_start: "2026-11-01",
          unit_rate_cents: 1200,
          created_at: "2026-10-01",
        },
        {
          revision_id: "rev-2",
          service_id: "svc-a",
          config_id: "cfg-2",
          effective_period_start: "2026-11-01",
          unit_rate_cents: 2000,
          created_at: "2026-10-01",
        },
        {
          revision_id: "rev-future",
          service_id: "svc-a",
          config_id: "cfg-1",
          effective_period_start: "2026-12-01",
          unit_rate_cents: 9999,
          created_at: "2026-11-15",
        },
      ],
    });

    // T19: two configs of the same service each get their own revision.
    expect(result.perService.get("cfg-1")).toMatchObject({
      rateCents: 1200,
      source: "unit_revision",
      sourceId: "rev-1-new",
    });
    expect(result.perService.get("cfg-2")).toMatchObject({
      rateCents: 2000,
      source: "unit_revision",
      sourceId: "rev-2",
    });
  });

  it("service_override: a stored base_rate governs while custom/unreviewed", () => {
    const result = resolveFixedLineRate({
      ...base,
      planServices: [
        service({
          service_base_rate: 4200,
          base_rate_provenance: "unreviewed",
          default_rate: 5000,
        }),
      ],
      catalogPrices: [price({ rate: 6000 })],
    });
    expect(result.perService.get("cfg-a")).toMatchObject({
      rateCents: 4200,
      source: "service_override",
      provenance: "unreviewed",
    });
  });

  it("config_override: configuration custom_rate beats the catalog", () => {
    const result = resolveFixedLineRate({
      ...base,
      planServices: [
        service({ configuration_custom_rate: 4100, default_rate: 5000 }),
      ],
      catalogPrices: [price({ rate: 6000 })],
    });
    expect(result.perService.get("cfg-a")).toMatchObject({
      rateCents: 4100,
      source: "config_override",
    });
  });

  it("catalog_legacy: default_rate is used only for the default currency", () => {
    const usd = resolveFixedLineRate({
      ...base,
      planServices: [service({ default_rate: 3300 })],
      catalogPrices: [],
    });
    expect(usd.perService.get("cfg-a")).toMatchObject({
      rateCents: 3300,
      source: "catalog_legacy",
    });

    // EUR contract with no EUR service price must NOT pick up the untagged USD
    // default_rate (correction #5). It resolves to nothing.
    const eur = resolveFixedLineRate({
      ...base,
      line: { ...base.line },
      currency: "EUR",
      tenantDefaultCurrency: USD,
      planServices: [service({ default_rate: 3300 })],
      catalogPrices: [price({ currency_code: USD, rate: 3300 })],
    });
    expect(eur.perService.get("cfg-a")).toMatchObject({
      rateCents: null,
      source: null,
    });
    expect(eur.line.rateCents).toBeNull();
  });

  it("does not use a foreign primary mirror as a legacy rate, and keeps legacy pricing until an explicit row is effective", () => {
    const eurPrimary = resolveFixedLineRate({
      ...base,
      currency: "CAD",
      tenantDefaultCurrency: "CAD",
      planServices: [service({ default_rate: 1250 })],
      catalogPrices: [
        price({ currency_code: "EUR", rate: 1250, effective_date: "2026-10-01", display_order: 0 }),
      ],
    });
    expect(eurPrimary.perService.get("cfg-a")).toMatchObject({ rateCents: null, source: null });

    const legacyCad = resolveFixedLineRate({
      ...base,
      currency: "CAD",
      tenantDefaultCurrency: "CAD",
      planServices: [service({ default_rate: 1000 })],
      catalogPrices: [
        price({ currency_code: "EUR", rate: 800, effective_date: "2026-10-01", display_order: 1 }),
        price({ currency_code: "CAD", rate: 1250, effective_date: "2026-12-01", display_order: 0 }),
      ],
      period: { start: "2026-11-01", end: "2026-12-01" },
    });
    expect(legacyCad.perService.get("cfg-a")).toMatchObject({
      rateCents: 1000,
      source: "catalog_legacy",
    });

    const explicitCad = resolveFixedLineRate({
      ...base,
      currency: "CAD",
      tenantDefaultCurrency: "CAD",
      planServices: [service({ default_rate: 1250 })],
      catalogPrices: [
        price({ currency_code: "CAD", rate: 1000, effective_date: "2026-10-01", display_order: 0 }),
        price({ currency_code: "CAD", rate: 1250, effective_date: "2026-12-01", display_order: 0 }),
      ],
      period: { start: "2026-12-01", end: "2027-01-01" },
    });
    expect(explicitCad.perService.get("cfg-a")).toMatchObject({
      rateCents: 1250,
      source: "catalog",
    });
  });

  it("no-members: an inherited line derives nothing", () => {
    const result = resolveFixedLineRate({ ...base, planServices: [], catalogPrices: [] });
    expect(result.line).toMatchObject({
      rateCents: null,
      source: null,
      provenance: "inherited",
    });
    expect(result.perService.size).toBe(0);
  });

  it("treats a missing provenance label as unreviewed (pre-migration rows)", () => {
    const result = resolveFixedLineRate({
      ...base,
      line: {
        contract_line_id: "line-legacy",
        custom_rate: 777,
        rate_provenance: null,
      },
      planServices: [],
      catalogPrices: [],
    });
    expect(result.line).toMatchObject({
      rateCents: 777,
      provenance: "unreviewed",
      source: "line_override",
    });
  });
});

describe("resolveFixedLineRate — base_rate_basis (card c150b8de)", () => {
  const members = (basis: "per_unit" | "share", second: number) => [
    service({ service_id: "svc-a", config_id: "cfg-a", configuration_quantity: 1, service_base_rate: 225, base_rate_provenance: "custom", base_rate_basis: basis }),
    service({ service_id: "svc-b", config_id: "cfg-b", configuration_quantity: 3, service_base_rate: second, base_rate_provenance: "custom", base_rate_basis: basis }),
  ];

  it("inherited share members (225 q1, 675 q3) derive 900, not 2,250", () => {
    const result = resolveFixedLineRate({ ...base, planServices: members("share", 675), catalogPrices: [] });
    expect(result.line).toMatchObject({ rateCents: 900, source: "derived" });
    expect(result.perService.get("cfg-b")).toMatchObject({ rateCents: 675, basis: "share", source: "service_override" });
  });

  it("inherited per-unit members (225 q1, 225 q3) derive 900", () => {
    const result = resolveFixedLineRate({ ...base, planServices: members("per_unit", 225), catalogPrices: [] });
    expect(result.line).toMatchObject({ rateCents: 900, source: "derived" });
    expect(result.perService.get("cfg-b")).toMatchObject({ rateCents: 225, basis: "per_unit" });
  });

  it("a NULL basis on a stored rate reads as per_unit", () => {
    const result = resolveFixedLineRate({
      ...base,
      planServices: [service({ service_base_rate: 225, base_rate_provenance: "custom", configuration_quantity: 3 })],
      catalogPrices: [],
    });
    expect(result.line.rateCents).toBe(675);
  });

  it("reports basis for every member source; non-fixed-config sources are per_unit", () => {
    const catalog = resolveFixedLineRate({ ...base, planServices: [service({})], catalogPrices: [price()] });
    expect(catalog.perService.get("cfg-a")).toMatchObject({ source: "catalog", basis: "per_unit" });
    const override = resolveFixedLineRate({
      ...base,
      planServices: [service({ configuration_custom_rate: 700 })],
      catalogPrices: [],
    });
    expect(override.perService.get("cfg-a")).toMatchObject({ source: "config_override", basis: "per_unit" });
    const seat = resolveFixedLineRate({
      ...base,
      planServices: [service({ service_base_rate: 500, base_rate_provenance: "custom", base_rate_basis: "share", pricing_basis: "unit" })],
      catalogPrices: [],
    });
    expect(seat.perService.get("cfg-a")).toMatchObject({ source: "service_override", basis: "per_unit" });
    const unrated = resolveFixedLineRate({ ...base, planServices: [service({})], catalogPrices: [] });
    expect(unrated.perService.get("cfg-a")).toMatchObject({ source: null, basis: "per_unit" });
  });

  it("memberContributionCents applies the basis to the quantity", () => {
    const row = service({ configuration_quantity: 3 });
    expect(memberContributionCents({ rateCents: 225, basis: "per_unit" }, row)).toBe(675);
    expect(memberContributionCents({ rateCents: 675, basis: "share" }, row)).toBe(675);
    expect(memberContributionCents({ rateCents: null, basis: "share" }, row)).toBeNull();
  });
});

describe("selectEffectiveServicePrice same-date tie-break", () => {
  const AT = "2026-11-01";

  const candidate = (
    overrides: Partial<ServicePriceRateRow> = {},
  ): ServicePriceRateRow => ({
    service_id: "svc-a",
    currency_code: USD,
    rate: 1000,
    effective_date: AT,
    ...overrides,
  });

  it("prefers the injected preview candidate over a persisted row at the same date, in either order", () => {
    // The rollout preview appends its proposed price as a row with no
    // `price_id`; when a persisted row already sits at that effective date the
    // injected candidate must win regardless of array order.
    const persisted = candidate({ price_id: "persisted-1", rate: 640000 });
    const injected = candidate({ price_id: null, rate: 700000 });

    for (const prices of [
      [persisted, injected],
      [injected, persisted],
    ]) {
      const winner = selectEffectiveServicePrice(prices, "svc-a", USD, AT);
      expect(winner).toMatchObject({ price_id: null, rateCents: 700000 });
    }
  });

  it("prefers the later created_at at the same date and is array-order independent", () => {
    const older = candidate({
      price_id: "older",
      rate: 1000,
      created_at: "2026-10-01T00:00:00.000Z",
    });
    const newer = candidate({
      price_id: "newer",
      rate: 2000,
      created_at: "2026-10-15T00:00:00.000Z",
    });

    for (const prices of [
      [older, newer],
      [newer, older],
    ]) {
      const winner = selectEffectiveServicePrice(prices, "svc-a", USD, AT);
      expect(winner).toMatchObject({ price_id: "newer", rateCents: 2000 });
    }
  });

  it("falls back to a stable id order when date and created_at both tie", () => {
    const a = candidate({ price_id: "aaa", rate: 1000 });
    const b = candidate({ price_id: "bbb", rate: 2000 });

    for (const prices of [
      [a, b],
      [b, a],
    ]) {
      const winner = selectEffectiveServicePrice(prices, "svc-a", USD, AT);
      expect(winner).toMatchObject({ price_id: "aaa", rateCents: 1000 });
    }
  });
});

describe('service price retirement', () => {
  it('keeps earlier period pricing and resolves no rate from the dated retirement marker', () => {
    const history = [
      price({ effective_date: '2026-01-01', rate: 1200 }),
      price({ effective_date: '2026-12-04', rate: 1200, is_retired: true }),
    ];
    expect(selectEffectiveServicePrice(history, 'svc-a', USD, '2026-12-03')?.rateCents).toBe(1200);
    expect(selectEffectiveServicePrice(history, 'svc-a', USD, '2026-12-04')?.rateCents).toBeNull();
  });
});

describe("resolveClonedRate", () => {
  it("an explicit rate is always custom", () => {
    expect(
      resolveClonedRate({ explicitRate: 1234, templateRate: 9999 }),
    ).toEqual({ rateCents: 1234, provenance: "custom" });
  });

  it("a custom template snapshots into a custom live rate", () => {
    expect(
      resolveClonedRate({ templateRate: 5000, templateProvenance: "custom" }),
    ).toEqual({ rateCents: 5000, provenance: "custom" });
  });

  it("an inherited template clones to null/inherited (catalog stays live)", () => {
    expect(
      resolveClonedRate({ templateRate: null, templateProvenance: "inherited" }),
    ).toEqual({ rateCents: null, provenance: "inherited" });
  });

  it("an unreviewed template propagates the stored number and the unknown", () => {
    expect(
      resolveClonedRate({
        templateRate: 5000,
        templateProvenance: "unreviewed",
      }),
    ).toEqual({ rateCents: 5000, provenance: "unreviewed" });
  });
});
